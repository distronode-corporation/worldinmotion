// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Forgotten sessions (design.md, Forgetting a session or a device): a hide-list on this device,
// never a revocation. No frame is sent and nothing else changes: the relay keeps the session, the
// roster keeps the device. An entry hides one offline period of one session, by the relay's
// `since`, so a forgotten session that comes back online is listed again.

import { sanitizeForDisplay, sessionAddressSchema, type Peer } from "@worldinmotion/protocol";
import { ClientError } from "./client.ts";
import { readJson, withLock, writeJson, type FsEnv } from "./fsx.ts";
import { everyText, presenceOf, type CheckIn } from "./standby.ts";

/**
 * One forgotten session: its address, its sid when the relay gave one, the `since` of the offline
 * row it hid (when it went offline, by the relay's clock), when the person forgot it (this
 * device's clock), and `device` when it was forgotten with its device.
 */
export type Forgotten = { address: string; sid?: string; since: number; at: number; device?: true };

/** What forgetting a device did: the sessions now hidden, those still listed (online), and whether the roster holds it. */
export type DeviceForgotten = { device: string; forgotten: string[]; online: string[]; in_roster: boolean };

function isForgottenEntry(x: unknown): x is Forgotten {
  const e = x as Partial<Forgotten> | null;
  return (
    typeof e === "object" &&
    e !== null &&
    sessionAddressSchema.safeParse(e.address).success &&
    (e.sid === undefined || typeof e.sid === "string") &&
    Number.isSafeInteger(e.since) &&
    Number.isSafeInteger(e.at) &&
    (e.device === undefined || e.device === true)
  );
}

/** How long an entry whose session the relay no longer lists is kept, in case the list read was stale. */
export const FORGOTTEN_ABSENT_KEEP_MS = 30 * 24 * 60 * 60_000;

/** Whether `e` hides `p`: the same session (sids compared only when both have one), still offline since the period it was forgotten in. */
export function hides(e: Forgotten, p: Peer): boolean {
  return p.status === "offline" && p.address === e.address && (e.sid === undefined || p.sid === undefined || p.sid === e.sid) && p.since <= e.since;
}

/** Whether any entry hides `p`. */
export function isForgotten(p: Peer, list: readonly Forgotten[]): boolean {
  return list.some((e) => hides(e, p));
}

/** A listed row, with its check-in state when it has one. */
type Listed = Peer & { checkIn?: CheckIn };

/** The device part of an address. */
const deviceOf = (address: string): string => address.slice(address.indexOf("@") + 1);

/**
 * The listed offline session `address` names, for a forget: refused for a bare name (naming each
 * address it could mean), an address that is not one, `self` (the asking process's own session),
 * an address the relay does not list, and a session that is online.
 */
export function sessionToForget<T extends Listed>(rows: readonly T[], address: string, self: string | undefined): T {
  const shown = sanitizeForDisplay(address);
  if (!address.includes("@")) {
    const could = rows.filter((p) => p.address.slice(0, p.address.indexOf("@")) === address).map((p) => p.address).sort();
    const which = could.length === 0 ? "" : could.length === 1 ? ` (did you mean ${could[0]!}?)` : `: ${shown} could be ${could.join(" or ")}`;
    throw new ClientError(`give the full address, name@device${which}`, "input");
  }
  if (!sessionAddressSchema.safeParse(address).success) throw new ClientError(`not a session address: ${shown} (use name@device)`, "input");
  if (address === self) throw new ClientError(`${shown} is this session; it cannot forget itself`, "self");
  const row = rows.find((p) => p.address === address);
  if (row === undefined) throw new ClientError(`no session ${shown} is listed on the mesh`, "not_found");
  if (row.checkIn !== undefined) throw new ClientError(`${shown} checks in ${everyText(row.checkIn.every)}, so it would be listed again at once; only an offline session can be forgotten`, "online");
  if (row.status !== "offline") throw new ClientError(`${shown} is online; only an offline session can be forgotten`, "online");
  return row;
}

/**
 * The sessions of device `name` a forget hides (every one listed as offline) and those it leaves
 * (online, or checking in: standby.ts). Refused for this device, and for a name neither the roster nor the relay's list knows.
 */
export function deviceToForget<T extends Listed>(rows: readonly T[], name: string, roster: readonly string[], self: string): { offline: T[]; online: string[]; inRoster: boolean } {
  if (name === self) throw new ClientError(`${sanitizeForDisplay(name)} is this device; it cannot forget itself`, "self");
  const mine = rows.filter((p) => deviceOf(p.address) === name);
  const inRoster = roster.includes(name);
  if (!inRoster && mine.length === 0) throw new ClientError(`no device named ${sanitizeForDisplay(name)} in the roster or among the listed sessions`, "not_found");
  const offline = (p: T): boolean => presenceOf(p) === "offline";
  return { offline: mine.filter(offline), online: mine.filter((p) => !offline(p)).map((p) => p.address).sort(), inRoster };
}

/** What forgetting says every time: it hides, here only, and revokes nothing. */
export const FORGET_IS_LOCAL = "This device only: nothing is revoked, and the relay, the roster and other devices see no change.";

/** What `wim peers forget` says for a session. */
export function sessionForgotLines(address: string): string[] {
  return [
    `Forgot ${address}: wim peers, the agents' peers tool and the VS Code Mesh view no longer list it while it stays offline. It is listed again if it comes back online; wim peers unforget ${address} brings it back now. Its messages and history stay.`,
    FORGET_IS_LOCAL,
  ];
}

/** What `wim peers forget --device` says: what it hid, what stays listed, and the roster step it never takes. */
export function deviceForgotLines(name: string, plan: { offline: readonly Peer[]; online: readonly string[]; inRoster: boolean }): string[] {
  const shown = sanitizeForDisplay(name);
  const hidden = plan.offline.map((p) => p.address).sort();
  return [
    hidden.length === 0 ? `Device ${shown} has no offline session listed; nothing was hidden.` : `Forgot device ${shown}: ${hidden.join(", ")} no longer listed while offline.`,
    ...(plan.online.length === 0 ? [] : [`Still listed, because online: ${plan.online.join(", ")}.`]),
    FORGET_IS_LOCAL,
    plan.inRoster ? `${shown} is still in the mesh's roster. To remove it from the mesh, an admin runs wim devices revoke ${shown}.` : `${shown} is not in the roster any more.`,
  ];
}

/** The hide-list file, `meshes/<mesh>/forgotten.json`. Every change runs under a lock beside it. */
export class ForgottenList {
  readonly path: string;
  private readonly env: FsEnv;
  private readonly now: () => number;

  constructor(path: string, env: FsEnv, now: () => number) {
    this.path = path;
    this.env = env;
    this.now = now;
  }

  /** The entries, and whether the file is damaged (unreadable, not JSON, or holding anything but entries). */
  private async load(): Promise<{ list: Forgotten[]; damaged: boolean }> {
    let raw: unknown;
    try {
      raw = await readJson(this.path);
    } catch {
      return { list: [], damaged: true };
    }
    if (raw === undefined) return { list: [], damaged: false };
    const list = (raw as { sessions?: unknown } | null)?.sessions;
    return (raw as { v?: unknown } | null)?.v === 1 && Array.isArray(list) && list.every(isForgottenEntry) ? { list, damaged: false } : { list: [], damaged: true };
  }

  /** The entries. A damaged file reads as none: everything is shown. */
  async read(): Promise<Forgotten[]> {
    return (await this.load()).list;
  }

  /**
   * Forgets `rows` (offline sessions listed now), each in place of any entry for its address.
   * `current` is a list of the relay's rows, possibly one this process cached while disconnected,
   * so it drops only what that list proves can never hide anything again: an entry whose address
   * is now held by another session, or whose session went offline again since (a newer `since`
   * only moves forward). An entry whose session the list lacks is kept, unless it was forgotten
   * more than FORGOTTEN_ABSENT_KEEP_MS ago.
   */
  forget(rows: readonly Peer[], current: readonly Peer[], device = false): Promise<Forgotten[]> {
    return this.change((list) => {
      const at = this.now();
      const added = rows.map((p): Forgotten => ({ address: p.address, ...(p.sid === undefined ? {} : { sid: p.sid }), since: p.since, at, ...(device ? { device: true as const } : {}) }));
      const spent = (e: Forgotten): boolean => {
        const row = current.find((p) => p.address === e.address);
        if (row === undefined) return at - e.at > FORGOTTEN_ABSENT_KEEP_MS;
        return (e.sid !== undefined && row.sid !== undefined && row.sid !== e.sid) || (row.status === "offline" && row.since > e.since);
      };
      const kept = [...list.filter((e) => !rows.some((p) => p.address === e.address) && !spent(e)), ...added];
      return { list: kept, out: added };
    });
  }

  /** Brings back every session forgotten under `target`, an address or a device name: the addresses brought back. */
  unforget(target: string): Promise<string[]> {
    const match = target.includes("@") ? (e: Forgotten) => e.address === target : (e: Forgotten) => deviceOf(e.address) === target;
    return this.change((list) => {
      const gone = list.filter(match);
      return { list: gone.length === 0 ? undefined : list.filter((e) => !match(e)), out: gone.map((e) => e.address).sort() };
    });
  }

  /** Reads, changes and writes back the list under the lock; a damaged file is never written over. */
  private change<T>(f: (list: Forgotten[]) => { list: Forgotten[] | undefined; out: T }): Promise<T> {
    return withLock(
      `${this.path}.lock`,
      async () => {
        const read = await this.load();
        if (read.damaged) throw new ClientError(`${this.path} is damaged; it is left as it is (remove it to forget or bring back sessions again)`, "damaged");
        const { list, out } = f(read.list);
        if (list !== undefined) await writeJson(this.path, { v: 1, sessions: list }, this.env);
        return out;
      },
      this.env,
    );
  }
}
