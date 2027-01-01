// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Writes cases.json: what the relay of 2.3.0 left in its database when it stopped after one statement
// of an event, and then ran on. It runs that version's own code, from a checkout of its tag whose
// dependencies are installed:
//
//   node packages/relay-core/test/stopped-2.3/make.ts <checkout of v2.3.0>
//
// Each tale is run whole, once for every statement of every step with the relay stopped right after it,
// and once for every two of these. A relay that stops, or that throws on what an earlier stop left, is started again on
// the same database; a sender whose message got no answer sends it again.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const old = process.argv[2]!;
const { Client, dev, Harness, MESH, sqlDb, T0 } = await import(join(old, "packages/relay-core/test/helpers.ts"));
const { migrate, SqlStore } = await import(join(old, "packages/relay-core/src/index.ts"));
const { createGenesisRoster, nextRoster } = await import(join(old, "packages/protocol/src/index.ts"));

/**
 * on, off: the writer connects, or goes. send, other: one of two sessions sends it a message. read: it takes what came.
 * ack: it takes what came and acknowledges it. back: the relay's clock is set back.
 */
type Step = "on" | "off" | "send" | "other" | "read" | "ack" | "back";
const TALES: Step[][] = [
  ["on", "off", "send", "on", "ack", "off", "other", "back", "other", "send"],
  ["on", "send", "ack", "other", "other", "off"],
  ["on", "send", "ack", "other", "read", "back", "other", "off"],
  ["on", "send", "other", "ack", "off", "other", "send", "on", "read", "other", "off"],
];
type Frame = { t: string; cursor: number; msg: { id: string; seq: number; from: { sid: string } } };

/** Runs a tale with stops, each after a statement of a step; returns what is left, or undefined if the last of them has no such statement. */
function run(tale: Step[], stops: [step: number, statement: number][]) {
  const raw = new DatabaseSync(":memory:");
  const db = sqlDb(raw);
  const exec = db.exec as (...a: unknown[]) => void;
  let left = Infinity;
  db.exec = (...a: unknown[]) => {
    if (left === 0) throw new Error("stopped");
    exec(...a);
    if (--left === 0) throw new Error("stopped");
  };
  migrate(db);
  const h = new Harness(new SqlStore(db, MESH));
  const admin = dev("admin", "admin");
  const laptop = dev("laptop");
  const genesis = createGenesisRoster({ name: "admin", keys: admin.keys, now: T0, meshId: MESH });
  h.sendFrame(h.open(), { t: "create", roster: genesis });
  const root = new Client(h, admin, "root");
  const second = new Client(h, admin, "second");
  root.connect();
  second.connect();
  root.frame({ t: "roster.publish", roster: nextRoster(genesis, { add: [laptop.record] }, admin, T0) });
  const writer = new Client(h, laptop, "writer");

  // What the writer holds: messages it took, by the rules of packages/client (an id once, and no
  // message older than one it took from the same sender), and its cursor.
  const taken: string[] = [];
  const held: { cursor: number; seqs: Record<string, number> } = { cursor: 0, seqs: {} };
  let inbox: Frame[] = [];
  let on = false;
  const unsent = new Map<typeof root, unknown>();
  const read = () => {
    for (const f of [...inbox.splice(0), ...(writer.conn.take() as Frame[])]) {
      if (f.t !== "deliver") continue;
      held.cursor = Math.max(held.cursor, f.cursor);
      const from = f.msg.from.sid;
      if (f.msg.seq <= (held.seqs[from] ?? 0)) continue;
      held.seqs[from] = f.msg.seq;
      taken.push(f.msg.id);
    }
  };
  const send = (from: typeof root) => {
    const f = unsent.get(from) ?? from.seal(["writer@laptop"]);
    unsent.set(from, f);
    h.sendFrame(from.conn, f);
    unsent.delete(from);
  };
  const connect = () => {
    on = true;
    inbox = writer.connect(held.cursor === 0 ? {} : { cursor: held.cursor });
  };
  const steps: Record<Step, () => void> = {
    on: connect,
    off: () => {
      if (!on) return;
      on = false;
      h.drop(writer.conn);
    },
    send: () => send(root),
    other: () => send(second),
    read,
    ack: () => {
      read();
      h.sendFrame(writer.conn, { t: "ack", cursor: held.cursor });
    },
    back: () => void (h.now -= 5000),
  };
  let hit = -1;
  tale.forEach((step, i) => {
    left = stops.find(([at]) => at === i)?.[1] ?? Infinity;
    try {
      steps[step]();
    } catch {
      if (left === 0) hit = i;
      left = Infinity;
      h.conns.clear();
      h.states.clear();
      h.hibernate();
      root.connect();
      second.connect();
      // The writer comes back by itself, unless it was about to go.
      if (on && tale[i + 1] === "off") on = false;
      if (on) connect();
    }
    left = Infinity;
  });
  if (stops.length > 0 && hit !== stops.at(-1)![0]) return undefined;
  const messages = (raw.prepare("SELECT sid, cur, id, kind, fromDevice, queuedAt, bytes, msg FROM queue ORDER BY rowid").all() as { msg: string }[]).map((m) => {
    // Of the sealed message, what the writer's rules need.
    const { id, from, seq } = JSON.parse(m.msg) as { id: string; from: unknown; seq: number };
    return { ...m, msg: JSON.stringify({ id, from, seq }) };
  });
  const session = raw.prepare("SELECT sid, device, name, kind, status, since, acked, delivered, nextCursor FROM sessions WHERE name = 'writer'").get();
  return { tale: tale.map((s, i) => `${s}${stops.filter(([at]) => at === i).map(([, n]) => ` (stopped after statement ${n})`).join("")}`).join(", "), session, queue: messages, held: { ...held, taken } };
}

const cases = TALES.flatMap((tale) => {
  /** What one more stop after step `from` leaves, for every statement there is. */
  const more = (stops: [number, number][], from: number) => {
    const out: { stops: [number, number][]; left: NonNullable<ReturnType<typeof run>> }[] = [];
    for (let i = from; i < tale.length; i++) {
      for (let n = 1; ; n++) {
        const next: [number, number][] = [...stops, [i, n]];
        const left = run(tale, next);
        if (left === undefined) break;
        out.push({ stops: next, left });
      }
    }
    return out;
  };
  const once = more([], 0);
  const twice = once.flatMap((o) => more(o.stops, o.stops[0]![0] + 1));
  // Of two stops, only what leaves mail at a cursor given out before: the rest looks like one stop or none.
  const reused = twice.filter(({ left: { session: s, queue } }) => queue.length > 0 && (queue[0] as unknown as { cur: number }).cur <= Math.max(Number(s?.["acked"]), Number(s?.["delivered"])));
  return [run(tale, [])!, ...[...once, ...reused].map((o) => o.left)];
});
// Many stops leave the same thing; each is kept once. Ids are new in every run, so senders go by their order here.
type Kept = { session: { acked: number; delivered: number; nextCursor: number } | undefined; queue: { cur: number; queuedAt: number; msg: string }[]; held: { cursor: number; taken: string[] } };
const shape = (c: Kept) => {
  const senders: string[] = [];
  const rows = c.queue.map((q) => {
    const { id, from, seq } = JSON.parse(q.msg) as { id: string; from: { sid: string }; seq: number };
    if (!senders.includes(from.sid)) senders.push(from.sid);
    return [q.cur, q.queuedAt, senders.indexOf(from.sid), seq, c.held.taken.includes(id)];
  });
  return JSON.stringify([c.session!.acked, c.session!.delivered, c.session!.nextCursor, c.held.cursor, rows]);
};
const kept = [...new Map((cases as unknown as Kept[]).filter((c) => c.session !== undefined && c.queue.length > 0).map((c) => [shape(c), c])).values()];
writeFileSync(join(import.meta.dirname, "cases.json"), `[\n${kept.map((c) => JSON.stringify(c)).join(",\n")}\n]\n`);
console.log(`${cases.length} runs, ${kept.length} kept`);
