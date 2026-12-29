// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// What release.yml and ci.yml promise about themselves, read from the files: neither runs the
// release path before a tag does, so a job added without these would be found only then.
const read = (name: string): string => readFileSync(join(import.meta.dirname, "..", ".github/workflows", name), "utf8");

/** The jobs of a workflow by id, each with its lines, comments left out. */
function jobs(text: string): Map<string, string> {
  const body = text.slice(text.indexOf("\njobs:\n") + 7).split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  return new Map(body.split(/\n(?= {2}[a-z][a-z0-9-]*:\n)/).map((job) => [/^\s*([a-z0-9-]+):/.exec(job)![1]!, job]));
}

/** A job that holds a write scope or a secret of its own: it can publish. */
const publishes = (job: string): boolean => /^ +[a-z-]+: write$/m.test(job) || /secrets\.(?!GITHUB_TOKEN)/.test(job);

describe("release.yml", () => {
  const release = jobs(read("release.yml"));
  const publishing = [...release].filter(([, job]) => publishes(job));

  it("has the publishing jobs this test is about", () => {
    expect(publishing.map(([id]) => id).sort()).toEqual(["attest-image", "draft", "image", "marketplace", "notify-github", "notify-gitlab", "npm", "openvsx", "publish", "registry"]);
  });

  it("can retry the attestation independently using the digest from the successful build", () => {
    const image = release.get("image");
    const attest = release.get("attest-image");
    expect(attest).toBeDefined();
    expect(attest).toMatch(/^ {4}needs: \[image\]$/m);
    expect(image).toContain("digest: ${{ steps.build.outputs.digest }}");
    expect(image).toContain("Refusing to overwrite it");
    expect(image).not.toContain("attest-build-provenance");
    expect(attest).toContain("subject-digest: ${{ needs.image.outputs.digest }}");
    expect(attest).toContain("push-to-registry: true");
    expect(attest).not.toMatch(/build-push-action|imagetools inspect/);
  });

  // v2.1.0 shipped with an empty body: the notes went to `draft` as a job output, which the runner
  // dropped as possibly holding a secret, while `have_notes` still said true.
  it("hands the release notes to the draft as an artifact, and refuses an empty body", () => {
    const guard = release.get("guard")!;
    const draft = release.get("draft")!;
    expect(read("release.yml")).not.toMatch(/outputs\.body\b/);
    expect(guard).toMatch(/upload-artifact@[0-9a-f]{40} # v[\d.]+\n {8}with:\n {10}name: release-notes\n {10}path: notes\/\n {10}if-no-files-found: error/);
    expect(draft).toMatch(/download-artifact@[0-9a-f]{40} # v[\d.]+\n {8}with:\n {10}name: release-notes\n {10}path: notes\n/);
    expect(draft).toContain("--notes-file notes/release-notes.md");
    // The refusal is guarded by the emptiness check and ends the step, before any `gh release create`.
    expect(draft).toMatch(
      /if \[ "\$HAVE_NOTES" = "true" \]; then\n(?: *#.*\n)* *if ! grep -q '\[\^\[:space:\]\]' notes\/release-notes\.md; then\n *echo "::error::[^\n]*Refusing to draft a release with an empty body\."\n *exit 1\n *fi\n *gh release create /,
    );
    expect(guard).toContain("if grep -q '[^[:space:]]' release-notes.md; then");
  });

  it("publishes only client bytes bound to the immutable tagged blob", () => {
    const client = release.get("client")!;
    const verify = release.get("verify-client")!;
    expect(client).toMatch(/name: built-client\n {10}path: staging\/wim\.mjs/);
    expect(verify).toMatch(/^ {4}needs: \[client\]$/m);
    expect(verify).not.toMatch(/setup-node@|\bnpm\b|node_modules/);
    expect(verify).toContain("name: built-client");
    expect(verify).toContain('chmod -R a-w "$GITHUB_WORKSPACE"');
    expect(verify).toContain('git show "$GITHUB_SHA:packages/client/dist/wim.mjs" > "$expected"');
    expect(verify).toContain('cmp "$expected" "$built/wim.mjs"');
    expect(verify).toContain('git diff --exit-code "$GITHUB_SHA" -- .');
    expect(verify).toContain('git diff --cached --exit-code "$GITHUB_SHA" -- .');
    expect(verify).toContain("sha256sum wim.mjs > SHA256SUMS");
    expect(verify).toMatch(/name: client\n {10}path: \$\{\{ runner\.temp \}\}\/built-client\//);
    for (const id of ["draft", "npm", "notify-github", "notify-gitlab"]) {
      expect(release.get(id)).toMatch(/^ {4}needs: \[[^\]]*verify-client[^\]]*\]$/m);
      expect(release.get(id)).toContain("name: client");
    }
  });

  it("publishes only a VSIX whose client matches the immutable tagged blob", () => {
    const extension = jobs(read("ci.yml")).get("vscode-extension")!;
    const verify = release.get("verify-vsix")!;
    expect(extension).toMatch(/name: built-vsix\n {10}path: packages\/vscode\/\*\.vsix/);
    expect(extension).toContain('git show "$GITHUB_SHA:packages/client/dist/wim.mjs" > "$expected"');
    expect(extension).toContain('cmp "$expected" packages/client/dist/wim.mjs');
    expect(verify).toMatch(/^ {4}needs: \[guard, test\]$/m);
    expect(verify).not.toMatch(/setup-node@|\bnpm\b|node_modules/);
    expect(verify).toContain("name: built-vsix");
    expect(verify).toContain('chmod -R a-w "$GITHUB_WORKSPACE"');
    expect(verify).toContain('git show "$GITHUB_SHA:packages/client/dist/wim.mjs" > "$expected"');
    expect(verify).toContain('python3 -I -S - "$vsix" "$embedded" "$expected"');
    expect(verify).toContain('def install_path(name: str) -> str | None:');
    expect(verify).toContain('if aliases != [wanted]:');
    expect(verify).toContain("copyfileobj(source, destination)");
    expect(verify).toContain('cmp "$expected" "$embedded"');
    expect(verify).toContain('git diff --exit-code "$GITHUB_SHA" -- .');
    expect(verify).toContain('git diff --cached --exit-code "$GITHUB_SHA" -- .');
    expect(verify).toMatch(/name: vsix\n {10}path: \$\{\{ runner\.temp \}\}\/built-vsix\/\*\.vsix/);
    expect(release.get("draft")).toMatch(/^ {4}needs: \[guard, verify-client, verify-vsix\]$/m);
    expect(release.get("marketplace")).toMatch(/^ {4}needs: \[guard, verify-vsix, publish\]$/m);
    for (const id of ["marketplace", "openvsx"]) expect(release.get(id)).toContain("name: vsix");
  });

  it("holds every publish behind the release approval, and nothing but the draft before it", () => {
    // A job's direct needs; `guard` has none.
    const needs = (id: string): string[] => /^ {4}needs: \[?([a-z, -]+?)\]?$/m.exec(release.get(id)!)?.[1]!.split(/, */) ?? [];
    expect(release.get("publish")).toMatch(/^ {4}environment: release$/m);
    expect(needs("publish")).toEqual(["draft"]);
    // Every other publishing job waits for the approval, directly or through a job that does.
    const approved = (id: string): boolean => id === "publish" || needs(id).some(approved);
    for (const [id] of publishing) if (id !== "draft") expect([id, approved(id)]).toEqual([id, true]);
  });

  it.each(publishing)("%s reaches only the hosts it lists, from its first step on", (_, job) => {
    const first = job.slice(job.indexOf("    steps:\n")).split("\n").slice(1);
    expect(first[0]).toMatch(/^ {6}- uses: step-security\/harden-runner@[0-9a-f]{40} # v/);
    expect(first.slice(1, 4)).toEqual(["        with:", "          egress-policy: block", "          allowed-endpoints: >"]);
    const hosts = first.slice(4, first.findIndex((l, i) => i >= 4 && !l.startsWith("            "))).map((l) => l.trim());
    expect(hosts.length).toBeGreaterThan(0);
    // One host and port each, no wildcard, sorted, none twice.
    for (const host of hosts) expect(host).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+:\d+$/);
    expect(hosts).toEqual([...new Set(hosts)].sort());
    // Every host the job's own commands name is in it.
    for (const [, host] of job.matchAll(/https:\/\/([a-z0-9.-]+)\//g)) expect(hosts).toContain(`${host}:443`);
  });
});

describe("ci.yml", () => {
  it("lets only macOS fail, and only on a push to main", () => {
    const allowed = [...jobs(read("ci.yml"))].filter(([, job]) => job.includes("continue-on-error"));
    expect(allowed.map(([id]) => id)).toEqual(["test"]);
    expect(allowed[0]![1].match(/continue-on-error: .*/g)).toEqual(["continue-on-error: ${{ matrix.os == 'macos-latest' && github.event_name == 'push' && github.ref == 'refs/heads/main' }}"]);
  });
});

describe("audit.yml", () => {
  it("audits every committed npm lockfile and runs when any of them change", () => {
    const audit = read("audit.yml");
    const checks = jobs(audit);
    for (const directory of [".", ".github/claude-code", ".github/publish"]) {
      expect(checks.get("npm-audit")).toContain(`- ${JSON.stringify(directory)}`);
      expect(checks.get("osv-scanner")).toContain(`--lockfile ${directory === "." ? "" : `${directory}/`}package-lock.json`);
    }
    expect(checks.get("npm-audit")).toContain("working-directory: ${{ matrix.directory }}");
    expect(audit.match(/^    paths: .+$/gm)).toEqual(Array(2).fill(
      "    paths: [package-lock.json, .github/claude-code/package-lock.json, .github/publish/package-lock.json]",
    ));
  });
});
