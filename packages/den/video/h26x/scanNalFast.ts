// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { annexBBoxSize } from "./AnnexB";
import { H264 } from "../h264/H264";
import { H265 } from "../h265/H265";

/**
 * Bitmask flags returned by `scanNalFast`.
 * Uses `as const` object (never `const enum`) for `@swc/jest` & `isolatedModules` compatibility.
 */
export const NalFlags = {
  None: 0,
  AnnexB: 1 << 0,
  /** H.264 IDR (type 5) or H.265 IRAP (types 16..21). */
  Keyframe: 1 << 1,
  /**
   * Non-reference frame safe to drop before `VideoDecoder.decode()` without corrupting DPB:
   * - H.264: every VCL slice has `nal_ref_idc === 0` and packet has no SPS/PPS/IDR.
   * - H.265: every VCL slice is TRAIL_N(0), TSA_N(2), STSA_N(4), RADL_N(6), or RASL_N(8)
   *   and packet has no VPS/SPS/PPS/IRAP.
   */
  Disposable: 1 << 2,
  /** H.265 VPS (type 32). */
  HasVps: 1 << 3,
  /** H.264 SPS (type 7) or H.265 SPS (type 33). */
  HasSps: 1 << 4,
  /** H.264 PPS (type 8) or H.265 PPS (type 34). */
  HasPps: 1 << 5,
  /** H.264 ONLY when HasSps is set AND SPS has no B-frame reordering (`hasBFrames !== true`) and needs rewrite. */
  MayNeedSpsRewrite: 1 << 6,
  /** AVC slice_type % 5 === 1 or HEVC slice_type === 0. */
  IsBSlice: 1 << 7,
  /** Invalid NAL header, trailing start code without payload, truncated slice header, or 0 VCL slices. */
  Malformed: 1 << 8,
} as const;

export type FastNalScanResult = {
  flags: number;
  /** Byte offset of the first SPS NALU header inside `data`, or -1 if no SPS is present. */
  spsOffset: number;
  /** Byte length of the first SPS NALU (excluding start code & trailing zeros), or 0 if none. */
  spsLength: number;
  /** Cached SPS picture-reordering indicator when an SPS NALU was found in this access unit. */
  hasBFrames: boolean | undefined;
  /**
   * True when at least one HEVC slice could not be classified as B/non-B (e.g. dependent
   * non-first slice or unknown PPS id), matching `inspectVideoPacket` semantics.
   */
  unknownSlice?: boolean;
};

export type ScanNalFastOptions = {
  /**
   * When set and `data.byteLength > stopAtFirstVclOverBytes`, scans all leading non-VCL NALUs
   * (AUD, VPS, SPS, PPS, SEI, etc.) normally and stops immediately after parsing the first VCL
   * slice header (H.264 types 1..5; H.265 types 0..21) without scanning the 50–200 KB slice
   * entropy payload.
   */
  stopAtFirstVclOverBytes?: number;
};

const MAX_SPS_NALU_BYTES = 4096;
/** Maximum slice header bytes needed for first_mb_in_slice/pps_id + slice_type (including EPBs). */
const MAX_VCL_SLICE_HEADER_BYTES = 24;

// Reusable scalar bit-cursor (JS is single-threaded per isolate and scanNalFast is synchronous,
// eliminating per-NALU HeaderReader heap allocations and try/catch deoptimizations).
let curData: Uint8Array | readonly number[] = [];
let curOffset = 0;
let curEnd = 0;
let curBits = 0;
let curByte = 0;
let curZeros = 0;

function resetCursor(data: Uint8Array | readonly number[], start: number, end: number): void {
  curData = data;
  curOffset = start;
  curEnd = end;
  curBits = 0;
  curByte = 0;
  curZeros = 0;
}

function readBit(): number {
  if (curBits === 0) {
    if (curZeros === 2 && curData[curOffset] === 3) {
      curOffset++;
      curZeros = 0;
    }
    if (curOffset >= curEnd) {
      return -1;
    }
    const byte = curData[curOffset++]!;
    curByte = byte;
    curZeros = byte === 0 ? (curZeros < 2 ? curZeros + 1 : 2) : 0;
    curBits = 8;
  }
  return (curByte >> --curBits) & 1;
}

function readBits(n: number): number {
  let value = 0;
  for (let i = 0; i < n; i++) {
    const bit = readBit();
    if (bit < 0) {
      return -1;
    }
    value = value * 2 + bit;
  }
  return value;
}

function readUe(): number {
  let zeros = 0;
  for (; zeros <= 24; zeros++) {
    const bit = readBit();
    if (bit < 0) {
      return -1;
    }
    if (bit === 1) {
      break;
    }
  }
  if (zeros > 24) {
    return -1;
  }
  if (zeros === 0) {
    return 0;
  }
  const suffix = readBits(zeros);
  if (suffix < 0) {
    return -1;
  }
  return (1 << zeros) - 1 + suffix;
}

/**
 * Find index of `0x01` in the next `0x00 0x00 0x01` start code starting at `start`,
 * using SIMD `Uint8Array.prototype.indexOf` and lossless `+3` skip on non-start-code `0x01`.
 */
function nextStartCodeOne(data: Uint8Array, start: number, len: number): number {
  let one = data.indexOf(1, start + 2);
  while (one !== -1) {
    if (data[one - 1] === 0 && data[one - 2] === 0) {
      return one;
    }
    // If data[one] === 1 without two preceding 0x00 bytes, the earliest possible
    // next `0x00 0x00 0x01` has its `0x01` at `one + 3`.
    one = data.indexOf(1, one + 3);
  }
  return len;
}

/**
 * Single-pass, zero-allocation SIMD Annex-B NAL scanner for H.264 and H.265 access units.
 *
 * By default scans the entire access unit (preserving multi-slice & trailing-IDR parity).
 * Pass `{ stopAtFirstVclOverBytes: 512 }` on large hot-path packets to stop immediately after
 * parsing the first VCL slice header (scanning ~12–60 bytes instead of 65+ KB of slice entropy).
 */
export function scanNalFast(
  format: "h264" | "h265",
  data: Uint8Array,
  ppsMap?: Map<number, number>,
  options?: ScanNalFastOptions,
): FastNalScanResult {
  const len = data.length;
  const firstStart = annexBBoxSize(data);
  if (firstStart == undefined) {
    return { flags: NalFlags.None, spsOffset: -1, spsLength: 0, hasBFrames: undefined };
  }

  const isHevc = format === "h265";
  const stopAtFirstVcl =
    options?.stopAtFirstVclOverBytes != undefined && len > options.stopAtFirstVclOverBytes;
  let flags: number = NalFlags.AnnexB;
  let spsOffset = -1;
  let spsLength = 0;
  let hasBFrames: boolean | undefined;
  let vclCount = 0;
  let allVclDisposable = true;
  let unknownSlice = false;
  let malformed = false;

  let start = firstStart;
  while (start < len) {
    const header = data[start]!;
    const headerEnd = start + (isHevc ? 2 : 1);

    // Header-only fast path: check NALU type BEFORE calling nextStartCodeOne() across the
    // 50-200 KB slice entropy payload so we stop immediately after reading the first VCL header.
    const naluType = isHevc ? (header >>> 1) & 0x3f : header & 0x1f;
    const isHeaderOnlyVclStop =
      stopAtFirstVcl && (isHevc ? naluType <= 21 : naluType >= 1 && naluType <= 5);

    let nextOne: number;
    let end: number;
    if (isHeaderOnlyVclStop) {
      nextOne = len;
      end = Math.min(len, headerEnd + MAX_VCL_SLICE_HEADER_BYTES);
    } else {
      nextOne = nextStartCodeOne(data, start, len);
      end = nextOne === len ? len : nextOne - 2;
      while (end > start && data[end - 1] === 0) {
        end--;
      }
    }

    if ((header & 0x80) !== 0 || headerEnd >= end || (isHevc && (data[start + 1]! & 0x07) === 0)) {
      malformed = true;
      break;
    }

    if (isHevc) {
      if (naluType <= 31) {
        vclCount++;
        if (naluType >= 16 && naluType <= 21) {
          flags |= NalFlags.Keyframe;
          allVclDisposable = false;
        } else if (naluType > 8 || (naluType & 1) !== 0) {
          // Only TRAIL_N(0), TSA_N(2), STSA_N(4), RADL_N(6), RASL_N(8) are non-reference.
          allVclDisposable = false;
        }

        // Parse HEVC slice header for B-slice detection when PPS context is available.
        resetCursor(data, headerEnd, end);
        const firstSlice = readBit();
        if (firstSlice < 0) {
          malformed = true;
          break;
        }
        if (firstSlice === 0) {
          unknownSlice = true;
        } else {
          if (naluType >= 16 && naluType <= 23) {
            if (readBit() < 0) {
              malformed = true;
              break;
            }
          }
          const ppsId = readUe();
          if (ppsId < 0) {
            malformed = true;
            break;
          }
          const extraBits = ppsMap?.get(ppsId);
          if (extraBits == undefined) {
            unknownSlice = true;
          } else {
            if (extraBits > 0 && readBits(extraBits) < 0) {
              malformed = true;
              break;
            }
            const sliceType = readUe();
            if (sliceType < 0 || sliceType > 2) {
              malformed = true;
              break;
            }
            if (sliceType === 0) {
              flags |= NalFlags.IsBSlice;
            }
          }
        }
        if (isHeaderOnlyVclStop) {
          break;
        }
      } else if (naluType === 32) {
        flags |= NalFlags.HasVps;
      } else if (naluType === 33) {
        flags |= NalFlags.HasSps;
        const naluLen = end - start;
        if (spsOffset === -1) {
          spsOffset = start;
          spsLength = naluLen;
        }
        if (naluLen < MAX_SPS_NALU_BYTES) {
          try {
            hasBFrames = H265.HasBFramesRange(data, start, end);
          } catch {
            malformed = true;
            break;
          }
        }
      } else if (naluType === 34) {
        flags |= NalFlags.HasPps;
        if (ppsMap != undefined) {
          resetCursor(data, headerEnd, end);
          const id = readUe();
          const spsId = readUe();
          if (id < 0 || id > 63 || spsId < 0 || spsId > 15) {
            malformed = true;
            break;
          }
          if (readBits(2) < 0) {
            malformed = true;
            break;
          }
          const extra = readBits(3);
          if (extra < 0) {
            malformed = true;
            break;
          }
          ppsMap.set(id, extra);
        }
      }
    } else {
      if (naluType >= 1 && naluType <= 5) {
        vclCount++;
        const nalRefIdc = (header >>> 5) & 0x03;
        if (naluType === 5) {
          flags |= NalFlags.Keyframe;
          allVclDisposable = false;
        } else if (nalRefIdc !== 0) {
          allVclDisposable = false;
        }

        if (naluType === 1 || naluType === 2 || naluType === 5) {
          resetCursor(data, headerEnd, end);
          if (readUe() < 0) {
            malformed = true;
            break;
          }
          const sliceType = readUe();
          if (sliceType < 0 || sliceType > 9) {
            malformed = true;
            break;
          }
          if (sliceType % 5 === 1) {
            flags |= NalFlags.IsBSlice;
          }
        }
        if (isHeaderOnlyVclStop) {
          break;
        }
      } else if (naluType === 7) {
        flags |= NalFlags.HasSps;
        const naluLen = end - start;
        if (spsOffset === -1) {
          spsOffset = start;
          spsLength = naluLen;
        }
        if (naluLen < MAX_SPS_NALU_BYTES) {
          try {
            const analysis = H264.AnalyzeSpsRange(data, start, end);
            hasBFrames = analysis.hasBFrames;
            if (analysis.hasBFrames !== true && analysis.rewrittenSps != undefined) {
              flags |= NalFlags.MayNeedSpsRewrite;
            }
          } catch {
            malformed = true;
            break;
          }
        }
      } else if (naluType === 8) {
        flags |= NalFlags.HasPps;
      }
    }

    if (nextOne === len - 1) {
      malformed = true;
      break;
    }
    start = nextOne + 1;
  }

  // Clear cursor reference to avoid retaining input Uint8Array after call returns.
  curData = [];

  if (malformed || vclCount === 0) {
    flags |= NalFlags.Malformed;
  } else if (
    allVclDisposable &&
    (flags & (NalFlags.Keyframe | NalFlags.HasVps | NalFlags.HasSps | NalFlags.HasPps)) === 0
  ) {
    flags |= NalFlags.Disposable;
  }

  // If any B-slice was detected in the same access unit as an SPS, never request low-latency rewrite.
  if ((flags & NalFlags.IsBSlice) !== 0) {
    flags &= ~NalFlags.MayNeedSpsRewrite;
  }

  if (unknownSlice) {
    return { flags, spsOffset, spsLength, hasBFrames, unknownSlice: true };
  }
  return { flags, spsOffset, spsLength, hasBFrames };
}
