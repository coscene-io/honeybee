// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private to WeakMap lookups; TS private compiles to direct V8 IC slots on the 60Hz/16x video hot path. */

import { createContext } from "react";

import Logger from "@foxglove/log";
import { compare, toNanoSec, type Time } from "@foxglove/rostime";
import type { MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import { computeSharedVideoGopCacheTrackBytes } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/videoGopCache";
import type { PlaybackSpeed } from "@foxglove/studio-base/players/types";
import type { PlaybackDiagnostics } from "@foxglove/studio-base/services/playbackDiagnostics";
import { playbackPerformanceMetrics } from "@foxglove/studio-base/services/playbackPerformanceTelemetry";
import type {
  DecoderPriority,
  IDecodeWorkerPool,
} from "@foxglove/studio-base/services/videoDecode";
import delay from "@foxglove/studio-base/util/delay";

import { DecodedFrameCache, type DecodedFrameCacheOptions } from "./DecodedFrameCache";
import { PresentationScheduler } from "./PresentationScheduler";
import {
  TopicVideoTrack,
  type CoalescedRangeRequestFn,
  type CoalescedRangeResult,
  type PreparedInstantSeek,
  type PreparedWarmForwardStep,
} from "./TopicVideoTrack";
import {
  LOOKBACK_RANGE_READ_TIMEOUT_MS,
  LOOKBACK_RANGE_RETRY_DELAYS_MS,
  readWithSeekTimeout,
} from "./seekRead";
import {
  DEFAULT_SYNC_COORDINATOR_CONFIG,
  LiveVideoFrameTracker,
  closeVideoFrameSafe,
  type AcquireKeyframeSearchLockFn,
  type DirectCommitMeta,
  type DiscontinuityReason,
  type FullResSnapshotResult,
  type ImperativeCommitPayload,
  type LookaheadConfig,
  type MultiTopicRangeReaderFn,
  type ParticipantRegistrationOptions,
  type ParticipantViewportState,
  type PausedFrameCloneResult,
  type PlaybackSyncBridge,
  type PlaybackSyncState,
  type StreamVideoDecoderFactory,
  type SubscribeMessageRangeFn,
  type SyncCoordinatorConfig,
  type TopicPresentationSlot,
} from "./types";

export type {
  DirectCommitMeta,
  FullResSnapshotResult,
  ImperativeCommitPayload,
  ParticipantRegistrationOptions,
  ParticipantViewportState,
  PausedFrameCloneResult,
};

const log = Logger.getLogger(__filename);

const STALLED_PANEL_DEGRADE_THRESHOLD_MS = 100;
const INDEPENDENT_BOUNDED_GRACE_MS = 16;
const MULTI_CAM_DECODE_CHECK_MS = 8;
/** Sticky hysteresis preventing rolling single-cam desync under shared low-spec CPU/SW decode saturation. */
const GROUP_DECODE_BOUND_HYSTERESIS_MS = 1_500;
/** Rolling window counting distinct visible tracks that missed the 16ms decode grace window. */
const RECENT_DECODE_MISS_WINDOW_MS = 500;
const COALESCED_WINDOW_TOLERANCE_NS = 1_500_000_000n;
const RAPID_SCRUB_INTERVAL_MS = 80;
const THUMBNAIL_MAX_DIMENSION_PX = 320;
const DEFAULT_VIEWPORT: ParticipantViewportState = Object.freeze({
  visible: true,
  cssWidth: 640,
  cssHeight: 360,
  dpr: 1,
});

type PanelParticipantRecord = {
  panelId: string;
  diagnosticsPanelId: string;
  mode: "imperative" | "three-dee";
  onImperativeCommit?: (payload: ImperativeCommitPayload) => void;
  onPausedFrameReady?: () => void;
  /** Frame editors address recorded frames by receive time, including reordered B-frames. */
  preferReceiveTime?: () => boolean;
  onDirectCommit?: (meta: DirectCommitMeta) => void;
  viewport: ParticipantViewportState;
};

type SharedImperativeTopicSlot = {
  slot: TopicPresentationSlot;
  panelIds: string[];
};

type PendingCommit = {
  commitId: number;
  epoch: number;
  targetTimeNs: bigint;
  /** Retained ("three-dee") panels: panelId -> (topic -> TopicPresentationSlot). */
  slotsByPanel: Map<string, Map<string, TopicPresentationSlot>>;
  /** Imperative ("imperative") panels: topic -> single shared borrowed slot + consumer panelIds. */
  sharedImperativeSlotsByTopic: Map<string, SharedImperativeTopicSlot>;
  expectedParticipants: Set<string>;
  retainedExpectedParticipants: Set<string>;
  imperativeParticipants: Set<string>;
  stagedCallbacks: Map<string, { render: () => void; resolve: () => void }>;
  settledWaiters: Array<() => void>;
  dispatched: boolean;
  settled: boolean;
  flushScheduled: boolean;
  hasScrubPreview: boolean;
  barrierTimer?: ReturnType<typeof setTimeout>;
  flushTimer?: ReturnType<typeof setTimeout>;
  flushRafId?: number;
};

type PausedSeekState = {
  epoch: number;
  targetTimeNs: bigint;
  source: "seek" | "late-join" | "reveal";
  committed: boolean;
  recoveringTopics?: Set<string>;
};

type CoalescedRangeWaiter = {
  topic: string;
  start: Time;
  end: Time;
  resolve: (messages: CoalescedRangeResult) => void;
};

type CoalescedRangeBatch = {
  epoch: number;
  waiters: CoalescedRangeWaiter[];
};

export type SyncPresentationCoordinatorOptions = {
  config?: Partial<SyncCoordinatorConfig>;
  decodedFrameCacheOptions?: DecodedFrameCacheOptions;
  onPresented?: (timeNs: bigint) => void;
  diagnostics?: PlaybackDiagnostics;
  startTimeNs?: () => bigint | undefined;
  subscribeMessageRange?: SubscribeMessageRangeFn;
  acquireKeyframeSearchLock?: AcquireKeyframeSearchLockFn;
  decoderFactory?: StreamVideoDecoderFactory;
  decodePool?: IDecodeWorkerPool;
  now?: () => number;
  /** Optional custom scheduler for rAF / timers in unit tests. */
  scheduleRaf?: (cb: () => void) => number;
  cancelRaf?: (id: number) => void;
  isDocumentHidden?: () => boolean;
  /** Optional logical CPU core count override (defaults to `navigator.hardwareConcurrency ?? 4`). */
  hardwareConcurrency?: number;
};

/**
 * Coordinates synchronized multi-camera video lookahead decoding, shared presentation frontier
 * selection, honest Group Hold / smooth EWMA adaptation, Tier-0..3 pre-decode pruning, coalesced
 * multi-topic cold seeks, and atomic single-rAF commits across all subscribed Image / 3D panels.
 */
export class SyncPresentationCoordinator implements PlaybackSyncBridge {
  private config: SyncCoordinatorConfig;
  private readonly onPresented?: (timeNs: bigint) => void;
  private readonly diagnostics?: PlaybackDiagnostics;
  private readonly startTimeNs?: () => bigint | undefined;
  private readonly subscribeMessageRange?: SubscribeMessageRangeFn;
  private readonly acquireKeyframeSearchLock?: AcquireKeyframeSearchLockFn;
  private readonly decoderFactory?: StreamVideoDecoderFactory;
  private readonly decodePool?: IDecodeWorkerPool;
  private readonly now: () => number;
  private readonly scheduleRaf?: (cb: () => void) => number;
  private readonly cancelRaf?: (id: number) => void;
  private readonly isDocumentHidden: () => boolean;

  private readonly tracker: LiveVideoFrameTracker;
  private readonly decodedFrameCache: DecodedFrameCache;
  private readonly scheduler: PresentationScheduler;
  private visibilityChangeListener: (() => void) | undefined;

  private readonly tracks = new Map<string, TopicVideoTrack>();
  private readonly topicSubscribers = new Map<string, Set<string>>();
  private readonly panelTopics = new Map<string, Set<string>>();
  private readonly participants = new Map<string, PanelParticipantRecord>();
  private readonly independentImagePanels = new Set<string>();
  /** `${panelId}\0${topic}` -> last presented frameSeq on that panel */
  private readonly panelLastFrameSeq = new Map<string, number>();

  private readonly excludedTopics = new Set<string>();
  private attachedToPlayer = false;

  private multiTopicRangeReader?: MultiTopicRangeReaderFn;
  private pendingCoalescedBatch?: CoalescedRangeBatch;
  private readonly activeCoalescedAborts = new Set<AbortController>();

  private epoch = 0;
  private nextCommitId = 0;
  private isPlaying = false;
  private lastKnownTimeNs: bigint | undefined;
  private lastSeekDiscontinuityAtMs: number | undefined;
  private pausedSeek: PausedSeekState | undefined;
  private pausedSeekTimer?: ReturnType<typeof setTimeout>;
  private plannedTargetsNs: bigint[] = [];
  private targetRemainderNs = 0n;
  private groupDecodeBoundUntilMs = 0;
  private lastImperativeFlushWallMs = 0;
  private readonly recentDecodeMissAtMs = new Map<string, number>();

  private readonly pendingCommits = new Map<number, PendingCommit>();
  private readonly cancelledCommitIds = new Set<number>();
  private latestDispatchedCommitId: number | undefined;
  private readonly waiters = new Set<() => void>();

  private disposed = false;

  public constructor(options: SyncPresentationCoordinatorOptions = {}) {
    this.config = {
      ...DEFAULT_SYNC_COORDINATOR_CONFIG,
      ...options.config,
    };
    this.onPresented = options.onPresented;
    this.diagnostics = options.diagnostics;
    this.startTimeNs = options.startTimeNs;
    this.subscribeMessageRange = options.subscribeMessageRange;
    this.acquireKeyframeSearchLock = options.acquireKeyframeSearchLock;
    this.decoderFactory = options.decoderFactory;
    this.decodePool = options.decodePool;
    this.now = options.now ?? (() => performance.now());
    this.scheduleRaf = options.scheduleRaf;
    this.cancelRaf = options.cancelRaf;
    this.isDocumentHidden =
      options.isDocumentHidden ??
      (() => typeof document !== "undefined" && document.visibilityState === "hidden");

    this.tracker = new LiveVideoFrameTracker((current) => {
      this.diagnostics?.updateLiveVideoFrames(current);
    });
    this.decodedFrameCache = new DecodedFrameCache({
      ...options.decodedFrameCacheOptions,
      tracker: this.tracker,
    });
    this.decodedFrameCache.setPausedMode("paused");
    this.scheduler = new PresentationScheduler({
      lookaheadWallMs: this.config.lookaheadWallMs,
      lookaheadSlots: this.config.lookaheadSlots,
      hardwareConcurrency: options.hardwareConcurrency,
    });
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      this.visibilityChangeListener = () => {
        if (this.isDocumentHidden()) {
          this.decodedFrameCache.onDocumentHidden();
        }
      };
      document.addEventListener("visibilitychange", this.visibilityChangeListener);
    }
    if (this.diagnostics != undefined) {
      this.diagnostics.syncPipelineEnabled = this.config.enabled;
    }
  }

  public getConfig(): Readonly<SyncCoordinatorConfig> {
    return this.config;
  }

  public getEpoch(): number {
    return this.epoch;
  }

  public getLiveVideoFramesCurrent(): number {
    return this.tracker.getCurrent();
  }

  public getLiveVideoFramesMax(): number {
    return this.tracker.getMax();
  }

  public getEffectiveSpeed(): number {
    return this.scheduler.getEffectiveSpeed();
  }

  public getDegradedReason(): "decode_throughput" | "camera_stalled" | undefined {
    return this.scheduler.getDegradedReason();
  }

  public getDecodedFrameCache(): DecodedFrameCache {
    return this.decodedFrameCache;
  }

  public isSaturatedFastForwardActive(): boolean {
    for (const track of this.tracks.values()) {
      if (track.isVisible() && track.getDegradationLevel() === 3) {
        return true;
      }
    }
    return false;
  }

  public setAttachedToPlayer(state: "attached" | "detached"): void {
    const attached = state === "attached";
    this.attachedToPlayer = attached;
    if (this.diagnostics != undefined) {
      this.diagnostics.syncPipelineEnabled = this.config.enabled && attached;
    }
    if (attached && this.config.enabled) {
      this.ensureTracksForSubscribers();
    } else if (!attached) {
      this.abortActiveCoalescedRanges();
      this.clearPausedSeek();
      this.resetGroupDecodeBoundState();
      this.cancelAllPendingCommits();
      for (const topic of [...this.tracks.keys()]) {
        this.disposeTrack(topic);
      }
      this.decodedFrameCache.clear();
    }
  }

  public setExcludedTopics(topics: Iterable<string>): void {
    this.excludedTopics.clear();
    for (const topic of topics) {
      this.excludedTopics.add(topic);
      if (this.tracks.has(topic)) {
        this.disposeTrack(topic);
      }
    }
    this.ensureTracksForSubscribers();
    this.rebalanceDynamicRingSlots();
  }

  public setMultiTopicRangeReader(reader: MultiTopicRangeReaderFn | undefined): void {
    this.multiTopicRangeReader = reader;
    if (reader == undefined) {
      this.abortActiveCoalescedRanges();
    }
  }

  public updateConfig(partial: Partial<SyncCoordinatorConfig>): void {
    const prevEnabled = this.config.enabled;
    this.config = {
      ...this.config,
      ...partial,
    };
    if (this.diagnostics != undefined) {
      this.diagnostics.syncPipelineEnabled = this.config.enabled && this.attachedToPlayer;
    }
    if (this.config.highSpeedDecodePolicy === "strict") {
      this.resetAllTrackDegradation();
    }
    for (const track of this.tracks.values()) {
      track.updateConfig(this.config);
    }
    if (prevEnabled && !this.config.enabled) {
      this.abortActiveCoalescedRanges();
      this.clearPausedSeek();
      this.cancelAllPendingCommits();
      for (const topic of [...this.tracks.keys()]) {
        this.disposeTrack(topic);
      }
      this.decodedFrameCache.clear();
    } else if (!prevEnabled && this.config.enabled) {
      this.ensureTracksForSubscribers();
    }
    this.rebalanceDynamicRingSlots();
  }

  /**
   * Returns true iff `topic` is actively managed by the synchronized lookahead pipeline.
   */
  public isTopicManaged(topic: string): boolean {
    if (this.disposed || !this.config.enabled || !this.attachedToPlayer) {
      return false;
    }
    if (this.excludedTopics.has(topic)) {
      return false;
    }
    return true;
  }

  /**
   * Returns true if any registered participant uses retained (`mode !== "imperative"`) rendering
   * (e.g. Tier-3 ThreeDeeRender panels requiring React / `pauseFrame` staging).
   */
  public hasRetainedParticipants(): boolean {
    for (const participant of this.participants.values()) {
      if (participant.mode !== "imperative") {
        return true;
      }
    }
    return false;
  }

  /** Independent image decoders cannot skip to the group's next video target atomically. */
  public registerIndependentImagePanel(panelId: string): () => void {
    this.independentImagePanels.add(panelId);
    this.syncSchedulerVisibleTrackCount();
    return () => {
      this.independentImagePanels.delete(panelId);
      this.syncSchedulerVisibleTrackCount();
    };
  }

  /**
   * Register a panel viewing one or more compressed-video topics (refcounted per topic).
   * Accepts either a single topic string (legacy/3D) or a readonly string[] (FastImagePanel).
   */
  public registerParticipant(
    panelId: string,
    topicOrTopics: string | readonly string[],
    options?: ParticipantRegistrationOptions,
  ): void {
    if (this.disposed) {
      return;
    }

    const existing = this.participants.get(panelId);
    const record: PanelParticipantRecord = {
      panelId,
      diagnosticsPanelId: options?.diagnosticsPanelId ?? existing?.diagnosticsPanelId ?? panelId,
      mode: options?.mode ?? existing?.mode ?? "three-dee",
      onImperativeCommit: options?.onImperativeCommit ?? existing?.onImperativeCommit,
      onPausedFrameReady: options?.onPausedFrameReady ?? existing?.onPausedFrameReady,
      preferReceiveTime: options?.preferReceiveTime ?? existing?.preferReceiveTime,
      onDirectCommit: options?.onDirectCommit ?? existing?.onDirectCommit,
      viewport: options?.initialViewport ?? existing?.viewport ?? DEFAULT_VIEWPORT,
    };
    this.participants.set(panelId, record);

    const topics = typeof topicOrTopics === "string" ? [topicOrTopics] : topicOrTopics;
    let topicsForPanel = this.panelTopics.get(panelId);
    if (topicsForPanel == undefined) {
      topicsForPanel = new Set();
      this.panelTopics.set(panelId, topicsForPanel);
    }

    for (const topic of topics) {
      if (topicsForPanel.has(topic)) {
        this.syncTopicVisibility(topic);
        continue;
      }
      topicsForPanel.add(topic);

      let panelsForTopic = this.topicSubscribers.get(topic);
      if (panelsForTopic == undefined) {
        panelsForTopic = new Set();
        this.topicSubscribers.set(topic, panelsForTopic);
      }
      panelsForTopic.add(panelId);

      if (this.isTopicManaged(topic)) {
        const alreadyExisted = this.tracks.has(topic);
        const track = this.tracks.get(topic) ?? this.createTrack(topic);
        this.syncTopicVisibility(topic);
        this.rebalanceDynamicRingSlots();

        if (!this.isPlaying && this.lastKnownTimeNs != undefined) {
          // If the track already holds a ready paused frame, commit it directly without resetting
          // peer panels! Otherwise recover cleanly via warm GOP / lookback.
          const pausedClone = track.clonePausedFrame();
          if (pausedClone != undefined) {
            closeVideoFrameSafe(pausedClone.frame);
            pausedClone.onFrameClosed();
            this.pausedSeek = {
              epoch: this.epoch,
              targetTimeNs: this.lastKnownTimeNs,
              source: "late-join",
              committed: false,
            };
            this.tryCommitPausedSeek();
          } else {
            this.pausedSeek = {
              epoch: this.epoch,
              targetTimeNs: this.lastKnownTimeNs,
              source: "late-join",
              committed: false,
            };
            if (track.getState() !== "SEEK_RECOVERING") {
              const previousFrame = track.getLastCommittedEvent();
              track.onDiscontinuity(this.epoch, "seek", this.lastKnownTimeNs);
              track.onSeekBackfill(
                this.epoch,
                this.lastKnownTimeNs,
                previousFrame == undefined ? [] : [previousFrame],
              );
            }
            this.tryCommitPausedSeek();
          }
        } else if (this.isPlaying && alreadyExisted && this.lastKnownTimeNs != undefined) {
          // Codex #12 fix: ensure a late-joining panel during playback receives a fresh frame
          // immediately rather than staying blank on `unchanged: true`!
          track.ensureHydratedForLateJoin(this.lastKnownTimeNs);
        }
      } else if (this.excludedTopics.has(topic)) {
        this.syncSchedulerVisibleTrackCount();
      }
    }
  }

  /**
   * Update viewport visibility & dimensions for a registered panel (Tier-0 decode suspension,
   * HardwareDecoderBroker priority, and immediate catch-up frame on `visible: false -> true`).
   */
  public setParticipantViewport(panelId: string, state: ParticipantViewportState): void {
    if (this.disposed) {
      return;
    }
    const participant = this.participants.get(panelId);
    const prevVisible = participant?.viewport.visible ?? true;
    if (participant != undefined) {
      participant.viewport = state;
    } else {
      this.participants.set(panelId, {
        panelId,
        diagnosticsPanelId: panelId,
        mode: "imperative",
        viewport: state,
      });
    }

    const topicsForPanel = this.panelTopics.get(panelId);
    if (topicsForPanel == undefined || topicsForPanel.size === 0) {
      return;
    }

    let revealedWhilePaused = false;
    for (const topic of topicsForPanel) {
      const track = this.tracks.get(topic);
      const trackWasSuspended = this.syncTopicVisibility(topic);
      if (!prevVisible && state.visible) {
        // Force fresh paint on next commit for the newly revealed panel (e.g. Tab switch!).
        this.panelLastFrameSeq.delete(panelTopicKey(panelId, topic));
        if (track != undefined && !this.isPlaying && this.lastKnownTimeNs != undefined) {
          revealedWhilePaused = true;
          const pausedClone = track.clonePausedFrame();
          if (pausedClone != undefined) {
            closeVideoFrameSafe(pausedClone.frame);
            pausedClone.onFrameClosed();
          } else if (
            track.getState() !== "SEEK_RECOVERING" &&
            track.getRingSize() === 0 &&
            track.getInflightCount() === 0 &&
            trackWasSuspended
          ) {
            // Only fall back to seek recovery if pumping #pendingQueue produced neither a decoded
            // frame nor an inflight decode!
            const prevEvent = track.getLastCommittedEvent();
            track.onDiscontinuity(this.epoch, "seek", this.lastKnownTimeNs);
            track.onSeekBackfill(
              this.epoch,
              this.lastKnownTimeNs,
              prevEvent == undefined ? [] : [prevEvent],
            );
          }
        } else if (track != undefined && this.isPlaying && this.lastKnownTimeNs != undefined) {
          track.ensureHydratedForLateJoin(this.lastKnownTimeNs);
        }
      }
    }

    if (revealedWhilePaused && this.lastKnownTimeNs != undefined) {
      this.pausedSeek = {
        epoch: this.epoch,
        targetTimeNs: this.lastKnownTimeNs,
        source: "reveal",
        committed: false,
      };
      this.tryCommitPausedSeek();
    }
  }

  /** Synchronously clone the paused full-resolution VideoFrame for a topic (Download PNG / Segmentation). */
  public clonePausedFrame(topic: string): PausedFrameCloneResult | undefined {
    if (this.disposed) {
      return undefined;
    }
    return this.tracks.get(topic)?.clonePausedFrame();
  }

  /** Asynchronously obtain a full-resolution VideoFrame snapshot during playback or pause. */
  public async requestFullResSnapshot(
    topic: string,
    receiveTimeNs?: bigint,
  ): Promise<FullResSnapshotResult | undefined> {
    if (this.disposed) {
      return undefined;
    }
    const track = this.tracks.get(topic);
    if (track == undefined) {
      return undefined;
    }
    return await track.requestFullResSnapshot(receiveTimeNs);
  }

  /** Unregister a panel from one or more topics (or all topics if omitted). */
  public unregisterParticipant(panelId: string, topicOrTopics?: string | readonly string[]): void {
    const topicsForPanel = this.panelTopics.get(panelId);
    if (topicsForPanel == undefined) {
      if (topicOrTopics == undefined) {
        this.participants.delete(panelId);
      }
      return;
    }

    const toRemove =
      topicOrTopics == undefined
        ? [...topicsForPanel]
        : typeof topicOrTopics === "string"
          ? [topicOrTopics]
          : [...topicOrTopics];

    for (const removedTopic of toRemove) {
      if (!topicsForPanel.delete(removedTopic)) {
        continue;
      }
      this.panelLastFrameSeq.delete(panelTopicKey(panelId, removedTopic));
      const panelsForTopic = this.topicSubscribers.get(removedTopic);
      if (panelsForTopic != undefined) {
        panelsForTopic.delete(panelId);
        if (panelsForTopic.size === 0) {
          this.topicSubscribers.delete(removedTopic);
          this.disposeTrack(removedTopic);
        } else {
          this.syncTopicVisibility(removedTopic);
        }
      }
    }

    if (topicsForPanel.size === 0) {
      this.panelTopics.delete(panelId);
      this.participants.delete(panelId);
      this.abortParticipantCommit(panelId);
    }
    this.rebalanceDynamicRingSlots();
    this.notifyWaiters();
  }

  public cachedFrames(topic: string): MessageEvent[] {
    return this.tracks.get(topic)?.cachedFrames() ?? [];
  }

  // --- PlaybackSyncBridge implementation ---

  public isActive(): boolean {
    if (this.disposed || !this.config.enabled || !this.attachedToPlayer) {
      return false;
    }
    return this.tracks.size > 0;
  }

  public getManagedVideoTopics(): ReadonlySet<string> {
    if (!this.config.enabled || this.disposed) {
      return new Set();
    }
    return new Set(this.tracks.keys());
  }

  public getLookaheadConfig(): LookaheadConfig {
    return {
      maxSlots: this.scheduler.getLookaheadSlots(),
      maxWallAheadMs: this.scheduler.computeLookaheadMediaMs(),
      maxInflightChunks: this.config.maxInflightChunks,
      maxLookaheadMsgs: this.config.maxLookaheadMsgs,
      maxLookaheadBytes: this.config.maxLookaheadBytes,
      targetCommitIntervalMs: this.scheduler.getTargetCommitIntervalMs(),
      effectiveSpeed: this.scheduler.getEffectiveSpeed(),
    };
  }

  public onDiscontinuity(reason: DiscontinuityReason, targetTimeNs?: bigint): number {
    if (this.disposed) {
      return this.epoch;
    }
    const nowMs = this.now();
    const isRapidScrub =
      reason === "seek" &&
      !this.isPlaying &&
      this.lastSeekDiscontinuityAtMs != undefined &&
      nowMs - this.lastSeekDiscontinuityAtMs < RAPID_SCRUB_INTERVAL_MS;
    if (reason === "seek") {
      this.lastSeekDiscontinuityAtMs = nowMs;
    }

    this.epoch++;
    const epoch = this.epoch;

    if (targetTimeNs != undefined) {
      this.lastKnownTimeNs = targetTimeNs;
    }
    this.abortActiveCoalescedRanges();
    this.clearPausedSeek();
    this.resetGroupDecodeBoundState();
    this.plannedTargetsNs = [];
    this.targetRemainderNs = 0n;
    this.panelLastFrameSeq.clear();
    this.cancelAllPendingCommits();
    this.diagnostics?.resetSyncCommitClock();
    if (reason === "seek" || reason === "repeat" || reason === "reset-iterator") {
      this.scheduler.resetAdaptation();
      this.resetAllTrackDegradation();
    }

    for (const track of this.tracks.values()) {
      track.onDiscontinuity(epoch, reason, targetTimeNs, { isRapidScrub });
    }
    this.notifyWaiters();
    return epoch;
  }

  public onSeekBackfill(
    epoch: number,
    targetTimeNs: bigint,
    videoMessages: readonly MessageEvent<CompressedVideo>[],
  ): void {
    if (this.disposed || epoch !== this.epoch) {
      return;
    }
    this.lastKnownTimeNs = targetTimeNs;
    if (!this.isPlaying && this.tracks.size > 0) {
      this.pausedSeek = { epoch, targetTimeNs, source: "seek", committed: false };
    }
    for (const track of this.tracks.values()) {
      track.onSeekBackfill(epoch, targetTimeNs, videoMessages);
    }
    this.tryCommitPausedSeek();
    this.notifyWaiters();
  }

  /**
   * O(1) instant seek backed by `DecodedFrameCache` / warm ring / paused frame.
   * Atomically pre-checks out frames for ALL visible tracks before mutating any state:
   * - If ANY visible track misses or fails checkout, rolls back all checked-out frames and returns
   *   `false` with ZERO side effects.
   * - When all visible tracks succeed, commits immediately in BOTH paused and playing modes with
   *   ZERO decoder resets, ZERO worker IPC, and ZERO network reads, returning `true`.
   */
  public tryInstantSeek(targetTime: Time): boolean {
    if (this.disposed || !this.isActive()) {
      return false;
    }
    const targetTimeNs = toNanoSec(targetTime);
    const preparedByTrack = new Map<TopicVideoTrack, PreparedInstantSeek>();

    // Phase 1: Pure pre-checkout across all tracks (atomic rollback on any miss/failure!).
    for (const track of this.tracks.values()) {
      if (!track.canInstantSeek(targetTimeNs)) {
        for (const p of preparedByTrack.values()) {
          p.release();
        }
        return false;
      }
      const prepared = track.prepareInstantSeek(targetTimeNs);
      if (prepared == undefined) {
        for (const p of preparedByTrack.values()) {
          p.release();
        }
        return false;
      }
      preparedByTrack.set(track, prepared);
    }

    // Phase 2: All tracks guaranteed ready -> commit state atomically (cannot fail).
    this.epoch++;
    const epoch = this.epoch;
    this.lastKnownTimeNs = targetTimeNs;
    this.abortActiveCoalescedRanges();
    this.clearPausedSeek();
    this.resetGroupDecodeBoundState();
    this.plannedTargetsNs = [];
    this.targetRemainderNs = 0n;
    this.panelLastFrameSeq.clear();
    this.cancelAllPendingCommits();
    this.diagnostics?.resetSyncCommitClock();
    this.scheduler.resetAdaptation();
    this.resetAllTrackDegradation();

    for (const [track, prepared] of preparedByTrack.entries()) {
      track.commitPreparedInstantSeek(epoch, targetTimeNs, prepared);
    }

    // Phase 3: Schedule immediate atomic presentation in BOTH paused and playing modes!
    if (this.tracks.size > 0) {
      if (!this.isPlaying) {
        this.pausedSeek = { epoch, targetTimeNs, source: "seek", committed: false };
        this.tryCommitPausedSeek();
      } else {
        const commitId = this.buildAtomicCommit({
          targetTimeNs,
          untilTimeNs: targetTimeNs,
          epoch,
          nowMs: this.now(),
          commitWallMs: 0,
          hadGroupHold: false,
          stalledTopics: EMPTY_TOPIC_SET,
        });
        this.dispatchImmediateCommit(commitId, targetTimeNs, "seek");
      }
    }
    this.notifyWaiters();
    return true;
  }

  /**
   * Attempt a 1-delta warm intra-GOP forward step directly from main-thread RAM cached compressed
   * messages in `(prevCurrentTime, targetTime]` (0 decoder resets, 0 backfill worker RPCs).
   * Atomic all-or-nothing across all visible tracks: returns `false` with zero mutation if any
   * visible track cannot satisfy warmly.
   */
  public tryWarmForwardStep(
    targetTime: Time,
    deltaVideoMessages: readonly MessageEvent<CompressedVideo>[],
  ): boolean {
    if (this.disposed || !this.isActive() || this.isPlaying) {
      return false;
    }
    const targetTimeNs = toNanoSec(targetTime);

    let byTopic: Map<string, MessageEvent<CompressedVideo>[]> | undefined;
    if (deltaVideoMessages.length > 0) {
      byTopic = new Map();
      for (const msg of deltaVideoMessages) {
        if (!this.tracks.has(msg.topic)) {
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

    // Phase 1: Pure validation + atomic pre-checkout across ALL visible tracks (zero side effects on failure!).
    const preparedByTrack = new Map<TopicVideoTrack, PreparedWarmForwardStep>();
    for (const [topic, track] of this.tracks.entries()) {
      const topicDeltas = byTopic?.get(topic) ?? EMPTY_VIDEO_MESSAGES;
      const prepared = track.prepareWarmForwardStep(targetTimeNs, topicDeltas);
      if (prepared == undefined) {
        for (const prev of preparedByTrack.values()) {
          prev.release();
        }
        return false;
      }
      preparedByTrack.set(track, prepared);
    }

    // Phase 2: All tracks validated & pre-checked-out -> advance epoch and commit atomically!
    this.epoch++;
    const epoch = this.epoch;
    this.lastKnownTimeNs = targetTimeNs;
    this.abortActiveCoalescedRanges();
    this.clearPausedSeek();
    this.resetGroupDecodeBoundState();
    this.plannedTargetsNs = [];
    this.targetRemainderNs = 0n;
    // A seek invalidates capture in every panel, including cameras between two samples.
    this.panelLastFrameSeq.clear();
    this.cancelAllPendingCommits();
    this.diagnostics?.resetSyncCommitClock();
    this.scheduler.resetAdaptation();
    this.resetAllTrackDegradation();

    // Tracks can synchronously report readiness. Publish this seek only once
    // every track has advanced, even if the first camera has no new frame.
    for (const [track, prepared] of preparedByTrack.entries()) {
      track.commitPreparedWarmForwardStep(epoch, targetTimeNs, prepared);
    }
    this.pausedSeek = { epoch, targetTimeNs, source: "seek", committed: false };
    this.tryCommitPausedSeek();
    this.notifyWaiters();
    return true;
  }

  /**
   * Toggle paused mode across the shared `DecodedFrameCache` and all tracks.
   * Paused mode enables bounded GOP-window frame caching for O(1) stepping/scrubbing;
   * resuming immediately purges excess paused L1 surfaces.
   */
  // eslint-disable-next-line @coscene-io/no-boolean-parameters -- Cross-workstream PlaybackSyncBridge contract
  public setPausedMode(paused: boolean): void {
    if (this.disposed) {
      return;
    }
    const mode = paused ? "paused" : "playing";
    this.decodedFrameCache.setPausedMode(mode);
    for (const track of this.tracks.values()) {
      track.setPausedMode(mode);
    }
  }

  /**
   * Ensure any pending rapid-scrub Phase-2 delta refinement or B-frame paused drain finishes to
   * the exact target frame and settles its presentation commit (0ms wait when already exact).
   */
  public async flushExactPausedFrame(): Promise<void> {
    if (this.disposed || !this.isActive() || this.isPlaying) {
      return;
    }
    const startEpoch = this.epoch;
    let hadPendingRefinement = false;
    for (const track of this.tracks.values()) {
      if (track.hasPendingScrubRefinement()) {
        hadPendingRefinement = true;
      }
      track.flushPendingScrubRefinement();
    }

    const targetTimeNs = this.lastKnownTimeNs;
    if (targetTimeNs == undefined) {
      return;
    }

    if (hadPendingRefinement || this.pausedSeek == undefined) {
      this.pausedSeek = {
        epoch: startEpoch,
        targetTimeNs,
        source: "seek",
        committed: false,
      };
    } else if (this.pausedSeek.committed) {
      for (const track of this.tracks.values()) {
        if (
          track.isVisible() &&
          (track.getInflightCount() > 0 || track.getState() === "SEEK_RECOVERING")
        ) {
          this.pausedSeek.committed = false;
          break;
        }
      }
    }
    this.tryCommitPausedSeek();

    const deadlineMs = this.now() + Math.max(this.config.hardDecoderHangMs, 2_000);
    const abortController = new AbortController();
    const isStillPaused = (): boolean =>
      !this.disposed && !this.isPlaying && this.epoch === startEpoch;
    while (isStillPaused()) {
      const nowMs = this.now();
      let allSettled = true;
      for (const track of this.tracks.values()) {
        if (!track.isVisible()) {
          continue;
        }
        const evalAt = track.evaluateAtTarget(targetTimeNs, this.config.skewPolicy, nowMs);
        if (
          !evalAt.ready ||
          evalAt.isScrubPreview === true ||
          (evalAt.status === "decoder_recovering" && track.getInflightCount() > 0) ||
          track.hasPendingScrubRefinement() ||
          track.getState() === "SEEK_RECOVERING"
        ) {
          allSettled = false;
          break;
        }
      }
      if (allSettled) {
        this.tryCommitPausedSeek();
        break;
      }
      if (nowMs >= deadlineMs) {
        break;
      }
      await this.waitForTrackEventOrTimeout(
        Math.min(50, Math.max(1, deadlineMs - nowMs)),
        abortController.signal,
      );
    }

    while (isStillPaused()) {
      this.tryCommitPausedSeek();
      if (this.pendingCommits.size === 0) {
        break;
      }
      const activeCommits = [...this.pendingCommits.keys()];
      for (const commitId of activeCommits) {
        await this.awaitCommitSettled(commitId);
      }
    }
  }

  public onSpeedChange(speed: PlaybackSpeed): { needsRewind: boolean } {
    const prevSpeed = this.scheduler.getTargetSpeed();
    this.scheduler.setTargetSpeed(speed);
    this.resetGroupDecodeBoundState();
    this.plannedTargetsNs = [];
    this.targetRemainderNs = 0n;
    this.diagnostics?.resetSyncCommitClock();

    if (speed < 3) {
      this.resetAllTrackDegradation();
    } else if (speed < 4) {
      this.demoteL3Tracks();
    }

    let needsRewind = false;
    if (speed < prevSpeed && this.lastKnownTimeNs != undefined) {
      for (const track of this.tracks.values()) {
        if (
          track.hasNonRetainedFrameInRange(
            this.lastKnownTimeNs,
            this.lastKnownTimeNs + 2_000_000_000n,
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
    const wasPlaying = this.isPlaying;
    this.isPlaying = isPlaying;
    if (speed !== this.scheduler.getTargetSpeed()) {
      this.scheduler.setTargetSpeed(speed);
    }
    if (isPlaying && !wasPlaying) {
      this.setPausedMode(false);
      this.resetGroupDecodeBoundState();
      this.targetRemainderNs = 0n;
      this.lastSeekDiscontinuityAtMs = undefined;
      this.clearPausedSeek();
      // Immediately free all retained paused GPU surfaces at t=0 of playback (0 pinned surfaces!),
      // and flush any pending rapid-scrub Phase-2 delta refinement synchronously before frames > targetNs!
      for (const track of this.tracks.values()) {
        track.releasePausedFrame();
        track.flushPendingScrubRefinement();
      }
      this.diagnostics?.resetSyncCommitClock();
      playbackPerformanceMetrics.beginPlaybackWindow({
        syncPipelineEnabled: this.config.enabled && this.attachedToPlayer,
        targetSpeed: speed,
        videoPanelCount: this.panelTopics.size,
      });
    } else if (!isPlaying && wasPlaying) {
      this.setPausedMode(true);
      this.resetAllTrackDegradation();
      this.resetGroupDecodeBoundState();
      if (state.pausedAtTimeNs != undefined) {
        this.lastKnownTimeNs = state.pausedAtTimeNs;
      }
      for (const track of this.tracks.values()) {
        track.flushDiagnostics();
      }
      const tracksWithPendingPausedFrame = new Set<string>();
      for (const commit of this.pendingCommits.values()) {
        if (!commit.dispatched && commit.targetTimeNs !== state.pausedAtTimeNs) {
          this.cancelCommit(commit);
        } else if (!commit.settled && commit.targetTimeNs === state.pausedAtTimeNs) {
          for (const [topic, shared] of commit.sharedImperativeSlotsByTopic.entries()) {
            if (
              (shared.slot.status === "ready" || shared.slot.status === "stale_source") &&
              shared.slot.frame != undefined
            ) {
              tracksWithPendingPausedFrame.add(topic);
            }
          }
        }
      }
      for (const [topic, track] of this.tracks.entries()) {
        if (!tracksWithPendingPausedFrame.has(topic)) {
          track.hydratePausedFrame(state.pausedAtTimeNs, () => {
            for (const panelId of this.topicSubscribers.get(topic) ?? []) {
              this.participants.get(panelId)?.onPausedFrameReady?.();
            }
          });
        }
      }
      this.diagnostics?.resetSyncCommitClock();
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
    if (targetSpeed !== this.scheduler.getTargetSpeed()) {
      this.scheduler.setTargetSpeed(targetSpeed);
      this.resetGroupDecodeBoundState();
      this.plannedTargetsNs = [];
      this.targetRemainderNs = 0n;
      if (targetSpeed < 3) {
        this.resetAllTrackDegradation();
      } else if (targetSpeed < 4) {
        this.demoteL3Tracks();
      }
    }

    let planned = this.plannedTargetsNs.filter((t) => t > fromTimeNs && t <= untilTimeNs);
    const stepNs = BigInt(Math.max(1, Math.round(this.scheduler.computeMediaStepMs() * 1e6)));
    if (planned.length === 0) {
      const first = fromTimeNs + stepNs <= untilTimeNs ? fromTimeNs + stepNs : untilTimeNs;
      planned = this.scheduler.planTargets(first, untilTimeNs);
    } else {
      planned = this.extendPlannedTargets(planned, untilTimeNs, stepNs);
    }
    this.plannedTargetsNs = planned;
    const pruningTargets = this.scheduler.planVirtualPruningTargets(planned, untilTimeNs);
    for (const track of this.tracks.values()) {
      track.setPlannedTargets(planned, pruningTargets);
    }

    // While decode-bound under low-spec CPU/SW load, advance strictly one smooth planned slot per
    // tick (never banking remainder or jumping multiple slots to "catch up" wall time after a group
    // hold, which would double decode work per tick and amplify stalls!).
    if (
      (this.scheduler.getVisibleTrackCount() >= 2 && this.now() < this.groupDecodeBoundUntilMs) ||
      this.scheduler.getDegradedReason() === "decode_throughput"
    ) {
      this.targetRemainderNs = 0n;
      return planned[0]!;
    }

    const effectiveSpeed = this.scheduler.getEffectiveSpeed();
    const safeElapsedMs = Number.isFinite(elapsedWallMs) ? Math.max(0, elapsedWallMs) : 0;
    const maxRangeMs = Math.max(300, Math.min(1600, Math.ceil(effectiveSpeed * 100)));
    const rangeMs = Math.min(safeElapsedMs * effectiveSpeed, maxRangeMs);
    const desiredRaw =
      fromTimeNs + BigInt(Math.max(1, Math.round(rangeMs * 1e6))) + this.targetRemainderNs;
    const desiredNs = desiredRaw <= untilTimeNs ? desiredRaw : untilTimeNs;

    let chosen = planned[0]!;
    for (let i = 1; i < planned.length; i++) {
      if (planned[i]! <= desiredNs) {
        chosen = planned[i]!;
      } else {
        break;
      }
    }
    const remainder = desiredNs - chosen;
    this.targetRemainderNs =
      remainder > stepNs ? stepNs : remainder < -stepNs ? -stepNs : remainder;
    return chosen;
  }

  public pushLookaheadMessages(args: {
    epoch: number;
    videoMessages: readonly MessageEvent<CompressedVideo>[];
    sourceWatermarkNs: bigint;
    sourceExhausted: boolean;
  }): void {
    if (this.disposed || args.epoch !== this.epoch || this.tracks.size === 0) {
      return;
    }

    let byTopic: Map<string, MessageEvent<CompressedVideo>[]> | undefined;
    if (args.videoMessages.length > 0) {
      byTopic = new Map();
      for (const msg of args.videoMessages) {
        if (!this.tracks.has(msg.topic)) {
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

    for (const [topic, track] of this.tracks.entries()) {
      track.ingestLookahead({
        coordinatorEpoch: args.epoch,
        messages: byTopic?.get(topic) ?? EMPTY_VIDEO_MESSAGES,
        sourceWatermarkNs: args.sourceWatermarkNs,
        sourceExhausted: args.sourceExhausted,
      });
    }
    this.notifyWaiters();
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

    if (this.disposed || signal.aborted || epoch !== this.epoch) {
      return { action: "aborted" };
    }

    const targetTimeNs = proposedTargetTimeNs <= untilTimeNs ? proposedTargetTimeNs : untilTimeNs;
    if (!this.isActive()) {
      this.lastKnownTimeNs = targetTimeNs;
      return {
        action: "commit",
        commitId: 0,
        targetTimeNs,
        effectiveSpeed: targetSpeed,
      };
    }

    if (targetSpeed !== this.scheduler.getTargetSpeed()) {
      this.scheduler.setTargetSpeed(targetSpeed);
      this.resetGroupDecodeBoundState();
      if (targetSpeed < 3) {
        this.resetAllTrackDegradation();
      } else if (targetSpeed < 4) {
        this.demoteL3Tracks();
      }
    }

    const stepNs = BigInt(Math.max(1, Math.round(this.scheduler.computeMediaStepMs() * 1e6)));
    const preserved = this.plannedTargetsNs.filter((t) => t >= targetTimeNs && t <= untilTimeNs);
    const plannedTargets =
      preserved.length > 0 && preserved[0] === targetTimeNs
        ? this.extendPlannedTargets(preserved, untilTimeNs, stepNs)
        : this.scheduler.planTargets(targetTimeNs, untilTimeNs);
    this.plannedTargetsNs = plannedTargets;
    const pruningTargets = this.scheduler.planVirtualPruningTargets(plannedTargets, untilTimeNs);
    for (const track of this.tracks.values()) {
      track.setPlannedTargets(plannedTargets, pruningTargets);
    }

    const waitStartMs = this.now();
    let hadGroupHold = false;
    let groupDecodeSaturated = false;
    let recordedUnderrun = false;
    let bufferingNotified = false;
    let lastLaggingTopic: string | undefined;
    let brokeOnIsolatedLagging = false;
    let hadActiveDecodingWait = false;
    const stalledTopics = new Set<string>();
    const stalledDecodingTopics = new Set<string>();
    const activeDecodingTracksSeen = new Map<string, TopicVideoTrack>();
    const isIndependentBounded = this.config.stallPolicy === "independent_bounded";
    const isStillCurrent = (): boolean => !this.disposed && !signal.aborted && epoch === this.epoch;

    try {
      while (isStillCurrent()) {
        const nowMs = this.now();
        const elapsedMs = nowMs - waitStartMs;
        let allActiveReady = true;
        let allTracksReady = true;
        let visibleCount = 0;
        let readyVisibleCount = 0;
        let lowThroughputActiveVisibleCount = 0;
        let laggingTopic: string | undefined;
        let maxStallMs = 0;
        let earliestHangWakeMs = Number.POSITIVE_INFINITY;
        const unreadyActiveDecodingTracks: TopicVideoTrack[] = [];
        const unreadyActiveSourceBehindTracks: TopicVideoTrack[] = [];
        const alreadyIsolatedDecodingTracks: TopicVideoTrack[] = [];
        const alreadyIsolatedSourceBehindTracks: TopicVideoTrack[] = [];
        const currentEffectiveSpeed = this.scheduler.getEffectiveSpeed();
        const throughputThreshold = Math.max(targetSpeed, currentEffectiveSpeed) * 0.85;

        for (const [topic, track] of this.tracks.entries()) {
          const isVisible = track.isVisible();
          const isAlreadyIsolated = isIndependentBounded && track.isIsolatedLagging();
          if (isVisible) {
            visibleCount++;
            if (!isAlreadyIsolated) {
              const ratio = track.getDecodeThroughputRatio(nowMs);
              if (ratio != undefined && ratio < throughputThreshold) {
                lowThroughputActiveVisibleCount++;
              }
            }
          }
          const evaluation = track.evaluateAtTarget(targetTimeNs, this.config.skewPolicy, nowMs);
          if (evaluation.ready) {
            if (isVisible) {
              readyVisibleCount++;
            }
            // Re-join any previously isolated lagging camera atomically as soon as it catches up!
            if (track.isIsolatedLagging()) {
              track.setIsolatedLagging("normal");
            }
          } else {
            allTracksReady = false;
            const isDecodingWait = evaluation.reason === "decoding";
            if (isVisible) {
              stalledTopics.add(topic);
            }
            if (isAlreadyIsolated) {
              if (isVisible) {
                if (track.getIsolationReason() === "source_behind") {
                  alreadyIsolatedSourceBehindTracks.push(track);
                } else {
                  alreadyIsolatedDecodingTracks.push(track);
                }
              }
              continue;
            }
            allActiveReady = false;
            if (isVisible) {
              if (isDecodingWait) {
                hadActiveDecodingWait = true;
                activeDecodingTracksSeen.set(topic, track);
                unreadyActiveDecodingTracks.push(track);
                // Track ONLY real wait time inside preparePresentation (never lookahead submittedAtMs
                // age or transient decodeQueueSize at elapsedMs=0ms, which can fire on healthy 60Hz cams!).
                if (elapsedMs >= MULTI_CAM_DECODE_CHECK_MS) {
                  stalledDecodingTopics.add(topic);
                }
                if (elapsedMs >= INDEPENDENT_BOUNDED_GRACE_MS) {
                  this.recentDecodeMissAtMs.set(topic, nowMs);
                }
              } else {
                unreadyActiveSourceBehindTracks.push(track);
              }
            }
            if (evaluation.stallDurationMs >= maxStallMs) {
              maxStallMs = evaluation.stallDurationMs;
              laggingTopic = topic;
            }
            if (evaluation.submittedAtMs != undefined) {
              const hangAt = evaluation.submittedAtMs + this.config.hardDecoderHangMs;
              if (hangAt < earliestHangWakeMs) {
                earliestHangWakeMs = hangAt;
              }
            }
          }
        }

        // If an active non-isolated peer actually misses the full 16ms grace while another camera is
        // already isolated for decoding, credit that isolated track too so rolling multi-cam decode
        // contention latches groupDecodeBound and pulls both back into strict lockstep!
        if (
          elapsedMs >= INDEPENDENT_BOUNDED_GRACE_MS &&
          unreadyActiveDecodingTracks.length > 0 &&
          alreadyIsolatedDecodingTracks.length > 0
        ) {
          for (const isolatedTrack of alreadyIsolatedDecodingTracks) {
            this.recentDecodeMissAtMs.set(isolatedTrack.topic, nowMs);
          }
        }

        // Expire rolling decode grace-miss records outside the 500ms window.
        for (const [topic, missedAt] of this.recentDecodeMissAtMs.entries()) {
          if (nowMs - missedAt > RECENT_DECODE_MISS_WINDOW_MS) {
            this.recentDecodeMissAtMs.delete(topic);
          }
        }

        const totalSourceBehindCount =
          unreadyActiveSourceBehindTracks.length + alreadyIsolatedSourceBehindTracks.length;

        // Latch sticky groupDecodeBound (1500ms hysteresis) ONLY on genuine multi-cam decode contention:
        // - >= 2 non-isolated active cameras still waiting on decode at elapsedMs >= 8ms, OR
        // - >= 2 distinct tracks missing the full 16ms decode grace within 500ms, OR
        // - >= 2 non-isolated visible cameras below 85% targetSpeed while an active decode wait occurred.
        // Preserves healthy >8-core 60Hz 4x-5x speed AND single-cam S3a/S3b isolation!
        const multiCamSimultaneousDecode =
          unreadyActiveDecodingTracks.length >= 2 && elapsedMs >= MULTI_CAM_DECODE_CHECK_MS;
        const multiCamRollingDecodeMiss = this.recentDecodeMissAtMs.size >= 2;
        const multiCamLowThroughput =
          targetSpeed >= 2 &&
          lowThroughputActiveVisibleCount >= 2 &&
          (unreadyActiveDecodingTracks.length > 0 || hadActiveDecodingWait);
        const multiCamStalledDecoding = stalledDecodingTopics.size >= 2;
        if (
          visibleCount >= 2 &&
          (multiCamSimultaneousDecode ||
            multiCamRollingDecodeMiss ||
            multiCamLowThroughput ||
            multiCamStalledDecoding)
        ) {
          this.groupDecodeBoundUntilMs = Math.max(
            this.groupDecodeBoundUntilMs,
            nowMs + GROUP_DECODE_BOUND_HYSTERESIS_MS,
          );
        }

        const isGroupDecodeBound = visibleCount >= 2 && nowMs < this.groupDecodeBoundUntilMs;
        const isGroupSourceBehind = visibleCount >= 2 && totalSourceBehindCount >= 2;

        // While groupDecodeBound is active, NEVER allow decode-bound tracks to remain isolated and
        // drift apart — clear decoding isolation so all decode-bound cameras stay in strict lockstep!
        if (isGroupDecodeBound && alreadyIsolatedDecodingTracks.length > 0) {
          for (const track of alreadyIsolatedDecodingTracks) {
            track.setIsolatedLagging("normal");
            unreadyActiveDecodingTracks.push(track);
          }
          alreadyIsolatedDecodingTracks.length = 0;
          allActiveReady = false;
        }
        // Under global network throttling (>= 2 cameras source_behind, e.g. S2), hold all cameras together!
        if (isGroupSourceBehind && alreadyIsolatedSourceBehindTracks.length > 0) {
          for (const track of alreadyIsolatedSourceBehindTracks) {
            track.setIsolatedLagging("normal");
            unreadyActiveSourceBehindTracks.push(track);
          }
          alreadyIsolatedSourceBehindTracks.length = 0;
          allActiveReady = false;
        }

        if (
          isGroupDecodeBound &&
          elapsedMs >= INDEPENDENT_BOUNDED_GRACE_MS &&
          unreadyActiveDecodingTracks.length > 0
        ) {
          groupDecodeSaturated = true;
        }

        if (allTracksReady) {
          break;
        }
        if (isIndependentBounded && allActiveReady) {
          brokeOnIsolatedLagging = true;
          break;
        }
        lastLaggingTopic = laggingTopic;

        // Under "independent_bounded":
        // 1. Single "source_behind" camera (S3a throttled network shard): isolate cleanly even if
        //    the remaining healthy cameras are decode-paced together (0ms network stall!).
        // 2. Single "decoding" camera (S3b single slow 4K camera): isolate ONLY when the group is
        //    NOT decode-bound (!isGroupDecodeBound), guaranteeing 0 rolling desync under CPU/SW load!
        const canIsolateSingleSourceBehind =
          isIndependentBounded &&
          !isGroupSourceBehind &&
          unreadyActiveSourceBehindTracks.length === 1 &&
          alreadyIsolatedSourceBehindTracks.length === 0 &&
          unreadyActiveDecodingTracks.length === 0 &&
          readyVisibleCount > 0;
        const canIsolateSingleDecoding =
          isIndependentBounded &&
          !isGroupDecodeBound &&
          !isGroupSourceBehind &&
          unreadyActiveDecodingTracks.length === 1 &&
          unreadyActiveSourceBehindTracks.length === 0 &&
          alreadyIsolatedDecodingTracks.length === 0 &&
          alreadyIsolatedSourceBehindTracks.length === 0 &&
          readyVisibleCount > 0;

        if (
          (canIsolateSingleSourceBehind || canIsolateSingleDecoding) &&
          elapsedMs >= INDEPENDENT_BOUNDED_GRACE_MS
        ) {
          if (canIsolateSingleSourceBehind) {
            unreadyActiveSourceBehindTracks[0]!.setIsolatedLagging("isolated", "source_behind");
          } else {
            unreadyActiveDecodingTracks[0]!.setIsolatedLagging("isolated", "decoding");
          }
          brokeOnIsolatedLagging = true;
          break;
        }

        if (
          this.config.stallPolicy === "degrade_stalled_panel" &&
          elapsedMs >= STALLED_PANEL_DEGRADE_THRESHOLD_MS
        ) {
          break;
        }

        if (elapsedMs >= 16) {
          hadGroupHold = true;
          if (!recordedUnderrun) {
            recordedUnderrun = true;
            this.diagnostics?.recordBufferUnderrun(laggingTopic);
            playbackPerformanceMetrics.recordPlaybackWindowUnderrun();
          }
        }
        if (!bufferingNotified && elapsedMs >= this.config.groupHoldNoticeMs) {
          bufferingNotified = true;
          onBufferingChange?.({ buffering: true, laggingTopic });
        }

        let wakeDelayMs = 50;
        if (canIsolateSingleSourceBehind || canIsolateSingleDecoding) {
          wakeDelayMs = Math.max(1, INDEPENDENT_BOUNDED_GRACE_MS - elapsedMs);
        } else if (
          isIndependentBounded &&
          !isGroupDecodeBound &&
          unreadyActiveDecodingTracks.length >= 2 &&
          elapsedMs < MULTI_CAM_DECODE_CHECK_MS
        ) {
          wakeDelayMs = Math.max(1, MULTI_CAM_DECODE_CHECK_MS - elapsedMs);
        } else if (!bufferingNotified) {
          wakeDelayMs = Math.max(1, this.config.groupHoldNoticeMs - elapsedMs);
        } else if (Number.isFinite(earliestHangWakeMs)) {
          wakeDelayMs = Math.max(1, Math.min(250, earliestHangWakeMs - nowMs));
        }

        await this.waitForTrackEventOrTimeout(wakeDelayMs, signal);
      }
    } finally {
      if (bufferingNotified) {
        onBufferingChange?.({ buffering: false });
      }
    }

    if (!isStillCurrent()) {
      return { action: "aborted" };
    }

    const commitNowMs = this.now();
    const waitElapsedMs = Math.max(0, commitNowMs - waitStartMs);
    if (!brokeOnIsolatedLagging && lastLaggingTopic != undefined && waitElapsedMs >= 16) {
      hadGroupHold = true;
      if (!recordedUnderrun) {
        recordedUnderrun = true;
        this.diagnostics?.recordBufferUnderrun(lastLaggingTopic);
        playbackPerformanceMetrics.recordPlaybackWindowUnderrun();
      }
    }
    // If the group actually held >= 16ms and >= 2 non-isolated cameras genuinely waited >= 8ms
    // (either observed at elapsedMs >= 8ms OR decoded at >= waitStartMs + 8ms before waking all-ready),
    // latch sticky groupDecodeBound & mark group decode saturation without blaming 1ms fast peers!
    if (!brokeOnIsolatedLagging && waitElapsedMs >= INDEPENDENT_BOUNDED_GRACE_MS) {
      const confirmedStalled = new Set<string>(stalledDecodingTopics);
      for (const [topic, track] of activeDecodingTracksSeen.entries()) {
        if (track.getLastDecodedAtMs() - waitStartMs >= MULTI_CAM_DECODE_CHECK_MS) {
          confirmedStalled.add(topic);
        }
      }
      if (confirmedStalled.size >= 2) {
        groupDecodeSaturated = true;
        this.groupDecodeBoundUntilMs = Math.max(
          this.groupDecodeBoundUntilMs,
          commitNowMs + GROUP_DECODE_BOUND_HYSTERESIS_MS,
        );
        for (const topic of confirmedStalled) {
          this.recentDecodeMissAtMs.set(topic, commitNowMs);
        }
      }
    }
    const holdDurationMs = hadGroupHold ? waitElapsedMs : 0;
    if (hadGroupHold && holdDurationMs > 0) {
      this.diagnostics?.recordGroupStall(holdDurationMs);
      playbackPerformanceMetrics.recordPlaybackWindowGroupStall(holdDurationMs);
    }

    // Pass real commit wall latency (max of prepare wait and prior imperative blit wall time) so
    // high-core reactive 60Hz <-> 30Hz (> 8ms / < 5ms) responds to real 8-15ms load in production!
    const reactiveCommitWallMs = brokeOnIsolatedLagging
      ? 0
      : Math.max(waitElapsedMs, this.lastImperativeFlushWallMs);
    this.lastImperativeFlushWallMs = 0;

    const commitId = this.buildAtomicCommit({
      targetTimeNs,
      untilTimeNs,
      epoch,
      nowMs: commitNowMs,
      commitWallMs: reactiveCommitWallMs,
      hadGroupHold,
      groupDecodeSaturated,
      stalledTopics,
    });

    const nextStepNs = BigInt(Math.max(1, Math.round(this.scheduler.computeMediaStepMs() * 1e6)));
    const remainingFuture = this.plannedTargetsNs.filter(
      (t) => t > targetTimeNs && t <= untilTimeNs,
    );
    let nextPlanned: bigint[];
    if (remainingFuture.length > 0) {
      nextPlanned = this.extendPlannedTargets(remainingFuture, untilTimeNs, nextStepNs);
    } else if (targetTimeNs < untilTimeNs) {
      const nextStartNs =
        targetTimeNs + nextStepNs <= untilTimeNs ? targetTimeNs + nextStepNs : untilTimeNs;
      nextPlanned = this.scheduler.planTargets(nextStartNs, untilTimeNs);
    } else {
      nextPlanned = [];
    }
    this.plannedTargetsNs = nextPlanned;
    if (nextPlanned.length > 0) {
      const nextPruningTargets = this.scheduler.planVirtualPruningTargets(nextPlanned, untilTimeNs);
      for (const track of this.tracks.values()) {
        track.setPlannedTargets(nextPlanned, nextPruningTargets);
      }
    }

    this.lastKnownTimeNs = targetTimeNs;
    return {
      action: "commit",
      commitId,
      targetTimeNs,
      effectiveSpeed: this.scheduler.getEffectiveSpeed(),
    };
  }

  // --- Internal Panel Commit Barrier & Slot Handoff API ---

  /**
   * Called synchronously by MessagePipeline right before updateState(playerState).
   * Zero-React fast path: when ALL participants for `commitId` have `mode === "imperative"`,
   * immediately schedules `#scheduleSharedFlush(commit)` on 1 rAF without waiting for React!
   */
  public onPlayerStateDispatched(commitId: number | undefined): void {
    if (this.disposed) {
      return;
    }
    if (commitId == undefined || commitId === 0) {
      this.latestDispatchedCommitId = undefined;
      return;
    }
    const commit = this.pendingCommits.get(commitId);
    if (commit == undefined || commit.settled) {
      this.latestDispatchedCommitId = undefined;
      return;
    }
    commit.dispatched = true;
    this.latestDispatchedCommitId = commitId;

    if (commit.expectedParticipants.size === 0) {
      this.flushCommit(commit);
      return;
    }

    if (commit.retainedExpectedParticipants.size === 0) {
      // Zero-React imperative fast-path: schedule 1 async shared rAF so updateState() delivers
      // ImageAnnotations / CameraInfo / didSeek synchronously via Zustand before onImperativeCommit fires!
      this.scheduleSharedFlush(commit);
      return;
    }

    if (commit.stagedCallbacks.size >= commit.retainedExpectedParticipants.size) {
      this.scheduleSharedFlush(commit);
      return;
    }

    commit.barrierTimer ??= setTimeout(() => {
      commit.barrierTimer = undefined;
      if (!commit.settled) {
        this.diagnostics?.recordBarrierTimeoutDrop();
        this.cancelCommit(commit);
      }
    }, this.config.commitStageBarrierTimeoutMs);
  }

  public getPendingCommitIdForPanel(panelId: string): number | undefined {
    const commitId = this.latestDispatchedCommitId;
    if (commitId == undefined) {
      return undefined;
    }
    const commit = this.pendingCommits.get(commitId);
    if (commit == undefined || commit.settled || !commit.dispatched) {
      return undefined;
    }
    return commit.retainedExpectedParticipants.has(panelId) ? commitId : undefined;
  }

  public isCommitSettled(commitId: number): boolean {
    const commit = this.pendingCommits.get(commitId);
    return commit == undefined || commit.settled;
  }

  /**
   * Resolves once `commitId` has either flushed on its shared rAF (`#flushCommit`) or been
   * cancelled (`#cancelCommit`). Returns an immediately resolved promise if already settled/unknown.
   */
  // Returning a resolved Promise synchronously avoids microtask/allocation overhead when already settled.
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  public awaitCommitSettled(commitId: number): Promise<void> {
    if (this.disposed || commitId <= 0) {
      return Promise.resolve();
    }
    const commit = this.pendingCommits.get(commitId);
    if (commit == undefined || commit.settled) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      commit.settledWaiters.push(resolve);
    });
  }

  public isCommitActive(commitId: number): boolean {
    const commit = this.pendingCommits.get(commitId);
    return commit != undefined && !commit.settled;
  }

  public isCommitCancelled(commitId: number): boolean {
    return this.cancelledCommitIds.has(commitId);
  }

  public claimCommitSlot(
    commitId: number,
    panelId: string,
    topic: string,
  ): TopicPresentationSlot | undefined {
    const commit = this.pendingCommits.get(commitId);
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
    this.recordPanelPresentedSeq(panelId, topic, slot);
    return slot;
  }

  public async awaitCommitRender(
    commitId: number,
    panelId: string,
    renderFn: () => void,
  ): Promise<void> {
    if (this.cancelledCommitIds.has(commitId)) {
      return;
    }
    const commit = this.pendingCommits.get(commitId);
    if (
      commit == undefined ||
      commit.settled ||
      !commit.retainedExpectedParticipants.has(panelId)
    ) {
      renderFn();
      return;
    }

    await new Promise<void>((resolve) => {
      const existing = commit.stagedCallbacks.get(panelId);
      if (existing != undefined) {
        existing.resolve();
      }
      commit.stagedCallbacks.set(panelId, { render: renderFn, resolve });

      if (commit.stagedCallbacks.size >= commit.retainedExpectedParticipants.size) {
        this.scheduleSharedFlush(commit);
      } else {
        commit.barrierTimer ??= setTimeout(() => {
          commit.barrierTimer = undefined;
          if (!commit.settled) {
            this.diagnostics?.recordBarrierTimeoutDrop();
            this.cancelCommit(commit);
          }
        }, this.config.commitStageBarrierTimeoutMs);
      }
    });
  }

  public abortParticipantCommit(panelId: string, commitId?: number): void {
    const targets =
      commitId != undefined
        ? [this.pendingCommits.get(commitId)].filter((c): c is PendingCommit => c != undefined)
        : [...this.pendingCommits.values()];

    for (const commit of targets) {
      if (commit.settled) {
        continue;
      }
      commit.expectedParticipants.delete(panelId);
      commit.retainedExpectedParticipants.delete(panelId);
      if (commit.imperativeParticipants.delete(panelId)) {
        for (const [topic, shared] of commit.sharedImperativeSlotsByTopic.entries()) {
          const idx = shared.panelIds.indexOf(panelId);
          if (idx >= 0) {
            shared.panelIds.splice(idx, 1);
          }
          if (shared.panelIds.length === 0) {
            closeSlotFrameIfPresent(shared.slot);
            commit.sharedImperativeSlotsByTopic.delete(topic);
          }
        }
      }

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
        this.flushCommit(commit);
      } else if (
        commit.dispatched &&
        commit.stagedCallbacks.size >= commit.retainedExpectedParticipants.size
      ) {
        this.scheduleSharedFlush(commit);
      }
    }
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (
      this.visibilityChangeListener != undefined &&
      typeof document !== "undefined" &&
      typeof document.removeEventListener === "function"
    ) {
      document.removeEventListener("visibilitychange", this.visibilityChangeListener);
      this.visibilityChangeListener = undefined;
    }
    this.abortActiveCoalescedRanges();
    this.clearPausedSeek();
    this.resetGroupDecodeBoundState();
    this.plannedTargetsNs = [];
    this.targetRemainderNs = 0n;
    this.cancelAllPendingCommits();
    for (const track of this.tracks.values()) {
      track.dispose();
    }
    this.decodedFrameCache.dispose();
    this.tracks.clear();
    this.topicSubscribers.clear();
    this.panelTopics.clear();
    this.participants.clear();
    this.independentImagePanels.clear();
    this.panelLastFrameSeq.clear();
    this.notifyWaiters();
  }

  // --- Internal Helpers ---

  private readonly requestCoalescedRange: CoalescedRangeRequestFn = async ({
    topic,
    start,
    end,
    coordinatorEpoch,
  }) => {
    if (
      this.disposed ||
      this.multiTopicRangeReader == undefined ||
      coordinatorEpoch !== this.epoch
    ) {
      return undefined;
    }

    return await new Promise<CoalescedRangeResult>((resolve) => {
      if (
        this.pendingCoalescedBatch != undefined &&
        this.pendingCoalescedBatch.epoch !== coordinatorEpoch
      ) {
        this.flushCoalescedRangeBatch(this.pendingCoalescedBatch);
        this.pendingCoalescedBatch = undefined;
      }
      if (this.pendingCoalescedBatch == undefined) {
        const batch: CoalescedRangeBatch = { epoch: coordinatorEpoch, waiters: [] };
        this.pendingCoalescedBatch = batch;
        queueMicrotask(() => {
          if (this.pendingCoalescedBatch === batch) {
            this.pendingCoalescedBatch = undefined;
          }
          this.flushCoalescedRangeBatch(batch);
        });
      }
      this.pendingCoalescedBatch.waiters.push({ topic, start, end, resolve });
    });
  };

  private flushCoalescedRangeBatch(batch: CoalescedRangeBatch): void {
    const reader = this.multiTopicRangeReader;
    if (
      this.disposed ||
      reader == undefined ||
      batch.epoch !== this.epoch ||
      batch.waiters.length === 0
    ) {
      for (const waiter of batch.waiters) {
        waiter.resolve(undefined);
      }
      return;
    }

    // Partition waiters into buckets whose [start, end] windows sit within 2s of each other so a
    // single camera needing a wide 20s lookback NEVER delays fast cameras with a 1s IDR lookback!
    const sorted = [...batch.waiters].sort((a, b) => compare(a.start, b.start));
    const buckets: CoalescedRangeWaiter[][] = [];
    for (const waiter of sorted) {
      const startNs = toNanoSec(waiter.start);
      const endNs = toNanoSec(waiter.end);
      let placed = false;
      for (const bucket of buckets) {
        const anchor = bucket[0]!;
        const anchorStartNs = toNanoSec(anchor.start);
        const anchorEndNs = toNanoSec(anchor.end);
        const startDiff =
          startNs >= anchorStartNs ? startNs - anchorStartNs : anchorStartNs - startNs;
        const endDiff = endNs >= anchorEndNs ? endNs - anchorEndNs : anchorEndNs - endNs;
        if (
          startDiff <= COALESCED_WINDOW_TOLERANCE_NS &&
          endDiff <= COALESCED_WINDOW_TOLERANCE_NS
        ) {
          bucket.push(waiter);
          placed = true;
          break;
        }
      }
      if (!placed) {
        buckets.push([waiter]);
      }
    }

    for (const bucketWaiters of buckets) {
      this.dispatchCoalescedRangeBucket(reader, batch.epoch, bucketWaiters);
    }
  }

  private dispatchCoalescedRangeBucket(
    reader: MultiTopicRangeReaderFn,
    batchEpoch: number,
    waiters: readonly CoalescedRangeWaiter[],
  ): void {
    const topicsSet = new Set<string>();
    let minStart = waiters[0]!.start;
    let maxEnd = waiters[0]!.end;
    for (const waiter of waiters) {
      topicsSet.add(waiter.topic);
      if (compare(waiter.start, minStart) < 0) {
        minStart = waiter.start;
      }
      if (compare(waiter.end, maxEnd) > 0) {
        maxEnd = waiter.end;
      }
    }

    void this.readCoalescedRange(reader, {
      topics: Array.from(topicsSet),
      start: minStart,
      end: maxEnd,
    })
      .then((messages) => {
        if (
          messages == undefined ||
          messages === "timeout" ||
          this.disposed ||
          batchEpoch !== this.epoch
        ) {
          for (const waiter of waiters) {
            waiter.resolve(messages === "timeout" ? "timeout" : undefined);
          }
          return;
        }
        const byTopic = new Map<string, MessageEvent[]>();
        for (const msg of messages) {
          let bucket = byTopic.get(msg.topic);
          if (bucket == undefined) {
            bucket = [];
            byTopic.set(msg.topic, bucket);
          }
          bucket.push(msg);
        }
        for (const waiter of waiters) {
          const allForTopic = byTopic.get(waiter.topic);
          if (allForTopic == undefined || allForTopic.length === 0) {
            waiter.resolve([]);
            continue;
          }
          const filtered = allForTopic.filter(
            (msg) =>
              compare(msg.receiveTime, waiter.start) >= 0 &&
              compare(msg.receiveTime, waiter.end) <= 0,
          );
          waiter.resolve(filtered);
        }
      })
      .catch(() => {
        for (const waiter of waiters) {
          waiter.resolve(undefined);
        }
      });
  }

  // Retry the entire batch on one timer. Independent track timers would split the
  // retry across event-loop turns and defeat the microtask-based coalescing.
  private async readCoalescedRange(
    reader: MultiTopicRangeReaderFn,
    range: Omit<Parameters<MultiTopicRangeReaderFn>[0], "abortSignal">,
  ): Promise<CoalescedRangeResult> {
    const metricsSeekId = playbackPerformanceMetrics.captureActiveSeek();
    const controller = new AbortController();
    this.activeCoalescedAborts.add(controller);
    try {
      for (let attempt = 0; ; attempt++) {
        const result = await readWithSeekTimeout(
          async (abortSignal) => await reader({ ...range, abortSignal }),
          controller.signal,
          LOOKBACK_RANGE_READ_TIMEOUT_MS,
        );
        if (result !== "timeout") {
          return result === "cancelled" ? undefined : result;
        }
        const retryDelay = LOOKBACK_RANGE_RETRY_DELAYS_MS[attempt];
        if (retryDelay == undefined) {
          return "timeout";
        }
        playbackPerformanceMetrics.recordVideoRangeRead(metricsSeekId, "failure");
        await delay(retryDelay);
        if (
          controller.signal.aborted ||
          reader !== this.multiTopicRangeReader ||
          !this.isActive()
        ) {
          return undefined;
        }
        playbackPerformanceMetrics.recordVideoRangeReadRetry(metricsSeekId);
      }
    } finally {
      this.activeCoalescedAborts.delete(controller);
    }
  }

  private abortActiveCoalescedRanges(): void {
    if (this.pendingCoalescedBatch != undefined) {
      const pending = this.pendingCoalescedBatch;
      this.pendingCoalescedBatch = undefined;
      for (const waiter of pending.waiters) {
        waiter.resolve(undefined);
      }
    }
    for (const controller of this.activeCoalescedAborts) {
      controller.abort();
    }
    this.activeCoalescedAborts.clear();
  }

  private syncTopicVisibility(topic: string): boolean {
    const track = this.tracks.get(topic);
    if (track == undefined) {
      if (this.excludedTopics.has(topic)) {
        this.syncSchedulerVisibleTrackCount();
      }
      return false;
    }
    const subscribers = this.topicSubscribers.get(topic);
    if (subscribers == undefined || subscribers.size === 0) {
      return track.setVisibilityAndPriority({ visible: false, priority: "hidden" });
    }
    let anyVisible = false;
    let isHero = false;
    let maxDim = 0;
    for (const panelId of subscribers) {
      const vp = this.participants.get(panelId)?.viewport ?? DEFAULT_VIEWPORT;
      if (vp.visible) {
        anyVisible = true;
        if (vp.isHero === true) {
          isHero = true;
        }
        const dim = Math.max(vp.cssWidth, vp.cssHeight);
        if (dim > maxDim) {
          maxDim = dim;
        }
      }
    }
    const priority: DecoderPriority = !anyVisible
      ? "hidden"
      : isHero
        ? "hero"
        : maxDim > 0 && maxDim < THUMBNAIL_MAX_DIMENSION_PX
          ? "thumbnail"
          : "visible";
    const changed = track.setVisibilityAndPriority({ visible: anyVisible, priority });
    this.syncSchedulerVisibleTrackCount();
    return changed;
  }

  private syncSchedulerVisibleTrackCount(): void {
    let visibleCount = 0;
    for (const track of this.tracks.values()) {
      if (track.isVisible()) {
        visibleCount++;
      }
    }
    // Script outputs can have a CompressedVideo schema but use an independent decoder.
    let independentImageCount = this.independentImagePanels.size;
    for (const topic of this.excludedTopics) {
      for (const panelId of this.topicSubscribers.get(topic) ?? []) {
        if (this.participants.get(panelId)?.viewport.visible === true) {
          independentImageCount++;
        }
      }
    }
    this.scheduler.setVisibleTrackCount(Math.max(1, visibleCount), independentImageCount);
  }

  private rebalanceDynamicRingSlots(): void {
    const trackCount = this.tracks.size;
    const configured = this.config.lookaheadSlots;
    // Lean iGPU surface cap by active camera count (<= 10 live playing / <= 5 paused for 5 cams!):
    // 1-3 -> min(configured, 3) (<= 9), 4-8 -> min(configured, 2) (<= 10-16), 9+ -> 1.
    const dynamicCap =
      trackCount <= 3 ? Math.min(configured, 3) : trackCount <= 8 ? Math.min(configured, 2) : 1;
    const perTrackGopBytes = computeSharedVideoGopCacheTrackBytes(Math.max(1, trackCount));
    this.scheduler.setLookaheadSlots(dynamicCap);
    this.syncSchedulerVisibleTrackCount();
    this.decodedFrameCache.setActiveCameraCount(Math.max(1, trackCount));
    for (const track of this.tracks.values()) {
      track.setRingMaxSlots(dynamicCap);
      track.setGopCacheMaxBytes(perTrackGopBytes);
    }
  }

  private resetGroupDecodeBoundState(): void {
    this.groupDecodeBoundUntilMs = 0;
    this.lastImperativeFlushWallMs = 0;
    this.recentDecodeMissAtMs.clear();
  }

  private resetAllTrackDegradation(): void {
    for (const track of this.tracks.values()) {
      track.resetDegradation();
    }
  }

  private demoteL3Tracks(): void {
    for (const track of this.tracks.values()) {
      if (track.getDegradationLevel() === 3) {
        track.setSaturatedFastForward("disabled");
      }
    }
  }

  private updatePerTrackDegradation(args: {
    nowMs: number;
    stalledTopics: ReadonlySet<string>;
  }): void {
    const { nowMs, stalledTopics } = args;
    const targetSpeed = this.scheduler.getTargetSpeed();
    const effectiveSpeed = this.scheduler.getEffectiveSpeed();
    const degradedByThroughput =
      this.scheduler.getDegradedReason() === "decode_throughput" &&
      effectiveSpeed < targetSpeed * 0.88;

    let anyEnteredL3 = false;
    let allVisibleHealthyOrL3 = true;
    for (const [topic, track] of this.tracks.entries()) {
      if (!track.isVisible()) {
        continue;
      }
      const prevLevel = track.getDegradationLevel();
      const hadTrackStall = stalledTopics.has(topic) || track.isIsolatedLagging();
      track.evaluateDegradationAndRecovery({
        nowMs,
        targetSpeed,
        effectiveSpeed,
        isPlaying: this.isPlaying,
        hadTrackStall,
        degradedByThroughput,
      });
      const nextLevel = track.getDegradationLevel();
      if (prevLevel < 3 && nextLevel === 3) {
        anyEnteredL3 = true;
      }
      if (hadTrackStall && nextLevel < 3) {
        allVisibleHealthyOrL3 = false;
      }
    }

    // Only reset EWMA adaptation on L3 escape at ultra-high speeds (>= 8x); at 3x-5x preserve
    // gentle synchronized EWMA effectiveSpeed!
    if (anyEnteredL3 && allVisibleHealthyOrL3 && targetSpeed >= 8) {
      this.scheduler.resetAdaptation();
    }
  }

  private createTrack(topic: string): TopicVideoTrack {
    const track = new TopicVideoTrack({
      topic,
      config: this.config,
      tracker: this.tracker,
      decodedFrameCache: this.decodedFrameCache,
      gopCacheMaxBytes: computeSharedVideoGopCacheTrackBytes(this.tracks.size + 1),
      initialCoordinatorEpoch: this.epoch,
      diagnostics: this.diagnostics,
      startTimeNs: this.startTimeNs,
      subscribeMessageRange: this.subscribeMessageRange,
      requestCoalescedRange: this.requestCoalescedRange,
      acquireKeyframeSearchLock: this.acquireKeyframeSearchLock,
      decoderFactory: this.decoderFactory,
      decodePool: this.decodePool,
      now: this.now,
      preferReceiveTime: () => {
        for (const panelId of this.topicSubscribers.get(topic) ?? []) {
          const panel = this.participants.get(panelId);
          if (panel?.viewport.visible === true && panel.preferReceiveTime?.() === true) {
            return true;
          }
        }
        return false;
      },
      onStateChange: () => {
        this.notifyWaiters();
        this.tryCommitPausedSeek();
      },
    });
    track.setPausedMode(this.isPlaying ? "playing" : "paused");
    if (this.plannedTargetsNs.length > 0) {
      track.setPlannedTargets(this.plannedTargetsNs);
    }
    this.tracks.set(topic, track);
    this.syncTopicVisibility(topic);
    return track;
  }

  private ensureTracksForSubscribers(): void {
    if (this.disposed || !this.config.enabled || !this.attachedToPlayer) {
      return;
    }
    let createdWhilePaused = false;
    for (const [topic, subscribers] of this.topicSubscribers.entries()) {
      if (subscribers.size === 0 || !this.isTopicManaged(topic) || this.tracks.has(topic)) {
        continue;
      }
      const track = this.createTrack(topic);
      if (!this.isPlaying && this.lastKnownTimeNs != undefined) {
        track.onDiscontinuity(this.epoch, "seek", this.lastKnownTimeNs);
        track.onSeekBackfill(this.epoch, this.lastKnownTimeNs, []);
        createdWhilePaused = true;
      }
    }
    this.rebalanceDynamicRingSlots();
    if (createdWhilePaused && this.lastKnownTimeNs != undefined) {
      this.pausedSeek = {
        epoch: this.epoch,
        targetTimeNs: this.lastKnownTimeNs,
        source: "late-join",
        committed: false,
      };
      this.tryCommitPausedSeek();
    }
  }

  private extendPlannedTargets(
    existing: readonly bigint[],
    untilTimeNs: bigint,
    stepNs: bigint,
  ): bigint[] {
    const targets = [...existing];
    const slotCount = this.scheduler.getLookaheadSlots();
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

  private disposeTrack(topic: string): void {
    const track = this.tracks.get(topic);
    if (track == undefined) {
      return;
    }
    this.tracks.delete(topic);
    track.dispose();
  }

  private clearPausedSeek(): void {
    clearTimeout(this.pausedSeekTimer);
    this.pausedSeekTimer = undefined;
    this.pausedSeek = undefined;
  }

  private tryCommitPausedSeek(): void {
    const seek = this.pausedSeek;
    if (this.disposed || seek?.epoch !== this.epoch || this.isPlaying || this.tracks.size === 0) {
      return;
    }

    if (seek.committed) {
      if (this.pendingCommits.size > 0) {
        return;
      }
      const hasRecovered =
        seek.recoveringTopics != undefined &&
        [...seek.recoveringTopics].some(
          (topic) => this.tracks.get(topic)?.getState() === "STREAMING_CONTINUOUS",
        );
      // Also allow Phase-2 scrub refinement commit when a track decoded a newer exact frame in its ring!
      let hasRefinedRingFrame = false;
      if (!hasRecovered) {
        for (const track of this.tracks.values()) {
          if (track.getRingSize() > 0 && track.isVisible()) {
            const evalAt = track.evaluateAtTarget(
              seek.targetTimeNs,
              this.config.skewPolicy,
              this.now(),
            );
            if (
              evalAt.ready &&
              (evalAt.status === "ready" || evalAt.status === "stale_source") &&
              evalAt.frameSeq != undefined &&
              evalAt.frameSeq !== track.getLastCommittedFrameSeq()
            ) {
              hasRefinedRingFrame = true;
              break;
            }
          }
        }
      }
      if (!hasRecovered && !hasRefinedRingFrame) {
        return;
      }
      seek.committed = false;
    }

    let recoveringTopics: Set<string> | undefined;
    const nowMs = this.now();
    let allReady = true;
    let wakeAt = Infinity;
    for (const track of this.tracks.values()) {
      const evaluation = track.evaluateAtTarget(seek.targetTimeNs, this.config.skewPolicy, nowMs);
      if (!evaluation.ready) {
        allReady = false;
        wakeAt = Math.min(wakeAt, track.getDecoderHangDeadlineMs() ?? Infinity);
      } else if (evaluation.status === "decoder_recovering") {
        (recoveringTopics ??= new Set()).add(track.topic);
      }
    }
    if (this.pausedSeek !== seek || this.pausedSeek.committed) {
      return;
    }
    clearTimeout(this.pausedSeekTimer);
    this.pausedSeekTimer = undefined;
    if (!allReady) {
      if (Number.isFinite(wakeAt)) {
        this.pausedSeekTimer = setTimeout(
          () => {
            this.tryCommitPausedSeek();
          },
          Math.max(1, wakeAt - nowMs),
        );
      }
      return;
    }

    seek.recoveringTopics = recoveringTopics;
    seek.committed = true;
    const commitId = this.buildAtomicCommit({
      targetTimeNs: seek.targetTimeNs,
      untilTimeNs: seek.targetTimeNs,
      epoch: seek.epoch,
      nowMs,
      commitWallMs: 0,
      hadGroupHold: false,
      stalledTopics: EMPTY_TOPIC_SET,
    });
    this.dispatchImmediateCommit(commitId, seek.targetTimeNs, seek.source);
  }

  private dispatchImmediateCommit(
    commitId: number,
    targetTimeNs: bigint,
    source: "seek" | "late-join" | "reveal",
  ): void {
    const commit = this.pendingCommits.get(commitId);
    if (commit == undefined) {
      return;
    }

    // Zero-React seek fast-path: if all participants are imperative, flush in 1 shared rAF!
    if (commit.retainedExpectedParticipants.size === 0) {
      commit.dispatched = true;
      this.latestDispatchedCommitId = commitId;
      this.scheduleSharedFlush(commit);
      return;
    }

    const requiresDidSeek = source === "seek";
    if (requiresDidSeek) {
      commit.dispatched = true;
      this.latestDispatchedCommitId = commitId;
    } else {
      this.onPlayerStateDispatched(commitId);
    }

    for (const panelId of [...commit.retainedExpectedParticipants]) {
      const cb = this.participants.get(panelId)?.onDirectCommit;
      if (cb != undefined) {
        try {
          cb({ commitId, targetTimeNs, requiresDidSeek });
        } catch (error) {
          log.error(`Direct seek commit callback failed for panel ${panelId}:`, error);
          this.abortParticipantCommit(panelId, commitId);
        }
      } else {
        this.abortParticipantCommit(panelId, commitId);
      }
    }
  }

  private buildAtomicCommit(args: {
    targetTimeNs: bigint;
    untilTimeNs: bigint;
    epoch: number;
    nowMs: number;
    commitWallMs: number;
    hadGroupHold: boolean;
    groupDecodeSaturated?: boolean;
    stalledTopics: ReadonlySet<string>;
  }): number {
    const {
      targetTimeNs,
      untilTimeNs,
      epoch,
      nowMs,
      commitWallMs,
      hadGroupHold,
      groupDecodeSaturated = false,
      stalledTopics,
    } = args;
    if (this.pendingCommits.size > 0) {
      this.cancelAllPendingCommits();
    }

    const commitId = ++this.nextCommitId;
    const slotsByPanel = new Map<string, Map<string, TopicPresentationSlot>>();
    const sharedImperativeSlotsByTopic = new Map<string, SharedImperativeTopicSlot>();
    const expectedParticipants = new Set<string>();
    const retainedExpectedParticipants = new Set<string>();
    const imperativeParticipants = new Set<string>();

    const panelSkews: Array<{
      panelId: string;
      topic: string;
      skewMs: number;
      causalViolation?: boolean;
      staleSource?: boolean;
      missingBeforeFirst?: boolean;
      recovering?: boolean;
      isCatchingUp?: boolean;
      lagMs?: number;
    }> = [];
    const skewMsValues: number[] = [];
    let staleCount = 0;
    let hasScrubPreview = false;
    let minMediaNs: bigint | undefined;
    let maxMediaNs: bigint | undefined;

    const recordSlotDiagnostics = (
      participantId: string,
      topic: string,
      slot: TopicPresentationSlot,
    ): void => {
      const panelId = this.participants.get(participantId)?.diagnosticsPanelId ?? participantId;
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
        if (slot.status === "ready" && slot.isScrubPreview === true) {
          hasScrubPreview = true;
        }
        panelSkews.push({
          panelId,
          topic,
          skewMs: slot.skewMs,
          causalViolation,
          staleSource: isStale,
          isCatchingUp: slot.status === "ready" ? slot.isCatchingUp : undefined,
          lagMs: slot.status === "ready" ? slot.lagMs : undefined,
        });
      } else if (slot.status === "decoder_stalled") {
        panelSkews.push({
          panelId,
          topic,
          skewMs: Number.NaN,
          isCatchingUp: slot.isCatchingUp,
          lagMs: slot.lagMs ?? slot.stallDurationMs,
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
    };

    for (const [topic, track] of this.tracks.entries()) {
      const subscriberSet = this.topicSubscribers.get(topic);
      if (subscriberSet == undefined || subscriberSet.size === 0) {
        continue;
      }

      const retainedPanelIds: string[] = [];
      const imperativePanelIds: string[] = [];
      const panelLastMap = new Map<string, number>();

      for (const panelId of subscriberSet) {
        const participant = this.participants.get(panelId);
        const mode = participant?.mode ?? "three-dee";
        // Skip hidden imperative panels (Tier 0) so we don't wake or paint offscreen/inactive Tabs.
        if (mode === "imperative" && participant?.viewport.visible === false) {
          continue;
        }
        if (mode === "imperative") {
          imperativePanelIds.push(panelId);
        } else {
          retainedPanelIds.push(panelId);
        }
        const lastSeq = this.panelLastFrameSeq.get(panelTopicKey(panelId, topic));
        if (lastSeq != undefined) {
          panelLastMap.set(panelId, lastSeq);
        }
      }

      if (retainedPanelIds.length === 0 && imperativePanelIds.length === 0) {
        continue;
      }

      const splitResult = track.commitForPanelsSplit({
        targetTimeNs,
        retainedPanelIds,
        imperativePanelIds,
        panelLastFrameSeq: panelLastMap,
        skewPolicy: this.config.skewPolicy,
        nowMs,
      });

      for (const [panelId, slot] of splitResult.retainedSlots.entries()) {
        expectedParticipants.add(panelId);
        retainedExpectedParticipants.add(panelId);
        let mapForPanel = slotsByPanel.get(panelId);
        if (mapForPanel == undefined) {
          mapForPanel = new Map();
          slotsByPanel.set(panelId, mapForPanel);
        }
        mapForPanel.set(topic, slot);
        recordSlotDiagnostics(panelId, topic, slot);
      }

      if (
        splitResult.sharedImperativeSlot != undefined &&
        splitResult.imperativePanelIds.length > 0
      ) {
        sharedImperativeSlotsByTopic.set(topic, {
          slot: splitResult.sharedImperativeSlot,
          panelIds: splitResult.imperativePanelIds,
        });
        for (const panelId of splitResult.imperativePanelIds) {
          expectedParticipants.add(panelId);
          imperativeParticipants.add(panelId);
          recordSlotDiagnostics(panelId, topic, splitResult.sharedImperativeSlot);
        }
      }
    }

    // Observe UPCOMING lookahead readiness (strictly > targetTimeNs) + hardware decode throughput.
    const nextStepNs = BigInt(Math.max(1, Math.round(this.scheduler.computeMediaStepMs() * 1e6)));
    const futurePlanned = this.plannedTargetsNs.filter((t) => t > targetTimeNs && t <= untilTimeNs);
    const upcomingTargets =
      futurePlanned.length > 0
        ? this.extendPlannedTargets(futurePlanned, untilTimeNs, nextStepNs)
        : targetTimeNs < untilTimeNs
          ? this.scheduler.planTargets(
              targetTimeNs + nextStepNs <= untilTimeNs ? targetTimeNs + nextStepNs : untilTimeNs,
              untilTimeNs,
            )
          : [];

    let minReadySlots = Number.POSITIVE_INFINITY;
    let minThroughputRatio: number | undefined;
    let hasNonIsolatedVisible = false;
    for (const track of this.tracks.values()) {
      if (track.isVisible() && !track.isIsolatedLagging()) {
        hasNonIsolatedVisible = true;
        break;
      }
    }
    if (upcomingTargets.length > 0) {
      for (const track of this.tracks.values()) {
        if (!track.isVisible()) {
          continue;
        }
        // Under "independent_bounded", a single isolated slow camera NEVER pulls down global
        // effectiveSpeed — UNLESS group-wide decode saturation is active across >= 2 cameras!
        if (!groupDecodeSaturated && hasNonIsolatedVisible && track.isIsolatedLagging()) {
          continue;
        }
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
      minReadySlots = this.scheduler.getLookaheadSlots();
    }

    this.scheduler.observeTick({
      minReadySlots,
      minThroughputRatio,
      commitWallMs,
      hadGroupHold,
      groupDecodeSaturated,
      nowMs,
    });
    this.updatePerTrackDegradation({ nowMs, stalledTopics });

    const mediaTimeSpreadMs =
      minMediaNs != undefined && maxMediaNs != undefined
        ? Number(maxMediaNs - minMediaNs) / 1e6
        : undefined;

    this.diagnostics?.recordSyncCommit({
      nowMs,
      effectiveSpeed: this.scheduler.getEffectiveSpeed(),
      degradedReason: this.scheduler.getDegradedReason(),
      mediaTimeSpreadMs,
      panelSkews,
    });
    playbackPerformanceMetrics.recordPlaybackWindowCommit({
      targetSpeed: this.scheduler.getTargetSpeed(),
      effectiveSpeed: this.scheduler.getEffectiveSpeed(),
      videoPanelCount: expectedParticipants.size,
      skewMsValues,
      staleSourceCount: staleCount,
    });

    const commit: PendingCommit = {
      commitId,
      epoch,
      targetTimeNs,
      slotsByPanel,
      sharedImperativeSlotsByTopic,
      expectedParticipants,
      retainedExpectedParticipants,
      imperativeParticipants,
      stagedCallbacks: new Map(),
      settledWaiters: [],
      dispatched: false,
      settled: false,
      flushScheduled: false,
      hasScrubPreview,
    };
    this.pendingCommits.set(commitId, commit);
    return commitId;
  }

  private scheduleSharedFlush(commit: PendingCommit): void {
    if (commit.settled || commit.flushScheduled) {
      return;
    }
    commit.flushScheduled = true;
    if (commit.barrierTimer != undefined) {
      clearTimeout(commit.barrierTimer);
      commit.barrierTimer = undefined;
    }

    const run = () => {
      this.flushCommit(commit);
    };

    if (this.isDocumentHidden()) {
      commit.flushTimer = setTimeout(run, this.config.hiddenTabCommitFallbackMs);
      return;
    }

    const raf =
      this.scheduleRaf ??
      (typeof requestAnimationFrame === "function" ? requestAnimationFrame : undefined);
    if (raf != undefined) {
      commit.flushRafId = raf(run);
      commit.flushTimer = setTimeout(run, Math.max(this.config.hiddenTabCommitFallbackMs * 2, 64));
    } else {
      queueMicrotask(run);
    }
  }

  private flushCommit(commit: PendingCommit): void {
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
        this.cancelRaf ??
        (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : undefined);
      cancel?.(commit.flushRafId);
      commit.flushRafId = undefined;
    }
    this.pendingCommits.delete(commit.commitId);
    if (this.latestDispatchedCommitId === commit.commitId) {
      this.latestDispatchedCommitId = undefined;
    }

    for (const panelSlots of commit.slotsByPanel.values()) {
      for (const slot of panelSlots.values()) {
        closeSlotFrameIfPresent(slot);
      }
    }
    commit.slotsByPanel.clear();

    // 1. Execute all imperative ("FastImagePanel") blits synchronously back-to-back with borrowed VideoFrames!
    if (commit.sharedImperativeSlotsByTopic.size > 0) {
      const flushStartMs = this.now();
      const slotsByImperativePanel = new Map<string, Map<string, TopicPresentationSlot>>();
      for (const [topic, shared] of commit.sharedImperativeSlotsByTopic.entries()) {
        for (const panelId of shared.panelIds) {
          let panelMap = slotsByImperativePanel.get(panelId);
          if (panelMap == undefined) {
            panelMap = new Map();
            slotsByImperativePanel.set(panelId, panelMap);
          }
          panelMap.set(topic, shared.slot);
        }
      }

      for (const [panelId, panelSlots] of slotsByImperativePanel.entries()) {
        const participant = this.participants.get(panelId);
        if (participant?.onImperativeCommit != undefined) {
          try {
            participant.onImperativeCommit({
              commitId: commit.commitId,
              epoch: commit.epoch,
              targetTimeNs: commit.targetTimeNs,
              isPlaying: this.isPlaying,
              slots: panelSlots,
              borrowedFrames: true,
            });
          } catch (error) {
            log.error(`Imperative panel commit failed for panel ${panelId}:`, error);
          }
        }
        for (const [topic, slot] of panelSlots.entries()) {
          this.recordPanelPresentedSeq(panelId, topic, slot);
        }
      }
      this.lastImperativeFlushWallMs = Math.max(0, this.now() - flushStartMs);
    }

    // 2. Execute all retained ("three-dee") panel draws synchronously in the EXACT same compositor frame!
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

    // 3. Deterministic borrowed VideoFrame lifecycle:
    // - Playing: close immediately right after blit -> ZERO pinned GPU surfaces across all cameras!
    // - Paused: retain at most 1 full-res frame per topic in TopicVideoTrack for synchronous Download PNG / Segmentation!
    for (const [topic, shared] of commit.sharedImperativeSlotsByTopic.entries()) {
      const slot = shared.slot;
      if ((slot.status === "ready" || slot.status === "stale_source") && slot.frame != undefined) {
        const track = this.tracks.get(topic);
        if (!this.isPlaying && !this.disposed && track != undefined) {
          track.retainPausedFrame(slot);
        } else {
          closeSlotFrameIfPresent(slot);
        }
      }
    }
    commit.sharedImperativeSlotsByTopic.clear();

    // Never report a transient Phase-1 rapid-scrub IDR preview as settled `targetTimeNs`; wait
    // until Phase-2 exact delta refinement paints!
    if (!commit.hasScrubPreview) {
      this.onPresented?.(commit.targetTimeNs);
    }
    this.resolveCommitSettledWaiters(commit);
    if (this.pausedSeek != undefined) {
      this.tryCommitPausedSeek();
    }
  }

  private cancelCommit(commit: PendingCommit): void {
    if (commit.settled) {
      return;
    }
    commit.settled = true;
    this.panelLastFrameSeq.clear();
    if (commit.dispatched) {
      for (const track of this.tracks.values()) {
        track.discardUnpresentedFrame();
      }
    } else {
      for (const slots of commit.slotsByPanel.values()) {
        for (const [topic, slot] of slots) {
          if (
            (slot.status === "ready" || slot.status === "stale_source") &&
            slot.frame != undefined
          ) {
            this.tracks.get(topic)?.discardUnpresentedFrame();
          }
        }
      }
      for (const [topic, shared] of commit.sharedImperativeSlotsByTopic.entries()) {
        const slot = shared.slot;
        if (
          (slot.status === "ready" || slot.status === "stale_source") &&
          slot.frame != undefined
        ) {
          this.tracks.get(topic)?.discardUnpresentedFrame();
        }
      }
    }
    this.cancelledCommitIds.add(commit.commitId);
    if (this.cancelledCommitIds.size > 64) {
      const oldest = this.cancelledCommitIds.values().next().value;
      if (oldest != undefined) {
        this.cancelledCommitIds.delete(oldest);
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
        this.cancelRaf ??
        (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : undefined);
      cancel?.(commit.flushRafId);
      commit.flushRafId = undefined;
    }
    this.pendingCommits.delete(commit.commitId);
    if (this.latestDispatchedCommitId === commit.commitId) {
      this.latestDispatchedCommitId = undefined;
    }

    for (const panelSlots of commit.slotsByPanel.values()) {
      for (const slot of panelSlots.values()) {
        closeSlotFrameIfPresent(slot);
      }
    }
    commit.slotsByPanel.clear();

    for (const shared of commit.sharedImperativeSlotsByTopic.values()) {
      closeSlotFrameIfPresent(shared.slot);
    }
    commit.sharedImperativeSlotsByTopic.clear();

    const staged = [...commit.stagedCallbacks.values()];
    commit.stagedCallbacks.clear();
    for (const entry of staged) {
      entry.resolve();
    }
    this.resolveCommitSettledWaiters(commit);
  }

  private resolveCommitSettledWaiters(commit: PendingCommit): void {
    const waiters = commit.settledWaiters;
    if (waiters.length === 0) {
      return;
    }
    commit.settledWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  private recordPanelPresentedSeq(
    panelId: string,
    topic: string,
    slot: TopicPresentationSlot,
  ): void {
    if (slot.status === "ready" || slot.status === "stale_source") {
      if (slot.status === "stale_source" && slot.clearDisplay) {
        this.panelLastFrameSeq.delete(panelTopicKey(panelId, topic));
      } else {
        this.panelLastFrameSeq.set(panelTopicKey(panelId, topic), slot.frameSeq);
      }
    }
  }

  private cancelAllPendingCommits(): void {
    for (const commit of [...this.pendingCommits.values()]) {
      this.cancelCommit(commit);
    }
    this.latestDispatchedCommitId = undefined;
  }

  private notifyWaiters(): void {
    if (this.waiters.size === 0) {
      return;
    }
    const pending = [...this.waiters];
    this.waiters.clear();
    for (const wake of pending) {
      wake();
    }
  }

  private async waitForTrackEventOrTimeout(timeoutMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.disposed) {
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
        this.waiters.delete(finish);
        signal.removeEventListener("abort", finish);
        if (timer != undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        resolve();
      };
      this.waiters.add(finish);
      signal.addEventListener("abort", finish, { once: true });
      timer = setTimeout(finish, Math.max(1, timeoutMs));
    });
  }
}

const EMPTY_VIDEO_MESSAGES: readonly MessageEvent<CompressedVideo>[] = [];
const EMPTY_TOPIC_SET: ReadonlySet<string> = new Set();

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
