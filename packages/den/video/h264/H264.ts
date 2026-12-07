// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { SPS as SPSNALU } from "./SPS";
import {
  annexBBoxSize,
  findNextStartCode,
  findNextStartCodeEnd,
  getFirstNaluOfType,
  isAnnexB,
} from "../h26x/AnnexB";
import { BitstreamWriter } from "../h26x/Bitstream";
import type { H26xCodec } from "../h26x/types";

export enum H264NaluType {
  NDR = 1,
  IDR = 5,
  SEI = 6,
  SPS = 7,
  PPS = 8,
  AUD = 9,
}

export type H264FrameInfo = {
  isKeyFrame: boolean;
  mayNeedRewrite: boolean;
};

export type H264SpsAnalysis = {
  hasBFrames: boolean | undefined;
  /** Pre-encoded low-latency SPS NALU bytes, or `undefined` when no rewrite is needed / possible / safe. */
  rewrittenSps: Uint8Array | undefined;
  decoderConfig: VideoDecoderConfig | undefined;
};

const SPS_CACHE_MAX_ENTRIES = 16;
const SPS_CACHE_MAX_NALU_BYTES = 4096;

type SpsCacheEntry = {
  hash: number;
  bytes: Uint8Array;
  analysis: H264SpsAnalysis;
};

/** 16-entry MRU-ordered array (index 0 = most recently used) — zero string allocations on lookup. */
const spsAnalysisCache: SpsCacheEntry[] = [];

function fnv1a32Range(data: Uint8Array, start: number, end: number): number {
  let hash = 0x811c9dc5;
  for (let i = start; i < end; i++) {
    hash ^= data[i]!;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function bytesEqualRange(
  entryBytes: Uint8Array,
  data: Uint8Array,
  start: number,
  length: number,
): boolean {
  if (entryBytes.byteLength !== length) {
    return false;
  }
  for (let i = 0; i < length; i++) {
    if (entryBytes[i] !== data[start + i]) {
      return false;
    }
  }
  return true;
}

function annexBBoxSizeAt(data: Uint8Array, offset: number): number | undefined {
  const remaining = data.length - offset;
  if (remaining < 4) {
    return undefined;
  }
  if (data[offset] === 0 && data[offset + 1] === 0) {
    if (data[offset + 2] === 1) {
      return 3;
    }
    if (data[offset + 2] === 0 && data[offset + 3] === 1) {
      return 4;
    }
  }
  return undefined;
}

function analyzeSps(spsData: Uint8Array): H264SpsAnalysis {
  const sps = new SPSNALU(spsData);
  const maxNumReorderFrames = sps.max_num_reorder_frames;
  const hasBFrames = maxNumReorderFrames == undefined ? undefined : maxNumReorderFrames > 0;

  let decoderConfig: VideoDecoderConfig | undefined;
  if (sps.nal_unit_type === H264NaluType.SPS) {
    decoderConfig = {
      codec: sps.MIME(),
      codedWidth: sps.picWidth,
      codedHeight: sps.picHeight,
    };
    const aspectWidth = sps.sar_width ?? 0;
    const aspectHeight = sps.sar_height ?? 0;
    if (aspectWidth > 1 || aspectHeight > 1) {
      decoderConfig.displayAspectWidth = Math.round(sps.picWidth * (aspectWidth / aspectHeight));
      decoderConfig.displayAspectHeight = sps.picHeight;
    }
  }

  // Never force VUI max_num_reorder_frames = 0 on streams whose SPS declares B-frame reordering.
  // Doing so causes hardware decoders to output decode-order frames or fail/stall on B-frames.
  if (hasBFrames === true) {
    return { hasBFrames, rewrittenSps: undefined, decoderConfig };
  }

  if (
    sps.vui_parameters_present_flag === 1 &&
    sps.bitstream_restriction_flag === 1 &&
    sps.max_num_reorder_frames === 0 &&
    sps.max_dec_frame_buffering === sps.max_num_ref_frames
  ) {
    return { hasBFrames, rewrittenSps: undefined, decoderConfig };
  }

  sps.vui_parameters_present_flag = 1;
  sps.bitstream_restriction_flag = 1;
  sps.max_num_reorder_frames = 0;
  sps.max_dec_frame_buffering = sps.max_num_ref_frames;
  sps.aspect_ratio_info_present_flag ??= 0;
  sps.overscan_info_present_flag ??= 0;
  sps.video_signal_type_present_flag ??= 0;
  sps.chroma_loc_info_present_flag ??= 0;
  sps.timing_info_present_flag ??= 0;
  sps.nal_hrd_parameters_present_flag ??= 0;
  sps.vcl_hrd_parameters_present_flag ??= 0;
  sps.pic_struct_present_flag ??= 0;

  try {
    const buffer = new Uint8Array(spsData.byteLength + 64);
    const writer = new BitstreamWriter(buffer);
    sps.writeToBitstream(writer);
    writer.finish();
    return {
      hasBFrames,
      rewrittenSps: buffer.slice(0, writer.bytesWritten()),
      decoderConfig,
    };
  } catch {
    return { hasBFrames, rewrittenSps: undefined, decoderConfig };
  }
}

function getOrAnalyzeSpsRange(data: Uint8Array, start: number, end: number): H264SpsAnalysis {
  const length = end - start;
  if (length <= 0 || length > SPS_CACHE_MAX_NALU_BYTES) {
    return analyzeSps(data.subarray(start, end));
  }

  const hash = fnv1a32Range(data, start, end);
  for (let i = 0; i < spsAnalysisCache.length; i++) {
    const entry = spsAnalysisCache[i]!;
    if (entry.hash === hash && bytesEqualRange(entry.bytes, data, start, length)) {
      if (i > 0) {
        // Promote to MRU slot 0 without allocating.
        for (let j = i; j > 0; j--) {
          spsAnalysisCache[j] = spsAnalysisCache[j - 1]!;
        }
        spsAnalysisCache[0] = entry;
      }
      return entry.analysis;
    }
  }

  const spsCopy = data.slice(start, end);
  const analysis = analyzeSps(spsCopy);
  const newEntry: SpsCacheEntry = { hash, bytes: spsCopy, analysis };

  const insertCount = Math.min(spsAnalysisCache.length, SPS_CACHE_MAX_ENTRIES - 1);
  if (spsAnalysisCache.length < SPS_CACHE_MAX_ENTRIES) {
    spsAnalysisCache.push(newEntry);
  }
  for (let j = insertCount; j > 0; j--) {
    spsAnalysisCache[j] = spsAnalysisCache[j - 1]!;
  }
  spsAnalysisCache[0] = newEntry;

  return analysis;
}

function findFirstSpsRange(data: Uint8Array): { start: number; end: number } | undefined {
  const boxSize = annexBBoxSize(data);
  if (boxSize == undefined) {
    return undefined;
  }
  let i = boxSize;
  while (i < data.length) {
    if ((data[i]! & 0x1f) === H264NaluType.SPS) {
      return { start: i, end: findNextStartCode(data, i + 1) };
    }
    i = findNextStartCodeEnd(data, i + 1);
  }
  return undefined;
}

export class H264 implements H26xCodec {
  public IsAnnexB(data: ArrayLike<number>): boolean {
    return H264.IsAnnexB(data);
  }

  public AnnexBBoxSize(data: ArrayLike<number>): number | undefined {
    return H264.AnnexBBoxSize(data);
  }

  public IsKeyframe(data: ArrayLike<number>): boolean {
    return H264.IsKeyframe(data);
  }

  public GetFrameInfo(data: ArrayLike<number>): H264FrameInfo {
    return H264.GetFrameInfo(data);
  }

  public GetFirstNALUOfType(data: Uint8Array, naluType: number): Uint8Array | undefined {
    return H264.GetFirstNALUOfType(data, naluType);
  }

  public ParseDecoderConfig(data: Uint8Array): VideoDecoderConfig | undefined {
    return H264.ParseDecoderConfig(data);
  }

  public GetNaluTypeFromHeader(headerByte: number): number {
    return H264.GetNaluTypeFromHeader(headerByte);
  }

  public static IsAnnexB(data: ArrayLike<number>): boolean {
    return isAnnexB(data);
  }

  public static AnnexBBoxSize(data: ArrayLike<number>): number | undefined {
    return annexBBoxSize(data);
  }

  public static IsKeyframe(data: ArrayLike<number>): boolean {
    return H264.GetFrameInfo(data).isKeyFrame;
  }

  public static GetFrameInfo(data: ArrayLike<number>): H264FrameInfo {
    // Determine what type of encoding is used
    const boxSize = H264.AnnexBBoxSize(data);
    if (boxSize == undefined) {
      return { isKeyFrame: false, mayNeedRewrite: false };
    }

    // Iterate over the NAL units in the H264 Annex B frame, looking for NaluTypes.IDR
    let i = boxSize;
    let isKeyFrame = false;
    let mayNeedRewrite = false;
    while (i < data.length) {
      // Annex B NALU type is the 5 least significant bits of the first byte following the start
      // code
      const naluType: H264NaluType = data[i]! & 0x1f;
      if (naluType === H264NaluType.IDR) {
        isKeyFrame = true;
        mayNeedRewrite = true;
        break;
      } else if (naluType === H264NaluType.SPS) {
        mayNeedRewrite = true;
      }

      // Scan for another start code, signifying the beginning of the next NAL unit
      i = H264.FindNextStartCodeEnd(data, i + 1);
    }

    return { isKeyFrame, mayNeedRewrite };
  }

  public static GetFirstNALUOfType(
    data: Uint8Array,
    naluType: H264NaluType,
  ): Uint8Array | undefined {
    // Determine what type of encoding is used
    return getFirstNaluOfType(data, naluType, (headerByte) => headerByte & 0x1f);
  }

  /**
   * Zero-allocation cached SPS analysis on a raw SPS NALU slice `[start, end)` without requiring
   * an Annex-B start code prefix or copying bytes on cache hits.
   */
  public static AnalyzeSpsRange(
    data: Uint8Array,
    start: number,
    end: number,
  ): Readonly<H264SpsAnalysis> {
    return getOrAnalyzeSpsRange(data, start, end);
  }

  public static ParseDecoderConfig(data: Uint8Array): VideoDecoderConfig | undefined {
    const spsRange = findFirstSpsRange(data);
    if (spsRange == undefined) {
      return undefined;
    }

    const { decoderConfig } = getOrAnalyzeSpsRange(data, spsRange.start, spsRange.end);
    return decoderConfig != undefined ? { ...decoderConfig } : undefined;
  }

  public static HasBFrames(data: Uint8Array): boolean | undefined {
    const spsRange = findFirstSpsRange(data);
    if (spsRange == undefined) {
      return undefined;
    }
    return getOrAnalyzeSpsRange(data, spsRange.start, spsRange.end).hasBFrames;
  }

  public static RewriteForLowLatencyDecoding(data: Uint8Array): Uint8Array | undefined {
    const spsRange = findFirstSpsRange(data);
    if (spsRange == undefined) {
      return undefined;
    }

    const { rewrittenSps } = getOrAnalyzeSpsRange(data, spsRange.start, spsRange.end);
    if (rewrittenSps == undefined) {
      return undefined;
    }

    // Pass 1: compute exact output byte length so the returned Uint8Array has
    // byteOffset === 0 && byteLength === buffer.byteLength (100% zero-copy transferable).
    let exactLen = 0;
    let readOffset = 0;
    let replacedSps = false;
    let hasDuplicateSps = false;
    let firstSpsNaluStart = -1;
    let firstSpsNaluEnd = -1;

    while (readOffset < data.length) {
      const boxSize = annexBBoxSizeAt(data, readOffset);
      if (boxSize == undefined || readOffset + boxSize >= data.length) {
        break;
      }

      const naluStart = readOffset + boxSize;
      const nextStart = findNextStartCode(data, naluStart + 1);
      const naluType: H264NaluType = data[naluStart]! & 0x1f;
      if (naluType !== H264NaluType.SPS) {
        exactLen += nextStart - readOffset;
      } else if (!replacedSps) {
        firstSpsNaluStart = naluStart;
        firstSpsNaluEnd = nextStart;
        exactLen += boxSize + rewrittenSps.byteLength;
        replacedSps = true;
      } else {
        hasDuplicateSps = true;
      }
      readOffset = nextStart;
    }

    if (!replacedSps || exactLen === 0) {
      return undefined;
    }

    const rewritten = new Uint8Array(exactLen);

    // Fast path: single SPS and complete Annex-B packet (only 3 contiguous copies).
    if (!hasDuplicateSps && readOffset === data.length && firstSpsNaluStart >= 0) {
      rewritten.set(data.subarray(0, firstSpsNaluStart), 0);
      rewritten.set(rewrittenSps, firstSpsNaluStart);
      if (firstSpsNaluEnd < data.length) {
        rewritten.set(data.subarray(firstSpsNaluEnd), firstSpsNaluStart + rewrittenSps.byteLength);
      }
      return rewritten;
    }

    // General path: duplicate SPS removal or truncated trailing start code.
    let writeOffset = 0;
    readOffset = 0;
    replacedSps = false;
    try {
      while (readOffset < data.length) {
        const boxSize = annexBBoxSizeAt(data, readOffset);
        if (boxSize == undefined || readOffset + boxSize >= data.length) {
          break;
        }

        const naluStart = readOffset + boxSize;
        const nextStart = findNextStartCode(data, naluStart + 1);
        const naluType: H264NaluType = data[naluStart]! & 0x1f;
        if (naluType !== H264NaluType.SPS) {
          rewritten.set(data.subarray(readOffset, nextStart), writeOffset);
          writeOffset += nextStart - readOffset;
          readOffset = nextStart;
          continue;
        }

        if (replacedSps) {
          readOffset = nextStart;
          continue;
        }

        rewritten.set(data.subarray(readOffset, naluStart), writeOffset);
        writeOffset += boxSize;
        rewritten.set(rewrittenSps, writeOffset);
        writeOffset += rewrittenSps.byteLength;
        replacedSps = true;
        readOffset = nextStart;
      }
    } catch {
      return undefined;
    }

    return writeOffset === exactLen ? rewritten : rewritten.slice(0, writeOffset);
  }

  /**
   * Find the index of the next start code (0x000001 or 0x00000001) in the
   * given buffer, starting at the given offset.
   */
  public static FindNextStartCode(data: Uint8Array, start: number): number {
    return findNextStartCode(data, start);
  }

  /**
   * Find the index of the end of the next start code (0x000001 or 0x00000001) in the
   * given buffer, starting at the given offset.
   */
  public static FindNextStartCodeEnd(data: ArrayLike<number>, start: number): number {
    return findNextStartCodeEnd(data, start);
  }

  public static GetNaluTypeFromHeader(headerByte: number): H264NaluType {
    return headerByte & 0x1f;
  }
}
