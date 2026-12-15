// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stableBrewPath } from "../src/agentsetup.ts";
import { fileThere, INSTALL_HINT, serviceWim, unstable, type ServiceWimDeps } from "../src/servicewim.ts";
import { scratch } from "./helpers.ts";

const NPM_WIM = "/usr/lib/node_modules/worldinmotion/wim.mjs";
const EXT_WIM = "/home/me/.vscode/extensions/distronode.worldinmotion-2.0.0/dist/wim.mjs";
const NPX_WIM = "/home/me/.npm/_npx/0a1b/node_modules/worldinmotion/wim.mjs";
const ELECTRON = "/usr/share/code/code";

/** A machine of links (path to target), files, and a PATH of commands. */
function machine(o: { links?: Record<string, string>; files?: string[]; path?: Record<string, string>; platform?: string } = {}): Omit<ServiceWimDeps, "running" | "electron"> {
  const links = o.links ?? {};
  const files = new Set([...(o.files ?? []), NPM_WIM, EXT_WIM, NPX_WIM, "/usr/bin/node", ...Object.values(links)]);
  return {
    platform: o.platform ?? "linux",
    env: {},
    realpath: (p) => (Object.hasOwn(links, p) ? Promise.resolve(links[p]!) : files.has(p) ? Promise.resolve(p) : Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))),
    exists: (p) => Promise.resolve(files.has(p)),
    which: (c) => Promise.resolve(o.path?.[c]),
    stable: (p) => Promise.resolve(p),
  };
}

describe("the standalone wim a service runs", () => {
  it("takes this wim when it is an npm install, on this Node.js", async () => {
    expect(await serviceWim(undefined, { ...machine(), running: ["/usr/bin/node", NPM_WIM], electron: false })).toEqual({ node: "/usr/bin/node", script: NPM_WIM });
    // npm's bin is a link to the package's wim.mjs; the service names the file itself.
    expect(await serviceWim(undefined, { ...machine({ links: { "/usr/bin/wim": NPM_WIM } }), running: ["/usr/bin/node", "/usr/bin/wim"], electron: false })).toEqual({ node: "/usr/bin/node", script: NPM_WIM });
  });

  it("never takes VS Code's runtime or the extension's own wim: it finds the wim and node on PATH", async () => {
    const m = machine({ links: { "/usr/local/bin/wim": NPM_WIM }, path: { wim: "/usr/local/bin/wim", node: "/usr/bin/node" } });
    expect(await serviceWim(undefined, { ...m, running: [ELECTRON, EXT_WIM], electron: true })).toEqual({ node: "/usr/bin/node", script: NPM_WIM });
    expect(await serviceWim(undefined, { ...machine({ path: { wim: NPX_WIM } }), running: [ELECTRON, EXT_WIM], electron: true })).toBe(
      `this wim is not a standalone install (${EXT_WIM} is the VS Code extension's own copy, which moves at each extension update), and no wim on PATH is one: ${INSTALL_HINT}`,
    );
    expect(await serviceWim(undefined, { ...machine(), running: undefined, electron: false })).toBe(`this wim is not a standalone install, and no wim on PATH is one: ${INSTALL_HINT}`);
    expect(await serviceWim(undefined, { ...machine({ path: { wim: "/gone" } }), running: ["/usr/bin/node", "/gone/wim.mjs"], electron: false })).toBe(`this wim is not a standalone install, and no wim on PATH is one: ${INSTALL_HINT}`);
    // Under VS Code with no node on PATH there is nothing to run the service with.
    expect(await serviceWim(NPM_WIM, { ...machine(), running: [ELECTRON, EXT_WIM], electron: true })).toBe("no Node.js is on PATH to run the service with (VS Code's own runtime cannot): install Node.js 22.18 or newer");
  });

  it("takes --wim as given: an absolute wim.mjs, or the wim command that leads to one", async () => {
    const m = { ...machine({ links: { "/opt/bin/wim": NPM_WIM } }), running: ["/usr/bin/node", EXT_WIM], electron: false };
    expect(await serviceWim("/opt/bin/wim", m)).toEqual({ node: "/usr/bin/node", script: NPM_WIM });
    expect(await serviceWim("wim.mjs", m)).toBe('--wim takes an absolute path, not "wim.mjs"');
    expect(await serviceWim("/nope/wim.mjs", m)).toBe("--wim /nope/wim.mjs cannot be found, or is not a file");
    expect(await serviceWim(EXT_WIM, m)).toBe(`${EXT_WIM} is the VS Code extension's own copy, which moves at each extension update: ${INSTALL_HINT}`);
    expect(await serviceWim(NPX_WIM, m)).toBe(`${NPX_WIM} is in npx's cache, which npm prunes: ${INSTALL_HINT}`);
    expect(await serviceWim("/usr/bin/node", m)).toBe(`/usr/bin/node is not a wim.mjs: ${INSTALL_HINT}`);
    // A runtime whose real path cannot be read is kept as given.
    expect(await serviceWim(NPM_WIM, { ...m, running: ["/missing/node", NPM_WIM] })).toEqual({ node: "/missing/node", script: NPM_WIM });
  });

  it("resolves npm's Windows batch shim to node.exe and the package's wim.mjs, and refuses a batch file it cannot resolve", async () => {
    const prefix = "C:\\Users\\me\\AppData\\Roaming\\npm";
    const pkg = `${prefix}\\node_modules\\worldinmotion\\wim.mjs`;
    const node = "C:\\Program Files\\nodejs\\node.exe";
    const win = machine({ platform: "win32", files: [`${prefix}\\wim.cmd`, pkg, node, "C:\\tools\\wim.cmd", "C:\\nvm\\node.cmd"], path: { wim: `${prefix}\\wim.cmd`, node } });
    expect(await serviceWim(`${prefix}\\wim.cmd`, { ...win, running: [node, pkg], electron: false })).toEqual({ node, script: pkg });
    // Under VS Code: the shim on PATH, and node.exe on PATH; neither runs through cmd.exe.
    expect(await serviceWim(undefined, { ...win, running: ["C:\\Code\\Code.exe", "C:\\Users\\me\\.vscode\\extensions\\distronode.worldinmotion-2.0.0-win32-x64\\dist\\wim.mjs"], electron: true })).toEqual({ node, script: pkg });
    expect(await serviceWim("C:\\tools\\wim.cmd", { ...win, running: [node, pkg], electron: false })).toBe(
      `C:\\tools\\wim.cmd is a batch file, which would run through cmd.exe and re-read its arguments; only npm's wim.cmd shim is followed, to the worldinmotion package's wim.mjs in node_modules beside it: ${INSTALL_HINT}`,
    );
    // Only a wim.cmd (in any case) is taken for npm's shim: another batch file, or any other file,
    // is never traded for a package that happens to lie beside it.
    const beside = "C:\\tools\\node_modules\\worldinmotion\\wim.mjs";
    const near = machine({ platform: "win32", files: ["C:\\tools\\WIM.CMD", "C:\\tools\\run.bat", "C:\\tools\\wim.ps1", beside, node] });
    expect(await serviceWim("C:\\tools\\WIM.CMD", { ...near, running: [node, pkg], electron: false })).toEqual({ node, script: beside });
    expect(await serviceWim("C:\\tools\\run.bat", { ...near, running: [node, pkg], electron: false })).toMatch(/^C:\\tools\\run\.bat is a batch file, /);
    expect(await serviceWim("C:\\tools\\wim.ps1", { ...near, running: [node, pkg], electron: false })).toBe(`C:\\tools\\wim.ps1 is not a wim.mjs: ${INSTALL_HINT}`);
    // The package beside the shim is followed where it leads (a junction into npx's cache, here), and that is checked.
    const npx = "C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\ab12\\node_modules\\worldinmotion\\wim.mjs";
    const junction = machine({ platform: "win32", files: ["C:\\j\\wim.cmd", "C:\\j\\node_modules\\worldinmotion\\wim.mjs", node], links: { "C:\\j\\node_modules\\worldinmotion\\wim.mjs": npx } });
    expect(await serviceWim("C:\\j\\wim.cmd", { ...junction, running: [node, pkg], electron: false })).toBe(`${npx} is in npx's cache, which npm prunes: ${INSTALL_HINT}`);
    expect(await serviceWim(pkg, { ...win, running: ["C:\\nvm\\node.cmd", pkg], electron: false })).toBe("C:\\nvm\\node.cmd is a batch file, which would run through cmd.exe and re-read the arguments: put node.exe itself on PATH");
    expect(unstable("C:\\x\\WIM.BAT")).toMatch(/is a batch file/);
  });

  it("uses this machine's files, PATH and Homebrew's stable paths by default", async () => {
    const dir = await scratch("servicewim");
    const script = join(dir, "lib", "node_modules", "worldinmotion", "wim.mjs");
    await fs.mkdir(join(dir, "lib", "node_modules", "worldinmotion"), { recursive: true });
    await fs.writeFile(script, "");
    const real = await fs.realpath(script);
    // A Homebrew Node.js is named by its stable opt path, as the service will be.
    const node = await stableBrewPath(await fs.realpath(process.execPath));
    expect(await serviceWim(script, { platform: process.platform, env: { PATH: "" }, running: [process.execPath, script], electron: false })).toEqual({ node, script: real });
    expect(await serviceWim(script, { platform: process.platform, env: { PATH: "" }, running: [process.execPath], electron: true })).toMatch(/^no Node\.js is on PATH/);
    expect(await fileThere(script)).toBe(true);
    expect(await fileThere(join(dir, "nope"))).toBe(false);
    expect(await serviceWim(join(dir, "nope", "wim.mjs"), { platform: process.platform, env: {}, running: undefined, electron: false })).toMatch(/cannot be found, or is not a file$/);
    // A directory named wim.mjs resolves to a real path, and is still no file node can run.
    const folder = join(dir, "folder", "wim.mjs");
    await fs.mkdir(folder, { recursive: true });
    expect(await fileThere(folder)).toBe(false);
    expect(await serviceWim(folder, { platform: process.platform, env: {}, running: undefined, electron: false })).toBe(`--wim ${folder} cannot be found, or is not a file`);
  });
});
