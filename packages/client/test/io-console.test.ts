// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The person check on Windows when wim runs with no standard input at all (VS Code's Code.exe with
// ELECTRON_RUN_AS_NODE, #324): the console it is attached to may answer, a pipe or a redirect never.

import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { processIo, windowsConsole, type ConsoleOps, type Input, type Proc } from "../src/io.ts";
import { cannotConfirm } from "../src/secretout.ts";

const errno = (code: string) => Object.assign(new Error(code), { code });

/** A console stand-in: what was done to the system, and whether CONIN$ is a console. */
function system(o: { stdin?: "absent" | "present" | "EACCES"; conin?: "console" | "file" | "none" }) {
  const done: string[] = [];
  class Stream extends PassThrough {
    isTTY = true;
    constructor(fd: number) {
      super();
      done.push(`stream ${fd}`);
    }
  }
  const ops: ConsoleOps = {
    fstat: (fd) => {
      done.push(`fstat ${fd}`);
      if (o.stdin === "absent") throw errno("EBADF");
      if (o.stdin === "EACCES") throw errno("EACCES");
      return {};
    },
    open: (path, flags) => {
      done.push(`open ${path} ${flags}`);
      if (o.conin === "none") throw errno("ENOENT");
      return 9;
    },
    isatty: (fd) => (done.push(`isatty ${fd}`), o.conin === "console"),
    close: (fd) => void done.push(`close ${fd}`),
    Stream,
  };
  return { done, ops };
}

describe("windowsConsole", () => {
  it("takes the attached console, as a terminal, when a Windows process has no standard input at all", () => {
    const s = system({ stdin: "absent", conin: "console" });
    const input = windowsConsole("win32", s.ops);
    expect(input?.isTTY).toBe(true);
    expect(s.done).toEqual(["fstat 0", "open CONIN$ r+", "isatty 9", "stream 9"]);
  });

  it("never passes over a standard input that exists: a pipe, a redirected file or NUL is what an agent feeds in", () => {
    const s = system({ stdin: "present", conin: "console" });
    expect(windowsConsole("win32", s.ops)).toBeUndefined();
    expect(s.done).toEqual(["fstat 0"]);
  });

  it("refuses when stdin cannot be read for another reason, when there is no console, and when CONIN$ is not one", () => {
    const odd = system({ stdin: "EACCES", conin: "console" });
    expect(windowsConsole("win32", odd.ops)).toBeUndefined();
    expect(odd.done).toEqual(["fstat 0"]);
    const detached = system({ stdin: "absent", conin: "none" });
    expect(windowsConsole("win32", detached.ops)).toBeUndefined();
    expect(detached.done).toEqual(["fstat 0", "open CONIN$ r+"]);
    const file = system({ stdin: "absent", conin: "file" });
    expect(windowsConsole("win32", file.ops)).toBeUndefined();
    expect(file.done).toEqual(["fstat 0", "open CONIN$ r+", "isatty 9", "close 9"]);
  });

  it("is Windows only: elsewhere a missing stdin stays a refusal, and nothing is opened", () => {
    for (const platform of ["linux", "darwin"]) {
      const s = system({ stdin: "absent", conin: "console" });
      expect(windowsConsole(platform, s.ops)).toBeUndefined();
      expect(s.done).toEqual([]);
    }
  });
});

describe("processIo: where a person's answer comes from", () => {
  const proc = (stdin: Input, platform = "win32"): Proc =>
    ({ stdin, stdout: Object.assign(new PassThrough(), { isTTY: true }), stderr: new PassThrough(), platform, pid: 7, ppid: 1, cwd: () => "/", once: () => undefined, on: () => undefined }) as unknown as Proc;
  const machine = (console: (platform: string) => Input | undefined) => ({ homedir: () => "/h", hostname: () => "h", kill: () => undefined, wim: () => [], console });
  const env = {};

  it("asks the console, and lets the person through, when Windows gave the process no stdin (#324)", async () => {
    const s = system({ stdin: "absent", conin: "console" });
    let made: PassThrough | undefined;
    const io = processIo(proc(new PassThrough()), machine((p) => (made = windowsConsole(p, s.ops) as PassThrough)));
    expect(io.inputIsTTY).toBe(true);
    expect(cannotConfirm(env, io)).toBeUndefined();
    // The typed answer is read from the console, not from the (dead) stdin.
    const answer = io.prompt("Enable? [y/N] ");
    made!.write("y\n");
    expect(await answer).toBe("y");
  });

  it("refuses a pipe: the console is not asked, and the answer would come from the pipe", async () => {
    const s = system({ stdin: "present", conin: "console" });
    const pipe = new PassThrough();
    const io = processIo(proc(pipe), machine((p) => windowsConsole(p, s.ops)));
    expect(io.inputIsTTY).toBe(false);
    expect(cannotConfirm(env, io)).toBe("this command's input is not an interactive terminal (it is piped or redirected)");
    const answer = io.prompt("Enable? [y/N] ");
    pipe.end("y\n");
    expect(await answer).toBe("y");
    expect(s.done).toEqual(["fstat 0"]);
  });

  it("refuses with no stdin and no console, and on a stdin that is a terminal asks nothing else", () => {
    const none = processIo(proc(new PassThrough()), machine((p) => windowsConsole(p, system({ stdin: "absent", conin: "none" }).ops)));
    expect(none.inputIsTTY).toBe(false);
    let asked = 0;
    const tty = processIo(proc(Object.assign(new PassThrough(), { isTTY: true })), machine(() => (asked++, undefined)));
    expect(tty.inputIsTTY).toBe(true);
    expect(asked).toBe(0);
  });
});
