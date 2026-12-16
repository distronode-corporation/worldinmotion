// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The CI Rules view and its decisions, and Approve/Refuse Everything Held: each runs only from a
// node this extension issued or a command the person ran, shows what it does in a modal whose
// default decides nothing, and sends exactly what was shown.

import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as actions from "../src/actions.ts";
import { RequestError } from "../src/process.ts";
import { ciList, ciPreview, parseLine, type CiList } from "../src/protocol.ts";
import { Store } from "../src/state.ts";
import { agentLine, NO_BOUNDARY, statusText } from "../src/status.ts";
import { CiRulesView, Nodes, type Node } from "../src/tree.ts";
import { fake, ThemeIcon, TreeItem } from "./fake-vscode.ts";
import { heldRow, hello, mesh, NOW } from "./helpers.ts";

type Call = { op: string; args: Record<string, unknown>; timeoutMs: number | undefined };

const RULE = { id: "01J0000000000000000000000A", via: "github", repo: "octo/deploys", ref: "refs/heads/main", workflow: "deploy.yml" };
const LINES = ["Allowing CI notices to this device:", "  github  octo/deploys  refs/heads/main  workflow deploy.yml"];
const DIGEST = "D".repeat(43);

/**
 * A CI list as the client answers one: without the signer every rule is honoured; with it (`signer`
 * true), R2 is one it has not approved.
 */
const list = (over: Partial<CiList> = {}): CiList => ({
  signer: false,
  recipient: "R".repeat(22),
  rules: [
    { id: "R1", via: "github", repo: "octo/deploys", ref: "refs/heads/main", line: "github  octo/deploys  refs/heads/main  workflow deploy.yml", honoured: true },
    { id: "R2", via: "gitlab", repo: "group/project", ref: "refs/tags/v*", line: "gitlab  group/project  refs/tags/v*", honoured: over.signer !== true },
  ],
  ...over,
});

/** A store after hello (keys where given) with `ci` loaded, and a client answering by op. */
function deps(opts: { keys?: "signer"; ci?: CiList; answer?: (c: Call) => Promise<unknown> } = {}) {
  const store = opts.keys === undefined ? mesh() : withSigner();
  if (opts.ci !== undefined) store.setCi(opts.ci);
  const calls: Call[] = [];
  const answer =
    opts.answer ??
    (async (c: Call) => {
      if (c.op === "ci-list") return list({ signer: opts.keys === "signer" });
      if (c.op === "ci-preview") return { rule: RULE, lines: LINES, digest: DIGEST, signer: opts.keys === "signer" };
      return {};
    });
  const d: actions.Deps = {
    store,
    nodes: new Nodes(),
    now: () => NOW,
    invited: new Set(),
    notMine: new Set(),
    code: () => "123456",
    client: {
      request: (op, args = {}, timeoutMs) => {
        const c = { op, args, timeoutMs };
        calls.push(c);
        return answer(c);
      },
    },
  };
  return { d, calls, store };
}

function withSigner(): Store {
  const s = mesh();
  s.apply({ ...hello(), keys: "signer" } as never);
  return s;
}

const pick = (label: string) => (items: readonly unknown[]) => items.find((i) => (i as { label: string }).label === label);
const ops = (calls: Call[]) => calls.map((c) => c.op);
const warnings = () => fake.state.messages.filter((m) => m.level === "warning");

beforeEach(() => fake.reset());

describe("the CI rule protocol", () => {
  it("reads ci-list and ci-preview answers, and throws on a wrong shape", () => {
    expect(ciList({ signer: true, recipient: "r", why: "w", rules: [{ id: "a", via: "github", repo: "o/r", ref: "refs/heads/x", line: "l", honoured: false }] })).toEqual({ signer: true, recipient: "r", why: "w", rules: [{ id: "a", via: "github", repo: "o/r", ref: "refs/heads/x", line: "l", honoured: false }] });
    expect(ciList({ signer: false, recipient: "r", rules: [] })).toEqual({ signer: false, recipient: "r", rules: [] });
    expect(() => ciList({ signer: false, recipient: "r", rules: [{ id: "a" }] })).toThrow();
    expect(() => ciList(null)).toThrow();
    expect(ciPreview({ rule: RULE, lines: LINES, digest: DIGEST, signer: false })).toEqual({ rule: RULE, lines: LINES, digest: DIGEST, signer: false });
    expect(() => ciPreview({ rule: "x", lines: LINES, digest: DIGEST, signer: false })).toThrow();
    expect(() => ciPreview({ rule: RULE, lines: [1], digest: DIGEST, signer: false })).toThrow();
  });

  it("keeps the agent variable a hello names, and ignores an empty or wrong one", () => {
    const line = (agent: unknown) => JSON.stringify({ v: 1, type: "hello", at: NOW, version: "2.0.0", device: { name: "l", id: "i" }, session: "vscode@l", relay: "r", mesh: "m", agent });
    const ev = (agent: unknown) => (parseLine(line(agent)) as { kind: "event"; event: Record<string, unknown> }).event;
    expect(ev("CLAUDECODE")).toMatchObject({ type: "hello", agent: "CLAUDECODE" });
    expect(ev("").agent).toBeUndefined();
    expect(ev(7).agent).toBeUndefined();
    const s = new Store();
    s.apply(ev("CODEX_SANDBOX") as never);
    expect(s.hello!.agent).toBe("CODEX_SANDBOX");
    s.apply(ev(undefined) as never);
    expect(s.hello).not.toHaveProperty("agent");
  });
});

describe("the status item", () => {
  it("says approvals are not a security boundary without the signer, and warns under an agent's variables", () => {
    const s = mesh();
    expect(statusText(s).tooltip).toContain(NO_BOUNDARY);
    expect(withSigner().hello!.keys).toBe("signer");
    expect(statusText(withSigner()).tooltip).not.toContain(NO_BOUNDARY);
    s.apply({ ...hello(), agent: "CLAUDECODE" } as never);
    const t = statusText(s);
    expect(t.text).toContain("$(warning) agent environment");
    expect(t.warn).toBe(true);
    expect(t.tooltip).toContain(agentLine("CLAUDECODE"));
    expect(agentLine("$(x)‮")).not.toContain("‮");
  });
});

describe("CiRulesView", () => {
  const item = (v: CiRulesView, n: Node) => v.getTreeItem(n) as unknown as TreeItem;

  it("lists the rules, marks one the signer has not approved, and shows nothing before or after a refusal", () => {
    const s = mesh();
    const nodes = new Nodes();
    const v = new CiRulesView(s, nodes, () => NOW);
    expect(v.getChildren()).toEqual([]);
    s.setCi(list({ signer: true, why: "it was added without the signer's approval" }));
    const [a, b] = v.getChildren();
    expect(v.getChildren(a)).toEqual([]);
    expect(a).toBe(nodes.ciRule("R1"));
    expect(item(v, a!)).toMatchObject({ label: "github octo/deploys", description: "refs/heads/main", contextValue: "ciRule", id: "ciRule:R1" });
    expect((item(v, a!).iconPath as ThemeIcon).id).toBe("github-action");
    expect(item(v, a!).tooltip).toContain("Jobs that match it can send your sessions information-only notices.");
    const unapproved = item(v, b!);
    expect(unapproved).toMatchObject({ description: "refs/tags/v* · not approved in the signer", contextValue: "ciRule.unapproved" });
    expect((unapproved.iconPath as ThemeIcon).id).toBe("warning");
    // A rule that counts shows its provider: GitHub's icon only for a GitHub rule.
    s.setCi(list({ rules: list().rules.map((r) => ({ ...r, honoured: true })) }));
    expect((item(v, b!).iconPath as ThemeIcon).id).toBe("server-process");
    s.setCi(list({ signer: true, why: "it was added without the signer's approval" }));
    expect(unapproved.tooltip).toContain("Not honoured: it was added without the signer's approval. Approve Again asks the signer.");
    s.setCi(list({ signer: true }));
    expect(item(v, b!).tooltip).toContain("Not honoured: the signer has not approved it.");
    // A node whose rule is gone draws as removed, and offers nothing.
    s.setCi(list({ rules: [] }));
    expect(item(v, a!)).toMatchObject({ label: "(removed)", contextValue: undefined });
    s.setCi({ refused: "no" });
    expect(v.getChildren()).toEqual([]);
    expect(item(v, a!).label).toBe("(removed)");
    s.reset();
    expect(s.ci).toBeUndefined();
  });

  it("never draws an icon, a link or Markdown from a rule's text", () => {
    const s = mesh();
    const v = new CiRulesView(s, new Nodes(), () => NOW);
    s.setCi(list({ rules: [{ id: "X", via: "$(zap)", repo: "o/[r](command:x)", ref: "$(bug)", line: "$(alert)", honoured: true }] }));
    const it = item(v, v.getChildren()[0]!);
    expect(String(it.label)).not.toContain("$(");
    expect(it.description).not.toContain("$(");
  });
});

describe("loadCi", () => {
  it("keeps the list, or the refusal's words", async () => {
    const { d, store } = deps();
    await actions.loadCi(d);
    expect(store.ci).toEqual(list());
    const refused = deps({
      answer: async () => {
        throw new RequestError("refused", "ci-list is the person's: this events process runs with an agent's variables (CLAUDECODE)");
      },
    });
    await actions.loadCi(refused.d);
    expect(refused.store.ci).toEqual({ refused: "ci-list is the person's: this events process runs with an agent's variables (CLAUDECODE)" });
    const odd = deps({
      answer: async () => {
        throw "down";
      },
    });
    await actions.loadCi(odd.d);
    expect(odd.store.ci).toEqual({ refused: "down" });
  });

  it("drops an answer that arrives after the events process was restarted", async () => {
    let answer!: (v: unknown) => void;
    let fail!: (e: unknown) => void;
    const { d, store } = deps({ answer: () => new Promise((res, rej) => ((answer = res), (fail = rej))) });
    const first = actions.loadCi(d);
    store.reset();
    answer(list());
    await first;
    expect(store.ci).toBeUndefined();
    const second = actions.loadCi(d);
    store.reset();
    fail(new RequestError("error", "the wim events process stopped"));
    await second;
    expect(store.ci).toBeUndefined();
  });

  it("is answered by the test client's preview from an unapproved rule only, as the real client answers", async () => {
    const { spawn } = await import("node:child_process");
    const fixture = fileURLToPath(new URL("./fixtures/fake-wim.mjs", import.meta.url));
    const child = spawn(process.execPath, [fixture, "events", "--json", "--as", "vscode"], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, WIM_FAKE_KEYS: "signer" } });
    let out = "";
    child.stdout.on("data", (b: Buffer) => (out += b.toString()));
    let n = 0;
    type Answer = { ok: boolean; result: Record<string, unknown>; error: { code: string } };
    // Settles on the answer to `id`, or fails when the fixture exits or errs first, or after 10 seconds.
    const answer = async (id: string, op: string): Promise<Answer> => {
      const mark = `"id":"${id}"`;
      let check: ReturnType<typeof setInterval> | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let stopped: (() => void) | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          stopped = () => reject(new Error(`the fixture stopped before answering ${op}`));
          child.once("exit", stopped);
          child.once("error", stopped);
          deadline = setTimeout(() => reject(new Error(`no answer to ${op}`)), 10_000);
          check = setInterval(() => out.includes(mark) && resolve(), 20);
        });
      } finally {
        clearInterval(check);
        clearTimeout(deadline);
        child.off("exit", stopped!);
        child.off("error", stopped!);
      }
      return JSON.parse(out.split("\n").find((l) => l.includes(mark))!);
    };
    const request = async (op: string, args: Record<string, unknown>): Promise<Answer> => {
      const id = `r${++n}`;
      child.stdin.write(`${JSON.stringify({ v: 1, id, op, args })}\n`);
      return answer(id, op);
    };
    try {
      expect(await request("ci-list", {})).toMatchObject({ ok: true, result: { signer: true, rules: [{ id: "01FAKECIRULE0000000000000U", honoured: false }] } });
      expect(await request("ci-preview", { from: "01NOSUCHRULE00000000000000" })).toMatchObject({ ok: false, error: { code: "not_found" } });
      // The fake's one rule the signer has not approved: previewed again under a new id.
      const again = await request("ci-preview", { from: "01FAKECIRULE0000000000000U" });
      expect(again).toMatchObject({ ok: true, result: { rule: { via: "gitlab", repo: "group/project", ref: "refs/heads/main" } } });
      expect(await request("ci-allow", { rule: again.result["rule"], digest: again.result["digest"] })).toMatchObject({ ok: true });
      // An allowed rule is not one to approve again.
      expect(await request("ci-preview", { from: (again.result["rule"] as { id: string }).id })).toMatchObject({ ok: false, error: { code: "not_found" } });
      // An answer the fixture never gives fails once it exits (it does at the end of its input), rather than waiting on.
      child.stdin.end();
      await expect(answer("never", "ci-list")).rejects.toThrow("the fixture stopped before answering ci-list");
    } finally {
      child.kill();
    }
  });

  it("is answered by the test client without the signer with every rule honoured, as the real client answers", async () => {
    const { spawn } = await import("node:child_process");
    const fixture = fileURLToPath(new URL("./fixtures/fake-wim.mjs", import.meta.url));
    const { WIM_FAKE_KEYS: _keys, ...env } = process.env;
    const child = spawn(process.execPath, [fixture, "events", "--json", "--as", "vscode"], { stdio: ["pipe", "pipe", "ignore"], env });
    let out = "";
    child.stdout.on("data", (b: Buffer) => (out += b.toString()));
    child.stdin.write(`${JSON.stringify({ v: 1, id: "l", op: "ci-list", args: {} })}\n${JSON.stringify({ v: 1, id: "p", op: "ci-preview", args: { from: "01FAKECIRULE0000000000000U" } })}\n`);
    try {
      await vi.waitFor(() => expect(out).toContain('"id":"p"'), { timeout: 10_000, interval: 20 });
    } finally {
      child.stdin.end();
      child.kill();
    }
    const lines = out.split("\n").filter((l) => l.includes('"type"')).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.find((l) => l["type"] === "hello")).not.toHaveProperty("keys");
    expect(lines.find((l) => l["id"] === "l")).toMatchObject({ ok: true, result: { signer: false, rules: [{ honoured: true }] } });
    expect(lines.find((l) => l["id"] === "l")!["result"]).not.toHaveProperty("why");
    expect(lines.find((l) => l["id"] === "p")).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

describe("Allow a Repository...", () => {
  /** Answers every step of the inputs for a GitHub rule. */
  const github = () => {
    fake.state.quickPickAnswers.push(pick("GitHub"));
    fake.state.inputAnswers.push("octo/deploys");
    fake.state.quickPickAnswers.push(pick("A branch"));
    fake.state.inputAnswers.push("main", "deploy.yml");
  };

  it("sends nothing when the person stops at any step", async () => {
    const { d, calls } = deps();
    await actions.ciAllow(d);
    fake.state.quickPickAnswers.push(pick("GitHub"));
    await actions.ciAllow(d);
    fake.state.quickPickAnswers.push(pick("GitHub"));
    fake.state.inputAnswers.push("octo/deploys");
    await actions.ciAllow(d);
    fake.state.quickPickAnswers.push(pick("GitHub"));
    fake.state.inputAnswers.push("octo/deploys");
    fake.state.quickPickAnswers.push(pick("A tag"));
    await actions.ciAllow(d);
    fake.state.quickPickAnswers.push(pick("GitHub"));
    fake.state.inputAnswers.push("octo/deploys");
    fake.state.quickPickAnswers.push(pick("A branch"));
    fake.state.inputAnswers.push("main");
    await actions.ciAllow(d);
    expect(calls).toEqual([]);
    // The repository box checks its shape before anything is sent.
    const validate = fake.state.inputBoxes[0]!.validateInput!;
    expect(validate("octo")).toBe("owner/repo");
    expect(validate("octo/deploys")).toBeUndefined();
  });

  it("previews the rule, defaults to Do not allow, and allows nothing unless Allow is clicked", async () => {
    const { d, calls } = deps();
    github();
    fake.state.messageAnswers.push("Do not allow");
    await actions.ciAllow(d);
    expect(calls.map((c) => [c.op, c.args])).toEqual([["ci-preview", { via: "github", repo: "octo/deploys", ref: "main", workflow: "deploy.yml" }]]);
    const shown = warnings()[0]!;
    expect(shown.message).toBe("Allow CI notices to this device under this rule?");
    expect((shown.options as { modal: boolean }).modal).toBe(true);
    // VS Code's default button is the first that is not the close affordance.
    expect(shown.raw[0]).toBe(actions.DONT_ALLOW);
    expect(shown.items).toEqual(["Do not allow", "Allow", "Cancel"]);
    const detail = (shown.options as { detail: string }).detail;
    for (const l of LINES) expect(detail).toContain(l);
    expect(detail).toContain("Without the signer, allowing here is not a security boundary");
    github();
    await actions.ciAllow(d);
    expect(ops(calls)).toEqual(["ci-preview", "ci-preview"]);
  });

  it("sends ci-allow with exactly the rule and digest shown, then reloads the list", async () => {
    const { d, calls, store } = deps();
    fake.state.quickPickAnswers.push(pick("GitLab"));
    fake.state.inputAnswers.push("group/project");
    fake.state.quickPickAnswers.push(pick("A tag"));
    fake.state.inputAnswers.push("v*");
    fake.state.messageAnswers.push("Allow");
    await actions.ciAllow(d);
    expect(calls.map((c) => [c.op, c.args])).toEqual([
      ["ci-preview", { via: "gitlab", repo: "group/project", tag: "v*" }],
      ["ci-allow", { rule: RULE, digest: DIGEST }],
      ["ci-list", {}],
    ]);
    expect(fake.state.messages.find((m) => m.level === "info")!.message).toBe("worldinmotion: allowed. Sessions of this device that are running tell the relay now.");
    expect(store.ci).toEqual(list());
  });

  it("with the keys in the signer: says the signer asks next, and sends the code it shows here", async () => {
    const { d, calls } = deps({ keys: "signer" });
    github();
    fake.state.messageAnswers.push("Allow");
    await actions.ciAllow(d);
    expect((warnings()[0]!.options as { detail: string }).detail).toContain("The signer asks you to confirm it next, with a code shown here.");
    expect(calls[1]).toMatchObject({ op: "ci-allow", args: { rule: RULE, digest: DIGEST, code: "123456" } });
    expect(fake.state.messages.some((m) => m.message === "worldinmotion: confirm it in the signer, only if the signer shows the code 123456.")).toBe(true);
    // An answer without `line` (no 1.x copy kept, or a client before it said so) says nothing more.
    expect(fake.state.messages.filter((m) => m.message.includes("1.x"))).toEqual([]);
  });

  it("says where the first signed write kept the 1.x rules file, in the client's words", async () => {
    const line = "The CI rules file is now in the 2.0 format, which 1.x cannot read. A copy of the 1.x file is kept at /h/ci-rules.1x-backup.json; no client reads it.\u001b[2J";
    const { d } = deps({
      keys: "signer",
      answer: async (c) => {
        if (c.op === "ci-preview") return { rule: RULE, lines: LINES, digest: DIGEST, signer: true };
        if (c.op === "ci-allow") return { id: RULE.id, kept: "/h/ci-rules.1x-backup.json", line };
        return list({ signer: true });
      },
    });
    github();
    fake.state.messageAnswers.push("Allow");
    await actions.ciAllow(d);
    const said = fake.state.messages.find((m) => m.message.includes("1.x"))!;
    expect(said.message.startsWith("worldinmotion: The CI rules file is now in the 2.0 format")).toBe(true);
    expect(said.message).not.toContain("\u001b");
  });

  it("says why a preview or an allow failed, in the client's words", async () => {
    const refused = deps({
      answer: async () => {
        throw new RequestError("refused", "ci-preview is the person's: this events process runs with an agent's variables (CLAUDECODE)");
      },
    });
    github();
    await actions.ciAllow(refused.d);
    expect(ops(refused.calls)).toEqual(["ci-preview"]);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: could not check that rule: refused: ci-preview is the person's: this events process runs with an agent's variables (CLAUDECODE)");
    const stale = deps({
      answer: async (c) => {
        if (c.op === "ci-preview") return { rule: RULE, lines: LINES, digest: DIGEST, signer: false };
        if (c.op === "ci-list") return list();
        throw new RequestError("stale", "preview it again");
      },
    });
    github();
    fake.state.messageAnswers.push("Allow");
    await actions.ciAllow(stale.d);
    expect(ops(stale.calls)).toEqual(["ci-preview", "ci-allow", "ci-list"]);
    expect(fake.state.messages.some((m) => m.message === "worldinmotion: could not allow it: stale: preview it again")).toBe(true);
  });
});

describe("Approve Again and Remove", () => {
  it("act only on a rule node this extension issued, for a rule it lists", async () => {
    const { d, calls } = deps({ ci: list() });
    // Forged nodes, a node of another kind, an id not listed, no argument: nothing is asked or sent.
    for (const arg of [{ kind: "ciRule", id: "R2" }, { kind: "ciRule", id: "R1" }, d.nodes.held("vscode@laptop", "R2"), d.nodes.ciRule("R9"), undefined, "R2", null]) {
      await actions.ciApproveAgain(d, arg);
      await actions.ciRemove(d, arg);
    }
    // Approve Again on a rule that is already honoured: nothing.
    await actions.ciApproveAgain(d, d.nodes.ciRule("R1"));
    expect(calls).toEqual([]);
    expect(fake.state.messages).toEqual([]);
    // Nothing listed, or a refusal: nothing.
    for (const ci of [undefined, { refused: "no" }] as const) {
      const other = deps();
      if (ci !== undefined) other.store.setCi(ci);
      await actions.ciApproveAgain(other.d, other.d.nodes.ciRule("R2"));
      await actions.ciRemove(other.d, other.d.nodes.ciRule("R2"));
      expect(other.calls).toEqual([]);
    }
  });

  it("Approve Again previews the rule from its id, then allows what was shown", async () => {
    const { d, calls } = deps({ keys: "signer", ci: list({ signer: true }) });
    fake.state.messageAnswers.push("Allow");
    await actions.ciApproveAgain(d, d.nodes.ciRule("R2"));
    expect(calls.map((c) => [c.op, c.args])).toEqual([
      ["ci-preview", { from: "R2" }],
      ["ci-allow", { rule: RULE, digest: DIGEST, code: "123456" }],
      ["ci-list", {}],
    ]);
  });

  it("Remove defaults to Keep it; a removal sends the id, with a code only for a rule the signer approved", async () => {
    const { d, calls } = deps({ keys: "signer", ci: list({ signer: true }) });
    fake.state.messageAnswers.push("Keep it");
    await actions.ciRemove(d, d.nodes.ciRule("R1"));
    await actions.ciRemove(d, d.nodes.ciRule("R1"));
    const shown = warnings()[0]!;
    expect(shown.message).toBe("Remove this CI rule?");
    expect(shown.raw[0]).toBe(actions.KEEP_RULE);
    expect(shown.items).toEqual(["Keep it", "Remove", "Cancel"]);
    expect((shown.options as { detail: string }).detail).toBe("github  octo/deploys  refs/heads/main  workflow deploy.yml\n\nIts notices are dropped from now on; held ones stay held.");
    expect(calls).toEqual([]);
    fake.state.messageAnswers.push("Remove");
    await actions.ciRemove(d, d.nodes.ciRule("R1"));
    fake.state.messageAnswers.push("Remove");
    await actions.ciRemove(d, d.nodes.ciRule("R2"));
    expect(calls.map((c) => [c.op, c.args])).toEqual([
      ["ci-remove", { id: "R1", code: "123456" }],
      ["ci-list", {}],
      ["ci-remove", { id: "R2" }],
      ["ci-list", {}],
    ]);
    expect(fake.state.messages.filter((m) => m.message === "worldinmotion: removed.")).toHaveLength(2);
  });

  it("says why a removal failed", async () => {
    const { d } = deps({
      ci: list(),
      answer: async (c) => {
        if (c.op === "ci-list") return list();
        throw new RequestError("needs_signer", "declined");
      },
    });
    fake.state.messageAnswers.push("Remove");
    await actions.ciRemove(d, d.nodes.ciRule("R1"));
    expect(fake.state.messages.some((m) => m.message === "worldinmotion: could not remove it: needs_signer: declined")).toBe(true);
  });
});

describe("Approve and Refuse Everything Held", () => {
  const sets = () =>
    mesh({
      held: [
        heldRow("a1", { set: "device:dev-a", set_title: "device a (device id dev-a)", from: "x@a", device: "dev-a" }),
        heldRow("a2", { set: "device:dev-a", set_title: "device a (device id dev-a)", from: "x@a", device: "dev-a", at: NOW + 1 }),
        heldRow("b1", { set: "device:dev-b", set_title: "device b (device id dev-b)", from: "y@b", device: "dev-b" }),
        heldRow("c1", { set: "device:dev-c", set_title: "device c (device id dev-c)", from: "z@c", device: "dev-c" }),
      ],
    });

  function run(store: Store) {
    const calls: Call[] = [];
    const d: actions.Deps = {
      store,
      nodes: new Nodes(),
      now: () => NOW,
      invited: new Set(),
      notMine: new Set(),
      client: {
        request: async (op, args = {}, timeoutMs) => {
          calls.push({ op, args, timeoutMs });
          return { decided: args.set };
        },
      },
    };
    return { d, calls };
  }

  it("asks each sender in its own modal, default Keep them held; Keep moves on, a decision sends only that set", async () => {
    const { d, calls } = run(sets());
    fake.state.messageAnswers.push("Keep them held", "Approve all 1", "Keep them held");
    await actions.approveEverything(d);
    const shown = warnings();
    expect(shown.map((m) => m.message)).toEqual([
      "Sender 1 of 3: Approve 2 messages held from device a (device id dev-a)?",
      "Sender 2 of 3: Approve 1 message held from device b (device id dev-b)?",
      "Sender 3 of 3: Approve 1 message held from device c (device id dev-c)?",
    ]);
    for (const m of shown) {
      expect(m.raw[0]).toBe(actions.KEEP);
      expect((m.options as { modal: boolean }).modal).toBe(true);
      expect(m.items).not.toContain(expect.stringMatching(/only this one/));
    }
    expect(calls.map((c) => [c.op, c.args])).toEqual([["approve", { held: "b1", set: ["b1"] }]]);
  });

  it("stops at Cancel or Escape, and never sends one request for more than one sender", async () => {
    const { d, calls } = run(sets());
    fake.state.messageAnswers.push("Refuse all 2", "Cancel");
    await actions.refuseEverything(d);
    expect(warnings()).toHaveLength(2);
    expect(calls.map((c) => [c.op, c.args])).toEqual([["refuse", { held: "a1", set: ["a1", "a2"] }]]);
    fake.reset();
    await actions.refuseEverything(d);
    expect(warnings()).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("skips a sender whose items were decided meanwhile, and says when nothing is held", async () => {
    const store = sets();
    const { d, calls } = run(store);
    fake.state.messageAnswers.push("Approve all 2");
    // The first decision's answer arrives and b's set goes before it is drawn.
    const request = d.client.request;
    d.client.request = async (op, args, t) => {
      const r = await request(op, args, t);
      store.apply({ type: "held", at: NOW, op: "remove", item: heldRow("b1", { set: "device:dev-b", from: "y@b", device: "dev-b" }) });
      return r;
    };
    fake.state.messageAnswers.push("Keep them held");
    await actions.approveEverything(d);
    expect(warnings().map((m) => m.message)).toEqual(["Sender 1 of 3: Approve 2 messages held from device a (device id dev-a)?", "Sender 3 of 3: Approve 1 message held from device c (device id dev-c)?"]);
    expect(calls).toHaveLength(1);
    const empty = run(mesh({ held: [] }));
    await actions.approveEverything(empty.d);
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "info", message: "worldinmotion: nothing is held for you." });
    expect(empty.calls).toEqual([]);
  });
});
