// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The standalone wim that `wim night-watch service install` writes into the service: a Node.js
// binary and a wim.mjs that stay where they are. Never VS Code's Electron (which, run without
// ELECTRON_RUN_AS_NODE, starts VS Code rather than the watcher), and never the extension's own
// wim.mjs, whose directory is named by its version and is gone after the next extension update;
// never npx's cache, which npm prunes. The wim is, in order: `--wim` (an absolute path to wim.mjs,
// or to the wim command npm installed); this wim when it is a stable one; the wim on PATH.

import { promises as fs } from "node:fs";
import { inNpxCache } from "./npxsetup.ts";
import { pathFor, type Platform } from "./platform.ts";
import { stableBrewPath, whichPath } from "./agentsetup.ts";

export type ServiceWimDeps = {
  platform: Platform;
  env: Record<string, string | undefined>;
  /** How this wim was started: the runtime, its flags, the script; undefined when not known. */
  running: readonly string[] | undefined;
  /** Whether this wim runs on Electron (VS Code's runtime) rather than Node.js. */
  electron: boolean;
  realpath?: (path: string) => Promise<string>;
  exists?: (path: string) => Promise<boolean>;
  which?: (command: string) => Promise<string | undefined>;
  stable?: (path: string) => Promise<string>;
};

/** Whether a regular file (or a link to one) is at `path` on this machine. */
export const fileThere = (path: string): Promise<boolean> => fs.stat(path).then((s) => s.isFile(), () => false);

/** The VS Code extension's own directory: `<publisher>.<name>-<version>` under an extensions directory. */
const EXTENSION_DIR = /[\\/]distronode\.worldinmotion-\d[^\\/]*[\\/]/i;

export const INSTALL_HINT = "install wim with npm install --global worldinmotion (Node.js 22.18 or newer), or pass --wim with the absolute path of a wim.mjs that stays where it is";

/** Why `script` (a real path) is not a wim to put in a service, or undefined when it is one. */
export function unstable(script: string): string | undefined {
  // A batch file runs only through cmd.exe, which parses its arguments again by rules of its own
  // (% and ^ among them): the service runs node.exe with the package's wim.mjs instead.
  if (/\.(cmd|bat)$/i.test(script)) return `${script} is a batch file, which would run through cmd.exe and re-read its arguments; only npm's wim.cmd shim is followed, to the worldinmotion package's wim.mjs in node_modules beside it`;
  if (!/[\\/]wim\.mjs$/.test(script)) return `${script} is not a wim.mjs`;
  if (inNpxCache(script)) return `${script} is in npx's cache, which npm prunes`;
  if (EXTENSION_DIR.test(script)) return `${script} is the VS Code extension's own copy, which moves at each extension update`;
  return undefined;
}

/**
 * The wim.mjs that `command` (a wim command or a wim.mjs, given or found on PATH) runs, when it is a
 * file. A link (npm's bin on Linux and macOS, Homebrew's) leads to it; npm's Windows shim does not,
 * so for a `wim.cmd`, and no other name, the package is looked for beside it, where npm puts it.
 */
async function scriptOf(command: string, d: Required<Omit<ServiceWimDeps, "running" | "electron">>): Promise<string | undefined> {
  const real = await d.realpath(command).catch(() => undefined);
  // A directory named wim.mjs resolves too, and node could never run it.
  if (real === undefined || !(await d.exists(real))) return undefined;
  if (d.platform !== "win32" || !/^wim\.cmd$/i.test(pathFor("win32").basename(real))) return real;
  const beside = pathFor("win32").join(pathFor("win32").dirname(real), "node_modules", "worldinmotion", "wim.mjs");
  // The package may be a link (npm link, a junction): what it leads to is what gets checked.
  return (await d.exists(beside)) ? await d.realpath(beside) : real;
}

/** The Node.js binary and wim.mjs for a service, or why there is none. */
export async function serviceWim(wim: string | undefined, deps: ServiceWimDeps): Promise<{ node: string; script: string } | string> {
  const d = {
    platform: deps.platform,
    env: deps.env,
    realpath: deps.realpath ?? fs.realpath,
    exists: deps.exists ?? fileThere,
    which: deps.which ?? ((c: string) => whichPath(c, deps.env, deps.platform)),
    stable: deps.stable ?? stableBrewPath,
  };
  let script: string | undefined;
  if (wim !== undefined) {
    if (!pathFor(deps.platform).isAbsolute(wim)) return `--wim takes an absolute path, not ${JSON.stringify(wim)}`;
    script = await scriptOf(wim, d);
    if (script === undefined) return `--wim ${wim} cannot be found, or is not a file`;
    const why = unstable(script);
    if (why !== undefined) return `${why}: ${INSTALL_HINT}`;
  } else {
    const here = deps.running === undefined ? undefined : await scriptOf(deps.running.at(-1)!, d);
    script = here !== undefined && unstable(here) === undefined ? here : undefined;
    if (script === undefined) {
      const onPath = await d.which("wim");
      const found = onPath === undefined ? undefined : await scriptOf(onPath, d);
      if (found === undefined || unstable(found) !== undefined) return `this wim is not a standalone install${here === undefined ? "" : ` (${unstable(here)!})`}, and no wim on PATH is one: ${INSTALL_HINT}`;
      script = found;
    }
  }
  // The runtime: this one when it is Node.js; under VS Code, the node on PATH.
  const runtime = !deps.electron && deps.running !== undefined ? deps.running[0]! : await d.which("node");
  if (runtime === undefined) return "no Node.js is on PATH to run the service with (VS Code's own runtime cannot): install Node.js 22.18 or newer";
  const node = await d.realpath(runtime).catch(() => runtime);
  if (/\.(cmd|bat)$/i.test(node)) return `${node} is a batch file, which would run through cmd.exe and re-read the arguments: put node.exe itself on PATH`;
  return { node: await d.stable(node), script: await d.stable(script) };
}
