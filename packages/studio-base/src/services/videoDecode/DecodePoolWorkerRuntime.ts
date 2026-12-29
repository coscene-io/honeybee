// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private fields to WeakMap lookups on hot video decode paths; TS private uses direct V8 IC slots. */

import {
  H264,
  H265,
  NalFlags,
  scanNalFast,
  type StreamChunkCallbacks,
  VideoPlayer,
} from "@foxglove/den/video";
import Logger from "@foxglove/log";

import {
  FORMAT_H265,
  FORMAT_MASK_CODEC_BIT,
  FORMAT_MASK_HAS_PUBLISH_TIME_BIT,
  type PoolWorkerBootstrapMessage,
  type PoolWorkerInMessage,
  type PoolWorkerOutMessage,
} from "./protocol";
import type {
  RawDecodedFramePlanes,
  TopicDecoderEvent,
  TopicDiagnosticsDelta,
  TopicDiagnosticsFinding,
} from "./types";

const log = Logger.getLogger(__filename);

const DEFAULT_MAX_GOP_RING_BYTES = 8 * 1024 * 1024;
const DEFAULT_CACHE_RESIZE_WIDTH = 640;
const MIN_CACHE_RESIZE_WIDTH = 480;
const DEFAULT_DIAGNOSTICS_FLUSH_MS = 250;
const PROGRESS_COALESCE_INTERVAL_MS = 16;
const PROGRESS_LOW_WATER_QUEUE = 2;
const BFRAME_PAUSED_DRAIN_MS = 60;
const MAX_DELTA_COVERAGE_INTERVALS = 256;
const MAX_DELTA_BFRAME_ENTRIES = 512;
const MAX_DELTA_FINDINGS = 512;
const MAX_CONCURRENT_WORKER_COPY_TO = 2;
const MAX_BURST_INFLIGHT_SURFACES = 4;
const BURST_BACKPRESSURE_TIMEOUT_MS = 100;
const WORKER_HEVC_FAST_SCAN_OPTIONS = { stopAtFirstVclOverBytes: 512 } as const;

const DIRECT_RECONSTRUCTIBLE_PIXEL_FORMATS = new Set<VideoPixelFormat>([
  "NV12",
  "I420",
  "I420A",
  "I422",
  "I444",
  "RGBA",
  "RGBX",
  "BGRA",
  "BGRX",
]);

function canCreateImageBitmap(): boolean {
  return typeof createImageBitmap === "function";
}

async function captureDownscaledBitmap(
  frame: VideoFrame,
  preferredResizeWidth?: number,
): Promise<
  | {
      bitmap: ImageBitmap;
      logicalWidth: number;
      logicalHeight: number;
      byteSize: number;
    }
  | undefined
> {
  if (!canCreateImageBitmap()) {
    return undefined;
  }
  const visibleRect = frame.visibleRect;
  const codedWidth =
    visibleRect != undefined && visibleRect.width > 0 ? visibleRect.width : frame.codedWidth;
  const codedHeight =
    visibleRect != undefined && visibleRect.height > 0 ? visibleRect.height : frame.codedHeight;
  if (codedWidth <= 0 || codedHeight <= 0) {
    return undefined;
  }
  const logicalWidth = frame.displayWidth > 0 ? frame.displayWidth : codedWidth;
  const logicalHeight = frame.displayHeight > 0 ? frame.displayHeight : codedHeight;
  const targetWidth = Math.min(
    logicalWidth,
    Math.max(
      MIN_CACHE_RESIZE_WIDTH,
      Math.trunc(preferredResizeWidth ?? DEFAULT_CACHE_RESIZE_WIDTH),
    ),
  );
  try {
    const bitmap =
      targetWidth < logicalWidth
        ? await createImageBitmap(frame, {
            resizeWidth: targetWidth,
            resizeQuality: "medium",
          })
        : await createImageBitmap(frame);
    const outW = bitmap.width > 0 ? bitmap.width : targetWidth;
    const outH =
      bitmap.height > 0
        ? bitmap.height
        : Math.max(1, Math.round((logicalHeight * outW) / Math.max(1, logicalWidth)));
    return {
      bitmap,
      logicalWidth,
      logicalHeight,
      byteSize: Math.max(1, outW * outH * 4),
    };
  } catch {
    return undefined;
  }
}

function canCopyVideoFrame(frame: VideoFrame): boolean {
  return (
    typeof (frame as { copyTo?: unknown }).copyTo === "function" &&
    typeof (frame as { allocationSize?: unknown }).allocationSize === "function"
  );
}

function extractColorSpaceInit(cs: VideoColorSpace | undefined): VideoColorSpaceInit | undefined {
  if (cs == undefined) {
    return undefined;
  }
  const init: VideoColorSpaceInit = {};
  if (cs.primaries != undefined) {
    init.primaries = cs.primaries;
  }
  if (cs.transfer != undefined) {
    init.transfer = cs.transfer;
  }
  if (cs.matrix != undefined) {
    init.matrix = cs.matrix;
  }
  if (typeof cs.fullRange === "boolean") {
    init.fullRange = cs.fullRange;
  }
  return init;
}

async function copyVideoFrameToRawPlanes(
  frame: VideoFrame,
): Promise<RawDecodedFramePlanes | undefined> {
  if (!canCopyVideoFrame(frame)) {
    return undefined;
  }
  const visibleRect = frame.visibleRect;
  const codedWidth =
    visibleRect != undefined && visibleRect.width > 0 ? visibleRect.width : frame.codedWidth;
  const codedHeight =
    visibleRect != undefined && visibleRect.height > 0 ? visibleRect.height : frame.codedHeight;
  if (codedWidth <= 0 || codedHeight <= 0) {
    return undefined;
  }
  const displayWidth = frame.displayWidth > 0 ? frame.displayWidth : codedWidth;
  const displayHeight = frame.displayHeight > 0 ? frame.displayHeight : codedHeight;
  const nativeFormat = frame.format;
  const useNative =
    nativeFormat != undefined && DIRECT_RECONSTRUCTIBLE_PIXEL_FORMATS.has(nativeFormat);
  const format: VideoPixelFormat = useNative ? nativeFormat : "RGBA";
  const copyOpts: VideoFrameCopyToOptions | undefined = useNative ? undefined : { format: "RGBA" };

  try {
    const size = copyOpts != undefined ? frame.allocationSize(copyOpts) : frame.allocationSize();
    if (!Number.isFinite(size) || size <= 0) {
      return undefined;
    }
    const buffer = new Uint8Array(size);
    const layout =
      copyOpts != undefined ? await frame.copyTo(buffer, copyOpts) : await frame.copyTo(buffer);
    return {
      buffer,
      format,
      codedWidth,
      codedHeight,
      displayWidth,
      displayHeight,
      timestamp: frame.timestamp,
      duration: frame.duration != undefined && frame.duration > 0 ? frame.duration : undefined,
      layout,
      colorSpace: useNative ? extractColorSpaceInit(frame.colorSpace) : undefined,
    };
  } catch {
    return undefined;
  }
}

type GapClock = "imageClock" | "recordClock";

type StoredGopChunk = {
  frameSeq: number;
  receiveTimeNs: bigint;
  publishTimeNs: bigint | undefined;
  format: "h264" | "h265";
  nalFlags: number;
  gopId: number;
  /** Compact owned copy (never retains a multi-GOP batch slab). */
  data: Uint8Array;
};

type GopEntry = {
  gopId: number;
  startReceiveTimeNs: bigint;
  endReceiveTimeNs: bigint;
  format: "h264" | "h265";
  bytes: number;
  chunks: StoredGopChunk[];
};

type StreamChunkCacheMode = "none" | "cache-only" | "present-and-cache";

type StreamChunkMeta = {
  epoch: number;
  resetGeneration: number;
  decodeToken: number;
  frameSeq: number;
  receiveTimeNs: bigint;
  originalTimestampNs: bigint;
  submittedAtMs: number;
  isKeyframe: boolean;
  cacheMode: StreamChunkCacheMode;
  cacheResizeWidth?: number;
};

type PendingRetainedTarget = {
  decodeToken: number;
  metadata: StreamChunkMeta;
};

type PortLike = {
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  postMessage(message: unknown, transfer: Transferable[]): void;
  postMessage(message: unknown): void;
  start?: () => void;
  close?: () => void;
};

export type DecodePoolWorkerRuntimeOptions = {
  maxGopRingBytes?: number;
  diagnosticsFlushIntervalMs?: number;
  createVideoPlayer?: () => VideoPlayer;
  now?: () => number;
};

function isCodecReclaimedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error != undefined &&
    "name" in error &&
    (error as { name?: unknown }).name === "QuotaExceededError"
  );
}

function getDecoderConfig(
  format: "h264" | "h265",
  data: Uint8Array,
): VideoDecoderConfig | undefined {
  return format === "h264" ? H264.ParseDecoderConfig(data) : H265.ParseDecoderConfig(data);
}

function resolveEffectiveHwAccel(
  format: "h264" | "h265",
  requested: HardwareAcceleration,
): HardwareAcceleration {
  if (format === "h265") {
    // HEVC always prefers hardware unless explicitly downgraded to "no-preference" on quota fallback.
    return requested === "no-preference" ? "no-preference" : "prefer-hardware";
  }
  return requested;
}

function isSessionClosed(session: WorkerTopicSession): boolean {
  return session.closed;
}

function isSessionGenerationStale(
  session: WorkerTopicSession,
  epoch: number,
  expectedResetGen: number,
): boolean {
  return session.closed || epoch !== session.epoch || expectedResetGen !== session.resetGeneration;
}

function isSessionResetStale(session: WorkerTopicSession, expectedResetGen: number): boolean {
  return session.closed || expectedResetGen !== session.resetGeneration;
}

function wasErrorReportedInSubmit(session: WorkerTopicSession): boolean {
  return session.errorReportedInSubmit;
}

function mergeInterval(
  intervals: Array<{ start: bigint; end: bigint }>,
  start: bigint,
  end: bigint,
): void {
  const s = start <= end ? start : end;
  const e = start <= end ? end : start;
  let low = 0;
  let high = intervals.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (intervals[mid]!.end < s) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  const current = intervals[low];
  if (!current || current.start > e) {
    intervals.splice(low, 0, { start: s, end: e });
    if (intervals.length > MAX_DELTA_COVERAGE_INTERVALS) {
      intervals.splice(low === 0 ? intervals.length - 1 : 0, 1);
    }
    return;
  }
  if (s < current.start) {
    current.start = s;
  }
  if (e > current.end) {
    current.end = e;
    while (intervals[low + 1] && intervals[low + 1]!.start <= current.end) {
      const next = intervals.splice(low + 1, 1)[0]!;
      if (next.end > current.end) {
        current.end = next.end;
      }
    }
  }
}

/**
 * Worker-side per-topic diagnostic accumulator mirroring `VideoDiagnostics.inspect()` semantics
 * using the single-pass `scanNalFast` bitmask without duplicating work on the main thread.
 */
class WorkerDiagnosticsAccumulator {
  public readonly topic: string;
  private format: "h264" | "h265" = "h264";
  private previous: { log: bigint; media?: bigint } | undefined;
  private key: { log: bigint; media?: bigint } | undefined;
  private useRecordClock = false;
  private sawH264NonB = false;

  private dirty = false;
  private coverage: Array<{ start: bigint; end: bigint }> = [];
  private sawKey = false;
  private reorder: boolean | undefined;
  private bFrameTimes: Array<{ log: bigint; media?: bigint; bFrame: boolean | undefined }> = [];
  private findingsByKey = new Map<string, TopicDiagnosticsFinding>();
  private recentGap: { duration: number; clock: GapClock } | undefined;
  private longestGap: { duration: number; clock: GapClock } | undefined;

  public constructor(topic: string) {
    this.topic = topic;
  }

  public isDirty(): boolean {
    return this.dirty;
  }

  public resetRunContinuity(): void {
    this.previous = undefined;
    this.key = undefined;
    this.useRecordClock = false;
  }

  public observePacket(args: {
    format: "h264" | "h265";
    logNs: bigint;
    mediaNs: bigint | undefined;
    dataLen: number;
    flags: number;
    hasBFrames: boolean | undefined;
    unknownSlice: boolean;
  }): void {
    const { format, logNs, mediaNs, dataLen, flags, hasBFrames, unknownSlice } = args;
    const prev = this.previous;
    if (format !== this.format || (prev != undefined && prev.log > logNs)) {
      this.key = undefined;
      this.useRecordClock = false;
    }
    this.format = format;
    this.dirty = true;

    mergeInterval(this.coverage, prev != undefined && prev.log < logNs ? prev.log : logNs, logNs);

    if (mediaNs == undefined) {
      this.useRecordClock = true;
    }
    if (prev?.media != undefined && mediaNs != undefined && prev.media > mediaNs) {
      this.useRecordClock = true;
      const key = `${logNs}/${prev.media}/${mediaNs}`;
      this.recordFinding(key, {
        kind: "regression",
        key,
        start: logNs,
        end: logNs,
        duration: Number(prev.media - mediaNs) / 1e9,
        detail: `${prev.media} → ${mediaNs}`,
      });
    }

    if (hasBFrames != undefined) {
      this.reorder = hasBFrames;
    }

    let problem: "empty" | "annexB" | "malformed" | undefined;
    if (dataLen === 0) {
      problem = "empty";
    } else if ((flags & NalFlags.AnnexB) === 0) {
      problem = "annexB";
    } else if ((flags & NalFlags.Malformed) !== 0) {
      problem = "malformed";
    }

    if (problem != undefined) {
      this.recordFinding(`${problem}:${logNs}`, {
        kind: problem,
        key: String(logNs),
        start: logNs,
        end: logNs,
      });
      this.key = undefined;
    }

    const isKey = (flags & NalFlags.Keyframe) !== 0;
    if (isKey && problem == undefined) {
      const missing: string[] = [];
      if (format === "h265" && (flags & NalFlags.HasVps) === 0) {
        missing.push("VPS");
      }
      if ((flags & NalFlags.HasSps) === 0) {
        missing.push("SPS");
      }
      if ((flags & NalFlags.HasPps) === 0) {
        missing.push("PPS");
      }
      if (missing.length > 0) {
        this.recordFinding(`parameters:${logNs}`, {
          kind: "parameters",
          key: String(logNs),
          start: logNs,
          end: logNs,
          detail: missing.join(", "),
        });
      }
    }

    if (problem == undefined) {
      const isBSlice = (flags & NalFlags.IsBSlice) !== 0;
      // Match inspectVideoPacket.ts:212 exactly: B-slice -> true, unknown slice -> undefined, else false.
      const bFrame: boolean | undefined = isBSlice ? true : unknownSlice ? undefined : false;

      // Mirror SliceHistory.observe: emit all B-frames, all unknown slices, all H.265 slices,
      // and at least the first H.264 non-B observation so `SliceHistory.classified` becomes true.
      const shouldEmitSlice =
        bFrame === true || bFrame == undefined || format === "h265" || !this.sawH264NonB;
      if (format === "h264" && bFrame === false) {
        this.sawH264NonB = true;
      }
      if (shouldEmitSlice && this.bFrameTimes.length < MAX_DELTA_BFRAME_ENTRIES) {
        this.bFrameTimes.push({ log: logNs, media: mediaNs, bFrame });
      }
    }

    if (isKey && problem == undefined) {
      this.sawKey = true;
    }

    const key = this.key;
    if (
      key != undefined &&
      (logNs > key.log || (mediaNs != undefined && key.media != undefined && mediaNs > key.media))
    ) {
      const useMedia =
        !this.useRecordClock &&
        key.media != undefined &&
        mediaNs != undefined &&
        mediaNs > key.media;
      const clock: GapClock = useMedia ? "imageClock" : "recordClock";
      const duration = Number(useMedia ? mediaNs - key.media! : logNs - key.log) / 1e9;
      const gapKey = `${key.log}/${key.media ?? "?"}`;
      const existingGap = this.findingsByKey.get(`gap:${gapKey}`);
      if (
        isKey ||
        existingGap == undefined ||
        (existingGap.open === true &&
          (duration > (existingGap.duration ?? 0) || existingGap.clock !== clock))
      ) {
        this.recordFinding(`gap:${gapKey}`, {
          kind: "gap",
          key: gapKey,
          start: key.log,
          end: logNs,
          duration,
          clock,
          open: !isKey,
        });
      }
      if (isKey) {
        const measured = { duration, clock };
        this.recentGap = measured;
        if (this.longestGap == undefined || duration > this.longestGap.duration) {
          this.longestGap = measured;
        }
      }
    }

    if (isKey && problem == undefined) {
      this.key = { log: logNs, media: mediaNs };
      this.useRecordClock = mediaNs == undefined;
    }
    this.previous = { log: logNs, media: mediaNs };
  }

  public recordDecodeError(logNs: bigint, detail: string): void {
    this.dirty = true;
    this.recordFinding(`decodeError:${logNs}`, {
      kind: "decodeError",
      key: String(logNs),
      start: logNs,
      end: logNs,
      detail,
    });
  }

  public takeDelta(): TopicDiagnosticsDelta | undefined {
    if (!this.dirty) {
      return undefined;
    }
    const delta: TopicDiagnosticsDelta = {
      topic: this.topic,
      format: this.format,
      coverage: this.coverage,
      sawKey: this.sawKey,
      reorder: this.reorder,
      bFrameTimes: this.bFrameTimes.length > 0 ? this.bFrameTimes : undefined,
      findings: this.findingsByKey.size > 0 ? [...this.findingsByKey.values()] : undefined,
      recentGap: this.recentGap,
      longestGap: this.longestGap,
    };

    this.dirty = false;
    this.coverage = [];
    this.bFrameTimes = [];
    this.findingsByKey = new Map();
    this.recentGap = undefined;
    this.longestGap = undefined;
    return delta;
  }

  private recordFinding(mapKey: string, finding: TopicDiagnosticsFinding): void {
    this.findingsByKey.set(mapKey, finding);
    if (this.findingsByKey.size > MAX_DELTA_FINDINGS) {
      const oldest = this.findingsByKey.keys().next().value;
      if (oldest != undefined) {
        this.findingsByKey.delete(oldest);
      }
    }
  }
}

class WorkerTopicSession {
  public readonly topicId: number;
  public readonly topic: string;
  public readonly ppsMap = new Map<number, number>();
  /** Sorted ascending by `startReceiveTimeNs` with unique start timestamps. */
  public readonly gops: GopEntry[] = [];
  public activeGop: GopEntry | undefined;
  public gopBytes = 0;

  public epoch = 0;
  public resetGeneration = 0;
  public lastSubmittedReceiveTimeNs: bigint | undefined;
  public lastStreamFrameSeq = -1;
  public lastCompletedFrameSeq = -1;
  public droppedSinceLast = 0;
  public lastProgressEmitMs = 0;
  public lastKnownQueueSize = 0;
  public progressTimer: ReturnType<typeof setTimeout> | undefined;
  public diagnosticsTimer: ReturnType<typeof setTimeout> | undefined;
  public bFrameIdleFlushTimer: ReturnType<typeof setTimeout> | undefined;
  public readonly pendingRetainedTargets = new Map<number, PendingRetainedTarget>();
  public ephemeralDrainInProgress = false;
  public postFlushNeedsWarmup = false;
  public postFlushGopStartNs: bigint | undefined;
  public workerBusyStartMs: number | undefined;
  public workerBusyAccumMs = 0;
  public activeCopyCount = 0;
  public readonly copyWaiters: Array<() => void> = [];

  public streamHasBFrames: boolean | undefined;
  public activeHwAccel: HardwareAcceleration = "prefer-hardware";
  public activeOptimizeForLatency: boolean | undefined;
  public activeFormat: "h264" | "h265" | undefined;
  public errorReportedInSubmit = false;
  public closed = false;

  public player: VideoPlayer | undefined;
  public initPromise: Promise<void> | undefined;
  public submitChain: Promise<void> = Promise.resolve();
  public nextDecodeToken = 1;

  public readonly diagnostics: WorkerDiagnosticsAccumulator;
  public readonly callbacks: StreamChunkCallbacks<StreamChunkMeta>;

  public readonly onPlayerError: (error: Error) => void;
  public readonly onPlayerCodecReclaimed: (error: Error) => void;

  public constructor(topicId: number, topic: string, runtime: DecodePoolWorkerRuntime) {
    this.topicId = topicId;
    this.topic = topic;
    this.diagnostics = new WorkerDiagnosticsAccumulator(topic);

    this.callbacks = {
      onOutput: ({ frame, metadata, decodeQueueSize, pureDecodeMs }) => {
        runtime.handleSessionDecodedFrame(this, frame, metadata, decodeQueueSize, pureDecodeMs);
      },
      onProgress: ({ metadata, decodeQueueSize, pureDecodeMs }) => {
        runtime.handleSessionProgress(this, metadata, decodeQueueSize, pureDecodeMs);
      },
    };

    this.onPlayerError = (error: Error) => {
      runtime.handleSessionPlayerError(this, error);
    };
    this.onPlayerCodecReclaimed = (error: Error) => {
      runtime.handleSessionPlayerCodecReclaimed(this, error);
    };
  }
}

/**
 * Multi-topic shared WebCodecs worker runtime hosted inside each pooled worker thread
 * (`DecodePool.worker.ts`) and directly testable in-process in Jest.
 */
export class DecodePoolWorkerRuntime {
  private readonly sessions = new Map<number, WorkerTopicSession>();
  private readonly hasExplicitMaxGopRingBytes: boolean;
  private maxGopRingBytes: number;
  private readonly diagnosticsFlushIntervalMs: number;
  private readonly createVideoPlayer: () => VideoPlayer;
  private readonly now: () => number;

  private port: PortLike | undefined;
  private portMessageHandler: ((event: MessageEvent) => void) | undefined;
  private totalGopRingBytes = 0;

  public constructor(options: DecodePoolWorkerRuntimeOptions = {}) {
    this.hasExplicitMaxGopRingBytes = options.maxGopRingBytes != undefined;
    this.maxGopRingBytes = options.maxGopRingBytes ?? DEFAULT_MAX_GOP_RING_BYTES;
    this.diagnosticsFlushIntervalMs =
      options.diagnosticsFlushIntervalMs ?? DEFAULT_DIAGNOSTICS_FLUSH_MS;
    this.createVideoPlayer = options.createVideoPlayer ?? (() => new VideoPlayer());
    this.now = options.now ?? (() => performance.now());
  }

  public getMaxGopRingBytes(): number {
    return this.maxGopRingBytes;
  }

  public handleBootstrapMessage(data: unknown): void {
    const msg = data as Partial<PoolWorkerBootstrapMessage> | undefined;
    if (msg?.type === "init-port" && msg.port != undefined) {
      if (
        !this.hasExplicitMaxGopRingBytes &&
        typeof msg.maxGopRingBytes === "number" &&
        Number.isFinite(msg.maxGopRingBytes) &&
        msg.maxGopRingBytes > 0
      ) {
        this.maxGopRingBytes = Math.trunc(msg.maxGopRingBytes);
        this.evictGopRingIfNeeded();
      }
      this.attachPort(msg.port);
    }
  }

  public attachPort(port: PortLike): void {
    if (this.port != undefined && this.port !== port) {
      if (this.portMessageHandler != undefined) {
        this.port.removeEventListener("message", this.portMessageHandler);
      }
      this.port.close?.();
    }
    this.port = port;
    const handler = (event: MessageEvent): void => {
      this.handleMessage(event.data as PoolWorkerInMessage);
    };
    this.portMessageHandler = handler;
    port.addEventListener("message", handler);
    port.start?.();
  }

  public handleMessage(msg: PoolWorkerInMessage): void {
    switch (msg.type) {
      case "open-session":
        this.openSession(msg.topicId, msg.topic);
        break;
      case "submit-batch":
        this.enqueueSubmitBatch(msg);
        break;
      case "reset-stream":
        this.resetStream(msg.topicId, msg.epoch);
        break;
      case "recreate-decoder":
        this.recreateDecoder(msg.topicId, msg.epoch, msg.hwAccel);
        break;
      case "decode-snapshot":
        void this.decodeSnapshot(msg.topicId, msg.requestId, msg.targetReceiveTimeNs, msg.match);
        break;
      case "replay-gop":
        this.enqueueReplayGop(msg.topicId, msg.epoch, msg.targetReceiveTimeNs, msg.hwAccel, {
          optimizeForLatency: msg.optimizeForLatency,
          targetFrameSeq: msg.targetFrameSeq,
          retainAllInGop: msg.retainAllInGop,
          cacheCopyMinReceiveTimeNs: msg.cacheCopyMinReceiveTimeNs,
          cacheResizeWidth: msg.cacheResizeWidth,
          burstEndReceiveTimeNs: msg.burstEndReceiveTimeNs,
          expectedPrefixCount: msg.expectedPrefixCount,
          flushBFrames: msg.flushBFrames,
        });
        break;
      case "flush-diagnostics":
        this.flushDiagnostics(msg.topicId);
        break;
      case "close-session":
        this.closeSession(msg.topicId);
        break;
    }
  }

  public dispose(): void {
    for (const topicId of [...this.sessions.keys()]) {
      this.closeSession(topicId);
    }
    if (this.port != undefined) {
      if (this.portMessageHandler != undefined) {
        this.port.removeEventListener("message", this.portMessageHandler);
        this.portMessageHandler = undefined;
      }
      this.port.close?.();
      this.port = undefined;
    }
  }

  // --- Internal Session Event Callbacks ---

  public handleSessionDecodedFrame(
    session: WorkerTopicSession,
    frame: VideoFrame,
    metadata: StreamChunkMeta,
    decodeQueueSize: number,
    pureDecodeMs?: number,
  ): void {
    if (
      isSessionGenerationStale(session, metadata.epoch, metadata.resetGeneration) ||
      this.port == undefined
    ) {
      frame.close();
      return;
    }

    const nowMs = this.now();
    this.accountWorkerBusy(session, nowMs, decodeQueueSize);

    // Cache-only intermediate GOP burst frame: copy off HW surface inside worker & close immediately!
    if (metadata.cacheMode === "cache-only") {
      if (metadata.frameSeq >= 0) {
        session.lastCompletedFrameSeq = Math.max(session.lastCompletedFrameSeq, metadata.frameSeq);
      }
      session.droppedSinceLast++;
      session.lastKnownQueueSize = decodeQueueSize;
      this.scheduleWorkerFrameCopy(session, frame, metadata);
      this.wakeCopyWaiters(session);
      if (
        nowMs - session.lastProgressEmitMs >= PROGRESS_COALESCE_INTERVAL_MS ||
        decodeQueueSize <= PROGRESS_LOW_WATER_QUEUE
      ) {
        this.emitCoalescedProgress(session, nowMs);
      }
      return;
    }

    session.pendingRetainedTargets.delete(metadata.decodeToken);
    if (metadata.frameSeq >= 0) {
      session.lastCompletedFrameSeq = Math.max(session.lastCompletedFrameSeq, metadata.frameSeq);
    }
    const droppedSinceLast = session.droppedSinceLast;
    session.droppedSinceLast = 0;
    const workerBusyMs = session.workerBusyAccumMs;
    session.workerBusyAccumMs = 0;
    session.lastProgressEmitMs = nowMs;
    session.lastKnownQueueSize = decodeQueueSize;
    this.clearProgressTimer(session);
    this.clearBFrameIdleFlushTimer(session);
    if (session.streamHasBFrames === true && session.pendingRetainedTargets.size > 0) {
      this.scheduleBFrameIdleFlush(session);
    }

    // Optional non-blocking paused micro-ring capture for presented frame (never runs during playback!).
    if (
      metadata.cacheMode === "present-and-cache" &&
      (canCreateImageBitmap() || canCopyVideoFrame(frame)) &&
      session.activeCopyCount < MAX_CONCURRENT_WORKER_COPY_TO &&
      typeof frame.clone === "function"
    ) {
      let cloneForCopy: VideoFrame | undefined;
      try {
        cloneForCopy = frame.clone();
      } catch {
        cloneForCopy = undefined;
      }
      if (cloneForCopy != undefined) {
        this.scheduleWorkerFrameCopy(session, cloneForCopy, metadata);
      }
    }

    this.wakeCopyWaiters(session);
    this.postEvent(
      session.topicId,
      {
        type: "decoded-frame",
        epoch: metadata.epoch,
        frameSeq: metadata.frameSeq,
        receiveTimeNs: metadata.receiveTimeNs,
        originalTimestampNs: metadata.originalTimestampNs,
        frame,
        submittedAtMs: metadata.submittedAtMs,
        decodedAtMs: nowMs,
        decodeQueueSize,
        lastCompletedFrameSeq: session.lastCompletedFrameSeq,
        droppedSinceLast,
        workerBusyMs,
        pureDecodeMs,
      },
      [frame],
    );
  }

  public handleSessionProgress(
    session: WorkerTopicSession,
    metadata: StreamChunkMeta,
    decodeQueueSize: number,
    _pureDecodeMs?: number,
  ): void {
    if (
      isSessionGenerationStale(session, metadata.epoch, metadata.resetGeneration) ||
      this.port == undefined
    ) {
      return;
    }

    const nowMs = this.now();
    this.accountWorkerBusy(session, nowMs, decodeQueueSize);
    if (metadata.frameSeq >= 0) {
      session.lastCompletedFrameSeq = Math.max(session.lastCompletedFrameSeq, metadata.frameSeq);
    }
    session.droppedSinceLast++;
    session.lastKnownQueueSize = decodeQueueSize;
    this.wakeCopyWaiters(session);

    // Coalesce standalone progress IPC: emit immediately only when >= 16ms elapsed since last
    // decoded-frame/progress OR decodeQueueSize drops to the low-water mark (<= 2).
    if (
      nowMs - session.lastProgressEmitMs >= PROGRESS_COALESCE_INTERVAL_MS ||
      decodeQueueSize <= PROGRESS_LOW_WATER_QUEUE
    ) {
      this.emitCoalescedProgress(session, nowMs);
      return;
    }

    if (session.progressTimer == undefined) {
      const delayMs = Math.max(
        1,
        PROGRESS_COALESCE_INTERVAL_MS - (nowMs - session.lastProgressEmitMs),
      );
      session.progressTimer = setTimeout(() => {
        session.progressTimer = undefined;
        if (!session.closed && session.droppedSinceLast > 0) {
          this.emitCoalescedProgress(session, this.now());
        }
      }, delayMs);
    }
  }

  private accountWorkerBusy(
    session: WorkerTopicSession,
    nowMs: number,
    decodeQueueSize: number,
  ): void {
    if (session.workerBusyStartMs != undefined) {
      const delta = nowMs - session.workerBusyStartMs;
      if (delta > 0 && delta < 5_000) {
        session.workerBusyAccumMs += delta;
      }
    }
    session.workerBusyStartMs = decodeQueueSize > 0 ? nowMs : undefined;
  }

  private scheduleWorkerFrameCopy(
    session: WorkerTopicSession,
    frame: VideoFrame,
    metadata: StreamChunkMeta,
  ): void {
    const useBitmap = canCreateImageBitmap();
    const useCopyTo = canCopyVideoFrame(frame);
    if ((!useBitmap && !useCopyTo) || session.closed) {
      frame.close();
      return;
    }
    session.activeCopyCount++;
    const run = async (): Promise<void> => {
      // Primary path: GPU-downscaled display-resolution ImageBitmap (zero CPU D3D11 copyTo stall!).
      if (useBitmap) {
        const captured = await captureDownscaledBitmap(frame, metadata.cacheResizeWidth);
        if (captured != undefined) {
          if (session.closed || this.port == undefined) {
            captured.bitmap.close();
            return;
          }
          this.postEvent(
            session.topicId,
            {
              type: "cached-frame-bitmap",
              epoch: metadata.epoch,
              frameSeq: metadata.frameSeq,
              receiveTimeNs: metadata.receiveTimeNs,
              originalTimestampNs: metadata.originalTimestampNs,
              isKeyframe: metadata.isKeyframe,
              bitmap: captured.bitmap,
              logicalWidth: captured.logicalWidth,
              logicalHeight: captured.logicalHeight,
              byteSize: captured.byteSize,
            },
            [captured.bitmap],
          );
          return;
        }
      }
      // Fallback ONLY in headless/Jest environments lacking createImageBitmap.
      if (!useCopyTo) {
        return;
      }
      const planes = await copyVideoFrameToRawPlanes(frame);
      if (planes == undefined || session.closed || this.port == undefined) {
        return;
      }
      this.postEvent(
        session.topicId,
        {
          type: "cached-frame-planes",
          epoch: metadata.epoch,
          frameSeq: metadata.frameSeq,
          receiveTimeNs: metadata.receiveTimeNs,
          originalTimestampNs: metadata.originalTimestampNs,
          isKeyframe: metadata.isKeyframe,
          planes,
        },
        [planes.buffer.buffer],
      );
    };
    void run()
      .catch(() => undefined)
      .finally(() => {
        frame.close();
        session.activeCopyCount = Math.max(0, session.activeCopyCount - 1);
        this.wakeCopyWaiters(session);
      });
  }

  private wakeCopyWaiters(session: WorkerTopicSession): void {
    if (session.copyWaiters.length === 0) {
      return;
    }
    const waiters = session.copyWaiters.splice(0);
    for (const wake of waiters) {
      wake();
    }
  }

  private async waitForBurstCapacity(
    session: WorkerTopicSession,
    player: VideoPlayer,
    epoch: number,
    expectedResetGen: number,
  ): Promise<void> {
    // Only throttle while async off-surface `copyTo()` work is actually in flight (`activeCopyCount > 0`).
    // When `activeCopyCount === 0`, queued items inside `player.decodeQueueSize()` may be B-frame
    // reorder buffers waiting for subsequent chunks or `player.flush()` after the loop — waiting
    // on them would deadlock!
    const deadlineMs = this.now() + BURST_BACKPRESSURE_TIMEOUT_MS * 2;
    while (
      !isSessionGenerationStale(session, epoch, expectedResetGen) &&
      session.activeCopyCount > 0 &&
      (session.activeCopyCount >= MAX_CONCURRENT_WORKER_COPY_TO ||
        player.decodeQueueSize() + session.activeCopyCount >= MAX_BURST_INFLIGHT_SURFACES) &&
      this.now() < deadlineMs
    ) {
      const remainingMs = Math.max(
        1,
        Math.min(BURST_BACKPRESSURE_TIMEOUT_MS, deadlineMs - this.now()),
      );
      await new Promise<void>((resolve) => {
        let done = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (): void => {
          if (done) {
            return;
          }
          done = true;
          if (timer != undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          const idx = session.copyWaiters.indexOf(finish);
          if (idx >= 0) {
            session.copyWaiters.splice(idx, 1);
          }
          resolve();
        };
        session.copyWaiters.push(finish);
        timer = setTimeout(finish, remainingMs);
      });
    }
  }

  public handleSessionPlayerError(session: WorkerTopicSession, error: Error): void {
    if (session.closed || this.port == undefined) {
      return;
    }
    log.error(error);
    session.errorReportedInSubmit = true;
    session.resetGeneration++;
    const epoch = session.epoch;
    const frameSeq = session.lastStreamFrameSeq;
    const lastReceiveNs = session.lastSubmittedReceiveTimeNs;
    session.initPromise = undefined;
    session.lastSubmittedReceiveTimeNs = undefined;
    session.droppedSinceLast = 0;
    session.workerBusyStartMs = undefined;
    session.workerBusyAccumMs = 0;
    session.postFlushNeedsWarmup = false;
    session.postFlushGopStartNs = undefined;
    session.pendingRetainedTargets.clear();
    this.wakeCopyWaiters(session);
    this.clearProgressTimer(session);
    this.clearBFrameIdleFlushTimer(session);
    session.player?.resetStream();

    if (lastReceiveNs != undefined) {
      session.diagnostics.recordDecodeError(lastReceiveNs, error.message);
    }
    this.flushSessionDiagnostics(session);

    this.postEvent(session.topicId, {
      type: "decoder-error",
      epoch,
      frameSeq,
      message: error.message,
    });
  }

  public handleSessionPlayerCodecReclaimed(session: WorkerTopicSession, error: Error): void {
    if (session.closed || this.port == undefined) {
      return;
    }
    log.warn(`Hardware video codec reclaimed (${session.topic}): ${error.message}`);
    session.errorReportedInSubmit = true;
    session.resetGeneration++;
    const epoch = session.epoch;
    const frameSeq = session.lastStreamFrameSeq;
    session.initPromise = undefined;
    session.lastSubmittedReceiveTimeNs = undefined;
    session.droppedSinceLast = 0;
    session.workerBusyStartMs = undefined;
    session.workerBusyAccumMs = 0;
    session.postFlushNeedsWarmup = false;
    session.postFlushGopStartNs = undefined;
    session.pendingRetainedTargets.clear();
    this.wakeCopyWaiters(session);
    this.clearProgressTimer(session);
    this.clearBFrameIdleFlushTimer(session);
    // Drop current HW config so the next submitBatch re-initializes with broker's fallback hwAccel.
    session.player?.recreateDecoder({ preserveConfig: false });

    this.flushSessionDiagnostics(session);

    this.postEvent(session.topicId, {
      type: "codec-reclaimed",
      epoch,
      frameSeq,
      message: error.message,
    });
  }

  // --- Private Helpers ---

  private openSession(topicId: number, topic: string): void {
    if (this.sessions.has(topicId)) {
      this.closeSession(topicId);
    }
    this.sessions.set(topicId, new WorkerTopicSession(topicId, topic, this));
  }

  private closeSession(topicId: number): void {
    const session = this.sessions.get(topicId);
    if (session == undefined) {
      return;
    }
    // Flush any remaining diagnostics before closing session (#17 §5.4).
    this.flushSessionDiagnostics(session);
    session.closed = true;
    session.resetGeneration++;
    session.pendingRetainedTargets.clear();
    this.wakeCopyWaiters(session);
    this.clearProgressTimer(session);
    this.clearDiagnosticsTimer(session);
    this.clearBFrameIdleFlushTimer(session);
    this.detachAndClosePlayer(session);
    this.totalGopRingBytes = Math.max(0, this.totalGopRingBytes - session.gopBytes);
    session.gops.length = 0;
    session.activeGop = undefined;
    session.gopBytes = 0;
    session.ppsMap.clear();
    this.sessions.delete(topicId);
    if (this.port != undefined) {
      const closedMsg: PoolWorkerOutMessage = { type: "session-closed", topicId };
      try {
        this.port.postMessage(closedMsg);
      } catch {
        // Ignore post errors if main-thread port was already closed.
      }
    }
  }

  private ensureSessionPlayer(session: WorkerTopicSession): VideoPlayer {
    if (session.player == undefined) {
      const player = this.createVideoPlayer();
      player.on("error", session.onPlayerError);
      player.on("codecReclaimed", session.onPlayerCodecReclaimed);
      session.player = player;
    }
    return session.player;
  }

  private detachAndClosePlayer(session: WorkerTopicSession): void {
    const player = session.player;
    session.player = undefined;
    session.initPromise = undefined;
    if (player != undefined) {
      player.off("error", session.onPlayerError);
      player.off("codecReclaimed", session.onPlayerCodecReclaimed);
      player.close();
    }
  }

  private resetStream(topicId: number, epoch: number): void {
    const session = this.sessions.get(topicId);
    if (session == undefined || session.closed) {
      return;
    }
    this.flushSessionDiagnostics(session);
    if (epoch > session.epoch) {
      session.epoch = epoch;
    }
    session.resetGeneration++;
    session.initPromise = undefined;
    session.lastSubmittedReceiveTimeNs = undefined;
    session.lastCompletedFrameSeq = -1;
    session.droppedSinceLast = 0;
    session.workerBusyStartMs = undefined;
    session.workerBusyAccumMs = 0;
    session.postFlushNeedsWarmup = false;
    session.postFlushGopStartNs = undefined;
    session.pendingRetainedTargets.clear();
    session.activeGop = undefined;
    session.ppsMap.clear();
    this.wakeCopyWaiters(session);
    this.clearProgressTimer(session);
    this.clearBFrameIdleFlushTimer(session);
    session.diagnostics.resetRunContinuity();
    session.player?.resetStream();
  }

  private recreateDecoder(topicId: number, epoch: number, hwAccel: HardwareAcceleration): void {
    const session = this.sessions.get(topicId);
    if (session == undefined || session.closed) {
      return;
    }
    this.flushSessionDiagnostics(session);
    if (epoch > session.epoch) {
      session.epoch = epoch;
    }
    session.activeHwAccel = hwAccel;
    session.activeOptimizeForLatency = undefined;
    session.resetGeneration++;
    session.initPromise = undefined;
    session.lastSubmittedReceiveTimeNs = undefined;
    session.lastCompletedFrameSeq = -1;
    session.droppedSinceLast = 0;
    session.workerBusyStartMs = undefined;
    session.workerBusyAccumMs = 0;
    session.postFlushNeedsWarmup = false;
    session.postFlushGopStartNs = undefined;
    session.pendingRetainedTargets.clear();
    session.activeGop = undefined;
    session.ppsMap.clear();
    this.wakeCopyWaiters(session);
    this.clearProgressTimer(session);
    this.clearBFrameIdleFlushTimer(session);
    session.diagnostics.resetRunContinuity();
    session.player?.recreateDecoder({ preserveConfig: false });
  }

  private flushDiagnostics(topicId: number): void {
    const session = this.sessions.get(topicId);
    if (session == undefined || session.closed) {
      return;
    }
    this.flushSessionDiagnostics(session);
  }

  private flushSessionDiagnostics(session: WorkerTopicSession): void {
    this.clearDiagnosticsTimer(session);
    const delta = session.diagnostics.takeDelta();
    if (delta != undefined && this.port != undefined) {
      this.postEvent(session.topicId, {
        type: "diagnostics-delta",
        delta,
      });
    }
  }

  private scheduleDiagnosticsFlush(session: WorkerTopicSession): void {
    if (session.diagnosticsTimer != undefined || !session.diagnostics.isDirty() || session.closed) {
      return;
    }
    session.diagnosticsTimer = setTimeout(() => {
      session.diagnosticsTimer = undefined;
      if (!session.closed) {
        this.flushSessionDiagnostics(session);
      }
    }, this.diagnosticsFlushIntervalMs);
  }

  private clearDiagnosticsTimer(session: WorkerTopicSession): void {
    if (session.diagnosticsTimer != undefined) {
      clearTimeout(session.diagnosticsTimer);
      session.diagnosticsTimer = undefined;
    }
  }

  private clearProgressTimer(session: WorkerTopicSession): void {
    if (session.progressTimer != undefined) {
      clearTimeout(session.progressTimer);
      session.progressTimer = undefined;
    }
  }

  private clearBFrameIdleFlushTimer(session: WorkerTopicSession): void {
    if (session.bFrameIdleFlushTimer != undefined) {
      clearTimeout(session.bFrameIdleFlushTimer);
      session.bFrameIdleFlushTimer = undefined;
    }
  }

  /**
   * For B-frame streams (`max_num_reorder_frames > 0`), Chrome buffers the first 1..N frames
   * in its reorder DPB during paused initial load, paused seeks, or EOF.
   *
   * NEVER call `VideoDecoder.flush()` on the live streaming decoder — WebCodecs spec §3.3
   * mandates that `flush()` resets `[[key chunk required]] = true`, which would crash every
   * subsequent delta chunk when playback resumes! Instead, after 60ms of idle (no new
   * `submitBatch`), drain any still-pending retained targets via an isolated ephemeral
   * `VideoPlayer` from the worker GOP ring and discard those duplicate tokens on the live
   * decoder without disturbing its intact DPB reference chain.
   */
  private scheduleBFrameIdleFlush(session: WorkerTopicSession): void {
    this.clearBFrameIdleFlushTimer(session);
    if (
      session.closed ||
      session.streamHasBFrames !== true ||
      session.pendingRetainedTargets.size === 0 ||
      session.ephemeralDrainInProgress
    ) {
      return;
    }
    const expectedGen = session.resetGeneration;
    session.bFrameIdleFlushTimer = setTimeout(() => {
      session.bFrameIdleFlushTimer = undefined;
      if (
        isSessionResetStale(session, expectedGen) ||
        session.pendingRetainedTargets.size === 0 ||
        session.ephemeralDrainInProgress
      ) {
        return;
      }
      void this.drainPendingBFramesViaEphemeral(session, expectedGen);
    }, BFRAME_PAUSED_DRAIN_MS);
  }

  private async drainPendingBFramesViaEphemeral(
    session: WorkerTopicSession,
    expectedGen: number,
  ): Promise<void> {
    if (
      isSessionResetStale(session, expectedGen) ||
      session.pendingRetainedTargets.size === 0 ||
      session.ephemeralDrainInProgress
    ) {
      return;
    }

    const targets = [...session.pendingRetainedTargets.values()];
    const maxReceiveTimeNs = targets.reduce(
      (max, t) => (t.metadata.receiveTimeNs > max ? t.metadata.receiveTimeNs : max),
      targets[0]!.metadata.receiveTimeNs,
    );
    const prefix = this.findGopPrefixForTarget(session, maxReceiveTimeNs);
    if (prefix == undefined || prefix.length === 0) {
      return;
    }

    const firstChunk = prefix[0]!;
    let config: VideoDecoderConfig | undefined;
    try {
      config = getDecoderConfig(firstChunk.format, firstChunk.data);
    } catch {
      config = undefined;
    }
    if (config == undefined) {
      return;
    }

    // Map chunk frameSeq -> pending retained target metadata so only still-needed targets emit.
    const targetBySeq = new Map<number, PendingRetainedTarget>();
    for (const target of targets) {
      targetBySeq.set(target.metadata.frameSeq, target);
    }

    session.ephemeralDrainInProgress = true;
    const ephemeralPlayer = this.createVideoPlayer();
    const drainState: {
      failed: boolean;
      frames: Array<{ frame: VideoFrame; target: PendingRetainedTarget }>;
    } = {
      failed: false,
      frames: [],
    };
    const markFailed = (): void => {
      drainState.failed = true;
    };
    ephemeralPlayer.on("error", markFailed);
    ephemeralPlayer.on("codecReclaimed", markFailed);

    try {
      await ephemeralPlayer.init(config, {
        hardwareAcceleration: resolveEffectiveHwAccel(firstChunk.format, session.activeHwAccel),
        hasBFrames: true,
      });
      if (
        isSessionResetStale(session, expectedGen) ||
        !ephemeralPlayer.isInitialized() ||
        drainState.failed
      ) {
        return;
      }

      const callbacks: StreamChunkCallbacks<PendingRetainedTarget | undefined> = {
        onOutput: ({ frame, metadata }) => {
          if (metadata == undefined) {
            frame.close();
            return;
          }
          drainState.frames.push({ frame, target: metadata });
        },
      };

      for (let i = 0; i < prefix.length; i++) {
        const chunk = prefix[i]!;
        const target = targetBySeq.get(chunk.frameSeq);
        ephemeralPlayer.submitStreamChunk(
          {
            data: chunk.data,
            timestampMicros: i + 1,
            type: (chunk.nalFlags & NalFlags.Keyframe) !== 0 ? "key" : "delta",
            retainOutput: target != undefined,
            transferable: false,
            metadata: target,
          },
          callbacks,
        );
      }

      await ephemeralPlayer.flush();

      if (isSessionResetStale(session, expectedGen)) {
        for (const item of drainState.frames) {
          item.frame.close();
        }
        drainState.frames.length = 0;
        return;
      }

      const livePlayer = session.player;
      for (const item of drainState.frames) {
        const { frame, target } = item;
        // If livePlayer already delivered this token while ephemeral decode ran, close duplicate.
        if (
          !session.pendingRetainedTargets.has(target.decodeToken) ||
          livePlayer?.hasPendingStreamTimestamp(target.decodeToken) !== true
        ) {
          frame.close();
          continue;
        }
        // Tell livePlayer to silently close its duplicate output when DPB later shifts it out.
        livePlayer.discardStreamTimestamp(target.decodeToken);
        this.handleSessionDecodedFrame(
          session,
          frame,
          target.metadata,
          livePlayer.decodeQueueSize(),
        );
      }
      drainState.frames.length = 0;
    } catch {
      for (const item of drainState.frames) {
        item.frame.close();
      }
      drainState.frames.length = 0;
    } finally {
      ephemeralPlayer.close();
      session.ephemeralDrainInProgress = false;
    }
  }

  private emitCoalescedProgress(session: WorkerTopicSession, nowMs: number): void {
    this.clearProgressTimer(session);
    const droppedSinceLast = session.droppedSinceLast;
    session.droppedSinceLast = 0;
    const workerBusyMs = session.workerBusyAccumMs;
    session.workerBusyAccumMs = 0;
    session.lastProgressEmitMs = nowMs;
    this.postEvent(session.topicId, {
      type: "progress",
      epoch: session.epoch,
      lastCompletedFrameSeq: session.lastCompletedFrameSeq,
      decodeQueueSize: session.lastKnownQueueSize,
      droppedSinceLast,
      workerBusyMs: workerBusyMs > 0 ? workerBusyMs : undefined,
    });
  }

  private enqueueSubmitBatch(msg: Extract<PoolWorkerInMessage, { type: "submit-batch" }>): void {
    const session = this.sessions.get(msg.topicId);
    if (session == undefined || session.closed || msg.count === 0 || msg.epoch < session.epoch) {
      return;
    }
    const enqueuedResetGen = session.resetGeneration;
    const run = session.submitChain.then(async () => {
      await this.processSubmitBatch(session, msg, enqueuedResetGen);
    });
    session.submitChain = run.catch((error: unknown) => {
      log.error(error);
    });
  }

  private async processSubmitBatch(
    session: WorkerTopicSession,
    msg: Extract<PoolWorkerInMessage, { type: "submit-batch" }>,
    enqueuedResetGen: number,
  ): Promise<void> {
    const {
      epoch,
      hwAccel,
      count,
      slab,
      frameSeqs,
      receiveTimesNs,
      publishTimesNs,
      offsets,
      lengths,
      gopIds,
      flags: callerFlags,
      retainMask,
      formatMask,
      optimizeForLatency,
      cacheAllInGop = false,
      cacheCopyMinReceiveTimeNs,
      cacheRetainedFrames = false,
      cacheResizeWidth,
      flushBFrames = false,
    } = msg;

    if (isSessionResetStale(session, enqueuedResetGen) || epoch < session.epoch) {
      return;
    }
    if (epoch > session.epoch) {
      session.epoch = epoch;
      session.lastCompletedFrameSeq = -1;
      session.droppedSinceLast = 0;
    }
    session.activeHwAccel = hwAccel;

    const slabView = new Uint8Array(slab);
    const player = this.ensureSessionPlayer(session);
    this.clearBFrameIdleFlushTimer(session);

    for (let i = 0; i < count; i++) {
      if (isSessionGenerationStale(session, epoch, enqueuedResetGen)) {
        return;
      }

      const frameSeq = frameSeqs[i]!;
      const receiveTimeNs = receiveTimesNs[i]!;
      const formatByte = formatMask[i]!;
      const format: "h264" | "h265" =
        (formatByte & FORMAT_MASK_CODEC_BIT) === FORMAT_H265 ? "h265" : "h264";
      const publishTimeNs =
        (formatByte & FORMAT_MASK_HAS_PUBLISH_TIME_BIT) !== 0 ? publishTimesNs[i]! : undefined;
      const offset = offsets[i]!;
      const length = lengths[i]!;
      const gopId = gopIds[i]!;
      const retainOutput = retainMask[i] !== 0;

      if (session.activeFormat != undefined && session.activeFormat !== format) {
        session.ppsMap.clear();
      }
      session.activeFormat = format;

      const data = slabView.subarray(offset, offset + length);

      // True decode-order regression check uses receiveTimeNs (NEVER PTS!), so B-frame PTS
      // dips never trigger false out-of-order resets!
      if (
        session.lastSubmittedReceiveTimeNs != undefined &&
        receiveTimeNs < session.lastSubmittedReceiveTimeNs
      ) {
        this.resetStream(session.topicId, epoch);
        this.postEvent(session.topicId, {
          type: "out-of-order",
          epoch,
          frameSeq,
          message: "Received out-of-order video frame receiveTimeNs",
        });
        return;
      }
      session.lastSubmittedReceiveTimeNs = receiveTimeNs;

      // Single-pass NAL scan (reused for both decoding and worker-side VideoDiagnostics).
      let nalFlags = callerFlags[i]!;
      let hasBFrames: boolean | undefined;
      let unknownSlice = false;
      if (nalFlags === 0) {
        const scanned = scanNalFast(format, data, session.ppsMap);
        nalFlags = scanned.flags;
        hasBFrames = scanned.hasBFrames;
        unknownSlice = scanned.unknownSlice === true;
      } else if (format === "h265") {
        // Use fast header-only scan for large non-PPS/SPS HEVC packets when caller already pre-scanned.
        const needsFullHevcScan =
          (nalFlags & (NalFlags.Keyframe | NalFlags.HasVps | NalFlags.HasSps | NalFlags.HasPps)) !==
          0;
        const scanned = scanNalFast(
          format,
          data,
          session.ppsMap,
          needsFullHevcScan ? undefined : WORKER_HEVC_FAST_SCAN_OPTIONS,
        );
        nalFlags = scanned.flags;
        hasBFrames = scanned.hasBFrames;
        unknownSlice = scanned.unknownSlice === true;
      } else if ((nalFlags & NalFlags.HasSps) !== 0) {
        try {
          hasBFrames = H264.HasBFrames(data);
        } catch {
          nalFlags |= NalFlags.Malformed;
        }
      }

      const isKey = (nalFlags & NalFlags.Keyframe) !== 0;
      if (hasBFrames === true || (nalFlags & NalFlags.IsBSlice) !== 0) {
        session.streamHasBFrames = true;
      } else if (isKey && hasBFrames === false) {
        session.streamHasBFrames = false;
      }

      // If a previous paused B-frame seek flushed the live WebCodecs decoder (putting it in
      // keyframe-required state per W3C spec §3.3), transparently re-warm its DPB from the
      // worker's own GOP ring when playback resumes on a delta frame (0 resets, 0 byte transfer!).
      if (session.postFlushNeedsWarmup) {
        const preferredGopStartNs = session.postFlushGopStartNs;
        session.postFlushNeedsWarmup = false;
        session.postFlushGopStartNs = undefined;
        if (!isKey) {
          const warmupGop = this.findGopPreceding(session, receiveTimeNs, preferredGopStartNs);
          if (warmupGop != undefined) {
            for (const prevChunk of warmupGop.chunks) {
              if (prevChunk.receiveTimeNs >= receiveTimeNs) {
                break;
              }
              const prevKey = (prevChunk.nalFlags & NalFlags.Keyframe) !== 0;
              const prevType: "key" | "delta" = prevKey ? "key" : "delta";
              if (!player.isInitialized()) {
                const ok = await this.ensureSessionInitialized(
                  session,
                  player,
                  prevChunk.format,
                  prevChunk.data,
                  prevType,
                  hwAccel,
                  enqueuedResetGen,
                  { optimizeForLatency },
                );
                if (!ok || isSessionGenerationStale(session, epoch, enqueuedResetGen)) {
                  return;
                }
              }
              const warmToken = session.nextDecodeToken++;
              // Use sentinel frameSeq = -1 so warmup chunks never advance lastCompletedFrameSeq
              // past any live in-flight frame in the current epoch!
              const warmMeta: StreamChunkMeta = {
                epoch,
                resetGeneration: enqueuedResetGen,
                decodeToken: warmToken,
                frameSeq: -1,
                receiveTimeNs: prevChunk.receiveTimeNs,
                originalTimestampNs: prevChunk.publishTimeNs ?? 0n,
                submittedAtMs: this.now(),
                isKeyframe: prevKey,
                cacheMode: "none",
              };
              try {
                player.submitStreamChunk(
                  {
                    data: prevChunk.data,
                    timestampMicros: warmToken,
                    type: prevType,
                    retainOutput: false,
                    transferable: false,
                    metadata: warmMeta,
                  },
                  session.callbacks,
                );
              } catch {
                break;
              }
            }
          }
        }
      }

      session.diagnostics.observePacket({
        format,
        logNs: receiveTimeNs,
        mediaNs: publishTimeNs,
        dataLen: data.byteLength,
        flags: nalFlags,
        hasBFrames,
        unknownSlice,
      });
      this.scheduleDiagnosticsFlush(session);

      // Retain valid Annex-B chunks in bounded worker-side GOP ring (owned copy avoids slab pinning).
      if ((nalFlags & NalFlags.AnnexB) !== 0 && (nalFlags & NalFlags.Malformed) === 0) {
        this.recordChunkInGopRing(session, {
          frameSeq,
          receiveTimeNs,
          publishTimeNs,
          format,
          nalFlags,
          gopId,
          data: data.slice(),
        });
      }

      if ((nalFlags & NalFlags.AnnexB) === 0) {
        continue;
      }

      const chunkType: "key" | "delta" = isKey ? "key" : "delta";
      // On clean idle keyframe boundaries carrying inline SPS/PPS config for non-B-frame streams,
      // allow switching optimizeForLatency (e.g. paused true -> continuous >= 2x false for
      // MediaFoundation GPU command batching). NEVER tear down on an SPS-less IDR!
      if (
        isKey &&
        (nalFlags & NalFlags.HasSps) !== 0 &&
        player.isInitialized() &&
        session.streamHasBFrames !== true &&
        optimizeForLatency != undefined &&
        session.activeOptimizeForLatency !== optimizeForLatency &&
        player.decodeQueueSize() === 0 &&
        session.pendingRetainedTargets.size === 0
      ) {
        let hasInlineConfig = false;
        try {
          hasInlineConfig = getDecoderConfig(format, data) != undefined;
        } catch {
          hasInlineConfig = false;
        }
        if (hasInlineConfig) {
          player.recreateDecoder({ preserveConfig: false });
          session.activeOptimizeForLatency = undefined;
        }
      }
      if (!player.isInitialized()) {
        const initialized = await this.ensureSessionInitialized(
          session,
          player,
          format,
          data,
          chunkType,
          hwAccel,
          enqueuedResetGen,
          { optimizeForLatency },
        );
        if (isSessionGenerationStale(session, epoch, enqueuedResetGen)) {
          return;
        }
        if (!initialized) {
          continue;
        }
      }

      // Apply low-latency SPS rewrite ONLY for H.264 streams without B-frames.
      // Because RewriteForLowLatencyDecoding returns an exact-sized Uint8Array, rewritten
      // buffers transfer zero-copy into EncodedVideoChunk without touching the GOP ring.
      const shouldRewrite =
        format === "h264" &&
        session.streamHasBFrames !== true &&
        (nalFlags & NalFlags.MayNeedSpsRewrite) !== 0;
      const rewritten = shouldRewrite ? H264.RewriteForLowLatencyDecoding(data) : undefined;
      const frameData = rewritten ?? data;
      const transferable = rewritten != undefined;

      const shouldCopyNonTarget =
        cacheAllInGop &&
        (cacheCopyMinReceiveTimeNs == undefined || receiveTimeNs >= cacheCopyMinReceiveTimeNs);

      if (shouldCopyNonTarget) {
        await this.waitForBurstCapacity(session, player, epoch, enqueuedResetGen);
        if (isSessionGenerationStale(session, epoch, enqueuedResetGen)) {
          return;
        }
      }

      const decodeToken = session.nextDecodeToken++;
      const submittedAtMs = this.now();
      if (frameSeq >= 0) {
        session.lastStreamFrameSeq = frameSeq;
      }

      const cacheMode: StreamChunkCacheMode = retainOutput
        ? cacheAllInGop || cacheRetainedFrames
          ? "present-and-cache"
          : "none"
        : shouldCopyNonTarget
          ? "cache-only"
          : "none";
      const effectiveRetainOutput = retainOutput || cacheMode === "cache-only";

      const chunkMeta: StreamChunkMeta = {
        epoch,
        resetGeneration: enqueuedResetGen,
        decodeToken,
        frameSeq,
        receiveTimeNs,
        originalTimestampNs: publishTimeNs ?? 0n,
        submittedAtMs,
        isKeyframe: isKey,
        cacheMode,
        cacheResizeWidth,
      };

      session.workerBusyStartMs ??= submittedAtMs;

      session.errorReportedInSubmit = false;
      try {
        const submitted = player.submitStreamChunk(
          {
            data: frameData,
            timestampMicros: decodeToken,
            type: chunkType,
            retainOutput: effectiveRetainOutput,
            transferable,
            metadata: chunkMeta,
          },
          session.callbacks,
        );
        if (submitted && retainOutput) {
          session.pendingRetainedTargets.set(decodeToken, { decodeToken, metadata: chunkMeta });
        }
      } catch (error: unknown) {
        this.handleSyncSubmitError(
          session,
          player,
          epoch,
          enqueuedResetGen,
          frameSeq,
          receiveTimeNs,
          error,
        );
        return;
      }
    }

    if (
      !isSessionResetStale(session, enqueuedResetGen) &&
      session.streamHasBFrames === true &&
      session.pendingRetainedTargets.size > 0
    ) {
      if (flushBFrames) {
        // Paused exact B-frame seek: flush reorder DPB immediately (0ms wait, 0 ephemeral decoder!).
        try {
          await player.flush();
          if (!isSessionResetStale(session, enqueuedResetGen)) {
            session.postFlushNeedsWarmup = true;
            session.postFlushGopStartNs = session.activeGop?.startReceiveTimeNs;
          }
        } catch {
          // Handled via player error callback or subsequent seek reset.
        }
      } else {
        this.scheduleBFrameIdleFlush(session);
      }
    }
  }

  private handleSyncSubmitError(
    session: WorkerTopicSession,
    player: VideoPlayer,
    epoch: number,
    enqueuedResetGen: number,
    frameSeq: number,
    receiveTimeNs: bigint,
    error: unknown,
  ): void {
    if (
      wasErrorReportedInSubmit(session) ||
      isSessionGenerationStale(session, epoch, enqueuedResetGen)
    ) {
      return;
    }
    session.resetGeneration++;
    session.initPromise = undefined;
    session.lastSubmittedReceiveTimeNs = undefined;
    session.droppedSinceLast = 0;
    session.pendingRetainedTargets.clear();
    this.clearProgressTimer(session);
    this.clearBFrameIdleFlushTimer(session);
    const isReclaimed = isCodecReclaimedError(error);
    const errMessage =
      typeof error === "object" && error != undefined && "message" in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    if (isReclaimed) {
      player.recreateDecoder({ preserveConfig: false });
    } else {
      player.resetStream();
      session.diagnostics.recordDecodeError(receiveTimeNs, errMessage);
    }
    this.flushSessionDiagnostics(session);
    this.postEvent(session.topicId, {
      type: isReclaimed ? "codec-reclaimed" : "decoder-error",
      epoch,
      frameSeq,
      message: errMessage,
    });
  }

  private async ensureSessionInitialized(
    session: WorkerTopicSession,
    player: VideoPlayer,
    format: "h264" | "h265",
    data: Uint8Array,
    chunkType: "key" | "delta",
    hwAccel: HardwareAcceleration,
    expectedResetGen: number,
    options?: { optimizeForLatency?: boolean },
  ): Promise<boolean> {
    if (player.isInitialized()) {
      return true;
    }
    if (session.initPromise != undefined) {
      await session.initPromise;
      return !isSessionResetStale(session, expectedResetGen) && player.isInitialized();
    }
    if (chunkType !== "key") {
      return false;
    }

    let decoderConfig: VideoDecoderConfig | undefined;
    try {
      decoderConfig = getDecoderConfig(format, data);
    } catch {
      return false;
    }
    if (decoderConfig == undefined) {
      return false;
    }

    const effectiveHwAccel = resolveEffectiveHwAccel(format, hwAccel);
    const hasBFrames = session.streamHasBFrames === true;
    const effectiveOptimizeForLatency = hasBFrames ? false : (options?.optimizeForLatency ?? true);

    const promise = player
      .init(decoderConfig, {
        hardwareAcceleration: effectiveHwAccel,
        hasBFrames,
        optimizeForLatency: effectiveOptimizeForLatency,
      })
      .then(() => {
        if (!isSessionResetStale(session, expectedResetGen) && player.isInitialized()) {
          session.activeOptimizeForLatency = effectiveOptimizeForLatency;
        }
      })
      .catch((error: unknown) => {
        if (isSessionResetStale(session, expectedResetGen)) {
          return;
        }
        if (isCodecReclaimedError(error)) {
          this.handleSessionPlayerCodecReclaimed(session, error as Error);
        } else if (error instanceof Error) {
          this.handleSessionPlayerError(session, error);
        }
      })
      .finally(() => {
        if (session.initPromise === promise) {
          session.initPromise = undefined;
        }
      });
    session.initPromise = promise;
    await promise;
    if (isSessionResetStale(session, expectedResetGen)) {
      return false;
    }
    return player.isInitialized();
  }

  private recordChunkInGopRing(session: WorkerTopicSession, chunk: StoredGopChunk): void {
    const isKey = (chunk.nalFlags & NalFlags.Keyframe) !== 0;
    const chunkBytes = chunk.data.byteLength;

    if (isKey) {
      // Deduplicate/replace by startReceiveTimeNs so backward seeks never duplicate GOP entries.
      const existingIdx = session.gops.findIndex(
        (g) => g.startReceiveTimeNs === chunk.receiveTimeNs,
      );
      if (existingIdx >= 0) {
        const old = session.gops[existingIdx]!;
        session.gopBytes = Math.max(0, session.gopBytes - old.bytes);
        this.totalGopRingBytes = Math.max(0, this.totalGopRingBytes - old.bytes);
        const replacement: GopEntry = {
          gopId: chunk.gopId,
          startReceiveTimeNs: chunk.receiveTimeNs,
          endReceiveTimeNs: chunk.receiveTimeNs,
          format: chunk.format,
          bytes: chunkBytes,
          chunks: [chunk],
        };
        session.gops[existingIdx] = replacement;
        session.activeGop = replacement;
        session.gopBytes += chunkBytes;
        this.totalGopRingBytes += chunkBytes;
      } else {
        const entry: GopEntry = {
          gopId: chunk.gopId,
          startReceiveTimeNs: chunk.receiveTimeNs,
          endReceiveTimeNs: chunk.receiveTimeNs,
          format: chunk.format,
          bytes: chunkBytes,
          chunks: [chunk],
        };
        // Keep session.gops sorted ascending by startReceiveTimeNs.
        let insertIdx = session.gops.length;
        while (
          insertIdx > 0 &&
          session.gops[insertIdx - 1]!.startReceiveTimeNs > chunk.receiveTimeNs
        ) {
          insertIdx--;
        }
        session.gops.splice(insertIdx, 0, entry);
        session.activeGop = entry;
        session.gopBytes += chunkBytes;
        this.totalGopRingBytes += chunkBytes;
      }
    } else {
      const currentGop = session.activeGop;
      if (currentGop == undefined || chunk.receiveTimeNs < currentGop.startReceiveTimeNs) {
        return;
      }
      const lastChunk = currentGop.chunks[currentGop.chunks.length - 1];
      if (lastChunk?.receiveTimeNs === chunk.receiveTimeNs) {
        return;
      }
      currentGop.chunks.push(chunk);
      if (chunk.receiveTimeNs > currentGop.endReceiveTimeNs) {
        currentGop.endReceiveTimeNs = chunk.receiveTimeNs;
      }
      currentGop.bytes += chunkBytes;
      session.gopBytes += chunkBytes;
      this.totalGopRingBytes += chunkBytes;
    }

    this.evictGopRingIfNeeded();
  }

  private evictGopRingIfNeeded(): void {
    if (this.totalGopRingBytes <= this.maxGopRingBytes) {
      return;
    }

    // Pass 1: evict oldest GOPs from sessions holding > 1 GOP so every active topic keeps its latest GOP.
    while (this.totalGopRingBytes > this.maxGopRingBytes) {
      let victimSession: WorkerTopicSession | undefined;
      let oldestStart = 0n;
      for (const session of this.sessions.values()) {
        if (session.gops.length <= 1) {
          continue;
        }
        const first = session.gops[0]!;
        if (victimSession == undefined || first.startReceiveTimeNs < oldestStart) {
          victimSession = session;
          oldestStart = first.startReceiveTimeNs;
        }
      }
      if (victimSession == undefined) {
        break;
      }
      const evicted = victimSession.gops.shift()!;
      if (victimSession.activeGop === evicted) {
        victimSession.activeGop = undefined;
      }
      victimSession.gopBytes = Math.max(0, victimSession.gopBytes - evicted.bytes);
      this.totalGopRingBytes = Math.max(0, this.totalGopRingBytes - evicted.bytes);
    }

    // Pass 2: if still over budget (single huge GOP), evict from the largest session.
    while (this.totalGopRingBytes > this.maxGopRingBytes) {
      let largestSession: WorkerTopicSession | undefined;
      for (const session of this.sessions.values()) {
        if (session.gops.length === 0) {
          continue;
        }
        if (largestSession == undefined || session.gopBytes > largestSession.gopBytes) {
          largestSession = session;
        }
      }
      if (largestSession == undefined) {
        break;
      }
      const evicted = largestSession.gops.shift()!;
      if (largestSession.activeGop === evicted) {
        largestSession.activeGop = undefined;
      }
      largestSession.gopBytes = Math.max(0, largestSession.gopBytes - evicted.bytes);
      this.totalGopRingBytes = Math.max(0, this.totalGopRingBytes - evicted.bytes);
    }
  }

  private findGopPreceding(
    session: WorkerTopicSession,
    targetReceiveTimeNs: bigint,
    preferredStartNs?: bigint,
  ): GopEntry | undefined {
    if (preferredStartNs != undefined && preferredStartNs <= targetReceiveTimeNs) {
      for (const gop of session.gops) {
        if (gop.startReceiveTimeNs === preferredStartNs) {
          return gop;
        }
      }
    }
    let bestGop: GopEntry | undefined;
    for (const gop of session.gops) {
      if (
        gop.startReceiveTimeNs <= targetReceiveTimeNs &&
        (bestGop == undefined || gop.startReceiveTimeNs > bestGop.startReceiveTimeNs)
      ) {
        bestGop = gop;
      }
    }
    return bestGop;
  }

  /**
   * Finds the GOP with the greatest `startReceiveTimeNs <= targetReceiveTimeNs` whose cached
   * coverage actually reaches `targetReceiveTimeNs` (`targetReceiveTimeNs <= gop.endReceiveTimeNs`).
   */
  private findGopPrefixForTarget(
    session: WorkerTopicSession,
    targetReceiveTimeNs: bigint,
  ): StoredGopChunk[] | undefined {
    let bestGop: GopEntry | undefined;
    for (const gop of session.gops) {
      if (
        gop.startReceiveTimeNs <= targetReceiveTimeNs &&
        targetReceiveTimeNs <= gop.endReceiveTimeNs
      ) {
        if (bestGop == undefined || gop.startReceiveTimeNs > bestGop.startReceiveTimeNs) {
          bestGop = gop;
        }
      }
    }
    if (bestGop == undefined) {
      return undefined;
    }

    const prefix: StoredGopChunk[] = [];
    for (const chunk of bestGop.chunks) {
      if (chunk.receiveTimeNs <= targetReceiveTimeNs) {
        prefix.push(chunk);
      } else {
        break;
      }
    }
    return prefix.length > 0 ? prefix : undefined;
  }

  private async decodeSnapshot(
    topicId: number,
    requestId: number,
    targetReceiveTimeNs: bigint,
    match?: "exact",
  ): Promise<void> {
    const session = this.sessions.get(topicId);
    if (session == undefined || session.closed) {
      this.postSnapshotResult(topicId, requestId, undefined);
      return;
    }

    const prefix = this.findGopPrefixForTarget(session, targetReceiveTimeNs);
    // A pruned frame can fall inside a cached GOP without being in its chunk list.
    if (
      prefix == undefined ||
      (match === "exact" && prefix.at(-1)?.receiveTimeNs !== targetReceiveTimeNs)
    ) {
      this.postSnapshotResult(topicId, requestId, undefined);
      return;
    }

    const firstChunk = prefix[0]!;
    let config: VideoDecoderConfig | undefined;
    try {
      config = getDecoderConfig(firstChunk.format, firstChunk.data);
    } catch {
      config = undefined;
    }
    if (config == undefined) {
      this.postSnapshotResult(topicId, requestId, undefined);
      return;
    }

    const snapshotPlayer = this.createVideoPlayer();
    const state: { targetFrame: VideoFrame | undefined; failed: boolean } = {
      targetFrame: undefined,
      failed: false,
    };
    const markFailed = (): void => {
      state.failed = true;
    };
    snapshotPlayer.on("error", markFailed);
    snapshotPlayer.on("codecReclaimed", markFailed);

    try {
      const hasBFrames =
        session.streamHasBFrames === true ||
        (firstChunk.format === "h264"
          ? H264.HasBFrames(firstChunk.data) === true
          : H265.HasBFrames(firstChunk.data) === true);

      await snapshotPlayer.init(config, {
        hardwareAcceleration: resolveEffectiveHwAccel(firstChunk.format, session.activeHwAccel),
        hasBFrames,
      });
      if (!snapshotPlayer.isInitialized() || state.failed) {
        this.postSnapshotResult(topicId, requestId, undefined);
        return;
      }

      const lastIndex = prefix.length - 1;
      const snapshotCallbacks: StreamChunkCallbacks<number> = {
        onOutput: ({ frame }) => {
          state.targetFrame?.close();
          state.targetFrame = frame;
        },
      };
      for (let i = 0; i < prefix.length; i++) {
        const chunk = prefix[i]!;
        const isLast = i === lastIndex;
        const shouldRewrite =
          chunk.format === "h264" &&
          !hasBFrames &&
          (chunk.nalFlags & NalFlags.MayNeedSpsRewrite) !== 0;
        const rewritten = shouldRewrite ? H264.RewriteForLowLatencyDecoding(chunk.data) : undefined;
        snapshotPlayer.submitStreamChunk(
          {
            data: rewritten ?? chunk.data,
            timestampMicros: i + 1,
            type: (chunk.nalFlags & NalFlags.Keyframe) !== 0 ? "key" : "delta",
            retainOutput: isLast,
            transferable: rewritten != undefined,
            metadata: i,
          },
          snapshotCallbacks,
        );
      }

      await snapshotPlayer.flush();

      if (isSessionClosed(session) || state.targetFrame == undefined) {
        state.targetFrame?.close();
        this.postSnapshotResult(topicId, requestId, undefined);
        return;
      }

      const resolvedFrame = state.targetFrame;
      state.targetFrame = undefined;
      this.postSnapshotResult(topicId, requestId, resolvedFrame);
    } catch {
      state.targetFrame?.close();
      this.postSnapshotResult(topicId, requestId, undefined);
    } finally {
      snapshotPlayer.close();
    }
  }

  private enqueueReplayGop(
    topicId: number,
    epoch: number,
    targetReceiveTimeNs: bigint,
    hwAccel: HardwareAcceleration,
    options?: {
      optimizeForLatency?: boolean;
      targetFrameSeq?: number;
      retainAllInGop?: boolean;
      cacheCopyMinReceiveTimeNs?: bigint;
      cacheResizeWidth?: number;
      burstEndReceiveTimeNs?: bigint;
      expectedPrefixCount?: number;
      flushBFrames?: boolean;
    },
  ): void {
    const session = this.sessions.get(topicId);
    if (session == undefined || session.closed || epoch < session.epoch) {
      return;
    }
    const enqueuedResetGen = session.resetGeneration;
    const run = session.submitChain.then(async () => {
      await this.replayGopInternal(
        session,
        epoch,
        targetReceiveTimeNs,
        hwAccel,
        enqueuedResetGen,
        options,
      );
    });
    session.submitChain = run.catch((error: unknown) => {
      log.error(error);
    });
  }

  private async replayGopInternal(
    session: WorkerTopicSession,
    epoch: number,
    targetReceiveTimeNs: bigint,
    hwAccel: HardwareAcceleration,
    enqueuedResetGen: number,
    options?: {
      optimizeForLatency?: boolean;
      targetFrameSeq?: number;
      retainAllInGop?: boolean;
      cacheCopyMinReceiveTimeNs?: bigint;
      cacheResizeWidth?: number;
      burstEndReceiveTimeNs?: bigint;
      expectedPrefixCount?: number;
      flushBFrames?: boolean;
    },
  ): Promise<void> {
    if (isSessionResetStale(session, enqueuedResetGen) || epoch < session.epoch) {
      return;
    }
    const burstEndNs =
      options?.burstEndReceiveTimeNs != undefined &&
      options.burstEndReceiveTimeNs > targetReceiveTimeNs
        ? options.burstEndReceiveTimeNs
        : targetReceiveTimeNs;
    const prefix =
      this.findGopPrefixForTarget(session, burstEndNs) ??
      this.findGopPrefixForTarget(session, targetReceiveTimeNs);
    if (prefix == undefined || prefix.length === 0) {
      this.postEvent(session.topicId, {
        type: "replay-gop-miss",
        epoch,
        targetReceiveTimeNs,
      });
      return;
    }
    // Locate the exact target chunk index (largest chunk with receiveTimeNs <= targetReceiveTimeNs).
    let targetIdx = -1;
    for (let i = prefix.length - 1; i >= 0; i--) {
      if (prefix[i]!.receiveTimeNs <= targetReceiveTimeNs) {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx < 0) {
      this.postEvent(session.topicId, {
        type: "replay-gop-miss",
        epoch,
        targetReceiveTimeNs,
      });
      return;
    }
    // When caller specified targetFrameSeq, ensure worker GOP actually covers the exact target frame.
    // Also miss when burst-caching expects disposable frames that were dropped during playback!
    if (
      (options?.targetFrameSeq != undefined &&
        prefix[targetIdx]!.receiveTimeNs !== targetReceiveTimeNs) ||
      (options?.expectedPrefixCount != undefined && targetIdx + 1 < options.expectedPrefixCount)
    ) {
      this.postEvent(session.topicId, {
        type: "replay-gop-miss",
        epoch,
        targetReceiveTimeNs,
      });
      return;
    }

    if (epoch > session.epoch) {
      session.epoch = epoch;
    }
    session.activeHwAccel = hwAccel;
    session.lastCompletedFrameSeq = -1;
    session.droppedSinceLast = 0;
    session.workerBusyStartMs = undefined;
    session.workerBusyAccumMs = 0;
    session.postFlushNeedsWarmup = false;
    session.postFlushGopStartNs = undefined;
    session.pendingRetainedTargets.clear();
    this.clearProgressTimer(session);
    this.clearBFrameIdleFlushTimer(session);

    const player = this.ensureSessionPlayer(session);
    player.recreateDecoder({ preserveConfig: false });
    session.activeOptimizeForLatency = undefined;
    session.lastSubmittedReceiveTimeNs = undefined;

    const retainAllInGop = options?.retainAllInGop === true;
    const cacheCopyMinReceiveTimeNs = options?.cacheCopyMinReceiveTimeNs;
    const cacheResizeWidth = options?.cacheResizeWidth;
    const optimizeForLatency = options?.optimizeForLatency ?? true;
    const flushBFrames = options?.flushBFrames === true;
    const endIdx = retainAllInGop ? prefix.length - 1 : targetIdx;

    for (let i = 0; i <= endIdx; i++) {
      if (isSessionGenerationStale(session, epoch, enqueuedResetGen)) {
        return;
      }
      const chunk = prefix[i]!;
      const isKey = (chunk.nalFlags & NalFlags.Keyframe) !== 0;
      const chunkType: "key" | "delta" = isKey ? "key" : "delta";
      if (!player.isInitialized()) {
        const ok = await this.ensureSessionInitialized(
          session,
          player,
          chunk.format,
          chunk.data,
          chunkType,
          hwAccel,
          enqueuedResetGen,
          { optimizeForLatency },
        );
        if (!ok || isSessionGenerationStale(session, epoch, enqueuedResetGen)) {
          return;
        }
      }
      const shouldCopyNonTarget =
        retainAllInGop &&
        (cacheCopyMinReceiveTimeNs == undefined ||
          chunk.receiveTimeNs >= cacheCopyMinReceiveTimeNs);
      if (shouldCopyNonTarget) {
        await this.waitForBurstCapacity(session, player, epoch, enqueuedResetGen);
        if (isSessionGenerationStale(session, epoch, enqueuedResetGen)) {
          return;
        }
      }
      const shouldRewrite =
        chunk.format === "h264" &&
        session.streamHasBFrames !== true &&
        (chunk.nalFlags & NalFlags.MayNeedSpsRewrite) !== 0;
      const rewritten = shouldRewrite ? H264.RewriteForLowLatencyDecoding(chunk.data) : undefined;
      const decodeToken = session.nextDecodeToken++;
      const isTarget = i === targetIdx;
      // Only emit caller's current-epoch targetFrameSeq for the target chunk; non-target replay
      // chunks use sentinel -1 so stale old-epoch seqs can never evict current-epoch inflight items!
      const emittedFrameSeq = isTarget ? (options?.targetFrameSeq ?? chunk.frameSeq) : -1;
      // Populate paused micro-ring ONLY when explicitly requested (`retainAllInGop === true`).
      const cacheMode: StreamChunkCacheMode = retainAllInGop
        ? isTarget
          ? "present-and-cache"
          : shouldCopyNonTarget
            ? "cache-only"
            : "none"
        : "none";
      const effectiveRetainOutput = isTarget || cacheMode === "cache-only";
      const submittedAtMs = this.now();
      const chunkMeta: StreamChunkMeta = {
        epoch,
        resetGeneration: enqueuedResetGen,
        decodeToken,
        frameSeq: emittedFrameSeq,
        receiveTimeNs: chunk.receiveTimeNs,
        originalTimestampNs: chunk.publishTimeNs ?? 0n,
        submittedAtMs,
        isKeyframe: isKey,
        cacheMode,
        cacheResizeWidth,
      };
      if (emittedFrameSeq >= 0) {
        session.lastStreamFrameSeq = emittedFrameSeq;
      }
      session.lastSubmittedReceiveTimeNs = chunk.receiveTimeNs;
      session.workerBusyStartMs ??= submittedAtMs;
      session.errorReportedInSubmit = false;
      try {
        const submitted = player.submitStreamChunk(
          {
            data: rewritten ?? chunk.data,
            timestampMicros: decodeToken,
            type: chunkType,
            retainOutput: effectiveRetainOutput,
            transferable: rewritten != undefined,
            metadata: chunkMeta,
          },
          session.callbacks,
        );
        if (submitted && isTarget) {
          session.pendingRetainedTargets.set(decodeToken, { decodeToken, metadata: chunkMeta });
        }
      } catch (error: unknown) {
        this.handleSyncSubmitError(
          session,
          player,
          epoch,
          enqueuedResetGen,
          emittedFrameSeq,
          chunk.receiveTimeNs,
          error,
        );
        return;
      }
    }

    if (
      !isSessionResetStale(session, enqueuedResetGen) &&
      session.streamHasBFrames === true &&
      session.pendingRetainedTargets.size > 0
    ) {
      if (flushBFrames) {
        try {
          await player.flush();
          if (!isSessionResetStale(session, enqueuedResetGen)) {
            session.postFlushNeedsWarmup = true;
            session.postFlushGopStartNs = prefix[0]?.receiveTimeNs;
          }
        } catch {
          // Handled via player error callback or subsequent seek reset.
        }
      } else {
        this.scheduleBFrameIdleFlush(session);
      }
    }
  }

  private postEvent(topicId: number, event: TopicDecoderEvent, transfer?: Transferable[]): void {
    const port = this.port;
    if (port == undefined) {
      if (event.type === "decoded-frame") {
        event.frame.close();
      } else if (event.type === "cached-frame-bitmap") {
        event.bitmap.close();
      }
      return;
    }
    const out: PoolWorkerOutMessage = { type: "event", topicId, event };
    try {
      if (transfer != undefined && transfer.length > 0) {
        port.postMessage(out, transfer);
      } else {
        port.postMessage(out);
      }
    } catch {
      if (event.type === "decoded-frame") {
        event.frame.close();
      } else if (event.type === "cached-frame-bitmap") {
        event.bitmap.close();
      }
    }
  }

  private postSnapshotResult(
    topicId: number,
    requestId: number,
    frame: VideoFrame | undefined,
  ): void {
    const port = this.port;
    if (port == undefined) {
      frame?.close();
      return;
    }
    const out: PoolWorkerOutMessage = { type: "snapshot-result", topicId, requestId, frame };
    try {
      if (frame != undefined) {
        port.postMessage(out, [frame]);
      } else {
        port.postMessage(out);
      }
    } catch {
      frame?.close();
    }
  }
}
