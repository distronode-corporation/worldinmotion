// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The asking side of a remote approval (SPEC section 12, permit; SECURITY-MODEL section 7.11): a
// tool call Claude Code is asking its person about is put to the one device they chose, and the
// signed answer is checked against that very call.
//
// Two properties hold here, and nothing else decides them:
//   1. Only `permitVerdict` makes a yes. Every other end of a request (expired, closed, unreachable,
//      an older client, a stopped process, any error) gives `undefined`, and Claude Code then does
//      what it does without this: the prompt stays, or a session with no one at it refuses.
//   2. The answer counts only for the request it names, which lives in this process's memory, once.

import { b64u, isPermitInput, permitVerdict, PERMIT_CWD_MAX, PERMIT_INPUT_MAX, ulid, type PermitDecision, type PermitRequest } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { APPROVALS_SESSION } from "./approvals.ts";
import type { MeshSession, PermitMessage } from "./client.ts";
import { readText } from "./fsx.ts";
import { guardedPlaces, isTop, permitRefusal, permitView, removals, runs, strings } from "./permits.ts";

/** How long a request stays open. The plugin's hook waits a little longer (hooks.json). */
export const PERMIT_OPEN_MS = 30 * 60_000;

/** The most requests one session has open at once; any more stay at the local prompt. */
export const PERMIT_OPEN_MAX = 8;

/** How often an open request looks whether the person's choice of device changed. */
const LOOK_MS = 2_000;

/** A tool call as the hook gives it: the tool's name, its input as JSON text and the working directory. */
export type PermitCall = { tool: string; input: string; cwd: string };

/** Where this Claude Code and this client really keep their state, and the person's home: a call that names one stays here. `shares`: see `reached`. */
type Guarded = { dirs: readonly string[]; home: string; shares?: boolean };

/** One call, as often as it is being asked about now: how often it was (`calls`), and how many of those were decided here or there (`decided`). */
type SameCalls = { tool: string; input: unknown; waiting: number; calls: number; decided: number };

type OpenRequest = { request: PermitRequest; same: SameCalls; end: (verdict: PermitDecision["verdict"] | undefined) => void; finished: Promise<unknown> };

/** The most links one path may lead through, one after the other; a system follows no more either. */
const LINKS_MAX = 40;

/**
 * Where `path` leads once every link in it is followed, as far as it exists: also a link to a file
 * that is not written yet, which a write through it would make.
 */
export async function resolved(path: string, realpath: (path: string) => Promise<string> = fs.realpath, links = LINKS_MAX): Promise<string> {
  const real = await realpath(path).catch(() => undefined);
  if (real !== undefined) return real;
  const to = links === 0 ? undefined : await fs.readlink(path).catch(() => undefined);
  if (to !== undefined) return resolved(isAbsolute(to) ? to : `${dirname(path)}${sep}${to}`, realpath, links - 1);
  // A drive that is not there (Windows) has nothing above it to follow.
  return dirname(path) === path ? path : join(await resolved(dirname(path), realpath, links), basename(path));
}

/** Whether `path` is on another computer's share, as Windows writes one. */
const onShare = (path: string): boolean => /^[\\/]{2}[^\\/]+[\\/]+[^\\/]/.test(path);

/**
 * What in `text` could be a path, however a shell or a program would cut it there: each line whole,
 * each word with its quotes on or off, and the rest of a word that starts with an option, a key or
 * a scheme (`-o/x`, `--to=/x`, `@x`, `file:///x`, `/x:/data`). More than are paths: a word that is
 * none leads nowhere that matters.
 */
function words(text: string): string[] {
  const t = text.replaceAll("${HOME}", "$HOME").replaceAll("${PWD}", "$PWD");
  const cut = [
    ...t.split("\n"),
    ...t.replace(/["']/g, "").split(/[\s=;&|<>()`,[\]{}]+/),
    // As a shell reads it: what is in quotes or after a backslash belongs to the word.
    ...[...t.matchAll(/(?:\\.|"[^"]*"|'[^']*'|[^\s=;&|<>()`,"'\\])+/gs)].map(([w]) => w.replace(/["']/g, "").replace(/\\(.)/gs, "$1")),
  ];
  return cut.flatMap((w) => [w, ...(w.includes("/") ? [w.slice(w.indexOf("/")).replace(/^\/+/, "/")] : []), ...(/^-[^-]/.test(w) ? [w.slice(2)] : []), ...w.split(/[:@]/).map((part) => part.replace(/^\/+/, "/"))]);
}

/** A home or a folder only a shell can name: `~user/`, `~-/`, `~1/`. In what a command runs, one that ends there too. */
const UNKNOWN_HOME = { spoken: /^~(?:[a-z_][a-z0-9_.-]*|[+-])[\\/]/i, run: /^~(?:[a-z_][a-z0-9_.-]*|[+-]?\d*)(?:[\\/]|$)/i };

/** `word` with the home and the folder a call runs in written out: `~`, `~+`, `~` with the person's own name (the home's), and the variables for both. */
function expanded(word: string, cwd: string, home: string): string {
  const own = `~${basename(home)}`;
  const w = word.startsWith(own) && /^(?:[\\/]|$)/.test(word.slice(own.length)) ? `~${word.slice(own.length)}` : word;
  return w.replace(/^(?:~(?=[\\/]|$)|(?:\$HOME|\$env:USERPROFILE|%USERPROFILE%)(?![a-z0-9_]))/i, () => home).replace(/^(?:\$PWD(?!\w)|~\+(?=[\\/]|$))/, () => cwd);
}

/**
 * Where `all` (as `expanded` gives them) lead from `cwd`: as written, and with every link followed,
 * both the way a program walks `..` (up from where a link leads) and the way a shell's own `cd` does.
 */
async function led(all: readonly string[], cwd: string): Promise<string[]> {
  const written = all.map((w) => resolve(cwd, w));
  // Not put in order before the links are followed: `..` after a link is above where it leads.
  const walked = all.map((w) => (isAbsolute(w) ? w : `${cwd}${sep}${w}`));
  return [...new Set([...written, ...(await Promise.all([...new Set([...written, ...walked])].map((p) => resolved(p))))])];
}

/**
 * Where the words of `texts` lead, from the folder the call runs in or the home, that folder
 * included. So a directory is known by any path to it, not by how the person or a setting spelled
 * it. A script that changes its folder first is not followed, nor is a variable or a pattern.
 * Undefined when one names a home or a folder that is not known here (`~user/`; `run` says the
 * texts are commands), or is on another computer's share, where `shares` says a path can be
 * (Windows): only looking at it would sign in there.
 */
export async function reached(texts: readonly string[], cwd: string, home: string, shares = sep === "\\", run = false): Promise<string[] | undefined> {
  const all = [...new Set(texts.flatMap(words).map((word) => expanded(word, cwd, home)))].filter((w) => w !== "");
  if (all.some((w) => UNKNOWN_HOME[run ? "run" : "spoken"].test(w)) || (shares && all.some(onShare))) return undefined;
  return led([...all, cwd], cwd);
}

/** What tells one file or directory from any other on this computer, by whatever path: undefined when nothing is there. */
export type FileId = (path: string) => Promise<string | undefined>;
const fileId: FileId = (path) => fs.stat(path, { bigint: true }).then((s) => (s.ino === 0n ? undefined : `${s.dev}:${s.ino}`), () => undefined);

/** `path` and every directory above it. */
function upFrom(path: string): string[] {
  const all = [path];
  for (let at = path; dirname(at) !== at; at = dirname(at)) all.push(dirname(at));
  return all;
}

/** Which files and directories `paths` are and are in, looked at once each. */
async function idsOf(paths: readonly string[], id: FileId): Promise<Set<string>> {
  const ids = await Promise.all([...new Set(paths)].map(id));
  return new Set(ids.filter((i) => i !== undefined));
}

/** The files right in a directory, by their own names, and the JSON files there that are links: a settings file is often kept elsewhere. None for a file. */
async function filesIn(dir: string): Promise<string[]> {
  const all = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  return all.filter((e) => e.isFile() || (e.isSymbolicLink() && e.name.endsWith(".json"))).map((e) => join(dir, e.name));
}

/**
 * Whether one of `paths` is, or is in, one of `places`, by which file each is on the disk. A second
 * name of a directory that no link says (a bind mount, macOS's `/System/Volumes/Data`, another case
 * of the letters) is then the same one, and so is a hard link to a guarded file or to one right in a
 * guarded directory (not deeper: nothing on a file says which directories hold it).
 */
export async function isIn(paths: readonly string[], places: readonly string[], id: FileId = fileId): Promise<boolean> {
  const all = [...new Set(places)];
  const guarded = await idsOf([...all, ...(await Promise.all(all.map(filesIn))).flat()], id);
  return guarded.size > 0 && [...(await idsOf(paths.flatMap(upFrom), id))].some((i) => guarded.has(i));
}

/**
 * Whether a command in `texts` removes a disk, a top-level directory, a home, or the folder it runs
 * in or one above that, wherever what it names leads.
 */
export async function removesTop(texts: readonly string[], cwd: string, home: string, id: FileId = fileId): Promise<boolean> {
  const targets = await led([...new Set(texts.flatMap(removals).map((w) => expanded(w === "" ? "/" : w, cwd, home)))], cwd);
  if (targets.length === 0) return false;
  const kept = (await led([home, cwd], cwd)).flatMap(upFrom);
  const ids = await idsOf(kept, id);
  return targets.some((t) => isTop(t) || kept.includes(t)) || [...(await idsOf(targets, id))].some((i) => ids.has(i));
}

/** Where a call leads, or undefined when that cannot be told: `paths` are the files it names or a command could, `spoken` those that text it only writes or looks for speaks of. */
async function placesOf(call: PermitCall, home: string, shares?: boolean): Promise<{ paths: string[]; spoken: string[] } | undefined> {
  const parts = strings(JSON.parse(call.input));
  const named = parts.filter((p) => runs(call.tool) || /path$/.test(p.name));
  const [paths, spoken] = await Promise.all([named, parts.filter((p) => !named.includes(p))].map((some, i) => reached(some.map((p) => p.text), call.cwd, home, shares, i === 0 && runs(call.tool))));
  return paths === undefined || spoken === undefined ? undefined : { paths, spoken };
}

/**
 * Every spelling of the directories `dirs` a command run in `cwd` is likely to use: as given and
 * with links followed, whole, from the home, and from the folder it runs in.
 */
export async function spellings(dirs: readonly string[], home: string, cwd: string): Promise<string[]> {
  const all = [...new Set((await Promise.all(dirs.map(async (d) => [resolve(d), await resolved(resolve(d))]))).flat())];
  const from = (base: string, dir: string): string | undefined => {
    const r = relative(base, dir);
    return r === "" || r.startsWith("..") || isAbsolute(r) ? undefined : r;
  };
  const homes = [home, await resolved(home)];
  const cwds = [cwd, await resolved(cwd)];
  return [
    ...new Set(
      all.flatMap((d) => [
        d,
        ...homes.flatMap((h) => (from(h, d) === undefined ? [] : ["~", "$HOME", "${HOME}"].map((v) => `${v}/${from(h, d)!}`))),
        ...cwds.flatMap((c) => from(c, d) ?? []),
      ]),
    ),
  ];
}

/** One spelling of an input, or undefined when it is not a JSON object. */
export function normalInput(text: string): string | undefined {
  try {
    const one = JSON.stringify(JSON.parse(text));
    return isPermitInput(one) ? one : undefined;
  } catch {
    return undefined;
  }
}

/** The device this one asks. `choice`: the one signed choice that names it; made again, also of the same device, it is another. */
type Approver = { id: string; name: string; signPub: Uint8Array; choice: string };

/**
 * The device this one asks, or undefined. Its signer is asked each time, not the file: a change
 * counts at once, and an older copy of the file put back names nobody.
 */
async function approver(s: MeshSession): Promise<Approver | undefined> {
  const chosen = await s.device.keyring.approver(s.config.mesh);
  const d = s.roster.devices.find((x) => x.id === chosen?.peer.id);
  return d === undefined || d.id === s.device.id ? undefined : { id: d.id, name: d.name, signPub: b64u.decode(d.sign), choice: `${chosen!.at} ${chosen!.n}` };
}

export class PermitAsker {
  /** The requests waiting for an answer, by id. One that leaves is over: a second answer finds nothing. */
  private readonly open = new Map<string, OpenRequest>();
  /** The calls being asked about, each once however often it was made. */
  private readonly calls = new Set<SameCalls>();
  private readonly now: () => number;
  private readonly openMs: number;
  private readonly lookMs: number;
  private readonly guarded: Guarded;

  constructor(o: { now?: () => number; openMs?: number; lookMs?: number; guarded?: Guarded } = {}) {
    this.guarded = o.guarded ?? { dirs: [], home: "/" };
    this.now = o.now ?? Date.now;
    this.openMs = o.openMs ?? PERMIT_OPEN_MS;
    this.lookMs = o.lookMs ?? LOOK_MS;
  }

  /**
   * Puts one call to the chosen device and waits for its person. `signal` aborts when the agent host
   * stops waiting (the person here answered, or pressed Escape). Undefined for every end that is
   * not the person's own signed yes or no.
   */
  async ask(s: MeshSession, call: PermitCall, signal: AbortSignal): Promise<PermitDecision["verdict"] | undefined> {
    const input = normalInput(call.input);
    if (input === undefined) return undefined;
    const same = this.sameAs(call.tool, input) ?? { tool: call.tool, input: JSON.parse(input), waiting: 0, calls: 0, decided: 0 };
    this.calls.add(same);
    same.calls++;
    same.waiting++;
    try {
      return await this.put(s, call, input, same, signal);
    } finally {
      if (--same.waiting === 0) this.calls.delete(same);
    }
  }

  private async put(s: MeshSession, call: PermitCall, input: string, same: SameCalls, signal: AbortSignal): Promise<PermitDecision["verdict"] | undefined> {
    const to = await approver(s);
    if (to === undefined || input.length > PERMIT_INPUT_MAX || call.cwd.length > PERMIT_CWD_MAX) return undefined;
    const exact = { tool: call.tool, input, cwd: call.cwd };
    const at = this.now();
    const [session] = s.address.split("@") as [string];
    const request: PermitRequest = { mesh: s.config.mesh, id: ulid(at), asker: s.device.id, session, sid: s.sid, approver: to.id, ...exact, expires: at + this.openMs };
    if ("cannot" in permitView(request, s.device.name)) return undefined;
    const { dirs, home, shares } = this.guarded;
    const places = await placesOf(exact, home, shares);
    if (places === undefined || permitRefusal(exact, places.paths, await spellings(dirs, home, call.cwd), places.spoken) !== undefined) return undefined;
    // The project may start in any folder above the one the call runs in.
    const above = (await led([call.cwd], call.cwd)).flatMap(upFrom);
    if (await isIn([...places.paths, ...places.spoken], [...dirs, ...[home, ...above].flatMap(guardedPlaces)])) return undefined;
    if (runs(call.tool) && (await removesTop(strings(JSON.parse(input)).map((p) => p.text), call.cwd, home))) return undefined;
    if (this.open.size >= PERMIT_OPEN_MAX || signal.aborted || same.decided >= same.calls) return undefined;
    return this.wait(s, to, request, same, signal);
  }

  private async wait(s: MeshSession, to: Approver, request: PermitRequest, same: SameCalls, signal: AbortSignal): Promise<PermitDecision["verdict"] | undefined> {
    const { tool, input, cwd, expires, id } = request;
    const address = `${APPROVALS_SESSION}@${to.name}`;
    let end!: OpenRequest["end"];
    const ended = new Promise<PermitDecision["verdict"] | undefined>((r) => (end = r));
    const stop = (): void => end(undefined);
    const heard = (p: PermitMessage): void => {
      if (p.reply_to !== id || p.from.device !== request.approver) return;
      // Only an answer or a close names a request (SPEC section 12).
      if (p.permit.state !== "answer") return stop();
      void this.checked(s, to.choice, request, p.permit.decision).then((v) => (v === undefined ? undefined : end(v)), stop);
    };
    let finish!: () => void;
    this.open.set(id, { request, same, end, finished: new Promise<void>((r) => (finish = r)) });
    s.on("permit", heard);
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, expires - this.now());
    // `wim approvals off`, or a device chosen since, the same one too: the signer says so, asked when the file changed.
    let text: string | undefined;
    const look = async (): Promise<void> => {
      const now = await readText(s.mesh.approvalsPath);
      if (now === text) return;
      if ((await approver(s))?.choice !== to.choice) stop();
      text = now;
    };
    // A signer that does not answer now has not said that the choice ended.
    const watch = setInterval(() => void look().catch(() => undefined), this.lookMs);
    // Sent while the end is already waited for: an answer can come before the relay's own.
    void s.permit(address, { state: "ask", tool, input, cwd, expires }, { id }).then((status) => (status === "routed" || status === "queued" ? undefined : stop()), stop);
    const verdict = await ended;
    this.open.delete(id);
    clearTimeout(timer);
    clearInterval(watch);
    signal.removeEventListener("abort", stop);
    s.off("permit", heard);
    // Nobody answered there: their question goes away. A close that is lost costs nothing, the request is over here.
    void (verdict === undefined ? s.permit(address, { state: "closed" }, { reply_to: id }) : Promise.resolve()).then(finish, finish);
    return verdict;
  }

  /** The verdict of an answer to `request`, if it counts: the choice it was asked under still stands, and that device's key signed exactly this request, in time. */
  private async checked(s: MeshSession, choice: string, request: PermitRequest, decision: PermitDecision): Promise<PermitDecision["verdict"] | undefined> {
    const to = await approver(s);
    return to?.choice === choice ? permitVerdict(decision, request, to.signPub, this.now()) : undefined;
  }

  /**
   * The call was decided (it runs, or was refused): the open request for exactly it is over. Claude
   * Code gives a PermissionRequest hook no id of its call, so of several same calls nobody can say
   * which one it was: their requests stay open until all of them were decided. An answer to one that
   * was decided already does nothing.
   */
  done(tool: string, input: string): void {
    const one = normalInput(input);
    const same = one === undefined ? undefined : this.sameAs(tool, one);
    if (same === undefined || ++same.decided < same.calls) return;
    for (const o of this.open.values()) if (o.same === same) o.end(undefined);
  }

  /** By value: the two callers may write an input's keys in another order. */
  private sameAs(tool: string, input: string): SameCalls | undefined {
    const value: unknown = JSON.parse(input);
    return [...this.calls].find((c) => c.tool === tool && isDeepStrictEqual(c.input, value));
  }

  /** Ends every open request (the session or its process goes away), and waits for the closes to be sent. */
  async stop(): Promise<void> {
    const all = [...this.open.values()];
    for (const o of all) o.end(undefined);
    await Promise.all(all.map((o) => o.finished));
  }
}
