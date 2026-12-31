// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The admin side of adding a device (SPEC section 5): the invite records, the checks a join
// request passes before a person is asked about it, the comparison code the person types, and
// the join requests an admin device keeps on disk until the person admits one
// (`wim devices pending`, `wim devices admit`).

import { b64u, isVectorKey, sasFor, verifyJoin, type JoinBody, type JoinDevice, type Roster } from "@worldinmotion/protocol";
import { join } from "node:path";
import { listFiles, readJson, removeFile, tryRemove, whileBusy, withLock, writeJson, type FsEnv } from "./fsx.ts";
import type { MeshFiles } from "./mesh.ts";

export type InviteRecord = {
  v: 1;
  id: string;
  exp: number;
  /** Recorded on this device only, never in the code (SPEC section 5). */
  auto: boolean;
  /**
   * The person said, before the code was shown, that the new device is one of theirs: its join
   * sets `deliver` here (SPEC section 6a). Recorded on this device only, never in the code, and
   * never with `auto`. Missing in a record from before 0.2.0: not own.
   */
  own?: boolean;
  used: boolean;
  created: number;
  /** b64u; deleted once the invite is used or expired. */
  secret?: string;
};

/** Whether admitting on this invite trusts the device: made as an own-device one, never with auto-accept. */
export function ownInvite(r: InviteRecord): boolean {
  return r.own === true && !r.auto;
}

/** The invite records of a mesh, with expired secrets deleted as they are found. */
export class Invites {
  private readonly files: MeshFiles;
  private readonly env: FsEnv;
  private readonly now: () => number;
  constructor(files: MeshFiles, env: FsEnv, now: () => number) {
    this.files = files;
    this.env = env;
    this.now = now;
  }

  private path(id: string): string {
    return join(this.files.invitesDir, `${id}.json`);
  }

  async get(id: string): Promise<InviteRecord | undefined> {
    if (!/^[A-Za-z0-9_-]{22}$/.test(id)) return undefined;
    const raw = (await readJson(this.path(id))) as InviteRecord | undefined;
    if (raw === undefined) return undefined;
    if (raw.exp <= this.now() && raw.secret !== undefined) {
      const { secret: _s, ...rest } = raw;
      await writeJson(this.path(id), rest, this.env);
      return rest;
    }
    return raw;
  }

  async put(r: InviteRecord): Promise<void> {
    await writeJson(this.path(r.id), r, this.env);
  }

  /** Marks an invite used and deletes its secret (SPEC section 5). */
  async markUsed(id: string): Promise<void> {
    const r = await this.get(id);
    if (r === undefined) return;
    const { secret: _s, ...rest } = r;
    await this.put({ ...rest, used: true });
  }

  async remove(id: string): Promise<void> {
    await removeFile(this.path(id));
  }
}

/** What a join request is to this admin device, before any person is asked. */
export type Screened =
  | { outcome: "ignored" | "refused"; reason: string }
  | { outcome: "ok"; record: InviteRecord; device: JoinDevice; sas: string };

export const EXPIRED = { outcome: "refused", reason: "the invite has expired" } as const;

/**
 * The checks of SPEC section 5 that need no person: an invite this device issued, unused and
 * unexpired by its own clock; proof, signature and id; no published test-vector key; the name
 * free and the device new to the mesh.
 */
export async function screenJoin(invites: Invites, roster: Roster, body: JoinBody, now: number): Promise<Screened> {
  const record = await invites.get(body.invite);
  if (record === undefined) return { outcome: "ignored", reason: "not an invite this device issued" };
  if (record.used) return { outcome: "refused", reason: "the invite was already used" };
  if (record.exp <= now || record.secret === undefined) return EXPIRED;
  const v = verifyJoin(body, b64u.decode(record.secret));
  if (!v.ok) return { outcome: "refused", reason: v.reason };
  const device = v.value.device;
  // The published test vectors' secrets are public (SPEC section 16).
  if ([device.sign, device.box].some(isVectorKey)) return { outcome: "refused", reason: "the device holds a published test-vector key" };
  if (roster.devices.some((d) => d.name === device.name)) return { outcome: "refused", reason: `the name ${device.name} is taken` };
  if (roster.devices.some((d) => d.id === device.id) || roster.revoked.includes(device.id)) return { outcome: "refused", reason: "that device is already known" };
  return { outcome: "ok", record, device, sas: sasFor(device) };
}

/**
 * Whether what the person typed is the comparison code `sas` (`XXXXX-XXXXX`). Case, dashes and
 * spaces do not count, and the letters Crockford base32 leaves out read as the digits they look
 * like (I and L as 1, O as 0).
 */
export function sameCode(typed: string, sas: string): boolean {
  const norm = (s: string): string => s.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
  return norm(typed) === norm(sas);
}

/** A join request kept on disk for the person: never its comparison code, which the person types. */
/** `own`: its invite was made for one of the person's own devices, so admitting it trusts it. */
export type PendingRow = { name: string; id: string; invite: string; at: number; exp: number; own: boolean };

type PendingFile = { v: 1; at: number; exp: number; body: JoinBody };

/** At most this many join requests wait on one device; the oldest goes first. */
export const PENDING_MAX = 16;

/**
 * Join requests this admin device received and screened, kept until a person admits one or its
 * invite is used or expires. Every session of the device writes here, so a request that arrived
 * while nobody was at `wim invite` is still there for `wim devices admit`.
 */
export class PendingJoins {
  /** The requests the last `list` left out because they could not be read, each as `<invite>/<device id>`. */
  skipped: string[] = [];
  private readonly files: MeshFiles;
  private readonly env: FsEnv;

  constructor(files: MeshFiles, env: FsEnv) {
    this.files = files;
    this.env = env;
  }

  private path(invite: string, device: string): string {
    return join(this.files.joinsDir, `${invite}.${device}.json`);
  }

  /** Keeps a screened request. True when it was not kept before. */
  async save(body: JoinBody, exp: number, now: number): Promise<boolean> {
    const path = this.path(body.invite, body.device.id);
    // Under a lock, so that of two sessions that save it at once only one calls it new. One for all
    // requests: a lock leaves a small file behind (`.ns`), which one for each would leave for each.
    const fresh = await withLock(`${this.files.joinsDir}.lock`, async () => {
      const first = (await readJson(path).catch(() => undefined)) === undefined;
      await writeJson(path, { v: 1, at: now, exp, body } satisfies PendingFile, this.env);
      return first;
    }, this.env);
    // Those whose invite has expired go first: one that still waits is never dropped for them.
    const rows = (await this.entries()).read.sort((x, y) => Number(x.file.exp > now) - Number(y.file.exp > now) || x.file.at - y.file.at);
    for (const { name } of rows.slice(0, Math.max(0, rows.length - PENDING_MAX))) await this.drop(name);
    return fresh;
  }

  /** Removes a file that no longer counts. One that cannot be removed is found again, and counts no more then either. */
  private async drop(name: string): Promise<void> {
    await tryRemove(join(this.files.joinsDir, name), this.env).catch(() => false);
  }

  /** The kept files, and those that cannot be read just now, with why. One that is damaged is removed. */
  private async entries(): Promise<{ read: Array<{ name: string; file: PendingFile }>; unread: Array<{ name: string; error: unknown }> }> {
    const read: Array<{ name: string; file: PendingFile }> = [];
    const unread: Array<{ name: string; error: unknown }> = [];
    for (const name of await listFiles(this.files.joinsDir)) {
      if (!name.endsWith(".json")) continue;
      let file: PendingFile | undefined;
      try {
        file = (await whileBusy(() => readJson(join(this.files.joinsDir, name)), this.env.platform)) as PendingFile | undefined;
      } catch (error) {
        // An error with a code is the system's (too many open files, a busy file), not the content's.
        if ((error as NodeJS.ErrnoException).code !== undefined) {
          unread.push({ name, error });
          continue;
        }
      }
      // A request is checked again when it is admitted; here it only has to read.
      if (typeof file?.at !== "number" || typeof file.exp !== "number" || verifyJoin(file.body).ok !== true) await this.drop(name);
      else read.push({ name, file });
    }
    return { read, unread };
  }

  /**
   * The requests still waiting, oldest first, with their bodies. Dropped as they are found: one
   * whose invite expired or was used, and one whose device the roster already lists or revoked.
   *
   * One that cannot be read just now stays, and is left out (`skipped`). With `strict` it rejects
   * instead: for the count that decides about trust, which must not miss one.
   */
  async list(roster: Roster, invites: Invites, now: number, strict = false): Promise<Array<PendingRow & { body: JoinBody }>> {
    const rows: Array<PendingRow & { body: JoinBody }> = [];
    const { read, unread } = await this.entries();
    this.skipped = [];
    const skip = (name: string, error: unknown): void => {
      if (strict) throw error;
      this.skipped.push(name.slice(0, -".json".length).replace(".", "/"));
    };
    for (const { name, error } of unread) {
      // Its name says which invite it came with. Once that is over, the request is too, read or not.
      const over = await invites.get(name.split(".")[0]!).then((r) => r === undefined || r.used || r.exp <= now, () => false);
      if (over) await this.drop(name);
      else skip(name, error);
    }
    for (const { name, file } of read) {
      const d = file.body.device;
      const known = roster.devices.some((x) => x.id === d.id) || roster.revoked.includes(d.id);
      let record: InviteRecord | undefined;
      try {
        record = await invites.get(file.body.invite);
      } catch (error) {
        skip(name, error);
        continue;
      }
      const live = file.exp > now && record?.used === false;
      if (known || !live) await this.drop(name);
      else rows.push({ name: d.name, id: d.id, invite: file.body.invite, at: file.at, exp: file.exp, own: ownInvite(record!), body: file.body });
    }
    return rows.sort((x, y) => x.at - y.at);
  }

  /** Drops every request on an invite (it was used), or one device's request on it. */
  async remove(invite: string, device?: string): Promise<void> {
    for (const name of await listFiles(this.files.joinsDir)) {
      if (name.startsWith(`${invite}.${device ?? ""}`)) await tryRemove(join(this.files.joinsDir, name), this.env);
    }
  }
}
