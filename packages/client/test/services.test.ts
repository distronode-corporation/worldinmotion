// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim bot`, `wim ci`, `wim a2a` and `wim alerts` on their connection: what waited for them while they
// were away, however long they take to start, and a refusal for good.

import { Budget, MODEL_FAILED } from "@worldinmotion/bot";
import { CLOSE } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MeshSession } from "../src/client.ts";
import * as gateway from "../src/run-a2a.ts";
import { makeMesh, openSession, RelayHarness, run, scratch, sleep, term, until, type TestDevice } from "./helpers.ts";

/** How long a service takes to set itself up: reading its ledger, its certificate. */
let slowly = 0;
vi.mock("../src/run-a2a.ts", async (original) => {
  const real = await original<typeof gateway>();
  return { ...real, runGateway: async (...args: Parameters<typeof real.runGateway>) => (await sleep(slowly), real.runGateway(...args)) };
});

const open: MeshSession[] = [];
afterEach(async () => {
  slowly = 0;
  vi.restoreAllMocks();
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

async function world() {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
  const dir = await scratch("services");
  const file = async (name: string, config: object): Promise<string> => {
    await fs.writeFile(join(dir, name), JSON.stringify(config));
    return join(dir, name);
  };
  return {
    relay,
    mesh,
    devices,
    bot: await file("bot.json", { model: "ollama:tiny", ollama: { baseUrl: "http://127.0.0.1:1" }, budget: { ledgerPath: join(dir, "ledger.json"), dailyTokens: 100_000 } }),
    a2a: await file("a2a.json", { outbound: { agents: [{ name: "a2a", cardUrl: "http://127.0.0.1:1/card" }] } }),
    ci: await file("ci.json", { statePath: join(dir, "ci-state.json"), sources: [{ type: "github", owner: "o", repo: "r" }] }),
  };
}

/** A command that runs until stopped. */
function start(d: TestDevice, relay: RelayHarness, ...args: string[]) {
  const t = term(d.root, relay, { fetch: (async () => new Response("[]")) as typeof fetch }, { WIM_ALERTS_TOKEN: "t".repeat(40) });
  const done = run(t, ...args);
  return { t, done, up: () => until(() => t.out.some((l) => / running as /.test(l)), 5000, `${args[0]!} to run`) };
}

describe("a service", () => {
  it.each(["bot", "a2a"] as const)("wim %s answers what waited for it, however long it takes to start", async (which) => {
    const w = await world();
    const config = w[which];
    const first = start(w.devices[0]!, w.relay, which, config);
    await first.up();
    first.t.stop.abort();
    expect(await first.done).toBe(0);
    const peer = await openSession(w.devices[1]!, w.mesh, w.relay, { name: "peer" });
    open.push(peer);
    const sent = await peer.send(`${which}@one`, "while you were away", { kind: "task" });
    expect(sent.results).toMatchObject([{ status: "queued" }]);
    slowly = 400;
    const real = Budget.open.bind(Budget);
    vi.spyOn(Budget, "open").mockImplementation(async (o) => (await sleep(slowly), real(o)));
    const again = start(w.devices[0]!, w.relay, which, config);
    // What a service writes is relayed text, which the peer's device holds for its person.
    await until(async () => (await peer.held.count()) === 1, 5000, "an answer");
    expect((await peer.held.list())[0]!.entry).toMatchObject({ kind: "result", reply_to: sent.id, ...(which === "bot" ? { text: MODEL_FAILED } : {}) });
    again.t.stop.abort();
    expect(await again.done).toBe(0);
  }, 20_000);

  it.each(["bot", "a2a", "ci", "alerts"] as const)("wim %s ends with an error once the relay refuses it for good", async (which) => {
    const w = await world();
    const args = which === "alerts" ? ["alerts", "serve", "--to", "peer@two", "--listen", "127.0.0.1:0"] : [which, w[which]];
    const s = start(w.devices[0]!, w.relay, ...args);
    await s.up();
    w.relay.dropAll(CLOSE.revoked);
    const code = await Promise.race([s.done, sleep(3000).then(() => "still running")]);
    s.t.stop.abort();
    await s.done;
    expect(code).toBe(1);
    expect(s.t.err.at(-1)).toMatch(/^wim: .*revoked/);
  });
});
