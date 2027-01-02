// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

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

  it("accepts the client and the .vsix in jobs that run no package code, and hands on their digests", () => {
    expect(release.get("client")).toMatch(/name: built-client\n {10}path: staging\/wim\.mjs/);
    expect(jobs(read("ci.yml")).get("vscode-extension")).toMatch(/name: built-vsix\n {10}path: packages\/vscode\/\*\.vsix/);
    for (const [id, built] of [["verify-client", "built-client"], ["verify-vsix", "built-vsix"]] as const) {
      const verify = release.get(id)!;
      expect(verify).not.toMatch(/setup-node@|\b(npm|npx|node)\b|\.github\/scripts/);
      expect(verify).toContain(`name: ${built}\n`);
      expect(verify).toContain("sha256: ${{ steps.bind.outputs.sha256 }}");
    }
  });

  it("checks the accepted digest in every job that downloads the client or the .vsix", () => {
    const takes = (name: string) => [...release].filter(([, job]) => new RegExp(`download-artifact@.*\\n {8}with:\\n {10}name: ${name}\\n`).test(job)).map(([id]) => id);
    const needs = (id: string, on: string) => expect(release.get(id)).toMatch(new RegExp(`^ {4}needs: \\[[^\\]]*\\b${on}\\b[^\\]]*\\]$`, "m"));
    expect(takes("client")).toEqual(["draft", "npm", "notify-github", "notify-gitlab"]);
    for (const id of takes("client")) {
      needs(id, "verify-client");
      expect(release.get(id)).toContain("CLIENT_SHA256: ${{ needs.verify-client.outputs.sha256 }}");
      expect(release.get(id)).toContain('diff <(echo "$CLIENT_SHA256  wim.mjs") assets/SHA256SUMS\n          (cd assets && sha256sum -c SHA256SUMS)');
    }
    expect(takes("vsix")).toEqual(["marketplace", "openvsx"]);
    for (const id of takes("vsix")) {
      needs(id, "verify-vsix");
      expect(release.get(id)).toContain("VSIX_SHA256: ${{ needs.verify-vsix.outputs.sha256 }}");
      expect(release.get(id)).toContain('echo "$VSIX_SHA256  vsix/$expected" | sha256sum -c -');
    }
    // The draft waits for both, so a refused .vsix stops the release, not only the extension.
    needs("draft", "verify-vsix");
    expect(release.get("draft")).toContain('echo "$NOTES_SHA256  notes/release-notes.md" | sha256sum -c -');
    // Only the verifiers read what the build jobs stored.
    expect(takes("built-client")).toEqual(["verify-client"]);
    expect(takes("built-vsix")).toEqual(["verify-vsix"]);
  });

  // The steps themselves, run as the runner does. They are written for the Linux runner (GNU find).
  describe.runIf(process.platform === "linux")("the steps that accept a build", () => {
    const dirs: string[] = [];
    afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
    const TAGGED = "// the tagged client\n";

    /** A repository whose HEAD commits the bundle, and the runner's temp directory beside it. */
    function runner() {
      const dir = mkdtempSync(join(process.env["WIM_TEST_TMP"] ?? tmpdir(), "wim-release-"));
      dirs.push(dir);
      const repo = join(dir, "repo");
      const temp = join(dir, "temp");
      mkdirSync(join(repo, "packages/client/dist"), { recursive: true });
      writeFileSync(join(repo, "packages/client/dist/wim.mjs"), TAGGED);
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
      git("init", "-q");
      git("add", ".");
      git("commit", "-q", "-m", "tagged");
      const env = { PATH: process.env["PATH"], RUNNER_TEMP: temp, GITHUB_SHA: git("rev-parse", "HEAD").trim(), GITHUB_OUTPUT: join(dir, "output"), VERSION: "9.9.9" };
      /** Runs the `bind` step of a job; its digest output, or undefined when it refuses. */
      const bind = (job: string): string | undefined => {
        const lines = release.get(job)!.split("\n");
        const from = lines.indexOf("        run: |", lines.indexOf("        id: bind")) + 1;
        const end = lines.findIndex((l, i) => i > from && l !== "" && !l.startsWith("          "));
        const script = lines.slice(from, end).map((l) => l.slice(10)).join("\n");
        writeFileSync(env.GITHUB_OUTPUT, "");
        if (spawnSync("bash", ["-e", "-c", script], { cwd: repo, env }).status !== 0) return undefined;
        return /^sha256=([0-9a-f]{64})$/m.exec(readFileSync(env.GITHUB_OUTPUT, "utf8"))![1];
      };
      return { temp, bind };
    }
    const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

    it.each<[string, Record<string, string>, boolean]>([
      ["the tagged bundle", { "wim.mjs": TAGGED }, true],
      ["another bundle", { "wim.mjs": `${TAGGED}//` }, false],
      ["a file beside it", { "wim.mjs": TAGGED, extra: "" }, false],
      ["no bundle", {}, false],
    ])("verify-client: %s", (_, files, accepted) => {
      const { temp, bind } = runner();
      mkdirSync(join(temp, "built-client"), { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(temp, "built-client", name), text);
      expect(bind("verify-client")).toBe(accepted ? sha256(TAGGED) : undefined);
      if (accepted) expect(readFileSync(join(temp, "built-client/SHA256SUMS"), "utf8")).toBe(`${sha256(TAGGED)}  wim.mjs\n`);
    });

    const CLIENT = "extension/dist/wim.mjs";
    it.each<[string, [string, string][], boolean]>([
      ["the tagged client", [["extension/package.json", "{}"], [CLIENT, TAGGED]], true],
      ["another client", [[CLIENT, TAGGED.toUpperCase()]], false],
      ["a longer client", [[CLIENT, `${TAGGED}//`]], false],
      ["no client", [["extension/package.json", "{}"]], false],
      ["the client twice", [[CLIENT, TAGGED], [CLIENT, TAGGED]], false],
      ...["extension/dist/WIM.mjs", "extension\\dist\\wim.mjs", "extension/./dist//wim.mjs", "extension/x/../dist/wim.mjs", "extension/dist/wim.mjs. "].map(
        (alias): [string, [string, string][], boolean] => [`a second spelling of it, ${JSON.stringify(alias)}`, [[CLIENT, TAGGED], [alias, "other"]], false],
      ),
    ])("verify-vsix: %s", (_, entries, accepted) => {
      const { temp, bind } = runner();
      const vsix = join(temp, "built-vsix/worldinmotion-9.9.9.vsix");
      mkdirSync(join(temp, "built-vsix"), { recursive: true });
      const zip = "import json,sys,warnings,zipfile\nwarnings.simplefilter('ignore')\nz=zipfile.ZipFile(sys.argv[1],'w')\nfor n,t in json.loads(sys.argv[2]): z.writestr(n,t)\nz.close()";
      execFileSync("python3", ["-I", "-c", zip, vsix, JSON.stringify(entries)]);
      expect(bind("verify-vsix")).toBe(accepted ? sha256(readFileSync(vsix)) : undefined);
    });

    it("verify-vsix: refuses an archive of another version, or a second one", () => {
      const { temp, bind } = runner();
      mkdirSync(join(temp, "built-vsix"), { recursive: true });
      writeFileSync(join(temp, "built-vsix/worldinmotion-9.9.8.vsix"), "");
      expect(bind("verify-vsix")).toBeUndefined();
      writeFileSync(join(temp, "built-vsix/worldinmotion-9.9.9.vsix"), "");
      expect(bind("verify-vsix")).toBeUndefined();
    });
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

  // Each registry's trusted publisher names the job's environment, so no branch and no other job
  // gets a publish credential. GitHub would create a missing environment without any rule.
  it.each([["npm", "npm-publish"], ["marketplace", "marketplace"], ["openvsx", "openvsx"]])("%s publishes only from the environment %s, once it has checked that environment's rule", (id, environment) => {
    const job = release.get(id)!;
    expect(job).toMatch(new RegExp(`^ {4}environment: ${environment}$`, "m"));
    expect(job).toMatch(/^ {6}actions: read$/m);
    const check = job.indexOf(`environment="repos/$GITHUB_REPOSITORY/environments/${environment}"`);
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(job.indexOf("actions/checkout@"));
    expect(job).toContain('[{type: "tag", name: "v*.*.*"}]');
  });

  // The check itself, run as the runner does, with a `gh` that answers from files.
  describe.runIf(process.platform === "linux")("the environment check", () => {
    const dir = mkdtempSync(join(process.env["WIM_TEST_TMP"] ?? tmpdir(), "wim-release-env-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "gh"), '#!/bin/sh\n[ "$1" = api ] || exit 2\ncase "$2" in\n  repos/o/r/environments/"$ENVIRONMENT") f=environment ;;\n  repos/o/r/environments/"$ENVIRONMENT"/deployment-branch-policies) f=policies ;;\n  *) exit 2 ;;\nesac\nif [ -f "$ANSWERS/$f" ]; then\n  cat "$ANSWERS/$f"\n  if [ -f "$ANSWERS/$f.failed" ]; then exit 1; fi\n  exit 0\nfi\necho \'{"message":"Not Found","status":"404"}\'\nexit 1\n', { mode: 0o755 });

    const custom = { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
    const tag = { id: 1, node_id: "x", name: "v*.*.*", type: "tag" };
    const cases: [string, unknown, unknown, boolean, failed?: "environment" | "policies"][] = [
      ["only the release tags", custom, { total_count: 1, branch_policies: [tag] }, true],
      ["no such environment", undefined, undefined, false],
      ["an environment without a rule, as GitHub creates one", { deployment_branch_policy: null }, { total_count: 0, branch_policies: [] }, false],
      ["every protected branch", { deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } }, { total_count: 0, branch_policies: [] }, false],
      ["a branch with the tag's name", custom, { total_count: 1, branch_policies: [{ ...tag, type: "branch" }] }, false],
      ["the release tags and a branch", custom, { total_count: 2, branch_policies: [tag, { ...tag, name: "main", type: "branch" }] }, false],
      ["every tag", custom, { total_count: 1, branch_policies: [{ ...tag, name: "*" }] }, false],
      ["a rule list it cannot read", custom, undefined, false],
      ["the right answers, but the request for the environment failed", custom, { total_count: 1, branch_policies: [tag] }, false, "environment"],
      ["the right answers, but the request for the rules failed", custom, { total_count: 1, branch_policies: [tag] }, false, "policies"],
    ];
    const environments = [["npm", "npm-publish"], ["marketplace", "marketplace"], ["openvsx", "openvsx"]] as const;
    it.each(environments.flatMap(([id, environment]) => cases.map(([what, env, policies, ok, failed]) => ({ id, environment, what, env, policies, ok, failed }))))("$id: $what", ({ id, environment, env, policies, ok, failed }) => {
      const answers = mkdtempSync(join(dir, "answers-"));
      if (env !== undefined) writeFileSync(join(answers, "environment"), JSON.stringify(env));
      if (policies !== undefined) writeFileSync(join(answers, "policies"), JSON.stringify(policies));
      if (failed !== undefined) writeFileSync(join(answers, `${failed}.failed`), "");
      const lines = release.get(id)!.split("\n");
      const from = lines.indexOf("        run: |", lines.indexOf(`      - name: The ${environment} environment admits only release tags`)) + 1;
      const end = lines.findIndex((l, i) => i > from && !l.startsWith("          "));
      const script = lines.slice(from, end).map((l) => l.slice(10)).join("\n");
      const run = spawnSync("bash", ["-e", "-c", script], { encoding: "utf8", env: { PATH: `${dir}:${process.env["PATH"]}`, GITHUB_REPOSITORY: "o/r", ENVIRONMENT: environment, ANSWERS: answers } });
      expect({ status: run.status, refused: run.stdout.includes(`::error::The ${environment} environment must admit`) }).toEqual({ status: ok ? 0 : 1, refused: !ok });
    });
  });

  // npm can take a version and the answer be lost. Then only a re-run may go on without publishing,
  // and only when npm holds the very package it built. The steps, run as the runner does.
  describe.runIf(process.platform !== "win32")("the npm publish, with a registry and an npm that answer from the test", () => {
    const dir = mkdtempSync(join(process.env["WIM_TEST_TMP"] ?? tmpdir(), "wim-release-npm-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "packaging/npm"), { recursive: true });
    // `curl -o FILE -w %{http_code} URL`, and npm with a line in `calls` for each publish.
    writeFileSync(join(dir, "curl"), '#!/bin/sh\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && out="$2"; shift; done\n[ "$1" = https://registry.npmjs.org/worldinmotion/9.9.9 ] || exit 2\nprintf %s "$ANSWER" > "$out"\nprintf %s "$STATUS"\n', { mode: 0o755 });
    writeFileSync(join(dir, "npm"), '#!/bin/sh\ncase "$*" in\n  "pack --dry-run --json --ignore-scripts") printf %s "$PACKED" ;;\n  "pack --dry-run") ;;\n  "publish --provenance --access public") echo published >> "$CALLS" ;;\n  *) exit 2 ;;\nesac\n', { mode: 0o755 });
    const job = release.get("npm")!;
    const check = "The version is not on npm yet, or a re-run finds this very package there";
    const step = (name: string): string => {
      const lines = job.slice(job.indexOf(`      - name: ${name}\n`)).split("\n");
      const from = lines.indexOf("        run: |") + 1;
      const end = lines.findIndex((l, i) => i > from && l !== "" && !l.startsWith("          "));
      return lines.slice(from, end === -1 ? undefined : end).map((l) => l.slice(10)).join("\n");
    };
    const OURS = "sha512-ours";
    const packed = JSON.stringify([{ integrity: OURS }]);
    const holds = (dist: object): string => JSON.stringify({ version: "9.9.9", dist });
    it.each<[string, { attempt: string; status: string; answer: string; packed?: string }, "publishes" | "goes on" | "stops"]>([
      ["not there", { attempt: "1", status: "404", answer: '"Not Found"' }, "publishes"],
      ["not there on a re-run", { attempt: "2", status: "404", answer: '"Not Found"' }, "publishes"],
      ["there on a re-run, the same package", { attempt: "2", status: "200", answer: holds({ integrity: OURS }) }, "goes on"],
      ["there on the first attempt, the same package", { attempt: "1", status: "200", answer: holds({ integrity: OURS }) }, "stops"],
      ["there on a re-run, another package", { attempt: "2", status: "200", answer: holds({ integrity: "sha512-theirs" }) }, "stops"],
      ["there on a re-run, without an integrity", { attempt: "2", status: "200", answer: holds({}) }, "stops"],
      ["there on a re-run, no integrity on either side", { attempt: "2", status: "200", answer: holds({}), packed: "[{}]" }, "stops"],
      ["there on a re-run, an answer that is not JSON", { attempt: "2", status: "200", answer: "<html>" }, "stops"],
      ["a registry that is down, on a re-run", { attempt: "2", status: "503", answer: "" }, "stops"],
    ])("%s", (_, c, expected) => {
      const temp = mkdtempSync(join(dir, "run-"));
      const env = { PATH: `${dir}:${process.env["PATH"]}`, RUNNER_TEMP: temp, GITHUB_OUTPUT: join(temp, "output"), CALLS: join(temp, "calls"), VERSION: "9.9.9", GITHUB_RUN_ATTEMPT: c.attempt, STATUS: c.status, ANSWER: c.answer, PACKED: c.packed ?? packed };
      for (const file of [env.GITHUB_OUTPUT, env.CALLS]) writeFileSync(file, "");
      const ok = spawnSync("bash", ["-e", "-c", step(check)], { cwd: dir, env }).status === 0;
      // The condition of the publish step, as the runner reads it.
      expect(job).toContain("      - name: Publish to npm\n        if: steps.registry.outputs.publish == 'true'\n");
      expect(job).toContain(`      - name: ${check}\n        id: registry\n`);
      if (ok && readFileSync(env.GITHUB_OUTPUT, "utf8") === "publish=true\n") expect(spawnSync("bash", ["-e", "-c", step("Publish to npm")], { cwd: join(dir, "packaging/npm"), env }).status).toBe(0);
      const published = readFileSync(env.CALLS, "utf8") === "published\n";
      expect(published ? "publishes" : ok ? "goes on" : "stops").toBe(expected);
    });
  });

  // Each clones the other repository's main and pushes on top of it, and the workflow's own group is
  // per tag: two releases at once would both start from the same main, and the second push be refused.
  it.each(["notify-github", "notify-gitlab"])("%s runs for one release at a time, and drops none that waits", (id) => {
    expect(release.get(id)).toContain(`\n    concurrency:\n      group: ${id}\n      cancel-in-progress: false\n      queue: max\n`);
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
