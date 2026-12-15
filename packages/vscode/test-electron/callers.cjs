// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Runs inside the Extension Development Host with a second extension loaded beside this one
// (test-electron/caller), against the fake events process. That extension calls every command
// worldinmotion contributes, as any installed extension could, and the person's dialogs are
// stubbed so nothing here can click them. Two passes:
//
//   1. Every command with forged nodes (objects shaped like this extension's own, and strings),
//      with every dialog stubbed to answer yes to a decision: none is shown a decision, and no
//      person-only request reaches the client.
//   2. Every command with no argument, with each modal dismissed (Escape) and each pick or box
//      answered: no person-only request reaches the client either, since each one waits for a
//      modal click.

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vscode = require("vscode");

/**
 * The person's decisions: each is sent only after a click in a modal. (An invite is made from a
 * pick, with no modal: it admits no one, which takes the comparison code typed in Admit.)
 */
const PERSON_OPS = new Set(["approve", "refuse", "trust", "untrust", "resume", "admit", "forget", "unforget", "ci-allow", "ci-remove", "create", "join"]);
/** Commands that open a terminal or restart the client: not a decision, and not run here. */
const SKIP = new Set(["worldinmotion.startSigner", "worldinmotion.crashReportsOn", "worldinmotion.crashReportsOff", "worldinmotion.restart", "worldinmotion.runSelfTest", "worldinmotion.showLog"]);
const YES = /^(Approve|Refuse|Allow|Remove|Trust|Untrust|Resume|Forget|Admit|Add|Create|Join|Bring)/;

async function waitFor(what, check, ms = 20_000) {
  const until = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const requests = () =>
  readFileSync(process.env.WIM_FAKE_LOG, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));

const title = (i) => (typeof i === "string" ? i : i?.title ?? i?.label ?? "");

/** Replaces the person's dialogs for one pass; returns what each was asked, and a restore. */
function stub(answer) {
  const w = vscode.window;
  const names = ["showWarningMessage", "showInformationMessage", "showErrorMessage", "showQuickPick", "showInputBox", "showOpenDialog"];
  const original = Object.fromEntries(names.map((n) => [n, w[n]]));
  const asked = [];
  for (const n of ["showWarningMessage", "showInformationMessage", "showErrorMessage"]) {
    w[n] = (message, ...rest) => {
      const options = typeof rest[0] === "object" && rest[0] !== null && !("title" in rest[0]) ? rest.shift() : undefined;
      asked.push({ kind: n, message, modal: options?.modal === true, items: rest.map(title) });
      return Promise.resolve(answer.message(rest));
    };
  }
  w.showQuickPick = async (items) => (asked.push({ kind: "pick" }), answer.pick(await items));
  w.showInputBox = (options) => (asked.push({ kind: "box", title: options?.title }), Promise.resolve(answer.box(options)));
  w.showOpenDialog = () => (asked.push({ kind: "open" }), Promise.resolve(undefined));
  return { asked, restore: () => Object.assign(w, original) };
}

exports.run = async function run() {
  const ext = vscode.extensions.getExtension("distronode.worldinmotion");
  const caller = vscode.extensions.getExtension("test.wim-test-caller");
  assert.ok(ext && caller, "both extensions are loaded in the development host");
  const api = await ext.activate();
  const other = await caller.activate();
  await waitFor("the Held tree", () => api.held.getChildren().length === 1);
  await waitFor("the CI rules", () => api.store.ci !== undefined && !("refused" in api.store.ci) && api.ci.getChildren().length === 1);
  const commands = ext.packageJSON.contributes.commands.map((c) => c.command).filter((c) => !SKIP.has(c));
  const start = requests().length;
  const personOps = () => requests().slice(start).filter((r) => PERSON_OPS.has(r.op));

  // 1. Forged nodes, with every dialog answering yes to a decision.
  const held = api.store.held.values().next().value;
  const forged = [
    { kind: "held", session: held.session, id: held.id },
    { kind: "heldSet", key: [...api.store.heldSets()][0].key },
    { kind: "ciRule", id: api.store.ci.rules[0].id },
    { kind: "device", name: "buildbox" },
    { kind: "session", address: "coder@buildbox" },
    { kind: "offline", address: "coder@buildbox" },
    held.id,
    "buildbox",
    { label: "buildbox" },
  ];
  const yes = stub({
    message: (items) => items.find((i) => YES.test(title(i))),
    pick: () => undefined,
    box: () => undefined,
  });
  try {
    for (const command of commands.filter((c) => !["worldinmotion.approveEverything", "worldinmotion.refuseEverything", "worldinmotion.ciAllow"].includes(c))) {
      for (const node of forged) await other.call(command, node);
    }
  } finally {
    yes.restore();
  }
  assert.deepEqual(yes.asked.filter((a) => a.modal), [], "no decision is shown for a forged node");
  assert.deepEqual(personOps(), [], "no person-only request for a forged node");
  console.log(`smoke(callers): ${commands.length - 3} commands called with ${forged.length} forged arguments each: no decision shown, no person-only request`);

  // 2. No argument, every modal dismissed, every pick and box answered.
  const no = stub({
    message: () => undefined,
    pick: (items) => items[0],
    box: (options) => (options?.prompt?.includes("owner/repo") || options?.placeHolder === "group/project" ? "group/other" : "main"),
  });
  try {
    for (const command of commands) await other.call(command);
  } finally {
    no.restore();
  }
  const modals = no.asked.filter((a) => a.modal).map((a) => a.message);
  assert.ok(modals.some((m) => m.startsWith("Allow CI notices")), `Allow a Repository... reached its modal: ${JSON.stringify(modals)}`);
  assert.ok(modals.some((m) => m.startsWith("Sender 1 of 1: Approve")), `Approve Everything Held... reached its modal: ${JSON.stringify(modals)}`);
  assert.deepEqual(personOps(), [], "no person-only request without a click in a modal");
  console.log(`smoke(callers): ${commands.length} commands called with no argument, ${modals.length} modals dismissed: no person-only request`);
};
