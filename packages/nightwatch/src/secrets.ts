// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Secrets by NAME. The config names a secret ("ONCALL_PHONE"); a source turns the name into its
// value at the moment it is needed. A value is never logged, printed or put on a command line:
// what anyone sees is its length and a sha256 prefix (fingerprint).

import { createHash } from "node:crypto";

/** A secret's name: letters, digits, `_` and `-`, as environment variables and GCP Secret Manager both take. */
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,254}$/;

/** Runs a program with no shell; `code` is null when it was killed. Matches the client's `Run`. */
export type RunProgram = (
  cmd: string,
  args: readonly string[],
  input?: string,
  options?: { timeoutMs?: number },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/** One place secrets may come from. `get` answers undefined when this source does not hold the name. */
export interface SecretSource {
  /** How the source is named in logs: `env`, `gsm project p`. Never a value. */
  readonly label: string;
  get(name: string): Promise<string | undefined>;
}

/** The length and a sha256 prefix: the only form in which a secret is ever shown. */
export function fingerprint(value: string): string {
  return `len=${value.length} sha256=${createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8)}`;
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

/**
 * Google Cloud Secret Manager through the gcloud CLI, so the person's own gcloud login (or a
 * service account it impersonates) decides access, and no Google library is bundled. gcloud's
 * stderr is dropped: it names the secret and the cause, never the value, and the caller reports
 * the miss in its own words.
 */
export class GsmSource implements SecretSource {
  readonly label: string;
  private readonly project: string;
  private readonly run: RunProgram;

  constructor(project: string, run: RunProgram) {
    this.project = project;
    this.run = run;
    this.label = `gsm project ${project}`;
  }

  async get(name: string): Promise<string | undefined> {
    try {
      const res = await this.run("gcloud", ["secrets", "versions", "access", "latest", `--secret=${name}`, `--project=${this.project}`], "", { timeoutMs: 45_000 });
      if (res.code !== 0) return undefined;
      const value = res.stdout.trim();
      return value === "" ? undefined : value;
    } catch {
      // gcloud missing (ENOENT) or not runnable: this source does not hold it.
      return undefined;
    }
  }
}

/** A resolved secret and the source that held it. */
export type Resolved = { value: string; source: string };

/** Thrown when no source holds a secret. Names the secret and the sources, never a value. */
export class SecretMissing extends Error {
  readonly secret: string;

  constructor(secret: string, sources: readonly SecretSource[]) {
    super(`no source holds the secret ${secret} (tried: ${sources.map((s) => s.label).join(", ")})`);
    this.secret = secret;
  }
}

/** The first source, in order, that holds `name`. */
export async function resolveSecret(name: string, sources: readonly SecretSource[], log?: (line: string) => void): Promise<Resolved> {
  for (const source of sources) {
    const value = await source.get(name);
    if (value !== undefined) return { value, source: source.label };
    log?.(`secret ${name}: not in ${source.label}`);
  }
  throw new SecretMissing(name, sources);
}
