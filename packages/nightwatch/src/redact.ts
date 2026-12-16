// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The last guard on the way out: every log and error line night watch prints passes through a
// Redactor that masks each secret value resolved so far. A provider's or a library's error text
// can quote what it was given (Twilio names the number it refused, fetch quotes a URL it could not
// parse), and a health-ping URL or the number to call is a secret.

/** Values shorter than this are not masked: they would match ordinary text. */
export const REDACT_MIN = 6;

export class Redactor {
  private values: string[] = [];

  add(value: string): void {
    if (value.length < REDACT_MIN || this.values.includes(value)) return;
    // Longest first, so a value inside another is not masked first and the longer one left half shown.
    this.values = [...this.values, value].sort((a, b) => b.length - a.length);
  }

  apply(text: string): string {
    let out = text;
    for (const v of this.values) out = out.split(v).join("[redacted]");
    return out;
  }
}
