// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Forget Session, Forget Device and Bring Back Forgotten Sessions... (#281): a local hide-list in
// the client, which the extension only asks for and never presents as a revocation.

import { beforeEach, describe, expect, it } from "vitest";
import * as actions from "../src/actions.ts";
import { RequestError } from "../src/process.ts";
import { parseLine, type ForgottenRow } from "../src/protocol.ts";
import { Store } from "../src/state.ts";
import { MeshView, Nodes } from "../src/tree.ts";
import { fake } from "./fake-vscode.ts";
import { mesh, NOW, session } from "./helpers.ts";

type Call = { op: string; args: Record<string, unknown> };

function deps(store: Store = mesh(), answer: (c: Call) => Promise<unknown> = async () => ({})) {
  const calls: Call[] = [];
  const d: actions.Deps = {
    store,
    nodes: new Nodes(),
    now: () => NOW,
    invited: new Set(),
    notMine: new Set(),
    client: {
      request: (op, args = {}) => {
        const c = { op, args };
        calls.push(c);
        return answer(c);
      },
    },
  };
  return { d, calls };
}

const last = () => fake.state.messages.at(-1);
const row = (address: string, over: Partial<ForgottenRow> = {}): ForgottenRow => ({ address, since: NOW - 5000, at: NOW - 100, ...over });

beforeEach(() => fake.reset());

describe("the forgotten rows in the protocol and the store", () => {
  const ev = (o: Record<string, unknown>) => parseLine(JSON.stringify({ v: 1, at: 5, ...o }));
  const base = { type: "snapshot", devices: [], sessions: [], rooms: [], leases: [], held: [], breakers: [] };

  it("parses a snapshot's forgotten rows (none from an older client) and the forgotten event", () => {
    const old = ev(base);
    expect(old.kind === "event" && old.event.type === "snapshot" && old.event.forgotten).toEqual([]);
    const snap = ev({ ...base, forgotten: [{ address: "a@b", sid: "s", since: 1, at: 2, device: true, extra: 1 }, { address: "c@b", since: 1, at: 2, device: false }] });
    expect(snap.kind === "event" && snap.event.type === "snapshot" && snap.event.forgotten).toEqual([{ address: "a@b", sid: "s", since: 1, at: 2, device: true }, { address: "c@b", since: 1, at: 2 }]);
    expect(ev({ type: "forgotten", entries: [{ address: "a@b", since: 1, at: 2 }] })).toEqual({ kind: "event", event: { type: "forgotten", at: 5, entries: [{ address: "a@b", since: 1, at: 2 }] } });
    expect(ev({ type: "forgotten", entries: "x" })).toEqual({ kind: "invalid", reason: "forgotten: entries is not a list" });
    expect(ev({ type: "forgotten", entries: [1] })).toEqual({ kind: "invalid", reason: "forgotten: forgotten is not an object" });
    expect(ev({ ...base, forgotten: [{ address: "a@b", since: "x", at: 2 }] })).toEqual({ kind: "invalid", reason: "snapshot: since is not a number" });
  });

  it("keeps the list from a snapshot and each forgotten event, and drops it on reset", () => {
    const s = mesh({ forgotten: [row("a@b")] });
    expect(s.forgotten).toEqual([row("a@b")]);
    s.apply({ type: "forgotten", at: NOW, entries: [row("c@d")] });
    expect(s.forgotten).toEqual([row("c@d")]);
    s.reset();
    expect(s.forgotten).toEqual([]);
  });

  it("marks an offline session, never this window's own, as one that can be forgotten", () => {
    const s = mesh();
    s.apply({ type: "peer", at: NOW, session: session("vscode@laptop", { status: "offline", local: true }) });
    const nodes = new Nodes();
    const v = new MeshView(s, nodes, () => NOW);
    expect(v.getTreeItem(nodes.session("tester@buildbox")).contextValue).toBe("session.offline");
    expect(v.getTreeItem(nodes.session("vscode@laptop")).contextValue).toBe("session");
    expect(v.getTreeItem(nodes.session("reviewer@laptop")).contextValue).toBe("session");
    // Paused by the breaker and offline: both Resume and Forget Session apply.
    s.apply({ type: "breaker", at: NOW, peer: "tester@buildbox", state: "tripped" });
    expect(v.getTreeItem(nodes.session("tester@buildbox")).contextValue).toBe("session.paused.offline");
  });
});

describe("Forget Session", () => {
  it("asks first, saying it only hides on this device and comes back online, then sends", async () => {
    const { d, calls } = deps();
    fake.state.messageAnswers.push("Forget");
    await actions.forgetSession(d, d.nodes.session("tester@buildbox"));
    const ask = fake.state.messages[0]!;
    expect(ask).toMatchObject({ level: "warning", message: 'Forget the session "tester@buildbox" on this device?', items: ["Forget"] });
    expect(ask.options).toMatchObject({ modal: true, detail: expect.stringContaining("listed again if it comes back online") });
    expect((ask.options as { detail: string }).detail).toContain("Nothing is revoked");
    expect(calls).toEqual([{ op: "forget-session", args: { address: "tester@buildbox" } }]);
    expect(last()!.message).toBe("worldinmotion: forgot tester@buildbox on this device. It is listed again if it comes back online.");
  });

  it("does nothing when cancelled, or for an online session, this window, an unknown one or a look-alike", async () => {
    const s = mesh();
    s.apply({ type: "peer", at: NOW, session: session("vscode@laptop", { status: "offline", local: true }) });
    const { d, calls } = deps(s);
    await actions.forgetSession(d, d.nodes.session("tester@buildbox"));
    await actions.forgetSession(d, d.nodes.session("coder@buildbox"));
    await actions.forgetSession(d, d.nodes.session("vscode@laptop"));
    await actions.forgetSession(d, d.nodes.session("gone@nowhere"));
    await actions.forgetSession(d, { kind: "session", address: "tester@buildbox" });
    // On standby: it would be listed again at its next check.
    s.apply({ type: "peer", at: NOW, session: session("codex-panel@buildbox", { status: "offline", check_in: { state: "standby", every: 15_000, last: NOW } }) });
    await actions.forgetSession(d, d.nodes.session("codex-panel@buildbox"));
    expect(calls).toEqual([]);
    expect(fake.state.messages.length).toBe(1);
  });

  it("reports a refusal", async () => {
    const { d } = deps(mesh(), async () => Promise.reject(new RequestError("online", "tester@buildbox is online")));
    fake.state.messageAnswers.push("Forget");
    await actions.forgetSession(d, d.nodes.session("tester@buildbox"));
    expect(last()).toMatchObject({ level: "error", message: "worldinmotion: could not forget tester@buildbox: online: tester@buildbox is online" });
  });
});

describe("Forget Device", () => {
  it("names the roster step that removes a device from the mesh, which forgetting never takes", async () => {
    const { d, calls } = deps(mesh(), async () => ({ device: "buildbox", forgotten: ["tester@buildbox"], online: ["coder@buildbox"], in_roster: true }));
    fake.state.messageAnswers.push("Forget");
    await actions.forgetDevice(d, d.nodes.device("buildbox"));
    const ask = fake.state.messages[0]!;
    expect(ask).toMatchObject({ message: 'Forget the device "buildbox" on this device?', options: { modal: true } });
    expect((ask.options as { detail: string }).detail).toContain("an admin runs wim devices revoke buildbox");
    expect(calls).toEqual([{ op: "forget-device", args: { device: "buildbox" } }]);
    expect(last()!.message).toBe(
      "worldinmotion: forgot 1 offline session of buildbox on this device. It stays in the mesh's roster: to remove it from the mesh, an admin runs wim devices revoke buildbox. Still listed, because online: coder@buildbox.",
    );
  });

  it("forgets a device no longer in the roster, without the roster line, and reads an odd answer as nothing", async () => {
    const s = mesh();
    s.apply({ type: "peer", at: NOW, session: session("old@attic", { status: "offline" }) });
    const answers = [{ forgotten: ["old@attic", "older@attic"], online: [], in_roster: false }, {}];
    const { d } = deps(s, async () => answers.shift());
    fake.state.messageAnswers.push("Forget", "Forget");
    await actions.forgetDevice(d, d.nodes.device("attic"));
    expect((fake.state.messages[0]!.options as { detail: string }).detail).not.toContain("wim devices revoke");
    expect(last()!.message).toBe("worldinmotion: forgot 2 offline sessions of attic on this device.");
    await actions.forgetDevice(d, d.nodes.device("attic"));
    expect(last()!.message).toBe("worldinmotion: forgot 0 offline sessions of attic on this device.");
  });

  it("does nothing when cancelled, for this device, or for a look-alike; and reports a refusal", async () => {
    const { d, calls } = deps(mesh(), async () => Promise.reject(new RequestError("not_found", "no device named buildbox")));
    await actions.forgetDevice(d, d.nodes.device("buildbox"));
    await actions.forgetDevice(d, d.nodes.device("laptop"));
    await actions.forgetDevice(d, { kind: "device", name: "buildbox" });
    expect(calls).toEqual([]);
    fake.state.messageAnswers.push("Forget");
    await actions.forgetDevice(d, d.nodes.device("buildbox"));
    expect(last()).toMatchObject({ level: "error", message: "worldinmotion: could not forget buildbox: not_found: no device named buildbox" });
  });
});

describe("Bring Back Forgotten Sessions...", () => {
  it("says when nothing is forgotten", async () => {
    const { d, calls } = deps();
    await actions.bringBack(d);
    expect(calls).toEqual([]);
    expect(last()!.message).toBe("worldinmotion: no sessions are forgotten on this device.");
  });

  it("offers the forgotten sessions and lists again the ones picked", async () => {
    const s = mesh({ forgotten: [row("z@attic", { device: true }), row("a@attic")] });
    const answers: unknown[] = [{ restored: ["a@attic"] }, { restored: "odd" }];
    const { d, calls } = deps(s, async () => answers.shift());
    fake.state.quickPickAnswers.push((items) => items, () => [], () => undefined);
    await actions.bringBack(d);
    const items = fake.state.quickPicks[0]!.items as { label: string; description: string }[];
    expect(items.map((i) => i.label)).toEqual(["a@attic", "z@attic"]);
    expect(items[1]!.description).toMatch(/^forgotten .+, with its device$/);
    expect(fake.state.quickPicks[0]!.options).toMatchObject({ canPickMany: true });
    expect(calls).toEqual([
      { op: "unforget", args: { address: "a@attic" } },
      { op: "unforget", args: { address: "z@attic" } },
    ]);
    expect(last()!.message).toBe("worldinmotion: no longer forgotten: a@attic. The Mesh view lists each unless the worldinmotion.hideOfflineAfterDays setting leaves it out for its age.");
    await actions.bringBack(d);
    await actions.bringBack(d);
    expect(calls.length).toBe(2);
  });

  it("says none when each was already back, and stops at a failure", async () => {
    const s = mesh({ forgotten: [row("a@attic"), row("b@attic")] });
    const { d } = deps(s, async () => ({ restored: [] }));
    fake.state.quickPickAnswers.push((items) => items);
    await actions.bringBack(d);
    expect(last()!.message).toBe("worldinmotion: none of them was still forgotten.");
    const failing = deps(s, async () => Promise.reject(new RequestError("damaged", "the file is damaged")));
    fake.state.quickPickAnswers.push((items) => items);
    await actions.bringBack(failing.d);
    expect(failing.calls.length).toBe(1);
    expect(last()).toMatchObject({ level: "error", message: "worldinmotion: could not bring back a@attic: damaged: the file is damaged" });
  });
});
