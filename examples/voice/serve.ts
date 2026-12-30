// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { E164 } from "@worldinmotion/nightwatch";
import { Limits } from "@worldinmotion/nightwatch/voice/budget";
import { intentModel } from "@worldinmotion/nightwatch/voice/model";
import { judgeDemo } from "../../packages/client/src/voice-demo.ts";

// Explicit opt-in to receive paid calls. Never accept an arbitrary endpoint,
// contact a real pager or read any existing device's mesh configuration.
const Config = z.object({
  VOICE_DEMO_DIR: z.string().refine(isAbsolute),
  VOICE_DEMO_ACCOUNT: z.string().regex(/^AC[0-9a-f]{32}$/),
  VOICE_DEMO_TOKEN: z.string().min(16),
  VOICE_DEMO_NUMBER: z.string().regex(E164),
  VOICE_DEMO_ORIGIN: z.string().regex(/^https:\/\/[a-z0-9.-]+$/),
  VOICE_DEMO_MODEL: z.string().min(1),
  VOICE_DEMO_CENTS_PER_MINUTE: z.coerce.number().int().positive(),
  VOICE_DEMO_DAILY_CENTS: z.coerce.number().int().positive(),
});

async function main() {
  if (process.argv[2] !== "--inbound-demo" || !process.stdout.isTTY || !process.stdin.isTTY) {
    throw new Error("Use an attended terminal and the explicit --inbound-demo switch");
  }
  const env = Config.parse(process.env);
  const limits = Limits.parse({
    seconds: 150, concurrent: 1, dailyCalls: 20,
    centsPerMinute: env.VOICE_DEMO_CENTS_PER_MINUTE, dailyCents: env.VOICE_DEMO_DAILY_CENTS,
  });
  const dir = env.VOICE_DEMO_DIR;
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Private directory required");
  process.umask(0o077);
  const db = new DatabaseSync(join(dir, "reservations.db"));
  let enabled = true;
  const stop = new Promise<void>((resolve) => {
    const halt = () => { enabled = false; resolve(); };
    process.once("SIGINT", halt);
    process.once("SIGTERM", halt);
  });
  try {
    const demo = await judgeDemo({
      db, limits, account: env.VOICE_DEMO_ACCOUNT, authToken: env.VOICE_DEMO_TOKEN,
      origin: env.VOICE_DEMO_ORIGIN, number: env.VOICE_DEMO_NUMBER, enabled: () => enabled,
      model: intentModel("http://127.0.0.1:8080/v1/chat/completions", env.VOICE_DEMO_MODEL, fetch),
      deliver: (pin) => process.stdout.write(`Synthetic incident only. Give this code to the verified judge privately: ${pin}\n`),
      log: () => undefined, metric: () => undefined,
    });
    try {
      demo.server.listen(8787, "127.0.0.1");
      await once(demo.server, "listening");
      process.stdout.write("Inbound demo on loopback port 8787. Ctrl-C stops this scenario.\n");
      await stop;
    } finally {
      await demo.close();
    }
  } finally {
    db.close();
  }
}

main().catch(() => {
  process.stderr.write("Demo stopped. Check the private directory, terminal, limits, configuration and ports.\n");
  process.exitCode = 1;
});
