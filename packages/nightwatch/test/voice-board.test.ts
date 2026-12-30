// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { Authority } from "../src/voice/access.ts";
import { Board, type BoardOptions, type ReadOnlyMesh } from "../src/voice/board.ts";
import type { Peer, Snapshot } from "../src/voice/dialogue.ts";
import { Clock, scratch } from "./helpers.ts";

const person = { workspace: "sandbox", region: "local", demo: true, person: "judge" };
const north: Peer = { id: "p1", name: "north" };
const south: Peer = { id: "p2", name: "south" };
const alert: Snapshot = { id: "a", state: "active", since: 1000, severe: true, service: "checkout" };
function open(path: string) {
  const db = new DatabaseSync(path);
  onTestFinished(() => db.close());
  return db;
}
function fixture() {
  const path = join(scratch(), "check.db");
  const db = open(path);
  const clock = new Clock();
  const permitted = vi.fn<BoardOptions["permitted"]>(() => true);
  const available = vi.fn(() => true);
  const eligible = vi.fn(() => [north, south]);
  const check = vi.fn<ReadOnlyMesh["check"]>(async (_, { receipt, incident }) => ({ receipt, incident, observed: clock.t, fact: "checkout" }));
  const config: BoardOptions = {
    db, now: clock.now, subject: person, mesh: { eligible, check }, permitted, available,
    snapshots: () => [alert], commit: async (_, verify) => verify(),
  };
  const board = new Board(config);
  const tools = board.tools();
  const auth = new Authority({ ...person, now: clock.now, allowed: () => true });
  const login = () => auth.redeem("call", auth.issue("call", person, [{ action: "ack", incident: "a" }, ...[north, south].map((p) => ({ action: "investigate" as const, incident: "a", peer: p.id }))]))!;
  const user = login();
  return { path, db, config, board, tools, auth, user, login, clock, permitted, available, eligible, check };
}

it("distinguishes fresh, conflicting, stale and missing observations and rejects mismatched results", async () => {
  const { tools, eligible, check, clock, available } = fixture();
  const inspect = (s = new AbortController().signal) => tools.inspect("a", "impact", s);
  expect(await inspect()).toBe("checkout");
  expect(await tools.inspect("a", "change", new AbortController().signal)).toBe("missing");
  check.mockImplementationOnce(async (_, { receipt, incident }) => ({ receipt, incident, fact: "healthy", observed: clock.t }));
  expect(await inspect()).toBe("conflict");
  eligible.mockReturnValue([north]);
  for (const [override, expected] of [
    [{ observed: clock.t - 300000 }, "stale"], [{ observed: clock.t + 1 }, "stale"], [{ fact: "release" }, "missing"],
    [{ incident: "b" }, "missing"], [{ receipt: "b" }, "missing"], [{ fact: "private" }, "missing"], [{ text: "private" }, "missing"],
  ] as const) {
    check.mockImplementationOnce(async (_, { receipt, incident }) => ({ receipt, incident, fact: "healthy", observed: clock.t, ...override }));
    expect(await inspect()).toBe(expected);
  }
  expect(await inspect(AbortSignal.abort())).toBe("missing");
  eligible.mockReturnValueOnce([north]).mockReturnValueOnce([]);
  expect(await inspect()).toBe("missing");
  available.mockReturnValue(false);
  expect(tools.peers("a")).toEqual([]);
  expect(await inspect()).toBe("missing");
});

it("persists only one receipt and the eventual result, even after hang-up, restart and reconnect", async () => {
  const { db, path, config, login, auth, tools, user, board, check, clock } = fixture();
  expect(tools.incidents(user)).toEqual([alert]);
  expect(tools.resume(user, alert)).toBe("new");
  expect(tools.investigate(user, "a", north)).toBe("queued");
  const first = board.receipt(user, "a")!;
  expect(first.owner).toBe(north.id);
  expect(tools.investigate(user, "a", north)).toBe("queued");
  await Promise.resolve();
  expect(tools.result(user, "a")).toBe("running");
  auth.close("call");
  await board.idle();
  expect(check).toHaveBeenCalledTimes(1);
  expect(tools.result(user, "a")).toBe("none");
  const copy = new Board({ ...config, db: open(path) });
  const back = login();
  expect(copy.receipt(back, "a")).toMatchObject({ receipt: first.receipt, state: "checkout", observed: clock.t });
  expect(copy.tools().resume(back, alert)).toBe("checkout");
  expect(copy.tools().resume(back, alert)).toBe("unchanged");
  expect(copy.tools().resume(back, { ...alert, id: "b" })).toBe("new");
  expect(copy.tools().resume(back, { ...alert, state: "resolved" })).toBe("checkout");
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()!.n).toBe(1);
  clock.t += 300000;
  const later = login();
  expect(copy.tools().result(later, "a")).toBe("stale");
  expect(copy.tools().investigate(later, "a", south)).toBe("queued");
  await copy.idle();
  clock.t += 86400000;
  expect(copy.tools().resume(login(), alert)).toBe("new");
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()!.n).toBe(0);
});

it("reassigns an offline job, updates a pending callback and never reports dispatch as success", async () => {
  const { tools, user, board, check, config } = fixture();
  check.mockRejectedValueOnce(new Error("offline"));
  tools.resume(user, alert);
  tools.investigate(user, "a", north);
  const old = board.receipt(user, "a")!;
  await board.idle();
  expect(tools.result(user, "a")).toBe("offline");
  expect(tools.investigate(user, "a", south)).toBe("queued");
  const replacement = board.receipt(user, "a")!;
  expect(replacement.receipt).not.toBe(old.receipt);
  expect(replacement.owner).toBe(south.id);
  expect(tools.resume(user, alert)).toBe("unchanged");
  await board.idle();
  expect(tools.resume(user, alert)).toBe("checkout");
  expect(await tools.ack(user, "a")).toBe(true);
  expect(await tools.ack(user, "a")).toBe(false);
  expect(tools.resume(user, { ...alert, state: "acknowledged" })).toBe("unchanged");
  const other = new Board({ ...config, subject: { ...person, workspace: "other" } });
  expect(other.tools().incidents(user)).toEqual([]);
  expect(other.tools().resume(user, alert)).toBe("none");
  other.forget();
  expect(tools.result(user, "a")).toBe("checkout");
  board.forget();
  expect(tools.result(user, "a")).toBe("none");
});

it("rechecks revoked permissions, offline devices and pending deletion before running", async () => {
  const { board, tools, user, eligible, permitted, check, available, db, login } = fixture();
  eligible.mockReturnValueOnce([]);
  expect(tools.investigate(user, "a", north)).toBe("offline");
  permitted.mockImplementation((_, action) => action === "read");
  expect(tools.investigate(user, "a", north)).toBe("offline");
  expect(await tools.ack(user, "a")).toBe(false);
  permitted.mockReturnValue(false);
  expect(await tools.ack(user, "a")).toBe(false);
  expect(tools.investigate(user, "a", north)).toBe("offline");
  permitted.mockReturnValue(true);
  tools.investigate(user, "a", north);
  available.mockReturnValue(false);
  await board.idle();
  available.mockReturnValue(true);
  expect(tools.investigate(user, "a", north)).toBe("offline");
  tools.investigate(login(), "a", north);
  permitted.mockReturnValueOnce(true).mockReturnValueOnce(false);
  await board.idle();
  tools.investigate(login(), "a", north);
  board.forget();
  await board.idle();
  expect(check).not.toHaveBeenCalled();
  tools.investigate(login(), "a", north);
  db.exec("DROP TABLE jobs");
  await board.idle();
  expect(check).not.toHaveBeenCalled();
});
