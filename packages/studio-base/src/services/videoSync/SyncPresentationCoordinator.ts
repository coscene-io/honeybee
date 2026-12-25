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
import type { PlaybackSpeed } from "@foxglove/studio-base/players/types";
import type { PlaybackDiagnostics } from "@foxglove/studio-base/services/playbackDiagnostics";
import { playbackPerformanceMetrics } from "@foxglove/studio-base/services/playbackPerformanceTelemetry";
import type {
  DecoderPriority,
  IDecodeWorkerPool,
} from "@foxglove/studio-base/services/videoDecode";
import delay from "@foxglove/studio-base/util/delay";

import { PresentationScheduler } from "./PresentationScheduler";
import {
  TopicVideoTrack,
  type CoalescedRangeRequestFn,
  type CoalescedRangeResult,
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
  handoff?: ParticipantRegistrationOptions["handoff"];
  diagnosticsPanelId: string;
  mode: "imperative" | "three-dee";
  onImperativeCommit?: (payload: ImperativeCommitPayload) => void;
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
  private readonly scheduler: PresentationScheduler;

  private readonly tracks = new Map<string, TopicVideoTrack>();
  private readonly topicSubscribers = new Map<string, Set<string>>();
  private readonly panelTopics = new Map<string, Set<string>>();
  private readonly participants = new Map<string, PanelParticipantRecord>();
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
  /** performance.now() when playback last started; undefined while paused. */
  private playbackStartedAtMs: number | undefined;
  private lastKnownTimeNs: bigint | undefined;
  private lastSeekDiscontinuityAtMs: number | undefined;
  private pausedSeek: PausedSeekState | undefined;
  private pausedSeekTimer?: ReturnType<typeof setTimeout>;
  private plannedTargetsNs: bigint[] = [];
  private targetRemainderNs = 0n;
  private saturationConsecutiveTicks = 0;
  private saturatedFastForwardActive = false;
  private saturatedAtVisibleCount = 0;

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
    this.scheduler = new PresentationScheduler({
      lookaheadWallMs: this.config.lookaheadWallMs,
      lookaheadSlots: this.config.lookaheadSlots,
    });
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

  public isSaturatedFastForwardActive(): boolean {
    return this.saturatedFastForwardActive;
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
      this.playbackStartedAtMs = undefined;
      this.abortActiveCoalescedRanges();
      this.clearPausedSeek();
      this.cancelAllPendingCommits();
      for (const topic of [...this.tracks.keys()]) {
        this.disposeTrack(topic);
      }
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
      this.setSaturatedFastForwardAll("disabled");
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
      handoff: options?.handoff,
      diagnosticsPanelId: options?.diagnosticsPanelId ?? existing?.diagnosticsPanelId ?? panelId,
      mode: options?.mode ?? existing?.mode ?? "three-dee",
      onImperativeCommit: options?.onImperativeCommit ?? existing?.onImperativeCommit,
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

        // A stand-in needs no pixels. In particular it must not cancel a pending seek or
        // start a decoder replay just because the previous renderer is about to unmount.
        if (record.handoff === "hold") {
          continue;
        }
        if (!this.isPlaying && this.lastKnownTimeNs != undefined) {
          if (record.handoff != undefined) {
            // setTopics runs immediately before the renderer's synthetic didSeek. Let it
            // clear normally, then deliver the paused image to all replacements together.
            const epoch = this.epoch;
            queueMicrotask(() => {
              this.joinPausedHandoff(record, track, epoch);
            });
            continue;
          }
          this.presentPausedJoin(track, this.lastKnownTimeNs);
        } else if (this.isPlaying && alreadyExisted && this.lastKnownTimeNs != undefined) {
          // Codex #12 fix: ensure a late-joining panel during playback receives a fresh frame
          // immediately rather than staying blank on `unchanged: true`!
          track.ensureHydratedForLateJoin(this.lastKnownTimeNs);
        }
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
    this.plannedTargetsNs = [];
    this.targetRemainderNs = 0n;
    this.panelLastFrameSeq.clear();
    this.cancelAllPendingCommits();
    this.diagnostics?.resetSyncCommitClock();
    if (reason === "seek" || reason === "repeat" || reason === "reset-iterator") {
      this.scheduler.resetAdaptation();
      this.setSaturatedFastForwardAll("disabled");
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

  public onSpeedChange(speed: PlaybackSpeed): { needsRewind: boolean } {
    const prevSpeed = this.scheduler.getTargetSpeed();
    this.scheduler.setTargetSpeed(speed);
    this.plannedTargetsNs = [];
    this.targetRemainderNs = 0n;
    this.diagnostics?.resetSyncCommitClock();

    if (speed < 4) {
      this.setSaturatedFastForwardAll("disabled");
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

  private joinPausedHandoff(
    record: PanelParticipantRecord,
    track: TopicVideoTrack,
    epoch: number,
  ): void {
    const { panelId, handoff } = record;
    if (
      this.disposed ||
      this.isPlaying ||
      epoch !== this.epoch ||
      this.tracks.get(track.topic) !== track ||
      this.participants.get(panelId) !== record ||
      handoff == undefined ||
      handoff === "hold" ||
      handoff.ready() ||
      this.panelLastFrameSeq.has(panelTopicKey(panelId, track.topic))
    ) {
      return;
    }
    // A registration after the commit's slots were built missed that frame. Wait for its
    // owner to flush or cancel it instead of replacing the commit under the other panels.
    const pending = this.pendingCommits.values().next().value;
    if (pending != undefined) {
      void this.awaitCommitSettled(pending.commitId).then(() => {
        this.joinPausedHandoff(record, track, epoch);
      });
      return;
    }
    const targetTimeNs = this.lastKnownTimeNs;
    if (targetTimeNs == undefined || track.getState() === "SEEK_RECOVERING") {
      return;
    }
    if (this.pausedSeek?.committed === false) {
      // The pending seek will build slots for all participants. Only a brand-new track
      // that missed its backfill still needs to start reading.
      if (track.getState() === "IDLE") {
        track.onDiscontinuity(epoch, "seek", targetTimeNs);
        track.onSeekBackfill(epoch, targetTimeNs, []);
      }
      return;
    }
    this.presentPausedJoin(track, targetTimeNs);
  }

  /** A managed topic never needs a player-wide seek, even when its own seek is still pending. */
  public retryPausedTopic(topic: string): boolean {
    const track = this.tracks.get(topic);
    if (track == undefined) {
      return false;
    }
    if (
      this.isPlaying ||
      this.lastKnownTimeNs == undefined ||
      this.pendingCommits.size > 0 ||
      this.pausedSeek?.committed === false ||
      track.getState() === "SEEK_RECOVERING"
    ) {
      return true;
    }
    let waiting = false;
    for (const panelId of this.topicSubscribers.get(topic) ?? []) {
      const handoff = this.participants.get(panelId)?.handoff;
      if (handoff != undefined && handoff !== "hold" && !handoff.ready()) {
        this.panelLastFrameSeq.delete(panelTopicKey(panelId, topic));
        waiting = true;
      }
    }
    if (waiting) {
      this.presentPausedJoin(track, this.lastKnownTimeNs);
    }
    return true;
  }

  /** Reuse a retained paused frame, otherwise recover this track via warm GOP / lookback. */
  private presentPausedJoin(track: TopicVideoTrack, targetTimeNs: bigint): void {
    const pausedClone = track.clonePausedFrame();
    if (pausedClone != undefined) {
      closeVideoFrameSafe(pausedClone.frame);
      pausedClone.onFrameClosed();
    }
    this.pausedSeek = { epoch: this.epoch, targetTimeNs, source: "late-join", committed: false };
    if (pausedClone == undefined && track.getState() !== "SEEK_RECOVERING") {
      const previousFrame = track.getLastCommittedEvent();
      track.onDiscontinuity(this.epoch, "seek", targetTimeNs);
      track.onSeekBackfill(
        this.epoch,
        targetTimeNs,
        previousFrame == undefined ? [] : [previousFrame],
      );
    }
    this.tryCommitPausedSeek();
  }

  /**
   * When playback last started (`this.now()`), or undefined while paused. Set as the player
   * starts, before its next state reaches the panels (`activeData.isPlaying`).
   */
  public getPlaybackStartedAtMs(): number | undefined {
    return this.playbackStartedAtMs;
  }

  public onPlaybackStateChange(state: PlaybackSyncState): void {
    const { isPlaying, speed } = state;
    const wasPlaying = this.isPlaying;
    this.isPlaying = isPlaying;
    if (!isPlaying) {
      this.playbackStartedAtMs = undefined;
    } else if (!wasPlaying || this.playbackStartedAtMs == undefined) {
      this.playbackStartedAtMs = this.now();
    }
    if (speed !== this.scheduler.getTargetSpeed()) {
      this.scheduler.setTargetSpeed(speed);
    }
    if (isPlaying && !wasPlaying) {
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
      this.setSaturatedFastForwardAll("disabled");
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
          track.hydratePausedFrame(state.pausedAtTimeNs);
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
      this.plannedTargetsNs = [];
      this.targetRemainderNs = 0n;
      if (targetSpeed < 4) {
        this.setSaturatedFastForwardAll("disabled");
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
    for (const track of this.tracks.values()) {
      track.setPlannedTargets(planned);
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
      if (targetSpeed < 4) {
        this.setSaturatedFastForwardAll("disabled");
      }
    }

    const stepNs = BigInt(Math.max(1, Math.round(this.scheduler.computeMediaStepMs() * 1e6)));
    const preserved = this.plannedTargetsNs.filter((t) => t >= targetTimeNs && t <= untilTimeNs);
    const plannedTargets =
      preserved.length > 0 && preserved[0] === targetTimeNs
        ? this.extendPlannedTargets(preserved, untilTimeNs, stepNs)
        : this.scheduler.planTargets(targetTimeNs, untilTimeNs);
    this.plannedTargetsNs = plannedTargets;
    for (const track of this.tracks.values()) {
      track.setPlannedTargets(plannedTargets);
    }

    const waitStartMs = this.now();
    let hadGroupHold = false;
    let recordedUnderrun = false;
    let bufferingNotified = false;
    let lastLaggingTopic: string | undefined;
    const isStillCurrent = (): boolean => !this.disposed && !signal.aborted && epoch === this.epoch;

    try {
      while (isStillCurrent()) {
        const nowMs = this.now();
        let allReady = true;
        let laggingTopic: string | undefined;
        let maxStallMs = 0;
        let earliestHangWakeMs = Number.POSITIVE_INFINITY;

        for (const [topic, track] of this.tracks.entries()) {
          const evaluation = track.evaluateAtTarget(targetTimeNs, this.config.skewPolicy, nowMs);
          if (!evaluation.ready) {
            allReady = false;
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

        if (allReady) {
          break;
        }
        lastLaggingTopic = laggingTopic;

        if (
          this.config.stallPolicy === "degrade_stalled_panel" &&
          nowMs - waitStartMs >= STALLED_PANEL_DEGRADE_THRESHOLD_MS
        ) {
          break;
        }

        const elapsedMs = nowMs - waitStartMs;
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
        if (!bufferingNotified) {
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
    if (lastLaggingTopic != undefined && waitElapsedMs >= 16) {
      hadGroupHold = true;
      if (!recordedUnderrun) {
        recordedUnderrun = true;
        this.diagnostics?.recordBufferUnderrun(lastLaggingTopic);
        playbackPerformanceMetrics.recordPlaybackWindowUnderrun();
      }
    }
    const holdDurationMs = hadGroupHold ? waitElapsedMs : 0;
    if (hadGroupHold && holdDurationMs > 0) {
      this.diagnostics?.recordGroupStall(holdDurationMs);
      playbackPerformanceMetrics.recordPlaybackWindowGroupStall(holdDurationMs);
    }

    const commitId = this.buildAtomicCommit({
      targetTimeNs,
      untilTimeNs,
      epoch,
      nowMs: commitNowMs,
      commitWallMs: holdDurationMs,
      hadGroupHold,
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
      for (const track of this.tracks.values()) {
        track.setPlannedTargets(nextPlanned);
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
    this.playbackStartedAtMs = undefined;
    this.abortActiveCoalescedRanges();
    this.clearPausedSeek();
    this.plannedTargetsNs = [];
    this.targetRemainderNs = 0n;
    this.cancelAllPendingCommits();
    for (const track of this.tracks.values()) {
      track.dispose();
    }
    this.tracks.clear();
    this.topicSubscribers.clear();
    this.panelTopics.clear();
    this.participants.clear();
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

    const topicsSet = new Set<string>();
    let minStart = batch.waiters[0]!.start;
    let maxEnd = batch.waiters[0]!.end;
    for (const waiter of batch.waiters) {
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
          batch.epoch !== this.epoch
        ) {
          for (const waiter of batch.waiters) {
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
        for (const waiter of batch.waiters) {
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
        for (const waiter of batch.waiters) {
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
    return track.setVisibilityAndPriority({ visible: anyVisible, priority });
  }

  private rebalanceDynamicRingSlots(): void {
    const trackCount = this.tracks.size;
    const configured = this.config.lookaheadSlots;
    // Dynamic GPU surface cap by active camera count:
    // 1-4 -> configured (default 3), 5-12 -> min(configured, 2) (<= 24 peak), 13+ -> 1 (<= 18 peak).
    const dynamicCap =
      trackCount <= 4 ? configured : trackCount <= 12 ? Math.min(configured, 2) : 1;
    this.scheduler.setLookaheadSlots(dynamicCap);
    for (const track of this.tracks.values()) {
      track.setRingMaxSlots(dynamicCap);
    }
  }

  private setSaturatedFastForwardAll(mode: "enabled" | "disabled", visibleCount = 0): void {
    const effective = mode === "enabled" && this.config.highSpeedDecodePolicy !== "strict";
    const turnedOn = effective && !this.saturatedFastForwardActive;
    this.saturatedFastForwardActive = effective;
    if (!effective) {
      this.saturationConsecutiveTicks = 0;
      this.saturatedAtVisibleCount = 0;
    } else if (turnedOn) {
      this.saturatedAtVisibleCount = visibleCount;
      // Relieve EWMA degradation immediately when Tier-3 switches to keyframe-aligned FF so
      // 12ch 16x rebounds cleanly to targetSpeed instead of lingering at degraded speed.
      this.scheduler.resetAdaptation();
    }
    const trackMode = effective ? "enabled" : "disabled";
    for (const track of this.tracks.values()) {
      track.setSaturatedFastForward(trackMode);
    }
  }

  private updateSaturatedFastForward(args: {
    nowMs: number;
    hadGroupHold: boolean;
    minThroughputRatio: number | undefined;
  }): void {
    const { nowMs, hadGroupHold, minThroughputRatio } = args;
    const targetSpeed = this.scheduler.getTargetSpeed();
    let visibleCount = 0;
    let anyBFrames = false;
    for (const track of this.tracks.values()) {
      if (track.isVisible()) {
        visibleCount++;
        if (track.hasBFrames()) {
          anyBFrames = true;
        }
      }
    }

    if (
      this.config.highSpeedDecodePolicy === "strict" ||
      !this.isPlaying ||
      targetSpeed < 4 ||
      visibleCount < 2
    ) {
      if (this.saturatedFastForwardActive) {
        this.setSaturatedFastForwardAll("disabled");
      }
      return;
    }

    // Hysteresis latch: once Tier-3 proved this (speed, visibleCount) regime exceeds HW decode
    // capacity, stay latched (no flip-flop oscillation!) until speed slows, playback pauses,
    // a seek occurs, or visible camera count drops below the saturated count.
    if (this.saturatedFastForwardActive) {
      if (visibleCount < this.saturatedAtVisibleCount) {
        this.setSaturatedFastForwardAll("disabled");
      }
      return;
    }

    let totalRequiredFps = 0;
    let totalMeasuredFps = 0;
    let measuredTrackCount = 0;
    for (const track of this.tracks.values()) {
      if (!track.isVisible()) {
        continue;
      }
      const sourceHz = track.getEstimatedFrequencyHz() ?? 30;
      totalRequiredFps += sourceHz * targetSpeed;
      const measured = track.getMeasuredDecodeFps(nowMs);
      if (measured != undefined && Number.isFinite(measured) && measured > 0) {
        totalMeasuredFps += measured;
        measuredTrackCount++;
      }
    }

    const degradedByThroughput =
      this.scheduler.getDegradedReason() === "decode_throughput" &&
      this.scheduler.getEffectiveSpeed() < targetSpeed * 0.88;
    const aggregateBudgetExceeded =
      measuredTrackCount >= 2 && totalMeasuredFps > 0 && totalRequiredFps > 1.5 * totalMeasuredFps;
    const throughputUnsustainable =
      minThroughputRatio == undefined || minThroughputRatio < targetSpeed * 0.88;

    // On B-frame streams, the 2-frame DPB reorder buffer keeps inflight >= 2 across idle rAF
    // gaps, biasing `getMeasuredDecodeFps()` downward toward commit cadence. Only latch Tier-3
    // on B-frame streams when actual EWMA throughput is degraded!
    if (
      degradedByThroughput ||
      (!anyBFrames && hadGroupHold && aggregateBudgetExceeded && throughputUnsustainable)
    ) {
      this.saturationConsecutiveTicks++;
      if (this.saturationConsecutiveTicks >= 2) {
        this.setSaturatedFastForwardAll("enabled", visibleCount);
      }
    } else if (!hadGroupHold && !aggregateBudgetExceeded) {
      this.saturationConsecutiveTicks = 0;
    }
  }

  private createTrack(topic: string): TopicVideoTrack {
    const track = new TopicVideoTrack({
      topic,
      config: this.config,
      tracker: this.tracker,
      initialCoordinatorEpoch: this.epoch,
      diagnostics: this.diagnostics,
      startTimeNs: this.startTimeNs,
      subscribeMessageRange: this.subscribeMessageRange,
      requestCoalescedRange: this.requestCoalescedRange,
      acquireKeyframeSearchLock: this.acquireKeyframeSearchLock,
      decoderFactory: this.decoderFactory,
      decodePool: this.decodePool,
      now: this.now,
      onStateChange: () => {
        this.notifyWaiters();
        this.tryCommitPausedSeek();
      },
    });
    if (this.plannedTargetsNs.length > 0) {
      track.setPlannedTargets(this.plannedTargetsNs);
    }
    track.setSaturatedFastForward(this.saturatedFastForwardActive ? "enabled" : "disabled");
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
    });
    const commit = this.pendingCommits.get(commitId);
    if (commit == undefined) {
      return;
    }

    // Zero-React paused seek fast-path: if all participants are imperative, flush in 1 shared rAF!
    if (commit.retainedExpectedParticipants.size === 0) {
      commit.dispatched = true;
      this.latestDispatchedCommitId = commitId;
      this.scheduleSharedFlush(commit);
      return;
    }

    const requiresDidSeek = seek.source === "seek";
    if (requiresDidSeek) {
      commit.dispatched = true;
      this.latestDispatchedCommitId = commitId;
    } else {
      this.onPlayerStateDispatched(commitId);
    }

    for (const panelId of [...commit.retainedExpectedParticipants]) {
      if (seek.source === "late-join") {
        this.restorePausedHandoff(commit, panelId);
      }
      const cb = this.participants.get(panelId)?.onDirectCommit;
      if (cb != undefined) {
        try {
          cb({ commitId, targetTimeNs: seek.targetTimeNs, requiresDidSeek });
        } catch (error) {
          log.error(`Direct seek commit callback failed for panel ${panelId}:`, error);
          this.abortParticipantCommit(panelId, commitId);
        }
      } else {
        this.abortParticipantCommit(panelId, commitId);
      }
    }
  }

  // Mounting the segmentation adapter between a seek and its backfill can start two
  // lookbacks in the same epoch. The later one can leave the decoder waiting for a keyframe
  // even though the fast renderer already painted and retained the correct paused picture.
  private restorePausedHandoff(commit: PendingCommit, panelId: string): void {
    const handoff = this.participants.get(panelId)?.handoff;
    if (handoff == undefined || handoff === "hold" || handoff.ready()) {
      return;
    }
    const slots = commit.slotsByPanel.get(panelId);
    if (slots == undefined) {
      return;
    }
    for (const [topic, slot] of slots) {
      if (slot.status !== "waiting_keyframe") {
        continue;
      }
      const track = this.tracks.get(topic);
      const frameSeq = track?.getLastCommittedFrameSeq();
      const receiveTimeNs = track?.getLastCommittedReceiveTimeNs();
      if (
        track == undefined ||
        frameSeq == undefined ||
        receiveTimeNs == undefined ||
        this.panelLastFrameSeq.get(panelTopicKey(panelId, topic)) === frameSeq
      ) {
        continue;
      }
      const skewMs = Number(commit.targetTimeNs - receiveTimeNs) / 1e6;
      if (skewMs < 0 || skewMs > track.getEffectiveMaxSkewMs()) {
        continue;
      }
      const paused = track.clonePausedFrame();
      if (paused == undefined) {
        continue;
      }
      // A seek or refinement can change the committed frame. Never relabel an older clone.
      if (paused.event !== track.getLastCommittedEvent()) {
        closeVideoFrameSafe(paused.frame);
        paused.onFrameClosed();
        continue;
      }
      slots.set(topic, {
        ...paused,
        status: "ready",
        unchanged: false,
        frameSeq,
        receiveTimeNs,
        mediaTimeNs: toNanoSec(paused.event.message.timestamp),
        skewMs,
      });
    }
  }

  private buildAtomicCommit(args: {
    targetTimeNs: bigint;
    untilTimeNs: bigint;
    epoch: number;
    nowMs: number;
    commitWallMs: number;
    hadGroupHold: boolean;
  }): number {
    const { targetTimeNs, untilTimeNs, epoch, nowMs, commitWallMs, hadGroupHold } = args;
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
    }> = [];
    const skewMsValues: number[] = [];
    let staleCount = 0;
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
    if (upcomingTargets.length > 0) {
      for (const track of this.tracks.values()) {
        if (!track.isVisible()) {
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
      nowMs,
    });
    this.updateSaturatedFastForward({ nowMs, hadGroupHold, minThroughputRatio });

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

    // Close any unclaimed retained ("three-dee") VideoFrames so leaked GPU surfaces are impossible.
    for (const panelSlots of commit.slotsByPanel.values()) {
      for (const slot of panelSlots.values()) {
        closeSlotFrameIfPresent(slot);
      }
    }
    commit.slotsByPanel.clear();

    // 1. Execute all imperative ("FastImagePanel") blits synchronously back-to-back with borrowed VideoFrames!
    if (commit.sharedImperativeSlotsByTopic.size > 0) {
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

    this.onPresented?.(commit.targetTimeNs);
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
