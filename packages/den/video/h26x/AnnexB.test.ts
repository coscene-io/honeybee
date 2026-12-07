// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  annexBBoxSize,
  findNextStartCode,
  findNextStartCodeEnd,
  getFirstNaluOfType,
  isAnnexB,
} from "./AnnexB";

describe("AnnexB", () => {
  it("matches generic ArrayLike<number> fallback for every byte pattern of lengths 0..8 over {0,1,2}", () => {
    for (let len = 0; len <= 8; len++) {
      const total = 3 ** len;
      const bytes = new Uint8Array(len);
      for (let mask = 0; mask < total; mask++) {
        let value = mask;
        for (let i = 0; i < len; i++) {
          bytes[i] = value % 3;
          value = Math.floor(value / 3);
        }
        const arrayLike = Array.from(bytes);
        for (let start = 0; start <= len + 1; start++) {
          expect(findNextStartCode(bytes, start)).toBe(findNextStartCode(arrayLike, start));
          expect(findNextStartCodeEnd(bytes, start)).toBe(findNextStartCodeEnd(arrayLike, start));
        }
      }
    }
  });

  it("handles non-zero subarray byteOffset views cleanly without reading outside the slice", () => {
    // Backing buffer contains start codes before and after the sliced view.
    const backing = new Uint8Array([
      0x00, 0x00, 0x01, 0x67, 0xaa, 0xbb, 0x00, 0x00, 0x00, 0x01, 0x65, 0xcc, 0x00, 0x00, 0x01,
      0x41,
    ]);
    const view = backing.subarray(4, 12); // [0xaa, 0xbb, 0x00, 0x00, 0x00, 0x01, 0x65, 0xcc]
    const arrayLike = Array.from(view);

    for (let start = 0; start <= view.length + 1; start++) {
      expect(findNextStartCode(view, start)).toBe(findNextStartCode(arrayLike, start));
      expect(findNextStartCodeEnd(view, start)).toBe(findNextStartCodeEnd(arrayLike, start));
    }
    expect(findNextStartCode(view, 0)).toBe(2);
    expect(findNextStartCodeEnd(view, 0)).toBe(6);

    const naluView = backing.subarray(6, 12); // [0x00, 0x00, 0x00, 0x01, 0x65, 0xcc]
    expect(isAnnexB(naluView)).toBe(true);
    expect(annexBBoxSize(naluView)).toBe(4);
    const idr = getFirstNaluOfType(naluView, 5, (header) => header & 0x1f);
    expect(idr).toEqual(new Uint8Array([0x65, 0xcc]));
  });

  it("handles 5+ leading zero runs and trailing incomplete start codes identically to ArrayLike", () => {
    const cases = [
      [0, 0, 0, 0, 0, 1, 0x65, 0x88],
      [0, 0, 0, 0, 1, 0x65],
      [0x65, 0, 0, 1],
      [0x65, 0, 0, 0, 1],
      [0, 0, 1, 0, 0, 1],
      [0, 0, 1, 0, 0, 0, 1],
      [1, 1, 0, 0, 1, 0x41],
      [0, 1, 0, 0, 0, 1, 0x41],
    ];
    for (const seq of cases) {
      const typed = new Uint8Array(seq);
      for (let start = -1; start <= seq.length + 1; start++) {
        expect(findNextStartCode(typed, start)).toBe(findNextStartCode(seq, start));
        expect(findNextStartCodeEnd(typed, start)).toBe(findNextStartCodeEnd(seq, start));
      }
    }
  });
});
