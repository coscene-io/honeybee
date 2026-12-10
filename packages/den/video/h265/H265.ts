// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { SPS as SPSSNALU } from "./SPS";
import {
  annexBBoxSize,
  findNextStartCode,
  findNextStartCodeEnd,
  getFirstNaluOfType,
  isAnnexB,
} from "../h26x/AnnexB";
import type { H26xCodec } from "../h26x/types";

export enum H265NaluType {
  TRAIL_N = 0,
  TRAIL_R = 1,
  TSA_N = 2,
  TSA_R = 3,
  STSA_N = 4,
  STSA_R = 5,
  RADL_N = 6,
  RADL_R = 7,
  RASL_N = 8,
  RASL_R = 9,
  BLA_W_LP = 16,
  BLA_W_RADL = 17,
  BLA_N_LP = 18,
  IDR_W_RADL = 19,
  IDR_N_LP = 20,
  CRA_NUT = 21,
  VPS = 32,
  SPS = 33,
  PPS = 34,
  AUD = 35,
  EOS_NUT = 36,
  EOB_NUT = 37,
  FD_NUT = 38,
  SEI_PREFIX = 39,
  SEI_SUFFIX = 40,
}

const IRAP_MIN = H265NaluType.BLA_W_LP;
const IRAP_MAX = H265NaluType.CRA_NUT;

export type H265FrameInfo = {
  isKeyFrame: boolean;
  mayNeedRewrite: false;
};

type H265SpsAnalysis = {
  hasBFrames: boolean;
  decoderConfig: VideoDecoderConfig | undefined;
};

type SpsCacheEntry = {
  hash: number;
  bytes: Uint8Array;
  analysis: H265SpsAnalysis;
};

const SPS_CACHE_MAX_ENTRIES = 16;
const SPS_CACHE_MAX_NALU_BYTES = 4096;

/** 16-entry MRU-ordered array — zero string allocations on lookup. */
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

function analyzeH265Sps(spsData: Uint8Array): H265SpsAnalysis {
  const sps = new SPSSNALU(spsData);
  const hasBFrames = sps.max_num_reorder_pics > 0;
  let decoderConfig: VideoDecoderConfig | undefined;
  if (sps.nal_unit_type === H265NaluType.SPS) {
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
  return { hasBFrames, decoderConfig };
}

function getOrAnalyzeSpsRange(data: Uint8Array, start: number, end: number): H265SpsAnalysis {
  const length = end - start;
  if (length <= 0 || length > SPS_CACHE_MAX_NALU_BYTES) {
    return analyzeH265Sps(data.subarray(start, end));
  }

  const hash = fnv1a32Range(data, start, end);
  for (let i = 0; i < spsAnalysisCache.length; i++) {
    const entry = spsAnalysisCache[i]!;
    if (entry.hash === hash && bytesEqualRange(entry.bytes, data, start, length)) {
      if (i > 0) {
        for (let j = i; j > 0; j--) {
          spsAnalysisCache[j] = spsAnalysisCache[j - 1]!;
        }
        spsAnalysisCache[0] = entry;
      }
      return entry.analysis;
    }
  }

  const spsCopy = data.slice(start, end);
  const analysis = analyzeH265Sps(spsCopy);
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
    if (H265.GetNaluTypeFromHeader(data[i]!) === H265NaluType.SPS) {
      return { start: i, end: findNextStartCode(data, i + 1) };
    }
    i = findNextStartCodeEnd(data, i + 1);
  }
  return undefined;
}

export class H265 implements H26xCodec {
  public IsAnnexB(data: ArrayLike<number>): boolean {
    return H265.IsAnnexB(data);
  }

  public AnnexBBoxSize(data: ArrayLike<number>): number | undefined {
    return H265.AnnexBBoxSize(data);
  }

  public IsKeyframe(data: ArrayLike<number>): boolean {
    return H265.IsKeyframe(data);
  }

  public GetFrameInfo(data: ArrayLike<number>): H265FrameInfo {
    return H265.GetFrameInfo(data);
  }

  public GetFirstNALUOfType(data: Uint8Array, naluType: number): Uint8Array | undefined {
    return H265.GetFirstNALUOfType(data, naluType);
  }

  public ParseDecoderConfig(data: Uint8Array): VideoDecoderConfig | undefined {
    return H265.ParseDecoderConfig(data);
  }

  public GetNaluTypeFromHeader(headerByte: number): number {
    return H265.GetNaluTypeFromHeader(headerByte);
  }

  public static IsAnnexB(data: ArrayLike<number>): boolean {
    return isAnnexB(data);
  }

  public static AnnexBBoxSize(data: ArrayLike<number>): number | undefined {
    return annexBBoxSize(data);
  }

  public static IsKeyframe(data: ArrayLike<number>): boolean {
    const boxSize = H265.AnnexBBoxSize(data);
    if (boxSize == undefined) {
      return false;
    }

    let i = boxSize;
    while (i < data.length) {
      const naluType = H265.GetNaluTypeFromHeader(data[i]!);
      if (naluType >= IRAP_MIN && naluType <= IRAP_MAX) {
        return true;
      }

      i = H265.FindNextStartCodeEnd(data, i + 1);
    }

    return false;
  }

  public static GetFrameInfo(data: ArrayLike<number>): H265FrameInfo {
    return { isKeyFrame: H265.IsKeyframe(data), mayNeedRewrite: false };
  }

  public static GetFirstNALUOfType(
    data: Uint8Array,
    naluType: H265NaluType,
  ): Uint8Array | undefined {
    return getFirstNaluOfType(data, naluType, H265.GetNaluTypeFromHeader);
  }

  /** Zero-allocation cached SPS B-frame check on a raw SPS NALU range `[start, end)`. */
  public static HasBFramesRange(data: Uint8Array, start: number, end: number): boolean {
    return getOrAnalyzeSpsRange(data, start, end).hasBFrames;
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

  public static FindNextStartCode(data: Uint8Array, start: number): number {
    return findNextStartCode(data, start);
  }

  public static FindNextStartCodeEnd(data: ArrayLike<number>, start: number): number {
    return findNextStartCodeEnd(data, start);
  }

  public static GetNaluTypeFromHeader(headerByte: number): H265NaluType {
    return (headerByte >> 1) & 0x3f;
  }
}
