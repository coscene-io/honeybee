// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { createContext } from "react";

import Logger from "@foxglove/log";
import type { MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import type { PlaybackSpeed } from "@foxglove/studio-base/players/types";
import type { PlaybackDiagnostics } from "@foxglove/studio-base/services/playbackDiagnostics";
import { playbackPerformanceMetrics } from "@foxglove/studio-base/services/playbackPerformanceTelemetry";

import { PresentationScheduler } from "./PresentationScheduler";
import { TopicVideoTrack } from "./TopicVideoTrack";
import {
  DEFAULT_SYNC_COORDINATOR_CONFIG,
  LiveVideoFrameTracker,
  closeVideoFrameSafe,
  type AcquireKeyframeSearchLockFn,
  type DiscontinuityReason,
  type LookaheadConfig,
  type PlaybackSyncBridge,
  type PlaybackSyncState,
  type StreamVideoDecoderFactory,
  type SubscribeMessageRangeFn,
  type SyncCoordinatorConfig,
  type TopicPresentationSlot,
} from "./types";

const log = Logger.getLogger(__filename);

const STALLED_PANEL_DEGRADE_THRESHOLD_MS = 100;

export type DirectCommitMeta = {
  commitId: number;
  targetTimeNs: bigint;
  /**
   * True when triggered by an IterablePlayer seek whose didSeek PlayerState may still be in flight
   * to the panel; panels that have not yet processed didSeek for this epoch defer staging until
   * their didSeek tick updates renderer.currentTime and clears pre-seek state.
   */
  requiresDidSeek: boolean;
};

export type ParticipantRegistrationOptions = {
  /**
   * Optional direct-commit callback invoked when a paused seek / initial load completes
   * asynchronously after PlayerState was already emitted.
   */
  onDirectCommit?: (meta: DirectCommitMeta) => void;
};

type PendingCommit = {
  commitId: number;
  epoch: number;
  targetTimeNs: bigint;
  /** panelId -> (topic -> TopicPresentationSlot). Claiming removes the entry to transfer ownership. */
  slotsByPanel: Map<string, Map<string, TopicPresentationSlot>>;
  expectedParticipants: Set<string>;
  stagedCallbacks: Map<string, { render: () => void; resolve: () => void }>;
  dispatched: boolean;
  settled: boolean;
  flushScheduled: boolean;
  barrierTimer?: ReturnType<typeof setTimeout>;
  flushTimer?: ReturnType<typeof setTimeout>;
  flushRafId?: number;
};

type PausedSeekState = {
  epoch: number;
  targetTimeNs: bigint;
  source: "seek" | "late-join";
  committed: boolean;
  recoveringTopics?: Set<string>;
};

export type SyncPresentationCoordinatorOptions = {
  config?: Partial<SyncCoordinatorConfig>;
  onPresented?: (timeNs: bigint) => void;
  diagnostics?: PlaybackDiagnostics;
  startTimeNs?: () => bigint | undefined;
  subscribeMessageRange?: SubscribeMessageRangeFn;
  acquireKeyframeSearchLock?: AcquireKeyframeSearchLockFn;
  decoderFactory?: StreamVideoDecoderFactory;
  now?: () => number;
  /** Optional custom scheduler for rAF / timers in unit tests. */
  scheduleRaf?: (cb: () => void) => number;
  cancelRaf?: (id: number) => void;
  isDocumentHidden?: () => boolean;
};

/**
 * Coordinates synchronized multi-camera video lookahead decoding, shared presentation frontier
 * selection, honest Group Hold / smooth EWMA adaptation, and atomic single-rAF commits across
 * all subscribed Image / 3D panels without polluting public @foxglove/studio RenderState.
 */
export class SyncPresentationCoordinator implements PlaybackSyncBridge {
  #config: SyncCoordinatorConfig;
  readonly #onPresented?: (timeNs: bigint) => void;
  readonly #diagnostics?: PlaybackDiagnostics;
  readonly #startTimeNs?: () => bigint | undefined;
  readonly #subscribeMessageRange?: SubscribeMessageRangeFn;
  readonly #acquireKeyframeSearchLock?: AcquireKeyframeSearchLockFn;
  readonly #decoderFactory?: StreamVideoDecoderFactory;
  readonly #now: () => number;
  readonly #scheduleRaf?: (cb: () => void) => number;
  readonly #cancelRaf?: (id: number) => void;
  readonly #isDocumentHidden: () => boolean;

  readonly #tracker: LiveVideoFrameTracker;
  readonly #scheduler: PresentationScheduler;

  readonly #tracks = new Map<string, TopicVideoTrack>();
  readonly #topicSubscribers = new Map<string, Set<string>>();
  readonly #panelTopics = new Map<string, Set<string>>();
  readonly #panelDirectCallbacks = new Map<string, (meta: DirectCommitMeta) => void>();
  /** `${panelId}\0${topic}` -> last presented frameSeq on that panel */
  readonly #panelLastFrameSeq = new Map<string, number>();

  readonly #excludedTopics = new Set<string>();
  #attachedToPlayer = false;

  #epoch = 0;
  #nextCommitId = 0;
  #isPlaying = false;
  #lastKnownTimeNs: bigint | undefined;
  #pausedSeek: PausedSeekState | undefined;
  #pausedSeekTimer?: ReturnType<typeof setTimeout>;
  #plannedTargetsNs: bigint[] = [];
  #targetRemainderNs = 0n;

  readonly #pendingCommits = new Map<number, PendingCommit>();
  readonly #cancelledCommitIds = new Set<number>();
  #latestDispatchedCommitId: number | undefined;
  readonly #waiters = new Set<() => void>();

  #disposed = false;

  public constructor(options: SyncPresentationCoordinatorOptions = {}) {
    this.#config = {
      ...DEFAULT_SYNC_COORDINATOR_CONFIG,
      ...options.config,
    };
    this.#onPresented = options.onPresented;
    this.#diagnostics = options.diagnostics;
    this.#startTimeNs = options.startTimeNs;
    this.#subscribeMessageRange = options.subscribeMessageRange;
    this.#acquireKeyframeSearchLock = options.acquireKeyframeSearchLock;
    this.#decoderFactory = options.decoderFactory;
    this.#now = options.now ?? (() => performance.now());
    this.#scheduleRaf = options.scheduleRaf;
    this.#cancelRaf = options.cancelRaf;
    this.#isDocumentHidden =
      options.isDocumentHidden ??
      (() => typeof document !== "undefined" && document.visibilityState === "hidden");

    this.#tracker = new LiveVideoFrameTracker((current) => {
      this.#diagnostics?.updateLiveVideoFrames(current);
    });
    this.#scheduler = new PresentationScheduler({
      lookaheadWallMs: this.#config.lookaheadWallMs,
      lookaheadSlots: this.#config.lookaheadSlots,
    });
    if (this.#diagnostics != undefined) {
      this.#diagnostics.syncPipelineEnabled = this.#config.enabled;
    }
  }

  public getConfig(): Readonly<SyncCoordinatorConfig> {
    return this.#config;
  }

  public getEpoch(): number {
    return this.#epoch;
  }

  public getLiveVideoFramesCurrent(): number {
    return this.#tracker.getCurrent();
  }

  public getLiveVideoFramesMax(): number {
    return this.#tracker.getMax();
  }

  public getEffectiveSpeed(): number {
    return this.#scheduler.getEffectiveSpeed();
  }

  public getDegradedReason(): "decode_throughput" | "camera_stalled" | undefined {
    return this.#scheduler.getDegradedReason();
  }

  public setAttachedToPlayer(state: "attached" | "detached"): void {
    const attached = state === "attached";
    this.#attachedToPlayer = attached;
    if (this.#diagnostics != undefined) {
      this.#diagnostics.syncPipelineEnabled = this.#config.enabled && attached;
    }
    if (attached && this.#config.enabled) {
      this.#ensureTracksForSubscribers();
    } else if (!attached) {
      this.#clearPausedSeek();
      this.#cancelAllPendingCommits();
      for (const topic of [...this.#tracks.keys()]) {
        this.#disposeTrack(topic);
      }
    }
  }

  public setExcludedTopics(topics: Iterable<string>): void {
    this.#excludedTopics.clear();
    for (const topic of topics) {
      this.#excludedTopics.add(topic);
      // Dispose any track that just became excluded (e.g. overridden by a UserScript).
      if (this.#tracks.has(topic)) {
        this.#disposeTrack(topic);
      }
    }
    // Recreate tracks for any previously-excluded topic that still has active subscribers.
    this.#ensureTracksForSubscribers();
  }

  public updateConfig(partial: Partial<SyncCoordinatorConfig>): void {
    const prevEnabled = this.#config.enabled;
    this.#config = {
      ...this.#config,
      ...partial,
    };
    if (this.#diagnostics != undefined) {
      this.#diagnostics.syncPipelineEnabled = this.#config.enabled && this.#attachedToPlayer;
    }
    for (const track of this.#tracks.values()) {
      track.updateConfig(this.#config);
    }
    if (prevEnabled && !this.#config.enabled) {
      this.#clearPausedSeek();
      this.#cancelAllPendingCommits();
      for (const topic of [...this.#tracks.keys()]) {
        this.#disposeTrack(topic);
      }
    } else if (!prevEnabled && this.#config.enabled) {
      this.#ensureTracksForSubscribers();
    }
  }

  /**
   * Returns true iff `topic` is actively managed by the synchronized lookahead pipeline.
   * Returns false when the feature flag is off, when attached to a live player without
   * PlaybackSyncBridge, or for excluded (UserScript / MessageConverter) topics.
   */
  public isTopicManaged(topic: string): boolean {
    if (this.#disposed || !this.#config.enabled || !this.#attachedToPlayer) {
      return false;
    }
    if (this.#excludedTopics.has(topic)) {
      return false;
    }
    return true;
  }

  /** Register a panel viewing a compressed-video topic (refcounted per topic). */
  public registerParticipant(
    panelId: string,
    topic: string,
    options?: ParticipantRegistrationOptions,
  ): void {
    if (this.#disposed) {
      return;
    }
    if (options?.onDirectCommit != undefined) {
      this.#panelDirectCallbacks.set(panelId, options.onDirectCommit);
    }

    let topicsForPanel = this.#panelTopics.get(panelId);
    if (topicsForPanel == undefined) {
      topicsForPanel = new Set();
      this.#panelTopics.set(panelId, topicsForPanel);
    }
    if (topicsForPanel.has(topic)) {
      return;
    }
    topicsForPanel.add(topic);

    let panelsForTopic = this.#topicSubscribers.get(topic);
    if (panelsForTopic == undefined) {
      panelsForTopic = new Set();
      this.#topicSubscribers.set(topic, panelsForTopic);
    }
    panelsForTopic.add(panelId);

    if (this.isTopicManaged(topic)) {
      const track = this.#tracks.get(topic) ?? this.#createTrack(topic);
      // If a panel joins while paused at a known timestamp, immediately recover that frame via seek.
      if (!this.#isPlaying && this.#lastKnownTimeNs != undefined) {
        this.#pausedSeek = {
          epoch: this.#epoch,
          targetTimeNs: this.#lastKnownTimeNs,
          source: "late-join",
          committed: false,
        };
        const previousFrame = track.getLastCommittedEvent();
        track.onDiscontinuity(this.#epoch, "seek", this.#lastKnownTimeNs);
        track.onSeekBackfill(
          this.#epoch,
          this.#lastKnownTimeNs,
          previousFrame == undefined ? [] : [previousFrame],
        );
        this.#tryCommitPausedSeek();
      }
    }
  }

  /** Unregister a panel from one topic (or all topics if `topic` is omitted). */
  public unregisterParticipant(panelId: string, topic?: string): void {
    const topicsForPanel = this.#panelTopics.get(panelId);
    if (topicsForPanel == undefined) {
      if (topic == undefined) {
        this.#panelDirectCallbacks.delete(panelId);
      }
      return;
    }

    const toRemove = topic != undefined ? [topic] : [...topicsForPanel];
    for (const removedTopic of toRemove) {
      if (!topicsForPanel.delete(removedTopic)) {
        continue;
      }
      this.#panelLastFrameSeq.delete(panelTopicKey(panelId, removedTopic));
      const panelsForTopic = this.#topicSubscribers.get(removedTopic);
      if (panelsForTopic != undefined) {
        panelsForTopic.delete(panelId);
        if (panelsForTopic.size === 0) {
          this.#topicSubscribers.delete(removedTopic);
          this.#disposeTrack(removedTopic);
        }
      }
    }

    if (topicsForPanel.size === 0) {
      this.#panelTopics.delete(panelId);
      this.#panelDirectCallbacks.delete(panelId);
      this.abortParticipantCommit(panelId);
    }
    this.#notifyWaiters();
  }

  public cachedFrames(topic: string): MessageEvent[] {
    return this.#tracks.get(topic)?.cachedFrames() ?? [];
  }

  // --- PlaybackSyncBridge implementation ---

  public isActive(): boolean {
    if (this.#disposed || !this.#config.enabled || !this.#attachedToPlayer) {
      return false;
    }
    return this.#tracks.size > 0;
  }

  public getManagedVideoTopics(): ReadonlySet<string> {
    if (!this.#config.enabled || this.#disposed) {
      return new Set();
    }
    return new Set(this.#tracks.keys());
  }

  public getLookaheadConfig(): LookaheadConfig {
    return {
      maxSlots: this.#config.lookaheadSlots,
      maxWallAheadMs: this.#scheduler.computeLookaheadMediaMs(),
      maxInflightChunks: this.#config.maxInflightChunks,
      maxLookaheadMsgs: this.#config.maxLookaheadMsgs,
      maxLookaheadBytes: this.#config.maxLookaheadBytes,
      targetCommitIntervalMs: this.#scheduler.getTargetCommitIntervalMs(),
      effectiveSpeed: this.#scheduler.getEffectiveSpeed(),
    };
  }

  public onDiscontinuity(reason: DiscontinuityReason, targetTimeNs?: bigint): number {
    if (this.#disposed) {
      return this.#epoch;
    }
    this.#epoch++;
    const epoch = this.#epoch;

    if (targetTimeNs != undefined) {
      this.#lastKnownTimeNs = targetTimeNs;
    }
    this.#clearPausedSeek();
    this.#plannedTargetsNs = [];
    this.#targetRemainderNs = 0n;
    this.#panelLastFrameSeq.clear();
    this.#cancelAllPendingCommits();
    this.#diagnostics?.resetSyncCommitClock();
    if (reason === "seek" || reason === "repeat" || reason === "reset-iterator") {
      this.#scheduler.resetAdaptation();
    }

    for (const track of this.#tracks.values()) {
      track.onDiscontinuity(epoch, reason, targetTimeNs);
    }
    this.#notifyWaiters();
    return epoch;
  }

  public onSeekBackfill(
    epoch: number,
    targetTimeNs: bigint,
    videoMessages: readonly MessageEvent<CompressedVideo>[],
  ): void {
    if (this.#disposed || epoch !== this.#epoch) {
      return;
    }
    this.#lastKnownTimeNs = targetTimeNs;
    if (!this.#isPlaying && this.#tracks.size > 0) {
      this.#pausedSeek = { epoch, targetTimeNs, source: "seek", committed: false };
    }
    for (const track of this.#tracks.values()) {
      track.onSeekBackfill(epoch, targetTimeNs, videoMessages);
    }
    this.#tryCommitPausedSeek();
    this.#notifyWaiters();
  }

  public onSpeedChange(speed: PlaybackSpeed): { needsRewind: boolean } {
    const prevSpeed = this.#scheduler.getTargetSpeed();
    this.#scheduler.setTargetSpeed(speed);
    this.#plannedTargetsNs = [];
    this.#targetRemainderNs = 0n;
    this.#diagnostics?.resetSyncCommitClock();

    // If slowing down after high-speed playback where intermediate frames were submitted with
    // retainOutput=false, signal caller if rewind is beneficial; tracks also auto-recover from GOP cache.
    let needsRewind = false;
    if (speed < prevSpeed && this.#lastKnownTimeNs != undefined) {
      for (const track of this.#tracks.values()) {
        if (
          track.hasNonRetainedFrameInRange(
            this.#lastKnownTimeNs,
            this.#lastKnownTimeNs + 2_000_000_000n,
          )
        ) {
          needsRewind = true;
          break;
        }
      }
    }
    return { needsRewind };
  }

  public onPlaybackStateChange(state: PlaybackSyncState): void {
    const { isPlaying, speed } = state;
    const wasPlaying = this.#isPlaying;
    this.#isPlaying = isPlaying;
    if (speed !== this.#scheduler.getTargetSpeed()) {
      this.#scheduler.setTargetSpeed(speed);
    }
    if (isPlaying && !wasPlaying) {
      this.#targetRemainderNs = 0n;
      this.#clearPausedSeek();
      this.#diagnostics?.resetSyncCommitClock();
      playbackPerformanceMetrics.beginPlaybackWindow({
        syncPipelineEnabled: this.#config.enabled && this.#attachedToPlayer,
        targetSpeed: speed,
        videoPanelCount: this.#panelTopics.size,
      });
    } else if (!isPlaying && wasPlaying) {
      for (const commit of this.#pendingCommits.values()) {
        // The player may have accepted its last group before the panel listener receives it.
        if (!commit.dispatched && commit.targetTimeNs !== state.pausedAtTimeNs) {
          this.#cancelCommit(commit);
        }
      }
      this.#diagnostics?.resetSyncCommitClock();
      playbackPerformanceMetrics.finishPlaybackWindow();
    }
  }

  public planNextTarget(args: {
    fromTimeNs: bigint;
    untilTimeNs: bigint;
    elapsedWallMs: number;
    targetSpeed: PlaybackSpeed;
  }): bigint {
    const { fromTimeNs, untilTimeNs, elapsedWallMs, targetSpeed } = args;
    if (fromTimeNs >= untilTimeNs) {
      return untilTimeNs;
    }
    if (targetSpeed !== this.#scheduler.getTargetSpeed()) {
      this.#scheduler.setTargetSpeed(targetSpeed);
      this.#plannedTargetsNs = [];
      this.#targetRemainderNs = 0n;
    }

    // Keep any already-planned targets strictly ahead of `fromTimeNs` so we snap to pre-decoded
    // ring slots instead of landing on non-retained intermediate P-frames.
    let planned = this.#plannedTargetsNs.filter((t) => t > fromTimeNs && t <= untilTimeNs);
    const stepNs = BigInt(Math.max(1, Math.round(this.#scheduler.computeMediaStepMs() * 1e6)));
    if (planned.length === 0) {
      const first = fromTimeNs + stepNs <= untilTimeNs ? fromTimeNs + stepNs : untilTimeNs;
      planned = this.#scheduler.planTargets(first, untilTimeNs);
    } else {
      planned = this.#extendPlannedTargets(planned, untilTimeNs, stepNs);
    }
    this.#plannedTargetsNs = planned;
    for (const track of this.#tracks.values()) {
      track.setPlannedTargets(planned);
    }

    const effectiveSpeed = this.#scheduler.getEffectiveSpeed();
    const safeElapsedMs = Number.isFinite(elapsedWallMs) ? Math.max(0, elapsedWallMs) : 0;
    const rangeMs = Math.min(safeElapsedMs * effectiveSpeed, 300);
    const desiredRaw =
      fromTimeNs + BigInt(Math.max(1, Math.round(rangeMs * 1e6))) + this.#targetRemainderNs;
    const desiredNs = desiredRaw <= untilTimeNs ? desiredRaw : untilTimeNs;

    // Normally commit T_1; if wall time lagged past T_2, jump cleanly to the highest already-planned T_k <= desiredNs.
    let chosen = planned[0]!;
    for (let i = 1; i < planned.length; i++) {
      if (planned[i]! <= desiredNs) {
        chosen = planned[i]!;
      } else {
        break;
      }
    }
    // Carry fractional steps across ticks; rounding 18 ms down to a 16.7 ms target
    // on every tick permanently undershoots the requested speed even with ready frames.
    const remainder = desiredNs - chosen;
    this.#targetRemainderNs =
      remainder > stepNs ? stepNs : remainder < -stepNs ? -stepNs : remainder;
    return chosen;
  }

  public pushLookaheadMessages(args: {
    epoch: number;
    videoMessages: readonly MessageEvent<CompressedVideo>[];
    sourceWatermarkNs: bigint;
    sourceExhausted: boolean;
  }): void {
    if (this.#disposed || args.epoch !== this.#epoch || this.#tracks.size === 0) {
      return;
    }

    // Group incoming messages by topic once (O(N)) rather than scanning all messages per track.
    let byTopic: Map<string, MessageEvent<CompressedVideo>[]> | undefined;
    if (args.videoMessages.length > 0) {
      byTopic = new Map();
      for (const msg of args.videoMessages) {
        if (!this.#tracks.has(msg.topic)) {
          continue;
        }
        let bucket = byTopic.get(msg.topic);
        if (bucket == undefined) {
          bucket = [];
          byTopic.set(msg.topic, bucket);
        }
        bucket.push(msg);
      }
    }

    for (const [topic, track] of this.#tracks.entries()) {
      track.ingestLookahead({
        coordinatorEpoch: args.epoch,
        messages: byTopic?.get(topic) ?? EMPTY_VIDEO_MESSAGES,
        sourceWatermarkNs: args.sourceWatermarkNs,
        sourceExhausted: args.sourceExhausted,
      });
    }
    this.#notifyWaiters();
  }

  public async preparePresentation(args: {
    epoch: number;
    fromTimeNs: bigint;
    proposedTargetTimeNs: bigint;
    untilTimeNs: bigint;
    targetSpeed: PlaybackSpeed;
    signal: AbortSignal;
    onBufferingChange?: (state: { buffering: boolean; laggingTopic?: string }) => void;
  }): Promise<
    | {
        action: "commit";
        commitId: number;
        targetTimeNs: bigint;
        effectiveSpeed: number;
      }
    | { action: "aborted" }
  > {
    const { epoch, proposedTargetTimeNs, untilTimeNs, targetSpeed, signal, onBufferingChange } =
      args;

    if (this.#disposed || signal.aborted || epoch !== this.#epoch) {
      return { action: "aborted" };
    }

    const targetTimeNs = proposedTargetTimeNs <= untilTimeNs ? proposedTargetTimeNs : untilTimeNs;
    if (!this.isActive()) {
      this.#lastKnownTimeNs = targetTimeNs;
      return {
        action: "commit",
        commitId: 0,
        targetTimeNs,
        effectiveSpeed: targetSpeed,
      };
    }

    if (targetSpeed !== this.#scheduler.getTargetSpeed()) {
      this.#scheduler.setTargetSpeed(targetSpeed);
    }

    // Align planned targets [T_1 .. T_K] with any already-retained future slots so we never
    // invalidate already-decoded lookahead frames in DecodedSlotRing!
    const stepNs = BigInt(Math.max(1, Math.round(this.#scheduler.computeMediaStepMs() * 1e6)));
    const preserved = this.#plannedTargetsNs.filter((t) => t >= targetTimeNs && t <= untilTimeNs);
    const plannedTargets =
      preserved.length > 0 && preserved[0] === targetTimeNs
        ? this.#extendPlannedTargets(preserved, untilTimeNs, stepNs)
        : this.#scheduler.planTargets(targetTimeNs, untilTimeNs);
    this.#plannedTargetsNs = plannedTargets;
    for (const track of this.#tracks.values()) {
      track.setPlannedTargets(plannedTargets);
    }

    const waitStartMs = this.#now();
    let hadGroupHold = false;
    let recordedUnderrun = false;
    let bufferingNotified = false;
    let lastLaggingTopic: string | undefined;
    const isStillCurrent = (): boolean =>
      !this.#disposed && !signal.aborted && epoch === this.#epoch;

    try {
      while (isStillCurrent()) {
        const nowMs = this.#now();
        let allReady = true;
        let laggingTopic: string | undefined;
        let maxStallMs = 0;
        let earliestHangWakeMs = Number.POSITIVE_INFINITY;

        for (const [topic, track] of this.#tracks.entries()) {
          const evaluation = track.evaluateAtTarget(targetTimeNs, this.#config.skewPolicy, nowMs);
          if (!evaluation.ready) {
            allReady = false;
            if (evaluation.stallDurationMs >= maxStallMs) {
              maxStallMs = evaluation.stallDurationMs;
              laggingTopic = topic;
            }
            if (evaluation.submittedAtMs != undefined) {
              const hangAt = evaluation.submittedAtMs + this.#config.hardDecoderHangMs;
              if (hangAt < earliestHangWakeMs) {
                earliestHangWakeMs = hangAt;
              }
            }
          }
        }

        if (allReady) {
          break;
        }
        lastLaggingTopic = laggingTopic;

        if (
          this.#config.stallPolicy === "degrade_stalled_panel" &&
          nowMs - waitStartMs >= STALLED_PANEL_DEGRADE_THRESHOLD_MS
        ) {
          break;
        }

        const elapsedMs = nowMs - waitStartMs;
        if (elapsedMs >= 16) {
          hadGroupHold = true;
          if (!recordedUnderrun) {
            recordedUnderrun = true;
            this.#diagnostics?.recordBufferUnderrun(laggingTopic);
            playbackPerformanceMetrics.recordPlaybackWindowUnderrun();
          }
        }
        if (!bufferingNotified && elapsedMs >= this.#config.groupHoldNoticeMs) {
          bufferingNotified = true;
          onBufferingChange?.({ buffering: true, laggingTopic });
        }

        let wakeDelayMs = 50;
        if (!bufferingNotified) {
          wakeDelayMs = Math.max(1, this.#config.groupHoldNoticeMs - elapsedMs);
        } else if (Number.isFinite(earliestHangWakeMs)) {
          wakeDelayMs = Math.max(1, Math.min(250, earliestHangWakeMs - nowMs));
        }

        await this.#waitForTrackEventOrTimeout(wakeDelayMs, signal);
      }
    } finally {
      if (bufferingNotified) {
        onBufferingChange?.({ buffering: false });
      }
    }

    if (!isStillCurrent()) {
      return { action: "aborted" };
    }

    const commitNowMs = this.#now();
    const waitElapsedMs = Math.max(0, commitNowMs - waitStartMs);
    if (lastLaggingTopic != undefined && waitElapsedMs >= 16) {
      hadGroupHold = true;
      if (!recordedUnderrun) {
        recordedUnderrun = true;
        this.#diagnostics?.recordBufferUnderrun(lastLaggingTopic);
        playbackPerformanceMetrics.recordPlaybackWindowUnderrun();
      }
    }
    const holdDurationMs = hadGroupHold ? waitElapsedMs : 0;
    if (hadGroupHold && holdDurationMs > 0) {
      this.#diagnostics?.recordGroupStall(holdDurationMs);
      playbackPerformanceMetrics.recordPlaybackWindowGroupStall(holdDurationMs);
    }

    const commitId = this.#buildAtomicCommit({
      targetTimeNs,
      untilTimeNs,
      epoch,
      nowMs: commitNowMs,
      commitWallMs: holdDurationMs,
      hadGroupHold,
    });

    // Advance planned targets strictly past `targetTimeNs`, preserving already-planned future
    // slots [T_2, T_3, ...] so lookahead decoding overlaps render with 0 wasted GOP replays!
    const nextStepNs = BigInt(Math.max(1, Math.round(this.#scheduler.computeMediaStepMs() * 1e6)));
    const remainingFuture = this.#plannedTargetsNs.filter(
      (t) => t > targetTimeNs && t <= untilTimeNs,
    );
    let nextPlanned: bigint[];
    if (remainingFuture.length > 0) {
      nextPlanned = this.#extendPlannedTargets(remainingFuture, untilTimeNs, nextStepNs);
    } else if (targetTimeNs < untilTimeNs) {
      const nextStartNs =
        targetTimeNs + nextStepNs <= untilTimeNs ? targetTimeNs + nextStepNs : untilTimeNs;
      nextPlanned = this.#scheduler.planTargets(nextStartNs, untilTimeNs);
    } else {
      nextPlanned = [];
    }
    this.#plannedTargetsNs = nextPlanned;
    if (nextPlanned.length > 0) {
      for (const track of this.#tracks.values()) {
        track.setPlannedTargets(nextPlanned);
      }
    }

    this.#lastKnownTimeNs = targetTimeNs;
    return {
      action: "commit",
      commitId,
      targetTimeNs,
      effectiveSpeed: this.#scheduler.getEffectiveSpeed(),
    };
  }

  // --- Internal Panel Commit Barrier & Slot Handoff API ---

  /**
   * Called synchronously by MessagePipeline right before updateState(playerState)
   * so participating panels know the active commitId without touching @foxglove/studio RenderState.
   */
  public onPlayerStateDispatched(commitId: number | undefined): void {
    if (this.#disposed) {
      return;
    }
    if (commitId == undefined || commitId === 0) {
      this.#latestDispatchedCommitId = undefined;
      return;
    }
    const commit = this.#pendingCommits.get(commitId);
    if (commit == undefined || commit.settled) {
      this.#latestDispatchedCommitId = undefined;
      return;
    }
    commit.dispatched = true;
    this.#latestDispatchedCommitId = commitId;

    if (commit.expectedParticipants.size === 0) {
      this.#flushCommit(commit);
      return;
    }

    if (commit.stagedCallbacks.size >= commit.expectedParticipants.size) {
      this.#scheduleSharedFlush(commit);
      return;
    }

    commit.barrierTimer ??= setTimeout(() => {
      commit.barrierTimer = undefined;
      if (!commit.settled) {
        this.#diagnostics?.recordBarrierTimeoutDrop();
        this.#cancelCommit(commit);
      }
    }, this.#config.commitStageBarrierTimeoutMs);
  }

  /**
   * Returns the latest dispatched unsettled commitId iff `panelId` is an expected participant.
   * Panels combine this with `lastConsumedCommitIdRef` to bypass unrelated re-renders.
   */
  public getPendingCommitIdForPanel(panelId: string): number | undefined {
    const commitId = this.#latestDispatchedCommitId;
    if (commitId == undefined) {
      return undefined;
    }
    const commit = this.#pendingCommits.get(commitId);
    if (commit == undefined || commit.settled || !commit.dispatched) {
      return undefined;
    }
    return commit.expectedParticipants.has(panelId) ? commitId : undefined;
  }

  public isCommitSettled(commitId: number): boolean {
    const commit = this.#pendingCommits.get(commitId);
    return commit == undefined || commit.settled;
  }

  public isCommitActive(commitId: number): boolean {
    const commit = this.#pendingCommits.get(commitId);
    return commit != undefined && !commit.settled;
  }

  /** Returns true iff `commitId` was cancelled by a discontinuity, disable, or dispose (must NOT paint). */
  public isCommitCancelled(commitId: number): boolean {
    return this.#cancelledCommitIds.has(commitId);
  }

  /**
   * Transfer ownership of a pre-decoded TopicPresentationSlot from a pending commit to the panel.
   * Each slot can be claimed at most once; unclaimed slots are deterministically closed on settle.
   */
  public claimCommitSlot(
    commitId: number,
    panelId: string,
    topic: string,
  ): TopicPresentationSlot | undefined {
    const commit = this.#pendingCommits.get(commitId);
    if (commit == undefined || commit.settled) {
      return undefined;
    }
    const panelSlots = commit.slotsByPanel.get(panelId);
    if (panelSlots == undefined) {
      return undefined;
    }
    const slot = panelSlots.get(topic);
    if (slot == undefined) {
      return undefined;
    }
    panelSlots.delete(topic);
    if (slot.status === "ready" || slot.status === "stale_source") {
      if (slot.status === "stale_source" && slot.clearDisplay) {
        this.#panelLastFrameSeq.delete(panelTopicKey(panelId, topic));
      } else {
        this.#panelLastFrameSeq.set(panelTopicKey(panelId, topic), slot.frameSeq);
      }
    }
    return slot;
  }

  /**
   * Wait until all peer panels have staged their textures for `commitId`, then execute `renderFn`
   * synchronously alongside all peer panels inside one shared requestAnimationFrame callback.
   */
  public async awaitCommitRender(
    commitId: number,
    panelId: string,
    renderFn: () => void,
  ): Promise<void> {
    if (this.#cancelledCommitIds.has(commitId)) {
      return;
    }
    const commit = this.#pendingCommits.get(commitId);
    if (commit == undefined || commit.settled || !commit.expectedParticipants.has(panelId)) {
      renderFn();
      return;
    }

    await new Promise<void>((resolve) => {
      // If panel somehow calls twice for same commit, resolve previous callback first.
      const existing = commit.stagedCallbacks.get(panelId);
      if (existing != undefined) {
        existing.resolve();
      }
      commit.stagedCallbacks.set(panelId, { render: renderFn, resolve });

      if (commit.stagedCallbacks.size >= commit.expectedParticipants.size) {
        this.#scheduleSharedFlush(commit);
      } else {
        // For paused seeks waiting on didSeek, start the 50ms peer barrier timer once the first
        // panel stages so peer panels cannot stall forever without prematurely dropping fast seeks.
        commit.barrierTimer ??= setTimeout(() => {
          commit.barrierTimer = undefined;
          if (!commit.settled) {
            this.#diagnostics?.recordBarrierTimeoutDrop();
            this.#cancelCommit(commit);
          }
        }, this.#config.commitStageBarrierTimeoutMs);
      }
    });
  }

  /**
   * Dynamically prune a panel that unmounts, switches topics, hides, or throws during staging
   * so remaining peers never stall waiting at the commit barrier.
   */
  public abortParticipantCommit(panelId: string, commitId?: number): void {
    const targets =
      commitId != undefined
        ? [this.#pendingCommits.get(commitId)].filter((c): c is PendingCommit => c != undefined)
        : [...this.#pendingCommits.values()];

    for (const commit of targets) {
      if (commit.settled) {
        continue;
      }
      commit.expectedParticipants.delete(panelId);

      // Close any unclaimed VideoFrames reserved for this panel.
      const panelSlots = commit.slotsByPanel.get(panelId);
      if (panelSlots != undefined) {
        for (const slot of panelSlots.values()) {
          closeSlotFrameIfPresent(slot);
        }
        commit.slotsByPanel.delete(panelId);
      }

      const staged = commit.stagedCallbacks.get(panelId);
      if (staged != undefined) {
        commit.stagedCallbacks.delete(panelId);
        staged.resolve();
      }

      if (commit.expectedParticipants.size === 0) {
        this.#flushCommit(commit);
      } else if (
        commit.dispatched &&
        commit.stagedCallbacks.size >= commit.expectedParticipants.size
      ) {
        this.#scheduleSharedFlush(commit);
      }
    }
  }

  public dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#clearPausedSeek();
    this.#plannedTargetsNs = [];
    this.#targetRemainderNs = 0n;
    this.#cancelAllPendingCommits();
    for (const track of this.#tracks.values()) {
      track.dispose();
    }
    this.#tracks.clear();
    this.#topicSubscribers.clear();
    this.#panelTopics.clear();
    this.#panelDirectCallbacks.clear();
    this.#panelLastFrameSeq.clear();
    this.#notifyWaiters();
  }

  // --- Internal Helpers ---

  #createTrack(topic: string): TopicVideoTrack {
    const track = new TopicVideoTrack({
      topic,
      config: this.#config,
      tracker: this.#tracker,
      initialCoordinatorEpoch: this.#epoch,
      diagnostics: this.#diagnostics,
      startTimeNs: this.#startTimeNs,
      subscribeMessageRange: this.#subscribeMessageRange,
      acquireKeyframeSearchLock: this.#acquireKeyframeSearchLock,
      decoderFactory: this.#decoderFactory,
      now: this.#now,
      onStateChange: () => {
        this.#notifyWaiters();
        this.#tryCommitPausedSeek();
      },
    });
    if (this.#plannedTargetsNs.length > 0) {
      track.setPlannedTargets(this.#plannedTargetsNs);
    }
    this.#tracks.set(topic, track);
    return track;
  }

  #ensureTracksForSubscribers(): void {
    if (this.#disposed || !this.#config.enabled || !this.#attachedToPlayer) {
      return;
    }
    let createdWhilePaused = false;
    for (const [topic, subscribers] of this.#topicSubscribers.entries()) {
      if (subscribers.size === 0 || !this.isTopicManaged(topic) || this.#tracks.has(topic)) {
        continue;
      }
      const track = this.#createTrack(topic);
      if (!this.#isPlaying && this.#lastKnownTimeNs != undefined) {
        track.onDiscontinuity(this.#epoch, "seek", this.#lastKnownTimeNs);
        track.onSeekBackfill(this.#epoch, this.#lastKnownTimeNs, []);
        createdWhilePaused = true;
      }
    }
    if (createdWhilePaused && this.#lastKnownTimeNs != undefined) {
      this.#pausedSeek = {
        epoch: this.#epoch,
        targetTimeNs: this.#lastKnownTimeNs,
        source: "late-join",
        committed: false,
      };
    }
  }

  #extendPlannedTargets(
    existing: readonly bigint[],
    untilTimeNs: bigint,
    stepNs: bigint,
  ): bigint[] {
    const targets = [...existing];
    const slotCount = this.#scheduler.getLookaheadSlots();
    while (targets.length < slotCount) {
      const last = targets[targets.length - 1]!;
      if (last >= untilTimeNs) {
        break;
      }
      const next = last + stepNs <= untilTimeNs ? last + stepNs : untilTimeNs;
      targets.push(next);
    }
    return targets;
  }

  #disposeTrack(topic: string): void {
    const track = this.#tracks.get(topic);
    if (track == undefined) {
      return;
    }
    this.#tracks.delete(topic);
    track.dispose();
  }

  #clearPausedSeek(): void {
    clearTimeout(this.#pausedSeekTimer);
    this.#pausedSeekTimer = undefined;
    this.#pausedSeek = undefined;
  }

  #tryCommitPausedSeek(): void {
    const seek = this.#pausedSeek;
    if (
      this.#disposed ||
      seek?.epoch !== this.#epoch ||
      this.#isPlaying ||
      this.#tracks.size === 0
    ) {
      return;
    }

    if (seek.committed) {
      // Peers may already be showing this seek while an isolated decoder restarts.
      if (
        this.#pendingCommits.size > 0 ||
        !seek.recoveringTopics ||
        ![...seek.recoveringTopics].some(
          (topic) => this.#tracks.get(topic)?.getState() === "STREAMING_CONTINUOUS",
        )
      ) {
        return;
      }
      seek.committed = false;
    }
    let recoveringTopics: Set<string> | undefined;
    const nowMs = this.#now();
    let allReady = true;
    let wakeAt = Infinity;
    for (const track of this.#tracks.values()) {
      const evaluation = track.evaluateAtTarget(seek.targetTimeNs, this.#config.skewPolicy, nowMs);
      if (!evaluation.ready) {
        allReady = false;
        wakeAt = Math.min(wakeAt, track.getDecoderHangDeadlineMs() ?? Infinity);
      } else if (evaluation.status === "decoder_recovering") {
        (recoveringTopics ??= new Set()).add(track.topic);
      }
    }
    // A hard reset can synchronously notify this coordinator and finish the same seek.
    if (this.#pausedSeek !== seek || this.#pausedSeek.committed) {
      return;
    }
    clearTimeout(this.#pausedSeekTimer);
    this.#pausedSeekTimer = undefined;
    if (!allReady) {
      if (Number.isFinite(wakeAt)) {
        this.#pausedSeekTimer = setTimeout(
          () => {
            this.#tryCommitPausedSeek();
          },
          Math.max(1, wakeAt - nowMs),
        );
      }
      return;
    }

    seek.recoveringTopics = recoveringTopics;
    seek.committed = true;
    const commitId = this.#buildAtomicCommit({
      targetTimeNs: seek.targetTimeNs,
      untilTimeNs: seek.targetTimeNs,
      epoch: seek.epoch,
      nowMs,
      commitWallMs: 0,
      hadGroupHold: false,
    });
    const commit = this.#pendingCommits.get(commitId);
    if (commit == undefined) {
      return;
    }

    const requiresDidSeek = seek.source === "seek";
    if (requiresDidSeek) {
      // Do not start the 50ms barrier timer until the first panel stages after receiving didSeek,
      // so fast warm-cache decodes are never dropped before React delivers renderer.currentTime.
      commit.dispatched = true;
      this.#latestDispatchedCommitId = commitId;
    } else {
      this.onPlayerStateDispatched(commitId);
    }

    // Notify participating panels directly so paused seeks paint atomically in one shared rAF!
    for (const panelId of [...commit.expectedParticipants]) {
      const cb = this.#panelDirectCallbacks.get(panelId);
      if (cb != undefined) {
        try {
          cb({ commitId, targetTimeNs: seek.targetTimeNs, requiresDidSeek });
        } catch (error) {
          log.error(`Direct seek commit callback failed for panel ${panelId}:`, error);
          this.abortParticipantCommit(panelId, commitId);
        }
      } else {
        // Panel has no direct-commit hook; don't hold peer panels at the barrier.
        this.abortParticipantCommit(panelId, commitId);
      }
    }
  }

  #buildAtomicCommit(args: {
    targetTimeNs: bigint;
    untilTimeNs: bigint;
    epoch: number;
    nowMs: number;
    commitWallMs: number;
    hadGroupHold: boolean;
  }): number {
    const { targetTimeNs, untilTimeNs, epoch, nowMs, commitWallMs, hadGroupHold } = args;
    // Never draw a partial group when a newer target supersedes it.
    if (this.#pendingCommits.size > 0) {
      this.#cancelAllPendingCommits();
    }

    const commitId = ++this.#nextCommitId;
    const slotsByPanel = new Map<string, Map<string, TopicPresentationSlot>>();
    const expectedParticipants = new Set<string>();

    const panelSkews: Array<{
      panelId: string;
      topic: string;
      skewMs: number;
      causalViolation?: boolean;
      staleSource?: boolean;
      missingBeforeFirst?: boolean;
      recovering?: boolean;
    }> = [];
    const skewMsValues: number[] = [];
    let staleCount = 0;
    let minMediaNs: bigint | undefined;
    let maxMediaNs: bigint | undefined;

    for (const [topic, track] of this.#tracks.entries()) {
      const subscriberSet = this.#topicSubscribers.get(topic);
      if (subscriberSet == undefined || subscriberSet.size === 0) {
        continue;
      }
      const panelIds = [...subscriberSet];
      const panelLastMap = new Map<string, number>();
      for (const panelId of panelIds) {
        const lastSeq = this.#panelLastFrameSeq.get(panelTopicKey(panelId, topic));
        if (lastSeq != undefined) {
          panelLastMap.set(panelId, lastSeq);
        }
      }

      const slots = track.commitForPanels({
        targetTimeNs,
        panelIds,
        panelLastFrameSeq: panelLastMap,
        skewPolicy: this.#config.skewPolicy,
        nowMs,
      });

      for (const [panelId, slot] of slots.entries()) {
        expectedParticipants.add(panelId);
        let mapForPanel = slotsByPanel.get(panelId);
        if (mapForPanel == undefined) {
          mapForPanel = new Map();
          slotsByPanel.set(panelId, mapForPanel);
        }
        mapForPanel.set(topic, slot);

        if (slot.status === "ready" || slot.status === "stale_source") {
          const causalViolation = slot.receiveTimeNs > targetTimeNs;
          const isStale = slot.status === "stale_source";
          const isCleared = isStale && slot.clearDisplay;
          if (isStale) {
            staleCount++;
          }
          skewMsValues.push(slot.skewMs);
          if (!isCleared) {
            if (minMediaNs == undefined || slot.mediaTimeNs < minMediaNs) {
              minMediaNs = slot.mediaTimeNs;
            }
            if (maxMediaNs == undefined || slot.mediaTimeNs > maxMediaNs) {
              maxMediaNs = slot.mediaTimeNs;
            }
          }
          panelSkews.push({
            panelId,
            topic,
            skewMs: slot.skewMs,
            causalViolation,
            staleSource: isStale,
          });
        } else if (slot.status === "no_frame_before_t") {
          panelSkews.push({
            panelId,
            topic,
            skewMs: Number.NaN,
            missingBeforeFirst: true,
          });
        } else if (slot.status === "decoder_recovering") {
          panelSkews.push({
            panelId,
            topic,
            skewMs: Number.NaN,
            recovering: true,
          });
        }
      }
    }

    // Observe UPCOMING lookahead readiness (strictly > targetTimeNs) + hardware decode throughput.
    const nextStepNs = BigInt(Math.max(1, Math.round(this.#scheduler.computeMediaStepMs() * 1e6)));
    const futurePlanned = this.#plannedTargetsNs.filter(
      (t) => t > targetTimeNs && t <= untilTimeNs,
    );
    const upcomingTargets =
      futurePlanned.length > 0
        ? this.#extendPlannedTargets(futurePlanned, untilTimeNs, nextStepNs)
        : targetTimeNs < untilTimeNs
          ? this.#scheduler.planTargets(
              targetTimeNs + nextStepNs <= untilTimeNs ? targetTimeNs + nextStepNs : untilTimeNs,
              untilTimeNs,
            )
          : [];

    let minReadySlots = Number.POSITIVE_INFINITY;
    let minThroughputRatio: number | undefined;
    if (upcomingTargets.length > 0) {
      for (const track of this.#tracks.values()) {
        const ready = track.countReadyPlannedSlots(upcomingTargets);
        if (ready < minReadySlots) {
          minReadySlots = ready;
        }
        const ratio = track.getDecodeThroughputRatio(nowMs);
        if (ratio != undefined && (minThroughputRatio == undefined || ratio < minThroughputRatio)) {
          minThroughputRatio = ratio;
        }
      }
    }
    if (!Number.isFinite(minReadySlots)) {
      minReadySlots = this.#config.lookaheadSlots;
    }

    this.#scheduler.observeTick({
      minReadySlots,
      minThroughputRatio,
      commitWallMs,
      hadGroupHold,
      nowMs,
    });

    const mediaTimeSpreadMs =
      minMediaNs != undefined && maxMediaNs != undefined
        ? Number(maxMediaNs - minMediaNs) / 1e6
        : undefined;

    this.#diagnostics?.recordSyncCommit({
      nowMs,
      effectiveSpeed: this.#scheduler.getEffectiveSpeed(),
      degradedReason: this.#scheduler.getDegradedReason(),
      mediaTimeSpreadMs,
      panelSkews,
    });
    playbackPerformanceMetrics.recordPlaybackWindowCommit({
      targetSpeed: this.#scheduler.getTargetSpeed(),
      effectiveSpeed: this.#scheduler.getEffectiveSpeed(),
      videoPanelCount: expectedParticipants.size,
      skewMsValues,
      staleSourceCount: staleCount,
    });

    const commit: PendingCommit = {
      commitId,
      epoch,
      targetTimeNs,
      slotsByPanel,
      expectedParticipants,
      stagedCallbacks: new Map(),
      dispatched: false,
      settled: false,
      flushScheduled: false,
    };
    this.#pendingCommits.set(commitId, commit);
    return commitId;
  }

  #scheduleSharedFlush(commit: PendingCommit): void {
    if (commit.settled || commit.flushScheduled) {
      return;
    }
    commit.flushScheduled = true;
    if (commit.barrierTimer != undefined) {
      clearTimeout(commit.barrierTimer);
      commit.barrierTimer = undefined;
    }

    const run = () => {
      this.#flushCommit(commit);
    };

    if (this.#isDocumentHidden()) {
      commit.flushTimer = setTimeout(run, this.#config.hiddenTabCommitFallbackMs);
      return;
    }

    const raf =
      this.#scheduleRaf ??
      (typeof requestAnimationFrame === "function" ? requestAnimationFrame : undefined);
    if (raf != undefined) {
      commit.flushRafId = raf(run);
      // Hidden-tab / throttled-rAF safety net: if rAF hasn't fired within hiddenTabCommitFallbackMs * 2
      // while tab just became hidden, flush via timeout so playback never stalls.
      commit.flushTimer = setTimeout(run, Math.max(this.#config.hiddenTabCommitFallbackMs * 2, 64));
    } else {
      queueMicrotask(run);
    }
  }

  #flushCommit(commit: PendingCommit): void {
    if (commit.settled) {
      return;
    }
    commit.settled = true;
    if (commit.barrierTimer != undefined) {
      clearTimeout(commit.barrierTimer);
      commit.barrierTimer = undefined;
    }
    if (commit.flushTimer != undefined) {
      clearTimeout(commit.flushTimer);
      commit.flushTimer = undefined;
    }
    if (commit.flushRafId != undefined) {
      const cancel =
        this.#cancelRaf ??
        (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : undefined);
      cancel?.(commit.flushRafId);
      commit.flushRafId = undefined;
    }
    this.#pendingCommits.delete(commit.commitId);
    if (this.#latestDispatchedCommitId === commit.commitId) {
      this.#latestDispatchedCommitId = undefined;
    }

    // Close any unclaimed VideoFrames so leaked GPU surfaces are impossible.
    for (const panelSlots of commit.slotsByPanel.values()) {
      for (const slot of panelSlots.values()) {
        closeSlotFrameIfPresent(slot);
      }
    }
    commit.slotsByPanel.clear();

    // Execute all staged panel draws synchronously back-to-back in the same compositor frame!
    const staged = [...commit.stagedCallbacks.values()];
    commit.stagedCallbacks.clear();
    for (const entry of staged) {
      try {
        entry.render();
      } catch (error) {
        log.error("Synchronized panel commit render failed:", error);
      } finally {
        entry.resolve();
      }
    }
    this.#onPresented?.(commit.targetTimeNs);
    if (this.#pausedSeek?.recoveringTopics != undefined) {
      this.#tryCommitPausedSeek();
    }
  }

  #cancelCommit(commit: PendingCommit): void {
    if (commit.settled) {
      return;
    }
    commit.settled = true;
    this.#panelLastFrameSeq.clear();
    if (commit.dispatched) {
      for (const track of this.#tracks.values()) {
        track.discardUnpresentedFrame();
      }
    } else {
      // Building the group has already transferred these frames out of their rings.
      for (const slots of commit.slotsByPanel.values()) {
        for (const [topic, slot] of slots) {
          if (
            (slot.status === "ready" || slot.status === "stale_source") &&
            slot.frame != undefined
          ) {
            this.#tracks.get(topic)?.discardUnpresentedFrame();
          }
        }
      }
    }
    this.#cancelledCommitIds.add(commit.commitId);
    if (this.#cancelledCommitIds.size > 64) {
      const oldest = this.#cancelledCommitIds.values().next().value;
      if (oldest != undefined) {
        this.#cancelledCommitIds.delete(oldest);
      }
    }
    if (commit.barrierTimer != undefined) {
      clearTimeout(commit.barrierTimer);
      commit.barrierTimer = undefined;
    }
    if (commit.flushTimer != undefined) {
      clearTimeout(commit.flushTimer);
      commit.flushTimer = undefined;
    }
    if (commit.flushRafId != undefined) {
      const cancel =
        this.#cancelRaf ??
        (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : undefined);
      cancel?.(commit.flushRafId);
      commit.flushRafId = undefined;
    }
    this.#pendingCommits.delete(commit.commitId);
    if (this.#latestDispatchedCommitId === commit.commitId) {
      this.#latestDispatchedCommitId = undefined;
    }

    // Close all unclaimed VideoFrames immediately without painting stale frames.
    for (const panelSlots of commit.slotsByPanel.values()) {
      for (const slot of panelSlots.values()) {
        closeSlotFrameIfPresent(slot);
      }
    }
    commit.slotsByPanel.clear();

    // Unblock waiting panel promises WITHOUT invoking entry.render()!
    const staged = [...commit.stagedCallbacks.values()];
    commit.stagedCallbacks.clear();
    for (const entry of staged) {
      entry.resolve();
    }
  }

  #cancelAllPendingCommits(): void {
    for (const commit of [...this.#pendingCommits.values()]) {
      this.#cancelCommit(commit);
    }
    this.#latestDispatchedCommitId = undefined;
  }

  #notifyWaiters(): void {
    if (this.#waiters.size === 0) {
      return;
    }
    const pending = [...this.#waiters];
    this.#waiters.clear();
    for (const wake of pending) {
      wake();
    }
  }

  async #waitForTrackEventOrTimeout(timeoutMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.#disposed) {
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (done) {
          return;
        }
        done = true;
        this.#waiters.delete(finish);
        signal.removeEventListener("abort", finish);
        if (timer != undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        resolve();
      };
      this.#waiters.add(finish);
      signal.addEventListener("abort", finish, { once: true });
      timer = setTimeout(finish, Math.max(1, timeoutMs));
    });
  }
}

const EMPTY_VIDEO_MESSAGES: readonly MessageEvent<CompressedVideo>[] = [];

function panelTopicKey(panelId: string, topic: string): string {
  return `${panelId}\0${topic}`;
}

function closeSlotFrameIfPresent(slot: TopicPresentationSlot): void {
  if ((slot.status === "ready" || slot.status === "stale_source") && slot.frame != undefined) {
    closeVideoFrameSafe(slot.frame);
    slot.onFrameClosed?.();
  }
}

export const SyncPresentationContext = createContext<SyncPresentationCoordinator | undefined>(
  undefined,
);
