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
import { permitRefusal, permitView, runs, strings } from "./permits.ts";

/** How long a request stays open. The plugin's hook waits a little longer (hooks.json). */
export const PERMIT_OPEN_MS = 30 * 60_000;

/** The most requests one session has open at once; any more stay at the local prompt. */
export const PERMIT_OPEN_MAX = 8;

/** A tool call as the hook gives it: the tool's name, its input as JSON text and the working directory. */
export type PermitCall = { tool: string; input: string; cwd: string };

/** Where this Claude Code and this client really keep their state, and the person's home: a call that names one stays here. `shares`: see `reached`. */
type Guarded = { dirs: readonly string[]; home: string; shares?: boolean };

type OpenRequest = { request: PermitRequest; end: (verdict: PermitDecision["verdict"] | undefined) => void; finished: Promise<unknown> };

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

/**
 * Where the words of `texts` lead, from the folder the call runs in or the home: as written, and
 * with every link followed, both the way a program walks `..` (up from where a link leads) and the
 * way a shell's own `cd` does. So a directory is known by any path to it, not by how the person or
 * a setting spelled it. A script that changes its folder first is not followed, nor is a variable
 * or a pattern. Undefined when one is on another computer's share, where `shares` says a path can be
 * (Windows): only looking at it would sign in there.
 */
export async function reached(texts: readonly string[], cwd: string, home: string, shares = sep === "\\"): Promise<string[] | undefined> {
  const all = new Set<string>();
  for (const word of new Set(texts.flatMap(words))) {
    const w = word.replace(/^(?:~(?=[\\/]|$)|(?:\$HOME|\$env:USERPROFILE|%USERPROFILE%)(?![a-z0-9_]))/i, () => home).replace(/^\$PWD(?!\w)/, () => cwd);
    if (w !== "") all.add(w);
  }
  if (shares && [...all].some(onShare)) return undefined;
  const written = [...all].map((w) => resolve(cwd, w));
  // Not put in order before the links are followed: `..` after a link is above where it leads.
  const walked = [...all].map((w) => (isAbsolute(w) ? w : `${cwd}${sep}${w}`));
  return [...new Set([...written, ...(await Promise.all([...new Set([...written, ...walked, cwd])].map((p) => resolved(p))))])];
}

/** Where a call leads: `paths` are the files it names or a command could, `spoken` those that text it only writes or looks for speaks of. */
async function placesOf(call: PermitCall, home: string, shares?: boolean): Promise<{ paths: string[]; spoken: string[] } | undefined> {
  const parts = strings(JSON.parse(call.input));
  const named = parts.filter((p) => runs(call.tool) || /path$/.test(p.name));
  const [paths, spoken] = await Promise.all([named, parts.filter((p) => !named.includes(p))].map((some) => reached(some.map((p) => p.text), call.cwd, home, shares)));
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

/**
 * The device this one asks, or undefined. Its signer is asked each time, not the file: a change
 * counts at once, and an older copy of the file put back names nobody.
 */
async function approver(s: MeshSession): Promise<{ id: string; name: string; signPub: Uint8Array } | undefined> {
  const chosen = await s.device.keyring.approver(s.config.mesh);
  const d = s.roster.devices.find((x) => x.id === chosen?.id);
  return d === undefined || d.id === s.device.id ? undefined : { id: d.id, name: d.name, signPub: b64u.decode(d.sign) };
}

export class PermitAsker {
  /** The requests waiting for an answer, by id. One that leaves is over: a second answer finds nothing. */
  private readonly open = new Map<string, OpenRequest>();
  private readonly now: () => number;
  private readonly openMs: number;
  private readonly guarded: Guarded;

  constructor(o: { now?: () => number; openMs?: number; guarded?: Guarded } = {}) {
    this.guarded = o.guarded ?? { dirs: [], home: "/" };
    this.now = o.now ?? Date.now;
    this.openMs = o.openMs ?? PERMIT_OPEN_MS;
  }

  /**
   * Puts one call to the chosen device and waits for its person. `signal` aborts when the agent host
   * stops waiting (the person here answered, or pressed Escape). Undefined for every end that is
   * not the person's own signed yes or no.
   */
  async ask(s: MeshSession, call: PermitCall, signal: AbortSignal): Promise<PermitDecision["verdict"] | undefined> {
    const input = normalInput(call.input);
    const to = await approver(s);
    if (input === undefined || to === undefined || input.length > PERMIT_INPUT_MAX || call.cwd.length > PERMIT_CWD_MAX) return undefined;
    const exact = { tool: call.tool, input, cwd: call.cwd };
    const at = this.now();
    const [session] = s.address.split("@") as [string];
    const request: PermitRequest = { mesh: s.config.mesh, id: ulid(at), asker: s.device.id, session, sid: s.sid, approver: to.id, ...exact, expires: at + this.openMs };
    if ("cannot" in permitView(request, s.device.name)) return undefined;
    const places = await placesOf(exact, this.guarded.home, this.guarded.shares);
    if (places === undefined || permitRefusal(exact, places.paths, await spellings(this.guarded.dirs, this.guarded.home, call.cwd), places.spoken) !== undefined) return undefined;
    if (this.open.size >= PERMIT_OPEN_MAX || signal.aborted) return undefined;
    return this.wait(s, `${APPROVALS_SESSION}@${to.name}`, request, signal);
  }

  private async wait(s: MeshSession, address: string, request: PermitRequest, signal: AbortSignal): Promise<PermitDecision["verdict"] | undefined> {
    const { tool, input, cwd, expires, id } = request;
    let end!: OpenRequest["end"];
    const ended = new Promise<PermitDecision["verdict"] | undefined>((r) => (end = r));
    const stop = (): void => end(undefined);
    const heard = (p: PermitMessage): void => {
      if (p.reply_to !== id || p.from.device !== request.approver) return;
      // Only an answer or a close names a request (SPEC section 12).
      if (p.permit.state !== "answer") return stop();
      void this.checked(s, request, p.permit.decision).then((v) => (v === undefined ? undefined : end(v)), stop);
    };
    let finish!: () => void;
    this.open.set(id, { request, end, finished: new Promise<void>((r) => (finish = r)) });
    s.on("permit", heard);
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, expires - this.now());
    // Sent while the end is already waited for: an answer can come before the relay's own.
    void s.permit(address, { state: "ask", tool, input, cwd, expires }, { id }).then((status) => (status === "routed" || status === "queued" ? undefined : stop()), stop);
    const verdict = await ended;
    this.open.delete(id);
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    s.off("permit", heard);
    // Nobody answered there: their question goes away. A close that is lost costs nothing, the request is over here.
    void (verdict === undefined ? s.permit(address, { state: "closed" }, { reply_to: id }) : Promise.resolve()).then(finish, finish);
    return verdict;
  }

  /** The verdict of an answer to `request`, if it counts: the device is still the chosen one, and its key signed exactly this request, in time. */
  private async checked(s: MeshSession, request: PermitRequest, decision: PermitDecision): Promise<PermitDecision["verdict"] | undefined> {
    const to = await approver(s);
    return to?.id === request.approver ? permitVerdict(decision, request, to.signPub, this.now()) : undefined;
  }

  /** The call was decided here (it ran, or was refused): the oldest open request for exactly it is over. */
  done(tool: string, input: string): void {
    const one = normalInput(input);
    // By value: the two callers may write an input's keys in another order.
    if (one !== undefined) [...this.open.values()].find((o) => o.request.tool === tool && isDeepStrictEqual(JSON.parse(o.request.input), JSON.parse(one)))?.end(undefined);
  }

  /** Ends every open request (the session or its process goes away), and waits for the closes to be sent. */
  async stop(): Promise<void> {
    const all = [...this.open.values()];
    for (const o of all) o.end(undefined);
    await Promise.all(all.map((o) => o.finished));
  }
}
