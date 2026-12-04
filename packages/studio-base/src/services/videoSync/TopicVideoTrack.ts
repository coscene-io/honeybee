// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import Logger from "@foxglove/log";
import {
  type Time,
  clampTime,
  compare,
  fromNanoSec,
  fromSec,
  subtract,
  toNanoSec,
} from "@foxglove/rostime";
import type { MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import {
  WorkerImageDecoder,
  type StreamVideoChunkInput,
  type WorkerStreamOutMessage,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/WorkerImageDecoder";
import {
  VideoGopCache,
  computeVideoGopCacheMaxBytes,
  parseVideoFrameInfo,
  sameVideoFrameMessage,
  type PreParsedVideoFrameInfo,
  type VideoFrameInfo,
  type VideoFrameInfoLookup,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/videoGopCache";
import type { PlaybackDiagnostics } from "@foxglove/studio-base/services/playbackDiagnostics";
import { playbackPerformanceMetrics } from "@foxglove/studio-base/services/playbackPerformanceTelemetry";
import { VideoRun } from "@foxglove/studio-base/services/videoDiagnostics";
import { hasIntegerTime } from "@foxglove/studio-base/util/time";

import { DecodedSlotRing, type CheckedOutFrame } from "./DecodedSlotRing";
import { computeEffectiveMaxSkewMs } from "./PresentationScheduler";
import {
  closeVideoFrameSafe,
  type AcquireKeyframeSearchLockFn,
  type LiveVideoFrameTracker,
  type SkewPolicy,
  type StreamVideoDecoderAdapter,
  type StreamVideoDecoderFactory,
  type SubscribeMessageRangeFn,
  type SyncCoordinatorConfig,
  type TopicPresentationSlot,
  type TrackRuntimeState,
} from "./types";

const log = Logger.getLogger(__filename);

const LOOKBACK_WINDOWS_SEC = [1, 2, 5, 10, 20, 40, 60] as const;
const LOOKBACK_RANGE_RETRY_DELAYS_MS = [50, 250, 1000] as const;
const LOOKBACK_RANGE_READ_TIMEOUT_MS = 5_000;
const MAX_KNOWN_FRAMES = 512;
const MAX_FREQ_SAMPLES = 32;
const MAX_THROUGHPUT_SAMPLES = 24;
const THROUGHPUT_WINDOW_MS = 1_500;
const MAX_POST_SEEK_PENDING = 512;

type RangeReadResolution = "success" | "cancelled" | "exception" | "timeout" | "unavailable";

type VideoInputEvent = MessageEvent<VideoFrameInfo["frame"]>;

type TrackChunkRecord = {
  frameSeq: number;
  event: MessageEvent<CompressedVideo>;
  receiveTimeNs: bigint;
  publishTimeNs: bigint;
  isKeyframe: boolean;
  mayNeedRewrite: boolean;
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
};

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
    }
  | {
      ready: false;
      reason: "seek_recovering" | "source_behind" | "decoding";
      waitingFrameSeq?: number;
      submittedAtMs?: number;
      stallDurationMs: number;
    };

export type TopicVideoTrackOptions = {
  topic: string;
  config: SyncCoordinatorConfig;
  tracker: LiveVideoFrameTracker;
  initialCoordinatorEpoch?: number;
  diagnostics?: PlaybackDiagnostics;
  startTimeNs?: () => bigint | undefined;
  subscribeMessageRange?: SubscribeMessageRangeFn;
  acquireKeyframeSearchLock?: AcquireKeyframeSearchLockFn;
  decoderFactory?: StreamVideoDecoderFactory;
  now?: () => number;
  onStateChange?: () => void;
};

/**
 * Refcounted per-topic video decode track owned by SyncPresentationCoordinator.
 *
 * Solely owns:
 * - One streaming WorkerImageDecoder (with dedicated MessagePort output)
 * - One heap-aware VideoGopCache (for warm seek & segmentation frame lookup)
 * - One strictly bounded DecodedSlotRing (<= 4 live VideoFrames including displayed)
 * - Single-pass NAL parsing + monotonic VideoDiagnostics inspection
 * - Seek lookback recovery (with post-seek chunk buffering for seek-while-playing)
 * - Non-destructive soft timeouts, QuotaExceededError recovery, and hard-hang isolation
 */
export class TopicVideoTrack {
  public readonly topic: string;

  #config: SyncCoordinatorConfig;
  readonly #tracker: LiveVideoFrameTracker;
  readonly #diagnostics?: PlaybackDiagnostics;
  readonly #startTimeNs?: () => bigint | undefined;
  readonly #subscribeMessageRange?: SubscribeMessageRangeFn;
  readonly #acquireKeyframeSearchLock?: AcquireKeyframeSearchLockFn;
  readonly #decoderFactory: StreamVideoDecoderFactory;
  readonly #now: () => number;
  readonly #onStateChange?: () => void;

  readonly #cache = new VideoGopCache({ maxBytes: computeVideoGopCacheMaxBytes() });
  readonly #ring: DecodedSlotRing;

  #decoder: StreamVideoDecoderAdapter | undefined;
  #port: MessagePort | undefined;
  #decoderReady = false;
  #decoderInitPromise: Promise<void> | undefined;

  #state: TrackRuntimeState = "IDLE";
  #coordinatorEpoch = 0;
  #trackEpoch = 0;
  #nextFrameSeq = 1;

  #knownFrames: TrackChunkRecord[] = [];
  #pendingQueue: TrackChunkRecord[] = [];
  readonly #inflight = new Map<number, InflightChunk>();
  readonly #nonRetainedSubmitted = new Set<number>();
  #plannedTargetsNs: bigint[] = [];

  #sourceWatermarkNs: bigint | undefined;
  #sourceExhausted = false;
  #needsKeyframe = true;
  #cacheNeedsKeyframe = false;
  #lastInputPublishTimeNs: bigint | undefined;
  #afterTimestampReset: MessageEvent<CompressedVideo>[] = [];
  #lastCommitted: TrackChunkRecord | undefined;
  #lastCompletedFrameSeq = 0;
  #lastProgressAtMs = 0;
  #busyStartAtMs: number | undefined;
  #lastCompletedMediaNs: bigint | undefined;

  #seekTargetNs: bigint | undefined;
  #seekGeneration = 0;
  #lookbackCancel: (() => void) | undefined;
  #releaseSeekPlaybackLock: (() => void) | undefined;
  #postSeekPendingChunks: MessageEvent<CompressedVideo>[] = [];

  #recoveringReason: string | undefined;
  #fatalError: string | undefined;
  #lastErrorFrame: MessageEvent<CompressedVideo> | undefined;

  #diagnosticRun = new VideoRun();
  #lastInspectedReceiveTimeNs: bigint | undefined;
  #lastObservedReceiveTimeNs: bigint | undefined;
  readonly #frameIntervalMsSamples: number[] = [];
  readonly #throughputSamples: ThroughputSample[] = [];
  readonly #incompleteSources = new WeakMap<MessageEvent, MessageEvent<CompressedVideo>>();

  #disposed = false;

  public constructor(options: TopicVideoTrackOptions) {
    this.topic = options.topic;
    this.#config = options.config;
    this.#tracker = options.tracker;
    this.#diagnostics = options.diagnostics;
    this.#startTimeNs = options.startTimeNs;
    this.#subscribeMessageRange = options.subscribeMessageRange;
    this.#acquireKeyframeSearchLock = options.acquireKeyframeSearchLock;
    this.#decoderFactory = options.decoderFactory ?? (() => new WorkerImageDecoder());
    this.#now = options.now ?? (() => performance.now());
    this.#onStateChange = options.onStateChange;
    this.#ring = new DecodedSlotRing(this.#config.lookaheadSlots, this.#tracker);
    this.#coordinatorEpoch = options.initialCoordinatorEpoch ?? 0;
    this.#lastProgressAtMs = this.#now();
    this.#initDecoder();
  }

  public getState(): TrackRuntimeState {
    return this.#state;
  }

  public getRingSize(): number {
    return this.#ring.getSize();
  }

  public getDecoderHangDeadlineMs(): number | undefined {
    return this.#inflight.size > 0
      ? this.#lastProgressAtMs + this.#config.hardDecoderHangMs
      : undefined;
  }

  public getInflightCount(): number {
    return this.#inflight.size;
  }

  public getLastCommittedEvent(): MessageEvent<CompressedVideo> | undefined {
    return this.#lastCommitted?.event;
  }

  public getLastCommittedFrameSeq(): number | undefined {
    return this.#lastCommitted?.frameSeq;
  }

  public getLastCommittedReceiveTimeNs(): bigint | undefined {
    return this.#lastCommitted?.receiveTimeNs;
  }

  public updateConfig(config: SyncCoordinatorConfig): void {
    this.#config = config;
    this.#ring.setMaxSlots(config.lookaheadSlots);
  }

  /** Cached GOP frames for segmentation and diagnostics inspection. */
  public cachedFrames(): MessageEvent[] {
    return this.#cache.framesForTopic(this.topic);
  }

  /** Estimated topic publishing rate in Hz (used for adaptive effectiveMaxSkewMs). */
  public getEstimatedFrequencyHz(): number | undefined {
    if (this.#frameIntervalMsSamples.length === 0) {
      return undefined;
    }
    const sorted = [...this.#frameIntervalMsSamples].sort((a, b) => a - b);
    const medianMs = sorted[Math.floor(sorted.length / 2)]!;
    if (!Number.isFinite(medianMs) || medianMs <= 0) {
      return undefined;
    }
    return 1000 / medianMs;
  }

  public getEffectiveMaxSkewMs(): number {
    return computeEffectiveMaxSkewMs(this.#config.baseMaxSkewMs, this.getEstimatedFrequencyHz());
  }

  /** Sustained hardware decode throughput ratio (decoded media ms / active busy decode ms). */
  public getDecodeThroughputRatio(nowMs = this.#now()): number | undefined {
    const cutoff = nowMs - THROUGHPUT_WINDOW_MS;
    let totalMediaMs = 0;
    let totalBusyMs = 0;
    let count = 0;
    for (const sample of this.#throughputSamples) {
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

  /** Returns true if an intermediate frame in (afterNs, upToNs] was submitted without output retention. */
  public hasNonRetainedFrameInRange(afterNs: bigint, upToNs: bigint): boolean {
    for (const record of this.#knownFrames) {
      if (
        record.receiveTimeNs > afterNs &&
        record.receiveTimeNs <= upToNs &&
        this.#nonRetainedSubmitted.has(record.frameSeq) &&
        !this.#ring.hasFrameSeq(record.frameSeq)
      ) {
        return true;
      }
    }
    return false;
  }

  /** Number of upcoming planned targets currently satisfied by DecodedSlotRing or already committed. */
  public countReadyPlannedSlots(plannedTargetsNs: readonly bigint[]): number {
    let count = 0;
    const resetAt = this.#afterTimestampReset[0]?.receiveTime;
    const resetNs = resetAt == undefined ? undefined : toNanoSec(resetAt);
    for (const targetNs of plannedTargetsNs) {
      if (resetNs != undefined && targetNs >= resetNs) {
        continue;
      }
      const sourceReached =
        this.#sourceExhausted ||
        (this.#sourceWatermarkNs != undefined && this.#sourceWatermarkNs >= targetNs);
      if (!sourceReached) {
        continue;
      }
      const latest = this.#findLatestKnownAtOrBefore(targetNs);
      if (latest == undefined) {
        count++;
        continue;
      }
      if (
        this.#ring.hasFrameSeq(latest.frameSeq) ||
        this.#lastCommitted?.frameSeq === latest.frameSeq
      ) {
        count++;
      }
    }
    return count;
  }

  public setPlannedTargets(targetsNs: readonly bigint[]): void {
    if (this.#disposed) {
      return;
    }
    this.#plannedTargetsNs = [...targetsNs];
    this.#pumpToWorker();
  }

  /**
   * Handle discontinuity (seek, repeat, reset-iterator, pause-rewind, close).
   * Called synchronously BEFORE PlayerState emit on seek to prevent seek-while-playing races.
   */
  public onDiscontinuity(
    coordinatorEpoch: number,
    reason: "seek" | "reset-iterator" | "repeat" | "close" | "pause-rewind",
    targetTimeNs?: bigint,
  ): void {
    if (this.#disposed) {
      return;
    }
    const resetFrame =
      reason === "reset-iterator" && targetTimeNs != undefined
        ? this.#findLatestKnownAtOrBefore(targetTimeNs)?.event
        : undefined;
    this.#coordinatorEpoch = coordinatorEpoch;
    this.#cancelActiveLookback();

    // Acquire replacement seek lock before releasing old lock so UI controls never unlock between seeks.
    const nextSeekLock = reason === "seek" ? this.#acquireKeyframeSearchLock?.() : undefined;
    this.#releaseSeekLock();
    this.#releaseSeekPlaybackLock = nextSeekLock;

    this.#bumpTrackEpochAndResetDecoder();
    this.#knownFrames = [];
    this.#pendingQueue = [];
    this.#postSeekPendingChunks = [];
    this.#nonRetainedSubmitted.clear();
    this.#lastCommitted = undefined;
    this.#lastCompletedFrameSeq = 0;
    this.#lastCompletedMediaNs = undefined;
    this.#lastInputPublishTimeNs = undefined;
    this.#afterTimestampReset = [];
    this.#lastInspectedReceiveTimeNs = undefined;
    this.#diagnosticRun = new VideoRun();
    this.#sourceWatermarkNs = undefined;
    this.#sourceExhausted = false;
    this.#recoveringReason = undefined;
    this.#fatalError = undefined;
    this.#lastErrorFrame = undefined;
    this.#throughputSamples.length = 0;

    if (reason === "seek" && targetTimeNs != undefined) {
      this.#state = "SEEK_RECOVERING";
      this.#seekTargetNs = targetTimeNs;
      this.#seekGeneration++;
      this.#cacheNeedsKeyframe = true;
      this.#needsKeyframe = true;
      this.#cache.handleSeek(fromNanoSec(targetTimeNs));
    } else if (reason === "repeat" || reason === "close") {
      this.#state = "IDLE";
      this.#seekTargetNs = undefined;
      this.#needsKeyframe = true;
      if (reason === "close") {
        this.#cache.clearTopic(this.topic);
      }
    } else {
      // reset-iterator or pause-rewind: keep warm GOP cache for fast resume/seek!
      this.#state = "IDLE";
      this.#seekTargetNs = undefined;
      this.#needsKeyframe = true;
      if ((reason === "pause-rewind" || resetFrame != undefined) && targetTimeNs != undefined) {
        this.#seekTargetNs = targetTimeNs;
        this.#state = "SEEK_RECOVERING";
        this.#seekGeneration++;
        void this.#recoverSeek(
          this.#seekGeneration,
          targetTimeNs,
          resetFrame == undefined ? [] : [resetFrame],
        );
      }
    }
  }

  /**
   * Called synchronously from IterablePlayer.#stateSeekBackfill() after onDiscontinuity("seek").
   * Starts warm-cache replay or async subscribeMessageRange lookback immediately.
   */
  public onSeekBackfill(
    coordinatorEpoch: number,
    targetTimeNs: bigint,
    videoMessages: readonly MessageEvent<CompressedVideo>[],
  ): void {
    if (this.#disposed || coordinatorEpoch !== this.#coordinatorEpoch) {
      return;
    }
    if (this.#state !== "SEEK_RECOVERING" || this.#seekTargetNs !== targetTimeNs) {
      this.onDiscontinuity(coordinatorEpoch, "seek", targetTimeNs);
    }
    const generation = this.#seekGeneration;
    const topicMessages = videoMessages.filter((msg) => msg.topic === this.topic);
    void this.#recoverSeek(generation, targetTimeNs, topicMessages);
  }

  /**
   * Ingest lookahead compressed-video messages for this topic.
   * Performs single-pass NAL parsing + VideoGopCache insertion + monotonic VideoDiagnostics.inspect().
   */
  public ingestLookahead(args: {
    coordinatorEpoch: number;
    messages: readonly MessageEvent<CompressedVideo>[];
    sourceWatermarkNs: bigint;
    sourceExhausted: boolean;
  }): void {
    if (this.#disposed || args.coordinatorEpoch !== this.#coordinatorEpoch) {
      return;
    }
    this.#sourceWatermarkNs =
      this.#sourceWatermarkNs == undefined || args.sourceWatermarkNs > this.#sourceWatermarkNs
        ? args.sourceWatermarkNs
        : this.#sourceWatermarkNs;
    if (args.sourceExhausted) {
      this.#sourceExhausted = true;
    }

    if (this.#state === "SEEK_RECOVERING" && this.#seekTargetNs != undefined) {
      // Buffer post-seek chunks arriving while lookback/GOP seek is still running (seek-while-playing).
      for (const msg of args.messages) {
        if (msg.topic !== this.topic) {
          continue;
        }
        const receiveNs = toNanoSec(msg.receiveTime);
        if (
          receiveNs > this.#seekTargetNs &&
          this.#postSeekPendingChunks.length < MAX_POST_SEEK_PENDING
        ) {
          this.#postSeekPendingChunks.push(msg);
        }
      }
      this.#onStateChange?.();
      return;
    }

    if (args.messages.length > 0) {
      this.#ingestContinuousMessages(args.messages);
    }
    this.#pumpToWorker();
    this.#onStateChange?.();
  }

  /**
   * Evaluate whether this track is ready to present at `targetTimeNs`.
   * Enforces strict causality (receiveTime <= targetTimeNs) and detects hard decoder hangs.
   */
  public evaluateAtTarget(
    targetTimeNs: bigint,
    skewPolicy: SkewPolicy,
    nowMs = this.#now(),
  ): TrackTargetEvaluation {
    if (this.#disposed) {
      return { ready: true, status: "no_frame_before_t" };
    }
    if (this.#state === "SEEK_RECOVERING") {
      return {
        ready: false,
        reason: "seek_recovering",
        stallDurationMs: Math.max(0, nowMs - this.#lastProgressAtMs),
      };
    }

    // Lookahead may already include a camera restart. Keep the previous decoder and
    // its frames usable until the presentation target reaches the new segment.
    while (
      this.#afterTimestampReset.length > 0 &&
      toNanoSec(this.#afterTimestampReset[0]!.receiveTime) <= targetTimeNs
    ) {
      const next = this.#afterTimestampReset;
      this.#afterTimestampReset = [];
      const first = normalizeInputEvent(next[0]!);
      if (this.#lastInputPublishTimeNs != undefined) {
        this.#diagnostics?.decoderReset(
          this.topic,
          toNanoSec(first.receiveTime),
          this.#lastInputPublishTimeNs,
          toNanoSec(first.message.timestamp),
        );
      }
      this.#bumpTrackEpochAndResetDecoder();
      this.#cache.clearTopic(this.topic);
      this.#knownFrames = [];
      this.#pendingQueue = [];
      this.#nonRetainedSubmitted.clear();
      this.#needsKeyframe = true;
      this.#cacheNeedsKeyframe = false;
      this.#lastCommitted = undefined;
      this.#lastCompletedMediaNs = undefined;
      this.#lastInputPublishTimeNs = undefined;
      this.#ingestContinuousMessages(next);
      this.#pumpToWorker();
    }

    // Detect terminal single-track hang (>= hardDecoderHangMs with zero decoder progress while inflight).
    if (
      this.#inflight.size > 0 &&
      nowMs - this.#lastProgressAtMs >= this.#config.hardDecoderHangMs
    ) {
      this.#handleHardHang(targetTimeNs, nowMs);
    }

    if (this.#state === "HANG_RESETTING" || this.#state === "ERROR_RECOVERING") {
      return {
        ready: true,
        status: "decoder_recovering",
        recoveringReason: this.#recoveringReason ?? "recovering",
      };
    }
    if (this.#fatalError != undefined) {
      return {
        ready: true,
        status: "error",
        error: this.#fatalError,
      };
    }

    const latest = this.#findLatestKnownAtOrBefore(targetTimeNs);
    const sourceCoversTarget =
      this.#sourceExhausted ||
      (this.#sourceWatermarkNs != undefined && this.#sourceWatermarkNs >= targetTimeNs);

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

    // If waiting for an initial keyframe and latest has no preceding keyframe yet, don't deadlock group.
    if (
      this.#needsKeyframe &&
      !this.#ring.hasFrameSeq(latest.frameSeq) &&
      !this.#inflight.has(latest.frameSeq) &&
      !this.#pendingQueue.some((item) => item.frameSeq === latest.frameSeq)
    ) {
      return { ready: true, status: "waiting_keyframe" };
    }

    const isInRing = this.#ring.hasFrameSeq(latest.frameSeq);
    const isAlreadyCommitted = this.#lastCommitted?.frameSeq === latest.frameSeq;

    if (isInRing || isAlreadyCommitted) {
      const skewMs = Math.max(0, Number(targetTimeNs - latest.receiveTimeNs) / 1e6);
      const effectiveMaxSkewMs = this.getEffectiveMaxSkewMs();
      const isStale = sourceCoversTarget && skewMs > effectiveMaxSkewMs;

      if (isStale) {
        const streamEnded = this.#sourceExhausted || skewMs >= this.#config.sourceEndedThresholdMs;
        return {
          ready: true,
          frameSeq: latest.frameSeq,
          unchanged: isAlreadyCommitted && !isInRing,
          status: "stale_source",
          event: latest.event,
          receiveTimeNs: latest.receiveTimeNs,
          mediaTimeNs: latest.publishTimeNs,
          skewMs,
          staleReason: this.#sourceExhausted ? "after_last_frame" : "source_gap",
          streamEnded,
        };
      }

      void skewPolicy;
      return {
        ready: true,
        frameSeq: latest.frameSeq,
        unchanged: isAlreadyCommitted && !isInRing,
        status: "ready",
        event: latest.event,
        receiveTimeNs: latest.receiveTimeNs,
        mediaTimeNs: latest.publishTimeNs,
        skewMs,
      };
    }

    // If this target landed on an intermediate frame previously submitted with retainOutput=false
    // (e.g. abrupt speed-down or playUntil step), immediately recover it from warm VideoGopCache!
    if (this.#nonRetainedSubmitted.has(latest.frameSeq)) {
      this.#nonRetainedSubmitted.delete(latest.frameSeq);
      this.#bumpTrackEpochAndResetDecoder();
      const recovered = this.#replayWarmGopAt(latest.receiveTimeNs, this.#trackEpoch);
      if (!recovered) {
        this.#needsKeyframe = true;
        return { ready: true, status: "waiting_keyframe" };
      }
      this.#pumpToWorker();
      return {
        ready: false,
        reason: "decoding",
        waitingFrameSeq: this.#findLatestKnownAtOrBefore(targetTimeNs)?.frameSeq,
        submittedAtMs: nowMs,
        stallDurationMs: 0,
      };
    }

    // Frame exists in pendingQueue or inflight — make sure it is submitted if pending.
    if (this.#pendingQueue.some((item) => item.frameSeq === latest.frameSeq)) {
      this.#ensurePlannedTargetIncludes(targetTimeNs);
      this.#pumpToWorker();
    }

    const inflight = this.#inflight.get(latest.frameSeq);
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
   * Build per-panel TopicPresentationSlot objects for an atomic commit at `targetTimeNs`.
   * Independent VideoFrame handles share the underlying decoded surface.
   */
  public commitForPanels(args: {
    targetTimeNs: bigint;
    panelIds: readonly string[];
    panelLastFrameSeq: ReadonlyMap<string, number>;
    skewPolicy: SkewPolicy;
    nowMs?: number;
  }): Map<string, TopicPresentationSlot> {
    const { targetTimeNs, panelIds, panelLastFrameSeq, skewPolicy } = args;
    const evaluation = this.evaluateAtTarget(targetTimeNs, skewPolicy, args.nowMs);
    const result = new Map<string, TopicPresentationSlot>();

    if (!evaluation.ready) {
      const slot: TopicPresentationSlot = {
        status: "decoder_stalled",
        lastCommittedReceiveTimeNs: this.#lastCommitted?.receiveTimeNs,
        stallDurationMs: evaluation.stallDurationMs,
      };
      for (const panelId of panelIds) {
        result.set(panelId, slot);
      }
      return result;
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
      for (const panelId of panelIds) {
        result.set(panelId, slot);
      }
      return result;
    }

    const frameSeq = evaluation.frameSeq!;
    const event = evaluation.event!;
    const receiveTimeNs = evaluation.receiveTimeNs!;
    const mediaTimeNs = evaluation.mediaTimeNs!;
    const skewMs = evaluation.skewMs ?? 0;

    const clearDisplay = evaluation.status === "stale_source" && skewPolicy === "clear_on_stale";

    // Determine which panels actually need a fresh VideoFrame checkout from DecodedSlotRing.
    const panelsNeedingFrame: string[] = [];
    for (const panelId of panelIds) {
      if (clearDisplay) {
        continue;
      }
      const alreadyHasFrame = panelLastFrameSeq.get(panelId) === frameSeq;
      if (!alreadyHasFrame && this.#ring.hasFrameSeq(frameSeq)) {
        panelsNeedingFrame.push(panelId);
      }
    }

    const checkedOutByPanel = new Map<string, CheckedOutFrame>();
    for (let i = 0; i < panelsNeedingFrame.length; i++) {
      const panelId = panelsNeedingFrame[i]!;
      const isLastConsumer = i === panelsNeedingFrame.length - 1;
      const checkedOut = this.#ring.checkout(frameSeq, isLastConsumer ? "transfer" : "clone");
      if (checkedOut != undefined) {
        checkedOutByPanel.set(panelId, checkedOut);
      }
    }

    for (const panelId of panelIds) {
      const checkedOut = checkedOutByPanel.get(panelId);
      const unchanged = checkedOut == undefined && !clearDisplay;
      if (evaluation.status === "stale_source") {
        result.set(panelId, {
          status: "stale_source",
          frame: checkedOut?.frame,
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
        });
      } else {
        result.set(panelId, {
          status: "ready",
          frame: checkedOut?.frame,
          unchanged,
          frameSeq,
          event,
          receiveTimeNs,
          mediaTimeNs,
          skewMs,
          onFrameClosed: checkedOut?.onFrameClosed,
        });
      }
    }

    // Advance committed frontier & prune strictly older ring entries to free GPU surfaces immediately.
    const committedRecord = this.#knownFrames.find((r) => r.frameSeq === frameSeq);
    if (committedRecord != undefined) {
      this.#lastCommitted = committedRecord;
    }
    this.#ring.pruneBefore(frameSeq);
    this.#pruneKnownFrames(frameSeq);
    // Prune freed ring capacity so next lookahead frames can submit right away.
    this.#pumpToWorker();

    return result;
  }

  /** A transferred candidate was discarded before it reached the panel. If a later
   * target needs the same source frame, allow normal GOP recovery to supply it. */
  public discardUnpresentedFrame(): void {
    if (this.#lastCommitted != undefined && !this.#ring.hasFrameSeq(this.#lastCommitted.frameSeq)) {
      this.#nonRetainedSubmitted.add(this.#lastCommitted.frameSeq);
      this.#lastCommitted = undefined;
    }
  }

  public dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#state = "DISPOSED";
    this.#afterTimestampReset = [];
    this.#cancelActiveLookback();
    this.#releaseSeekLock();
    this.#ring.clear();
    this.#inflight.clear();
    this.#pendingQueue = [];
    this.#postSeekPendingChunks = [];
    this.#knownFrames = [];
    this.#nonRetainedSubmitted.clear();
    this.#cache.clearTopic(this.topic);
    this.#diagnostics?.release(this.topic, this);
    if (this.#port != undefined) {
      // MessagePort requires null to clear its event handler.
      // eslint-disable-next-line no-restricted-syntax
      this.#port.onmessage = null;
      this.#port.close();
      this.#port = undefined;
    }
    this.#decoder?.terminate();
    this.#decoder = undefined;
  }

  #initDecoder(): void {
    if (this.#disposed) {
      return;
    }
    try {
      const decoder = this.#decoderFactory();
      this.#decoder = decoder;
      const channel = createMessageChannelCompat();
      this.#port = channel.port1;
      channel.port1.onmessage = (event) => {
        this.#handleWorkerMessage(event.data as WorkerStreamOutMessage);
      };
      this.#decoderInitPromise = decoder
        .initStreamPort(channel.port2)
        .then(() => {
          if (this.#disposed || this.#decoder !== decoder) {
            return;
          }
          this.#decoderReady = true;
          this.#pumpToWorker();
        })
        .catch((error: unknown) => {
          if (!this.#disposed && this.#decoder === decoder) {
            log.error(`Failed to initialize video decoder stream port for ${this.topic}:`, error);
            this.#fatalError = error instanceof Error ? error.message : String(error);
            this.#onStateChange?.();
          }
        });
    } catch (error) {
      log.error(`Failed to construct video decoder for ${this.topic}:`, error);
      this.#fatalError = error instanceof Error ? error.message : String(error);
    }
  }

  #bumpTrackEpochAndResetDecoder(): void {
    this.#trackEpoch++;
    this.#ring.clear();
    this.#inflight.clear();
    this.#busyStartAtMs = undefined;
    this.#lastProgressAtMs = this.#now();
    const epoch = this.#trackEpoch;
    if (this.#decoder != undefined) {
      void this.#decoder.resetStream(epoch).catch((error: unknown) => {
        if (!this.#disposed) {
          log.warn(`resetStream failed for ${this.topic}:`, error);
        }
      });
    }
  }

  #ingestContinuousMessages(rawMessages: readonly MessageEvent<CompressedVideo>[]): void {
    if (this.#afterTimestampReset.length > 0) {
      for (const raw of rawMessages) {
        this.#afterTimestampReset.push(raw);
      }
      return;
    }
    const frames: VideoInputEvent[] = [];
    for (const [index, raw] of rawMessages.entries()) {
      if (raw.topic !== this.topic) {
        continue;
      }
      const normalized = normalizeInputEvent(raw);
      const publishNs = toNanoSec(normalized.message.timestamp);
      if (this.#lastInputPublishTimeNs != undefined && publishNs < this.#lastInputPublishTimeNs) {
        this.#afterTimestampReset = rawMessages.slice(index);
        break;
      }
      this.#lastInputPublishTimeNs = publishNs;
      if (!hasIntegerTime(raw.message.timestamp)) {
        this.#incompleteSources.set(normalized, raw);
      }
      frames.push(normalized);
    }
    if (frames.length === 0) {
      return;
    }

    const preParsed = new Map<MessageEvent, PreParsedVideoFrameInfo | false>();
    const lookupFrameInfo: VideoFrameInfoLookup = (msg) => {
      const cached = preParsed.get(msg);
      if (cached != undefined) {
        return cached === false ? undefined : cached;
      }
      const fromGop = this.#cache.getFrameInfo(msg);
      if (fromGop != undefined) {
        preParsed.set(msg, fromGop);
        return fromGop;
      }
      const parsed = parseVideoFrameInfo(msg);
      preParsed.set(
        msg,
        parsed != undefined
          ? {
              isKeyframe: parsed.isKeyframe,
              mayNeedRewrite: parsed.mayNeedRewrite,
              byteLength: parsed.byteLength,
            }
          : false,
      );
      return parsed;
    };

    // Monotonic forward VideoDiagnostics.inspect() (single-pass NAL scan reused for cache + worker).
    const diagnostics = this.#diagnostics;
    const lastReceiveTime = toNanoSec(frames[frames.length - 1]!.receiveTime);
    const run = diagnostics?.claimRun(
      this.topic,
      this,
      this.#diagnosticRun,
      this.#lastInspectedReceiveTimeNs,
    );
    if (diagnostics != undefined && run != undefined) {
      this.#diagnosticRun = run;
      for (const frame of frames) {
        const receiveNs = toNanoSec(frame.receiveTime);
        if (
          this.#lastInspectedReceiveTimeNs != undefined &&
          receiveNs <= this.#lastInspectedReceiveTimeNs
        ) {
          continue;
        }
        const sourceEvent = this.#incompleteSources.get(frame) ?? frame;
        const info = diagnostics.inspect(this.topic, sourceEvent, this.#diagnosticRun);
        this.#lastInspectedReceiveTimeNs = receiveNs;
        if (
          info != undefined &&
          info.problem == undefined &&
          hasIntegerTime(frame.message.timestamp) &&
          frame.message.data.length > 0
        ) {
          preParsed.set(frame, {
            isKeyframe: info.key,
            mayNeedRewrite: info.mayNeedRewrite,
            byteLength: frame.message.data.length,
          });
        } else if (info?.problem != undefined) {
          preParsed.set(frame, false);
        }
      }
    }

    // Update VideoGopCache without re-scanning NAL units.
    if (this.#cacheNeedsKeyframe) {
      const suffix = sliceFromLastKeyframe(frames, lookupFrameInfo);
      if (suffix.length > 0 && lookupFrameInfo(suffix[0]!)?.isKeyframe === true) {
        this.#cache.addFrameRange(suffix, lookupFrameInfo);
        this.#cacheNeedsKeyframe = false;
      }
    } else {
      this.#cache.addFrames(frames, lookupFrameInfo);
    }

    // Append valid decodable frames to knownFrames + pendingQueue & update frequency estimate.
    for (const frame of frames) {
      const info = lookupFrameInfo(frame);
      if (info == undefined) {
        continue;
      }
      const receiveTimeNs = toNanoSec(frame.receiveTime);
      const publishTimeNs = toNanoSec(frame.message.timestamp);

      // Deduplicate identical consecutive frames (e.g., overlap at seek boundary).
      const prevKnown = this.#knownFrames.at(-1);
      if (prevKnown != undefined && sameVideoFrameMessage(prevKnown.event, frame)) {
        continue;
      }

      if (
        this.#lastObservedReceiveTimeNs != undefined &&
        receiveTimeNs > this.#lastObservedReceiveTimeNs
      ) {
        const deltaMs = Number(receiveTimeNs - this.#lastObservedReceiveTimeNs) / 1e6;
        if (deltaMs > 0.5 && deltaMs < 10_000) {
          this.#frameIntervalMsSamples.push(deltaMs);
          if (this.#frameIntervalMsSamples.length > MAX_FREQ_SAMPLES) {
            this.#frameIntervalMsSamples.shift();
          }
        }
      }
      this.#lastObservedReceiveTimeNs = receiveTimeNs;

      const record: TrackChunkRecord = {
        frameSeq: this.#nextFrameSeq++,
        event: normalizeCompressedVideoEvent(frame),
        receiveTimeNs,
        publishTimeNs,
        isKeyframe: info.isKeyframe,
        mayNeedRewrite: info.mayNeedRewrite,
      };
      this.#knownFrames.push(record);
      this.#pendingQueue.push(record);
    }

    if (this.#knownFrames.length > MAX_KNOWN_FRAMES) {
      this.#knownFrames.splice(0, this.#knownFrames.length - MAX_KNOWN_FRAMES);
    }
    if (this.#state === "IDLE") {
      this.#state = "STREAMING_CONTINUOUS";
    }
    void lastReceiveTime;
  }

  #pumpToWorker(): void {
    if (
      this.#disposed ||
      !this.#decoderReady ||
      this.#decoder == undefined ||
      this.#state === "SEEK_RECOVERING" ||
      this.#pendingQueue.length === 0
    ) {
      return;
    }

    // If waiting for keyframe, drop leading deltas that cannot be decoded without an IDR.
    if (this.#needsKeyframe) {
      const keyIdx = this.#pendingQueue.findIndex((item) => item.isKeyframe);
      if (keyIdx < 0) {
        this.#pendingQueue = [];
        return;
      }
      if (keyIdx > 0) {
        this.#pendingQueue.splice(0, keyIdx);
      }
    }

    const targets = this.#plannedTargetsNs;
    const maxPlannedTargetNs = targets.length > 0 ? targets[targets.length - 1]! : undefined;
    const firstTargetNs = targets[0];

    const toSubmit: StreamVideoChunkInput[] = [];
    const submittedRecords: Array<{ record: TrackChunkRecord; retainOutput: boolean }> = [];

    let inflightRetained = 0;
    for (const item of this.#inflight.values()) {
      if (item.retainOutput) {
        inflightRetained++;
      }
    }

    const maxInflight = Math.max(2, this.#config.maxInflightChunks);
    const maxSlots = this.#ring.getMaxSlots();

    while (this.#pendingQueue.length > 0 && this.#inflight.size + toSubmit.length < maxInflight) {
      const current = this.#pendingQueue[0]!;

      // Do not pre-submit frames beyond the planned lookahead targets; wait until target slots shift.
      if (maxPlannedTargetNs != undefined && current.receiveTimeNs > maxPlannedTargetNs) {
        break;
      }

      const next = this.#pendingQueue[1];
      let retainOutput = true;

      if (targets.length > 0) {
        // Current chunk is strictly superseded for ALL planned targets iff `next` exists and no
        // planned target T falls in [current.receiveTimeNs, next.receiveTimeNs).
        if (next != undefined) {
          let isTargetWinner = false;
          for (const targetNs of targets) {
            if (current.receiveTimeNs <= targetNs && next.receiveTimeNs > targetNs) {
              isTargetWinner = true;
              break;
            }
          }
          retainOutput = isTargetWinner;
        } else {
          // `current` is the last known chunk <= maxPlannedTargetNs.
          // If it's after T_1 and sourceWatermark hasn't reached the next target yet, hold briefly
          // when decoder already has work so we don't needlessly retain an intermediate P-frame.
          const isForFirstTarget =
            firstTargetNs != undefined && current.receiveTimeNs <= firstTargetNs;
          const futureTarget = targets.find((t) => t >= current.receiveTimeNs);
          if (
            !isForFirstTarget &&
            futureTarget != undefined &&
            !this.#sourceExhausted &&
            (this.#sourceWatermarkNs == undefined || this.#sourceWatermarkNs < futureTarget) &&
            this.#inflight.size + toSubmit.length >= 2
          ) {
            break;
          }
          retainOutput = true;
        }
      }

      // Enforce GPU surface cap: never allow ring + inflight retained frames to exceed maxSlots,
      // except always allow T_1's frame so the imminent commit can never starve!
      const isUrgentFirstTarget =
        firstTargetNs != undefined && current.receiveTimeNs <= firstTargetNs;
      if (
        retainOutput &&
        !isUrgentFirstTarget &&
        this.#ring.getSize() + inflightRetained >= maxSlots
      ) {
        break;
      }

      this.#pendingQueue.shift();
      if (current.isKeyframe) {
        this.#needsKeyframe = false;
        if (this.#state === "ERROR_RECOVERING" || this.#state === "HANG_RESETTING") {
          this.#state = "STREAMING_CONTINUOUS";
          this.#recoveringReason = undefined;
        }
      }

      toSubmit.push({
        frame: current.event.message,
        receiveTimeNs: current.receiveTimeNs,
        frameSeq: current.frameSeq,
        retainOutput,
        frameInfo: {
          type: current.isKeyframe ? "key" : "delta",
          mayNeedRewrite: current.mayNeedRewrite,
        },
      });
      submittedRecords.push({ record: current, retainOutput });
      if (retainOutput) {
        inflightRetained++;
      } else {
        this.#nonRetainedSubmitted.add(current.frameSeq);
      }
    }

    if (toSubmit.length === 0) {
      return;
    }

    const nowMs = this.#now();
    const epoch = this.#trackEpoch;
    if (this.#inflight.size === 0) {
      this.#lastProgressAtMs = nowMs;
      this.#busyStartAtMs = nowMs;
    }
    for (const { record, retainOutput } of submittedRecords) {
      this.#inflight.set(record.frameSeq, {
        ...record,
        epoch,
        retainOutput,
        submittedAtMs: nowMs,
      });
    }

    void this.#decoder
      .submitStreamChunks({
        epoch,
        chunks: toSubmit,
        h264HardwareAcceleration: this.#config.h264HardwareAcceleration,
      })
      .catch((error: unknown) => {
        if (!this.#disposed && epoch === this.#trackEpoch) {
          this.#handleDecoderFailure(
            epoch,
            submittedRecords[0]!.record.frameSeq,
            error instanceof Error ? error.message : String(error),
            "decoder-error",
          );
        }
      });
  }

  #handleWorkerMessage(msg: WorkerStreamOutMessage): void {
    if (this.#disposed) {
      if (msg.type === "decoded-frame") {
        closeVideoFrameSafe(msg.frame);
      }
      return;
    }

    if (msg.epoch !== this.#trackEpoch) {
      // Stale epoch output: close transferred VideoFrame immediately to prevent GPU leaks!
      if (msg.type === "decoded-frame") {
        closeVideoFrameSafe(msg.frame);
      }
      return;
    }

    const nowMs = this.#now();

    if (msg.type === "decoded-frame") {
      this.#lastProgressAtMs = nowMs;
      this.#tracker.acquired();
      const inflight = this.#inflight.get(msg.frameSeq);
      this.#inflight.delete(msg.frameSeq);
      this.#completeSeqAccounting(msg.frameSeq, inflight, nowMs, 0);

      const event =
        inflight?.event ?? this.#knownFrames.find((item) => item.frameSeq === msg.frameSeq)?.event;
      if (event == undefined) {
        closeVideoFrameSafe(msg.frame);
        this.#tracker.closed();
        return;
      }

      const decodeMsFromSubmit =
        inflight != undefined
          ? Math.max(0, nowMs - inflight.submittedAtMs)
          : Math.max(0, msg.decodedAtMs - msg.submittedAtMs);
      this.#diagnostics?.recordDecodeFromSubmit(this.topic, decodeMsFromSubmit, 0);

      this.#ring.insert({
        epoch: msg.epoch,
        frameSeq: msg.frameSeq,
        receiveTimeNs: msg.receiveTimeNs,
        originalTimestampNs: msg.originalTimestampNs,
        frame: msg.frame,
        event,
        submittedAtMs: inflight?.submittedAtMs ?? msg.submittedAtMs,
        decodedAtMs: nowMs,
      });

      if (this.#state === "ERROR_RECOVERING" || this.#state === "HANG_RESETTING") {
        this.#state = "STREAMING_CONTINUOUS";
        this.#recoveringReason = undefined;
      }

      this.#pumpToWorker();
      this.#onStateChange?.();
      return;
    }

    if (msg.type === "progress") {
      this.#lastProgressAtMs = nowMs;
      let droppedNonPresented = 0;
      let latestCompletedInflight: InflightChunk | undefined;
      for (const [seq, item] of this.#inflight.entries()) {
        if (seq <= msg.lastCompletedFrameSeq) {
          this.#inflight.delete(seq);
          if (!item.retainOutput) {
            droppedNonPresented++;
          }
          if (latestCompletedInflight == undefined || seq > latestCompletedInflight.frameSeq) {
            latestCompletedInflight = item;
          }
        }
      }
      this.#completeSeqAccounting(
        msg.lastCompletedFrameSeq,
        latestCompletedInflight,
        nowMs,
        droppedNonPresented,
      );
      if (droppedNonPresented > 0) {
        this.#diagnostics?.recordDecodeFromSubmit(
          this.topic,
          latestCompletedInflight != undefined
            ? Math.max(0, nowMs - latestCompletedInflight.submittedAtMs)
            : 0,
          droppedNonPresented,
        );
      }
      this.#pumpToWorker();
      this.#onStateChange?.();
      return;
    }

    this.#handleDecoderFailure(msg.epoch, msg.frameSeq, msg.message, msg.type);
  }

  #completeSeqAccounting(
    completedSeq: number,
    inflight: InflightChunk | undefined,
    nowMs: number,
    _droppedCount: number,
  ): void {
    if (completedSeq > this.#lastCompletedFrameSeq) {
      this.#lastCompletedFrameSeq = completedSeq;
    }
    if (inflight != undefined) {
      const mediaNs = inflight.receiveTimeNs;
      if (
        this.#lastCompletedMediaNs != undefined &&
        mediaNs > this.#lastCompletedMediaNs &&
        this.#busyStartAtMs != undefined
      ) {
        const mediaMs = Number(mediaNs - this.#lastCompletedMediaNs) / 1e6;
        const busyMs = Math.max(0.5, nowMs - this.#busyStartAtMs);
        if (mediaMs > 0 && mediaMs < 10_000) {
          this.#throughputSamples.push({ atMs: nowMs, mediaMs, busyMs });
          if (this.#throughputSamples.length > MAX_THROUGHPUT_SAMPLES) {
            this.#throughputSamples.shift();
          }
        }
      }
      this.#lastCompletedMediaNs = mediaNs;
      this.#busyStartAtMs = this.#inflight.size > 0 ? nowMs : undefined;
    } else if (this.#inflight.size === 0) {
      this.#busyStartAtMs = undefined;
    }
  }

  #handleDecoderFailure(
    epoch: number,
    frameSeq: number,
    message: string,
    kind: "codec-reclaimed" | "decoder-error" | "out-of-order",
  ): void {
    if (this.#disposed || epoch !== this.#trackEpoch) {
      return;
    }
    playbackPerformanceMetrics.recordPlaybackWindowDecoderError();
    log.warn(`Video track ${this.topic} ${kind} at frameSeq=${frameSeq}: ${message}`);

    const failedRecord =
      this.#inflight.get(frameSeq) ?? this.#knownFrames.find((item) => item.frameSeq === frameSeq);
    const sameCorruptRetry =
      kind === "decoder-error" &&
      failedRecord != undefined &&
      this.#lastErrorFrame != undefined &&
      sameVideoFrameMessage(this.#lastErrorFrame, failedRecord.event);
    this.#lastErrorFrame = kind === "decoder-error" ? failedRecord?.event : undefined;

    this.#state = "ERROR_RECOVERING";
    this.#recoveringReason = kind;
    this.#trackEpoch++;
    this.#ring.clear();
    this.#inflight.clear();
    this.#busyStartAtMs = undefined;
    this.#lastProgressAtMs = this.#now();

    const nextEpoch = this.#trackEpoch;
    const recreateOp =
      kind === "codec-reclaimed" || kind === "decoder-error"
        ? this.#decoder?.recreateDecoder(nextEpoch)
        : this.#decoder?.resetStream(nextEpoch);

    void Promise.resolve(recreateOp)
      .then(() => {
        if (this.#disposed || this.#trackEpoch !== nextEpoch) {
          return;
        }
        // Attempt warm GOP recovery for codec-reclaimed or transient failures (unless same corrupt frame failed twice).
        if (!sameCorruptRetry && failedRecord != undefined) {
          const recovered = this.#replayWarmGopAt(failedRecord.receiveTimeNs, nextEpoch);
          if (recovered) {
            this.#pumpToWorker();
            this.#onStateChange?.();
            return;
          }
        }
        // Fallback: wait cleanly for next IDR keyframe without crashing or stalling other cameras.
        this.#needsKeyframe = true;
        this.#pumpToWorker();
        this.#onStateChange?.();
      })
      .catch((error: unknown) => {
        if (!this.#disposed && this.#trackEpoch === nextEpoch) {
          this.#fatalError = error instanceof Error ? error.message : String(error);
          this.#onStateChange?.();
        }
      });

    this.#onStateChange?.();
  }

  #handleHardHang(targetTimeNs: bigint, nowMs: number): void {
    if (this.#state === "HANG_RESETTING") {
      return;
    }
    playbackPerformanceMetrics.recordPlaybackWindowDecoderError();
    log.warn(
      `Video track ${this.topic} hard decoder hang (>=${this.#config.hardDecoderHangMs}ms); isolating and recreating decoder`,
    );
    this.#state = "HANG_RESETTING";
    this.#recoveringReason = "hard_hang";
    this.#trackEpoch++;
    this.#ring.clear();
    this.#inflight.clear();
    this.#busyStartAtMs = undefined;
    this.#lastProgressAtMs = nowMs;
    this.#needsKeyframe = true;

    const nextEpoch = this.#trackEpoch;
    void this.#decoder
      ?.recreateDecoder(nextEpoch)
      .then(() => {
        if (this.#disposed || this.#trackEpoch !== nextEpoch) {
          return;
        }
        const sourceNs = this.#findLatestKnownAtOrBefore(targetTimeNs)?.receiveTimeNs;
        const recovered = this.#replayWarmGopAt(sourceNs ?? targetTimeNs, nextEpoch);
        if (!recovered) {
          this.#needsKeyframe = true;
        }
        this.#pumpToWorker();
        this.#onStateChange?.();
      })
      .catch((error: unknown) => {
        if (!this.#disposed && this.#trackEpoch === nextEpoch) {
          this.#fatalError = error instanceof Error ? error.message : String(error);
          this.#onStateChange?.();
        }
      });
    this.#onStateChange?.();
  }

  #replayWarmGopAt(targetTimeNs: bigint, expectedTrackEpoch: number): boolean {
    if (
      this.#decoder == undefined ||
      !this.#decoderReady ||
      this.#trackEpoch !== expectedTrackEpoch
    ) {
      return false;
    }
    const gop = this.#cache.seekAndReturnFramesForReceiveTime(
      this.topic,
      fromNanoSec(targetTimeNs),
    );
    if (gop == undefined || gop.length === 0) {
      return false;
    }

    const chunks: StreamVideoChunkInput[] = [];
    const replayedRecords: TrackChunkRecord[] = [];
    for (let i = 0; i < gop.length; i++) {
      const event = gop[i] as MessageEvent<CompressedVideo>;
      const info = this.#cache.getFrameInfo(event) ?? parseVideoFrameInfo(event);
      if (info == undefined) {
        continue;
      }
      const normalized = normalizeCompressedVideoEvent(normalizeInputEvent(event));
      const record: TrackChunkRecord = {
        frameSeq: this.#nextFrameSeq++,
        event: normalized,
        receiveTimeNs: toNanoSec(normalized.receiveTime),
        publishTimeNs: toNanoSec(normalized.message.timestamp),
        isKeyframe: info.isKeyframe,
        mayNeedRewrite: info.mayNeedRewrite,
      };
      replayedRecords.push(record);
      const isLast = i === gop.length - 1;
      chunks.push({
        frame: normalized.message,
        receiveTimeNs: record.receiveTimeNs,
        frameSeq: record.frameSeq,
        retainOutput: isLast,
        frameInfo: {
          type: record.isKeyframe ? "key" : "delta",
          mayNeedRewrite: record.mayNeedRewrite,
        },
      });
    }
    if (chunks.length === 0 || replayedRecords.length === 0) {
      return false;
    }

    // Preserve any already-ingested future lookahead frames strictly after the replayed GOP in
    // chronological order, re-sequencing them with monotonic frameSeqs and re-queuing them into
    // #pendingQueue so the warm decoder seamlessly continues decoding after replay!
    const lastReplayedReceiveNs = replayedRecords[replayedRecords.length - 1]!.receiveTimeNs;
    const futureExisting = this.#knownFrames
      .filter((item) => item.receiveTimeNs > lastReplayedReceiveNs)
      .sort((a, b) =>
        a.receiveTimeNs < b.receiveTimeNs ? -1 : a.receiveTimeNs > b.receiveTimeNs ? 1 : 0,
      );
    const futureRecords: TrackChunkRecord[] = [];
    for (const item of futureExisting) {
      const prev = futureRecords.at(-1);
      if (prev != undefined && sameVideoFrameMessage(prev.event, item.event)) {
        continue;
      }
      futureRecords.push({
        ...item,
        frameSeq: this.#nextFrameSeq++,
      });
    }

    const nowMs = this.#now();
    this.#needsKeyframe = false;
    this.#lastProgressAtMs = nowMs;
    this.#busyStartAtMs = nowMs;
    this.#nonRetainedSubmitted.clear();
    this.#knownFrames = [...replayedRecords, ...futureRecords];
    if (this.#knownFrames.length > MAX_KNOWN_FRAMES) {
      this.#knownFrames.splice(0, this.#knownFrames.length - MAX_KNOWN_FRAMES);
    }
    this.#pendingQueue = [...futureRecords];

    for (let i = 0; i < replayedRecords.length; i++) {
      const record = replayedRecords[i]!;
      const retainOutput = chunks[i]!.retainOutput;
      if (!retainOutput) {
        this.#nonRetainedSubmitted.add(record.frameSeq);
      }
      this.#inflight.set(record.frameSeq, {
        ...record,
        epoch: expectedTrackEpoch,
        retainOutput,
        submittedAtMs: nowMs,
      });
    }
    void this.#decoder
      .submitStreamChunks({
        epoch: expectedTrackEpoch,
        chunks,
        h264HardwareAcceleration: this.#config.h264HardwareAcceleration,
      })
      .catch((error: unknown) => {
        if (!this.#disposed && expectedTrackEpoch === this.#trackEpoch) {
          this.#handleDecoderFailure(
            expectedTrackEpoch,
            replayedRecords[0]!.frameSeq,
            error instanceof Error ? error.message : String(error),
            "decoder-error",
          );
        }
      });
    return true;
  }

  async #recoverSeek(
    generation: number,
    targetNs: bigint,
    backfillMessages: readonly MessageEvent<CompressedVideo>[],
  ): Promise<void> {
    const targetTime = fromNanoSec(targetNs);
    const coordinatorEpoch = this.#coordinatorEpoch;
    try {
      await this.#decoderInitPromise;
      if (
        this.#disposed ||
        generation !== this.#seekGeneration ||
        coordinatorEpoch !== this.#coordinatorEpoch
      ) {
        return;
      }

      const normalizedBackfill = backfillMessages.map((msg) => normalizeInputEvent(msg));
      const preParsed = new Map<MessageEvent, PreParsedVideoFrameInfo | false>();
      const lookupFrameInfo: VideoFrameInfoLookup = (msg) => {
        const cached = preParsed.get(msg);
        if (cached != undefined) {
          return cached === false ? undefined : cached;
        }
        const fromGop = this.#cache.getFrameInfo(msg);
        if (fromGop != undefined) {
          preParsed.set(msg, fromGop);
          return fromGop;
        }
        const parsed = parseVideoFrameInfo(msg);
        preParsed.set(
          msg,
          parsed != undefined
            ? {
                isKeyframe: parsed.isKeyframe,
                mayNeedRewrite: parsed.mayNeedRewrite,
                byteLength: parsed.byteLength,
              }
            : false,
        );
        return parsed;
      };

      let frames: MessageEvent[] | undefined;
      const targetBackfill = normalizedBackfill.at(-1);
      if (
        targetBackfill != undefined &&
        toNanoSec(targetBackfill.receiveTime) <= targetNs &&
        lookupFrameInfo(targetBackfill) != undefined
      ) {
        const cached = this.#cache.seekAndReturnFramesForReceiveTime(
          this.topic,
          targetBackfill.receiveTime,
        );
        const cachedTarget = cached?.at(-1);
        if (cachedTarget != undefined && sameVideoFrameMessage(cachedTarget, targetBackfill)) {
          playbackPerformanceMetrics.recordGopCacheLookup("hit");
          frames = cached;
          this.#cache.addFrames(normalizedBackfill, lookupFrameInfo);
        } else {
          playbackPerformanceMetrics.recordGopCacheLookup("miss");
          let keyIdx = normalizedBackfill.length - 1;
          while (keyIdx >= 0 && lookupFrameInfo(normalizedBackfill[keyIdx]!)?.isKeyframe !== true) {
            keyIdx--;
          }
          if (keyIdx >= 0) {
            frames = normalizedBackfill.slice(keyIdx);
            this.#cache.addFrames(frames, lookupFrameInfo);
          }
        }
      } else {
        const cached = this.#cache.seekAndReturnFramesForReceiveTime(this.topic, targetTime);
        if (cached != undefined && cached.length > 0) {
          playbackPerformanceMetrics.recordGopCacheLookup("hit");
          frames = cached;
        } else {
          playbackPerformanceMetrics.recordGopCacheLookup("miss");
        }
      }

      const needsLookback = frames == undefined || frames.length === 0;
      if (needsLookback && this.#subscribeMessageRange != undefined) {
        frames = await this.#lookbackFrames(generation, targetTime);
      }

      if (
        // #disposed / #seekGeneration / #coordinatorEpoch can mutate across the lookback await.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        this.#disposed ||
        generation !== this.#seekGeneration ||
        coordinatorEpoch !== this.#coordinatorEpoch
      ) {
        return;
      }

      if (frames != undefined && frames.length > 0) {
        this.#cacheNeedsKeyframe = false;
        this.#needsKeyframe = false;

        // Restore diagnostics run when using cached/backfill GOP.
        const diagnostics = this.#diagnostics;
        if (!needsLookback && diagnostics != undefined) {
          const cachedRun = diagnostics.claimRun(this.topic, this, new VideoRun());
          if (cachedRun != undefined) {
            this.#diagnosticRun = cachedRun;
            for (const frame of frames) {
              diagnostics.inspect(
                this.topic,
                frame as MessageEvent<CompressedVideo>,
                this.#diagnosticRun,
              );
            }
            this.#lastInspectedReceiveTimeNs = toNanoSec(frames[frames.length - 1]!.receiveTime);
          }
        }

        // Submit GOP to worker (prefix retainOutput=false, target frame retainOutput=true).
        const chunks: StreamVideoChunkInput[] = [];
        const records: TrackChunkRecord[] = [];
        for (let i = 0; i < frames.length; i++) {
          const rawEvent = frames[i] as MessageEvent<CompressedVideo>;
          const info = lookupFrameInfo(rawEvent);
          if (info == undefined) {
            continue;
          }
          const normalized = normalizeCompressedVideoEvent(normalizeInputEvent(rawEvent));
          const record: TrackChunkRecord = {
            frameSeq: this.#nextFrameSeq++,
            event: normalized,
            receiveTimeNs: toNanoSec(normalized.receiveTime),
            publishTimeNs: toNanoSec(normalized.message.timestamp),
            isKeyframe: info.isKeyframe,
            mayNeedRewrite: info.mayNeedRewrite,
          };
          records.push(record);
          const isTarget = i === frames.length - 1;
          chunks.push({
            frame: normalized.message,
            receiveTimeNs: record.receiveTimeNs,
            frameSeq: record.frameSeq,
            retainOutput: isTarget,
            frameInfo: {
              type: record.isKeyframe ? "key" : "delta",
              mayNeedRewrite: record.mayNeedRewrite,
            },
          });
        }

        if (chunks.length > 0 && this.#decoder != undefined) {
          const nowMs = this.#now();
          const epoch = this.#trackEpoch;
          this.#lastProgressAtMs = nowMs;
          this.#busyStartAtMs = nowMs;
          for (let i = 0; i < records.length; i++) {
            const record = records[i]!;
            this.#knownFrames.push(record);
            this.#inflight.set(record.frameSeq, {
              ...record,
              epoch,
              retainOutput: chunks[i]!.retainOutput,
              submittedAtMs: nowMs,
            });
          }
          const lastRecord = records.at(-1)!;
          this.#lastInputPublishTimeNs = lastRecord.publishTimeNs;
          this.#sourceWatermarkNs =
            this.#sourceWatermarkNs == undefined || targetNs > this.#sourceWatermarkNs
              ? targetNs
              : this.#sourceWatermarkNs;

          void this.#decoder
            .submitStreamChunks({
              epoch,
              chunks,
              h264HardwareAcceleration: this.#config.h264HardwareAcceleration,
            })
            .catch((error: unknown) => {
              if (!this.#disposed && epoch === this.#trackEpoch) {
                this.#handleDecoderFailure(
                  epoch,
                  records[0]!.frameSeq,
                  error instanceof Error ? error.message : String(error),
                  "decoder-error",
                );
              }
            });
        }
      } else {
        // No frame exists at or before targetTime (or no keyframe found).
        this.#sourceWatermarkNs =
          this.#sourceWatermarkNs == undefined || targetNs > this.#sourceWatermarkNs
            ? targetNs
            : this.#sourceWatermarkNs;
        this.#needsKeyframe = true;
      }

      this.#state = "STREAMING_CONTINUOUS";
      this.#seekTargetNs = undefined;

      // Flush post-seek chunks buffered during seek-while-playing into the now-warm decoder!
      if (this.#postSeekPendingChunks.length > 0) {
        const pending = this.#postSeekPendingChunks;
        this.#postSeekPendingChunks = [];
        this.#ingestContinuousMessages(pending);
      }

      this.#pumpToWorker();
    } finally {
      if (!this.#disposed && generation === this.#seekGeneration) {
        this.#seekTargetNs = undefined;
        if (this.#state === "SEEK_RECOVERING") {
          this.#state = "STREAMING_CONTINUOUS";
        }
        this.#releaseSeekLock();
        this.#onStateChange?.();
      }
    }
  }

  async #lookbackFrames(generation: number, targetTime: Time): Promise<MessageEvent[] | undefined> {
    const metricsSeekId = playbackPerformanceMetrics.captureActiveSeek();
    const finishMetricsTask = playbackPerformanceMetrics.beginVisualTask();
    let found = false;
    const windows: { start: Time; events: MessageEvent[] }[] = [];
    try {
      const startTime = fromNanoSec(this.#startTimeNs?.() ?? 0n);
      const knownKeyframe = this.#cache.nearestKeyframeReceiveTimeAtOrBefore(
        this.topic,
        targetTime,
      );
      const starts = [
        ...(knownKeyframe != undefined ? [knownKeyframe] : []),
        ...LOOKBACK_WINDOWS_SEC.map((seconds) => subtract(targetTime, fromSec(seconds))),
      ];
      let collected: MessageEvent[] = [];
      let coveredStart: Time | undefined;
      const parsedLookback = new Map<MessageEvent, VideoFrameInfo>();
      const lookbackLookup: VideoFrameInfoLookup = (event) => parsedLookback.get(event);

      for (const requestedStart of starts) {
        if (!this.#isCurrentSeek(generation)) {
          return undefined;
        }
        const start = clampTime(requestedStart, startTime, targetTime);
        if (coveredStart != undefined && compare(start, coveredStart) >= 0) {
          continue;
        }
        const slice = await this.#readRangeWithRetries(
          generation,
          start,
          coveredStart ?? targetTime,
          metricsSeekId,
        );
        if (!this.#isCurrentSeek(generation)) {
          return undefined;
        }
        if (slice == undefined) {
          if (requestedStart === knownKeyframe) {
            continue;
          }
          return undefined;
        }
        if (this.#diagnostics != undefined) {
          windows.push({ start, events: slice });
        }
        const decodable: MessageEvent[] = [];
        for (const event of slice) {
          const info = parseVideoFrameInfo(event);
          if (info != undefined) {
            parsedLookback.set(event, info);
            decodable.push(event);
          }
        }
        collected = mergeFramesByReceiveTime(decodable, collected);
        coveredStart = start;
        const gop = gopEndingAt(collected, this.topic, targetTime, lookbackLookup);
        if (gop.length > 0) {
          this.#cache.addFrameRange(collected, lookbackLookup);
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
      if (this.#diagnostics != undefined && earliest != undefined) {
        const count = windows.reduce((sum, slice) => sum + slice.events.length, 0);
        const run = this.#diagnostics.inspectLookback(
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
                  this.#diagnostics!.inspect(
                    this.topic,
                    event as MessageEvent<CompressedVideo>,
                    context,
                  );
                }
              }
            }
          },
        );
        if (this.#isCurrentSeek(generation)) {
          this.#diagnosticRun = run;
          this.#diagnostics.claimRun(this.topic, this, run);
          this.#lastInspectedReceiveTimeNs = toNanoSec(targetTime);
        }
      }
      playbackPerformanceMetrics.recordVideoLookback(
        metricsSeekId,
        !this.#isCurrentSeek(generation) ? "cancelled" : found ? "success" : "failure",
      );
      finishMetricsTask?.();
    }
  }

  #isCurrentSeek(generation: number): boolean {
    return (
      !this.#disposed && generation === this.#seekGeneration && this.#state === "SEEK_RECOVERING"
    );
  }

  async #readRangeWithRetries(
    generation: number,
    startTime: Time,
    endTime: Time,
    metricsSeekId: number | undefined,
  ): Promise<MessageEvent[] | undefined> {
    let frames =
      metricsSeekId == undefined
        ? await this.#readRange(generation, startTime, endTime)
        : await this.#readRangeMeasured(generation, startTime, endTime, metricsSeekId);
    for (const retryDelayMs of LOOKBACK_RANGE_RETRY_DELAYS_MS) {
      if (frames != undefined || !this.#isCurrentSeek(generation)) {
        return frames;
      }
      await delay(retryDelayMs);
      if (!this.#isCurrentSeek(generation)) {
        return undefined;
      }
      playbackPerformanceMetrics.recordVideoRangeReadRetry(metricsSeekId);
      frames =
        metricsSeekId == undefined
          ? await this.#readRange(generation, startTime, endTime)
          : await this.#readRangeMeasured(generation, startTime, endTime, metricsSeekId);
    }
    return frames;
  }

  async #readRangeMeasured(
    generation: number,
    startTime: Time,
    endTime: Time,
    metricsSeekId: number,
  ): Promise<MessageEvent[] | undefined> {
    const outcomeRef: { outcome: RangeReadResolution } = { outcome: "timeout" };
    const frames = await this.#readRange(generation, startTime, endTime, outcomeRef);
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

  async #readRange(
    generation: number,
    startTime: Time,
    endTime: Time,
    outcomeRef?: { outcome: RangeReadResolution },
  ): Promise<MessageEvent[] | undefined> {
    const subscribeMessageRange = this.#subscribeMessageRange;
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
        if (this.#lookbackCancel === currentCancel) {
          this.#lookbackCancel = undefined;
        }
        resolve(frames);
      };

      this.#lookbackCancel = currentCancel;
      unsubscribe = subscribeMessageRange({
        topic: this.topic,
        timeRange: { start: startTime, end: endTime },
        onNewRangeIterator: async (iterator) => {
          try {
            const frames = await collectFramesInRange(iterator, this.topic, startTime, endTime);
            if (this.#isCurrentSeek(generation)) {
              finish(frames, "success");
            }
          } catch {
            if (this.#isCurrentSeek(generation)) {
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

  #cancelActiveLookback(): void {
    this.#lookbackCancel?.();
    this.#lookbackCancel = undefined;
  }

  #releaseSeekLock(): void {
    const release = this.#releaseSeekPlaybackLock;
    this.#releaseSeekPlaybackLock = undefined;
    release?.();
  }

  #findLatestKnownAtOrBefore(targetTimeNs: bigint): TrackChunkRecord | undefined {
    let best: TrackChunkRecord | undefined;
    for (let i = this.#knownFrames.length - 1; i >= 0; i--) {
      const candidate = this.#knownFrames[i]!;
      if (candidate.receiveTimeNs <= targetTimeNs) {
        best = candidate;
        break;
      }
    }
    if (
      best == undefined &&
      this.#lastCommitted != undefined &&
      this.#lastCommitted.receiveTimeNs <= targetTimeNs
    ) {
      return this.#lastCommitted;
    }
    return best;
  }

  #ensurePlannedTargetIncludes(targetTimeNs: bigint): void {
    if (this.#plannedTargetsNs.length === 0) {
      this.#plannedTargetsNs = [targetTimeNs];
      return;
    }
    if (targetTimeNs > this.#plannedTargetsNs[this.#plannedTargetsNs.length - 1]!) {
      this.#plannedTargetsNs.push(targetTimeNs);
    }
  }

  #pruneKnownFrames(committedSeq: number): void {
    // Keep committedSeq itself + all newer frames so stale evaluation can inspect lastCommitted.
    let dropCount = 0;
    while (
      dropCount < this.#knownFrames.length &&
      this.#knownFrames[dropCount]!.frameSeq < committedSeq
    ) {
      const seq = this.#knownFrames[dropCount]!.frameSeq;
      this.#nonRetainedSubmitted.delete(seq);
      dropCount++;
    }
    if (dropCount > 0) {
      this.#knownFrames.splice(0, dropCount);
    }
  }
}

function normalizeInputEvent(event: MessageEvent<CompressedVideo>): VideoInputEvent {
  const rawMessage = event.message as Partial<CompressedVideo>;
  const timestamp = rawMessage.timestamp as Partial<Time> | undefined;
  return {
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
  return {
    ...event,
    message: {
      timestamp: event.message.timestamp,
      frame_id: event.message.frame_id,
      format: event.message.format,
      data: data instanceof Uint8Array ? data : Uint8Array.from(data),
    },
  };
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
  // Minimal in-process fallback for jsdom test environments without global MessageChannel.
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
