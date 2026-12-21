#!/usr/bin/env node

// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim-agent-live-check`: the live check of a CLI worker's reach (live-check.ts). It runs real jobs.
import { liveCheckMain, realLiveDeps } from "./live-check.ts";
process.exitCode = await liveCheckMain(process.argv.slice(2), realLiveDeps(process.env, (line: string) => void process.stdout.write(`${line}\n`)));
