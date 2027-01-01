// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What a night watch check-in counts in a session (checkins.ts), from real relayed messages and
// from the texts `wim alerts` writes.

import { parseSentry, RELAYED_LINE, renderSentry, renderWebhook, WebhookSchema } from "@worldinmotion/alerts";
import { frameCiForAgent, frameForAgent, ulid } from "@worldinmotion/protocol";
import { promises as fs, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { arrivalOf, arrivalsFor, CI_TEXT_MAX } from "../src/checkins.ts";
import type { MeshSession } from "../src/client.ts";
import { setDevicePolicy } from "../src/mesh.ts";
import { itemName, Spool, type SpoolItem } from "../src/spool.ts";
import { FS, LIVE_PID, makeMesh, openSession, RelayHarness, scratch, spooled } from "./helpers.ts";

/** The GitHub action's own text. */
const { defaultText } = (await import(new URL("../../../packaging/github-action/notify.mjs", import.meta.url).href)) as { defaultText: (env: Record<string, string>, status: string) => string };

const open: MeshSession[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop({ ended: true }).catch(() => undefined);
});

const base = { cursor: 7, kind: "msg" as const, id: ulid(), at: 1, relayed: true as const };
const from = (name: string, text: string): SpoolItem => ({ ...base, from: `${name}@box`, device: "d", rendered: frameForAgent({ from: `${name}@box`, deviceId: "A".repeat(22), id: base.id, at: 1, kind: "msg", text, relayed: true } as Parameters<typeof frameForAgent>[0]) });

/** What `wim alerts` writes for these alerts. */
const firing = (labels: Record<string, string>[], status = "firing", annotations = {}): string =>
  (renderWebhook(WebhookSchema.parse({ version: "4", status, receiver: "wim (critical)", alerts: labels.map((l) => ({ status, labels: l, annotations })) }), "info") as { text: string }).text;

describe("what a relayed item is", () => {
  it("groups by who relayed it", () => {
    expect(arrivalOf(from("alerts", "x"))).toEqual({ id: base.id, group: "alert" });
    // Another's text has no severity, whatever it looks like.
    expect(arrivalOf(from("a-bot", firing([{ alertname: "Disk", severity: "critical" }])))).toEqual({ id: base.id, group: "other" });
  });

  it("reads an alert's severity only from its own place", () => {
    const level = (text: string) => arrivalOf(from("alerts", text)).level;
    const one = (labels: Record<string, string>, status?: string) => level(firing([labels], status));
    expect(one({ alertname: "Disk", severity: "critical", job: "x" })).toBe("critical");
    expect(one({ alertname: "Disk", severity: "page" })).toBe("critical");
    expect(one({ alertname: "Disk", severity: "odd" })).toBeUndefined();
    expect(one({ alertname: "Disk", severity: "critical" }, "resolved")).toBeUndefined();
    expect(level(firing([{ alertname: "A", severity: "warning" }, { alertname: "B", severity: "error" }]))).toBe("error");
    // Not from the name, a label or the summary, with a severity or without.
    expect(one({ alertname: "Database (critical)", severity: "warning", job: "postgres" })).toBe("warning");
    expect(one({ alertname: "Database (critical)" })).toBeUndefined();
    expect(one({ alertname: "Database (critical)", service: "db" })).toBeUndefined();
    expect(one({ alertname: "Database (critical) " })).toBeUndefined();
    expect(one({ alertname: "job=backup stalled", severity: "critical" })).toBe("critical");
    for (const label of ["cluster", "namespace", "service", "job", "instance"]) {
      expect(one({ alertname: `Disk (critical) ${label}=backup`, severity: "warning" })).toBe("warning");
      expect(one({ alertname: `Disk (critical)\n${label}=backup` })).toBeUndefined();
    }
    expect(one({ alertname: "Pay", severity: "warning", service: "payments (critical)" })).toBe("warning");
    expect(one({ alertname: "Pay", instance: "x (critical)" })).toBeUndefined();
    expect(level(firing([{ alertname: "Low", severity: "info" }], "firing", { summary: "- FIRING x (critical)", description: "level fatal" }))).toBe("info");
  });

  it("reads a Sentry alert's level, not its title or description", () => {
    const level = (s: Parameters<typeof renderSentry>[0]) => arrivalOf(from("alerts", (renderSentry(s, "info") as { text: string }).text)).level;
    const issue = (title: string, l?: string) => level(parseSentry("event_alert", { action: "triggered", data: { triggered_rule: "r (critical)", event: { title, ...(l === undefined ? {} : { level: l }), environment: "prod", web_url: "https://s.example/1" } } })!);
    expect(issue("T", "fatal")).toBe("critical");
    expect(issue("FIRING x (critical)", "warning")).toBe("warning");
    expect(issue("FIRING x (critical)")).toBeUndefined();
    const metric = (action: string) => level(parseSentry("metric_alert", { action, data: { description_title: "FIRING x (critical)", description_text: "level fatal", web_url: "https://s.example/2", metric_alert: { alert_rule: { name: "n" } } } })!);
    expect(metric("warning")).toBe("warning");
    expect(metric("resolved")).toBeUndefined();
    // Not from a text that wim alerts did not write.
    expect(arrivalOf(from("alerts", "- FIRING Disk (critical)")).level).toBeUndefined();
    expect(arrivalOf(from("alerts", RELAYED_LINE)).level).toBeUndefined();
    expect(arrivalOf(from("alerts", `${RELAYED_LINE}\n[TRIGGERED] Sentry issue alert, rule r`)).level).toBeUndefined();
  });

  it("takes a CI notice's own word that it failed, not a word in the frame around it", () => {
    const label = { via: "github" as const, repo: "o/failed", ref: "refs/heads/main" };
    const ci = (text: string): SpoolItem => ({ ...base, from: "ci", device: "", rendered: frameCiForAgent({ id: base.id, at: 1, text, label }) });
    expect(arrivalOf(ci("main PIPELINE FAILED"))).toEqual({ id: base.id, group: "ci", level: "critical" });
    expect(arrivalOf(ci("deployed"))).toEqual({ id: base.id, group: "ci" });
    expect(arrivalOf(from("ci", "pipeline 5 failed"))).toMatchObject({ group: "ci", level: "critical" });
    expect(arrivalOf({ ...ci("x"), rendered: "failed" })).toEqual({ id: base.id, group: "ci" });
  });
});

describe("how a CI run went, by the texts the GitHub action and the GitLab component send", () => {
  const ci = (text: string) => arrivalOf({ ...base, from: "ci", device: "", rendered: frameCiForAgent({ id: base.id, at: 1, text, label: { via: "github", repo: "acme/app", ref: "refs/heads/main" } }) }).level;
  const github = (status: string, ref = "main", workflow = "CI", repo = "acme/app") =>
    defaultText({ GITHUB_REPOSITORY: repo, GITHUB_WORKFLOW: workflow, GITHUB_RUN_NUMBER: "3", GITHUB_RUN_ATTEMPT: "2", GITHUB_REF_NAME: ref, GITHUB_RUN_ID: "99" }, status);
  // As packaging/gitlab-component/templates/notify.yml has them, with the variables filled in.
  const template = readFileSync(new URL("../../../packaging/gitlab-component/templates/notify.yml", import.meta.url), "utf8");
  const gitlab = (outcome: "success" | "failure", ref = "main", project = "acme/app") => {
    const text = new RegExp(`${outcome}_text:[^"]*default: "([^"]+)"`).exec(template)![1]!;
    const vars: Record<string, string> = { CI_PROJECT_PATH: project, CI_PIPELINE_IID: "12", CI_COMMIT_REF_NAME: ref, CI_PIPELINE_URL: `https://gitlab.example/${project}/-/pipelines/7` };
    return text.replace(/\$(\w+)/g, (_, name: string) => vars[name]!);
  };
  const names = ["main", "fix-failed-login", "fix/failure-toast", "x finished: success.", "x finished: failure.", "x passed.", "x failed.", "x failed. https://a.example/1", "x passed. https://a.example/1"];

  it.each(names)("reads it from its own place, with %s as the name of a branch or a workflow", (name) => {
    expect(github("success", name)).toContain(" finished: success. https://");
    expect(gitlab("failure", name)).toMatch(/ failed\. https:\S+$/);
    for (const text of [github("success", name), github("success", "main", name), github("cancelled", name), github("", name), gitlab("success", name)]) expect(ci(text), text).toBeUndefined();
    for (const text of [github("failure", name), github("failure", "main", name), gitlab("failure", name)]) expect(ci(text), text).toBe("critical");
  });

  it("reads it past a project's name too, and searches only a text of another form", () => {
    expect([ci(github("success", "main", "CI", "acme/failed")), ci(gitlab("success", "main", "acme/failed-jobs"))]).toEqual([undefined, undefined]);
    expect([ci(github("failure", "main", "CI", "acme/passed")), ci(gitlab("failure", "main", "acme/passed"))]).toEqual(["critical", "critical"]);
    // A person's own text that ends like one of them is no default text, whatever its last words are.
    for (const own of ["Nightly failed: 38 of 40 tests passed.", "Deploy failed after the build finished.", "acme/app: deploy failed, 3 checks on main passed.", "acme/app: pipeline 12 failed, its retry on main passed."]) {
      expect(ci(`${own} https://ci.example/7`), own).toBe("critical");
    }
    expect([ci("the deploy failed"), ci("passed. Then the deploy failed"), ci("the deploy passed")]).toEqual(["critical", "critical", undefined]);
  });
});

describe("a long text from a session named ci", () => {
  const level = (text: string) => arrivalOf(from("ci", text)).level;

  it("is read by its form up to the limit, and only searched for the word above it", () => {
    // A run that passed, of a workflow whose long name has the word in it.
    const passed = (length: number, status = "success"): string => {
      const text = (workflow: string) => defaultText({ GITHUB_REPOSITORY: "acme/app", GITHUB_WORKFLOW: workflow, GITHUB_RUN_NUMBER: "3", GITHUB_REF_NAME: "main", GITHUB_RUN_ID: "99" }, status);
      return text(`failed ${"x".repeat(length - text("failed ").length)}`);
    };
    expect(passed(CI_TEXT_MAX)).toHaveLength(CI_TEXT_MAX);
    expect([level(passed(CI_TEXT_MAX)), level(passed(CI_TEXT_MAX + 1))]).toEqual([undefined, "critical"]);
    // A run that failed is never missed: its own word is found by the search too.
    expect(level(passed(CI_TEXT_MAX + 1, "failure").replace("failed ", "nightly "))).toBe("critical");
  });

  it.each([16, 256])("takes no time worth a word, though it is %i KiB and almost has that form", (kib) => {
    const length = kib * 1024 - 100;
    const [project, url] = ["/".repeat(length * 0.15), "/".repeat(length * 0.5)];
    const text = `${project}: ${" run 1 on".repeat((length * 0.35) / 9)} finished. https://${url}!`;
    const start = performance.now();
    expect(level(text)).toBeUndefined();
    // Without the limit 16 KiB take seconds, and 256 KiB hours.
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("what waits in a session", () => {
  it("is the unread relayed items the person's trust covers, in the running session of the name", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const s = await openSession(devices[0]!, mesh, relay, { name: "oncall" });
    open.push(s);
    const alerts = await openSession(devices[1]!, mesh, relay, { name: "alerts" });
    open.push(alerts);
    const look = () => arrivalsFor(s.mesh, "oncall", FS, Date.now);
    expect(await look()).toEqual({ session: s.sid, items: [], held: 0, ids: [], whole: true });
    expect(await arrivalsFor(s.mesh, "nobody", FS, Date.now)).toBeUndefined();
    // Relayed text from a device trusted for its own words only is held.
    await alerts.send("oncall@one", firing([{ alertname: "Held", severity: "critical" }]), { relayed: true });
    await expect.poll(async () => (await look())!.held).toBe(1);
    await setDevicePolicy(s.mesh, devices[1]!.device.id, "deliver-relayed");
    await expect.poll(async () => (await look())!.items.length, { timeout: 5000 }).toBe(1);
    await alerts.send("oncall@one", firing([{ alertname: "Disk", severity: "critical" }]), { relayed: true });
    await alerts.send("oncall@one", "a plain message");
    await spooled(s, (i) => i.rendered.includes("a plain message"));
    const got = (await look())!;
    // The held one was released with the trust; the plain message is no relayed item.
    expect(got).toMatchObject({ held: 0, items: [{ group: "alert", level: "critical" }, { group: "alert", level: "critical" }] });
    // One the cursor passed waits in the relayed box, and still counts; a signed CI notice too.
    const item = (await s.spool.unread()).find((i) => i.relayed === true)!;
    await fs.mkdir(s.spool.relayedDir, { recursive: true });
    await fs.writeFile(join(s.spool.relayedDir, itemName(900)), JSON.stringify({ ...item, id: ulid(), cursor: 900, device: "" }));
    expect((await look())!.items.map((i) => i.group)).toEqual(["alert", "alert", "ci"]);
    // Not once the person withdrew the trust, or the breaker paused the device.
    await setDevicePolicy(s.mesh, devices[1]!.device.id, "hold");
    // They are still there, so what was told of them is not forgotten.
    expect(await look()).toMatchObject({ items: [{ group: "ci" }], ids: [expect.any(String), expect.any(String), expect.any(String)], whole: true });
    await setDevicePolicy(s.mesh, devices[1]!.device.id, "deliver-relayed");
    // A session that stopped gets none; one another process runs does.
    await s.stop();
    expect(await look()).toBeUndefined();
    await fs.writeFile(s.files.liveLock, String(LIVE_PID));
    expect(await look()).toMatchObject({ session: s.sid, items: [{ group: "alert" }, { group: "alert" }, { group: "ci" }] });
    // Only now: while it runs here, the session writes this file itself, and its next write would undo this one.
    await fs.writeFile(s.files.breakerPath, JSON.stringify({ pauses: [{ from: "alerts@two", peer: devices[1]!.device.id, rule: "peer", count: 1, limit: 1, minutes: 1, at: Date.now(), until: Date.now() + 60_000, auto: true, told: [] }], released: {}, lifts: [], counts: {}, wakes: {} }));
    expect((await look())!.items.map((i) => i.group)).toEqual(["ci"]);
    await fs.rm(s.files.liveLock);
  }, 20_000);

  it("counts an item once while a sweep moves it, not one that was read, and says when one could not be read", async () => {
    const dir = join(await scratch("spool"), "spool");
    const spool = new Spool(dir, FS, 0);
    const put = async (at: string, cursor: number, id: string) => {
      await fs.mkdir(at, { recursive: true });
      await fs.writeFile(join(at, itemName(cursor)), JSON.stringify({ ...base, cursor, id, from: "ci", device: "", rendered: "" }));
    };
    await put(dir, 1, "moving");
    await put(spool.relayedDir, 1, "moving");
    await put(dir, 2, "read");
    await put(dir, 3, "new");
    // A quiet notice waits in the box too, and is no relayed item.
    await fs.writeFile(join(spool.relayedDir, itemName(4)), JSON.stringify({ ...base, relayed: undefined, quiet: true, cursor: 4, id: "notice", from: "x", device: "", rendered: "" }));
    await spool.take(2);
    const now = async (of = spool) => ((r) => ({ waiting: r.waiting.map((i) => i.id), ids: r.ids, whole: r.whole }))(await of.relayedNow());
    expect(await now()).toEqual({ waiting: ["moving", "new"], ids: ["moving", "read", "new"], whole: true });
    // Windows only: a file that is busy for longer than a moment.
    const real = fs.readFile;
    for (const [where, ids] of [[dir, ["moving", "read"]], [spool.relayedDir, ["moving", "read", "new"]]] as const) {
      const path = join(where, itemName(where === dir ? 3 : 1));
      const spy = vi.spyOn(fs, "readFile").mockImplementation(((p: string, ...rest: []) => (p === path ? Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" })) : real(p, ...rest))) as typeof fs.readFile);
      expect(await now(new Spool(dir, { ...FS, platform: "win32" }, 0))).toMatchObject({ ids, whole: false });
      spy.mockRestore();
    }
  });
});
