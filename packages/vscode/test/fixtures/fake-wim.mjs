#!/usr/bin/env node
// A stand-in for `wim events --json` (docs/events.md, v 1), for the extension's tests and the
// integration smoke test. It holds a small fixed mesh, answers every request in the contract,
// and never touches keys or a relay.
//
//   WIM_FAKE_LOG       a file to append each request line to, so a test can see what arrived
//   WIM_FAKE_SCENARIO  "default"; "bad-version" (also writes a v 2 line); "exit-after-hello"
//                      (exits with code 3 after hello); "not-set-up" (exits with code 2 and the
//                      real client's line for a device that is not set up); "setup" (setup mode:
//                      a device in no mesh yet, whose `join` succeeds and ends the process, after
//                      which it starts in the mesh); "setup-fail" (setup mode, whose join fails
//                      after its code was shown); in setup mode `create` succeeds, says
//                      `created` (recovery "shown", or "not_collected" with WIM_FAKE_RECOVERY=lost)
//                      and ends, after which it starts in the mesh; with WIM_FAKE_RECOVERY=hold it
//                      keeps holding the code until it is stopped, and with =crash it exits
//                      (code 1) while holding it, never saying `created`; "third-device" (in the
//                      mesh, a device that buildbox added arrives after the snapshot); "third-snapshot"
//                      (that device is already in the snapshot, as when it joined while VS Code
//                      was closed, beside a trusted one buildbox added); "adder-later" (its row
//                      comes first without its adder, then with it, then once more unchanged);
//                      "untrust-later" (as third-snapshot, then the trusted one is untrusted);
//                      "agy-message" (an Antigravity session in this client's folder joins, and
//                      a session on this device sends it a message)
//   WIM_FAKE_TEST      for `test --json` (the self-test): see below
//   WIM_FAKE_AGENT     an agent variable's name: hello names it, and every decision of the
//                      person's (approve, refuse, trust, untrust, resume, ci-*) is refused, as the
//                      real client refuses them under an agent's variables
//   WIM_FAKE_KEYS      "signer": the device's keys are in the signer (hello says so), and its one
//                      CI rule is one the signer has not approved. Unset: no signer, so every
//                      CI rule is honoured, as the real client answers

import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const as = argv.includes("--as") ? argv[argv.indexOf("--as") + 1] : "vscode";
const scenario = process.env.WIM_FAKE_SCENARIO ?? "default";
const log = process.env.WIM_FAKE_LOG;

// `wim recovery show --wait` (the recovery terminal): a stand-in line with no code, then it waits
// for Enter, as the client does.
if (argv[0] === "recovery") {
  if (log !== undefined) appendFileSync(log, `${JSON.stringify({ op: "recovery", args: { argv } })}\n`);
  process.stdout.write("fake wim: the recovery code would be here. Press Enter once you have stored it.\n");
  await new Promise((resolve) => createInterface({ input: process.stdin }).once("line", resolve));
  process.exit(0);
}

// `wim test --json`: WIM_FAKE_TEST is "pass" (the default), "fail", "garbage" (no report, a line on
// stderr) or "hang" (runs until it is stopped).
if (argv[0] === "test") {
  const kind = process.env.WIM_FAKE_TEST ?? "pass";
  if (log !== undefined) appendFileSync(log, `${JSON.stringify({ op: "test", args: { argv } })}\n`);
  // "hang" runs until a line `stop` on stdin, then reports the run stopped, as the client does.
  if (kind === "hang") {
    await new Promise((resolve) => createInterface({ input: process.stdin }).on("line", (l) => l === "stop" && resolve()));
    process.stdout.write(`${JSON.stringify({ ok: false, ms: 1, steps: [{ name: "create the mesh", result: "fail", ms: 1, detail: "stopped" }, { name: "remove the sandbox", result: "pass", ms: 1 }] })}\n`);
    process.exit(1);
  }
  if (kind === "garbage") {
    process.stdout.write("not a report\n");
    process.stderr.write("wim: something went wrong\n");
    process.exit(1);
  }
  const step = (name, result, ms, detail) => ({ name, result, ms, ...(detail === undefined ? {} : { detail }) });
  const steps =
    kind === "fail"
      ? [step("create the mesh", "pass", 900), step("ping both directions", "fail", 5000, "no pong from qa@test-b"), step("mesh delete", "skip", 0, "an earlier step failed"), step("remove the sandbox", "pass", 12)]
      : [step("create the mesh", "pass", 900), step("ping both directions", "pass", 4100), step("remove the sandbox", "pass", 12)];
  const ok = kind !== "fail";
  process.stdout.write(`${JSON.stringify({ mode: "sandbox", full: false, ok, passed: 0, failed: 0, skipped: 0, ms: 6012, steps })}\n`);
  process.exit(ok ? 0 : 1);
}
// `wim night-watch <action> <config> ...` (the Night Watch view): logs its arguments; `status`
// prints a state with one source, an open wake and an open agent-confirm incident (as `--json`
// prints the state file), `check` refuses a file holding `refuse-me`, and every other action
// prints a line and succeeds.
if (argv[0] === "night-watch") {
  if (log !== undefined) appendFileSync(log, `${JSON.stringify({ op: "night-watch", args: { argv } })}\n`);
  if (argv[1] === "status") {
    const inc = (id, cls, status) => ({ id, key: id, class: cls, name: `Alert${id}`, severity: "critical", source: "prom", summary: "s", labels: {}, firstSeen: Date.now(), lastSeen: Date.now(), firing: true, status });
    const incidents = { a: inc("aaaaaaaaaa", "wake", "paging"), b: inc("bbbbbbbbbb", "agent-confirm", "confirming") };
    process.stdout.write(`${JSON.stringify({ v: 1, incidents, sources: { prom: { failures: 0, firing: 2 } }, morning: [], schedules: {}, heartbeat: Date.now(), ignored: 0 })}\n`);
  } else if (argv[1] === "check" && readFileSync(argv[2], "utf8").includes("refuse-me")) {
    process.stderr.write("wim night-watch: the config is refused\n");
    process.exit(2);
  } else process.stdout.write(`fake wim: night-watch ${argv[1]} done\n`);
  process.exit(0);
}
const self = `${as}@laptop`;
const start = Date.now();

const emit = (type, fields = {}) => process.stdout.write(`${JSON.stringify({ v: 1, type, at: Date.now(), ...fields })}\n`);
const respond = (id, result) => emit("response", { id, ok: true, result });
const fail = (id, code, message) => emit("response", { ...(id === undefined ? {} : { id }), ok: false, error: { code, message } });

const devices = new Map(
  [
    { name: "laptop", id: "dev-laptop", role: "admin", policy: "deliver", self: true },
    { name: "buildbox", id: "dev-buildbox", role: "member", policy: "hold", self: false },
  ].map((d) => [d.name, d]),
);
const sessions = [
  // Like the real client, its own card carries the directory it was started in.
  { address: self, kind: "vscode", status: "idle", since: start, rooms: [], card: { cwd: process.cwd() }, local: true },
  { address: "reviewer@laptop", sid: "s-reviewer", kind: "claude-code", status: "busy", since: start - 60_000, rooms: ["#ops"], card: { cwd: "/home/me/app", branch: "review" }, local: true },
  { address: "coder@buildbox", sid: "s-coder", kind: "gemini-cli", status: "idle", since: start - 120_000, rooms: ["#ops"], card: { cwd: "/srv/app", branch: "main", title: "Coder" }, local: false },
  { address: "tester@buildbox", kind: "bot", status: "offline", since: start - 3_600_000, rooms: [], local: false },
];
const held = new Map(
  [
    {
      id: "01JFAKEHELD000000000000001",
      session: self,
      from: "coder@buildbox",
      device: "buildbox",
      kind: "msg",
      at: start - 30_000,
      preview: "Could you look at the failing test in auth.ts?",
      reason: "policy",
    },
  ].map((h) => [h.id, h]),
);
// Devices waiting to join, by invite/id; the comparison code the fake admits is FAKE_CODE.
const joins = new Map();
/** Whether each invite was made for one of the person's own devices. */
const ownInvites = new Map();
const FAKE_CODE = "ABCDE-FGHJK";
const heldText = new Map([["01JFAKEHELD000000000000001", "Could you look at the failing test in auth.ts? It fails on main since this morning."]]);
const history = [
  { id: "01JFAKEMSG0000000000000001", dir: "in", session: "reviewer@laptop", peer: "coder@buildbox", device: "dev-buildbox", kind: "task", text: "Review the auth change, please.", at: start - 50_000 },
  { id: "01JFAKEMSG0000000000000002", dir: "out", session: "reviewer@laptop", peer: "coder@buildbox", to: ["coder@buildbox"], kind: "result", text: "Looks fine, one nit.", status: "done", reply_to: "01JFAKEMSG0000000000000001", at: start - 40_000 },
];
let nextMessage = 100;
const messageId = () => `01JFAKEMSG00000000000${String(nextMessage++).padStart(5, "0")}`;

const rooms = () => {
  const byRoom = new Map();
  for (const s of sessions) for (const r of s.rooms) byRoom.set(r, [...(byRoom.get(r) ?? []), s.address]);
  return [...byRoom].map(([name, members]) => ({ name, members }));
};
if (scenario === "third-snapshot" || scenario === "untrust-later") {
  for (const d of [
    { name: "desk", id: "dev-desk", role: "member", policy: "hold", self: false, added_by: "buildbox", added_by_id: "dev-buildbox" },
    { name: "ci", id: "dev-ci", role: "member", policy: "deliver", self: false, added_by: "buildbox", added_by_id: "dev-buildbox" },
  ]) devices.set(d.name, d);
}
const snapshot = () =>
  emit("snapshot", {
    devices: [...devices.values()],
    sessions,
    rooms: rooms(),
    leases: [{ name: "deploy", holder: "coder@buildbox", token: 1, expires_at: Date.now() + 5 * 60_000 }],
    held: [...held.values()],
    breakers: [],
    joins: [...joins.values()],
  });

const record = (message) => {
  history.push(message);
  emit("message", message);
};

function send(id, to, kind, text, extra = {}) {
  const list = Array.isArray(to) ? to : [to];
  const message = { id: messageId(), dir: "out", session: self, peer: list.join(","), to: list, kind, text, at: Date.now(), ...extra };
  record(message);
  respond(id, { id: message.id, results: list.map((t) => ({ to: t, status: "routed" })) });
  setTimeout(() => {
    for (const t of list) emit("receipt", { id: message.id, to: t, status: "delivered" });
  }, 25);
  // Each session it went to answers, so a UI sees an incoming message for its own session.
  setTimeout(() => {
    for (const t of list.filter((t) => !t.startsWith("#"))) {
      record({ id: messageId(), dir: "in", session: self, peer: t, device: `dev-${t.split("@")[1]}`, kind: "result", text: `Got it: ${text.slice(0, 40)}`, reply_to: message.id, at: Date.now() });
    }
  }, 50);
}

/** Whether the device's keys are in the signer (WIM_FAKE_KEYS). */
const signer = process.env.WIM_FAKE_KEYS === "signer";
/** The device's CI rules: one rule, which with the signer it has not approved until it is removed or approved again. */
const ciRules = [{ id: "01FAKECIRULE0000000000000U", via: "gitlab", repo: "group/project", ref: "refs/heads/main", line: "gitlab  group/project  refs/heads/main  protected refs only", honoured: !signer }];
/** Digests of previews shown, each taken once by ci-allow. */
const ciPreviews = new Map();
const agent = process.env.WIM_FAKE_AGENT;
const PERSON_OPS = new Set(["approve", "refuse", "trust", "untrust", "resume", "ci-list", "ci-preview", "ci-allow", "ci-remove"]);

function handle(line) {
  if (log !== undefined) appendFileSync(log, `${line}\n`);
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return fail(undefined, "input", "not JSON");
  }
  const { id, op, args = {} } = req;
  if (req.v !== 1 || typeof id !== "string") return fail(typeof id === "string" ? id : undefined, "input", "a request is { v: 1, id, op, args? }");
  if (agent !== undefined && PERSON_OPS.has(op)) return fail(id, "refused", `${op} is the person's: this events process runs with an agent's variables (${agent})`);
  switch (op) {
    case "snapshot":
      snapshot();
      return respond(id, {});
    case "history": {
      const limit = Math.min(args.limit ?? 50, 500);
      const rows = history.filter((m) => (args.session === undefined || m.session === args.session) && (args.peer === undefined || m.peer.split(",").includes(args.peer)));
      return respond(id, { messages: rows.slice(-limit) });
    }
    case "send":
      if (typeof args.text !== "string" || args.to === undefined) return fail(id, "input", "send needs to and text");
      if (/AKIA[0-9A-Z]{16}/.test(args.text)) return fail(id, "refused", "the text looks like it holds a secret");
      return send(id, args.to, args.kind ?? "msg", args.text);
    case "send_file": {
      if (typeof args.path !== "string" || !isAbsolute(args.path)) return fail(id, "input", "path must be absolute");
      let size;
      try {
        size = statSync(args.path).size;
      } catch {
        return fail(id, "input", "not a readable file");
      }
      const name = args.path.split(/[\\/]/).pop();
      return send(id, args.to, "file", "", { file: { name, size, mime: "application/octet-stream" } });
    }
    case "approve":
    case "refuse": {
      const item = held.get(args.held);
      if (item === undefined) return fail(id, "not_found", `no held message ${args.held}`);
      held.delete(item.id);
      emit("held", { op: "remove", item });
      if (op === "approve") record({ id: messageId(), dir: "in", session: item.session, peer: item.from, device: `dev-${item.device}`, kind: item.kind, text: heldText.get(item.id) ?? item.preview, at: Date.now() });
      return respond(id, {});
    }
    case "trust":
    case "untrust": {
      const d = devices.get(args.device);
      if (d === undefined || d.self) return fail(id, "not_found", `no device named ${args.device}`);
      d.policy = op === "untrust" ? "hold" : args.relayed === true ? "deliver-relayed" : "deliver";
      emit("device", d);
      return respond(id, { policy: d.policy });
    }
    case "ci-list": {
      const why = ciRules.some((r) => !r.honoured) ? { why: "it was added without the signer's approval" } : {};
      return respond(id, { signer, recipient: "dev-laptop", rules: ciRules, ...why });
    }
    case "ci-preview": {
      const from = args.from === undefined ? undefined : ciRules.find((r) => r.id === args.from && !r.honoured);
      if (args.from !== undefined && from === undefined) return fail(id, "not_found", "no CI rule waiting for the signer's approval has that id");
      const via = from?.via ?? args.via;
      const repo = from?.repo ?? args.repo;
      if (typeof via !== "string" || typeof repo !== "string") return fail(id, "input", "ci-preview takes via and repo, or from");
      const ref = from?.ref ?? (args.tag !== undefined ? `refs/tags/${args.tag}` : `refs/heads/${args.ref ?? "main"}`);
      const rule = { id: `01FAKECIRULE${String(nextMessage++).padStart(14, "0")}`, via, repo: repo.toLowerCase(), ref, ...(args.workflow === undefined ? {} : { workflow: args.workflow }) };
      const lines = ["Allowing CI notices to this device:", `  ${via}  ${rule.repo}  ${ref}`];
      const digest = `fake${String(nextMessage++).padStart(39, "0")}`;
      ciPreviews.set(digest, rule);
      return respond(id, { rule, lines, digest, signer });
    }
    case "ci-allow": {
      const rule = ciPreviews.get(args.digest);
      if (rule === undefined || JSON.stringify(rule) !== JSON.stringify(args.rule)) return fail(id, "stale", "that rule changed since it was shown, or was shown too long ago: preview it again");
      ciPreviews.delete(args.digest);
      const at = ciRules.findIndex((r) => r.via === rule.via && r.repo === rule.repo && r.ref === rule.ref);
      if (at >= 0) ciRules.splice(at, 1);
      ciRules.push({ id: rule.id, via: rule.via, repo: rule.repo, ref: rule.ref, line: `${rule.via}  ${rule.repo}  ${rule.ref}`, honoured: true });
      return respond(id, { id: rule.id });
    }
    case "ci-remove": {
      const at = ciRules.findIndex((r) => r.id === args.id);
      if (at < 0) return fail(id, "not_found", "no CI rule has that id (wim ci list)");
      ciRules.splice(at, 1);
      return respond(id, { removed: args.id });
    }
    case "resume":
      emit("breaker", { peer: args.peer, state: "resumed" });
      return respond(id, { released: 0 });
    case "invite": {
      const invite = `inv-${nextMessage++}`;
      ownInvites.set(invite, args?.own === true);
      respond(id, { code: `wim1_fake${invite}`, invite, exp: Date.now() + 3_600_000 });
      // The new device asks to join soon after.
      setTimeout(() => {
        const request = { name: "newbox", id: "dev-newbox", invite, at: Date.now(), exp: Date.now() + 3_600_000 };
        joins.set(`${invite}/dev-newbox`, request);
        emit("join", { op: "add", request });
      }, 30);
      return;
    }
    case "admit": {
      const request = [...joins.values()].find((j) => j.name === args.device);
      if (request === undefined) return fail(id, "not_found", `no device named ${args.device} is waiting to join`);
      if (String(args.code).toUpperCase() !== FAKE_CODE) return fail(id, "mismatch", "that is not the comparison code of this request");
      joins.delete(`${request.invite}/${request.id}`);
      emit("join", { op: "remove", request });
      // An own-device invite trusts the device it admits; this device added it.
      const trusted = ownInvites.get(request.invite) === true;
      const d = { name: request.name, id: request.id, role: "member", policy: trusted ? "deliver" : "hold", self: false, added_by: "laptop", added_by_id: "dev-laptop" };
      devices.set(d.name, d);
      emit("device", d);
      return respond(id, { device: request.name, trusted });
    }
    case "mesh-turn": {
      // As the client answers it: the session is then in a mesh turn (busy) until its turn end,
      // which this fake never reports, so a second mark is refused.
      if (typeof args.session !== "string") return fail(id, "input", "mesh-turn needs session");
      if (args.session === self) return fail(id, "self", "this events process's own session takes no turns");
      const target = sessions.find((s) => s.address === args.session && s.local && s.status !== "offline");
      if (target === undefined) return fail(id, "not_found", `no running session on this device has the address ${args.session}`);
      if (target.status === "busy") return fail(id, "busy", `${args.session} is in a turn`);
      target.status = "busy";
      return respond(id, { session: args.session, token: `turn-${args.session}` });
    }
    case "mesh-turn-release": {
      const marked = sessions.find((s) => `turn-${s.address}` === args.token && s.status === "busy");
      if (marked !== undefined) marked.status = "idle";
      return respond(id, { released: marked !== undefined });
    }
    default:
      return fail(id, "input", `unknown op ${op}`);
  }
}

process.stderr.write(`fake wim events for ${self} (scenario ${scenario})\n`);
if (scenario === "not-set-up") {
  process.stderr.write("wim: this device is not set up: run `wim init` first\n");
  process.exit(2);
}

const joinedMarker = log === undefined ? undefined : `${log}.joined`;
if ((scenario === "setup" || scenario === "setup-fail") && (joinedMarker === undefined || !existsSync(joinedMarker))) {
  setupMode();
} else {
  inMesh();
}

/** Setup mode (docs/events.md): a device in no mesh yet; only `join`. */
function setupMode() {
  emit("setup", { version: "0.0.0-fake", device: null });
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (line.trim() === "") return;
    if (log !== undefined) appendFileSync(log, `${line}\n`);
    const { id, op, args } = JSON.parse(line);
    if (op === "create") {
      // Holding: the device is in the mesh from now on. The marker is written before the answer,
      // since the extension may stop this process as soon as it reads it.
      const holds = process.env.WIM_FAKE_RECOVERY === "hold" || process.env.WIM_FAKE_RECOVERY === "crash";
      if (holds && joinedMarker !== undefined) writeFileSync(joinedMarker, "");
      respond(id, { device: { name: args?.name ?? "fresh", id: "dev-fresh" }, mesh: "f4ke…", relay: "relay.invalid" });
      if (process.env.WIM_FAKE_RECOVERY === "crash") setTimeout(() => process.exit(1), 50);
      if (holds) return;
      setTimeout(() => {
        if (joinedMarker !== undefined) writeFileSync(joinedMarker, "");
        emit("created", { mesh: "f4ke…", recovery: process.env.WIM_FAKE_RECOVERY === "lost" ? "not_collected" : "shown" });
        process.exit(0);
      }, 30);
      return;
    }
    if (op !== "join") return fail(id, "setup", "this device is in no mesh yet: create or join one first");
    respond(id, { device: { name: "fresh", id: "dev-fresh" }, code: FAKE_CODE });
    setTimeout(() => {
      if (scenario === "setup-fail") return emit("join_failed", { message: "the relay went away" });
      if (joinedMarker !== undefined) writeFileSync(joinedMarker, "");
      emit("joined", { mesh: "f4ke…", admitted_by: { name: "buildbox", id: "dev-buildbox" }, devices: [{ name: "buildbox", id: "dev-buildbox" }] });
      process.exit(0);
    }, 30);
  });
  rl.on("close", () => process.exit(0));
}

function inMesh() {
  emit("hello", { version: "0.0.0-fake", device: { name: "laptop", id: "dev-laptop" }, session: self, relay: "relay.invalid", mesh: "f4ke…", ...(signer ? { keys: "signer" } : {}), ...(agent === undefined ? {} : { agent }) });
  if (scenario === "exit-after-hello") process.exit(3);
  emit("connection", { state: "connecting" });
  emit("connection", { state: "open" });
  snapshot();
  // A newer client may add event types and fields; a UI ignores both.
  emit("weather", { sky: "clear" });
  emit("peer", { ...sessions[2], mood: "fine" });
  if (scenario === "bad-version") process.stdout.write(`${JSON.stringify({ v: 2, type: "hello", at: Date.now() })}\n`);
  // A message for a Claude Code tab on this device, not for this window's own session.
  if (scenario === "untrust-later") setTimeout(() => emit("device", { ...devices.get("ci"), policy: "hold" }), 100);
  if (scenario === "adder-later") {
    const desk = { name: "desk", id: "dev-desk", role: "member", policy: "hold", self: false };
    emit("device", desk);
    const known = { ...desk, added_by: "buildbox", added_by_id: "dev-buildbox" };
    devices.set(desk.name, known);
    emit("device", known);
    emit("device", known);
  }
  if (scenario === "third-device") {
    const desk = { name: "desk", id: "dev-desk", role: "member", policy: "hold", self: false, added_by: "buildbox", added_by_id: "dev-buildbox" };
    devices.set(desk.name, desk);
    emit("device", desk);
  }
  if (scenario === "agy-message") {
    // An Antigravity panel's session in the same folder as this client, then a message to it from
    // a session on this device.
    const agy = { address: "agy@laptop", sid: "s-agy", kind: "antigravity", status: "idle", since: Date.now(), rooms: [], card: { cwd: process.cwd() }, local: true };
    sessions.push(agy);
    emit("peer", agy);
    record({ id: messageId(), dir: "in", session: "agy@laptop", peer: "reviewer@laptop", device: "dev-laptop", kind: "msg", text: "for the agy panel", at: Date.now() });
  }
  if (scenario === "tab-message") record({ id: messageId(), dir: "in", session: "reviewer@laptop", peer: "coder@buildbox", device: "dev-buildbox", kind: "msg", text: "for the tab", at: Date.now() });

  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (line.trim() !== "") handle(line);
  });
  rl.on("close", () => process.exit(0));
}
