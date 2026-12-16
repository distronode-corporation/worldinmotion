// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Secrets by NAME. The config names a secret ("ONCALL_PHONE"); a source turns the name into its
// value at the moment it is needed. A value is never logged, printed or put on a command line:
// what anyone sees is its length and a keyed hash prefix (fingerprint).

import { createHmac } from "node:crypto";

/** A secret's name: letters, digits, `_` and `-`, as environment variables and GCP Secret Manager both take. */
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,254}$/;

/** Runs a program with no shell; `code` is null when it was killed. Matches the client's `Run`. */
export type RunProgram = (
  cmd: string,
  args: readonly string[],
  input?: string,
  options?: { timeoutMs?: number },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/**
 * A source that could not be read, as opposed to one that does not hold the name: `why` says what
 * went wrong in words a person can act on, and never carries a value.
 */
export class SourceFailure {
  readonly why: string;

  constructor(why: string) {
    this.why = why;
  }
}

/**
 * One place secrets may come from. `get` answers undefined when this source does not hold the
 * name, and a SourceFailure when it could not be asked.
 */
export interface SecretSource {
  /** How the source is named in logs: `env`, `gsm project p`. Never a value. */
  readonly label: string;
  get(name: string): Promise<string | undefined | SourceFailure>;
}

/**
 * The length and an HMAC-SHA256 prefix under this install's salt: the only form in which a secret
 * is ever shown. Keyed, so a log line cannot be reversed by hashing every candidate of a
 * low-entropy secret (a phone number), while lines from one install still match across runs.
 */
export function fingerprint(value: string, salt: Buffer): string {
  return `len=${value.length} hmac=${createHmac("sha256", salt).update(value, "utf8").digest("hex").slice(0, 8)}`;
}

/** Environment variables: the variable named `prefix + name`. */
export class EnvSource implements SecretSource {
  readonly label: string;
  private readonly env: Record<string, string | undefined>;
  private readonly prefix: string;

  constructor(env: Record<string, string | undefined>, prefix = "") {
    this.env = env;
    this.prefix = prefix;
    this.label = prefix === "" ? "env" : `env ${prefix}*`;
  }

  get(name: string): Promise<string | undefined> {
    const key = this.prefix + name;
    // Own properties only: `__proto__` is a valid name and must not read Object.prototype.
    const value = Object.hasOwn(this.env, key) ? this.env[key] : undefined;
    return Promise.resolve(value === undefined || value.trim() === "" ? undefined : value.trim());
  }
}

/** How long one gcloud read may take before it is stopped. */
export const GSM_TIMEOUT_MS = 45_000;

/**
 * Why a gcloud read that did not exit 0 failed, from its exit and stderr, or undefined when
 * Secret Manager answered that the secret (or a version of it) does not exist. stderr names the
 * secret, the project and the account, never the value; only the category is kept.
 */
export function gsmFailure(code: number | null, stderr: string): SourceFailure | undefined {
  if (code === null) return new SourceFailure(`gcloud was stopped after ${GSM_TIMEOUT_MS / 1000} s with no answer`);
  if (/\bNOT_FOUND\b/.test(stderr)) return undefined;
  if (/\bPERMISSION_DENIED\b/.test(stderr)) return new SourceFailure("permission denied: the account gcloud uses cannot read this secret");
  if (/\bFAILED_PRECONDITION\b/.test(stderr)) return new SourceFailure("the latest version is disabled or destroyed");
  if (/problem (refreshing|reauthenticating)|reauthentication|invalid_grant|cannot prompt during non-interactive/i.test(stderr)) {
    return new SourceFailure("the gcloud login has expired or needs reauthentication (run gcloud auth login)");
  }
  if (/do not currently have an active account|default credentials were not found|could not find default credentials/i.test(stderr)) {
    return new SourceFailure("gcloud has no login or application default credentials (run gcloud auth login)");
  }
  return new SourceFailure(`gcloud exited ${code}`);
}

/**
 * Google Cloud Secret Manager through the gcloud CLI, so the person's own gcloud login (or a
 * service account it impersonates) decides access, and no Google library is bundled. gcloud's
 * stderr is never shown: it is read only to tell a secret that does not exist from a read that
 * failed, and why (gsmFailure). `gcloud` is its absolute path when the config gives one, else it
 * is looked up on PATH.
 */
export class GsmSource implements SecretSource {
  readonly label: string;
  private readonly project: string;
  private readonly run: RunProgram;
  private readonly gcloud: string | undefined;

  constructor(project: string, run: RunProgram, gcloud?: string) {
    this.project = project;
    this.run = run;
    this.gcloud = gcloud;
    this.label = `gsm project ${project}`;
  }

  async get(name: string): Promise<string | undefined | SourceFailure> {
    let res: Awaited<ReturnType<RunProgram>>;
    try {
      res = await this.run(this.gcloud ?? "gcloud", ["secrets", "versions", "access", "latest", `--secret=${name}`, `--project=${this.project}`], "", { timeoutMs: GSM_TIMEOUT_MS });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") return new SourceFailure(`gcloud could not be started (${code ?? "unknown error"})`);
      return new SourceFailure(this.gcloud === undefined ? 'gcloud is not on PATH (give its absolute path as "gcloud" in this gsm source)' : `${this.gcloud} does not exist`);
    }
    if (res.code !== 0) return gsmFailure(res.code, res.stderr);
    const value = res.stdout.trim();
    return value === "" ? undefined : value;
  }
}

/**
 * The macOS login keychain through `/usr/bin/security` (by absolute path, never looked up on PATH):
 * the generic password whose service is `service` and whose account is the secret's name. A launch
 * agent can read it only while the login keychain is unlocked, and only when the item trusts
 * `/usr/bin/security` (`-T`): otherwise macOS would ask in a dialog nobody sees, so the read fails
 * and the next source is tried. On any other system this source holds nothing.
 */
export class KeychainSource implements SecretSource {
  readonly label: string;
  private readonly service: string;
  private readonly run: RunProgram;
  private readonly platform: NodeJS.Platform;

  constructor(service: string, run: RunProgram, platform: NodeJS.Platform = process.platform) {
    this.service = service;
    this.run = run;
    this.platform = platform;
    this.label = `keychain service ${service}`;
  }

  async get(name: string): Promise<string | undefined> {
    if (this.platform !== "darwin") return undefined;
    try {
      // `-w` prints only the password; stderr (the item is missing, the keychain is locked, the
      // dialog was refused) never holds the value and is dropped, as gcloud's is.
      const res = await this.run("/usr/bin/security", ["find-generic-password", "-s", this.service, "-a", name, "-w"], "", { timeoutMs: 10_000 });
      if (res.code !== 0) return undefined;
      const value = res.stdout.trim();
      return value === "" ? undefined : value;
    } catch {
      return undefined;
    }
  }
}

/** A resolved secret and the source that held it. */
export type Resolved = { value: string; source: string };

/** Thrown when no source holds a secret. Names the secret and the sources (and why any failed), never a value. */
export class SecretMissing extends Error {
  readonly secret: string;

  constructor(secret: string, tried: readonly string[]) {
    super(`no source holds the secret ${secret} (tried: ${tried.join(", ")})`);
    this.secret = secret;
  }
}

/**
 * The first source, in order, that holds `name`. A source that does not hold it is logged as
 * `not in`, one that could not be read as `could not read`, with why.
 */
export async function resolveSecret(name: string, sources: readonly SecretSource[], log?: (line: string) => void): Promise<Resolved> {
  const tried: string[] = [];
  for (const source of sources) {
    const value = await source.get(name);
    if (typeof value === "string") return { value, source: source.label };
    if (value instanceof SourceFailure) {
      log?.(`secret ${name}: could not read ${source.label}: ${value.why}`);
      tried.push(`${source.label} (could not read: ${value.why})`);
    } else {
      log?.(`secret ${name}: not in ${source.label}`);
      tried.push(source.label);
    }
  }
  throw new SecretMissing(name, tried);
}
