// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createInterface } from "node:readline/promises";
import { lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { E164, TwilioProvider } from "@worldinmotion/nightwatch";
import { Limits } from "@worldinmotion/nightwatch/voice/budget";
import { intentModel } from "@worldinmotion/nightwatch/voice/model";
import { rehearsal } from "../../packages/client/src/voice-rehearsal.ts";
import { judgeDemo, type DemoOptions } from "../../packages/client/src/voice-demo.ts";

// Explicit opt-in to the chosen demo mode. Never accept an arbitrary endpoint,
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
  const outbound = process.argv[2] === "--owner-rehearsal";
  if ((!outbound && process.argv[2] !== "--inbound-demo") || !process.stdout.isTTY || !process.stdin.isTTY) {
    throw new Error("Use an attended terminal and select a demo mode");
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
    const options: DemoOptions = {
      db, limits, account: env.VOICE_DEMO_ACCOUNT, authToken: env.VOICE_DEMO_TOKEN,
      origin: env.VOICE_DEMO_ORIGIN, number: env.VOICE_DEMO_NUMBER, enabled: () => enabled,
      model: intentModel("http://127.0.0.1:8080/v1/chat/completions", env.VOICE_DEMO_MODEL, fetch),
      deliver: (pin) => process.stdout.write(`Synthetic incident only. Give this code to the verified judge privately: ${pin}\n`),
      log: (line) => process.stdout.write(line + "\n"), metric: () => undefined,
    };
    const demo = outbound ? await rehearsal({
      ...options,
      destination: z.string().regex(E164).parse(process.env.VOICE_REHEARSAL_TO),
      carrier: new TwilioProvider({
        accountSid: env.VOICE_DEMO_ACCOUNT,
        keySid: z.string().regex(/^SK[0-9a-f]{32}$/).parse(process.env.VOICE_REHEARSAL_KEY_SID),
        keySecret: z.string().min(16).parse(process.env.VOICE_REHEARSAL_KEY_SECRET),
      }, { fetch, now: Date.now }),
    }) : await judgeDemo(options);
    try {
      demo.server.listen(8787, "127.0.0.1");
      await once(demo.server, "listening");
      process.stdout.write("Demo on loopback port 8787. Ctrl-C stops this scenario.\n");
      if ("begin" in demo && typeof demo.begin === "function") {
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        const prompt = "One paid call. Type CALL followed by a space and the approved last four digits, or Enter to cancel: ";
        try {
          const expected = "CALL " + process.env.VOICE_REHEARSAL_TO!.slice(-4);
          if ((await Promise.race([terminal.question(prompt), stop])) !== expected) return;
        } finally {
          terminal.close();
        }
        await Promise.race([demo.begin(), stop]);
        if (!enabled) return;
        process.stdout.write("Ready for the verified return call.\n");
      }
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
