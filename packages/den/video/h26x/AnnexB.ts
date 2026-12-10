// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

export function isAnnexB(data: ArrayLike<number>): boolean {
  return annexBBoxSize(data) != undefined;
}

export function annexBBoxSize(data: ArrayLike<number>): number | undefined {
  // Annex B is a byte stream format where each NALU is prefixed with a start code, typically
  // 0x000001 or 0x00000001.
  if (data.length < 4) {
    return undefined;
  }

  if (data[0] === 0 && data[1] === 0) {
    if (data[2] === 1) {
      return 3;
    } else if (data[2] === 0 && data[3] === 1) {
      return 4;
    }
  }

  return undefined;
}

export function getFirstNaluOfType(
  data: Uint8Array,
  naluType: number,
  getType: (headerByte: number) => number,
): Uint8Array | undefined {
  const boxSize = annexBBoxSize(data);
  if (boxSize == undefined) {
    return undefined;
  }

  let i = boxSize;
  while (i < data.length) {
    const curNaluType = getType(data[i]!);
    if (curNaluType === naluType) {
      const end = findNextStartCode(data, i + 1);
      return data.subarray(i, end);
    }

    i = findNextStartCodeEnd(data, i + 1);
  }

  return undefined;
}

/**
 * Find the index of the next start code (0x000001 or 0x00000001) in the
 * given buffer, starting at the given offset.
 */
export function findNextStartCode(data: ArrayLike<number>, start: number): number {
  const from = start < 0 ? 0 : start;
  if (from >= data.length - 3) {
    return data.length;
  }

  if (data instanceof Uint8Array) {
    let idx = data.indexOf(1, from + 2);
    while (idx !== -1) {
      if (data[idx - 1] === 0 && data[idx - 2] === 0) {
        if (idx - 3 >= from && data[idx - 3] === 0) {
          return idx - 3;
        }
        // Preserve exact parity with `while (i < data.length - 3)` for a 3-byte start code.
        if (idx < data.length - 1) {
          return idx - 2;
        }
        return data.length;
      }
      // Since data[idx] === 1, the earliest next `0x00 0x00 0x01` has its `0x01` at idx + 3.
      idx = data.indexOf(1, idx + 3);
    }
    return data.length;
  }

  let i = from;
  while (i < data.length - 3) {
    const isStartCode3Bytes = data[i + 0] === 0 && data[i + 1] === 0 && data[i + 2] === 1;
    if (isStartCode3Bytes) {
      return i;
    }
    const isStartCode4Bytes =
      i + 3 < data.length &&
      data[i + 0] === 0 &&
      data[i + 1] === 0 &&
      data[i + 2] === 0 &&
      data[i + 3] === 1;
    if (isStartCode4Bytes) {
      return i;
    }
    i++;
  }
  return data.length;
}

/**
 * Find the index of the end of the next start code (0x000001 or 0x00000001) in the
 * given buffer, starting at the given offset.
 */
export function findNextStartCodeEnd(data: ArrayLike<number>, start: number): number {
  const from = start < 0 ? 0 : start;
  if (from >= data.length - 3) {
    return data.length;
  }

  if (data instanceof Uint8Array) {
    let idx = data.indexOf(1, from + 2);
    while (idx !== -1) {
      if (data[idx - 1] === 0 && data[idx - 2] === 0) {
        if (idx - 3 >= from && data[idx - 3] === 0) {
          return idx + 1;
        }
        if (idx < data.length - 1) {
          return idx + 1;
        }
        return data.length;
      }
      idx = data.indexOf(1, idx + 3);
    }
    return data.length;
  }

  let i = from;
  while (i < data.length - 3) {
    const isStartCode3Bytes = data[i + 0] === 0 && data[i + 1] === 0 && data[i + 2] === 1;
    if (isStartCode3Bytes) {
      return i + 3;
    }
    const isStartCode4Bytes =
      i + 3 < data.length &&
      data[i + 0] === 0 &&
      data[i + 1] === 0 &&
      data[i + 2] === 0 &&
      data[i + 3] === 1;
    if (isStartCode4Bytes) {
      return i + 4;
    }
    i++;
  }
  return data.length;
}
