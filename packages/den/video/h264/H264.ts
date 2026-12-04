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

const SPS_CACHE_MAX_ENTRIES = 16;
const SPS_CACHE_MAX_NALU_BYTES = 4096;
const HEX_LUT = Array.from({ length: 256 }, (_, value) => value.toString(16).padStart(2, "0"));

type CachedSpsAnalysis = {
  hasBFrames: boolean | undefined;
  /** Pre-encoded low-latency SPS NALU bytes, or `undefined` when no rewrite is needed / possible. */
  rewrittenSps: Uint8Array | undefined;
};

const spsAnalysisCache = new Map<string, CachedSpsAnalysis>();

function bytesToHexKey(data: Uint8Array): string {
  let key = "";
  for (const byte of data) {
    key += HEX_LUT[byte]!;
  }
  return key;
}

function analyzeSps(spsData: Uint8Array): CachedSpsAnalysis {
  const sps = new SPSNALU(spsData);
  const maxNumReorderFrames = sps.max_num_reorder_frames;
  const hasBFrames = maxNumReorderFrames == undefined ? undefined : maxNumReorderFrames > 0;

  if (
    sps.vui_parameters_present_flag === 1 &&
    sps.bitstream_restriction_flag === 1 &&
    sps.max_num_reorder_frames === 0 &&
    sps.max_dec_frame_buffering === sps.max_num_ref_frames
  ) {
    return { hasBFrames, rewrittenSps: undefined };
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
    };
  } catch {
    return { hasBFrames, rewrittenSps: undefined };
  }
}

function getOrAnalyzeSps(spsData: Uint8Array): CachedSpsAnalysis {
  if (spsData.byteLength > SPS_CACHE_MAX_NALU_BYTES) {
    return analyzeSps(spsData);
  }
  const key = bytesToHexKey(spsData);
  const cached = spsAnalysisCache.get(key);
  if (cached != undefined) {
    // Refresh LRU recency.
    spsAnalysisCache.delete(key);
    spsAnalysisCache.set(key, cached);
    return cached;
  }

  const analysis = analyzeSps(spsData);
  if (spsAnalysisCache.size >= SPS_CACHE_MAX_ENTRIES) {
    const oldestKey = spsAnalysisCache.keys().next().value;
    if (oldestKey != undefined) {
      spsAnalysisCache.delete(oldestKey);
    }
  }
  spsAnalysisCache.set(key, analysis);
  return analysis;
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

  public static ParseDecoderConfig(data: Uint8Array): VideoDecoderConfig | undefined {
    // Find the first SPS NALU and extrat MIME, picHeight, and picWidth fields
    const spsData = H264.GetFirstNALUOfType(data, H264NaluType.SPS);
    if (spsData == undefined) {
      return undefined;
    }

    // Extract the SPS fields
    const sps = new SPSNALU(spsData);
    if (sps.nal_unit_type !== H264NaluType.SPS) {
      return undefined;
    }

    const config: VideoDecoderConfig = {
      codec: sps.MIME(),
      codedWidth: sps.picWidth,
      codedHeight: sps.picHeight,
    };

    // If the aspect ratio is specified, use it to calculate the display aspect ratio
    const aspectWidth = sps.sar_width ?? 0;
    const aspectHeight = sps.sar_height ?? 0;
    if (aspectWidth > 1 || aspectHeight > 1) {
      // The Sample Aspect Ratio (SAR) is the ratio of the width to the height of an individual
      // pixel. Display Aspect Ratio (DAR) is the ratio of the width to the height of the video as
      // it should be displayed
      config.displayAspectWidth = Math.round(sps.picWidth * (aspectWidth / aspectHeight));
      config.displayAspectHeight = sps.picHeight;
    }

    return config;
  }

  public static HasBFrames(data: Uint8Array): boolean | undefined {
    const spsData = H264.GetFirstNALUOfType(data, H264NaluType.SPS);
    if (spsData == undefined) {
      return undefined;
    }
    return getOrAnalyzeSps(spsData).hasBFrames;
  }

  public static RewriteForLowLatencyDecoding(data: Uint8Array): Uint8Array | undefined {
    const spsData = H264.GetFirstNALUOfType(data, H264NaluType.SPS);
    if (spsData == undefined) {
      return undefined;
    }

    const { rewrittenSps } = getOrAnalyzeSps(spsData);
    if (rewrittenSps == undefined) {
      return undefined;
    }

    const extraBytes = Math.max(64, rewrittenSps.byteLength - spsData.byteLength + 16);
    const rewritten = new Uint8Array(data.byteLength + extraBytes);
    let writeOffset = 0;
    let readOffset = 0;
    let replacedSps = false;

    try {
      while (readOffset < data.length) {
        const boxSize = H264.AnnexBBoxSize(data.subarray(readOffset));
        if (boxSize == undefined || readOffset + boxSize >= data.length) {
          break;
        }

        const naluStart = readOffset + boxSize;
        const nextStart = H264.FindNextStartCode(data, naluStart + 1);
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

    return rewritten.subarray(0, writeOffset);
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
