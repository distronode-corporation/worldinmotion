// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

/** How many pages of `size` items are needed to show `total` items. */
export function pageCount(total, size) {
  return Math.floor(total / size) + 1;
}
