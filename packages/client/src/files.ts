// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Received files are saved under a name this client makes up, in the session's files/ folder,
// with no execute permission. The sender's name is only a hint inside it.

import { promises as fs } from "node:fs";
import { findSecrets, replaceHidden } from "@worldinmotion/protocol";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import { ensureDir } from "./fsx.ts";

/** A safe local file name: the message id, then the sender's name reduced to `[A-Za-z0-9._-]`. */
export function safeFileName(id: string, name: string): string {
  const reduced = name
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+/, "")
    .slice(0, 80);
  return `${id}-${reduced === "" ? "file" : reduced}`;
}

/** Writes a received file without execute bits, refusing to replace anything. */
export async function saveReceived(dir: string, id: string, name: string, bytes: Uint8Array): Promise<string> {
  await ensureDir(dir);
  const path = join(dir, safeFileName(id, name));
  await fs.writeFile(path, bytes, { mode: 0o600, flag: "wx" });
  return path;
}

const MIME: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".log": "text/plain",
  ".diff": "text/x-diff",
  ".patch": "text/x-diff",
  ".ts": "text/plain",
  ".js": "text/plain",
  ".py": "text/plain",
};

/** A MIME type from the extension, as a label for the receiver; never used to decide anything. */
export function mimeFor(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** A file name the protocol accepts: the base name, cut to 255 characters. */
export function wireFileName(base: string): string {
  // A base name can still hold control characters or a backslash on some file systems.
  const cleaned = [...replaceHidden(base.replace(/[/\\\u0000-\u001F\u007F-\u009F]/g, "_"), "_")].slice(0, 255).join("");
  return cleaned === "" || cleaned === "." || cleaned === ".." ? "file" : cleaned;
}

/** Directories under the user's home that hold credentials, never sent as files. */
export const CREDENTIAL_DIRS = [
  ".ssh",
  ".aws",
  ".azure",
  join(".config", "gcloud"),
  ".gnupg",
  ".kube",
  ".docker",
  join(".config", "gh"),
  join(".config", "glab-cli"),
  join("Library", "Application Support", "glab-cli"),
  join(".config", "mcp"),
  ".terraform.d",
];

/** Files that hold credentials wherever they are, by name in lower case. */
export const CREDENTIAL_FILES: ReadonlySet<string> = new Set([
  ".netrc",
  "_netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".pgpass",
  "pgpass.conf",
  ".claude.json",
  "credentials.json",
  ".credentials.json",
  "application_default_credentials.json",
  "credentials.tfrc.json",
  ".terraformrc",
  "terraform.rc",
  ".vault-token",
]);

/**
 * Credential directories named by the environment, not by the home directory: gcloud's, gh's,
 * glab's and Terraform's on Windows (under `%APPDATA%`), and one moved anywhere (`CLOUDSDK_CONFIG`,
 * `GH_CONFIG_DIR`, `GLAB_CONFIG_DIR`, `AZURE_CONFIG_DIR`, and `XDG_CONFIG_HOME` for gh and glab). A
 * variable that is unset, empty or not an absolute path names nothing.
 */
const ENV_CREDENTIAL_DIRS: ReadonlyArray<readonly [variable: string, sub?: string]> = [
  ["APPDATA", "gcloud"],
  ["APPDATA", "GitHub CLI"],
  ["APPDATA", "glab-cli"],
  ["APPDATA", "terraform.d"],
  ["XDG_CONFIG_HOME", "gh"],
  ["XDG_CONFIG_HOME", "glab-cli"],
  ["CLOUDSDK_CONFIG"],
  ["GH_CONFIG_DIR"],
  ["GLAB_CONFIG_DIR"],
  ["AZURE_CONFIG_DIR"],
];

/** A credential directory and how to name it to the person. */
export type CredentialDir = { dir: string; label: string };

/**
 * The well-known credential directories under `userHome`, for `unsendable` once each is resolved
 * through links: one that is itself a link elsewhere still guards the files it points to.
 */
export function homeCredentialDirs(userHome: string): CredentialDir[] {
  return CREDENTIAL_DIRS.map((d) => ({ dir: join(userHome, d), label: `~/${d}` }));
}

/** The credential directories `vars` names (ENV_CREDENTIAL_DIRS), for `unsendable`. */
export function credentialDirsFrom(vars: Record<string, string | undefined>): CredentialDir[] {
  const dirs: CredentialDir[] = [];
  for (const [variable, sub] of ENV_CREDENTIAL_DIRS) {
    const base = vars[variable];
    if (base === undefined || !isAbsolute(base)) continue;
    if (sub === undefined) dirs.push({ dir: base, label: `$${variable}` });
    else dirs.push({ dir: join(base, sub), label: variable === "APPDATA" ? `%APPDATA%\\${sub}` : `$${variable}/${sub}` });
  }
  return dirs;
}

function inside(dir: string, path: string): boolean {
  const r = relative(dir, path);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

/**
 * Why a path must not be sent (revision 4, M7), or undefined. `path` is already resolved through
 * links, and so is each of `envDirs` (homeCredentialDirs and credentialDirsFrom). Refused: anything under the
 * worldinmotion state directory, well-known credential directories (under the home, or named by
 * the environment), files known to hold credentials (CREDENTIAL_FILES), `.env` files, `*.pem` and `*.key`, and SSH-style `id_*` keys.
 */
export function unsendable(path: string, wimHome: string, userHome: string, envDirs: readonly CredentialDir[] = []): string | undefined {
  if (inside(wimHome, path)) return "it is in the worldinmotion state directory";
  for (const d of CREDENTIAL_DIRS) if (inside(join(userHome, d), path)) return `it is under ~/${d}, which holds credentials`;
  for (const d of envDirs) if (inside(d.dir, path)) return `it is under ${d.label}, which holds credentials`;
  const name = basename(path).toLowerCase();
  if (CREDENTIAL_FILES.has(name)) return `${name} files hold credentials`;
  if (name.endsWith(".env") || name.startsWith(".env.")) return "it is an environment file";
  if (name.endsWith(".pem") || name.endsWith(".key") || name.endsWith(".p12") || name.endsWith(".pfx")) return "it looks like a key or certificate file";
  if (/^id_[a-z0-9_-]+$/.test(name) || /^id_[a-z0-9_-]+\.pub$/.test(name)) return "it looks like an SSH key";
  return undefined;
}

/** The credential patterns found in a file that reads as text; binary files are not scanned. */
export function secretsInFile(bytes: Uint8Array): string[] {
  if (bytes.subarray(0, 8192).includes(0)) return [];
  return findSecrets(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
}
