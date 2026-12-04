// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { H264 } from "../h264";
import { H265 } from "../h265";
import { annexBBoxSize } from "./AnnexB";

type Bytes = Uint8Array | readonly number[];

const SEEN_VPS = 1 << 0;
const SEEN_SPS = 1 << 1;
const SEEN_PPS = 1 << 2;

// Reusable scalar bit-cursor (JS is single-threaded per isolate and inspectVideoPacket is
// synchronous, avoiding per-NALU HeaderReader heap allocations and RangeError throws).
let curData: Bytes = [];
let curOffset = 0;
let curEnd = 0;
let curBits = 0;
let curByte = 0;
let curZeros = 0;

function resetCursor(data: Bytes, start: number, end: number): void {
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

export type PacketInspection = {
  key: boolean;
  /** True for H.264 packets containing an IDR or SPS NALU; always false for H.265. */
  mayNeedRewrite?: boolean;
  bFrame?: boolean;
  reorder?: boolean;
  missing: string[];
  problem?: "empty" | "annexB" | "malformed";
};

export type InspectVideoPacketResult = PacketInspection & {
  mayNeedRewrite: boolean;
};

function nextDelimiter(data: Bytes, start: number): number {
  let one = data.indexOf(1, start + 2);
  while (one >= 0) {
    if (data[one - 1] === 0 && data[one - 2] === 0) {
      return one;
    }
    // If data[one] === 1 without two preceding 0x00 bytes, the earliest possible
    // next `0x00 0x00 0x01` has its `0x01` at `one + 3`.
    one = data.indexOf(1, one + 3);
  }
  return data.length;
}

/** Inspect one Annex B access unit. PPS slice-header layout is scoped to a continuous stream. */
export function inspectVideoPacket(
  format: string,
  data: Bytes,
  pps: Map<number, number>,
): InspectVideoPacketResult {
  const result: InspectVideoPacketResult = { key: false, mayNeedRewrite: false, missing: [] };
  let start = annexBBoxSize(data);
  if (start == undefined) {
    return { ...result, problem: data.length === 0 ? "empty" : "annexB" };
  }
  const hevc = format === "h265";
  const isUint8 = data instanceof Uint8Array;
  let seenMask = 0;
  let unknownSlice = false;
  let bSlice = false;
  let sliceCount = 0;
  let malformed = false;

  try {
    while (start < data.length) {
      const next = nextDelimiter(data, start);
      let end = next === data.length ? next : next - 2;
      while (end > start && data[end - 1] === 0) {
        end--;
      }
      const header = data[start]!;
      const type = hevc ? (header >> 1) & 63 : header & 31;
      const headerEnd = start + (hevc ? 2 : 1);
      if ((header & 128) !== 0 || headerEnd >= end || (hevc && (data[start + 1]! & 7) === 0)) {
        malformed = true;
        break;
      }

      if (hevc) {
        if (type === 32) {
          seenMask |= SEEN_VPS;
        } else if (type === 33) {
          seenMask |= SEEN_SPS;
        } else if (type === 34) {
          seenMask |= SEEN_PPS;
        }
        if (type >= 16 && type <= 21) {
          result.key = true;
        }
        if (type === 34) {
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
          pps.set(id, extra);
        } else if (type <= 31) {
          sliceCount++;
          resetCursor(data, headerEnd, end);
          const firstSlice = readBit();
          if (firstSlice < 0) {
            malformed = true;
            break;
          }
          if (firstSlice === 0) {
            unknownSlice = true; // A dependent/non-first slice needs additional SPS geometry.
          } else {
            if (type >= 16 && type <= 23 && readBit() < 0) {
              malformed = true;
              break;
            }
            const ppsId = readUe();
            if (ppsId < 0) {
              malformed = true;
              break;
            }
            const extra = pps.get(ppsId);
            if (extra == undefined) {
              unknownSlice = true;
            } else {
              if (extra > 0 && readBits(extra) < 0) {
                malformed = true;
                break;
              }
              const slice = readUe();
              if (slice < 0 || slice > 2) {
                malformed = true;
                break;
              }
              bSlice ||= slice === 0;
            }
          }
        } else if (type === 33 && end - start < 4096) {
          if (isUint8) {
            result.reorder = H265.HasBFramesRange(data, start, end);
          } else {
            const sps = new Uint8Array(data.slice(start, end));
            result.reorder = H265.HasBFramesRange(sps, 0, sps.length);
          }
        }
      } else {
        if (type === 7) {
          seenMask |= SEEN_SPS;
          result.mayNeedRewrite = true;
        } else if (type === 8) {
          seenMask |= SEEN_PPS;
        } else if (type === 5) {
          result.key = true;
          // Backward-compatible parity: H.264 IDR sets mayNeedRewrite = true (matching H264.GetFrameInfo).
          result.mayNeedRewrite = true;
        }

        if (type === 1 || type === 2 || type === 5) {
          sliceCount++;
          resetCursor(data, headerEnd, end);
          if (readUe() < 0) {
            malformed = true;
            break;
          }
          const slice = readUe();
          if (slice < 0 || slice > 9) {
            malformed = true;
            break;
          }
          bSlice ||= slice % 5 === 1;
        } else if (type === 7 && end - start < 4096) {
          if (isUint8) {
            result.reorder = H264.AnalyzeSpsRange(data, start, end).hasBFrames;
          } else {
            const sps = new Uint8Array(data.slice(start, end));
            result.reorder = H264.AnalyzeSpsRange(sps, 0, sps.length).hasBFrames;
          }
        }
      }

      if (next === data.length - 1) {
        malformed = true;
        break;
      }
      start = next + 1;
    }

    if (malformed || sliceCount === 0) {
      result.problem = "malformed";
    } else {
      if (bSlice || (!unknownSlice && sliceCount > 0)) {
        result.bFrame = bSlice;
      }
      if (result.key) {
        if (hevc && (seenMask & SEEN_VPS) === 0) {
          result.missing.push("VPS");
        }
        if ((seenMask & SEEN_SPS) === 0) {
          result.missing.push("SPS");
        }
        if ((seenMask & SEEN_PPS) === 0) {
          result.missing.push("PPS");
        }
      }
    }
  } catch {
    result.problem = "malformed";
  } finally {
    curData = [];
  }
  return result;
}
