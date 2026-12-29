// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private to WeakMap lookups; TS private compiles to direct V8 IC slots on the 60Hz/16x video hot path. */

import { NalFlags, scanNalFast } from "@foxglove/den/video";
import Logger from "@foxglove/log";
import { type Time, clampTime, compare, fromNanoSec, toNanoSec } from "@foxglove/rostime";
import type { MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import {
  type StreamVideoChunkInput,
  type WorkerStreamOutMessage,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/WorkerImageDecoder";
import {
  VideoGopCache,
  buildVideoLookbackStarts,
  computeVideoGopCacheMaxBytes,
  parseVideoFrameInfo,
  sameVideoFrameMessage,
  type PreParsedVideoFrameInfo,
  type VideoFrameInfo,
  type VideoFrameInfoLookup,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/videoGopCache";
import type { PlaybackDiagnostics } from "@foxglove/studio-base/services/playbackDiagnostics";
import { playbackPerformanceMetrics } from "@foxglove/studio-base/services/playbackPerformanceTelemetry";
import {
  getSharedDecodeWorkerPool,
  type DecoderPriority,
  type IDecodeWorkerPool,
  type SubmitSlabItem,
  type TopicDecoderEvent,
  type TopicDecoderSession,
} from "@foxglove/studio-base/services/videoDecode";
import { VideoRun } from "@foxglove/studio-base/services/videoDiagnostics";
import { hasIntegerTime } from "@foxglove/studio-base/util/time";

import { CircularQueue, RollingNumberRing } from "./CircularQueue";
import {
  DecodedFrameCache,
  canCopyVideoFrameToPlanes,
  captureVideoFramePlanes,
} from "./DecodedFrameCache";
import { DecodedSlotRing, type CheckedOutFrame } from "./DecodedSlotRing";
import { computeEffectiveMaxSkewMs } from "./PresentationScheduler";
import { LOOKBACK_RANGE_READ_TIMEOUT_MS, LOOKBACK_RANGE_RETRY_DELAYS_MS } from "./seekRead";
import {
  closeVideoFrameSafe,
  type AcquireKeyframeSearchLockFn,
  type FullResSnapshotResult,
  type LiveVideoFrameTracker,
  type PausedFrameCloneResult,
  type SkewPolicy,
  type StreamVideoDecoderAdapter,
  type StreamVideoDecoderFactory,
  type SubscribeMessageRangeFn,
  type SyncCoordinatorConfig,
  type TopicPresentationSlot,
  type TrackDegradationLevel,
  type TrackRuntimeState,
} from "./types";

const log = Logger.getLogger(__filename);

const MAX_KNOWN_FRAMES = 512;
const MAX_FREQ_SAMPLES = 32;
const MAX_THROUGHPUT_SAMPLES = 24;
const THROUGHPUT_WINDOW_MS = 1_500;
const MAX_POST_SEEK_PENDING = 512;
const MAX_WARM_FORWARD_SEEK_DELTAS = 60;
const OPTIMISTIC_WARM_FORWARD_MAX_GAP_NS = 2_500_000_000n;
const LOCAL_BACKWARD_STEP_MAX_GAP_NS = 4_000_000_000n;
/** GPU-downscaled micro-ring width (640x360 RGBA ~0.88 MiB/frame; keeps 16x16 barcodes 100% CRC8 readable). */
const DEFAULT_MICRO_RING_RESIZE_WIDTH = 640;
/** Delay before upgrading a settled paused downscaled micro-ring preview to native full-res VideoFrame. */
const PAUSED_FULL_RES_SETTLE_MS = 150;
const BFRAME_DPB_LOOKAHEAD_ALLOWANCE_NS = 120_000_000n;
/** Fast 16ms Phase-2 settle debounce (0ms on pause/pointerup via flushExactPausedFrame). */
const SCRUB_SETTLE_DELAY_MS = 16;
/** Mandatory GOP-boundary auto-recovery probe interval so L3 never locks permanently to keyframes. */
const L3_RECOVERY_PROBE_INTERVAL_MS = 1_200;
const L2_RECOVERY_HYSTERESIS_MS = 1_000;
const L2_TO_L3_SUSTAINED_BACKLOG_MS = 600;
const B_FRAME_MAX_REORDER_DIP_NS = 1_000_000_000n;
/** Stop main-thread NAL scanning right after the first VCL slice header on packets > 512B (~700x faster). */
const MAIN_THREAD_SCAN_OPTIONS = { stopAtFirstVclOverBytes: 512 } as const;
/** Optional off-main-thread pre-scanned NAL metadata attached by source workers (`v2-data-mem`). */
const NAL_SCAN_META_SYMBOL = Symbol.for("honeybee.nalScanMeta");

type PreScannedNalMeta = {
  nalFlags?: number;
  isKeyframe: boolean;
  mayNeedRewrite?: boolean;
  isDisposable?: boolean;
  hasConfig?: boolean;
  hasBFrames?: boolean;
  format?: "h264" | "h265";
  byteLength?: number;
};

type PausedPreviewSlot = {
  frameSeq: number;
  receiveTimeNs: bigint;
  publishTimeNs: bigint;
  event: MessageEvent<CompressedVideo>;
  bitmap: ImageBitmap;
  logicalWidth: number;
  logicalHeight: number;
  isFullRes: boolean;
};

type RangeReadResolution = "success" | "cancelled" | "exception" | "timeout" | "unavailable";

type VideoInputEvent = MessageEvent<VideoFrameInfo["frame"]>;

type TrackChunkRecord = {
  frameSeq: number;
  event: MessageEvent<CompressedVideo>;
  receiveTimeNs: bigint;
  publishTimeNs: bigint;
  /** Receive-clock-aligned presentation timestamp (`publishTimeNs - ptsClockOffsetNs` when valid). */
  presentationTimeNs: bigint;
  hasValidPublishTime: boolean;
  format: "h264" | "h265";
  isKeyframe: boolean;
  mayNeedRewrite: boolean;
  nalFlags: number;
  gopId: number;
};

type InflightChunk = TrackChunkRecord & {
  epoch: number;
  retainOutput: boolean;
  submittedAtMs: number;
};

type ThroughputSample = {
  atMs: number;
  mediaMs: number;
  busyMs: number;
  framesDecoded: number;
};

type PausedRetainedFrame = {
  frame: VideoFrame;
  event: MessageEvent<CompressedVideo>;
  frameSeq: number;
  receiveTimeNs: bigint;
  publishTimeNs: bigint;
  onFrameClosed: () => void;
};

// Only an unavailable reader falls back to a per-topic subscription. A timed-out batch
// already spent its retry budget and must not fan out into another round of requests.
export type CoalescedRangeResult = MessageEvent[] | "timeout" | undefined;

export type CoalescedRangeRequestFn = (args: {
  topic: string;
  start: Time;
  end: Time;
  coordinatorEpoch: number;
}) => Promise<CoalescedRangeResult>;

export type TrackTargetEvaluation =
  | {
      ready: true;
      frameSeq?: number;
      unchanged?: boolean;
      status:
        | "ready"
        | "stale_source"
        | "no_frame_before_t"
        | "waiting_keyframe"
        | "decoder_recovering"
        | "error";
      event?: MessageEvent<CompressedVideo>;
      receiveTimeNs?: bigint;
      mediaTimeNs?: bigint;
      skewMs?: number;
      staleReason?: "source_gap" | "after_last_frame";
      streamEnded?: boolean;
      recoveringReason?: string;
      error?: string;
      isScrubPreview?: boolean;
    }
  | {
      ready: false;
      reason: "seek_recovering" | "source_behind" | "decoding";
      waitingFrameSeq?: number;
      submittedAtMs?: number;
      stallDurationMs: number;
    };

export type TrackCommitResult = {
  retainedSlots: Map<string, TopicPresentationSlot>;
  sharedImperativeSlot?: TopicPresentationSlot;
  imperativePanelIds: string[];
};

export type PreparedInstantSeek = {
  readonly visible: boolean;
  readonly expected?: MessageEvent<CompressedVideo>;
  readonly expectedRecvNs?: bigint;
  readonly normalized?: MessageEvent<CompressedVideo>;
  readonly info?: { isKeyframe: boolean; mayNeedRewrite: boolean; nalFlags?: number };
  readonly frame?: VideoFrame;
  readonly previewBitmap?: ImageBitmap;
  readonly logicalWidth?: number;
  readonly logicalHeight?: number;
  readonly isPreviewFullRes?: boolean;
  readonly onFrameClosed?: () => void;
  readonly usedDecodedCache: boolean;
  release(): void;
};

export type PreparedWarmForwardStep =
  | { readonly mode: "hidden"; release(): void }
  | { readonly mode: "unchanged"; release(): void }
  | { readonly mode: "instant"; readonly prepared: PreparedInstantSeek; release(): void }
  | {
      readonly mode: "warm-delta";
      readonly filtered: readonly MessageEvent<CompressedVideo>[];
      release(): void;
    };

export type TopicVideoTrackOptions = {
  topic: string;
  config: SyncCoordinatorConfig;
  tracker: LiveVideoFrameTracker;
  decodedFrameCache?: DecodedFrameCache;
  /** Initial per-track VideoGopCache byte cap partitioned from the global 32 MiB budget. */
  gopCacheMaxBytes?: number;
  initialCoordinatorEpoch?: number;
  diagnostics?: PlaybackDiagnostics;
  startTimeNs?: () => bigint | undefined;
  subscribeMessageRange?: SubscribeMessageRangeFn;
  requestCoalescedRange?: CoalescedRangeRequestFn;
  acquireKeyframeSearchLock?: AcquireKeyframeSearchLockFn;
  decoderFactory?: StreamVideoDecoderFactory;
  decodePool?: IDecodeWorkerPool;
  now?: () => number;
  preferReceiveTime?: () => boolean;
  onStateChange?: () => void;
};

/**
 * Refcounted per-topic video decode track owned by SyncPresentationCoordinator.
 *
 * Solely owns:
 * - Shared pooled `TopicDecoderSession` (binary slab `MessagePort`, 0 per-camera V8 isolate)
 *   or injectable legacy `StreamVideoDecoderAdapter` for unit tests
 * - Heap-aware `VideoGopCache` + persistent `KeyframeTimeIndex` (sync `cachedFrames()` parity)
 * - Strictly bounded `DecodedSlotRing` + single paused `#pausedFrame` (0 pinned GPU surfaces during playback)
 * - 4-Tier adaptive pre-decode pruning (Tier 0 visibility, Tier 1a disposable drop, Tier 1b dead GOP tail skip,
 *   Tier 2 B-frame reorder safety, Tier 3 HW-saturation keyframe-aligned fast-forward)
 * - Warm intra-GOP forward seek, coalesced multi-topic lookback, and two-phase coalesced scrubbing
 */
export class TopicVideoTrack {
  public readonly topic: string;

  private config: SyncCoordinatorConfig;
  private readonly tracker: LiveVideoFrameTracker;
  private readonly decodedFrameCache?: DecodedFrameCache;
  private readonly diagnostics?: PlaybackDiagnostics;
  private readonly startTimeNs?: () => bigint | undefined;
  private readonly subscribeMessageRange?: SubscribeMessageRangeFn;
  private readonly requestCoalescedRange?: CoalescedRangeRequestFn;
  private readonly decoderFactory?: StreamVideoDecoderFactory;
  private readonly decodePool?: IDecodeWorkerPool;
  private readonly now: () => number;
  private readonly preferReceiveTime?: () => boolean;
  private readonly onStateChange?: () => void;

  private readonly cache: VideoGopCache;
  private readonly ring: DecodedSlotRing;

  // Pooled worker session (production fast path) OR legacy StreamVideoDecoderAdapter (test path)
  private session: TopicDecoderSession | undefined;
  private decoder: StreamVideoDecoderAdapter | undefined;
  private port: MessagePort | undefined;
  private decoderReady = false;
  private decoderInitPromise: Promise<void> | undefined;

  private state: TrackRuntimeState = "IDLE";
  private coordinatorEpoch = 0;
  private trackEpoch = 0;
  private nextFrameSeq = 1;
  private currentGopId = 0;

  private readonly knownFrames = new CircularQueue<TrackChunkRecord>(64);
  private readonly knownBySeq = new Map<number, TrackChunkRecord>();
  private readonly pendingQueue = new CircularQueue<TrackChunkRecord>(64);
  private readonly inflight = new Map<number, InflightChunk>();
  private readonly nonRetainedSubmitted = new Set<number>();
  private readonly tier3SkippedSeqs = new Set<number>();
  private plannedTargetsNs: bigint[] = [];
  /** Extended 1.5–2.0s compressed-only virtual target timestamps for Tier-1b dead-GOP-tail pruning. */
  private pruningTargetsNs: bigint[] = [];

  // Visibility, priority, paused caching & per-track 4-level degradation controls
  private visible = true;
  private priority: DecoderPriority = "visible";
  private lastFormat: "h264" | "h265" = "h264";
  private pausedMode = true;
  private degradationLevel: TrackDegradationLevel = 1;
  private overloadStreak = 0;
  private l2OverloadStreak = 0;
  private l2BacklogStartMs: number | undefined;
  private collapsedThroughputStreak = 0;
  private pendingSwFallbackOnCollapse = false;
  private lastRecoveryProbeAtMs = 0;
  private isolatedLagging = false;
  private isolationReason: "source_behind" | "decoding" | undefined;
  private lastReportedDecodeQueueSize = 0;
  private lastDecodedAtMs = 0;
  private suspendedWhileHidden = false;
  private lastCheckedBrokerGen = -1;
  private pausedBackwardMicroRingActive = false;

  // Worker GOP tracking & fallback for zero-copy replayGop()
  private readonly workerCachedGopStarts = new Set<bigint>();
  private readonly anchorReceiveTimes = new Set<bigint>();
  /**
   * Verified exact seek-coverage intervals proven by completed `recoverSeek` / `onSeekBackfill`:
   * maps a proven frame's `receiveTimeNs` -> greatest `coveredTargetNs >= receiveTimeNs` for which
   * zero video messages exist in `(receiveTimeNs, coveredTargetNs]`. Lets `canInstantSeek()` hit
   * `DecodedFrameCache` in O(1) when `targetTimeNs` sits mid-slot past `VideoGopCache`'s last frame
   * (e.g. `106.016s` for frame at `106.000s`).
   */
  private readonly verifiedSeekCoverage = new Map<bigint, bigint>();
  private pendingReplayFallback:
    | {
        epoch: number;
        targetReceiveTimeNs: bigint;
        records: ReadonlyArray<{ record: TrackChunkRecord; retainOutput: boolean }>;
        cacheAllInGop: boolean;
        cacheCopyMinReceiveTimeNs?: bigint;
        cacheResizeWidth?: number;
        flushBFrames: boolean;
      }
    | undefined;
  private decoderDpbSkipped = false;
  private lastCacheHitSeekEpoch: number | undefined;
  private lastCacheHitSeekTargetNs: bigint | undefined;
  private lastSeekBaselineRecvNs: bigint | undefined;
  private mainThreadCopyInflight = 0;

  // Single retained paused frame (owned when !isPlaying; released immediately on play/discontinuity/dispose)
  private pausedFrame: PausedRetainedFrame | undefined;
  private pausedHydrationGen = 0;
  // Borrowed paused micro-ring ImageBitmap preview slot (0 extra VideoFrame surfaces; upgraded on settle!)
  private activePreviewSlot: PausedPreviewSlot | undefined;
  private fullResSettleTimer: ReturnType<typeof setTimeout> | undefined;

  // Warm intra-GOP forward seek tracking
  private warmGopKeyframeNs: bigint | undefined;
  private warmLastSubmittedReceiveNs: bigint | undefined;
  private warmChainIntact = false;
  private pendingWarmForwardSeek:
    | {
        gopKeyframeNs: bigint;
        afterReceiveNs: bigint;
        targetTimeNs: bigint;
        preservePausedFrame?: boolean;
        optimisticForward?: boolean;
      }
    | undefined;

  // Two-phase coalesced scrubbing settle timer
  private scrubSettleTimer: ReturnType<typeof setTimeout> | undefined;
  private scrubPendingRefinement:
    | {
        generation: number;
        coordinatorEpoch: number;
        targetNs: bigint;
        gopFrames: MessageEvent[];
        verifiedBackfillRecvNs?: bigint;
      }
    | undefined;

  private sourceWatermarkNs: bigint | undefined;
  private sourceExhausted = false;
  private needsKeyframe = true;
  private cacheNeedsKeyframe = false;
  private streamHasBFrames = false;
  private ptsReorderDetected = false;
  private ptsClockOffsetNs: bigint | undefined;
  private maxObservedPublishTimeNs: bigint | undefined;
  private lastObservedInputReceiveNs: bigint | undefined;
  private afterTimestampReset: MessageEvent<CompressedVideo>[] = [];
  private lastCommitted: TrackChunkRecord | undefined;
  private lastCompletedFrameSeq = 0;
  private lastProgressAtMs = 0;
  private busyStartAtMs: number | undefined;
  private lastCompletedMediaNs: bigint | undefined;

  private seekTargetNs: bigint | undefined;
  private seekGeneration = 0;
  private lookbackCancel: (() => void) | undefined;
  private releaseSeekPlaybackLock: (() => void) | undefined;
  private postSeekPendingChunks: MessageEvent<CompressedVideo>[] = [];

  private recoveringReason: string | undefined;
  private fatalError: string | undefined;
  private lastErrorFrame: MessageEvent<CompressedVideo> | undefined;

  private diagnosticRun = new VideoRun();
  private lastInspectedReceiveTimeNs: bigint | undefined;
  private lastObservedReceiveTimeNs: bigint | undefined;
  private readonly hevcPpsMap = new Map<number, number>();
  private readonly frameIntervalMsSamples = new RollingNumberRing(MAX_FREQ_SAMPLES);
  private readonly throughputSamples = new CircularQueue<ThroughputSample>(32);
  private readonly incompleteSources = new WeakMap<MessageEvent, MessageEvent<CompressedVideo>>();

  private disposed = false;

  public constructor(options: TopicVideoTrackOptions) {
    this.topic = options.topic;
    this.config = options.config;
    this.tracker = options.tracker;
    this.decodedFrameCache = options.decodedFrameCache;
    this.diagnostics = options.diagnostics;
    this.startTimeNs = options.startTimeNs;
    this.subscribeMessageRange = options.subscribeMessageRange;
    this.requestCoalescedRange = options.requestCoalescedRange;
    this.decoderFactory = options.decoderFactory;
    this.decodePool =
      options.decoderFactory == undefined
        ? (options.decodePool ?? getSharedDecodeWorkerPool())
        : undefined;
    this.now = options.now ?? (() => performance.now());
    this.preferReceiveTime = options.preferReceiveTime;
    this.onStateChange = options.onStateChange;
    this.cache = new VideoGopCache({
      maxBytes: options.gopCacheMaxBytes ?? computeVideoGopCacheMaxBytes(),
    });
    this.degradationLevel = options.config.highSpeedDecodePolicy === "strict" ? 0 : 1;
    this.ring = new DecodedSlotRing(this.config.lookaheadSlots, this.tracker, (evictedSeq) => {
      if (this.lastCommitted == undefined || evictedSeq > this.lastCommitted.frameSeq) {
        this.nonRetainedSubmitted.add(evictedSeq);
      }
    });
    this.coordinatorEpoch = options.initialCoordinatorEpoch ?? 0;
    this.lastProgressAtMs = this.now();
    this.initDecoder();
  }

  public getState(): TrackRuntimeState {
    return this.state;
  }

  public getRingSize(): number {
    return this.ring.getSize();
  }

  public setRingMaxSlots(maxSlots: number): void {
    this.ring.setMaxSlots(maxSlots);
  }

  public setGopCacheMaxBytes(maxBytes: number): void {
    this.cache.setMaxBytes(maxBytes);
  }

  public getGopCacheMaxBytes(): number {
    return this.cache.getMaxBytes();
  }

  public getDecodeQueueSize(): number {
    return this.inflight.size > 0 ? this.lastReportedDecodeQueueSize : 0;
  }

  public getLastDecodedAtMs(): number {
    return this.lastDecodedAtMs;
  }

  public getDecoderHangDeadlineMs(): number | undefined {
    return this.inflight.size > 0
      ? this.lastProgressAtMs + this.config.hardDecoderHangMs
      : undefined;
  }

  public getInflightCount(): number {
    return this.inflight.size;
  }

  public getLastCommittedEvent(): MessageEvent<CompressedVideo> | undefined {
    return this.lastCommitted?.event;
  }

  public getLastCommittedFrameSeq(): number | undefined {
    return this.lastCommitted?.frameSeq;
  }

  public getLastCommittedReceiveTimeNs(): bigint | undefined {
    return this.lastCommitted?.receiveTimeNs;
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public hasBFrames(): boolean {
    return this.streamHasBFrames;
  }

  public updateConfig(config: SyncCoordinatorConfig): void {
    this.config = config;
    this.ring.setMaxSlots(config.lookaheadSlots);
    if (config.highSpeedDecodePolicy === "strict") {
      this.setDegradationLevel(0, this.now());
    } else if (this.degradationLevel === 0) {
      this.degradationLevel = 1;
    }
  }

  public setPausedMode(mode: "paused" | "playing"): void {
    this.pausedMode = mode === "paused";
    if (this.pausedMode) {
      this.resetDegradation();
      this.isolatedLagging = false;
      this.isolationReason = undefined;
    } else {
      // Entering playback: immediately drop any paused micro-ring preview & settle timer!
      // Playback uses 0 MiB DecodedFrameCache and 0 VideoFrame.copyTo() calls.
      this.pausedBackwardMicroRingActive = false;
      this.clearActivePreviewSlot();
    }
  }

  public getDegradationLevel(): TrackDegradationLevel {
    return this.degradationLevel;
  }

  public isIsolatedLagging(): boolean {
    return this.isolatedLagging;
  }

  public getIsolationReason(): "source_behind" | "decoding" | undefined {
    return this.isolatedLagging ? this.isolationReason : undefined;
  }

  public setIsolatedLagging(
    mode: "isolated" | "normal",
    reason?: "source_behind" | "decoding",
  ): void {
    const isolated = mode === "isolated";
    const nextReason = isolated ? (reason ?? "decoding") : undefined;
    if (this.isolatedLagging === isolated && this.isolationReason === nextReason) {
      return;
    }
    this.isolatedLagging = isolated;
    this.isolationReason = nextReason;
  }

  public hasPendingScrubRefinement(): boolean {
    return this.scrubPendingRefinement != undefined;
  }

  public resetDegradation(): void {
    const baseLevel: TrackDegradationLevel = this.config.highSpeedDecodePolicy === "strict" ? 0 : 1;
    this.setDegradationLevel(baseLevel, this.now());
    this.overloadStreak = 0;
    this.l2OverloadStreak = 0;
    this.l2BacklogStartMs = undefined;
    this.pendingSwFallbackOnCollapse = false;
  }

  /**
   * Per-track 4-level adaptive degradation with mandatory GOP-boundary auto-recovery.
   *
   * Low-spec Windows iGPU smoothness hierarchy:
   * - Prefer smooth synchronized group EWMA `effectiveSpeed` reduction over choppy L2<->L3
   *   keyframe slideshows at 3x–5x.
   * - Reserve L3 keyframe-only STRICTLY as a last-resort escape for ultra-high speeds (`>= 8x`),
   *   single isolated slow-camera catch-up (`>= 4x`), or extreme sub-realtime collapse
   *   (`effectiveSpeed < 0.5 && effectiveSpeed < 0.25 * targetSpeed`), ALWAYS with mandatory
   *   1.2s GOP-boundary auto-recovery probes.
   * - Detect silent Windows MediaFoundation SW fallback via sustained throughput collapse and
   *   report to HardwareDecoderBroker so it stops oversubscribing DXVA.
   */
  public evaluateDegradationAndRecovery(args: {
    nowMs: number;
    targetSpeed: number;
    effectiveSpeed?: number;
    isPlaying: boolean;
    hadTrackStall: boolean;
    degradedByThroughput: boolean;
  }): void {
    const { nowMs, targetSpeed, effectiveSpeed, isPlaying, hadTrackStall, degradedByThroughput } =
      args;
    if (
      !isPlaying ||
      !this.visible ||
      this.config.highSpeedDecodePolicy === "strict" ||
      targetSpeed < 3
    ) {
      this.collapsedThroughputStreak = 0;
      this.resetDegradation();
      return;
    }

    const ratio = this.getDecodeThroughputRatio(nowMs);
    const sourceHz = this.getEstimatedFrequencyHz() ?? 30;
    const measuredFps = this.getMeasuredDecodeFps(nowMs);
    const currentEffectiveSpeed = effectiveSpeed ?? targetSpeed;
    const requiredFps = sourceHz * targetSpeed;
    const trackBudgetExceeded =
      measuredFps != undefined && measuredFps > 0 && requiredFps > 1.5 * measuredFps;
    const trackThroughputUnsustainable = ratio == undefined || ratio < targetSpeed * 0.85;
    const severeThroughputDeficit =
      (ratio != undefined && ratio < targetSpeed * 0.55) ||
      (measuredFps != undefined && measuredFps > 0 && requiredFps > 2.2 * measuredFps);

    // Track catastrophic DXVA -> SW throughput collapse on Windows MediaFoundation (< 8 fps).
    // Always defer broker HW lease release + worker SW recreation to the next clean idle IDR
    // boundary in pumpToWorker() so mid-GOP long-GOP playback NEVER freezes waiting for a keyframe!
    if (
      !this.streamHasBFrames &&
      hadTrackStall &&
      measuredFps != undefined &&
      measuredFps > 0 &&
      measuredFps < Math.min(8, sourceHz * 0.25)
    ) {
      this.collapsedThroughputStreak++;
      if (this.collapsedThroughputStreak >= 3) {
        this.collapsedThroughputStreak = 0;
        if (this.session != undefined && this.decodePool != undefined) {
          this.pendingSwFallbackOnCollapse = true;
        }
      }
    } else if (measuredFps != undefined && measuredFps >= sourceHz * 0.8) {
      this.collapsedThroughputStreak = 0;
      this.pendingSwFallbackOnCollapse = false;
    }

    // Reserve L3 keyframe-only strictly for ultra-high speeds (>= 8x), single isolated slow camera
    // catch-up (>= 4x), or extreme sub-realtime collapse (< 0.5x & < 25% targetSpeed).
    // At 3x-5x under low-spec SW decode (e.g. smooth 1.0x-2.5x EWMA), NEVER drop into a choppy L3 slideshow!
    const allowL3Escape =
      targetSpeed >= 8 ||
      (currentEffectiveSpeed < 0.5 && currentEffectiveSpeed < targetSpeed * 0.25) ||
      (this.isolatedLagging && targetSpeed >= 4);

    // 1. Mandatory auto-recovery probes (ZERO permanent keyframe lock!).
    if (this.degradationLevel === 3) {
      if (!allowL3Escape) {
        this.setDegradationLevel(2, nowMs);
        return;
      }
      if (
        nowMs - this.lastRecoveryProbeAtMs >= L3_RECOVERY_PROBE_INTERVAL_MS &&
        this.inflight.size <= 1
      ) {
        // Probe step-down L3 -> L2 so the track resumes P-frame decoding cleanly at next GOP.
        this.setDegradationLevel(2, nowMs);
        this.overloadStreak = 0;
        this.l2OverloadStreak = 0;
        this.l2BacklogStartMs = undefined;
        return;
      }
    } else if (this.degradationLevel === 2) {
      if (
        nowMs - this.lastRecoveryProbeAtMs >= L2_RECOVERY_HYSTERESIS_MS &&
        !hadTrackStall &&
        !trackBudgetExceeded &&
        (ratio == undefined || ratio >= currentEffectiveSpeed * 0.85)
      ) {
        // Clean recovery L2 -> L1 (full exact P-frame decode).
        this.setDegradationLevel(1, nowMs);
        this.overloadStreak = 0;
        this.l2OverloadStreak = 0;
        this.l2BacklogStartMs = undefined;
        return;
      }
    }

    // 2. Per-track overload escalation (on B-frame streams, only escalate when EWMA degraded).
    const trackOverloaded =
      (degradedByThroughput && (hadTrackStall || trackThroughputUnsustainable)) ||
      (!this.streamHasBFrames &&
        hadTrackStall &&
        trackBudgetExceeded &&
        trackThroughputUnsustainable);

    if (trackOverloaded) {
      this.overloadStreak++;
      if (this.degradationLevel < 2 && this.overloadStreak >= 2) {
        if (allowL3Escape && severeThroughputDeficit) {
          this.setDegradationLevel(3, nowMs);
        } else {
          this.setDegradationLevel(2, nowMs);
          this.l2BacklogStartMs = nowMs;
        }
      } else if (this.degradationLevel === 2 && allowL3Escape) {
        this.l2OverloadStreak++;
        this.l2BacklogStartMs ??= nowMs;
        if (
          nowMs - this.l2BacklogStartMs >= L2_TO_L3_SUSTAINED_BACKLOG_MS ||
          (severeThroughputDeficit && this.l2OverloadStreak >= 2)
        ) {
          this.setDegradationLevel(3, nowMs);
        }
      }
    } else if (!hadTrackStall && !trackBudgetExceeded) {
      this.overloadStreak = 0;
      this.l2OverloadStreak = 0;
      this.l2BacklogStartMs = undefined;
    }
  }

  /**
   * Tier-0 visibility & broker priority control.
   * When `visible` transitions `true -> false`, suspends decode submission AND immediately closes
   * the underlying HW decoder + releases the broker HW lease so visible SW cameras can promote to HW!
   * Returns true if this track transitioned from suspended-hidden back to visible and needs catch-up.
   */
  public setVisibilityAndPriority(opts: { visible: boolean; priority: DecoderPriority }): boolean {
    const { visible, priority } = opts;
    const wasVisible = this.visible;
    this.visible = visible;
    this.priority = priority;
    this.decodePool?.broker.updatePriority(this.topic, priority);

    if (!visible) {
      if (wasVisible) {
        // Release any retained paused full-res VideoFrame / preview bitmap / stale replay state immediately!
        this.releasePausedFrame();
        this.clearActivePreviewSlot();
        this.pendingReplayFallback = undefined;
        this.decoderDpbSkipped = false;
        this.pendingSwFallbackOnCollapse = false;
        this.isolatedLagging = false;
        this.isolationReason = undefined;
        this.lastReportedDecodeQueueSize = 0;
        if (this.session != undefined && this.decodePool != undefined) {
          // Immediately drop live HW decoder + release DXVA lease so visible cameras can promote cleanly.
          this.trackEpoch++;
          this.ring.clear();
          this.inflight.clear();
          this.busyStartAtMs = undefined;
          this.needsKeyframe = true;
          this.warmGopKeyframeNs = undefined;
          this.warmLastSubmittedReceiveNs = undefined;
          this.warmChainIntact = false;
          this.suspendedWhileHidden = true;
          this.session.recreateDecoder(this.trackEpoch, "prefer-software");
          this.decodePool.broker.releaseHardwareLease?.(this.topic);
        }
      }
      this.trimPendingWhileHidden();
      return false;
    }

    if (!wasVisible) {
      const needsCatchup = this.suspendedWhileHidden;
      this.suspendedWhileHidden = false;
      this.pumpToWorker();
      return needsCatchup;
    }
    return false;
  }

  /** Enable or disable Tier-3 Keyframe-Aligned Fast-Forward (legacy helper mapped to L3/L1). */
  public setSaturatedFastForward(mode: "enabled" | "disabled"): void {
    const nowMs = this.now();
    if (mode === "enabled" && this.config.highSpeedDecodePolicy !== "strict") {
      this.setDegradationLevel(3, nowMs);
    } else if (this.degradationLevel === 3) {
      this.setDegradationLevel(this.config.highSpeedDecodePolicy === "strict" ? 0 : 1, nowMs);
    }
  }

  private setDegradationLevel(level: TrackDegradationLevel, nowMs: number): void {
    const effective: TrackDegradationLevel =
      this.config.highSpeedDecodePolicy === "strict" ? 0 : level;
    if (this.degradationLevel === effective) {
      return;
    }
    const wasL3 = this.degradationLevel === 3;
    this.degradationLevel = effective;
    this.lastRecoveryProbeAtMs = nowMs;
    if (wasL3 && effective < 3 && this.tier3SkippedSeqs.size > 0) {
      // Promote any Tier-3 skipped frames into normal non-retained tracking so recovery/pause
      // snaps immediately to exact frames via warm GOP replay!
      for (const seq of this.tier3SkippedSeqs) {
        this.nonRetainedSubmitted.add(seq);
      }
      this.tier3SkippedSeqs.clear();
      this.warmChainIntact = false;
      this.decoderDpbSkipped = true;
    }
  }

  /** Retain the single paused full-resolution VideoFrame for synchronous Download PNG / Segmentation. */
  public retainPausedFrame(slot: TopicPresentationSlot): void {
    if ((slot.status !== "ready" && slot.status !== "stale_source") || slot.frame == undefined) {
      return;
    }
    if (this.disposed) {
      closeVideoFrameSafe(slot.frame);
      slot.onFrameClosed?.();
      return;
    }
    this.releasePausedFrame();
    this.pausedFrame = {
      frame: slot.frame,
      event: slot.event,
      frameSeq: slot.frameSeq,
      receiveTimeNs: slot.receiveTimeNs,
      publishTimeNs: slot.mediaTimeNs,
      onFrameClosed: slot.onFrameClosed ?? (() => {}),
    };
  }

  /** Immediately release the single paused VideoFrame (called on resume, discontinuity, or dispose). */
  public releasePausedFrame(): void {
    this.pausedHydrationGen++;
    const paused = this.pausedFrame;
    if (paused == undefined) {
      return;
    }
    this.pausedFrame = undefined;
    closeVideoFrameSafe(paused.frame);
    paused.onFrameClosed();
  }

  /**
   * Populate `#pausedFrame` on normal Play -> Pause so synchronous `clonePausedFrame()`
   * (Segmentation `encodeImageUrl` / Download PNG) and paused late-join / tab-reveal work
   * without triggering full seek resets.
   */
  public hydratePausedFrame(pausedAtTimeNs?: bigint, onSnapshotReady?: () => void): void {
    if (this.disposed || this.pausedFrame != undefined) {
      return;
    }
    const record =
      this.lastCommitted ??
      (pausedAtTimeNs != undefined ? this.findLatestKnownAtOrBefore(pausedAtTimeNs) : undefined);
    if (record == undefined) {
      return;
    }

    if (this.ring.hasFrameSeq(record.frameSeq)) {
      const checkedOut = this.ring.checkout(record.frameSeq, "clone");
      if (checkedOut != undefined) {
        this.pausedHydrationGen++;
        this.pausedFrame = {
          frame: checkedOut.frame,
          event: record.event,
          frameSeq: record.frameSeq,
          receiveTimeNs: record.receiveTimeNs,
          publishTimeNs: record.publishTimeNs,
          onFrameClosed: checkedOut.onFrameClosed,
        };
        return;
      }
    }

    // O(1) paused micro-ring hit ONLY if cached entry is native full-resolution (never downgrade pausedFrame!).
    if (this.decodedFrameCache?.hasFullRes(this.topic, record.receiveTimeNs) === true) {
      const fromDecodedCache = this.decodedFrameCache.checkout(this.topic, record.receiveTimeNs);
      if (fromDecodedCache != undefined) {
        this.diagnostics?.recordDecodedFrameCacheHit(1);
        this.pausedHydrationGen++;
        this.pausedFrame = {
          frame: fromDecodedCache.frame,
          event: record.event,
          frameSeq: record.frameSeq,
          receiveTimeNs: record.receiveTimeNs,
          publishTimeNs: record.publishTimeNs,
          onFrameClosed: fromDecodedCache.onFrameClosed,
        };
        return;
      }
    }

    if (this.session == undefined) {
      return;
    }
    const expectedEpoch = this.trackEpoch;
    const hydrationGen = ++this.pausedHydrationGen;
    void this.session
      .decodeSnapshot(expectedEpoch, record.receiveTimeNs, "exact")
      .then((frame) => {
        if (frame == undefined) {
          return;
        }
        if (
          this.disposed ||
          this.trackEpoch !== expectedEpoch ||
          this.pausedHydrationGen !== hydrationGen ||
          this.pausedFrame != undefined
        ) {
          closeVideoFrameSafe(frame);
          return;
        }
        this.tracker.acquired();
        this.pausedFrame = {
          frame,
          event: record.event,
          frameSeq: record.frameSeq,
          receiveTimeNs: record.receiveTimeNs,
          publishTimeNs: record.publishTimeNs,
          onFrameClosed: this.makeOnceCloseCallback(),
        };
        onSnapshotReady?.();
        this.onStateChange?.();
      })
      .catch(() => undefined);
  }

  /**
   * Synchronously execute any pending rapid-scrub Phase-2 delta refinement (e.g. when Play is
   * clicked within the 60ms settle window) so deltas `1..N-1` are submitted before frames `> targetNs`.
   */
  public flushPendingScrubRefinement(): void {
    this.rapidScrubActive = false;
    if (this.scrubPendingRefinement != undefined) {
      this.executePendingScrubRefinement();
    }
  }

  /** Synchronously clone the retained paused VideoFrame (for paused Segmentation / Download PNG). */
  public clonePausedFrame(): PausedFrameCloneResult | undefined {
    const paused = this.pausedFrame;
    if (this.disposed || paused == undefined) {
      return undefined;
    }
    try {
      const cloned = paused.frame.clone();
      this.tracker.acquired();
      return {
        frame: cloned,
        event: paused.event,
        onFrameClosed: this.makeOnceCloseCallback(),
      };
    } catch {
      return undefined;
    }
  }

  /** Async full-resolution snapshot (from paused frame, ring, or worker GOP slab ring). */
  public async requestFullResSnapshot(
    receiveTimeNs?: bigint,
  ): Promise<FullResSnapshotResult | undefined> {
    if (this.disposed) {
      return undefined;
    }
    const pausedClone = this.clonePausedFrame();
    if (
      pausedClone != undefined &&
      (receiveTimeNs == undefined || this.pausedFrame?.receiveTimeNs === receiveTimeNs)
    ) {
      return pausedClone;
    }
    if (pausedClone != undefined) {
      closeVideoFrameSafe(pausedClone.frame);
      pausedClone.onFrameClosed();
    }

    // Check DecodedSlotRing before asking the worker.
    const targetSeq =
      receiveTimeNs != undefined
        ? this.findLatestKnownAtOrBefore(receiveTimeNs)?.frameSeq
        : this.ring.latestFrameSeq();
    if (targetSeq != undefined && this.ring.hasFrameSeq(targetSeq)) {
      const checkedOut = this.ring.checkout(targetSeq, "clone");
      if (checkedOut != undefined) {
        return {
          frame: checkedOut.frame,
          event: checkedOut.event,
          onFrameClosed: checkedOut.onFrameClosed,
        };
      }
    }

    // Check paused micro-ring ONLY when cached entry is native full-resolution (for PNG export / Segmentation).
    const lookupNs = receiveTimeNs ?? this.lastCommitted?.receiveTimeNs;
    if (
      lookupNs != undefined &&
      this.decodedFrameCache?.hasFullRes(this.topic, lookupNs) === true
    ) {
      const exactHit = this.decodedFrameCache.checkout(this.topic, lookupNs);
      if (exactHit != undefined) {
        const record = this.findLatestKnownAtOrBefore(lookupNs) ?? this.lastCommitted;
        this.diagnostics?.recordDecodedFrameCacheHit(1);
        return {
          frame: exactHit.frame,
          event: record?.event,
          onFrameClosed: exactHit.onFrameClosed,
        };
      }
    }

    if (this.session == undefined) {
      return undefined;
    }
    const targetNs = receiveTimeNs ?? this.lastCommitted?.receiveTimeNs;
    if (targetNs == undefined) {
      return undefined;
    }
    const record = this.findLatestKnownAtOrBefore(targetNs) ?? this.lastCommitted;
    if (record == undefined || record.receiveTimeNs > targetNs) {
      return undefined;
    }
    const frame = await this.session.decodeSnapshot(this.trackEpoch, record.receiveTimeNs, "exact");
    if (frame == undefined) {
      return undefined;
    }
    // #disposed can mutate while decodeSnapshot is awaiting the worker.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (this.disposed) {
      closeVideoFrameSafe(frame);
      return undefined;
    }
    this.tracker.acquired();
    return {
      frame,
      event: record.event,
      onFrameClosed: this.makeOnceCloseCallback(),
    };
  }

  /** Flush worker-side batched diagnostics immediately (called on pause/seek/snapshot). */
  public flushDiagnostics(): void {
    this.session?.flushDiagnostics();
  }

  /** Cached GOP frames for segmentation and diagnostics inspection (synchronous, receive-ordered). */
  public cachedFrames(): MessageEvent[] {
    return this.cache.framesForTopic(this.topic);
  }

  /** Estimated topic publishing rate in Hz (O(1) cached median). */
  public getEstimatedFrequencyHz(): number | undefined {
    const medianMs = this.frameIntervalMsSamples.median();
    if (medianMs == undefined || !Number.isFinite(medianMs) || medianMs <= 0) {
      return undefined;
    }
    return 1000 / medianMs;
  }

  public getEffectiveMaxSkewMs(): number {
    return computeEffectiveMaxSkewMs(this.config.baseMaxSkewMs, this.getEstimatedFrequencyHz());
  }

  /** Sustained hardware decode throughput ratio (decoded media ms / active busy decode ms). */
  public getDecodeThroughputRatio(nowMs = this.now()): number | undefined {
    const cutoff = nowMs - THROUGHPUT_WINDOW_MS;
    let totalMediaMs = 0;
    let totalBusyMs = 0;
    let count = 0;
    for (const sample of this.throughputSamples) {
      if (sample.atMs >= cutoff) {
        totalMediaMs += sample.mediaMs;
        totalBusyMs += sample.busyMs;
        count++;
      }
    }
    if (count < 2 || totalMediaMs <= 0 || totalBusyMs <= 0) {
      return undefined;
    }
    return totalMediaMs / totalBusyMs;
  }

  /** Measured per-track decode rate in decoded frames/sec over the recent busy window. */
  public getMeasuredDecodeFps(nowMs = this.now()): number | undefined {
    const cutoff = nowMs - THROUGHPUT_WINDOW_MS;
    let totalFrames = 0;
    let totalBusyMs = 0;
    let count = 0;
    for (const sample of this.throughputSamples) {
      if (sample.atMs >= cutoff) {
        totalFrames += sample.framesDecoded;
        totalBusyMs += sample.busyMs;
        count++;
      }
    }
    if (count < 2 || totalFrames <= 0 || totalBusyMs <= 0) {
      return undefined;
    }
    return (totalFrames * 1000) / totalBusyMs;
  }

  /** Returns true if an intermediate frame in (afterNs, upToNs] was submitted without output retention or skipped. */
  public hasNonRetainedFrameInRange(afterNs: bigint, upToNs: bigint): boolean {
    for (const record of this.knownFrames) {
      if (
        record.receiveTimeNs > afterNs &&
        record.receiveTimeNs <= upToNs &&
        (this.nonRetainedSubmitted.has(record.frameSeq) ||
          this.tier3SkippedSeqs.has(record.frameSeq)) &&
        !this.ring.hasFrameSeq(record.frameSeq)
      ) {
        return true;
      }
    }
    return false;
  }

  /** Number of upcoming planned targets currently satisfied by DecodedSlotRing or already committed. */
  public countReadyPlannedSlots(plannedTargetsNs: readonly bigint[]): number {
    if (!this.visible) {
      return plannedTargetsNs.length;
    }
    let count = 0;
    const resetAt = this.afterTimestampReset[0]?.receiveTime;
    const resetNs = resetAt == undefined ? undefined : toNanoSec(resetAt);
    for (const targetNs of plannedTargetsNs) {
      if (resetNs != undefined && targetNs >= resetNs) {
        continue;
      }
      const sourceReached =
        this.sourceExhausted ||
        (this.sourceWatermarkNs != undefined && this.sourceWatermarkNs >= targetNs);
      if (!sourceReached) {
        continue;
      }
      const latest = this.findLatestKnownAtOrBefore(targetNs);
      if (latest == undefined) {
        count++;
        continue;
      }
      if (
        this.ring.hasFrameSeq(latest.frameSeq) ||
        this.lastCommitted?.frameSeq === latest.frameSeq
      ) {
        count++;
      } else if (this.degradationLevel === 3 && this.tier3SkippedSeqs.has(latest.frameSeq)) {
        const keyFallback = this.findReadyKeyframeAtOrBefore(targetNs);
        if (keyFallback != undefined) {
          count++;
        }
      }
    }
    return count;
  }

  public setPlannedTargets(
    targetsNs: readonly bigint[],
    virtualPruningTargetsNs?: readonly bigint[],
  ): void {
    if (this.disposed) {
      return;
    }
    this.plannedTargetsNs = [...targetsNs];
    this.pruningTargetsNs =
      virtualPruningTargetsNs != undefined && virtualPruningTargetsNs.length >= targetsNs.length
        ? [...virtualPruningTargetsNs]
        : [...targetsNs];
    this.pumpToWorker();
  }

  // A paused editor seeks by recording timestamp. Keep the PTS detection and
  // decoder ordering intact so normal playback can resume in presentation order.
  private usePresentationTime(): boolean {
    return this.ptsReorderDetected && !(this.pausedMode && this.preferReceiveTime?.() === true);
  }

  /**
   * Select the target-winning frame from a cached GOP prefix `<= targetTimeNs`.
   * On normal DTS==PTS streams this is O(1) (`cachedGop.at(-1)`). On PTS-reordered B-frame
   * streams, selects the frame with greatest receive-clock-aligned `presentationTimeNs <= targetTimeNs`.
   */
  private selectExpectedFromCachedGop(
    cachedGop: readonly MessageEvent[],
    targetTimeNs: bigint,
  ): MessageEvent<CompressedVideo> | undefined {
    if (cachedGop.length === 0) {
      return undefined;
    }
    if (!this.usePresentationTime()) {
      return cachedGop[cachedGop.length - 1] as MessageEvent<CompressedVideo>;
    }
    let best: MessageEvent<CompressedVideo> | undefined;
    let bestPresNs: bigint | undefined;
    for (const rawMsg of cachedGop) {
      const msg = rawMsg as MessageEvent<CompressedVideo>;
      const recvNs = toNanoSec(msg.receiveTime);
      if (recvNs > targetTimeNs) {
        break;
      }
      const hasValidPub = hasIntegerTime((msg.message as Partial<CompressedVideo>).timestamp);
      const pubNs = hasValidPub ? toNanoSec(msg.message.timestamp) : recvNs;
      const info = this.cache.getFrameInfo(msg);
      const presNs = this.computePresentationTimeNs({
        receiveTimeNs: recvNs,
        publishTimeNs: pubNs,
        hasValidPublishTime: hasValidPub,
        isKeyframe: info?.isKeyframe === true,
      });
      if (presNs <= targetTimeNs && (bestPresNs == undefined || presNs >= bestPresNs)) {
        bestPresNs = presNs;
        best = msg;
      }
    }
    return best;
  }

  /**
   * Resolve the expected target frame for an O(1) instant seek at `targetTimeNs`:
   * 1. First checks continuous `VideoGopCache` coverage (`framesForReceiveTime(targetTimeNs)`).
   * 2. If `targetTimeNs` sits mid-slot past a cached GOP's tail frame (e.g. `106.016s` for a frame
   *    at `106.000s`), checks `verifiedSeekCoverage` where a prior completed exact backfill already
   *    proved zero frames exist in `(recvNs, coveredTargetNs]` AND the compressed GOP ending at
   *    `recvNs` is still resident in `VideoGopCache` (guaranteeing lossless resume warmup!).
   */
  private resolveInstantSeekExpected(
    targetTimeNs: bigint,
  ): MessageEvent<CompressedVideo> | undefined {
    const cachedGop = this.cache.framesForReceiveTime(this.topic, fromNanoSec(targetTimeNs));
    if (cachedGop != undefined) {
      return this.selectExpectedFromCachedGop(cachedGop, targetTimeNs);
    }
    if (this.ptsReorderDetected || this.verifiedSeekCoverage.size === 0) {
      return undefined;
    }
    let bestRecvNs: bigint | undefined;
    let bestEvent: MessageEvent<CompressedVideo> | undefined;
    for (const [recvNs, coveredTargetNs] of this.verifiedSeekCoverage) {
      if (
        recvNs <= targetTimeNs &&
        targetTimeNs <= coveredTargetNs &&
        (bestRecvNs == undefined || recvNs > bestRecvNs)
      ) {
        // Keep only timestamps here. An event can pin an entire batch after GOP eviction.
        const gop = this.cache.framesForReceiveTime(this.topic, fromNanoSec(recvNs));
        const tail = gop?.at(-1);
        if (tail != undefined && toNanoSec(tail.receiveTime) === recvNs) {
          bestRecvNs = recvNs;
          bestEvent = tail as MessageEvent<CompressedVideo>;
        }
      }
    }
    return bestEvent;
  }

  /**
   * Returns true iff this track can satisfy `targetTimeNs` immediately in O(1) with ZERO decode
   * calls and ZERO network reads, backed by verified continuous GOP coverage in `VideoGopCache`
   * plus a ready surface in `DecodedFrameCache`, `DecodedSlotRing`, or `pausedFrame`.
   */
  public canInstantSeek(targetTimeNs: bigint): boolean {
    if (this.disposed || !this.visible) {
      return true;
    }
    const expected = this.resolveInstantSeekExpected(targetTimeNs);
    if (expected == undefined) {
      return false;
    }
    const expectedRecvNs = toNanoSec(expected.receiveTime);
    if (this.decodedFrameCache?.has(this.topic, expectedRecvNs) === true) {
      return true;
    }
    if (this.ring.findByReceiveTimeNs(expectedRecvNs) != undefined) {
      return true;
    }
    if (this.pausedFrame?.receiveTimeNs === expectedRecvNs) {
      return true;
    }
    return false;
  }

  /**
   * Pure pre-checkout phase for atomic multi-camera `tryInstantSeek()`: checks out the target
   * `VideoFrame` WITHOUT mutating track state. Call `release()` to roll back if any peer track
   * misses, or `commitPreparedInstantSeek()` once all visible tracks succeed.
   */
  public prepareInstantSeek(targetTimeNs: bigint): PreparedInstantSeek | undefined {
    if (this.disposed) {
      return undefined;
    }
    if (!this.visible) {
      return {
        visible: false,
        usedDecodedCache: false,
        release: () => {},
      };
    }
    const expected = this.resolveInstantSeekExpected(targetTimeNs);
    if (expected == undefined) {
      return undefined;
    }
    const expectedRecvNs = toNanoSec(expected.receiveTime);
    const normalized = normalizeCompressedVideoEvent(normalizeInputEvent(expected));
    const info = this.cache.getFrameInfo(expected) ?? this.fastParseFrame(normalized);

    const previewCheckout = this.pausedMode
      ? this.decodedFrameCache?.checkoutPreview(this.topic, expectedRecvNs)
      : undefined;
    let checkedOutFrame: VideoFrame | undefined;
    let checkedOutOnClose: (() => void) | undefined;
    let previewBitmap: ImageBitmap | undefined;
    let logicalWidth: number | undefined;
    let logicalHeight: number | undefined;
    let isPreviewFullRes: boolean | undefined;
    let usedDecodedCache = false;

    if (previewCheckout != undefined) {
      usedDecodedCache = true;
      if (previewCheckout.kind === "bitmap") {
        previewBitmap = previewCheckout.bitmap;
        logicalWidth = previewCheckout.logicalWidth;
        logicalHeight = previewCheckout.logicalHeight;
        isPreviewFullRes = previewCheckout.isFullRes;
      } else {
        checkedOutFrame = previewCheckout.frame;
        checkedOutOnClose = previewCheckout.onFrameClosed;
      }
    } else if (this.pausedFrame?.receiveTimeNs === expectedRecvNs) {
      const cloned = this.clonePausedFrame();
      if (cloned != undefined) {
        checkedOutFrame = cloned.frame;
        checkedOutOnClose = cloned.onFrameClosed;
      }
    } else {
      const inRing = this.ring.findByReceiveTimeNs(expectedRecvNs);
      if (inRing != undefined) {
        const cloned = this.ring.checkout(inRing.frameSeq, "clone");
        if (cloned != undefined) {
          checkedOutFrame = cloned.frame;
          checkedOutOnClose = cloned.onFrameClosed;
        }
      }
    }

    if (checkedOutFrame == undefined && previewBitmap == undefined) {
      return undefined;
    }

    let released = false;
    return {
      visible: true,
      expected,
      expectedRecvNs,
      normalized,
      info,
      frame: checkedOutFrame,
      previewBitmap,
      logicalWidth,
      logicalHeight,
      isPreviewFullRes,
      onFrameClosed: checkedOutOnClose,
      usedDecodedCache,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        if (checkedOutFrame != undefined) {
          closeVideoFrameSafe(checkedOutFrame);
          checkedOutOnClose?.();
        }
      },
    };
  }

  /**
   * Commit a previously prepared instant seek without failing (cannot throw or miss).
   */
  public commitPreparedInstantSeek(
    coordinatorEpoch: number,
    targetTimeNs: bigint,
    prepared: PreparedInstantSeek,
  ): void {
    if (this.disposed) {
      prepared.release();
      return;
    }
    if (!prepared.visible) {
      this.coordinatorEpoch = coordinatorEpoch;
      return;
    }
    const expected = prepared.expected!;
    const expectedRecvNs = prepared.expectedRecvNs!;
    const normalized = prepared.normalized!;
    const info = prepared.info;
    const checkedOutFrame = prepared.frame;
    const previewBitmap = prepared.previewBitmap;
    const usedDecodedCache = prepared.usedDecodedCache;

    // Advance active GOP range in VideoGopCache using `expectedRecvNs` (not mid-slot `targetTimeNs`)
    // so the cached range activates cleanly even when `targetTimeNs > expectedRecvNs`!
    this.cache.seekAndReturnFramesForReceiveTime(this.topic, fromNanoSec(expectedRecvNs));

    this.clearScrubSettleTimer();
    this.clearActivePreviewSlot();
    this.cancelActiveLookback();
    this.releaseSeekLock();
    this.coordinatorEpoch = coordinatorEpoch;
    this.seekGeneration++;
    this.seekTargetNs = undefined;
    this.pendingWarmForwardSeek = undefined;
    this.pendingReplayFallback = undefined;
    this.plannedTargetsNs = [];
    this.pruningTargetsNs = [];
    this.postSeekPendingChunks = [];
    this.clearPendingQueueAndTrimKnown();
    this.afterTimestampReset = [];
    this.rapidScrubActive = false;
    this.isolatedLagging = false;
    this.isolationReason = undefined;
    this.releasePausedFrame();
    this.ring.clear();
    this.knownFrames.clear();
    this.knownBySeq.clear();
    this.nonRetainedSubmitted.clear();
    this.tier3SkippedSeqs.clear();
    this.lastCommitted = undefined;
    // Mark DPB as skipped so any future non-cached delta frame replays cleanly from IDR!
    this.warmChainIntact = false;
    this.decoderDpbSkipped = true;
    this.needsKeyframe = false;
    this.cacheNeedsKeyframe = false;
    this.fatalError = undefined;
    this.recoveringReason = undefined;
    this.state = "STREAMING_CONTINUOUS";

    const record: TrackChunkRecord = {
      frameSeq: this.nextFrameSeq++,
      event: normalized,
      receiveTimeNs: expectedRecvNs,
      publishTimeNs: toNanoSec(normalized.message.timestamp),
      presentationTimeNs: this.computePresentationTimeNs({
        receiveTimeNs: expectedRecvNs,
        publishTimeNs: toNanoSec(normalized.message.timestamp),
        hasValidPublishTime: hasIntegerTime(
          (expected.message as Partial<CompressedVideo>).timestamp,
        ),
        isKeyframe: info?.isKeyframe === true,
      }),
      hasValidPublishTime: hasIntegerTime((expected.message as Partial<CompressedVideo>).timestamp),
      format: normalized.message.format === "h265" ? "h265" : "h264",
      isKeyframe: info?.isKeyframe === true,
      mayNeedRewrite: info?.mayNeedRewrite === true,
      nalFlags:
        info?.nalFlags ??
        (info?.isKeyframe === true ? NalFlags.AnnexB | NalFlags.Keyframe : NalFlags.AnnexB),
      gopId: this.currentGopId,
    };
    this.knownFrames.push(record);
    this.knownBySeq.set(record.frameSeq, record);
    this.lastSeekBaselineRecvNs = expectedRecvNs;
    this.maxObservedPublishTimeNs = record.hasValidPublishTime ? record.publishTimeNs : undefined;
    this.lastObservedInputReceiveNs = record.receiveTimeNs;
    this.lastObservedReceiveTimeNs = record.receiveTimeNs;
    const nowMs = this.now();
    if (checkedOutFrame != undefined) {
      // ring.insert expects tracker.acquired() already accounted for (which prepareInstantSeek did).
      this.ring.insert({
        epoch: this.trackEpoch,
        frameSeq: record.frameSeq,
        receiveTimeNs: record.receiveTimeNs,
        originalTimestampNs: record.publishTimeNs,
        frame: checkedOutFrame,
        event: record.event,
        submittedAtMs: nowMs,
        decodedAtMs: nowMs,
      });
    } else if (previewBitmap != undefined) {
      this.activePreviewSlot = {
        frameSeq: record.frameSeq,
        receiveTimeNs: record.receiveTimeNs,
        publishTimeNs: record.publishTimeNs,
        event: record.event,
        bitmap: previewBitmap,
        logicalWidth: prepared.logicalWidth ?? previewBitmap.width,
        logicalHeight: prepared.logicalHeight ?? previewBitmap.height,
        isFullRes: prepared.isPreviewFullRes === true,
      };
      if (this.pausedMode && prepared.isPreviewFullRes !== true) {
        this.scheduleFullResSettleUpgrade(record);
      }
    }
    this.sourceWatermarkNs = targetTimeNs;
    this.sourceExhausted = false;
    this.lastCacheHitSeekEpoch = coordinatorEpoch;
    this.lastCacheHitSeekTargetNs = targetTimeNs;
    if (usedDecodedCache) {
      this.diagnostics?.recordDecodedFrameCacheHit(1);
    }
    this.onStateChange?.();
  }

  /**
   * Execute an O(1) instant seek from `DecodedFrameCache` / `ring` / `pausedFrame` without
   * resetting the WebCodecs decoder, transferring bytes, or acquiring any UI lock.
   */
  public applyInstantSeek(coordinatorEpoch: number, targetTimeNs: bigint): boolean {
    const prepared = this.prepareInstantSeek(targetTimeNs);
    if (prepared == undefined) {
      return false;
    }
    this.commitPreparedInstantSeek(coordinatorEpoch, targetTimeNs, prepared);
    return true;
  }

  /**
   * Pure validation + atomic pre-checkout for `SyncPresentationCoordinator.tryWarmForwardStep()`.
   * Zero side effects on track state; if any peer track fails validation, caller invokes `release()`
   * to cleanly free any pre-checked-out instant-seek surfaces.
   */
  public prepareWarmForwardStep(
    targetTimeNs: bigint,
    deltaMessages: readonly MessageEvent<CompressedVideo>[],
  ): PreparedWarmForwardStep | undefined {
    if (this.disposed) {
      return undefined;
    }
    if (!this.visible) {
      return { mode: "hidden", release: () => {} };
    }

    // Prefer keeping the live warm DPB intact whenever this track is warm and non-B-frame.
    const isWarmEligible =
      this.decoderReady &&
      this.state === "STREAMING_CONTINUOUS" &&
      this.warmChainIntact &&
      !this.needsKeyframe &&
      !this.decoderDpbSkipped &&
      !this.streamHasBFrames &&
      this.scrubPendingRefinement == undefined &&
      this.warmLastSubmittedReceiveNs != undefined &&
      targetTimeNs >= this.warmLastSubmittedReceiveNs;

    if (isWarmEligible) {
      const afterNs = this.warmLastSubmittedReceiveNs!;
      const filtered: MessageEvent<CompressedVideo>[] = [];
      let prevRecvNs = afterNs;
      let validDeltas = true;
      for (const raw of deltaMessages) {
        if (raw.topic !== this.topic) {
          continue;
        }
        const recvNs = toNanoSec(raw.receiveTime);
        if (recvNs <= afterNs || recvNs > targetTimeNs) {
          continue;
        }
        if (recvNs <= prevRecvNs || filtered.length >= MAX_WARM_FORWARD_SEEK_DELTAS) {
          validDeltas = false;
          break;
        }
        const parsed = this.fastParseFrame(normalizeInputEvent(raw));
        if (
          parsed == undefined ||
          parsed.hasBFrames === true ||
          (parsed.nalFlags & NalFlags.IsBSlice) !== 0
        ) {
          validDeltas = false;
          break;
        }
        prevRecvNs = recvNs;
        filtered.push(raw);
      }

      if (validDeltas) {
        if (filtered.length > 0) {
          return { mode: "warm-delta", filtered, release: () => {} };
        }
        // Unchanged lower-Hz camera (0 new frames in `(afterNs, targetTimeNs]`): valid ONLY if
        // `afterNs` itself is our ready `lastCommitted` frame OR a *retained* inflight decode!
        // (Prevents false "unchanged" when playback paused after submitting a non-retained lookahead
        // frame at `afterNs > lastCommitted.receiveTimeNs`!)
        const hasReadyCommittedAtFrontier =
          this.lastCommitted?.receiveTimeNs === afterNs &&
          (this.pausedFrame != undefined ||
            this.ring.hasFrameSeq(this.lastCommitted.frameSeq) ||
            this.decodedFrameCache?.has(this.topic, this.lastCommitted.receiveTimeNs) === true);
        let hasRetainedInflightAtFrontier = false;
        if (!hasReadyCommittedAtFrontier && this.inflight.size > 0) {
          for (const item of this.inflight.values()) {
            if (item.retainOutput && item.receiveTimeNs === afterNs) {
              hasRetainedInflightAtFrontier = true;
              break;
            }
          }
        }
        if (hasReadyCommittedAtFrontier || hasRetainedInflightAtFrontier) {
          return { mode: "unchanged", release: () => {} };
        }
      }
    }

    // Fallback for non-warm / B-frame / DPB-skipped peer tracks: atomic instant-seek pre-checkout!
    if (this.canInstantSeek(targetTimeNs)) {
      const prepared = this.prepareInstantSeek(targetTimeNs);
      if (prepared != undefined) {
        return {
          mode: "instant",
          prepared,
          release: () => {
            prepared.release();
          },
        };
      }
    }

    return undefined;
  }

  /**
   * Commit a previously prepared warm forward step without failing (infallible Phase 2).
   */
  public commitPreparedWarmForwardStep(
    coordinatorEpoch: number,
    targetTimeNs: bigint,
    prepared: PreparedWarmForwardStep,
  ): void {
    if (this.disposed) {
      prepared.release();
      return;
    }
    if (prepared.mode === "hidden") {
      this.coordinatorEpoch = coordinatorEpoch;
      return;
    }
    if (prepared.mode === "instant") {
      this.commitPreparedInstantSeek(coordinatorEpoch, targetTimeNs, prepared.prepared);
      return;
    }

    const afterNs = this.warmLastSubmittedReceiveNs;
    this.clearScrubSettleTimer();
    this.clearActivePreviewSlot();
    this.cancelActiveLookback();
    this.releaseSeekLock();
    this.coordinatorEpoch = coordinatorEpoch;
    this.seekGeneration++;
    this.seekTargetNs = undefined;
    this.pendingWarmForwardSeek = undefined;
    this.pendingReplayFallback = undefined;
    this.plannedTargetsNs = [];
    this.pruningTargetsNs = [];
    this.postSeekPendingChunks = [];
    this.clearPendingQueueAndTrimKnown();
    this.afterTimestampReset = [];
    this.rapidScrubActive = false;
    this.isolatedLagging = false;
    this.isolationReason = undefined;
    this.sourceWatermarkNs =
      this.sourceWatermarkNs == undefined || targetTimeNs > this.sourceWatermarkNs
        ? targetTimeNs
        : this.sourceWatermarkNs;
    this.sourceExhausted = false;

    if (prepared.mode === "unchanged") {
      this.lastSeekBaselineRecvNs = this.lastCommitted?.receiveTimeNs ?? afterNs;
      this.onStateChange?.();
      return;
    }

    // Parse & record every validated delta in VideoGopCache so subsequent -1 steps have full contiguous GOP!
    const parsedList: Array<{
      normalized: MessageEvent<CompressedVideo>;
      hasValidPublishTime: boolean;
      info: NonNullable<ReturnType<TopicVideoTrack["fastParseFrame"]>>;
    }> = [];
    let lastKeyIdx = -1;
    let prevIntervalRecvNs = afterNs;
    for (const raw of prepared.filtered) {
      const normalizedInput = normalizeInputEvent(raw);
      const parsed = this.fastParseFrame(normalizedInput);
      if (parsed == undefined) {
        continue;
      }
      const normalized = normalizeCompressedVideoEvent(normalizedInput);
      const hasValidPublishTime = hasIntegerTime(
        (raw.message as Partial<CompressedVideo>).timestamp,
      );
      if (parsed.isKeyframe) {
        lastKeyIdx = parsedList.length;
      }
      const recvNs = toNanoSec(normalized.receiveTime);
      if (prevIntervalRecvNs != undefined && recvNs > prevIntervalRecvNs) {
        const deltaMs = Number(recvNs - prevIntervalRecvNs) / 1e6;
        if (deltaMs > 0.5 && deltaMs < 10_000) {
          this.frameIntervalMsSamples.push(deltaMs);
        }
      }
      prevIntervalRecvNs = recvNs;
      parsedList.push({ normalized, hasValidPublishTime, info: parsed });
    }

    if (parsedList.length === 0) {
      this.onStateChange?.();
      return;
    }

    // Add to VideoGopCache (with pre-parsed metadata, 0 redundant NAL scans!).
    for (const item of parsedList) {
      this.invalidateVerifiedSeekCoverageOver(toNanoSec(item.normalized.receiveTime));
      this.cache.addFrame(item.normalized, {
        isKeyframe: item.info.isKeyframe,
        mayNeedRewrite: item.info.mayNeedRewrite,
        byteLength: item.info.byteLength,
        nalFlags: item.info.nalFlags,
        hasBFrames: item.info.hasBFrames,
      });
    }

    // If a GOP boundary IDR landed inside deltaMessages, slice from that IDR (still 0 decoder reset!).
    const submitList = lastKeyIdx >= 0 ? parsedList.slice(lastKeyIdx) : parsedList;
    const submitted: Array<{ record: TrackChunkRecord; retainOutput: boolean }> = [];
    for (let i = 0; i < submitList.length; i++) {
      const { normalized, hasValidPublishTime, info } = submitList[i]!;
      const isTarget = i === submitList.length - 1;
      if (!isTarget && (info.nalFlags & NalFlags.Disposable) !== 0) {
        continue;
      }
      if (info.isKeyframe) {
        this.currentGopId++;
        this.warmGopKeyframeNs = toNanoSec(normalized.receiveTime);
      }
      this.lastFormat = info.format;
      const recvNs = toNanoSec(normalized.receiveTime);
      const pubNs = toNanoSec(normalized.message.timestamp);
      const record: TrackChunkRecord = {
        frameSeq: this.nextFrameSeq++,
        event: normalized,
        receiveTimeNs: recvNs,
        publishTimeNs: pubNs,
        presentationTimeNs: this.computePresentationTimeNs({
          receiveTimeNs: recvNs,
          publishTimeNs: pubNs,
          hasValidPublishTime,
          isKeyframe: info.isKeyframe,
        }),
        hasValidPublishTime,
        format: info.format,
        isKeyframe: info.isKeyframe,
        mayNeedRewrite: info.mayNeedRewrite,
        nalFlags: info.nalFlags,
        gopId: this.currentGopId,
      };
      this.knownFrames.push(record);
      this.knownBySeq.set(record.frameSeq, record);
      submitted.push({ record, retainOutput: isTarget });
      if (!isTarget) {
        this.nonRetainedSubmitted.add(record.frameSeq);
      }
    }

    if (submitted.length > 0) {
      this.releasePausedFrame();
      const lastRecord = submitted[submitted.length - 1]!.record;
      this.warmLastSubmittedReceiveNs = lastRecord.receiveTimeNs;
      this.warmChainIntact = true;
      this.lastSeekBaselineRecvNs = lastRecord.receiveTimeNs;
      this.markAnchorReceiveTime(lastRecord.receiveTimeNs);
      this.updateObservedPublishBounds(submitted);
      this.lastObservedInputReceiveNs = lastRecord.receiveTimeNs;
      // Warm +1 forward step runs at 0 extra RAM (no micro-ring copy!).
      this.submitRecords(submitted, this.trackEpoch, {
        cacheAllInGop: false,
        cacheRetainedFrames: false,
        flushBFrames: false,
      });
    }

    this.onStateChange?.();
  }

  /** Direct convenience helper for unit tests / single-track callers. */
  public canWarmForwardStep(
    targetTimeNs: bigint,
    deltaMessages: readonly MessageEvent<CompressedVideo>[],
  ): boolean {
    const prepared = this.prepareWarmForwardStep(targetTimeNs, deltaMessages);
    if (prepared == undefined) {
      return false;
    }
    prepared.release();
    return true;
  }

  /** Direct convenience helper for unit tests / single-track callers. */
  public applyWarmForwardStep(
    coordinatorEpoch: number,
    targetTimeNs: bigint,
    deltaMessages: readonly MessageEvent<CompressedVideo>[],
  ): boolean {
    const prepared = this.prepareWarmForwardStep(targetTimeNs, deltaMessages);
    if (prepared == undefined) {
      return false;
    }
    this.commitPreparedWarmForwardStep(coordinatorEpoch, targetTimeNs, prepared);
    return true;
  }

  /**
   * Handle discontinuity (seek, repeat, reset-iterator, pause-rewind, close).
   * 1. First checks O(1) DecodedFrameCache (0 decoder reset, 0 worker IPC, 0 decodes!).
   * 2. Next checks Warm Intra-GOP Forward Seek (0 decoder reset, feeds only delta suffix!).
   * 3. Never acquires global UI-blocking `acquireKeyframeSearchLock` on routine seeks — uses
   *    monotonic `seekGeneration` + `AbortController` preemption instead.
   */
  public onDiscontinuity(
    coordinatorEpoch: number,
    reason: "seek" | "reset-iterator" | "repeat" | "close" | "pause-rewind",
    targetTimeNs?: bigint,
    options?: { isRapidScrub?: boolean; skipInstantCache?: boolean },
  ): void {
    if (this.disposed) {
      return;
    }
    this.clearScrubSettleTimer();
    this.clearActivePreviewSlot();
    const resetFrame =
      reason === "reset-iterator" && targetTimeNs != undefined
        ? this.findLatestKnownAtOrBefore(targetTimeNs)?.event
        : undefined;
    this.coordinatorEpoch = coordinatorEpoch;
    this.cancelActiveLookback();
    this.releaseSeekLock();
    this.pendingReplayFallback = undefined;
    this.pendingSwFallbackOnCollapse = false;
    this.lastCacheHitSeekEpoch = undefined;
    this.lastCacheHitSeekTargetNs = undefined;
    this.isolatedLagging = false;
    this.isolationReason = undefined;

    // Snapshot previous seek/commit position BEFORE clearing state so recoverSeek can distinguish
    // local backward steps (bounded trailing burst copy) from cold seeks/forward jumps (target-only copy).
    const prevBaselineRecvNs =
      this.lastCommitted != undefined
        ? this.ptsReorderDetected
          ? this.lastCommitted.presentationTimeNs
          : this.lastCommitted.receiveTimeNs
        : (this.warmLastSubmittedReceiveNs ?? this.lastSeekBaselineRecvNs);
    if (reason === "seek" && prevBaselineRecvNs != undefined) {
      this.lastSeekBaselineRecvNs = prevBaselineRecvNs;
    }

    // Fast path 0: O(1) DecodedFrameCache hit on backward step, rewind, or warm scrub!
    if (
      reason === "seek" &&
      targetTimeNs != undefined &&
      options?.skipInstantCache !== true &&
      this.decodedFrameCache != undefined &&
      this.canInstantSeek(targetTimeNs)
    ) {
      if (this.applyInstantSeek(coordinatorEpoch, targetTimeNs)) {
        return;
      }
    }

    // Warm Intra-GOP Forward Seek check: if seeking forward within the exact same warm GOP (<= 60 deltas)
    // OR optimistically stepping forward <= 2.5s before targetTimeNs enters VideoGopCache,
    // keep the hardware VideoDecoder alive and feed only the remaining delta frame(s)!
    let warmForwardPlan:
      | {
          gopKeyframeNs: bigint;
          afterReceiveNs: bigint;
          targetTimeNs: bigint;
          preservePausedFrame?: boolean;
          optimisticForward?: boolean;
        }
      | undefined;
    if (
      reason === "seek" &&
      targetTimeNs != undefined &&
      this.decoderReady &&
      this.warmChainIntact &&
      !this.needsKeyframe &&
      !this.decoderDpbSkipped &&
      this.state === "STREAMING_CONTINUOUS" &&
      this.warmGopKeyframeNs != undefined &&
      this.warmLastSubmittedReceiveNs != undefined &&
      targetTimeNs >= this.warmLastSubmittedReceiveNs
    ) {
      const warmGop = this.cache.framesForReceiveTime(this.topic, fromNanoSec(targetTimeNs));
      if (warmGop != undefined && warmGop.length > 0) {
        const gopKeyNs = toNanoSec(warmGop[0]!.receiveTime);
        if (gopKeyNs === this.warmGopKeyframeNs) {
          let deltaCount = 0;
          for (let i = warmGop.length - 1; i >= 0; i--) {
            if (toNanoSec(warmGop[i]!.receiveTime) > this.warmLastSubmittedReceiveNs) {
              deltaCount++;
            } else {
              break;
            }
          }
          if (deltaCount > 0 && deltaCount <= MAX_WARM_FORWARD_SEEK_DELTAS) {
            warmForwardPlan = {
              gopKeyframeNs: gopKeyNs,
              afterReceiveNs: this.warmLastSubmittedReceiveNs,
              targetTimeNs,
            };
          } else if (deltaCount === 0) {
            const existingFrame = this.findLatestKnownAtOrBefore(targetTimeNs);
            const hasInRing =
              existingFrame != undefined && this.ring.hasFrameSeq(existingFrame.frameSeq);
            const hasInPaused =
              existingFrame != undefined && this.pausedFrame?.frameSeq === existingFrame.frameSeq;
            const gapNs = targetTimeNs - this.warmLastSubmittedReceiveNs;
            const estIntervalMs = this.frameIntervalMsSamples.median();
            const isRapidSingleFrameStep =
              estIntervalMs != undefined && gapNs <= BigInt(Math.ceil(estIntervalMs * 1.8 * 1e6));
            const allowOptimisticForward =
              !this.streamHasBFrames &&
              targetTimeNs > this.warmLastSubmittedReceiveNs &&
              gapNs <= OPTIMISTIC_WARM_FORWARD_MAX_GAP_NS &&
              (options?.isRapidScrub !== true || isRapidSingleFrameStep);
            if (hasInRing || hasInPaused || allowOptimisticForward) {
              warmForwardPlan = {
                gopKeyframeNs: gopKeyNs,
                afterReceiveNs: this.warmLastSubmittedReceiveNs,
                targetTimeNs,
                preservePausedFrame: hasInPaused,
                optimisticForward: allowOptimisticForward ? true : undefined,
              };
            }
          }
        }
      } else if (
        !this.streamHasBFrames &&
        targetTimeNs > this.warmLastSubmittedReceiveNs &&
        targetTimeNs - this.warmLastSubmittedReceiveNs <= OPTIMISTIC_WARM_FORWARD_MAX_GAP_NS
      ) {
        const gapNs = targetTimeNs - this.warmLastSubmittedReceiveNs;
        const estIntervalMs = this.frameIntervalMsSamples.median();
        // Allow optimistic warm forward on rapid key-repeat (<80ms) ONLY for ~1-frame steps
        // (e.g. holding ArrowRight); wider rapid timeline drags reset cleanly for Phase-1 IDR preview.
        const isRapidSingleFrameStep =
          estIntervalMs != undefined && gapNs <= BigInt(Math.ceil(estIntervalMs * 1.8 * 1e6));
        if (options?.isRapidScrub !== true || isRapidSingleFrameStep) {
          // Optimistic warm forward step (e.g. paused ArrowRight before frame k+1 enters VideoGopCache):
          // preserve the warm VideoDecoder until recoverSeek inspects the backfill frame!
          warmForwardPlan = {
            gopKeyframeNs: this.warmGopKeyframeNs,
            afterReceiveNs: this.warmLastSubmittedReceiveNs,
            targetTimeNs,
            optimisticForward: true,
          };
        }
      }
    }

    this.pendingWarmForwardSeek = warmForwardPlan;
    this.plannedTargetsNs = [];
    this.pruningTargetsNs = [];
    if (warmForwardPlan?.preservePausedFrame !== true) {
      this.releasePausedFrame();
    }

    if (warmForwardPlan == undefined) {
      this.bumpTrackEpochAndResetDecoder();
      this.knownFrames.clear();
      this.knownBySeq.clear();
      this.pendingQueue.clear();
      this.nonRetainedSubmitted.clear();
      this.tier3SkippedSeqs.clear();
      this.lastCommitted = undefined;
      this.lastCompletedFrameSeq = 0;
      this.lastCompletedMediaNs = undefined;
      this.maxObservedPublishTimeNs = undefined;
      this.lastObservedInputReceiveNs = undefined;
      this.streamHasBFrames = false;
      this.ptsReorderDetected = false;
      this.ptsClockOffsetNs = undefined;
      this.ring.setPresentationOrderMode("seq");
      this.afterTimestampReset = [];
      this.lastInspectedReceiveTimeNs = undefined;
      this.diagnosticRun = new VideoRun();
      this.warmGopKeyframeNs = undefined;
      this.warmLastSubmittedReceiveNs = undefined;
      this.warmChainIntact = false;
      this.decoderDpbSkipped = false;
    } else {
      // Keep decoder DPB + warm frontier intact; discard only unsubmitted future queue items
      // (and trim their records from knownFrames/knownBySeq so resume never skips re-enqueueing!).
      this.clearPendingQueueAndTrimKnown();
      this.afterTimestampReset = [];
    }

    this.postSeekPendingChunks = [];
    this.sourceWatermarkNs = undefined;
    this.sourceExhausted = false;
    this.recoveringReason = undefined;
    this.fatalError = undefined;
    this.lastErrorFrame = undefined;
    this.throughputSamples.clear();

    if (reason === "seek" && targetTimeNs != undefined) {
      this.state = "SEEK_RECOVERING";
      this.seekTargetNs = targetTimeNs;
      this.seekGeneration++;
      if (warmForwardPlan == undefined) {
        this.cacheNeedsKeyframe = true;
        this.needsKeyframe = true;
      }
      this.cache.handleSeek(fromNanoSec(targetTimeNs));
      if (options?.isRapidScrub === true) {
        // Track rapid scrub mode on seekTarget metadata handled in onSeekBackfill.
        this.rapidScrubActive = true;
      } else {
        this.rapidScrubActive = false;
      }
    } else if (reason === "repeat" || reason === "close") {
      this.rapidScrubActive = false;
      this.state = "IDLE";
      this.seekTargetNs = undefined;
      this.needsKeyframe = true;
      if (reason === "close") {
        this.cache.clearTopic(this.topic);
        this.decodedFrameCache?.clearTopic(this.topic);
        this.workerCachedGopStarts.clear();
        this.verifiedSeekCoverage.clear();
      }
    } else {
      this.rapidScrubActive = false;
      // reset-iterator or pause-rewind: keep warm GOP cache for fast resume/seek!
      this.state = "IDLE";
      this.seekTargetNs = undefined;
      this.needsKeyframe = true;
      if ((reason === "pause-rewind" || resetFrame != undefined) && targetTimeNs != undefined) {
        this.seekTargetNs = targetTimeNs;
        this.state = "SEEK_RECOVERING";
        this.seekGeneration++;
        void this.recoverSeek(
          this.seekGeneration,
          targetTimeNs,
          resetFrame == undefined ? [] : [resetFrame],
        );
      }
    }
  }

  private rapidScrubActive = false;

  /**
   * Called synchronously from IterablePlayer.#stateSeekBackfill() after onDiscontinuity("seek").
   * Starts warm-cache / warm-intra-GOP / coalesced multi-topic lookback immediately.
   */
  public onSeekBackfill(
    coordinatorEpoch: number,
    targetTimeNs: bigint,
    videoMessages: readonly MessageEvent<CompressedVideo>[],
  ): void {
    if (this.disposed || coordinatorEpoch !== this.coordinatorEpoch) {
      return;
    }
    // If onDiscontinuity("seek") already satisfied this exact seek via O(1) DecodedFrameCache hit,
    // verify backfill matches (no newer uncached frame) before skipping decode completely!
    if (
      this.lastCacheHitSeekEpoch === coordinatorEpoch &&
      this.lastCacheHitSeekTargetNs === targetTimeNs &&
      this.state === "STREAMING_CONTINUOUS"
    ) {
      let topicBackfillTarget: MessageEvent<CompressedVideo> | undefined;
      for (let i = videoMessages.length - 1; i >= 0; i--) {
        if (videoMessages[i]!.topic === this.topic) {
          topicBackfillTarget = videoMessages[i]!;
          break;
        }
      }
      const cachedTarget = this.findLatestKnownAtOrBefore(targetTimeNs);
      if (
        topicBackfillTarget == undefined ||
        (cachedTarget != undefined &&
          toNanoSec(topicBackfillTarget.receiveTime) <= cachedTarget.receiveTimeNs)
      ) {
        this.onStateChange?.();
        return;
      }
      // Backfill revealed a newer uncached frame for this targetTimeNs -> fall through to normal recovery.
      this.lastCacheHitSeekEpoch = undefined;
      this.lastCacheHitSeekTargetNs = undefined;
      this.onDiscontinuity(coordinatorEpoch, "seek", targetTimeNs, { skipInstantCache: true });
    }
    if (this.state !== "SEEK_RECOVERING" || this.seekTargetNs !== targetTimeNs) {
      this.onDiscontinuity(coordinatorEpoch, "seek", targetTimeNs, { skipInstantCache: true });
    }
    const generation = this.seekGeneration;
    const topicMessages: MessageEvent<CompressedVideo>[] = [];
    for (const msg of videoMessages) {
      if (msg.topic === this.topic) {
        topicMessages.push(msg);
      }
    }
    void this.recoverSeek(generation, targetTimeNs, topicMessages);
  }

  /**
   * Ingest lookahead compressed-video messages for this topic.
   * Performs single-pass zero-alloc `scanNalFast()` + `VideoGopCache` insertion.
   */
  public ingestLookahead(args: {
    coordinatorEpoch: number;
    messages: readonly MessageEvent<CompressedVideo>[];
    sourceWatermarkNs: bigint;
    sourceExhausted: boolean;
  }): void {
    if (this.disposed || args.coordinatorEpoch !== this.coordinatorEpoch) {
      return;
    }
    this.sourceWatermarkNs =
      this.sourceWatermarkNs == undefined || args.sourceWatermarkNs > this.sourceWatermarkNs
        ? args.sourceWatermarkNs
        : this.sourceWatermarkNs;
    if (args.sourceExhausted) {
      this.sourceExhausted = true;
    }

    const deferUntilAfterSeekTargetNs =
      this.state === "SEEK_RECOVERING" ? this.seekTargetNs : this.scrubPendingRefinement?.targetNs;
    if (deferUntilAfterSeekTargetNs != undefined) {
      for (const msg of args.messages) {
        if (msg.topic !== this.topic) {
          continue;
        }
        const receiveNs = toNanoSec(msg.receiveTime);
        if (
          receiveNs > deferUntilAfterSeekTargetNs &&
          this.postSeekPendingChunks.length < MAX_POST_SEEK_PENDING
        ) {
          this.postSeekPendingChunks.push(msg);
        }
      }
      this.onStateChange?.();
      return;
    }

    if (args.messages.length > 0) {
      this.ingestContinuousMessages(args.messages);
    }
    this.pumpToWorker();
    this.onStateChange?.();
  }

  /**
   * Evaluate whether this track is ready to present at `targetTimeNs`.
   * Enforces strict causality (`receiveTime <= targetTimeNs`) and detects hard decoder hangs.
   */
  public evaluateAtTarget(
    targetTimeNs: bigint,
    skewPolicy: SkewPolicy,
    nowMs = this.now(),
  ): TrackTargetEvaluation {
    if (this.disposed) {
      return { ready: true, status: "no_frame_before_t" };
    }
    if (!this.visible) {
      // Hidden track (Tier 0): never stall the visible camera group!
      this.suspendedWhileHidden = true;
      return { ready: true, status: "no_frame_before_t" };
    }
    if (this.state === "SEEK_RECOVERING") {
      return {
        ready: false,
        reason: "seek_recovering",
        stallDurationMs: Math.max(0, nowMs - this.lastProgressAtMs),
      };
    }

    // Lookahead may already include a camera restart. Keep the previous decoder and
    // its frames usable until the presentation target reaches the new segment.
    while (
      this.afterTimestampReset.length > 0 &&
      toNanoSec(this.afterTimestampReset[0]!.receiveTime) <= targetTimeNs
    ) {
      const next = this.afterTimestampReset;
      this.afterTimestampReset = [];
      const first = normalizeInputEvent(next[0]!);
      if (this.maxObservedPublishTimeNs != undefined) {
        this.diagnostics?.decoderReset(
          this.topic,
          toNanoSec(first.receiveTime),
          this.maxObservedPublishTimeNs,
          toNanoSec(first.message.timestamp),
        );
      }
      this.bumpTrackEpochAndResetDecoder();
      this.cache.clearTopic(this.topic);
      this.decodedFrameCache?.clearTopic(this.topic);
      this.workerCachedGopStarts.clear();
      this.verifiedSeekCoverage.clear();
      this.knownFrames.clear();
      this.knownBySeq.clear();
      this.pendingQueue.clear();
      this.nonRetainedSubmitted.clear();
      this.tier3SkippedSeqs.clear();
      this.needsKeyframe = true;
      this.cacheNeedsKeyframe = false;
      this.streamHasBFrames = false;
      this.ptsReorderDetected = false;
      this.ptsClockOffsetNs = undefined;
      this.ring.setPresentationOrderMode("seq");
      this.lastCommitted = undefined;
      this.lastCompletedMediaNs = undefined;
      this.maxObservedPublishTimeNs = undefined;
      this.lastObservedInputReceiveNs = undefined;
      this.warmGopKeyframeNs = undefined;
      this.warmLastSubmittedReceiveNs = undefined;
      this.warmChainIntact = false;
      this.ingestContinuousMessages(next);
      this.pumpToWorker();
    }

    // Detect terminal single-track hang (>= hardDecoderHangMs with zero decoder progress while inflight).
    if (this.inflight.size > 0 && nowMs - this.lastProgressAtMs >= this.config.hardDecoderHangMs) {
      this.handleHardHang(targetTimeNs, nowMs);
    }

    if (this.state === "HANG_RESETTING" || this.state === "ERROR_RECOVERING") {
      return {
        ready: true,
        status: "decoder_recovering",
        recoveringReason: this.recoveringReason ?? "recovering",
      };
    }
    if (this.fatalError != undefined) {
      return {
        ready: true,
        status: "error",
        error: this.fatalError,
      };
    }

    const latest = this.findLatestKnownAtOrBefore(targetTimeNs);
    const sourceCoversTarget =
      this.sourceExhausted ||
      (this.sourceWatermarkNs != undefined && this.sourceWatermarkNs >= targetTimeNs);

    if (latest == undefined) {
      if (sourceCoversTarget) {
        return { ready: true, status: "no_frame_before_t" };
      }
      return {
        ready: false,
        reason: "source_behind",
        stallDurationMs: 0,
      };
    }

    // Tier-3 HW-saturation Keyframe-Aligned Fast-Forward: when deltas in the current GOP were
    // intentionally skipped under HW overload, wait for the GOP's IDR if still decoding/pending,
    // then present that decoded IDR <= targetTimeNs cleanly (0 causal violations, true timestamp).
    if (this.degradationLevel === 3 && this.tier3SkippedSeqs.has(latest.frameSeq)) {
      const gopKey = this.findLatestKnownKeyframeAtOrBefore(targetTimeNs);
      if (gopKey != undefined) {
        const gopKeyInRing = this.ring.hasFrameSeq(gopKey.frameSeq);
        const gopKeyCommitted = this.lastCommitted?.frameSeq === gopKey.frameSeq;
        if (gopKeyInRing || gopKeyCommitted) {
          const sourceSkewMs = Math.max(0, Number(targetTimeNs - latest.receiveTimeNs) / 1e6);
          const keySkewMs = Math.max(0, Number(targetTimeNs - gopKey.receiveTimeNs) / 1e6);
          const effectiveMaxSkewMs = this.getEffectiveMaxSkewMs();
          if (sourceCoversTarget && sourceSkewMs > effectiveMaxSkewMs) {
            const streamEnded =
              this.sourceExhausted || sourceSkewMs >= this.config.sourceEndedThresholdMs;
            return {
              ready: true,
              frameSeq: gopKey.frameSeq,
              unchanged: gopKeyCommitted && !gopKeyInRing,
              status: "stale_source",
              event: gopKey.event,
              receiveTimeNs: gopKey.receiveTimeNs,
              mediaTimeNs: gopKey.publishTimeNs,
              skewMs: keySkewMs,
              staleReason: this.sourceExhausted ? "after_last_frame" : "source_gap",
              streamEnded,
            };
          }
          return {
            ready: true,
            frameSeq: gopKey.frameSeq,
            unchanged: gopKeyCommitted && !gopKeyInRing,
            status: "ready",
            event: gopKey.event,
            receiveTimeNs: gopKey.receiveTimeNs,
            mediaTimeNs: gopKey.publishTimeNs,
            skewMs: keySkewMs,
          };
        }
        if (this.pendingQueue.some((item) => item.frameSeq === gopKey.frameSeq)) {
          this.ensurePlannedTargetIncludes(targetTimeNs);
          this.pumpToWorker();
        }
        const gopInflight = this.inflight.get(gopKey.frameSeq);
        if (
          gopInflight != undefined ||
          this.pendingQueue.some((item) => item.frameSeq === gopKey.frameSeq)
        ) {
          return {
            ready: false,
            reason: "decoding",
            waitingFrameSeq: gopKey.frameSeq,
            submittedAtMs: gopInflight?.submittedAtMs,
            stallDurationMs:
              gopInflight?.submittedAtMs != undefined
                ? Math.max(0, nowMs - gopInflight.submittedAtMs)
                : 0,
          };
        }
      }
      const keyFallback = this.findReadyKeyframeAtOrBefore(targetTimeNs);
      if (keyFallback != undefined) {
        const isInRing = this.ring.hasFrameSeq(keyFallback.frameSeq);
        const isAlreadyCommitted = this.lastCommitted?.frameSeq === keyFallback.frameSeq;
        const keySkewMs = Math.max(0, Number(targetTimeNs - keyFallback.receiveTimeNs) / 1e6);
        return {
          ready: true,
          frameSeq: keyFallback.frameSeq,
          unchanged: isAlreadyCommitted && !isInRing,
          status: "ready",
          event: keyFallback.event,
          receiveTimeNs: keyFallback.receiveTimeNs,
          mediaTimeNs: keyFallback.publishTimeNs,
          skewMs: keySkewMs,
        };
      }
      // Mid-GOP Tier-3 engagement: the current GOP's IDR was already pruned after an earlier delta
      // committed (`#lastCommitted` is a delta frame) and no newer IDR has arrived yet. Hold
      // `#lastCommitted` causally (<= targetTimeNs) until the next IDR arrives — NEVER deadlock!
      if (this.lastCommitted != undefined && this.lastCommitted.receiveTimeNs <= targetTimeNs) {
        const held = this.lastCommitted;
        const sourceSkewMs = Math.max(0, Number(targetTimeNs - latest.receiveTimeNs) / 1e6);
        const heldSkewMs = Math.max(0, Number(targetTimeNs - held.receiveTimeNs) / 1e6);
        const effectiveMaxSkewMs = this.getEffectiveMaxSkewMs();
        if (sourceCoversTarget && sourceSkewMs > effectiveMaxSkewMs) {
          const streamEnded =
            this.sourceExhausted || sourceSkewMs >= this.config.sourceEndedThresholdMs;
          return {
            ready: true,
            frameSeq: held.frameSeq,
            unchanged: true,
            status: "stale_source",
            event: held.event,
            receiveTimeNs: held.receiveTimeNs,
            mediaTimeNs: held.publishTimeNs,
            skewMs: heldSkewMs,
            staleReason: this.sourceExhausted ? "after_last_frame" : "source_gap",
            streamEnded,
          };
        }
        return {
          ready: true,
          frameSeq: held.frameSeq,
          unchanged: true,
          status: "ready",
          event: held.event,
          receiveTimeNs: held.receiveTimeNs,
          mediaTimeNs: held.publishTimeNs,
          skewMs: heldSkewMs,
        };
      }
      return { ready: true, status: "waiting_keyframe" };
    }

    // If waiting for an initial keyframe and latest has no preceding keyframe yet, don't deadlock group.
    if (
      this.needsKeyframe &&
      !this.ring.hasFrameSeq(latest.frameSeq) &&
      !this.inflight.has(latest.frameSeq) &&
      !this.pendingQueue.some((item) => item.frameSeq === latest.frameSeq)
    ) {
      return { ready: true, status: "waiting_keyframe" };
    }

    const isInRing = this.ring.hasFrameSeq(latest.frameSeq);
    const isAlreadyCommitted = this.lastCommitted?.frameSeq === latest.frameSeq;
    const hasActivePreview = this.hasLivePreviewForSeq(latest.frameSeq, latest.receiveTimeNs);

    if (isInRing || isAlreadyCommitted || hasActivePreview) {
      const displayTimeNs = this.usePresentationTime()
        ? latest.presentationTimeNs
        : latest.receiveTimeNs;
      const skewMs = Math.max(0, Number(targetTimeNs - displayTimeNs) / 1e6);
      const effectiveMaxSkewMs = this.getEffectiveMaxSkewMs();
      // During Phase-1 rapid scrub IDR preview (60ms refinement pending), report ready instead of
      // flashing a transient STALE SOURCE notice before the exact delta frame settles.
      const isStale =
        this.scrubPendingRefinement == undefined &&
        sourceCoversTarget &&
        skewMs > effectiveMaxSkewMs;

      if (isStale) {
        const streamEnded = this.sourceExhausted || skewMs >= this.config.sourceEndedThresholdMs;
        return {
          ready: true,
          frameSeq: latest.frameSeq,
          unchanged: isAlreadyCommitted && !isInRing && !hasActivePreview,
          status: "stale_source",
          event: latest.event,
          receiveTimeNs: latest.receiveTimeNs,
          mediaTimeNs: latest.publishTimeNs,
          skewMs,
          staleReason: this.sourceExhausted ? "after_last_frame" : "source_gap",
          streamEnded,
        };
      }

      void skewPolicy;
      return {
        ready: true,
        frameSeq: latest.frameSeq,
        unchanged: isAlreadyCommitted && !isInRing && !hasActivePreview,
        status: "ready",
        event: latest.event,
        receiveTimeNs: latest.receiveTimeNs,
        mediaTimeNs: latest.publishTimeNs,
        skewMs,
        isScrubPreview: this.scrubPendingRefinement != undefined ? true : undefined,
      };
    }

    // Check paused-only micro-ring before replaying a warm GOP while paused!
    if (this.pausedMode && this.decodedFrameCache?.has(this.topic, latest.receiveTimeNs) === true) {
      const previewHit = this.decodedFrameCache.checkoutPreview(this.topic, latest.receiveTimeNs);
      if (previewHit != undefined) {
        this.diagnostics?.recordDecodedFrameCacheHit(1);
        this.nonRetainedSubmitted.delete(latest.frameSeq);
        if (previewHit.kind === "video-frame") {
          this.ring.insert({
            epoch: this.trackEpoch,
            frameSeq: latest.frameSeq,
            receiveTimeNs: latest.receiveTimeNs,
            originalTimestampNs: latest.publishTimeNs,
            frame: previewHit.frame,
            event: latest.event,
            submittedAtMs: nowMs,
            decodedAtMs: nowMs,
          });
        } else {
          this.releasePausedFrame();
          this.activePreviewSlot = {
            frameSeq: latest.frameSeq,
            receiveTimeNs: latest.receiveTimeNs,
            publishTimeNs: latest.publishTimeNs,
            event: latest.event,
            bitmap: previewHit.bitmap,
            logicalWidth: previewHit.logicalWidth,
            logicalHeight: previewHit.logicalHeight,
            isFullRes: previewHit.isFullRes,
          };
          if (!previewHit.isFullRes) {
            this.scheduleFullResSettleUpgrade(latest);
          }
        }
        return this.evaluateAtTarget(targetTimeNs, skewPolicy, nowMs);
      }
    }

    // If this target landed on an intermediate frame previously submitted with retainOutput=false
    // or pruned pre-decode (e.g. abrupt speed-down or playUntil step), immediately recover from warm GOP!
    if (this.nonRetainedSubmitted.has(latest.frameSeq)) {
      this.nonRetainedSubmitted.delete(latest.frameSeq);
      this.bumpTrackEpochAndResetDecoder();
      const recovered = this.replayWarmGopAt(latest.receiveTimeNs, this.trackEpoch);
      if (!recovered) {
        this.needsKeyframe = true;
        return { ready: true, status: "waiting_keyframe" };
      }
      this.pumpToWorker();
      return {
        ready: false,
        reason: "decoding",
        waitingFrameSeq: this.findLatestKnownAtOrBefore(targetTimeNs)?.frameSeq,
        submittedAtMs: nowMs,
        stallDurationMs: 0,
      };
    }

    // Frame exists in pendingQueue or inflight — make sure it is submitted if pending.
    if (this.pendingQueue.some((item) => item.frameSeq === latest.frameSeq)) {
      this.ensurePlannedTargetIncludes(targetTimeNs);
      this.pumpToWorker();
    }

    // If pumping just skipped `latest` under Tier-3 or dropped it as disposable/dead-tail,
    // re-evaluate immediately rather than returning a phantom `decoding` stall with 0 inflight!
    if (this.degradationLevel === 3 && this.tier3SkippedSeqs.has(latest.frameSeq)) {
      return this.evaluateAtTarget(targetTimeNs, skewPolicy, nowMs);
    }
    if (this.nonRetainedSubmitted.has(latest.frameSeq)) {
      this.nonRetainedSubmitted.delete(latest.frameSeq);
      this.bumpTrackEpochAndResetDecoder();
      const recovered = this.replayWarmGopAt(latest.receiveTimeNs, this.trackEpoch);
      if (!recovered) {
        this.needsKeyframe = true;
        return { ready: true, status: "waiting_keyframe" };
      }
      this.pumpToWorker();
      return {
        ready: false,
        reason: "decoding",
        waitingFrameSeq: this.findLatestKnownAtOrBefore(targetTimeNs)?.frameSeq,
        submittedAtMs: nowMs,
        stallDurationMs: 0,
      };
    }

    const inflight = this.inflight.get(latest.frameSeq);
    const stillPending = this.pendingQueue.some((item) => item.frameSeq === latest.frameSeq);
    if (inflight == undefined && !stillPending) {
      if (this.ring.hasFrameSeq(latest.frameSeq)) {
        return this.evaluateAtTarget(targetTimeNs, skewPolicy, nowMs);
      }
      // Safety net: `latest` is neither in ring, inflight, nor pending (e.g. ring eviction or
      // concurrent reset). Recover cleanly from warm GOP or hold `#lastCommitted` — NEVER deadlock!
      this.bumpTrackEpochAndResetDecoder();
      const recovered = this.replayWarmGopAt(latest.receiveTimeNs, this.trackEpoch);
      if (recovered) {
        this.pumpToWorker();
        return {
          ready: false,
          reason: "decoding",
          waitingFrameSeq: this.findLatestKnownAtOrBefore(targetTimeNs)?.frameSeq,
          submittedAtMs: nowMs,
          stallDurationMs: 0,
        };
      }
      if (this.lastCommitted != undefined && this.lastCommitted.receiveTimeNs <= targetTimeNs) {
        const held = this.lastCommitted;
        return {
          ready: true,
          frameSeq: held.frameSeq,
          unchanged: true,
          status: "ready",
          event: held.event,
          receiveTimeNs: held.receiveTimeNs,
          mediaTimeNs: held.publishTimeNs,
          skewMs: Math.max(0, Number(targetTimeNs - held.receiveTimeNs) / 1e6),
        };
      }
      this.needsKeyframe = true;
      return { ready: true, status: "waiting_keyframe" };
    }

    const submittedAtMs = inflight?.submittedAtMs;
    const stallDurationMs = submittedAtMs != undefined ? Math.max(0, nowMs - submittedAtMs) : 0;

    return {
      ready: false,
      reason: "decoding",
      waitingFrameSeq: latest.frameSeq,
      submittedAtMs,
      stallDurationMs,
    };
  }

  /**
   * Build slots for an atomic commit at `targetTimeNs`:
   * - Retained (`mode: "three-dee"`) panels each receive an owned VideoFrame handle.
   * - Imperative (`mode: "imperative"`) panels share ONE single borrowed VideoFrame (0 `.clone()`s across N panels!).
   * - Late-joining panels (`panelLastFrameSeq.get(panelId) !== frameSeq`) are hydrated even when
   *   `frameSeq` was already committed to earlier peers (Codex #12 fix!).
   */
  public commitForPanelsSplit(args: {
    targetTimeNs: bigint;
    retainedPanelIds: readonly string[];
    imperativePanelIds: readonly string[];
    panelLastFrameSeq: ReadonlyMap<string, number>;
    skewPolicy: SkewPolicy;
    nowMs?: number;
  }): TrackCommitResult {
    const { targetTimeNs, retainedPanelIds, imperativePanelIds, panelLastFrameSeq, skewPolicy } =
      args;
    const evaluation = this.evaluateAtTarget(targetTimeNs, skewPolicy, args.nowMs);
    const retainedSlots = new Map<string, TopicPresentationSlot>();

    if (!evaluation.ready) {
      const lagMs =
        this.lastCommitted != undefined
          ? Math.max(0, Number(targetTimeNs - this.lastCommitted.receiveTimeNs) / 1e6)
          : evaluation.stallDurationMs;
      const slot: TopicPresentationSlot = {
        status: "decoder_stalled",
        lastCommittedReceiveTimeNs: this.lastCommitted?.receiveTimeNs,
        stallDurationMs: evaluation.stallDurationMs,
        isCatchingUp: this.isolatedLagging ? true : undefined,
        lagMs: this.isolatedLagging ? lagMs : undefined,
      };
      for (const panelId of retainedPanelIds) {
        retainedSlots.set(panelId, slot);
      }
      return {
        retainedSlots,
        sharedImperativeSlot: imperativePanelIds.length > 0 ? slot : undefined,
        imperativePanelIds: [...imperativePanelIds],
      };
    }

    if (
      evaluation.status === "no_frame_before_t" ||
      evaluation.status === "waiting_keyframe" ||
      evaluation.status === "decoder_recovering" ||
      evaluation.status === "error"
    ) {
      const slot: TopicPresentationSlot =
        evaluation.status === "decoder_recovering"
          ? { status: "decoder_recovering", reason: evaluation.recoveringReason }
          : evaluation.status === "error"
            ? { status: "error", error: evaluation.error ?? "Video decode error" }
            : { status: evaluation.status };
      for (const panelId of retainedPanelIds) {
        retainedSlots.set(panelId, slot);
      }
      return {
        retainedSlots,
        sharedImperativeSlot: imperativePanelIds.length > 0 ? slot : undefined,
        imperativePanelIds: [...imperativePanelIds],
      };
    }

    const frameSeq = evaluation.frameSeq!;
    const event = evaluation.event!;
    const receiveTimeNs = evaluation.receiveTimeNs!;
    const mediaTimeNs = evaluation.mediaTimeNs!;
    const skewMs = evaluation.skewMs ?? 0;
    const clearDisplay = evaluation.status === "stale_source" && skewPolicy === "clear_on_stale";

    const hasInRing = this.ring.hasFrameSeq(frameSeq);
    const hasInPaused = !hasInRing && this.pausedFrame?.frameSeq === frameSeq;
    const hasPreview =
      !hasInRing && !hasInPaused && this.hasLivePreviewForSeq(frameSeq, receiveTimeNs);
    const livePreview = hasPreview ? this.activePreviewSlot : undefined;

    // Determine retained consumers needing an owned VideoFrame handle.
    const retainedNeedingFrame: string[] = [];
    for (const panelId of retainedPanelIds) {
      if (clearDisplay) {
        continue;
      }
      if (panelLastFrameSeq.get(panelId) !== frameSeq && (hasInRing || hasInPaused || hasPreview)) {
        retainedNeedingFrame.push(panelId);
      }
    }

    // Imperative panels share ONE single borrowed VideoFrame (or borrowed previewBitmap) across all N panels!
    const anyImperativeNeedsFrame =
      !clearDisplay &&
      (hasInRing || hasInPaused || hasPreview) &&
      imperativePanelIds.some((panelId) => panelLastFrameSeq.get(panelId) !== frameSeq);

    const imperativeUsesPreviewBitmap = anyImperativeNeedsFrame && livePreview != undefined;
    const totalHandlesNeeded =
      retainedNeedingFrame.length +
      (anyImperativeNeedsFrame && !imperativeUsesPreviewBitmap ? 1 : 0);
    let handlesIssued = 0;

    const checkoutOne = (): CheckedOutFrame | undefined => {
      handlesIssued++;
      const isLastHandle = handlesIssued === totalHandlesNeeded;
      if (hasInRing) {
        return this.ring.checkout(frameSeq, isLastHandle ? "transfer" : "clone");
      }
      if (hasInPaused && this.pausedFrame != undefined) {
        const cloned = this.clonePausedFrame();
        if (cloned == undefined) {
          return undefined;
        }
        return {
          frame: cloned.frame,
          event: cloned.event,
          receiveTimeNs: this.pausedFrame.receiveTimeNs,
          originalTimestampNs: this.pausedFrame.publishTimeNs,
          onFrameClosed: cloned.onFrameClosed,
        };
      }
      if (livePreview != undefined && this.decodedFrameCache != undefined) {
        const wrapped = this.decodedFrameCache.checkout(this.topic, livePreview.receiveTimeNs);
        if (wrapped != undefined) {
          return {
            frame: wrapped.frame,
            event: livePreview.event,
            receiveTimeNs: livePreview.receiveTimeNs,
            originalTimestampNs: livePreview.publishTimeNs,
            onFrameClosed: wrapped.onFrameClosed,
          };
        }
      }
      return undefined;
    };

    const checkedOutByRetained = new Map<string, CheckedOutFrame>();
    for (const panelId of retainedNeedingFrame) {
      const checkedOut = checkoutOne();
      if (checkedOut != undefined) {
        checkedOutByRetained.set(panelId, checkedOut);
      }
    }
    const sharedImperativeCheckedOut =
      anyImperativeNeedsFrame && !imperativeUsesPreviewBitmap ? checkoutOne() : undefined;

    const makeSlot = (
      checkedOut: CheckedOutFrame | undefined,
      preview?: PausedPreviewSlot,
    ): TopicPresentationSlot => {
      const unchanged = checkedOut == undefined && preview == undefined && !clearDisplay;
      if (evaluation.status === "stale_source") {
        return {
          status: "stale_source",
          frame: checkedOut?.frame,
          previewBitmap: checkedOut == undefined ? preview?.bitmap : undefined,
          logicalWidth: checkedOut == undefined ? preview?.logicalWidth : undefined,
          logicalHeight: checkedOut == undefined ? preview?.logicalHeight : undefined,
          unchanged,
          frameSeq,
          event,
          receiveTimeNs,
          mediaTimeNs,
          skewMs,
          reason: evaluation.staleReason ?? "source_gap",
          streamEnded: evaluation.streamEnded ?? false,
          clearDisplay,
          onFrameClosed: checkedOut?.onFrameClosed,
        };
      }
      return {
        status: "ready",
        frame: checkedOut?.frame,
        previewBitmap: checkedOut == undefined ? preview?.bitmap : undefined,
        logicalWidth: checkedOut == undefined ? preview?.logicalWidth : undefined,
        logicalHeight: checkedOut == undefined ? preview?.logicalHeight : undefined,
        unchanged,
        frameSeq,
        event,
        receiveTimeNs,
        mediaTimeNs,
        skewMs,
        isCatchingUp: this.isolatedLagging ? true : undefined,
        lagMs: this.isolatedLagging ? skewMs : undefined,
        reorderedTargetNs:
          this.usePresentationTime() && evaluation.isScrubPreview !== true && !this.isolatedLagging
            ? targetTimeNs
            : undefined,
        isScrubPreview: evaluation.isScrubPreview,
        onFrameClosed: checkedOut?.onFrameClosed,
      };
    };

    for (const panelId of retainedPanelIds) {
      retainedSlots.set(panelId, makeSlot(checkedOutByRetained.get(panelId)));
    }
    const sharedImperativeSlot =
      imperativePanelIds.length > 0
        ? makeSlot(
            sharedImperativeCheckedOut,
            imperativeUsesPreviewBitmap ? livePreview : undefined,
          )
        : undefined;

    // Advance committed frontier & prune strictly older ring entries to free GPU surfaces immediately.
    const committedRecord = this.knownBySeq.get(frameSeq);
    if (committedRecord != undefined) {
      this.lastCommitted = committedRecord;
    }
    if (this.ptsReorderDetected && committedRecord != undefined) {
      this.ring.pruneBeforeTimestamp(committedRecord.publishTimeNs);
      this.pruneKnownFramesByPresentation(committedRecord.presentationTimeNs);
    } else {
      this.ring.pruneBefore(frameSeq);
      this.pruneKnownFrames(frameSeq);
    }
    this.pumpToWorker();

    return {
      retainedSlots,
      sharedImperativeSlot,
      imperativePanelIds: [...imperativePanelIds],
    };
  }

  /** Backward-compatible single-mode panel commit helper. */
  public commitForPanels(args: {
    targetTimeNs: bigint;
    panelIds: readonly string[];
    panelLastFrameSeq: ReadonlyMap<string, number>;
    skewPolicy: SkewPolicy;
    nowMs?: number;
  }): Map<string, TopicPresentationSlot> {
    return this.commitForPanelsSplit({
      targetTimeNs: args.targetTimeNs,
      retainedPanelIds: args.panelIds,
      imperativePanelIds: [],
      panelLastFrameSeq: args.panelLastFrameSeq,
      skewPolicy: args.skewPolicy,
      nowMs: args.nowMs,
    }).retainedSlots;
  }

  /** A transferred candidate was discarded before it reached the panel. */
  public discardUnpresentedFrame(): void {
    if (this.lastCommitted != undefined && !this.ring.hasFrameSeq(this.lastCommitted.frameSeq)) {
      this.nonRetainedSubmitted.add(this.lastCommitted.frameSeq);
      this.lastCommitted = undefined;
    }
  }

  /** Trigger warm-GOP recovery for a late-joining panel during playback if no frame is queued in ring. */
  public ensureHydratedForLateJoin(targetTimeNs: bigint): void {
    if (this.disposed || this.lastCommitted == undefined) {
      return;
    }
    if (
      this.ring.hasFrameSeq(this.lastCommitted.frameSeq) ||
      this.pausedFrame?.frameSeq === this.lastCommitted.frameSeq
    ) {
      return;
    }
    // If there are already upcoming frames decoding into ring, they will hydrate on the next tick.
    if (this.inflight.size > 0 || this.pendingQueue.size() > 0) {
      return;
    }
    // Otherwise (e.g. sparse/low-Hz camera), replay the warm GOP so the late-joining panel paints immediately!
    this.bumpTrackEpochAndResetDecoder();
    this.replayWarmGopAt(targetTimeNs, this.trackEpoch);
    this.pumpToWorker();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.state = "DISPOSED";
    this.clearScrubSettleTimer();
    this.clearActivePreviewSlot();
    this.afterTimestampReset = [];
    this.cancelActiveLookback();
    this.releaseSeekLock();
    this.releasePausedFrame();
    this.ring.clear();
    this.inflight.clear();
    this.lastReportedDecodeQueueSize = 0;
    this.lastDecodedAtMs = 0;
    this.pendingQueue.clear();
    this.postSeekPendingChunks = [];
    this.knownFrames.clear();
    this.knownBySeq.clear();
    this.nonRetainedSubmitted.clear();
    this.tier3SkippedSeqs.clear();
    this.cache.clearTopic(this.topic);
    this.decodedFrameCache?.clearTopic(this.topic);
    this.workerCachedGopStarts.clear();
    this.verifiedSeekCoverage.clear();
    this.pendingReplayFallback = undefined;
    this.diagnostics?.release(this.topic, this);
    if (this.session != undefined) {
      this.session.flushDiagnostics();
      this.session.close();
      this.session = undefined;
    }
    if (this.port != undefined) {
      // MessagePort requires null to clear its event handler.
      // eslint-disable-next-line no-restricted-syntax
      this.port.onmessage = null;
      this.port.close();
      this.port = undefined;
    }
    this.decoder?.terminate();
    this.decoder = undefined;
  }

  private initDecoder(): void {
    if (this.disposed) {
      return;
    }
    if (this.decodePool != undefined) {
      try {
        this.session = this.decodePool.openSession(this.topic, (ev) => {
          this.handlePoolEvent(ev);
        });
        this.decoderReady = true;
        this.decoderInitPromise = Promise.resolve();
      } catch (error) {
        log.error(`Failed to open pooled video decode session for ${this.topic}:`, error);
        this.fatalError = error instanceof Error ? error.message : String(error);
      }
      return;
    }

    if (this.decoderFactory == undefined) {
      return;
    }
    try {
      const decoder = this.decoderFactory();
      this.decoder = decoder;
      const channel = createMessageChannelCompat();
      this.port = channel.port1;
      channel.port1.onmessage = (event) => {
        this.handleWorkerMessage(event.data as WorkerStreamOutMessage);
      };
      this.decoderInitPromise = decoder
        .initStreamPort(channel.port2)
        .then(() => {
          if (this.disposed || this.decoder !== decoder) {
            return;
          }
          this.decoderReady = true;
          this.pumpToWorker();
        })
        .catch((error: unknown) => {
          if (!this.disposed && this.decoder === decoder) {
            log.error(`Failed to initialize video decoder stream port for ${this.topic}:`, error);
            this.fatalError = error instanceof Error ? error.message : String(error);
            this.onStateChange?.();
          }
        });
    } catch (error) {
      log.error(`Failed to construct video decoder for ${this.topic}:`, error);
      this.fatalError = error instanceof Error ? error.message : String(error);
    }
  }

  private bumpTrackEpochAndResetDecoder(): void {
    this.ring.clear();
    this.resetDecoderPreserveRing();
  }

  /**
   * Reset the WebCodecs decoder stream and advance `trackEpoch` WITHOUT clearing already-decoded /
   * cached frames sitting in `this.ring` (used when re-warming DPB after L2 cache hits or
   * `tryInstantSeek` while earlier targets remain valid in `this.ring`).
   */
  private resetDecoderPreserveRing(): void {
    this.trackEpoch++;
    this.inflight.clear();
    this.lastReportedDecodeQueueSize = 0;
    this.busyStartAtMs = undefined;
    this.lastProgressAtMs = this.now();
    this.warmGopKeyframeNs = undefined;
    this.warmLastSubmittedReceiveNs = undefined;
    this.warmChainIntact = false;
    this.decoderDpbSkipped = false;
    this.pendingReplayFallback = undefined;
    const epoch = this.trackEpoch;
    if (this.session != undefined) {
      this.session.flushDiagnostics();
      this.session.resetStream(epoch);
    } else if (this.decoder != undefined) {
      void this.decoder.resetStream(epoch).catch((error: unknown) => {
        if (!this.disposed) {
          log.warn(`resetStream failed for ${this.topic}:`, error);
        }
      });
    }
  }

  private fastParseFrame(msg: MessageEvent):
    | {
        isKeyframe: boolean;
        mayNeedRewrite: boolean;
        nalFlags: number;
        hasBFrames: boolean | undefined;
        format: "h264" | "h265";
        byteLength: number;
      }
    | undefined {
    const raw = msg.message as Partial<CompressedVideo> | undefined;
    if (
      raw == undefined ||
      !hasIntegerTime(raw.timestamp) ||
      typeof raw.frame_id !== "string" ||
      (raw.format !== "h264" && raw.format !== "h265")
    ) {
      return undefined;
    }
    const rawData = raw.data as Uint8Array | readonly number[] | undefined;
    if ((!(rawData instanceof Uint8Array) && !Array.isArray(rawData)) || rawData.length === 0) {
      return undefined;
    }

    // Reuse optional off-main-thread pre-scanned NAL metadata attached by source workers (`v2-data-mem`),
    // avoiding redundant main-thread `scanNalFast` work on 4-core Windows CPUs!
    const preScanned = readPreScannedNalMeta(msg);
    if (
      preScanned != undefined &&
      (preScanned.format == undefined || preScanned.format === raw.format)
    ) {
      const hasValidBitmask =
        typeof preScanned.nalFlags === "number" &&
        (preScanned.nalFlags & NalFlags.AnnexB) !== 0 &&
        (preScanned.nalFlags & NalFlags.Malformed) === 0;
      const nalFlags = hasValidBitmask
        ? preScanned.nalFlags!
        : NalFlags.AnnexB |
          (preScanned.isKeyframe ? NalFlags.Keyframe : 0) |
          (preScanned.isDisposable === true ? NalFlags.Disposable : 0) |
          (preScanned.mayNeedRewrite === true ? NalFlags.MayNeedSpsRewrite : 0) |
          (preScanned.hasConfig === true ? NalFlags.HasSps | NalFlags.HasPps : 0);
      return {
        isKeyframe: hasValidBitmask ? (nalFlags & NalFlags.Keyframe) !== 0 : preScanned.isKeyframe,
        mayNeedRewrite: hasValidBitmask
          ? (nalFlags & NalFlags.MayNeedSpsRewrite) !== 0
          : preScanned.mayNeedRewrite === true,
        nalFlags,
        hasBFrames: preScanned.hasBFrames,
        format: raw.format,
        byteLength: preScanned.byteLength ?? rawData.length,
      };
    }

    const bytes = rawData instanceof Uint8Array ? rawData : Uint8Array.from(rawData);
    const scan = scanNalFast(
      raw.format,
      bytes,
      raw.format === "h265" ? this.hevcPpsMap : undefined,
      MAIN_THREAD_SCAN_OPTIONS,
    );
    if ((scan.flags & NalFlags.AnnexB) === 0) {
      return undefined;
    }
    if ((scan.flags & NalFlags.Malformed) !== 0) {
      // Fallback for synthetic ultra-short test payloads without slice header bytes.
      const legacy = parseVideoFrameInfo(msg);
      if (legacy == undefined) {
        return undefined;
      }
      return {
        isKeyframe: legacy.isKeyframe,
        mayNeedRewrite: legacy.mayNeedRewrite,
        nalFlags: NalFlags.AnnexB | (legacy.isKeyframe ? NalFlags.Keyframe : 0),
        hasBFrames: undefined,
        format: raw.format,
        byteLength: bytes.byteLength,
      };
    }
    return {
      isKeyframe: (scan.flags & NalFlags.Keyframe) !== 0,
      mayNeedRewrite: (scan.flags & NalFlags.MayNeedSpsRewrite) !== 0,
      nalFlags: scan.flags,
      hasBFrames: scan.hasBFrames,
      format: raw.format,
      byteLength: bytes.byteLength,
    };
  }

  private ingestContinuousMessages(rawMessages: readonly MessageEvent<CompressedVideo>[]): void {
    if (this.afterTimestampReset.length > 0) {
      for (const raw of rawMessages) {
        this.afterTimestampReset.push(raw);
      }
      return;
    }

    const frames: VideoInputEvent[] = [];
    const preParsed = new Map<
      MessageEvent,
      | (PreParsedVideoFrameInfo & {
          nalFlags: number;
          hasBFrames?: boolean;
          format: "h264" | "h265";
        })
      | false
    >();

    for (let index = 0; index < rawMessages.length; index++) {
      const raw = rawMessages[index]!;
      if (raw.topic !== this.topic) {
        continue;
      }
      const normalized = normalizeInputEvent(raw);
      const receiveNs = toNanoSec(normalized.receiveTime);
      const publishNs = toNanoSec(normalized.message.timestamp);

      // Single-pass zero-alloc NAL scan (reused for B-frame safety, GOP cache, and pruning!).
      const parsed = this.fastParseFrame(normalized);
      const nalFlags = parsed?.nalFlags ?? 0;
      if (parsed != undefined) {
        preParsed.set(normalized, {
          isKeyframe: parsed.isKeyframe,
          mayNeedRewrite: parsed.mayNeedRewrite,
          byteLength: parsed.byteLength,
          nalFlags: parsed.nalFlags,
          hasBFrames: parsed.hasBFrames,
          format: parsed.format,
        });
        if (parsed.hasBFrames === true || (nalFlags & NalFlags.IsBSlice) !== 0) {
          this.streamHasBFrames = true;
        }
      } else {
        preParsed.set(normalized, false);
      }

      const hasValidPublishTime = hasIntegerTime(
        (raw.message as Partial<CompressedVideo>).timestamp,
      );

      // Tier-2 B-Frame safe publish-timestamp regression detection:
      // Real B-frame streams have small negative PTS steps in decode order; NEVER treat those as
      // camera restarts! Genuine camera restarts (non-B-frame stream, >1s jump, or receiveTime regression)
      // still cleanly trigger a decoder reset.
      const publishRegressed =
        hasValidPublishTime &&
        this.maxObservedPublishTimeNs != undefined &&
        publishNs < this.maxObservedPublishTimeNs;
      if (publishRegressed) {
        const isBSliceOrDisposable = (nalFlags & (NalFlags.IsBSlice | NalFlags.Disposable)) !== 0;
        const isBFrameReorder =
          (this.streamHasBFrames || isBSliceOrDisposable) &&
          this.maxObservedPublishTimeNs! - publishNs <= B_FRAME_MAX_REORDER_DIP_NS &&
          (this.lastObservedInputReceiveNs == undefined ||
            receiveNs >= this.lastObservedInputReceiveNs);
        if (!isBFrameReorder) {
          this.afterTimestampReset = rawMessages.slice(index);
          break;
        }
        // Real PTS<maxPTS B-frame reordering detected -> switch presentation selection & ring eviction to PTS order!
        this.enablePtsReorderMode();
      } else if (hasValidPublishTime) {
        this.maxObservedPublishTimeNs = publishNs;
      }
      this.lastObservedInputReceiveNs = receiveNs;

      if (!hasValidPublishTime) {
        this.incompleteSources.set(normalized, raw);
      }
      frames.push(normalized);
    }

    if (frames.length === 0) {
      return;
    }

    const lookupFrameInfo: VideoFrameInfoLookup = (msg) => {
      const cached = preParsed.get(msg);
      if (cached != undefined) {
        return cached === false ? undefined : cached;
      }
      const fromGop = this.cache.getFrameInfo(msg);
      if (fromGop != undefined) {
        return fromGop;
      }
      return parseVideoFrameInfo(msg);
    };

    // When using legacy decoderFactory (unit tests without worker diagnostics), keep main-thread diagnostics.
    // When using DecodeWorkerPool (production), worker pushes throttled `diagnostics-delta` off main thread!
    if (this.session == undefined && this.diagnostics != undefined) {
      const diagnostics = this.diagnostics;
      const run = diagnostics.claimRun(
        this.topic,
        this,
        this.diagnosticRun,
        this.lastInspectedReceiveTimeNs,
      );
      if (run != undefined) {
        this.diagnosticRun = run;
        for (const frame of frames) {
          const receiveNs = toNanoSec(frame.receiveTime);
          if (
            this.lastInspectedReceiveTimeNs != undefined &&
            receiveNs <= this.lastInspectedReceiveTimeNs
          ) {
            continue;
          }
          const sourceEvent = this.incompleteSources.get(frame) ?? frame;
          diagnostics.inspect(this.topic, sourceEvent, this.diagnosticRun);
          this.lastInspectedReceiveTimeNs = receiveNs;
        }
      }
    }

    // Update VideoGopCache (with KeyframeTimeIndex) without re-scanning NAL units.
    if (this.cacheNeedsKeyframe) {
      const suffix = sliceFromLastKeyframe(frames, lookupFrameInfo);
      if (suffix.length > 0 && lookupFrameInfo(suffix[0]!)?.isKeyframe === true) {
        this.cache.addFrameRange(suffix, lookupFrameInfo);
        this.cacheNeedsKeyframe = false;
      }
    } else {
      this.cache.addFrames(frames, lookupFrameInfo);
    }

    // Append valid decodable frames to knownFrames + pendingQueue & update O(1) frequency estimate.
    for (const frame of frames) {
      const cachedInfo = preParsed.get(frame);
      if (cachedInfo === false || cachedInfo == undefined) {
        continue;
      }
      const receiveTimeNs = toNanoSec(frame.receiveTime);
      const publishTimeNs = toNanoSec(frame.message.timestamp);
      this.invalidateVerifiedSeekCoverageOver(receiveTimeNs);

      const prevKnown = this.knownFrames.peekLast();
      if (prevKnown != undefined && sameVideoFrameMessage(prevKnown.event, frame)) {
        continue;
      }

      if (
        this.lastObservedReceiveTimeNs != undefined &&
        receiveTimeNs > this.lastObservedReceiveTimeNs
      ) {
        const deltaMs = Number(receiveTimeNs - this.lastObservedReceiveTimeNs) / 1e6;
        if (deltaMs > 0.5 && deltaMs < 10_000) {
          this.frameIntervalMsSamples.push(deltaMs);
        }
      }
      this.lastObservedReceiveTimeNs = receiveTimeNs;

      if (cachedInfo.isKeyframe) {
        this.currentGopId++;
      }
      this.lastFormat = cachedInfo.format;

      const hasValidPublishTime = !this.incompleteSources.has(frame);
      const presentationTimeNs = this.computePresentationTimeNs({
        receiveTimeNs,
        publishTimeNs,
        hasValidPublishTime,
        isKeyframe: cachedInfo.isKeyframe,
      });
      // When B-frame reordering is declared by SPS/slices and a future-PTS reference frame
      // (e.g. P3 at recv=33ms, pts=99ms) arrives BEFORE its following B-frames in an incremental
      // batch, enable PTS-order presentation immediately so P3 is never prematurely displayed!
      if (
        this.streamHasBFrames &&
        hasValidPublishTime &&
        this.ptsClockOffsetNs != undefined &&
        presentationTimeNs > receiveTimeNs
      ) {
        this.enablePtsReorderMode();
      }
      const record: TrackChunkRecord = {
        frameSeq: this.nextFrameSeq++,
        event: normalizeCompressedVideoEvent(frame),
        receiveTimeNs,
        publishTimeNs,
        presentationTimeNs,
        hasValidPublishTime,
        format: cachedInfo.format,
        isKeyframe: cachedInfo.isKeyframe,
        mayNeedRewrite: cachedInfo.mayNeedRewrite,
        nalFlags: cachedInfo.nalFlags,
        gopId: this.currentGopId,
      };
      this.knownFrames.push(record);
      this.knownBySeq.set(record.frameSeq, record);
      this.pendingQueue.push(record);
    }

    while (this.knownFrames.size() > MAX_KNOWN_FRAMES) {
      const evicted = this.knownFrames.shift();
      if (evicted != undefined) {
        this.knownBySeq.delete(evicted.frameSeq);
        this.nonRetainedSubmitted.delete(evicted.frameSeq);
        this.tier3SkippedSeqs.delete(evicted.frameSeq);
      }
    }

    if (!this.visible) {
      this.trimPendingWhileHidden();
    }
    if (this.state === "IDLE") {
      this.state = "STREAMING_CONTINUOUS";
    }
  }

  private trimPendingWhileHidden(): void {
    // While hidden, keep only from the latest keyframe in #pendingQueue so reveal is instant & memory bounded.
    if (this.pendingQueue.size() <= 1) {
      return;
    }
    let lastKeyIdx = -1;
    for (let i = this.pendingQueue.size() - 1; i >= 0; i--) {
      if (this.pendingQueue.at(i)!.isKeyframe) {
        lastKeyIdx = i;
        break;
      }
    }
    if (lastKeyIdx > 0) {
      this.pendingQueue.dropFront(lastKeyIdx);
      this.suspendedWhileHidden = true;
    }
  }

  private pumpToWorker(): void {
    if (
      this.disposed ||
      !this.decoderReady ||
      (this.session == undefined && this.decoder == undefined) ||
      this.state === "SEEK_RECOVERING" ||
      this.scrubPendingRefinement != undefined ||
      this.pendingQueue.size() === 0
    ) {
      return;
    }

    // Tier 0: Suspend decode submission completely while all subscribers are hidden!
    if (!this.visible) {
      this.suspendedWhileHidden = true;
      this.trimPendingWhileHidden();
      return;
    }

    // If waiting for keyframe, drop leading deltas that cannot be decoded without an IDR.
    if (this.needsKeyframe) {
      const keyIdx = this.pendingQueue.findIndex((item) => item.isKeyframe);
      if (keyIdx < 0) {
        this.pendingQueue.clear();
        return;
      }
      if (keyIdx > 0) {
        this.pendingQueue.dropFront(keyIdx);
      }
    }

    const targets = this.plannedTargetsNs;
    const pruningTargets =
      this.pruningTargetsNs.length >= targets.length ? this.pruningTargetsNs : targets;
    const maxPlannedTargetNs = targets.length > 0 ? targets[targets.length - 1]! : undefined;
    const maxPruningTargetNs =
      pruningTargets.length > 0 ? pruningTargets[pruningTargets.length - 1]! : maxPlannedTargetNs;
    const firstTargetNs = targets[0];

    const submittedRecords: Array<{ record: TrackChunkRecord; retainOutput: boolean }> = [];

    let inflightRetained = 0;
    for (const item of this.inflight.values()) {
      if (item.retainOutput) {
        inflightRetained++;
      }
    }

    const maxInflight = Math.max(2, this.config.maxInflightChunks);
    const maxSlots = this.ring.getMaxSlots();

    // Isolated slow-camera catch-up boost: if this single camera is catching up asynchronously and
    // a newer IDR keyframe already sits in #pendingQueue at or before T_1, jump directly to that IDR
    // instead of decoding stale frames behind the playback clock!
    if (this.isolatedLagging && firstTargetNs != undefined && this.pendingQueue.size() > 1) {
      let latestEligibleKeyIdx = -1;
      for (let i = this.pendingQueue.size() - 1; i >= 1; i--) {
        const item = this.pendingQueue.at(i)!;
        if (item.isKeyframe && item.receiveTimeNs <= firstTargetNs) {
          latestEligibleKeyIdx = i;
          break;
        }
      }
      if (latestEligibleKeyIdx > 0) {
        for (let k = 0; k < latestEligibleKeyIdx; k++) {
          const skipped = this.pendingQueue.shift()!;
          this.nonRetainedSubmitted.add(skipped.frameSeq);
        }
        this.warmChainIntact = false;
        this.decoderDpbSkipped = false;
      }
    }

    // On PTS-reordered B-frame streams (ptsReorderDetected === true), allow a DPB reorder lookahead
    // allowance past maxPlannedTargetNs so WebCodecs naturally receives the 2-4 trailing chunks
    // that flush reordered P-frames out of the internal HW DPB! NEVER extend past maxPlannedTargetNs
    // when ptsReorderDetected === false (monotonic PTS disposable-B streams would otherwise drop
    // future frames past maxPlannedTargetNs into nonRetainedSubmitted and trigger mid-stream resets!).
    const bframeDpbAllowanceNs = this.getBFrameReorderAllowanceNs();
    const effectiveMaxSubmitNs =
      maxPlannedTargetNs != undefined && this.ptsReorderDetected
        ? maxPlannedTargetNs + bframeDpbAllowanceNs
        : maxPlannedTargetNs;

    while (
      this.pendingQueue.size() > 0 &&
      this.inflight.size + submittedRecords.length < maxInflight
    ) {
      const current = this.pendingQueue.peek()!;

      // Do not pre-submit or speculatively prune frames beyond the active lookahead submission window;
      // wait until target slots shift so EWMA speed deceleration or pause+step never hits dropped frames!
      if (effectiveMaxSubmitNs != undefined && current.receiveTimeNs > effectiveMaxSubmitNs) {
        break;
      }

      // Tier 1b (100% Lossless Dead GOP-Tail Pruning — Extended 1.5–2.0s Compressed-Only Horizon!):
      // Decoupled from DecodedSlotRing `maxSlots = 2` (0 extra GPU surfaces!):
      // Once `current` enters the active submission window (`<= effectiveMaxSubmitNs`), if a newer IDR
      // sits in `#pendingQueue` within the 1.5–2.0s compressed pruning horizon (`nextKey <= maxPruningTargetNs`)
      // and ZERO projected presentation targets fall in `[current.receiveTimeNs, nextKey.receiveTimeNs)`,
      // drop ALL dead tail P-frames BEFORE decode()!
      if (
        maxPruningTargetNs != undefined &&
        pruningTargets.length > 0 &&
        this.pendingQueue.size() > 1 &&
        (!this.ptsReorderDetected || current.presentationTimeNs <= current.receiveTimeNs)
      ) {
        const nextKeyIdx = this.findNextKeyframeIndexInPending(1);
        if (nextKeyIdx > 0) {
          const nextKey = this.pendingQueue.at(nextKeyIdx)!;
          if (
            nextKey.receiveTimeNs <= maxPruningTargetNs &&
            !hasPlannedTargetInHalfOpen(
              pruningTargets,
              current.receiveTimeNs,
              nextKey.receiveTimeNs,
            )
          ) {
            for (let k = 0; k < nextKeyIdx; k++) {
              const skipped = this.pendingQueue.shift()!;
              this.nonRetainedSubmitted.add(skipped.frameSeq);
            }
            this.warmChainIntact = false;
            continue;
          }
        }
      }

      // Deferred silent-SW-fallback teardown at clean GOP boundary: release broker HW lease and
      // recreate worker decoder to "prefer-software" simultaneously once prior GOP drains!
      if (
        current.isKeyframe &&
        this.pendingSwFallbackOnCollapse &&
        this.session != undefined &&
        this.decodePool != undefined
      ) {
        if (this.inflight.size > 0 || submittedRecords.length > 0) {
          break;
        }
        this.pendingSwFallbackOnCollapse = false;
        if (this.decodePool.broker.reportThroughputCollapse?.(this.topic) === true) {
          this.trackEpoch++;
          this.session.recreateDecoder(this.trackEpoch, "prefer-software");
        }
      }

      // Dynamic HW promotion check at GOP boundary: if a peer camera released an HW decoder slot,
      // wait until prior-GOP inflight frames drain (`inflight.size === 0 && submittedRecords.length === 0`)
      // before recreating the decoder so ZERO prior-GOP frames are dropped or orphaned!
      if (
        current.isKeyframe &&
        this.session != undefined &&
        this.decodePool?.broker.getHwSlotReleaseGeneration != undefined &&
        this.decodePool.broker.tryPromoteToHardware != undefined
      ) {
        const gen = this.decodePool.broker.getHwSlotReleaseGeneration();
        if (gen !== this.lastCheckedBrokerGen) {
          const canPromote =
            this.decodePool.broker.canPromoteToHardware != undefined
              ? this.decodePool.broker.canPromoteToHardware(this.topic)
              : this.inflight.size === 0 && submittedRecords.length === 0;
          if (!canPromote) {
            if (this.decodePool.broker.canPromoteToHardware != undefined) {
              this.lastCheckedBrokerGen = gen;
            }
          } else if (this.inflight.size > 0 || submittedRecords.length > 0) {
            // Drain prior GOP cleanly before promoting at this keyframe boundary!
            break;
          } else {
            this.lastCheckedBrokerGen = gen;
            const promoted = this.decodePool.broker.tryPromoteToHardware(this.topic);
            if (promoted != undefined) {
              this.trackEpoch++;
              this.session.recreateDecoder(this.trackEpoch, promoted);
            }
          }
        }
      }

      const next = this.pendingQueue.at(1);
      let retainOutput = true;

      if (targets.length > 0) {
        if (this.ptsReorderDetected) {
          // B-frame PTS-reordered streams: determine retention by monotonic presentation order
          // across the local reorder window so future-PTS P-frames (e.g. P3 before B1/B2) are
          // retained for their true presentation target while superseded B-frames drop pre-decode!
          retainOutput = this.isBFrameTargetWinnerInPending(targets);
        } else if (next != undefined) {
          let isTargetWinner = false;
          for (let ti = 0; ti < targets.length; ti++) {
            // Level 2 per-track cadence widening: skip odd future targets past T_1 while still
            // decoding non-keyframe P-frames for smooth intra-GOP motion!
            if (this.degradationLevel === 2 && ti > 0 && (ti & 1) === 1 && targets.length > 2) {
              continue;
            }
            const targetNs = targets[ti]!;
            if (current.receiveTimeNs <= targetNs && next.receiveTimeNs > targetNs) {
              isTargetWinner = true;
              break;
            }
          }
          retainOutput = isTargetWinner;
        } else {
          const isForFirstTarget =
            firstTargetNs != undefined && current.receiveTimeNs <= firstTargetNs;
          let futureTarget: bigint | undefined;
          for (const targetNs of targets) {
            if (targetNs >= current.receiveTimeNs) {
              futureTarget = targetNs;
              break;
            }
          }
          if (
            !isForFirstTarget &&
            futureTarget != undefined &&
            !this.sourceExhausted &&
            (this.sourceWatermarkNs == undefined || this.sourceWatermarkNs < futureTarget) &&
            this.inflight.size + submittedRecords.length >= 2
          ) {
            break;
          }
          retainOutput = true;
        }
      }

      // Level 3 (Temporary Per-Track HW Saturation Keyframe-Aligned Fast-Forward):
      // ONLY active on this specific overloaded track and auto-probes recovery every ~1.2s!
      if (this.degradationLevel === 3) {
        if (!current.isKeyframe) {
          this.pendingQueue.shift();
          this.tier3SkippedSeqs.add(current.frameSeq);
          this.warmChainIntact = false;
          continue;
        }
        // Under L3 FF, always retain the IDR so every target <= next IDR has a crisp decoded keyframe!
        retainOutput = true;
      }

      // Tier 1a (100% Lossless Disposable Non-Reference Drop — ALWAYS ON):
      // Drop non-retained non-reference frames (`nal_ref_idc === 0` / HEVC `*_N`) BEFORE slab packing & decode()!
      if (!retainOutput && (current.nalFlags & NalFlags.Disposable) !== 0) {
        this.pendingQueue.shift();
        this.nonRetainedSubmitted.add(current.frameSeq);
        continue;
      }

      // Enforce GPU surface cap: never allow ring + inflight retained frames to exceed maxSlots,
      // except always allow T_1's frame so the imminent commit can never starve!
      const isUrgentFirstTarget =
        firstTargetNs != undefined && current.receiveTimeNs <= firstTargetNs;
      if (
        retainOutput &&
        !isUrgentFirstTarget &&
        this.ring.getSize() + inflightRetained >= maxSlots
      ) {
        break;
      }

      // Deferred DPB warmup after L2 cache hits / tryInstantSeek:
      // Placed AFTER Tier 1b / L3 / Tier 1a / maxSlots so we NEVER reset or warm up a GOP prefix
      // while the ring is already full (`>= maxSlots`) and upcoming targets in `pendingQueue` can
      // still be served from L2 once a ring slot drains!
      if (this.decoderDpbSkipped && !current.isKeyframe) {
        if (
          !isUrgentFirstTarget &&
          this.decodedFrameCache != undefined &&
          this.ring.getSize() + inflightRetained >= maxSlots
        ) {
          break;
        }
        if (submittedRecords.length > 0 || this.inflight.size > 0) {
          break;
        }
        this.resetDecoderPreserveRing();
        const warmupPrefix = this.buildWarmupPrefixBefore(current.receiveTimeNs);
        if (warmupPrefix == undefined || warmupPrefix.length === 0) {
          this.needsKeyframe = true;
          break;
        }
        this.needsKeyframe = false;
        this.warmGopKeyframeNs = warmupPrefix[0]!.receiveTimeNs;
        this.warmChainIntact = true;
        for (const prefixRecord of warmupPrefix) {
          submittedRecords.push({ record: prefixRecord, retainOutput: false });
        }
      }

      this.pendingQueue.shift();
      if (current.isKeyframe) {
        this.needsKeyframe = false;
        this.decoderDpbSkipped = false;
        this.warmGopKeyframeNs = current.receiveTimeNs;
        this.warmChainIntact = true;
        if (this.state === "ERROR_RECOVERING" || this.state === "HANG_RESETTING") {
          this.state = "STREAMING_CONTINUOUS";
          this.recoveringReason = undefined;
        }
      }
      this.warmLastSubmittedReceiveNs = current.receiveTimeNs;

      submittedRecords.push({ record: current, retainOutput });
      if (retainOutput) {
        inflightRetained++;
      } else {
        this.nonRetainedSubmitted.add(current.frameSeq);
      }
    }

    if (submittedRecords.length === 0) {
      return;
    }

    // Zero-RAM Playback: NEVER run VideoFrame.copyTo() or populate DecodedFrameCache during playback!
    // Decoder stays optimizeForLatency=true unconditionally so FFmpeg SW / silent DXVA->SW fallback
    // never enables multi-frame thread buffering that deadlocks small lookahead rings.
    this.submitRecords(submittedRecords, this.trackEpoch, {
      cacheAllInGop: false,
      cacheRetainedFrames: false,
    });
  }

  private submitRecords(
    submittedRecords: ReadonlyArray<{ record: TrackChunkRecord; retainOutput: boolean }>,
    epoch: number,
    options?: {
      cacheAllInGop?: boolean;
      cacheCopyMinReceiveTimeNs?: bigint;
      cacheRetainedFrames?: boolean;
      cacheResizeWidth?: number;
      flushBFrames?: boolean;
      skipSubmittedCount?: boolean;
    },
  ): void {
    const nowMs = this.now();
    if (this.inflight.size === 0) {
      this.lastProgressAtMs = nowMs;
      this.busyStartAtMs = nowMs;
    }
    if (options?.skipSubmittedCount !== true) {
      this.diagnostics?.recordChunksSubmitted(submittedRecords.length);
    }
    for (const { record, retainOutput } of submittedRecords) {
      if (record.isKeyframe) {
        this.workerCachedGopStarts.add(record.receiveTimeNs);
        if (this.workerCachedGopStarts.size > 128) {
          const oldest = this.workerCachedGopStarts.values().next().value;
          if (oldest != undefined) {
            this.workerCachedGopStarts.delete(oldest);
          }
        }
      }
      if (record.frameSeq >= 0) {
        this.inflight.set(record.frameSeq, {
          ...record,
          epoch,
          retainOutput,
          submittedAtMs: nowMs,
        });
      }
    }

    if (this.session != undefined && this.decodePool != undefined) {
      const items: SubmitSlabItem[] = new Array(submittedRecords.length);
      for (let i = 0; i < submittedRecords.length; i++) {
        const { record, retainOutput } = submittedRecords[i]!;
        items[i] = {
          frameSeq: record.frameSeq,
          receiveTimeNs: record.receiveTimeNs,
          publishTimeNs: record.hasValidPublishTime ? record.publishTimeNs : undefined,
          format: record.format,
          data: record.event.message.data,
          nalFlags: record.nalFlags,
          retainOutput,
          gopId: record.gopId,
        };
      }
      const hwAccel = this.decodePool.broker.acquireHint(
        this.topic,
        submittedRecords[0]!.record.format,
        this.priority,
        this.config.h264HardwareAcceleration,
      );
      this.session.submitBatch({
        epoch,
        items,
        hwAccel,
        cacheAllInGop: options?.cacheAllInGop,
        cacheCopyMinReceiveTimeNs: options?.cacheCopyMinReceiveTimeNs,
        cacheRetainedFrames: options?.cacheRetainedFrames,
        cacheResizeWidth: options?.cacheResizeWidth,
        flushBFrames: options?.flushBFrames,
      });
      return;
    }

    if (this.decoder != undefined) {
      const toSubmit: StreamVideoChunkInput[] = submittedRecords.map(
        ({ record, retainOutput }) => ({
          frame: record.event.message,
          receiveTimeNs: record.receiveTimeNs,
          frameSeq: record.frameSeq,
          retainOutput,
          frameInfo: {
            type: record.isKeyframe ? "key" : "delta",
            mayNeedRewrite: record.mayNeedRewrite,
          },
        }),
      );
      void this.decoder
        .submitStreamChunks({
          epoch,
          chunks: toSubmit,
          h264HardwareAcceleration: this.config.h264HardwareAcceleration,
        })
        .catch((error: unknown) => {
          if (!this.disposed && epoch === this.trackEpoch) {
            this.handleDecoderFailure(
              epoch,
              submittedRecords[0]!.record.frameSeq,
              error instanceof Error ? error.message : String(error),
              "decoder-error",
            );
          }
        });
    }
  }

  private handlePoolEvent(ev: TopicDecoderEvent): void {
    if (ev.type === "diagnostics-delta") {
      if (!this.disposed) {
        this.diagnostics?.applyWorkerDelta(ev.delta);
      }
      return;
    }

    if (ev.type === "cached-frame-bitmap") {
      if (!this.disposed && this.pausedMode && this.decodedFrameCache != undefined) {
        const event = this.resolveEventForReceiveTime(ev.frameSeq, ev.receiveTimeNs);
        const priority =
          ev.isKeyframe || this.anchorReceiveTimes.has(ev.receiveTimeNs) ? "anchor" : "normal";
        this.decodedFrameCache.putBitmap({
          topic: this.topic,
          receiveTimeNs: ev.receiveTimeNs,
          publishTimeNs: ev.originalTimestampNs,
          isKeyframe: ev.isKeyframe,
          priority,
          event,
          metadata: event == undefined ? { format: this.lastFormat } : undefined,
          bitmap: ev.bitmap,
          logicalWidth: ev.logicalWidth,
          logicalHeight: ev.logicalHeight,
          byteSize: ev.byteSize,
        });
      } else {
        try {
          ev.bitmap.close();
        } catch {
          // Ignore double-close errors.
        }
      }
      return;
    }

    if (ev.type === "cached-frame-planes") {
      if (!this.disposed && this.pausedMode && this.decodedFrameCache != undefined) {
        const event = this.resolveEventForReceiveTime(ev.frameSeq, ev.receiveTimeNs);
        const priority =
          ev.isKeyframe || this.anchorReceiveTimes.has(ev.receiveTimeNs) ? "anchor" : "normal";
        this.decodedFrameCache.putPlanes({
          topic: this.topic,
          receiveTimeNs: ev.receiveTimeNs,
          publishTimeNs: ev.originalTimestampNs,
          isKeyframe: ev.isKeyframe,
          priority,
          event,
          metadata: event == undefined ? { format: this.lastFormat } : undefined,
          planes: ev.planes,
        });
      }
      return;
    }

    if (ev.type === "replay-gop-miss") {
      if (this.disposed || ev.epoch !== this.trackEpoch) {
        return;
      }
      const fallback = this.pendingReplayFallback;
      this.pendingReplayFallback = undefined;
      if (fallback?.epoch === ev.epoch) {
        // Worker evicted or pruned this GOP -> seamlessly re-submit from main-thread cache without
        // double-counting `totalChunksSubmitted`!
        this.inflight.clear();
        this.lastReportedDecodeQueueSize = 0;
        this.submitRecords(fallback.records, ev.epoch, {
          cacheAllInGop: fallback.cacheAllInGop,
          cacheCopyMinReceiveTimeNs: fallback.cacheCopyMinReceiveTimeNs,
          cacheRetainedFrames: fallback.cacheAllInGop && this.pausedMode,
          cacheResizeWidth: fallback.cacheResizeWidth,
          flushBFrames: fallback.flushBFrames,
          skipSubmittedCount: true,
        });
      }
      return;
    }

    if (this.disposed || ev.epoch !== this.trackEpoch) {
      if (ev.type === "decoded-frame") {
        closeVideoFrameSafe(ev.frame);
      }
      return;
    }

    const nowMs = this.now();

    if (ev.type === "decoded-frame") {
      this.lastProgressAtMs = nowMs;
      this.lastDecodedAtMs = nowMs;
      this.lastReportedDecodeQueueSize = ev.decodeQueueSize;
      this.pendingReplayFallback = undefined;
      this.tracker.acquired();
      const inflight = this.inflight.get(ev.frameSeq);
      this.inflight.delete(ev.frameSeq);

      // Piggybacked progress completion for non-retained chunks ONLY (preserving retained B-frame
      // out-of-order entries in #inflight until their own decoded-frame event arrives!).
      let droppedNonPresented = ev.droppedSinceLast;
      let completedCount = 1;
      for (const [seq, item] of this.inflight.entries()) {
        if (!item.retainOutput && seq <= ev.lastCompletedFrameSeq) {
          this.inflight.delete(seq);
          completedCount++;
          if (ev.droppedSinceLast === 0) {
            droppedNonPresented++;
          }
        }
      }
      const effectiveCompletedCount = Math.max(completedCount, 1 + ev.droppedSinceLast);
      this.diagnostics?.recordFramesDecoded(effectiveCompletedCount);
      this.completeSeqAccounting(
        Math.max(ev.frameSeq, ev.lastCompletedFrameSeq),
        inflight,
        nowMs,
        effectiveCompletedCount,
        ev.workerBusyMs,
      );

      const event = inflight?.event ?? this.knownBySeq.get(ev.frameSeq)?.event;
      if (event == undefined) {
        closeVideoFrameSafe(ev.frame);
        this.tracker.closed();
        return;
      }

      const decodeMsFromSubmit =
        ev.pureDecodeMs ??
        (inflight != undefined
          ? Math.max(0, nowMs - inflight.submittedAtMs)
          : Math.max(0, ev.decodedAtMs - ev.submittedAtMs));
      this.diagnostics?.recordDecodeFromSubmit(this.topic, decodeMsFromSubmit, droppedNonPresented);

      this.ring.insert({
        epoch: ev.epoch,
        frameSeq: ev.frameSeq,
        receiveTimeNs: ev.receiveTimeNs,
        originalTimestampNs: ev.originalTimestampNs,
        frame: ev.frame,
        event,
        submittedAtMs: inflight?.submittedAtMs ?? ev.submittedAtMs,
        decodedAtMs: nowMs,
      });

      if (this.state === "ERROR_RECOVERING" || this.state === "HANG_RESETTING") {
        this.state = "STREAMING_CONTINUOUS";
        this.recoveringReason = undefined;
      }

      this.pumpToWorker();
      this.onStateChange?.();
      return;
    }

    if (ev.type === "progress") {
      this.lastReportedDecodeQueueSize = ev.decodeQueueSize;
      this.handleProgressEvent(
        ev.lastCompletedFrameSeq,
        ev.droppedSinceLast,
        nowMs,
        ev.workerBusyMs,
      );
      return;
    }

    this.handleDecoderFailure(ev.epoch, ev.frameSeq, ev.message, ev.type);
  }

  private resolveEventForReceiveTime(
    frameSeq: number,
    receiveTimeNs: bigint,
  ): MessageEvent<CompressedVideo> | undefined {
    const bySeq = this.knownBySeq.get(frameSeq);
    if (bySeq?.receiveTimeNs === receiveTimeNs) {
      return bySeq.event;
    }
    if (this.pendingReplayFallback != undefined) {
      for (const item of this.pendingReplayFallback.records) {
        if (item.record.receiveTimeNs === receiveTimeNs) {
          return item.record.event;
        }
      }
    }
    const gop = this.cache.framesForReceiveTime(this.topic, fromNanoSec(receiveTimeNs));
    const tail = gop?.at(-1) as MessageEvent<CompressedVideo> | undefined;
    if (tail != undefined && toNanoSec(tail.receiveTime) === receiveTimeNs) {
      return normalizeCompressedVideoEvent(normalizeInputEvent(tail));
    }
    return undefined;
  }

  private scheduleMainThreadFrameCache(args: {
    frame: VideoFrame;
    event: MessageEvent<CompressedVideo>;
    receiveTimeNs: bigint;
    publishTimeNs: bigint;
    isKeyframe: boolean;
  }): void {
    const { frame, event, receiveTimeNs, publishTimeNs, isKeyframe } = args;
    let cloned: VideoFrame | undefined;
    try {
      cloned = frame.clone();
    } catch {
      return;
    }
    this.mainThreadCopyInflight++;
    void captureVideoFramePlanes(cloned)
      .then((planes) => {
        if (planes != undefined && !this.disposed && this.decodedFrameCache != undefined) {
          this.decodedFrameCache.putPlanes({
            topic: this.topic,
            receiveTimeNs,
            publishTimeNs,
            isKeyframe,
            event,
            planes,
          });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        closeVideoFrameSafe(cloned);
        this.mainThreadCopyInflight = Math.max(0, this.mainThreadCopyInflight - 1);
      });
  }

  private handleWorkerMessage(msg: WorkerStreamOutMessage): void {
    if (this.disposed) {
      if (msg.type === "decoded-frame") {
        closeVideoFrameSafe(msg.frame);
      }
      return;
    }

    if (msg.epoch !== this.trackEpoch) {
      if (msg.type === "decoded-frame") {
        closeVideoFrameSafe(msg.frame);
      }
      return;
    }

    const nowMs = this.now();

    if (msg.type === "decoded-frame") {
      this.lastProgressAtMs = nowMs;
      this.lastDecodedAtMs = nowMs;
      this.tracker.acquired();
      const inflight = this.inflight.get(msg.frameSeq);
      this.inflight.delete(msg.frameSeq);
      this.diagnostics?.recordFramesDecoded(1);
      this.completeSeqAccounting(msg.frameSeq, inflight, nowMs, 1);

      const event = inflight?.event ?? this.knownBySeq.get(msg.frameSeq)?.event;
      if (event == undefined) {
        closeVideoFrameSafe(msg.frame);
        this.tracker.closed();
        return;
      }

      const decodeMsFromSubmit =
        inflight != undefined
          ? Math.max(0, nowMs - inflight.submittedAtMs)
          : Math.max(0, msg.decodedAtMs - msg.submittedAtMs);
      this.diagnostics?.recordDecodeFromSubmit(this.topic, decodeMsFromSubmit, 0);

      // Off-surface capture for legacy decoderFactory path ONLY during paused backward-step micro-ring!
      if (
        this.pausedMode &&
        this.pausedBackwardMicroRingActive &&
        this.decodedFrameCache != undefined &&
        !this.decodedFrameCache.has(this.topic, msg.receiveTimeNs) &&
        canCopyVideoFrameToPlanes(msg.frame) &&
        this.mainThreadCopyInflight < 2 &&
        typeof msg.frame.clone === "function"
      ) {
        this.scheduleMainThreadFrameCache({
          frame: msg.frame,
          event,
          receiveTimeNs: msg.receiveTimeNs,
          publishTimeNs: msg.originalTimestampNs,
          isKeyframe: inflight?.isKeyframe === true,
        });
      }

      this.ring.insert({
        epoch: msg.epoch,
        frameSeq: msg.frameSeq,
        receiveTimeNs: msg.receiveTimeNs,
        originalTimestampNs: msg.originalTimestampNs,
        frame: msg.frame,
        event,
        submittedAtMs: inflight?.submittedAtMs ?? msg.submittedAtMs,
        decodedAtMs: nowMs,
      });

      if (this.state === "ERROR_RECOVERING" || this.state === "HANG_RESETTING") {
        this.state = "STREAMING_CONTINUOUS";
        this.recoveringReason = undefined;
      }

      this.pumpToWorker();
      this.onStateChange?.();
      return;
    }

    if (msg.type === "progress") {
      this.handleProgressEvent(msg.lastCompletedFrameSeq, 0, nowMs);
      return;
    }

    this.handleDecoderFailure(msg.epoch, msg.frameSeq, msg.message, msg.type);
  }

  private handleProgressEvent(
    lastCompletedFrameSeq: number,
    reportedDropped: number,
    nowMs: number,
    workerBusyMs?: number,
  ): void {
    this.lastProgressAtMs = nowMs;
    let droppedNonPresented = 0;
    let completedCount = 0;
    let latestCompletedInflight: InflightChunk | undefined;
    for (const [seq, item] of this.inflight.entries()) {
      if (!item.retainOutput && seq <= lastCompletedFrameSeq) {
        this.inflight.delete(seq);
        completedCount++;
        droppedNonPresented++;
        if (latestCompletedInflight == undefined || seq > latestCompletedInflight.frameSeq) {
          latestCompletedInflight = item;
        }
      }
    }
    const effectiveDropped = Math.max(droppedNonPresented, reportedDropped);
    const decodedDelta = Math.max(1, completedCount, reportedDropped);
    this.diagnostics?.recordFramesDecoded(decodedDelta);
    this.completeSeqAccounting(
      lastCompletedFrameSeq,
      latestCompletedInflight,
      nowMs,
      decodedDelta,
      workerBusyMs,
    );
    if (effectiveDropped > 0) {
      this.diagnostics?.recordDecodeFromSubmit(
        this.topic,
        latestCompletedInflight != undefined
          ? Math.max(0, nowMs - latestCompletedInflight.submittedAtMs)
          : 0,
        effectiveDropped,
      );
    }
    this.pumpToWorker();
    this.onStateChange?.();
  }

  private completeSeqAccounting(
    completedSeq: number,
    inflight: InflightChunk | undefined,
    nowMs: number,
    framesDecoded: number,
    workerBusyMs?: number,
  ): void {
    if (completedSeq > this.lastCompletedFrameSeq) {
      this.lastCompletedFrameSeq = completedSeq;
    }
    if (inflight != undefined) {
      const mediaNs = inflight.receiveTimeNs;
      if (
        this.lastCompletedMediaNs != undefined &&
        mediaNs > this.lastCompletedMediaNs &&
        (workerBusyMs != undefined || this.busyStartAtMs != undefined)
      ) {
        const mediaMs = Number(mediaNs - this.lastCompletedMediaNs) / 1e6;
        // Prefer pure worker-side decoder busy time (decoupled from main-thread/rAF latency).
        const busyMs =
          workerBusyMs != undefined && Number.isFinite(workerBusyMs) && workerBusyMs > 0
            ? Math.max(0.2, workerBusyMs)
            : Math.max(0.5, nowMs - (this.busyStartAtMs ?? nowMs));
        if (mediaMs > 0 && mediaMs < 10_000) {
          this.throughputSamples.push({ atMs: nowMs, mediaMs, busyMs, framesDecoded });
          if (this.throughputSamples.size() > MAX_THROUGHPUT_SAMPLES) {
            this.throughputSamples.shift();
          }
        }
      }
      this.lastCompletedMediaNs = mediaNs;
      this.busyStartAtMs = this.inflight.size > 0 ? nowMs : undefined;
    } else if (this.inflight.size === 0) {
      this.busyStartAtMs = undefined;
    }
  }

  private handleDecoderFailure(
    epoch: number,
    frameSeq: number,
    message: string,
    kind: "codec-reclaimed" | "decoder-error" | "out-of-order",
  ): void {
    if (this.disposed || epoch !== this.trackEpoch) {
      return;
    }
    playbackPerformanceMetrics.recordPlaybackWindowDecoderError();
    log.warn(`Video track ${this.topic} ${kind} at frameSeq=${frameSeq}: ${message}`);

    const failedRecord = this.inflight.get(frameSeq) ?? this.knownBySeq.get(frameSeq);
    const sameCorruptRetry =
      kind === "decoder-error" &&
      failedRecord != undefined &&
      this.lastErrorFrame != undefined &&
      sameVideoFrameMessage(this.lastErrorFrame, failedRecord.event);
    this.lastErrorFrame = kind === "decoder-error" ? failedRecord?.event : undefined;

    this.state = "ERROR_RECOVERING";
    this.recoveringReason = kind;
    this.trackEpoch++;
    this.ring.clear();
    this.inflight.clear();
    this.lastReportedDecodeQueueSize = 0;
    this.busyStartAtMs = undefined;
    this.lastProgressAtMs = this.now();
    this.warmGopKeyframeNs = undefined;
    this.warmLastSubmittedReceiveNs = undefined;
    this.warmChainIntact = false;

    const nextEpoch = this.trackEpoch;

    if (this.session != undefined && this.decodePool != undefined) {
      const hwAccel =
        kind === "codec-reclaimed"
          ? this.decodePool.broker.reportQuotaExceeded(this.topic)
          : this.decodePool.broker.acquireHint(
              this.topic,
              this.lastFormat,
              this.priority,
              this.config.h264HardwareAcceleration,
            );
      if (kind === "codec-reclaimed" || kind === "decoder-error") {
        this.session.recreateDecoder(nextEpoch, hwAccel);
      } else {
        this.session.resetStream(nextEpoch);
      }
      if (!sameCorruptRetry && failedRecord != undefined) {
        const recovered = this.replayWarmGopAt(failedRecord.receiveTimeNs, nextEpoch);
        if (recovered) {
          this.pumpToWorker();
          this.onStateChange?.();
          return;
        }
      }
      this.needsKeyframe = true;
      this.pumpToWorker();
      this.onStateChange?.();
      return;
    }

    const recreateOp =
      kind === "codec-reclaimed" || kind === "decoder-error"
        ? this.decoder?.recreateDecoder(nextEpoch)
        : this.decoder?.resetStream(nextEpoch);

    void Promise.resolve(recreateOp)
      .then(() => {
        if (this.disposed || this.trackEpoch !== nextEpoch) {
          return;
        }
        if (!sameCorruptRetry && failedRecord != undefined) {
          const recovered = this.replayWarmGopAt(failedRecord.receiveTimeNs, nextEpoch);
          if (recovered) {
            this.pumpToWorker();
            this.onStateChange?.();
            return;
          }
        }
        this.needsKeyframe = true;
        this.pumpToWorker();
        this.onStateChange?.();
      })
      .catch((error: unknown) => {
        if (!this.disposed && this.trackEpoch === nextEpoch) {
          this.fatalError = error instanceof Error ? error.message : String(error);
          this.onStateChange?.();
        }
      });

    this.onStateChange?.();
  }

  private handleHardHang(targetTimeNs: bigint, nowMs: number): void {
    if (this.state === "HANG_RESETTING") {
      return;
    }
    playbackPerformanceMetrics.recordPlaybackWindowDecoderError();
    log.warn(
      `Video track ${this.topic} hard decoder hang (>=${this.config.hardDecoderHangMs}ms); isolating and recreating decoder`,
    );
    this.state = "HANG_RESETTING";
    this.recoveringReason = "hard_hang";
    this.trackEpoch++;
    this.ring.clear();
    this.inflight.clear();
    this.lastReportedDecodeQueueSize = 0;
    this.busyStartAtMs = undefined;
    this.lastProgressAtMs = nowMs;
    this.needsKeyframe = true;
    this.warmGopKeyframeNs = undefined;
    this.warmLastSubmittedReceiveNs = undefined;
    this.warmChainIntact = false;

    const nextEpoch = this.trackEpoch;
    if (this.session != undefined && this.decodePool != undefined) {
      const hwAccel = this.decodePool.broker.acquireHint(
        this.topic,
        this.lastFormat,
        this.priority,
        this.config.h264HardwareAcceleration,
      );
      this.session.recreateDecoder(nextEpoch, hwAccel);
      const sourceNs = this.findLatestKnownAtOrBefore(targetTimeNs)?.receiveTimeNs;
      const recovered = this.replayWarmGopAt(sourceNs ?? targetTimeNs, nextEpoch);
      if (!recovered) {
        this.needsKeyframe = true;
      }
      this.pumpToWorker();
      this.onStateChange?.();
      return;
    }

    void this.decoder
      ?.recreateDecoder(nextEpoch)
      .then(() => {
        if (this.disposed || this.trackEpoch !== nextEpoch) {
          return;
        }
        const sourceNs = this.findLatestKnownAtOrBefore(targetTimeNs)?.receiveTimeNs;
        const recovered = this.replayWarmGopAt(sourceNs ?? targetTimeNs, nextEpoch);
        if (!recovered) {
          this.needsKeyframe = true;
        }
        this.pumpToWorker();
        this.onStateChange?.();
      })
      .catch((error: unknown) => {
        if (!this.disposed && this.trackEpoch === nextEpoch) {
          this.fatalError = error instanceof Error ? error.message : String(error);
          this.onStateChange?.();
        }
      });
    this.onStateChange?.();
  }

  /**
   * Build strictly preceding GOP warmup records (`receiveTimeNs < beforeReceiveTimeNs`) from
   * `VideoGopCache` using sentinel `frameSeq: -1` so `pumpToWorker` can re-warm a skipped DPB
   * without duplicating `current` or clearing valid cached/decoded entries in `this.ring`.
   */
  private buildWarmupPrefixBefore(beforeReceiveTimeNs: bigint): TrackChunkRecord[] | undefined {
    const gop = this.cache.framesForReceiveTime(this.topic, fromNanoSec(beforeReceiveTimeNs));
    if (gop == undefined || gop.length === 0) {
      return undefined;
    }
    const prefix: TrackChunkRecord[] = [];
    for (const rawEvent of gop) {
      const recvNs = toNanoSec(rawEvent.receiveTime);
      if (recvNs >= beforeReceiveTimeNs) {
        break;
      }
      const event = rawEvent as MessageEvent<CompressedVideo>;
      const sourceEvent = this.incompleteSources.get(event) ?? event;
      const hasValidPublishTime = hasIntegerTime(
        (sourceEvent.message as Partial<CompressedVideo>).timestamp,
      );
      const normalized = normalizeCompressedVideoEvent(normalizeInputEvent(event));
      const cachedMeta = this.cache.getFrameInfo(event);
      const needsFastParse =
        cachedMeta?.nalFlags == undefined ||
        ((cachedMeta.nalFlags & NalFlags.HasSps) !== 0 && cachedMeta.hasBFrames == undefined);
      const fastMeta = needsFastParse ? this.fastParseFrame(normalized) : undefined;
      const isKeyframe = cachedMeta?.isKeyframe ?? fastMeta?.isKeyframe;
      const mayNeedRewrite = cachedMeta?.mayNeedRewrite ?? fastMeta?.mayNeedRewrite;
      if (isKeyframe == undefined || mayNeedRewrite == undefined) {
        continue;
      }
      const nalFlags =
        cachedMeta?.nalFlags ??
        fastMeta?.nalFlags ??
        (isKeyframe ? NalFlags.AnnexB | NalFlags.Keyframe : NalFlags.AnnexB);
      if (
        cachedMeta?.hasBFrames === true ||
        fastMeta?.hasBFrames === true ||
        (nalFlags & NalFlags.IsBSlice) !== 0
      ) {
        this.streamHasBFrames = true;
      }
      if ((nalFlags & NalFlags.Disposable) !== 0) {
        continue;
      }
      const format = normalized.message.format === "h265" ? "h265" : "h264";
      prefix.push({
        frameSeq: -1,
        event: normalized,
        receiveTimeNs: recvNs,
        publishTimeNs: toNanoSec(normalized.message.timestamp),
        presentationTimeNs: this.computePresentationTimeNs({
          receiveTimeNs: recvNs,
          publishTimeNs: toNanoSec(normalized.message.timestamp),
          hasValidPublishTime,
          isKeyframe,
        }),
        hasValidPublishTime,
        format,
        isKeyframe,
        mayNeedRewrite,
        nalFlags,
        gopId: this.currentGopId,
      });
    }
    return prefix.length > 0 && prefix[0]!.isKeyframe ? prefix : undefined;
  }

  private replayWarmGopAt(targetTimeNs: bigint, expectedTrackEpoch: number): boolean {
    if (
      (this.session == undefined && this.decoder == undefined) ||
      !this.decoderReady ||
      this.trackEpoch !== expectedTrackEpoch
    ) {
      return false;
    }
    const gop = this.cache.seekAndReturnFramesForReceiveTime(this.topic, fromNanoSec(targetTimeNs));
    if (gop == undefined || gop.length === 0) {
      return false;
    }

    const replayedItems: Array<{ record: TrackChunkRecord; retainOutput: boolean }> = [];
    for (let i = 0; i < gop.length; i++) {
      const event = gop[i] as MessageEvent<CompressedVideo>;
      const sourceEvent = this.incompleteSources.get(event) ?? event;
      const hasValidPublishTime = hasIntegerTime(
        (sourceEvent.message as Partial<CompressedVideo>).timestamp,
      );
      const normalized = normalizeCompressedVideoEvent(normalizeInputEvent(event));
      const cachedMeta = this.cache.getFrameInfo(event);
      const needsFastParse =
        cachedMeta?.nalFlags == undefined ||
        ((cachedMeta.nalFlags & NalFlags.HasSps) !== 0 && cachedMeta.hasBFrames == undefined);
      const fastMeta = needsFastParse ? this.fastParseFrame(normalized) : undefined;
      const isKeyframe = cachedMeta?.isKeyframe ?? fastMeta?.isKeyframe;
      const mayNeedRewrite = cachedMeta?.mayNeedRewrite ?? fastMeta?.mayNeedRewrite;
      if (isKeyframe == undefined || mayNeedRewrite == undefined) {
        continue;
      }
      const nalFlags =
        cachedMeta?.nalFlags ??
        fastMeta?.nalFlags ??
        (isKeyframe ? NalFlags.AnnexB | NalFlags.Keyframe : NalFlags.AnnexB);
      if (
        cachedMeta?.hasBFrames === true ||
        fastMeta?.hasBFrames === true ||
        (nalFlags & NalFlags.IsBSlice) !== 0
      ) {
        this.streamHasBFrames = true;
      }
      const isLast = i === gop.length - 1;
      // Drop non-target disposable frames even during warm GOP replay!
      if (!isLast && (nalFlags & NalFlags.Disposable) !== 0) {
        continue;
      }
      const format = normalized.message.format === "h265" ? "h265" : "h264";
      if (isKeyframe) {
        this.currentGopId++;
      }
      const record: TrackChunkRecord = {
        frameSeq: this.nextFrameSeq++,
        event: normalized,
        receiveTimeNs: toNanoSec(normalized.receiveTime),
        publishTimeNs: toNanoSec(normalized.message.timestamp),
        presentationTimeNs: this.computePresentationTimeNs({
          receiveTimeNs: toNanoSec(normalized.receiveTime),
          publishTimeNs: toNanoSec(normalized.message.timestamp),
          hasValidPublishTime,
          isKeyframe,
        }),
        hasValidPublishTime,
        format,
        isKeyframe,
        mayNeedRewrite,
        nalFlags,
        gopId: this.currentGopId,
      };
      replayedItems.push({ record, retainOutput: isLast });
    }
    if (replayedItems.length === 0) {
      return false;
    }

    const lastReplayedReceiveNs = replayedItems[replayedItems.length - 1]!.record.receiveTimeNs;
    const futureExisting: TrackChunkRecord[] = [];
    for (const item of this.knownFrames) {
      if (item.receiveTimeNs > lastReplayedReceiveNs) {
        futureExisting.push(item);
      }
    }
    futureExisting.sort((a, b) =>
      a.receiveTimeNs < b.receiveTimeNs ? -1 : a.receiveTimeNs > b.receiveTimeNs ? 1 : 0,
    );
    const futureRecords: TrackChunkRecord[] = [];
    for (const item of futureExisting) {
      const prev = futureRecords.at(-1);
      if (prev != undefined && sameVideoFrameMessage(prev.event, item.event)) {
        continue;
      }
      if (item.isKeyframe) {
        this.currentGopId++;
      }
      futureRecords.push({
        ...item,
        frameSeq: this.nextFrameSeq++,
        gopId: this.currentGopId,
      });
    }

    this.needsKeyframe = false;
    this.nonRetainedSubmitted.clear();
    this.tier3SkippedSeqs.clear();
    this.knownFrames.clear();
    this.knownBySeq.clear();
    this.pendingQueue.clear();

    for (const { record, retainOutput } of replayedItems) {
      this.knownFrames.push(record);
      this.knownBySeq.set(record.frameSeq, record);
      if (!retainOutput) {
        this.nonRetainedSubmitted.add(record.frameSeq);
      }
    }
    for (const record of futureRecords) {
      this.knownFrames.push(record);
      this.knownBySeq.set(record.frameSeq, record);
      this.pendingQueue.push(record);
    }
    while (this.knownFrames.size() > MAX_KNOWN_FRAMES) {
      const evicted = this.knownFrames.shift();
      if (evicted != undefined) {
        this.knownBySeq.delete(evicted.frameSeq);
      }
    }

    const firstReplayed = replayedItems[0]!.record;
    const lastReplayed = replayedItems[replayedItems.length - 1]!.record;
    if (firstReplayed.isKeyframe) {
      this.warmGopKeyframeNs = firstReplayed.receiveTimeNs;
      this.warmLastSubmittedReceiveNs = lastReplayed.receiveTimeNs;
      this.warmChainIntact = true;
    }
    this.updateObservedPublishBounds(replayedItems);
    this.lastObservedInputReceiveNs = lastReplayed.receiveTimeNs;

    this.submitRecords(replayedItems, expectedTrackEpoch);
    return true;
  }

  private async recoverSeek(
    generation: number,
    targetNs: bigint,
    backfillMessages: readonly MessageEvent<CompressedVideo>[],
  ): Promise<void> {
    const targetTime = fromNanoSec(targetNs);
    const coordinatorEpoch = this.coordinatorEpoch;
    const warmForwardPlan = this.pendingWarmForwardSeek;
    this.pendingWarmForwardSeek = undefined;

    try {
      await this.decoderInitPromise;
      if (
        this.disposed ||
        generation !== this.seekGeneration ||
        coordinatorEpoch !== this.coordinatorEpoch
      ) {
        return;
      }

      const normalizedBackfill = backfillMessages.map((msg) => {
        const normalized = normalizeInputEvent(msg);
        if (!hasIntegerTime((msg.message as Partial<CompressedVideo>).timestamp)) {
          this.incompleteSources.set(normalized, msg);
        }
        return normalized;
      });
      const preParsed = new Map<MessageEvent, PreParsedVideoFrameInfo | false>();
      const lookupFrameInfo: VideoFrameInfoLookup = (msg) => {
        const cached = preParsed.get(msg);
        if (cached != undefined) {
          return cached === false ? undefined : cached;
        }
        const fromGop = this.cache.getFrameInfo(msg);
        if (fromGop != undefined) {
          preParsed.set(msg, fromGop);
          return fromGop;
        }
        const parsed = this.fastParseFrame(msg);
        preParsed.set(
          msg,
          parsed != undefined
            ? {
                isKeyframe: parsed.isKeyframe,
                mayNeedRewrite: parsed.mayNeedRewrite,
                byteLength: parsed.byteLength,
                nalFlags: parsed.nalFlags,
                hasBFrames: parsed.hasBFrames,
              }
            : false,
        );
        return parsed;
      };

      let frames: MessageEvent[] | undefined;
      const targetBackfill = normalizedBackfill.at(-1);
      const validBackfillTarget =
        targetBackfill != undefined &&
        toNanoSec(targetBackfill.receiveTime) <= targetNs &&
        lookupFrameInfo(targetBackfill) != undefined
          ? targetBackfill
          : undefined;
      if (validBackfillTarget != undefined) {
        const cached = this.cache.seekAndReturnFramesForReceiveTime(
          this.topic,
          validBackfillTarget.receiveTime,
        );
        const cachedTarget = cached?.at(-1);
        if (cachedTarget != undefined && sameVideoFrameMessage(cachedTarget, validBackfillTarget)) {
          playbackPerformanceMetrics.recordGopCacheLookup("hit");
          this.diagnostics?.recordGopCacheLookup("hit");
          frames = cached;
          this.cache.addFrames(normalizedBackfill, lookupFrameInfo);
        } else {
          playbackPerformanceMetrics.recordGopCacheLookup("miss");
          this.diagnostics?.recordGopCacheLookup("miss");
          let keyIdx = normalizedBackfill.length - 1;
          while (keyIdx >= 0 && lookupFrameInfo(normalizedBackfill[keyIdx]!)?.isKeyframe !== true) {
            keyIdx--;
          }
          if (keyIdx >= 0) {
            frames = normalizedBackfill.slice(keyIdx);
            this.cache.addFrames(frames, lookupFrameInfo);
          }
        }
      } else {
        const cached = this.cache.seekAndReturnFramesForReceiveTime(this.topic, targetTime);
        if (cached != undefined && cached.length > 0) {
          playbackPerformanceMetrics.recordGopCacheLookup("hit");
          this.diagnostics?.recordGopCacheLookup("hit");
          frames = cached;
        } else {
          playbackPerformanceMetrics.recordGopCacheLookup("miss");
          this.diagnostics?.recordGopCacheLookup("miss");
        }
      }

      // Optimistic warm intra-GOP forward step fast-path (e.g. paused ArrowRight before frame k+1
      // enters VideoGopCache):
      // - Self-contained IDR keyframe: feed directly onto warm decoder (0 resets, 0 range reads!).
      // - Non-keyframe delta: NEVER guess from frame interval (jitter can hide intermediate P-frames
      //   and corrupt DPB!). Query ONLY the tiny exact range `(afterReceiveNs, targetTime]` to prove
      //   zero intermediate deltas are skipped before feeding the warm live decoder & VideoGopCache.
      let usedOptimisticWarmDelta = false;
      let optimisticReadTimedOut = false;
      if (
        (frames == undefined || frames.length === 0) &&
        warmForwardPlan?.optimisticForward === true &&
        validBackfillTarget != undefined
      ) {
        const backfillRecvNs = toNanoSec(validBackfillTarget.receiveTime);
        const backfillInfo = lookupFrameInfo(validBackfillTarget);
        const hasBSlice =
          backfillInfo?.hasBFrames === true ||
          ((backfillInfo?.nalFlags ?? 0) & NalFlags.IsBSlice) !== 0;
        if (
          backfillInfo != undefined &&
          !hasBSlice &&
          backfillRecvNs > warmForwardPlan.afterReceiveNs
        ) {
          if (backfillInfo.isKeyframe) {
            // Clean GOP boundary IDR right on the warm decoder (0 resets, 0 lookback reads!).
            frames = [validBackfillTarget];
            this.cache.addFrame(validBackfillTarget, backfillInfo);
            usedOptimisticWarmDelta = true;
          } else if (
            this.requestCoalescedRange != undefined ||
            this.subscribeMessageRange != undefined
          ) {
            const metricsSeekId = playbackPerformanceMetrics.captureActiveSeek();
            const deltaRangeStart = fromNanoSec(warmForwardPlan.afterReceiveNs + 1n);
            const rawRange = await this.readRangeWithRetries(
              generation,
              deltaRangeStart,
              targetTime,
              metricsSeekId,
            );
            if (
              // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
              this.disposed ||
              generation !== this.seekGeneration ||
              coordinatorEpoch !== this.coordinatorEpoch
            ) {
              return;
            }
            if (rawRange == undefined) {
              // Range exhausted the retry budget (stalled/timed out): do NOT repeat stalled reads via lookbackFrames.
              optimisticReadTimedOut = true;
            } else if (rawRange.length > 0) {
              const parsedDeltas: Array<{
                event: MessageEvent<CompressedVideo>;
                info: NonNullable<ReturnType<TopicVideoTrack["fastParseFrame"]>>;
              }> = [];
              let hasBInRange = false;
              let lastKeyIdx = -1;
              const sortedRange = mergeFramesByReceiveTime(rawRange, []);
              for (const rawEv of sortedRange) {
                if (rawEv.topic !== this.topic) {
                  continue;
                }
                const recvNs = toNanoSec(rawEv.receiveTime);
                if (recvNs <= warmForwardPlan.afterReceiveNs || recvNs > targetNs) {
                  continue;
                }
                const info = this.fastParseFrame(rawEv);
                if (info == undefined) {
                  continue;
                }
                const norm = normalizeCompressedVideoEvent(
                  normalizeInputEvent(rawEv as MessageEvent<CompressedVideo>),
                );
                if (info.hasBFrames === true || (info.nalFlags & NalFlags.IsBSlice) !== 0) {
                  hasBInRange = true;
                  break;
                }
                if (info.isKeyframe) {
                  lastKeyIdx = parsedDeltas.length;
                }
                parsedDeltas.push({ event: norm, info });
              }
              const lastDelta = parsedDeltas[parsedDeltas.length - 1];
              if (
                !hasBInRange &&
                parsedDeltas.length > 0 &&
                parsedDeltas.length <= MAX_WARM_FORWARD_SEEK_DELTAS &&
                lastDelta != undefined &&
                toNanoSec(lastDelta.event.receiveTime) >= backfillRecvNs
              ) {
                for (const item of parsedDeltas) {
                  this.cache.addFrame(item.event, {
                    isKeyframe: item.info.isKeyframe,
                    mayNeedRewrite: item.info.mayNeedRewrite,
                    byteLength: item.info.byteLength,
                    nalFlags: item.info.nalFlags,
                    hasBFrames: item.info.hasBFrames,
                  });
                }
                const submitList = lastKeyIdx >= 0 ? parsedDeltas.slice(lastKeyIdx) : parsedDeltas;
                frames = submitList.map((item) => item.event);
                usedOptimisticWarmDelta = true;
              }
            }
          }
        }
      }

      const needsLookback = !optimisticReadTimedOut && (frames == undefined || frames.length === 0);
      if (
        needsLookback &&
        (this.requestCoalescedRange != undefined || this.subscribeMessageRange != undefined)
      ) {
        frames = await this.lookbackFrames(
          generation,
          targetTime,
          validBackfillTarget?.receiveTime,
        );
      }

      if (
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        this.disposed ||
        generation !== this.seekGeneration ||
        coordinatorEpoch !== this.coordinatorEpoch
      ) {
        return;
      }

      if (frames != undefined && frames.length > 0) {
        this.cacheNeedsKeyframe = false;
        this.needsKeyframe = false;

        // Seed frame-interval samples from recovered GOP so even a cold paused seek immediately
        // knows exact camera cadence for subsequent +1 warm forward steps!
        if (frames.length > 1) {
          for (let fi = 1; fi < frames.length; fi++) {
            const prevNs = toNanoSec(frames[fi - 1]!.receiveTime);
            const curNs = toNanoSec(frames[fi]!.receiveTime);
            if (curNs > prevNs) {
              const deltaMs = Number(curNs - prevNs) / 1e6;
              if (deltaMs > 0.5 && deltaMs < 10_000) {
                this.frameIntervalMsSamples.push(deltaMs);
              }
            }
          }
        }

        // Legacy main-thread diagnostics run restore (production worker reports via diagnostics-delta).
        if (this.session == undefined && !needsLookback && this.diagnostics != undefined) {
          const cachedRun = this.diagnostics.claimRun(this.topic, this, new VideoRun());
          if (cachedRun != undefined) {
            this.diagnosticRun = cachedRun;
            for (const frame of frames) {
              this.diagnostics.inspect(
                this.topic,
                frame as MessageEvent<CompressedVideo>,
                this.diagnosticRun,
              );
            }
            this.lastInspectedReceiveTimeNs = toNanoSec(frames[frames.length - 1]!.receiveTime);
          }
        }

        // Warm Intra-GOP Forward Seek: feed ONLY delta frames strictly > afterReceiveNs
        // (or a self-contained forward IDR keyframe right onto the warm live decoder with 0 resets!).
        let framesToSubmit = frames;
        let usedWarmForward = usedOptimisticWarmDelta;
        if (usedOptimisticWarmDelta) {
          framesToSubmit = frames;
        } else if (
          warmForwardPlan?.optimisticForward === true &&
          lookupFrameInfo(frames[0]!)?.isKeyframe === true &&
          toNanoSec(frames[0]!.receiveTime) > warmForwardPlan.afterReceiveNs &&
          frames.length <= MAX_WARM_FORWARD_SEEK_DELTAS
        ) {
          this.releasePausedFrame();
          framesToSubmit = frames;
          usedWarmForward = true;
        } else if (
          warmForwardPlan?.gopKeyframeNs === toNanoSec(frames[0]!.receiveTime) &&
          frames.filter((f) => toNanoSec(f.receiveTime) > warmForwardPlan.afterReceiveNs).length <=
            MAX_WARM_FORWARD_SEEK_DELTAS
        ) {
          const deltas = frames.filter(
            (f) => toNanoSec(f.receiveTime) > warmForwardPlan.afterReceiveNs,
          );
          if (deltas.length === 0) {
            const existingFrame = this.findLatestKnownAtOrBefore(targetNs);
            const hasSurface =
              existingFrame != undefined &&
              (this.ring.hasFrameSeq(existingFrame.frameSeq) ||
                this.pausedFrame?.frameSeq === existingFrame.frameSeq);
            if (hasSurface) {
              // Exact frame surface is still retained in #ring or #pausedFrame!
              this.sourceWatermarkNs =
                this.sourceWatermarkNs == undefined || targetNs > this.sourceWatermarkNs
                  ? targetNs
                  : this.sourceWatermarkNs;
              this.state = "STREAMING_CONTINUOUS";
              this.seekTargetNs = undefined;
              this.flushPostSeekPending();
              return;
            }
            // Decoded surface was already closed/consumed -> reset cleanly and re-decode the full GOP.
            this.releasePausedFrame();
            this.bumpTrackEpochAndResetDecoder();
            this.knownFrames.clear();
            this.knownBySeq.clear();
            this.nonRetainedSubmitted.clear();
            this.tier3SkippedSeqs.clear();
            this.lastCommitted = undefined;
            this.maxObservedPublishTimeNs = undefined;
            this.streamHasBFrames = false;
            this.ptsReorderDetected = false;
            this.ptsClockOffsetNs = undefined;
            this.ring.setPresentationOrderMode("seq");
          } else {
            framesToSubmit = deltas;
            usedWarmForward = true;
          }
        } else if (warmForwardPlan != undefined) {
          // Warm plan invalidated by backfill returning a different GOP -> reset cleanly now.
          this.releasePausedFrame();
          this.bumpTrackEpochAndResetDecoder();
          this.knownFrames.clear();
          this.knownBySeq.clear();
          this.nonRetainedSubmitted.clear();
          this.tier3SkippedSeqs.clear();
          this.lastCommitted = undefined;
          this.maxObservedPublishTimeNs = undefined;
          this.streamHasBFrames = false;
          this.ptsReorderDetected = false;
          this.ptsClockOffsetNs = undefined;
          this.ring.setPresentationOrderMode("seq");
        }

        // Determine if this paused seek is a local backward step inside the working neighborhood
        // (eligible for bounded trailing-window burst copy and exempt from Phase-1 IDR preview so
        // rapid ArrowLeft auto-repeat never flashes back to a stale keyframe!).
        const isLocalBackwardStep =
          this.pausedMode &&
          !usedWarmForward &&
          this.decodedFrameCache != undefined &&
          this.lastSeekBaselineRecvNs != undefined &&
          targetNs < this.lastSeekBaselineRecvNs &&
          this.lastSeekBaselineRecvNs - targetNs <= LOCAL_BACKWARD_STEP_MAX_GAP_NS &&
          framesToSubmit.length > 1;

        // Detect PTS reordering & resolve exact target across `framesToSubmit` BEFORE Phase-1 rapid
        // scrub preview AND BEFORE building `submitted`:
        // 1. If the exact resolved target is ALREADY in `DecodedFrameCache`, serve it immediately in
        //    <1ms with 0 decodes (never flashing a Phase-1 IDR preview or running a 60-frame refine!).
        // 2. Cold paused seeks on bf=2 enable PTS reorder mode before disposable B-frames are pruned.
        let resolvedTargetEvent = framesToSubmit[framesToSubmit.length - 1] as
          MessageEvent<CompressedVideo> | undefined;
        let sliceHasPtsReorder = this.ptsReorderDetected;
        if (framesToSubmit.length > 0) {
          let maxPub: bigint | undefined;
          let firstOffset: bigint | undefined;
          for (let i = 0; i < framesToSubmit.length; i++) {
            const ev = framesToSubmit[i] as MessageEvent<CompressedVideo>;
            const cachedEvInfo = lookupFrameInfo(ev);
            const needsFastEvInfo =
              cachedEvInfo == undefined ||
              (cachedEvInfo.nalFlags != undefined &&
                (cachedEvInfo.nalFlags & NalFlags.HasSps) !== 0 &&
                cachedEvInfo.hasBFrames == undefined);
            const fastEvInfo = needsFastEvInfo
              ? this.fastParseFrame(normalizeInputEvent(ev))
              : undefined;
            const evInfo = cachedEvInfo ?? fastEvInfo;
            const evFlags = evInfo?.nalFlags ?? fastEvInfo?.nalFlags ?? 0;
            if (
              evInfo?.hasBFrames === true ||
              fastEvInfo?.hasBFrames === true ||
              (evFlags & NalFlags.IsBSlice) !== 0
            ) {
              this.streamHasBFrames = true;
            }
            const rawTs = (ev.message as Partial<CompressedVideo>).timestamp;
            if (!hasIntegerTime(rawTs)) {
              continue;
            }
            const pubNs = toNanoSec(rawTs);
            const recvNs = toNanoSec(ev.receiveTime);
            if (i === 0 && evInfo?.isKeyframe === true) {
              firstOffset = pubNs - recvNs;
            }
            if (maxPub != undefined && pubNs < maxPub) {
              sliceHasPtsReorder = true;
            } else if (maxPub == undefined || pubNs > maxPub) {
              maxPub = pubNs;
            }
            if (this.streamHasBFrames && firstOffset != undefined && pubNs - firstOffset > recvNs) {
              sliceHasPtsReorder = true;
            }
          }
          if (firstOffset != undefined && this.ptsClockOffsetNs == undefined) {
            this.ptsClockOffsetNs = firstOffset;
          }
          if (sliceHasPtsReorder) {
            this.enablePtsReorderMode();
          }
          if (this.usePresentationTime()) {
            let bestEv: MessageEvent<CompressedVideo> | undefined;
            let bestPresNs: bigint | undefined;
            for (const rawEv of framesToSubmit) {
              const ev = rawEv as MessageEvent<CompressedVideo>;
              const recvNs = toNanoSec(ev.receiveTime);
              if (recvNs > targetNs) {
                break;
              }
              const rawTs = (ev.message as Partial<CompressedVideo>).timestamp;
              const presNs =
                hasIntegerTime(rawTs) && this.ptsClockOffsetNs != undefined
                  ? toNanoSec(rawTs) - this.ptsClockOffsetNs
                  : recvNs;
              if (presNs <= targetNs && (bestPresNs == undefined || presNs >= bestPresNs)) {
                bestPresNs = presNs;
                bestEv = ev;
              }
            }
            if (bestEv != undefined) {
              resolvedTargetEvent = bestEv;
            }
          }
        }

        const verifiedBackfillRecvNs =
          validBackfillTarget != undefined ? toNanoSec(validBackfillTarget.receiveTime) : undefined;

        if (
          this.pausedMode &&
          resolvedTargetEvent != undefined &&
          this.decodedFrameCache != undefined
        ) {
          const resolvedTargetRecvNs = toNanoSec(resolvedTargetEvent.receiveTime);
          const directHit = this.decodedFrameCache.checkoutPreview(
            this.topic,
            resolvedTargetRecvNs,
          );
          if (directHit != undefined) {
            this.diagnostics?.recordDecodedFrameCacheHit(1);
            const normalized = normalizeCompressedVideoEvent(
              normalizeInputEvent(resolvedTargetEvent),
            );
            const targetInfo =
              lookupFrameInfo(resolvedTargetEvent) ?? this.fastParseFrame(normalized);
            const targetRecvNs = resolvedTargetRecvNs;
            const targetPubNs = toNanoSec(normalized.message.timestamp);
            const targetHasValidPub = hasIntegerTime(
              (resolvedTargetEvent.message as Partial<CompressedVideo>).timestamp,
            );
            const record: TrackChunkRecord = {
              frameSeq: this.nextFrameSeq++,
              event: normalized,
              receiveTimeNs: targetRecvNs,
              publishTimeNs: targetPubNs,
              presentationTimeNs: this.computePresentationTimeNs({
                receiveTimeNs: targetRecvNs,
                publishTimeNs: targetPubNs,
                hasValidPublishTime: targetHasValidPub,
                isKeyframe: targetInfo?.isKeyframe === true,
              }),
              hasValidPublishTime: targetHasValidPub,
              format: normalized.message.format === "h265" ? "h265" : "h264",
              isKeyframe: targetInfo?.isKeyframe === true,
              mayNeedRewrite: targetInfo?.mayNeedRewrite === true,
              nalFlags:
                targetInfo?.nalFlags ??
                (targetInfo?.isKeyframe === true
                  ? NalFlags.AnnexB | NalFlags.Keyframe
                  : NalFlags.AnnexB),
              gopId: this.currentGopId,
            };
            this.knownFrames.push(record);
            this.knownBySeq.set(record.frameSeq, record);
            this.lastSeekBaselineRecvNs = targetRecvNs;
            this.maxObservedPublishTimeNs = targetHasValidPub ? targetPubNs : undefined;
            this.lastObservedInputReceiveNs = targetRecvNs;
            this.lastObservedReceiveTimeNs = targetRecvNs;
            if (!this.ptsReorderDetected && verifiedBackfillRecvNs === targetRecvNs) {
              this.recordVerifiedSeekCoverage(targetRecvNs, targetNs);
            }
            const hitNowMs = this.now();
            if (directHit.kind === "video-frame") {
              this.ring.insert({
                epoch: this.trackEpoch,
                frameSeq: record.frameSeq,
                receiveTimeNs: record.receiveTimeNs,
                originalTimestampNs: record.publishTimeNs,
                frame: directHit.frame,
                event: record.event,
                submittedAtMs: hitNowMs,
                decodedAtMs: hitNowMs,
              });
            } else {
              this.activePreviewSlot = {
                frameSeq: record.frameSeq,
                receiveTimeNs: record.receiveTimeNs,
                publishTimeNs: record.publishTimeNs,
                event: record.event,
                bitmap: directHit.bitmap,
                logicalWidth: directHit.logicalWidth,
                logicalHeight: directHit.logicalHeight,
                isFullRes: directHit.isFullRes,
              };
              if (!directHit.isFullRes) {
                this.scheduleFullResSettleUpgrade(record);
              }
            }
            this.warmChainIntact = false;
            this.decoderDpbSkipped = true;
            this.sourceWatermarkNs =
              this.sourceWatermarkNs == undefined || targetNs > this.sourceWatermarkNs
                ? targetNs
                : this.sourceWatermarkNs;
            this.state = "STREAMING_CONTINUOUS";
            this.seekTargetNs = undefined;
            this.flushPostSeekPending();
            return;
          }
        }

        // Two-Phase Coalesced Scrubbing (ONLY on L2 cache miss!): during rapid scrubbing (<80ms drags)
        // over a multi-frame GOP, decode ONLY the IDR immediately (Phase 1: 1-3ms TTFF, without
        // polluting L2 anchor slots!), then refine forward after 16ms settle WITHOUT resetting decoder!
        let submitSlice = framesToSubmit;
        let isPhase1ScrubPreview = false;
        if (
          this.rapidScrubActive &&
          !usedWarmForward &&
          !isLocalBackwardStep &&
          framesToSubmit.length > 2 &&
          lookupFrameInfo(framesToSubmit[0]!)?.isKeyframe === true
        ) {
          submitSlice = [framesToSubmit[0]!];
          isPhase1ScrubPreview = true;
          this.scheduleScrubRefinement(
            generation,
            coordinatorEpoch,
            targetNs,
            framesToSubmit,
            verifiedBackfillRecvNs,
          );
        }

        const submitted: Array<{ record: TrackChunkRecord; retainOutput: boolean }> = [];
        for (let i = 0; i < submitSlice.length; i++) {
          const rawEvent = submitSlice[i] as MessageEvent<CompressedVideo>;
          const sourceEvent = this.incompleteSources.get(rawEvent) ?? rawEvent;
          const hasValidPublishTime = hasIntegerTime(
            (sourceEvent.message as Partial<CompressedVideo>).timestamp,
          );
          const normalized = normalizeCompressedVideoEvent(normalizeInputEvent(rawEvent));
          const cachedInfo = lookupFrameInfo(rawEvent);
          const needsFastParse =
            cachedInfo == undefined ||
            (cachedInfo.nalFlags != undefined &&
              (cachedInfo.nalFlags & NalFlags.HasSps) !== 0 &&
              cachedInfo.hasBFrames == undefined);
          const fastInfo = needsFastParse ? this.fastParseFrame(normalized) : undefined;
          const info = cachedInfo ?? fastInfo;
          if (info == undefined) {
            continue;
          }
          const nalFlags =
            info.nalFlags ??
            fastInfo?.nalFlags ??
            (info.isKeyframe ? NalFlags.AnnexB | NalFlags.Keyframe : NalFlags.AnnexB);
          if (
            info.hasBFrames === true ||
            fastInfo?.hasBFrames === true ||
            (nalFlags & NalFlags.IsBSlice) !== 0
          ) {
            this.streamHasBFrames = true;
          }
          const format = normalized.message.format === "h265" ? "h265" : "h264";
          const isTarget = i === submitSlice.length - 1;
          const isResolvedTarget = rawEvent === resolvedTargetEvent;
          // Preserve disposable frames during local backward-step burst caching OR when the frame
          // itself is the PTS-order resolved target; drop non-target disposable frames pre-decode!
          if (
            !isTarget &&
            !isResolvedTarget &&
            !isLocalBackwardStep &&
            (nalFlags & NalFlags.Disposable) !== 0
          ) {
            continue;
          }
          if (info.isKeyframe) {
            this.currentGopId++;
          }
          this.lastFormat = format;
          const recvNs = toNanoSec(normalized.receiveTime);
          const pubNs = toNanoSec(normalized.message.timestamp);
          const presentationTimeNs = this.computePresentationTimeNs({
            receiveTimeNs: recvNs,
            publishTimeNs: pubNs,
            hasValidPublishTime,
            isKeyframe: info.isKeyframe,
          });
          if (
            this.streamHasBFrames &&
            hasValidPublishTime &&
            this.ptsClockOffsetNs != undefined &&
            presentationTimeNs > recvNs
          ) {
            this.enablePtsReorderMode();
          }
          const record: TrackChunkRecord = {
            frameSeq: this.nextFrameSeq++,
            event: normalized,
            receiveTimeNs: recvNs,
            publishTimeNs: pubNs,
            presentationTimeNs,
            hasValidPublishTime,
            format,
            isKeyframe: info.isKeyframe,
            mayNeedRewrite: info.mayNeedRewrite,
            nalFlags,
            gopId: this.currentGopId,
          };
          this.knownFrames.push(record);
          this.knownBySeq.set(record.frameSeq, record);
          submitted.push({ record, retainOutput: isTarget });
          if (!isTarget) {
            this.nonRetainedSubmitted.add(record.frameSeq);
          }
        }

        if (submitted.length > 0 && (this.session != undefined || this.decoder != undefined)) {
          const firstRecord = submitted[0]!.record;
          const lastRecord = submitted[submitted.length - 1]!.record;
          this.updateObservedPublishBounds(submitted);

          // On PTS-reordered B-frame streams, retain the presentation-order winner at targetNs
          // (and drop retention on future-PTS trailing P-frames while paused so only the true
          // presentation target is anchored and emitted!).
          let bestIdx = submitted.length - 1;
          if (this.usePresentationTime() && submitted.length > 1) {
            let bestPresNs: bigint | undefined;
            for (let i = 0; i < submitted.length; i++) {
              const rec = submitted[i]!.record;
              if (
                rec.receiveTimeNs <= targetNs &&
                rec.presentationTimeNs <= targetNs &&
                (bestPresNs == undefined || rec.presentationTimeNs >= bestPresNs)
              ) {
                bestPresNs = rec.presentationTimeNs;
                bestIdx = i;
              }
            }
            if (bestIdx !== submitted.length - 1) {
              submitted[bestIdx]!.retainOutput = true;
              this.nonRetainedSubmitted.delete(submitted[bestIdx]!.record.frameSeq);
              if (this.pausedMode && !isPhase1ScrubPreview) {
                submitted[submitted.length - 1]!.retainOutput = false;
                this.nonRetainedSubmitted.add(submitted[submitted.length - 1]!.record.frameSeq);
              }
            }
          }

          const shouldFlushBFrames =
            this.pausedMode && !isPhase1ScrubPreview && this.streamHasBFrames;
          if (firstRecord.isKeyframe) {
            this.warmGopKeyframeNs = firstRecord.receiveTimeNs;
            // Worker handles post-flush DPB warmup transparently from its GOP ring if playback resumes on a delta!
            this.warmChainIntact = !shouldFlushBFrames;
          }
          const anchorRecord = submitted[bestIdx]!.record;
          this.warmLastSubmittedReceiveNs = lastRecord.receiveTimeNs;
          this.lastSeekBaselineRecvNs = lastRecord.receiveTimeNs;
          if (!isPhase1ScrubPreview) {
            this.markAnchorReceiveTime(anchorRecord.receiveTimeNs);
            if (!this.ptsReorderDetected && verifiedBackfillRecvNs === anchorRecord.receiveTimeNs) {
              this.recordVerifiedSeekCoverage(anchorRecord.receiveTimeNs, targetNs);
            }
          }
          this.lastObservedInputReceiveNs = lastRecord.receiveTimeNs;
          this.sourceWatermarkNs =
            this.sourceWatermarkNs == undefined || targetNs > this.sourceWatermarkNs
              ? targetNs
              : this.sourceWatermarkNs;

          // Lazy Paused-Only On-Demand Micro-Ring (<= 20 MiB global hard cap!):
          // - Normal pause, cold seek, forward jump, or rapid scrub: 0 MiB cached (`cacheAllInGop = false`,
          //   `cacheRetainedFrames = false`) -> ZERO wasted GPU/CPU readback!
          // - Local paused backward step (`-1`) miss: lazily populate ONLY the trailing micro-window
          //   as GPU-downscaled 640x360 ImageBitmaps (~0.88 MiB/frame, 4-5 frames/cam <= 20 MiB across 5 cams!).
          const cacheAllInGop = isLocalBackwardStep;
          this.pausedBackwardMicroRingActive = cacheAllInGop;
          let cacheCopyMinReceiveTimeNs: bigint | undefined;
          const cacheResizeWidth = cacheAllInGop ? DEFAULT_MICRO_RING_RESIZE_WIDTH : undefined;
          if (cacheAllInGop) {
            const decodedCache = this.decodedFrameCache;
            const maxL2 = decodedCache.getMaxL2Bytes();
            const activeCams = Math.max(1, decodedCache.getActiveCameraCount());
            const estFrameBytes = Math.max(1, decodedCache.getEstimatedFrameBytes(this.topic));
            const targetBurstBytesPerCam = Math.floor((maxL2 * 0.85) / activeCams);
            const trailingWindow = Math.max(
              2,
              Math.min(10, Math.floor(targetBurstBytesPerCam / estFrameBytes)),
            );
            const startIdx = Math.max(0, submitted.length - trailingWindow);
            cacheCopyMinReceiveTimeNs = submitted[startIdx]!.record.receiveTimeNs;
          }

          // Zero-copy worker-side replayGop() when the worker GOP ring already holds this GOP!
          if (
            this.session?.replayGop != undefined &&
            this.decodePool != undefined &&
            !usedWarmForward &&
            !isPhase1ScrubPreview &&
            !this.ptsReorderDetected &&
            firstRecord.isKeyframe &&
            this.workerCachedGopStarts.has(firstRecord.receiveTimeNs)
          ) {
            const nowMs = this.now();
            if (this.inflight.size === 0) {
              this.lastProgressAtMs = nowMs;
              this.busyStartAtMs = nowMs;
            }
            this.diagnostics?.recordChunksSubmitted(submitted.length);
            for (const { record, retainOutput } of submitted) {
              this.inflight.set(record.frameSeq, {
                ...record,
                epoch: this.trackEpoch,
                retainOutput,
                submittedAtMs: nowMs,
              });
            }
            const hwAccel = this.decodePool.broker.acquireHint(
              this.topic,
              firstRecord.format,
              this.priority,
              this.config.h264HardwareAcceleration,
            );
            this.pendingReplayFallback = {
              epoch: this.trackEpoch,
              targetReceiveTimeNs: lastRecord.receiveTimeNs,
              records: submitted,
              cacheAllInGop,
              cacheCopyMinReceiveTimeNs,
              cacheResizeWidth,
              flushBFrames: shouldFlushBFrames,
            };
            this.session.replayGop({
              epoch: this.trackEpoch,
              targetReceiveTimeNs: lastRecord.receiveTimeNs,
              hwAccel,
              targetFrameSeq: lastRecord.frameSeq,
              retainAllInGop: cacheAllInGop,
              cacheCopyMinReceiveTimeNs,
              cacheResizeWidth,
              expectedPrefixCount: cacheAllInGop ? submitted.length : undefined,
              flushBFrames: shouldFlushBFrames,
            });
          } else {
            this.submitRecords(submitted, this.trackEpoch, {
              cacheAllInGop,
              cacheCopyMinReceiveTimeNs,
              cacheRetainedFrames: cacheAllInGop,
              cacheResizeWidth,
              flushBFrames: shouldFlushBFrames,
            });
          }
        }
      } else {
        if (warmForwardPlan != undefined) {
          this.releasePausedFrame();
          this.bumpTrackEpochAndResetDecoder();
          this.knownFrames.clear();
          this.knownBySeq.clear();
          this.nonRetainedSubmitted.clear();
          this.tier3SkippedSeqs.clear();
          this.lastCommitted = undefined;
          this.maxObservedPublishTimeNs = undefined;
          this.streamHasBFrames = false;
          this.ptsReorderDetected = false;
          this.ptsClockOffsetNs = undefined;
          this.ring.setPresentationOrderMode("seq");
        }
        this.sourceWatermarkNs =
          this.sourceWatermarkNs == undefined || targetNs > this.sourceWatermarkNs
            ? targetNs
            : this.sourceWatermarkNs;
        this.needsKeyframe = true;
      }

      this.state = "STREAMING_CONTINUOUS";
      this.seekTargetNs = undefined;
      this.flushPostSeekPending();
    } finally {
      if (!this.disposed && generation === this.seekGeneration) {
        this.seekTargetNs = undefined;
        if (this.state === "SEEK_RECOVERING") {
          this.state = "STREAMING_CONTINUOUS";
        }
        this.releaseSeekLock();
        this.onStateChange?.();
      }
    }
  }

  private scheduleScrubRefinement(
    generation: number,
    coordinatorEpoch: number,
    targetNs: bigint,
    gopFrames: MessageEvent[],
    verifiedBackfillRecvNs?: bigint,
  ): void {
    this.clearScrubSettleTimer();
    this.scrubPendingRefinement = {
      generation,
      coordinatorEpoch,
      targetNs,
      gopFrames,
      verifiedBackfillRecvNs,
    };
    this.scrubSettleTimer = setTimeout(() => {
      this.scrubSettleTimer = undefined;
      this.executePendingScrubRefinement();
    }, SCRUB_SETTLE_DELAY_MS);
  }

  private executePendingScrubRefinement(): void {
    if (this.scrubSettleTimer != undefined) {
      clearTimeout(this.scrubSettleTimer);
      this.scrubSettleTimer = undefined;
    }
    const pending = this.scrubPendingRefinement;
    this.scrubPendingRefinement = undefined;
    if (
      this.disposed ||
      pending?.generation !== this.seekGeneration ||
      pending.coordinatorEpoch !== this.coordinatorEpoch ||
      this.state !== "STREAMING_CONTINUOUS"
    ) {
      return;
    }

    if (this.warmChainIntact) {
      // Feed ONLY the remaining delta frames (1..N-1) without resetting the warm decoder!
      const deltas = pending.gopFrames.slice(1);
      const submitted: Array<{ record: TrackChunkRecord; retainOutput: boolean }> = [];
      for (let i = 0; i < deltas.length; i++) {
        const rawEvent = deltas[i] as MessageEvent<CompressedVideo>;
        const sourceEvent = this.incompleteSources.get(rawEvent) ?? rawEvent;
        const hasValidPublishTime = hasIntegerTime(
          (sourceEvent.message as Partial<CompressedVideo>).timestamp,
        );
        const normalized = normalizeCompressedVideoEvent(normalizeInputEvent(rawEvent));
        const cachedInfo = this.cache.getFrameInfo(rawEvent);
        const needsFastParse =
          cachedInfo == undefined ||
          (cachedInfo.nalFlags != undefined &&
            (cachedInfo.nalFlags & NalFlags.HasSps) !== 0 &&
            cachedInfo.hasBFrames == undefined);
        const fastInfo = needsFastParse ? this.fastParseFrame(normalized) : undefined;
        const info = cachedInfo ?? fastInfo;
        if (info == undefined) {
          continue;
        }
        const nalFlags =
          info.nalFlags ??
          fastInfo?.nalFlags ??
          (info.isKeyframe ? NalFlags.AnnexB | NalFlags.Keyframe : NalFlags.AnnexB);
        if (
          info.hasBFrames === true ||
          fastInfo?.hasBFrames === true ||
          (nalFlags & NalFlags.IsBSlice) !== 0
        ) {
          this.streamHasBFrames = true;
        }
        const isTarget = i === deltas.length - 1;
        // Rapid scrub Phase-2 settle copies ONLY the target frame (no full-GOP copyTo() storm!).
        if (!isTarget && (nalFlags & NalFlags.Disposable) !== 0) {
          continue;
        }
        const format = normalized.message.format === "h265" ? "h265" : "h264";
        const recvNs = toNanoSec(normalized.receiveTime);
        const pubNs = toNanoSec(normalized.message.timestamp);
        const record: TrackChunkRecord = {
          frameSeq: this.nextFrameSeq++,
          event: normalized,
          receiveTimeNs: recvNs,
          publishTimeNs: pubNs,
          presentationTimeNs: this.computePresentationTimeNs({
            receiveTimeNs: recvNs,
            publishTimeNs: pubNs,
            hasValidPublishTime,
            isKeyframe: info.isKeyframe,
          }),
          hasValidPublishTime,
          format,
          isKeyframe: info.isKeyframe,
          mayNeedRewrite: info.mayNeedRewrite,
          nalFlags,
          gopId: this.currentGopId,
        };
        this.knownFrames.push(record);
        this.knownBySeq.set(record.frameSeq, record);
        submitted.push({ record, retainOutput: isTarget });
        if (!isTarget) {
          this.nonRetainedSubmitted.add(record.frameSeq);
        }
      }
      if (submitted.length > 0) {
        const lastRecord = submitted[submitted.length - 1]!.record;
        this.warmLastSubmittedReceiveNs = lastRecord.receiveTimeNs;
        this.lastSeekBaselineRecvNs = lastRecord.receiveTimeNs;
        this.markAnchorReceiveTime(lastRecord.receiveTimeNs);
        if (
          !this.ptsReorderDetected &&
          pending.verifiedBackfillRecvNs === lastRecord.receiveTimeNs
        ) {
          this.recordVerifiedSeekCoverage(lastRecord.receiveTimeNs, pending.targetNs);
        }
        this.updateObservedPublishBounds(submitted);
        this.lastObservedInputReceiveNs = lastRecord.receiveTimeNs;
        this.submitRecords(submitted, this.trackEpoch, {
          cacheAllInGop: false,
          cacheRetainedFrames: false,
          flushBFrames: this.pausedMode && this.streamHasBFrames,
        });
      }
    }

    this.flushPostSeekPending();
    this.onStateChange?.();
  }

  public updateObservedPublishBounds(items: ReadonlyArray<{ record: TrackChunkRecord }>): void {
    for (const { record } of items) {
      if (!record.hasValidPublishTime) {
        continue;
      }
      if (
        this.maxObservedPublishTimeNs != undefined &&
        record.publishTimeNs < this.maxObservedPublishTimeNs &&
        this.maxObservedPublishTimeNs - record.publishTimeNs <= B_FRAME_MAX_REORDER_DIP_NS &&
        (this.streamHasBFrames ||
          (record.nalFlags & (NalFlags.IsBSlice | NalFlags.Disposable)) !== 0)
      ) {
        this.enablePtsReorderMode();
      }
      if (
        this.maxObservedPublishTimeNs == undefined ||
        record.publishTimeNs > this.maxObservedPublishTimeNs
      ) {
        this.maxObservedPublishTimeNs = record.publishTimeNs;
      }
    }
  }

  private clearScrubSettleTimer(): void {
    if (this.scrubSettleTimer != undefined) {
      clearTimeout(this.scrubSettleTimer);
      this.scrubSettleTimer = undefined;
    }
    this.scrubPendingRefinement = undefined;
  }

  private flushPostSeekPending(): void {
    if (this.scrubPendingRefinement != undefined) {
      return;
    }
    if (this.postSeekPendingChunks.length > 0) {
      const pending = this.postSeekPendingChunks;
      this.postSeekPendingChunks = [];
      this.ingestContinuousMessages(pending);
    }
    this.pumpToWorker();
  }

  private async lookbackFrames(
    generation: number,
    targetTime: Time,
    coverageTargetTime: Time = targetTime,
  ): Promise<MessageEvent[] | undefined> {
    const metricsSeekId = playbackPerformanceMetrics.captureActiveSeek();
    const finishMetricsTask = playbackPerformanceMetrics.beginVisualTask();
    let found = false;
    const windows: { start: Time; events: MessageEvent[] }[] = [];
    try {
      const startTime = fromNanoSec(this.startTimeNs?.() ?? 0n);
      const knownKeyframe = this.cache.nearestKeyframeReceiveTimeAtOrBefore(this.topic, targetTime);
      const knownKeyframeCoversTarget =
        knownKeyframe != undefined &&
        this.cache.isKeyframeKnownToCover(this.topic, knownKeyframe, coverageTargetTime);
      const starts = buildVideoLookbackStarts({
        targetTime,
        knownKeyframe,
        knownKeyframeCoversTarget,
      });
      let collected: MessageEvent[] = [];
      let coveredStart: Time | undefined;
      const parsedLookback = new Map<MessageEvent, PreParsedVideoFrameInfo>();
      const lookbackLookup: VideoFrameInfoLookup = (event) => parsedLookback.get(event);

      for (const requestedStart of starts) {
        if (!this.isCurrentSeek(generation)) {
          return undefined;
        }
        const start = clampTime(requestedStart, startTime, targetTime);
        if (coveredStart != undefined && compare(start, coveredStart) >= 0) {
          continue;
        }
        const slice = await this.readRangeWithRetries(
          generation,
          start,
          coveredStart ?? targetTime,
          metricsSeekId,
        );
        if (!this.isCurrentSeek(generation)) {
          return undefined;
        }
        if (slice == undefined) {
          // This range exhausted the retry budget. A wider window would repeat the stalled read.
          return undefined;
        }
        if (this.session == undefined && this.diagnostics != undefined) {
          windows.push({ start, events: slice });
        }
        const decodable: MessageEvent[] = [];
        for (const event of slice) {
          const info = this.fastParseFrame(event);
          if (info != undefined) {
            parsedLookback.set(event, {
              isKeyframe: info.isKeyframe,
              mayNeedRewrite: info.mayNeedRewrite,
              byteLength: info.byteLength,
              nalFlags: info.nalFlags,
              hasBFrames: info.hasBFrames,
            });
            decodable.push(event);
          }
        }
        collected = mergeFramesByReceiveTime(decodable, collected);
        coveredStart = start;
        const gop = gopEndingAt(collected, this.topic, targetTime, lookbackLookup);
        if (gop.length > 0) {
          this.cache.addFrameRange(collected, lookbackLookup);
          found = true;
          return gop;
        }
        if (compare(start, startTime) === 0) {
          break;
        }
      }
      return undefined;
    } finally {
      const earliest = windows.at(-1);
      if (this.session == undefined && this.diagnostics != undefined && earliest != undefined) {
        const count = windows.reduce((sum, slice) => sum + slice.events.length, 0);
        const run = this.diagnostics.inspectLookback(
          this.topic,
          toNanoSec(earliest.start),
          toNanoSec(targetTime),
          count,
          (context) => {
            for (let i = windows.length - 1; i >= 0; i--) {
              const nextStart = windows[i - 1]?.start;
              for (const event of windows[i]!.events) {
                if (nextStart != undefined && compare(event.receiveTime, nextStart) === 0) {
                  continue;
                }
                if (event.message != undefined && typeof event.message === "object") {
                  this.diagnostics!.inspect(
                    this.topic,
                    event as MessageEvent<CompressedVideo>,
                    context,
                  );
                }
              }
            }
          },
        );
        if (this.isCurrentSeek(generation)) {
          this.diagnosticRun = run;
          this.diagnostics.claimRun(this.topic, this, run);
          this.lastInspectedReceiveTimeNs = toNanoSec(targetTime);
        }
      }
      playbackPerformanceMetrics.recordVideoLookback(
        metricsSeekId,
        !this.isCurrentSeek(generation) ? "cancelled" : found ? "success" : "failure",
      );
      finishMetricsTask?.();
    }
  }

  private isCurrentSeek(generation: number): boolean {
    return !this.disposed && generation === this.seekGeneration && this.state === "SEEK_RECOVERING";
  }

  private async readRangeWithRetries(
    generation: number,
    startTime: Time,
    endTime: Time,
    metricsSeekId: number | undefined,
  ): Promise<MessageEvent[] | undefined> {
    if (this.requestCoalescedRange != undefined) {
      const result = await this.requestCoalescedRange({
        topic: this.topic,
        start: startTime,
        end: endTime,
        coordinatorEpoch: this.coordinatorEpoch,
      });
      if (!this.isCurrentSeek(generation)) {
        playbackPerformanceMetrics.recordVideoRangeRead(metricsSeekId, "cancelled");
        return [];
      }
      if (result != undefined) {
        const timedOut = result === "timeout";
        playbackPerformanceMetrics.recordVideoRangeRead(
          metricsSeekId,
          timedOut ? "failure" : "success",
        );
        return timedOut ? undefined : result;
      }
    }

    let frames =
      metricsSeekId == undefined
        ? await this.readRange(generation, startTime, endTime)
        : await this.readRangeMeasured(generation, startTime, endTime, metricsSeekId);
    for (const retryDelayMs of LOOKBACK_RANGE_RETRY_DELAYS_MS) {
      if (frames != undefined || !this.isCurrentSeek(generation)) {
        return frames;
      }
      await delay(retryDelayMs);
      if (!this.isCurrentSeek(generation)) {
        return undefined;
      }
      playbackPerformanceMetrics.recordVideoRangeReadRetry(metricsSeekId);
      frames =
        metricsSeekId == undefined
          ? await this.readRange(generation, startTime, endTime)
          : await this.readRangeMeasured(generation, startTime, endTime, metricsSeekId);
    }
    return frames;
  }

  private async readRangeMeasured(
    generation: number,
    startTime: Time,
    endTime: Time,
    metricsSeekId: number,
  ): Promise<MessageEvent[] | undefined> {
    const outcomeRef: { outcome: RangeReadResolution } = { outcome: "timeout" };
    const frames = await this.readRange(generation, startTime, endTime, outcomeRef);
    playbackPerformanceMetrics.recordVideoRangeRead(
      metricsSeekId,
      outcomeRef.outcome === "success"
        ? "success"
        : outcomeRef.outcome === "cancelled"
          ? "cancelled"
          : "failure",
    );
    return frames;
  }

  private async readRange(
    generation: number,
    startTime: Time,
    endTime: Time,
    outcomeRef?: { outcome: RangeReadResolution },
  ): Promise<MessageEvent[] | undefined> {
    const subscribeMessageRange = this.subscribeMessageRange;
    if (subscribeMessageRange == undefined) {
      if (outcomeRef != undefined) {
        outcomeRef.outcome = "unavailable";
      }
      return [];
    }

    return await new Promise<MessageEvent[] | undefined>((resolve) => {
      let finished = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;
      const currentCancel = () => {
        finish([], "cancelled");
      };
      const finish = (frames: MessageEvent[] | undefined, resolution: RangeReadResolution) => {
        if (finished) {
          return;
        }
        finished = true;
        if (outcomeRef != undefined) {
          outcomeRef.outcome = resolution;
        }
        if (timeout != undefined) {
          clearTimeout(timeout);
          timeout = undefined;
        }
        unsubscribe?.();
        unsubscribe = undefined;
        if (this.lookbackCancel === currentCancel) {
          this.lookbackCancel = undefined;
        }
        resolve(frames);
      };

      this.lookbackCancel = currentCancel;
      unsubscribe = subscribeMessageRange({
        topic: this.topic,
        timeRange: { start: startTime, end: endTime },
        onNewRangeIterator: async (iterator) => {
          try {
            const frames = await collectFramesInRange(iterator, this.topic, startTime, endTime);
            if (this.isCurrentSeek(generation)) {
              finish(frames, "success");
            }
          } catch {
            if (this.isCurrentSeek(generation)) {
              finish(undefined, "exception");
            }
          }
        },
      });
      if (unsubscribe == undefined) {
        finish(undefined, "unavailable");
        return;
      }
      timeout = setTimeout(() => {
        finish(undefined, "timeout");
      }, LOOKBACK_RANGE_READ_TIMEOUT_MS);
    });
  }

  private cancelActiveLookback(): void {
    this.lookbackCancel?.();
    this.lookbackCancel = undefined;
  }

  private releaseSeekLock(): void {
    const release = this.releaseSeekPlaybackLock;
    this.releaseSeekPlaybackLock = undefined;
    release?.();
  }

  private findNextKeyframeIndexInPending(startIndex: number): number {
    for (let i = startIndex; i < this.pendingQueue.size(); i++) {
      if (this.pendingQueue.at(i)!.isKeyframe) {
        return i;
      }
    }
    return -1;
  }

  private hasLivePreviewForSeq(frameSeq: number, receiveTimeNs: bigint): boolean {
    const preview = this.activePreviewSlot;
    if (preview?.frameSeq !== frameSeq) {
      return false;
    }
    return this.decodedFrameCache?.peekBitmap(this.topic, receiveTimeNs) === preview.bitmap;
  }

  private clearActivePreviewSlot(): void {
    this.activePreviewSlot = undefined;
    if (this.fullResSettleTimer != undefined) {
      clearTimeout(this.fullResSettleTimer);
      this.fullResSettleTimer = undefined;
    }
  }

  /**
   * Upgrade a settled paused downscaled micro-ring preview to a native full-resolution VideoFrame
   * after 150ms of idle (so PNG export, zoom, and visual inspection always receive native 1080p!).
   */
  private scheduleFullResSettleUpgrade(record: TrackChunkRecord): void {
    if (this.fullResSettleTimer != undefined) {
      clearTimeout(this.fullResSettleTimer);
      this.fullResSettleTimer = undefined;
    }
    if (this.disposed || !this.pausedMode || !this.visible || this.session == undefined) {
      return;
    }
    const expectedEpoch = this.trackEpoch;
    const expectedCoordEpoch = this.coordinatorEpoch;
    const expectedFrameSeq = record.frameSeq;
    this.fullResSettleTimer = setTimeout(() => {
      this.fullResSettleTimer = undefined;
      if (
        this.disposed ||
        !this.pausedMode ||
        !this.visible ||
        (typeof document !== "undefined" && document.visibilityState === "hidden") ||
        this.trackEpoch !== expectedEpoch ||
        this.coordinatorEpoch !== expectedCoordEpoch ||
        !this.hasLivePreviewForSeq(expectedFrameSeq, record.receiveTimeNs) ||
        this.session == undefined
      ) {
        return;
      }
      void this.session
        .decodeSnapshot(expectedEpoch, record.receiveTimeNs, "exact")
        .then((frame) => {
          if (frame == undefined) {
            return;
          }
          if (
            this.disposed ||
            !this.pausedMode ||
            !this.visible ||
            (typeof document !== "undefined" && document.visibilityState === "hidden") ||
            this.trackEpoch !== expectedEpoch ||
            this.coordinatorEpoch !== expectedCoordEpoch ||
            this.activePreviewSlot?.frameSeq !== expectedFrameSeq
          ) {
            closeVideoFrameSafe(frame);
            return;
          }
          this.activePreviewSlot = undefined;
          const upgradeSeq = this.nextFrameSeq++;
          const upgradeRecord: TrackChunkRecord = {
            ...record,
            frameSeq: upgradeSeq,
          };
          this.insertKnownFrameOrdered(upgradeRecord, expectedFrameSeq);
          const upgradeNowMs = this.now();
          this.tracker.acquired();
          this.ring.insert({
            epoch: expectedEpoch,
            frameSeq: upgradeSeq,
            receiveTimeNs: upgradeRecord.receiveTimeNs,
            originalTimestampNs: upgradeRecord.publishTimeNs,
            frame,
            event: upgradeRecord.event,
            submittedAtMs: upgradeNowMs,
            decodedAtMs: upgradeNowMs,
          });
          this.onStateChange?.();
        })
        .catch(() => undefined);
    }, PAUSED_FULL_RES_SETTLE_MS);
    (this.fullResSettleTimer as { unref?: () => void }).unref?.();
  }

  /**
   * Insert `record` into `knownFrames` preserving ascending `receiveTimeNs` order so backward
   * scans in `findLatestKnownAtOrBefore()` never return an older record appended at the tail.
   */
  private insertKnownFrameOrdered(record: TrackChunkRecord, replaceFrameSeq?: number): void {
    const ordered: TrackChunkRecord[] = [];
    const removeReplaced =
      replaceFrameSeq != undefined && replaceFrameSeq !== this.lastCommitted?.frameSeq;
    let inserted = false;
    while (this.knownFrames.size() > 0) {
      const existing = this.knownFrames.shift()!;
      if (removeReplaced && existing.frameSeq === replaceFrameSeq) {
        this.knownBySeq.delete(existing.frameSeq);
        continue;
      }
      if (!inserted && existing.receiveTimeNs > record.receiveTimeNs) {
        ordered.push(record);
        inserted = true;
      }
      ordered.push(existing);
    }
    if (!inserted) {
      ordered.push(record);
    }
    for (const item of ordered) {
      this.knownFrames.push(item);
    }
    this.knownBySeq.set(record.frameSeq, record);
  }

  private findLatestKnownKeyframeAtOrBefore(targetTimeNs: bigint): TrackChunkRecord | undefined {
    for (let i = this.knownFrames.size() - 1; i >= 0; i--) {
      const candidate = this.knownFrames.at(i)!;
      if (candidate.isKeyframe && candidate.receiveTimeNs <= targetTimeNs) {
        return candidate;
      }
    }
    if (
      this.lastCommitted != undefined &&
      this.lastCommitted.isKeyframe &&
      this.lastCommitted.receiveTimeNs <= targetTimeNs
    ) {
      return this.lastCommitted;
    }
    return undefined;
  }

  private findReadyKeyframeAtOrBefore(targetTimeNs: bigint): TrackChunkRecord | undefined {
    for (let i = this.knownFrames.size() - 1; i >= 0; i--) {
      const candidate = this.knownFrames.at(i)!;
      if (
        candidate.isKeyframe &&
        candidate.receiveTimeNs <= targetTimeNs &&
        (this.ring.hasFrameSeq(candidate.frameSeq) ||
          this.lastCommitted?.frameSeq === candidate.frameSeq)
      ) {
        return candidate;
      }
    }
    if (
      this.lastCommitted != undefined &&
      this.lastCommitted.isKeyframe &&
      this.lastCommitted.receiveTimeNs <= targetTimeNs
    ) {
      return this.lastCommitted;
    }
    return undefined;
  }

  private findLatestKnownAtOrBefore(targetTimeNs: bigint): TrackChunkRecord | undefined {
    if (this.usePresentationTime()) {
      // B-frame streams with PTS!=DTS: select the causally received frame (`receiveTimeNs <= targetTimeNs`)
      // with the GREATEST receive-clock-aligned `presentationTimeNs <= targetTimeNs` (and never regressing
      // below `lastCommitted.presentationTimeNs`), eliminating backward frame jumps with 0 causal violations!
      const minPresNs =
        this.lastCommitted != undefined && this.lastCommitted.receiveTimeNs <= targetTimeNs
          ? this.lastCommitted.presentationTimeNs
          : undefined;
      let bestPts: TrackChunkRecord | undefined;
      for (let i = this.knownFrames.size() - 1; i >= 0; i--) {
        const candidate = this.knownFrames.at(i)!;
        if (candidate.receiveTimeNs > targetTimeNs) {
          continue;
        }
        if (candidate.presentationTimeNs > targetTimeNs) {
          continue;
        }
        if (minPresNs != undefined && candidate.presentationTimeNs < minPresNs) {
          continue;
        }
        if (
          bestPts == undefined ||
          candidate.presentationTimeNs > bestPts.presentationTimeNs ||
          (candidate.presentationTimeNs === bestPts.presentationTimeNs &&
            candidate.frameSeq > bestPts.frameSeq)
        ) {
          bestPts = candidate;
        }
      }
      if (bestPts != undefined) {
        return bestPts;
      }
      if (this.lastCommitted != undefined && this.lastCommitted.receiveTimeNs <= targetTimeNs) {
        return this.lastCommitted;
      }
    }

    let best: TrackChunkRecord | undefined;
    for (let i = this.knownFrames.size() - 1; i >= 0; i--) {
      const candidate = this.knownFrames.at(i)!;
      if (candidate.receiveTimeNs <= targetTimeNs) {
        best = candidate;
        break;
      }
    }
    if (
      best == undefined &&
      this.lastCommitted != undefined &&
      this.lastCommitted.receiveTimeNs <= targetTimeNs
    ) {
      return this.lastCommitted;
    }
    return best;
  }

  private enablePtsReorderMode(): void {
    if (this.ptsReorderDetected) {
      return;
    }
    this.ptsReorderDetected = true;
    this.ring.setPresentationOrderMode("pts");
  }

  private computePresentationTimeNs(args: {
    receiveTimeNs: bigint;
    publishTimeNs: bigint;
    hasValidPublishTime: boolean;
    isKeyframe: boolean;
  }): bigint {
    const { receiveTimeNs, publishTimeNs, hasValidPublishTime, isKeyframe } = args;
    if (!hasValidPublishTime) {
      return receiveTimeNs;
    }
    if (isKeyframe && this.ptsClockOffsetNs == undefined) {
      this.ptsClockOffsetNs = publishTimeNs - receiveTimeNs;
    }
    if (this.ptsClockOffsetNs == undefined) {
      return receiveTimeNs;
    }
    return publishTimeNs - this.ptsClockOffsetNs;
  }

  private markAnchorReceiveTime(receiveTimeNs: bigint): void {
    this.anchorReceiveTimes.add(receiveTimeNs);
    if (this.anchorReceiveTimes.size > 64) {
      const oldest = this.anchorReceiveTimes.values().next().value;
      if (oldest != undefined) {
        this.anchorReceiveTimes.delete(oldest);
      }
    }
  }

  private recordVerifiedSeekCoverage(receiveTimeNs: bigint, targetNs: bigint): void {
    if (targetNs < receiveTimeNs) {
      return;
    }
    const existing = this.verifiedSeekCoverage.get(receiveTimeNs);
    this.verifiedSeekCoverage.delete(receiveTimeNs);
    this.verifiedSeekCoverage.set(
      receiveTimeNs,
      existing != undefined && existing > targetNs ? existing : targetNs,
    );
    if (this.verifiedSeekCoverage.size > 64) {
      const oldest = this.verifiedSeekCoverage.keys().next().value;
      if (oldest != undefined) {
        this.verifiedSeekCoverage.delete(oldest);
      }
    }
  }

  private invalidateVerifiedSeekCoverageOver(observedReceiveTimeNs: bigint): void {
    for (const [recvNs, coveredTargetNs] of this.verifiedSeekCoverage) {
      if (recvNs < observedReceiveTimeNs && observedReceiveTimeNs <= coveredTargetNs) {
        this.verifiedSeekCoverage.set(recvNs, observedReceiveTimeNs - 1n);
      }
    }
  }

  /**
   * Compute dynamic B-frame DPB reorder lookahead allowance (scaled by stream cadence up to
   * `B_FRAME_MAX_REORDER_DIP_NS` = 1s) so both 30Hz bf>=3 and 10-15Hz B-frame streams retain
   * future-PTS reference frames and flush DPB naturally without mid-stream resets.
   */
  private getBFrameReorderAllowanceNs(): bigint {
    const estIntervalMs = this.frameIntervalMsSamples.median();
    if (estIntervalMs != undefined && estIntervalMs > 0) {
      const scaledMs = Math.min(1_000, Math.max(120, Math.ceil(estIntervalMs * 5)));
      return BigInt(scaledMs) * 1_000_000n;
    }
    return BFRAME_DPB_LOOKAHEAD_ALLOWANCE_NS;
  }

  /**
   * Discard all unsubmitted future entries from `pendingQueue` AND strip those exact records from
   * `knownFrames` / `knownBySeq` so subsequent warm deltas or play-resume never skip re-enqueueing!
   */
  private clearPendingQueueAndTrimKnown(): void {
    if (this.pendingQueue.size() === 0) {
      return;
    }
    const droppedSeqs = new Set<number>();
    while (this.pendingQueue.size() > 0) {
      const item = this.pendingQueue.shift()!;
      droppedSeqs.add(item.frameSeq);
      this.knownBySeq.delete(item.frameSeq);
      this.nonRetainedSubmitted.delete(item.frameSeq);
      this.tier3SkippedSeqs.delete(item.frameSeq);
    }
    const kept: TrackChunkRecord[] = [];
    while (this.knownFrames.size() > 0) {
      const rec = this.knownFrames.shift()!;
      if (!droppedSeqs.has(rec.frameSeq)) {
        kept.push(rec);
      }
    }
    let maxPubNs: bigint | undefined =
      this.lastCommitted?.hasValidPublishTime === true
        ? this.lastCommitted.publishTimeNs
        : undefined;
    let lastRecvNs: bigint | undefined = this.lastCommitted?.receiveTimeNs;
    for (const rec of kept) {
      this.knownFrames.push(rec);
      if (rec.hasValidPublishTime && (maxPubNs == undefined || rec.publishTimeNs > maxPubNs)) {
        maxPubNs = rec.publishTimeNs;
      }
      if (lastRecvNs == undefined || rec.receiveTimeNs > lastRecvNs) {
        lastRecvNs = rec.receiveTimeNs;
      }
    }
    this.maxObservedPublishTimeNs = maxPubNs;
    this.lastObservedInputReceiveNs = lastRecvNs;
    this.lastObservedReceiveTimeNs = lastRecvNs;
  }

  /**
   * Determine whether `pendingQueue.at(0)` (current) can win any planned target in presentation
   * order on a PTS-reordered B-frame stream. Scans a small ±6 reorder window (O(1)).
   */
  private isBFrameTargetWinnerInPending(targets: readonly bigint[]): boolean {
    const current = this.pendingQueue.at(0);
    if (current == undefined) {
      return false;
    }
    const lastTarget = targets[targets.length - 1];
    // Inside the DPB reorder lookahead allowance past `lastTarget`, no presentation target has
    // been planned yet for `current`: NEVER mark it non-retained (which would let Tier 1a drop
    // future B-frames into `nonRetainedSubmitted` and trigger decoder resets on the next tick!).
    // `maxSlots` backpressure in `pumpToWorker` bounds ring residency cleanly instead.
    if (lastTarget != undefined && current.receiveTimeNs > lastTarget) {
      return true;
    }
    const qSize = this.pendingQueue.size();
    const scanLimit = Math.min(qSize, 8);
    for (let ti = 0; ti < targets.length; ti++) {
      if (this.degradationLevel === 2 && ti > 0 && (ti & 1) === 1 && targets.length > 2) {
        continue;
      }
      const targetNs = targets[ti]!;
      if (current.receiveTimeNs > targetNs || current.presentationTimeNs > targetNs) {
        continue;
      }
      let beaten = false;
      for (let j = 1; j < scanLimit; j++) {
        const other = this.pendingQueue.at(j)!;
        if (other.receiveTimeNs > targetNs) {
          break;
        }
        if (
          other.presentationTimeNs <= targetNs &&
          other.presentationTimeNs > current.presentationTimeNs
        ) {
          beaten = true;
          break;
        }
      }
      if (!beaten) {
        return true;
      }
    }
    // If current is a future-PTS reference frame (`presentationTimeNs > maxTarget`), retain it if
    // its PTS lies within the dynamic reorder allowance so it survives until targets advance!
    if (
      lastTarget != undefined &&
      (current.nalFlags & NalFlags.Disposable) === 0 &&
      current.presentationTimeNs > lastTarget &&
      current.presentationTimeNs <= lastTarget + this.getBFrameReorderAllowanceNs()
    ) {
      return true;
    }
    return false;
  }

  private pruneKnownFramesByPresentation(committedPresNs: bigint): void {
    // Only drop prefix records strictly older than `committedPresNs` in BOTH presentation order and
    // outside any active reorder window (stops at the first record with presentationTimeNs >= committedPresNs).
    while (
      this.knownFrames.size() > 0 &&
      this.knownFrames.peek()!.presentationTimeNs < committedPresNs
    ) {
      const removed = this.knownFrames.shift()!;
      this.knownBySeq.delete(removed.frameSeq);
      this.nonRetainedSubmitted.delete(removed.frameSeq);
      this.tier3SkippedSeqs.delete(removed.frameSeq);
    }
  }

  private ensurePlannedTargetIncludes(targetTimeNs: bigint): void {
    if (this.plannedTargetsNs.length === 0) {
      this.plannedTargetsNs = [targetTimeNs];
      return;
    }
    if (this.plannedTargetsNs[0]! < targetTimeNs) {
      this.plannedTargetsNs = this.plannedTargetsNs.filter((t) => t >= targetTimeNs);
      if (this.plannedTargetsNs.length === 0) {
        this.plannedTargetsNs = [targetTimeNs];
        return;
      }
    }
    if (targetTimeNs < this.plannedTargetsNs[0]!) {
      this.plannedTargetsNs.unshift(targetTimeNs);
      return;
    }
    if (targetTimeNs > this.plannedTargetsNs[this.plannedTargetsNs.length - 1]!) {
      this.plannedTargetsNs.push(targetTimeNs);
    }
  }

  private pruneKnownFrames(committedSeq: number): void {
    while (this.knownFrames.size() > 0 && this.knownFrames.peek()!.frameSeq < committedSeq) {
      const removed = this.knownFrames.shift()!;
      this.knownBySeq.delete(removed.frameSeq);
      this.nonRetainedSubmitted.delete(removed.frameSeq);
      this.tier3SkippedSeqs.delete(removed.frameSeq);
    }
  }

  private makeOnceCloseCallback(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.tracker.closed();
    };
  }
}

function hasPlannedTargetInHalfOpen(
  targets: readonly bigint[],
  startInclusiveNs: bigint,
  endExclusiveNs: bigint,
): boolean {
  for (const t of targets) {
    if (t >= startInclusiveNs && t < endExclusiveNs) {
      return true;
    }
  }
  return false;
}

function readPreScannedNalMeta(msg: MessageEvent): PreScannedNalMeta | undefined {
  const meta = (msg as unknown as Record<symbol, unknown>)[NAL_SCAN_META_SYMBOL];
  if (meta != undefined && typeof meta === "object" && "isKeyframe" in meta) {
    return meta as PreScannedNalMeta;
  }
  return undefined;
}

function attachPreScannedNalMeta<T extends MessageEvent>(
  target: T,
  meta: PreScannedNalMeta | undefined,
): T {
  if (meta != undefined) {
    Object.defineProperty(target, NAL_SCAN_META_SYMBOL, {
      value: meta,
      enumerable: false,
      configurable: true,
    });
  }
  return target;
}

function normalizeInputEvent(event: MessageEvent<CompressedVideo>): VideoInputEvent {
  const rawMessage = event.message as Partial<CompressedVideo>;
  const timestamp = rawMessage.timestamp as Partial<Time> | undefined;
  const normalized: VideoInputEvent = {
    ...event,
    message: {
      timestamp: hasIntegerTime(timestamp)
        ? timestamp
        : {
            sec: Number.isSafeInteger(timestamp?.sec) ? timestamp!.sec! : 0,
            nsec: Number.isSafeInteger(timestamp?.nsec) ? timestamp!.nsec! : 0,
          },
      frame_id: rawMessage.frame_id ?? "",
      format: rawMessage.format ?? "",
      data:
        rawMessage.data instanceof Uint8Array || Array.isArray(rawMessage.data)
          ? rawMessage.data
          : [],
    },
  };
  return attachPreScannedNalMeta(normalized, readPreScannedNalMeta(event));
}

function sliceFromLastKeyframe<T extends MessageEvent>(
  frames: readonly T[],
  lookupFrameInfo: VideoFrameInfoLookup,
): T[] {
  for (let i = frames.length - 1; i >= 0; i--) {
    if (lookupFrameInfo(frames[i]!)?.isKeyframe === true) {
      return frames.slice(i);
    }
  }
  return [...frames];
}

function normalizeCompressedVideoEvent(event: VideoInputEvent): MessageEvent<CompressedVideo> {
  const data = event.message.data;
  const normalized: MessageEvent<CompressedVideo> = {
    ...event,
    message: {
      timestamp: event.message.timestamp,
      frame_id: event.message.frame_id,
      format: event.message.format,
      data: data instanceof Uint8Array ? data : Uint8Array.from(data),
    },
  };
  return attachPreScannedNalMeta(normalized, readPreScannedNalMeta(event));
}

async function collectFramesInRange(
  iterator: AsyncIterable<readonly MessageEvent[]>,
  topic: string,
  startTime: Time,
  endTime: Time,
): Promise<MessageEvent[]> {
  const frames: MessageEvent[] = [];
  for await (const batch of iterator) {
    for (const messageEvent of batch) {
      if (messageEvent.topic !== topic) {
        continue;
      }
      if (
        compare(messageEvent.receiveTime, startTime) < 0 ||
        compare(messageEvent.receiveTime, endTime) > 0
      ) {
        continue;
      }
      frames.push(messageEvent);
    }
  }
  return frames;
}

function gopEndingAt(
  frames: readonly MessageEvent[],
  topic: string,
  seekTime: Time,
  lookupFrameInfo?: VideoFrameInfoLookup,
): MessageEvent[] {
  let currentGop: MessageEvent[] = [];
  for (const messageEvent of frames) {
    if (messageEvent.topic !== topic) {
      continue;
    }
    if (compare(messageEvent.receiveTime, seekTime) > 0) {
      break;
    }
    const info = lookupFrameInfo?.(messageEvent) ?? parseVideoFrameInfo(messageEvent);
    if (info == undefined) {
      continue;
    }
    if (info.isKeyframe) {
      currentGop = [messageEvent];
    } else if (currentGop.length > 0) {
      currentGop.push(messageEvent);
    }
  }
  return currentGop;
}

function mergeFramesByReceiveTime(
  older: readonly MessageEvent[],
  newer: readonly MessageEvent[],
): MessageEvent[] {
  if (older.length === 0) {
    return [...newer];
  }
  if (newer.length === 0) {
    return [...older];
  }
  const merged: MessageEvent[] = [];
  let i = 0;
  let j = 0;
  while (i < older.length && j < newer.length) {
    const a = older[i]!;
    const b = newer[j]!;
    const cmp = compare(a.receiveTime, b.receiveTime);
    if (cmp < 0) {
      pushIfNotDuplicate(merged, a);
      i++;
    } else if (cmp > 0) {
      pushIfNotDuplicate(merged, b);
      j++;
    } else {
      pushIfNotDuplicate(merged, a);
      pushIfNotDuplicate(merged, b);
      i++;
      j++;
    }
  }
  while (i < older.length) {
    pushIfNotDuplicate(merged, older[i++]!);
  }
  while (j < newer.length) {
    pushIfNotDuplicate(merged, newer[j++]!);
  }
  return merged;
}

function pushIfNotDuplicate(target: MessageEvent[], candidate: MessageEvent): void {
  const prev = target.at(-1);
  if (prev != undefined && sameVideoFrameMessage(prev, candidate)) {
    return;
  }
  target.push(candidate);
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function createMessageChannelCompat(): { port1: MessagePort; port2: MessagePort } {
  if (typeof MessageChannel !== "undefined") {
    return new MessageChannel();
  }
  type InProcessPort = {
    onmessage?: (ev: globalThis.MessageEvent) => void;
    onmessageerror?: (ev: globalThis.MessageEvent) => void;
    peer?: InProcessPort;
    postMessage: (data: unknown) => void;
    start: () => void;
    close: () => void;
    addEventListener: () => void;
    removeEventListener: () => void;
    dispatchEvent: () => boolean;
  };
  const makePort = (): InProcessPort => ({
    onmessage: undefined,
    onmessageerror: undefined,
    postMessage(data: unknown) {
      const peer = this.peer;
      if (peer?.onmessage != undefined) {
        queueMicrotask(() => {
          peer.onmessage?.({ data } as globalThis.MessageEvent);
        });
      }
    },
    start() {},
    close() {
      this.onmessage = undefined;
      this.peer = undefined;
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  });
  const port1 = makePort();
  const port2 = makePort();
  port1.peer = port2;
  port2.peer = port1;
  return {
    port1: port1 as unknown as MessagePort,
    port2: port2 as unknown as MessagePort,
  };
}
