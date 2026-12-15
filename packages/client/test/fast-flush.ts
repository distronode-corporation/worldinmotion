// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// A vitest setup file (vitest.config.ts): the client's writes skip the flush to disk in tests.
// A flush only matters when the machine loses power, which no test simulates, and the thousands
// the tests make were a large part of their time: without them six of the slowest files run in
// 28 s, not 52 s, on a laptop's SSD. Windows runners flush far more slowly, and by a different
// amount from run to run, so tests there ran past their timeouts (#231). fsx.test.ts and
// held-resume-ops.test.ts turn it back on, to check that every write still flushes.

import { durability } from "../src/fsx.ts";

durability.flush = false;
