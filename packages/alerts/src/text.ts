// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { findSecrets, fitsUtf8, sanitizeForDisplay } from "@worldinmotion/protocol";

/** The longest a label value, a name or a URL is shown. */
export const SHORT_MAX = 200;
/** The longest a summary or description is shown. */
export const LONG_MAX = 1000;
/** The most alerts one message lists; the rest are counted. */
export const MAX_LISTED = 20;
/**
 * The largest message text, in UTF-8 bytes: far under the mesh's limit, so a group of long alerts
 * stays readable and one webhook cannot fill a recipient's context.
 */
export const MAX_MESSAGE_BYTES = 16 * 1024;

/**
 * One line of untrusted text: hidden characters made visible, whitespace runs (newlines included)
 * folded to one space, and cut to `max` characters with an ellipsis. Nothing in it is ever
 * evaluated: a `{{ template }}` in an annotation is shown as written.
 */
export function oneLine(value: string, max = SHORT_MAX): string {
  const flat = sanitizeForDisplay(value).replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 3).join("")}...`;
}

/** An http(s) link from the payload, as one line, or undefined for anything else. */
export function link(value: string | undefined | null): string | undefined {
  if (value === undefined || value === null) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  return oneLine(value);
}

/**
 * Joins a header and the blocks that fit under MAX_MESSAGE_BYTES (and MAX_LISTED), then a line
 * that counts what was left out, including what the sender itself cut (`truncatedBySender`).
 */
export function compose(header: string[], blocks: string[][], truncatedBySender = 0): string {
  const lines = [...header];
  let listed = 0;
  for (const block of blocks) {
    if (listed === MAX_LISTED || !fitsUtf8([...lines, ...block, "...and 99999 more"].join("\n"), MAX_MESSAGE_BYTES)) break;
    lines.push(...block);
    listed += 1;
  }
  const more = blocks.length - listed + truncatedBySender;
  if (more > 0) lines.push(`...and ${more} more${truncatedBySender > 0 ? ` (${truncatedBySender} cut by the sender)` : ""}`);
  return lines.join("\n");
}

/**
 * The secret-shape refusal: text that looks like it carries a credential is not relayed. What
 * goes instead names only the patterns found and the source, never the matching text.
 */
export function refuseSecrets(text: string, what: string): { text: string; refused: string[] } {
  const found = findSecrets(text);
  if (found.length === 0) return { text, refused: [] };
  return {
    text: `${what}: withheld by wim alerts, because its text looks like it carries a credential (${found.join(", ")}). Check the alert at its source.`,
    refused: found,
  };
}
