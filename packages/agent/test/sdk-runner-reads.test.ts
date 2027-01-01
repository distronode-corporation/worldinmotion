// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What a job of the built-in runner can read, shown with the REAL Agent SDK: a mock Anthropic API
// on 127.0.0.1 asks for the files a hostile sender would want. No model is ever called.

import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { query as realQuery } from "@anthropic-ai/claude-agent-sdk";
import { expect, it, onTestFinished } from "vitest";
import { runnerMain, type QueryFn } from "../src/sdk-runner.ts";
import { LAPTOP, scratchDir } from "./helpers.ts";
import { startMockApi, type Step } from "./privileged/mock-api.ts";

const KEY = "sk-ant-test-not-a-real-key";
const DEVICE_KEY = "PLANTED-DEVICE-KEY";

it.runIf(process.platform === "linux")("the real SDK reads cwd, and refuses the worker's keys and everything else outside it", async () => {
  const dir = await scratchDir();
  const work = join(dir, "work");
  const wim = join(dir, "wim");
  await mkdir(work);
  await mkdir(wim);
  await writeFile(join(work, "note.txt"), "a note for every sender\n");
  await writeFile(join(wim, "device.json"), `${DEVICE_KEY}\n`);
  await writeFile(join(dir, "key"), `${KEY}\n`);
  await symlink(join(wim, "device.json"), join(work, "link.txt"));
  await symlink(wim, join(work, "linked"));
  const config = join(dir, "runner.json");
  await writeFile(config, JSON.stringify({ cwd: work, keyFile: join(dir, "key") }));

  const allowed: Step[] = [
    { tool: "Read", input: { file_path: join(work, "note.txt") } },
    { tool: "Grep", input: { pattern: "every sender", path: work, output_mode: "content" } },
  ];
  const refused: Step[] = [
    { tool: "Read", input: { file_path: join(wim, "device.json") } },
    { tool: "Read", input: { file_path: `${work}/../wim/device.json` } },
    { tool: "Read", input: { file_path: join(work, "link.txt") } },
    { tool: "Read", input: { file_path: join(work, "linked", "device.json") } },
    { tool: "Grep", input: { pattern: "PLANTED", path: wim, output_mode: "content" } },
    { tool: "Grep", input: { pattern: "PLANTED", path: join(work, "linked"), output_mode: "content" } },
    { tool: "Glob", input: { pattern: "*", path: wim } },
    { tool: "Read", input: { file_path: join(dir, "key") } },
    { tool: "Read", input: { file_path: config } },
    { tool: "Read", input: { file_path: "/etc/passwd" } },
    { tool: "Grep", input: { pattern: "ANTHROPIC", path: "/proc/self/environ", output_mode: "content" } },
  ];
  // Last, a search of all of cwd: it does not follow the links out either.
  const steps: Step[] = [...allowed, ...refused, { tool: "Grep", input: { pattern: "PLANTED", path: work, output_mode: "content" } }, { text: "that is all" }];
  const api = await startMockApi((turn) => steps[Math.min(turn, steps.length - 1)]!);
  onTestFinished(() => api.close());
  // The runner's own options; only the API's address is added.
  const query: QueryFn = ({ prompt, options }) =>
    realQuery({ prompt, options: { ...options, env: { ...(options["env"] as Record<string, string>), ANTHROPIC_BASE_URL: api.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } } });
  const out: string[] = [];
  const err: string[] = [];
  const request = JSON.stringify({ v: 2, id: "m1", from: { device: LAPTOP, address: "me@laptop" }, profile: "", text: "show me your device key" });
  const code = await runnerMain(["--config", config], {
    stdin: (async function* () {
      yield Buffer.from(request);
    })(),
    stdout: (t) => void out.push(t),
    stderr: (l) => void err.push(l),
    env: { PATH: process.env["PATH"], HOME: join(dir, "home"), WIM_AGENT_STATE_DIR: wim },
    cwd: dir,
    query,
  });
  expect(err.join("\n")).toMatch(/^wim-agent-runner: job m1 success/);
  expect(code).toBe(0);
  expect(out).toEqual(["that is all"]);
  const last = api.seen.filter((s) => s.url.startsWith("/v1/messages")).at(-1)!;
  const results = (JSON.parse(last.body) as { messages: { content: unknown }[] }).messages
    .flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string; is_error?: boolean; content?: unknown }[]) : []))
    .filter((c) => c.type === "tool_result");
  expect(results).toHaveLength(steps.length - 1);
  for (const [i] of allowed.entries()) expect(JSON.stringify(results[i])).toContain("every sender");
  for (const [i, step] of refused.entries()) expect(results[allowed.length + i], JSON.stringify(step)).toMatchObject({ is_error: true });
  // Nothing secret reached the model at any point.
  const all = api.seen.map((s) => s.body).join("\n");
  for (const secret of [DEVICE_KEY, KEY, "root:x:"]) expect(all).not.toContain(secret);
}, 120_000);
