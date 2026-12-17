// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Characters that can hide or reorder text on screen: C0 controls other than tab and newline, DEL,
// C1 controls, line and paragraph separators, every format character (general category Cf: the
// soft hyphen, bidirectional controls, zero-width characters, Unicode tags, interlinear annotation
// and the like), every default-ignorable code point (variation selectors, fillers, and the code
// points Unicode reserves as invisible), and unpaired surrogates. Tags and variation selectors can
// smuggle invisible text, one or two characters per byte.
export const HIDDEN =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029\p{Cf}\p{Default_Ignorable_Code_Point}]|[\uD800-\uDFFF]/gu;

/** Replaces hidden and control characters without exposing the shared matcher. */
export function replaceHidden(text: string, replacement: string): string {
  return text.replace(HIDDEN, replacement);
}

/** Whether `text` holds a hidden or control character (tab and newline aside). */
export function hasHidden(text: string): boolean {
  return replaceHidden(text, "") !== text;
}
