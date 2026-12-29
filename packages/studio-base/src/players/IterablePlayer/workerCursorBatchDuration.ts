// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { NalFlags, scanNalFast } from "@foxglove/den/video";
import type { MessageEvent } from "@foxglove/studio";

export const WORKER_CURSOR_BATCH_DURATION_MS = 100;
export const WORKER_CURSOR_MAX_BATCH_DURATION_MS = 1000;
export const WORKER_CURSOR_MAX_BATCH_BYTES = 1 * 1024 * 1024; // 1 MiB (4x finer packSlab granularity, <=2 MiB in-flight)

/** Non-enumerable symbol key shared with TopicVideoTrack for off-main-thread NAL scan results. */
export const NAL_SCAN_META_SYMBOL = Symbol.for("honeybee.nalScanMeta");

/** Internal non-enumerable symbol key carrying zero-copy pre-decoded CompressedVideo header fields. */
export const PRE_DECODED_VIDEO_SYMBOL = Symbol.for("honeybee.preDecodedCompressedVideo");

export const WORKER_NAL_SCAN_OPTIONS = { stopAtFirstVclOverBytes: 512 } as const;

const MAX_HEVC_PPS_TOPICS = 64;

export type PreScannedNalMeta = {
  nalFlags: number;
  isKeyframe: boolean;
  mayNeedRewrite: boolean;
  isDisposable: boolean;
  hasConfig: boolean;
  hasBFrames: boolean | undefined;
  format: "h264" | "h265";
  byteLength: number;
};

export type PreDecodedCompressedVideo = {
  timestamp: { sec: number; nsec: number };
  frame_id: string;
  format: string;
  dataOffset: number;
  dataLength: number;
};

export type SerializedVideoWorkerHint = {
  nalMeta?: PreScannedNalMeta;
  preDecoded?: PreDecodedCompressedVideo;
};

type WithNalMeta = {
  [NAL_SCAN_META_SYMBOL]?: PreScannedNalMeta;
};

type WithPreDecodedVideo = {
  [PRE_DECODED_VIDEO_SYMBOL]?: PreDecodedCompressedVideo;
};

function hasIntegerTime(value: unknown): value is { sec: number; nsec: number } {
  if (value == undefined || typeof value !== "object") {
    return false;
  }
  const time = value as { sec?: unknown; nsec?: unknown };
  return (
    typeof time.sec === "number" &&
    typeof time.nsec === "number" &&
    Number.isSafeInteger(time.sec) &&
    Number.isSafeInteger(time.nsec)
  );
}

export function getNalScanMeta(event: unknown): PreScannedNalMeta | undefined {
  if (event == undefined || typeof event !== "object") {
    return undefined;
  }
  return (event as WithNalMeta)[NAL_SCAN_META_SYMBOL];
}

export function attachNalScanMeta<T extends object>(
  event: T,
  meta: PreScannedNalMeta | undefined,
): T {
  if (meta != undefined) {
    Object.defineProperty(event, NAL_SCAN_META_SYMBOL, {
      value: meta,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  return event;
}

export function copyNalScanMeta<T extends object>(from: unknown, to: T): T {
  const meta = getNalScanMeta(from);
  if (meta != undefined) {
    attachNalScanMeta(to, meta);
  }
  return to;
}

export function getPreDecodedCompressedVideo(
  event: unknown,
): PreDecodedCompressedVideo | undefined {
  if (event == undefined || typeof event !== "object") {
    return undefined;
  }
  return (event as WithPreDecodedVideo)[PRE_DECODED_VIDEO_SYMBOL];
}

export function attachPreDecodedCompressedVideo<T extends object>(
  event: T,
  decoded: PreDecodedCompressedVideo | undefined,
): T {
  if (decoded != undefined) {
    Object.defineProperty(event, PRE_DECODED_VIDEO_SYMBOL, {
      value: decoded,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  return event;
}

export function getTopicHevcPpsMap(
  hevcPpsMapByTopic: Map<string, Map<number, number>>,
  topic: string,
): Map<number, number> {
  let map = hevcPpsMapByTopic.get(topic);
  if (map == undefined) {
    if (hevcPpsMapByTopic.size >= MAX_HEVC_PPS_TOPICS) {
      const oldestKey = hevcPpsMapByTopic.keys().next().value;
      if (oldestKey != undefined) {
        hevcPpsMapByTopic.delete(oldestKey);
      }
    }
    map = new Map<number, number>();
    hevcPpsMapByTopic.set(topic, map);
  }
  return map;
}

/**
 * Scan Annex-B H.264/H.265 NAL headers off the main thread without duplicating payload bytes.
 * Returns `undefined` for non-Annex-B, malformed, unknown-slice, or H.265 PPS-carrying access units
 * (letting `TopicVideoTrack` fall back cleanly and keep its own HEVC `hevcPpsMap` warm).
 */
export function scanCompressedVideoPayloadNal(
  format: string,
  data: Uint8Array,
  hevcPpsMap?: Map<number, number>,
): PreScannedNalMeta | undefined {
  if ((format !== "h264" && format !== "h265") || data.byteLength === 0) {
    return undefined;
  }
  const scan = scanNalFast(
    format,
    data,
    format === "h265" ? hevcPpsMap : undefined,
    WORKER_NAL_SCAN_OPTIONS,
  );
  if (
    (scan.flags & NalFlags.AnnexB) === 0 ||
    (scan.flags & NalFlags.Malformed) !== 0 ||
    scan.unknownSlice === true
  ) {
    return undefined;
  }
  // Leave H.265 frames carrying PPS to also warm TopicVideoTrack's own hevcPpsMap on fallback.
  if (format === "h265" && (scan.flags & NalFlags.HasPps) !== 0) {
    return undefined;
  }
  return {
    nalFlags: scan.flags,
    isKeyframe: (scan.flags & NalFlags.Keyframe) !== 0,
    mayNeedRewrite: (scan.flags & NalFlags.MayNeedSpsRewrite) !== 0,
    isDisposable: (scan.flags & NalFlags.Disposable) !== 0,
    hasConfig: (scan.flags & (NalFlags.HasVps | NalFlags.HasSps | NalFlags.HasPps)) !== 0,
    hasBFrames: scan.hasBFrames,
    format,
    byteLength: data.byteLength,
  };
}

/**
 * Inspect an already-deserialized `MessageEvent` in a source worker and produce pre-scanned NAL
 * metadata when it represents a valid H.264/H.265 `CompressedVideo` frame.
 */
export function scanDeserializedMessageEventNal(
  event: MessageEvent,
  hevcPpsMapByTopic: Map<string, Map<number, number>>,
): PreScannedNalMeta | undefined {
  const raw = event.message as
    { timestamp?: unknown; frame_id?: unknown; format?: unknown; data?: unknown } | undefined;
  if (
    raw == undefined ||
    typeof raw !== "object" ||
    (raw.format !== "h264" && raw.format !== "h265") ||
    typeof raw.frame_id !== "string" ||
    !hasIntegerTime(raw.timestamp) ||
    !(raw.data instanceof Uint8Array) ||
    raw.data.byteLength === 0
  ) {
    return undefined;
  }
  const ppsMap =
    raw.format === "h265" ? getTopicHevcPpsMap(hevcPpsMapByTopic, event.topic) : undefined;
  return scanCompressedVideoPayloadNal(raw.format, raw.data, ppsMap);
}

/**
 * Scale worker cursor batch duration dynamically with playback speed so high-speed multi-camera
 * playback (3x–10x) amortizes Comlink postMessage overhead by 5x–10x while keeping 1x playback at
 * the baseline 100ms latency. Actual batch payload size is additionally bounded by
 * `WORKER_CURSOR_MAX_BATCH_BYTES`.
 */
export function computeWorkerCursorBatchDurationMs(playbackSpeed: number): number {
  if (!Number.isFinite(playbackSpeed) || playbackSpeed <= 1) {
    return WORKER_CURSOR_BATCH_DURATION_MS;
  }
  return Math.min(
    WORKER_CURSOR_MAX_BATCH_DURATION_MS,
    Math.max(WORKER_CURSOR_BATCH_DURATION_MS, Math.round(150 * playbackSpeed)),
  );
}
