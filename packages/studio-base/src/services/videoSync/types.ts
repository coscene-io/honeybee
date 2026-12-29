// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { Time } from "@foxglove/rostime";
import type { MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import type {
  SubmitStreamChunksArgs,
  WorkerImageDecoder,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/WorkerImageDecoder";
import type { PlaybackSpeed } from "@foxglove/studio-base/players/types";

export type SubscribeMessageRangeFn = (args: {
  topic: string;
  timeRange?: { start: Time; end: Time };
  onNewRangeIterator: (batchIterator: AsyncIterable<readonly MessageEvent[]>) => Promise<void>;
}) => (() => void) | undefined;

export type MultiTopicRangeReaderFn = (args: {
  topics: readonly string[];
  start: Time;
  end: Time;
  abortSignal: AbortSignal;
}) => Promise<MessageEvent[] | undefined>;

export type AcquireKeyframeSearchLockFn = () => () => void;

export type SkewPolicy = "mark_stale" | "clear_on_stale";
export type StallPolicy = "independent_bounded" | "hold_group" | "degrade_stalled_panel";
export type HighSpeedDecodePolicy = "adaptive" | "strict";
/**
 * Per-track 4-level adaptive decode degradation ladder (isolated per camera, with mandatory
 * GOP-boundary auto-recovery so no camera ever locks permanently to keyframes):
 * - 0: Full exact decode (strict policy).
 * - 1: Lossless pre-decode pruning (Tier-1a disposable drop + Tier-1b dead GOP-tail skip).
 * - 2: Per-track sub-GOP cadence / tail pruning (preserves intra-GOP non-keyframe motion).
 * - 3: Temporary per-track keyframe-aligned fast-forward with mandatory periodic probe recovery.
 */
export type TrackDegradationLevel = 0 | 1 | 2 | 3;

export type ParticipantViewportState = Readonly<{
  /** False when offscreen (IntersectionObserver), inactive Tab (TabVisibilityContext), 0x0 collapsed, or document hidden. */
  visible: boolean;
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  isHero?: boolean;
}>;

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

export type ImperativeCommitPayload = Readonly<{
  commitId: number;
  epoch: number;
  targetTimeNs: bigint;
  isPlaying: boolean;
  slots: ReadonlyMap<string, TopicPresentationSlot>;
  /**
   * True: slot.frame is BORROWED synchronously for onImperativeCommit; participant MUST NOT call frame.close().
   * Coordinator closes borrowed frames immediately after all imperative callbacks return when isPlaying===true
   * (0 .clone() across multi-panel sharing, 0 pinned HW surfaces during playback).
   */
  borrowedFrames: true;
}>;

export type ParticipantRegistrationOptions = {
  /** Default "three-dee" (100% backward-compatible for Tier-3 / 3D panels & existing tests). */
  mode?: "imperative" | "three-dee";
  /** The panel to report diagnostics under. Default: the participant id. */
  diagnosticsPanelId?: string;
  onImperativeCommit?: (payload: ImperativeCommitPayload) => void;
  onPausedFrameReady?: () => void;
  /** Frame editors address recorded frames by receive time, including reordered B-frames. */
  preferReceiveTime?: () => boolean;
  onDirectCommit?: (meta: DirectCommitMeta) => void;
  initialViewport?: ParticipantViewportState;
};

export type PausedFrameCloneResult = {
  frame: VideoFrame;
  event: MessageEvent<CompressedVideo>;
  onFrameClosed: () => void;
};

export type FullResSnapshotResult = {
  frame: VideoFrame;
  event?: MessageEvent<CompressedVideo>;
  onFrameClosed?: () => void;
};

export type SyncCoordinatorConfig = {
  enabled: boolean;
  /** Number of pre-decoded presentation slots kept in each track's DecodedSlotRing (clamped 1..4). */
  lookaheadSlots: number;
  /** Target wall-clock lookahead horizon in ms (multiplied by effectiveSpeed, clamped 150..1500ms). */
  lookaheadWallMs: number;
  /** Max chunks in flight to a single worker decoder before backpressure pauses submission. */
  maxInflightChunks: number;
  /** Max non-video + video messages held in IterablePlayer's lookahead queue. */
  maxLookaheadMsgs: number;
  /** Max estimated bytes held in IterablePlayer's lookahead queue. */
  maxLookaheadBytes: number;
  /** Base tolerance for (T_present - frame.receiveTime) before marking a source gap stale. */
  baseMaxSkewMs: number;
  /** Threshold above which a stale source escalates to "stream ended / no signal". */
  sourceEndedThresholdMs: number;
  /** Duration of Group Hold before emitting a non-blocking BUFFERING notice. */
  groupHoldNoticeMs: number;
  /** Duration with 0 decoder progress while chunks are in flight before isolating/recreating decoder. */
  hardDecoderHangMs: number;
  /** Bounded staging timeout after PlayerState dispatch before flushing staged peers. */
  commitStageBarrierTimeoutMs: number;
  /** Fallback flush interval when document.visibilityState === "hidden" (rAF throttled). */
  hiddenTabCommitFallbackMs: number;
  stallPolicy: StallPolicy;
  skewPolicy: SkewPolicy;
  highSpeedDecodePolicy?: HighSpeedDecodePolicy;
  h264HardwareAcceleration?: HardwareAcceleration;
};

export const DEFAULT_SYNC_COORDINATOR_CONFIG: Readonly<SyncCoordinatorConfig> = Object.freeze({
  enabled: true,
  lookaheadSlots: 3,
  lookaheadWallMs: 250,
  maxInflightChunks: 16,
  maxLookaheadMsgs: 20_000,
  maxLookaheadBytes: 64 * 1024 * 1024,
  baseMaxSkewMs: 100,
  sourceEndedThresholdMs: 2_000,
  groupHoldNoticeMs: 250,
  hardDecoderHangMs: 2_500,
  commitStageBarrierTimeoutMs: 50,
  hiddenTabCommitFallbackMs: 32,
  stallPolicy: "hold_group",
  skewPolicy: "mark_stale",
});

export type LookaheadConfig = Readonly<{
  maxSlots: number;
  maxWallAheadMs: number;
  maxInflightChunks: number;
  maxLookaheadMsgs: number;
  maxLookaheadBytes: number;
  targetCommitIntervalMs: number;
  effectiveSpeed: number;
}>;

export type TopicPresentationSlot =
  | {
      status: "ready";
      frame?: VideoFrame;
      /**
       * Optional GPU-downscaled paused micro-ring preview ImageBitmap (<= 640px wide).
       * BORROWED during `onImperativeCommit` when `borrowedFrames: true` — consumer MUST NOT close it!
       * When `frame == undefined && previewBitmap != undefined`, render stretched to `logicalWidth x logicalHeight`.
       */
      previewBitmap?: ImageBitmap;
      /** Full logical image width (e.g. 1920) when presenting a downscaled `previewBitmap`. */
      logicalWidth?: number;
      /** Full logical image height (e.g. 1080) when presenting a downscaled `previewBitmap`. */
      logicalHeight?: number;
      unchanged?: boolean;
      frameSeq: number;
      event: MessageEvent<CompressedVideo>;
      receiveTimeNs: bigint;
      mediaTimeNs: bigint;
      skewMs: number;
      /** True while a single slow camera is catching up asynchronously under independent_bounded. */
      isCatchingUp?: boolean;
      /** Current causal lag behind target presentation time in ms when catching up. */
      lagMs?: number;
      /** Exact target selected by presentation time when decode order differs. */
      reorderedTargetNs?: bigint;
      /** True for transient Phase-1 rapid-scrub IDR previews awaiting Phase-2 exact refinement. */
      isScrubPreview?: boolean;
      onFrameClosed?: () => void;
    }
  | {
      status: "stale_source";
      frame?: VideoFrame;
      /**
       * Optional GPU-downscaled paused micro-ring preview ImageBitmap (<= 640px wide).
       * BORROWED during `onImperativeCommit` when `borrowedFrames: true` — consumer MUST NOT close it!
       */
      previewBitmap?: ImageBitmap;
      /** Full logical image width (e.g. 1920) when presenting a downscaled `previewBitmap`. */
      logicalWidth?: number;
      /** Full logical image height (e.g. 1080) when presenting a downscaled `previewBitmap`. */
      logicalHeight?: number;
      unchanged?: boolean;
      frameSeq: number;
      event: MessageEvent<CompressedVideo>;
      receiveTimeNs: bigint;
      mediaTimeNs: bigint;
      skewMs: number;
      reason: "source_gap" | "after_last_frame";
      streamEnded: boolean;
      clearDisplay: boolean;
      isCatchingUp?: boolean;
      lagMs?: number;
      onFrameClosed?: () => void;
    }
  | { status: "no_frame_before_t" }
  | { status: "waiting_keyframe" }
  | { status: "decoder_recovering"; reason?: string }
  | {
      status: "decoder_stalled";
      lastCommittedReceiveTimeNs?: bigint;
      stallDurationMs: number;
      isCatchingUp?: boolean;
      lagMs?: number;
    }
  | { status: "error"; error: string };

export type TrackRuntimeState =
  | "IDLE"
  | "SEEK_RECOVERING"
  | "STREAMING_CONTINUOUS"
  | "ERROR_RECOVERING"
  | "HANG_RESETTING"
  | "DISPOSED";

export type DiscontinuityReason = "seek" | "reset-iterator" | "repeat" | "close" | "pause-rewind";

export type PlaybackSyncState = {
  isPlaying: boolean;
  speed: PlaybackSpeed;
  /** Target already accepted by the player at the time of a stop. */
  pausedAtTimeNs?: bigint;
};

export interface PlaybackSyncBridge {
  isActive(): boolean;
  getEpoch?(): number;
  getManagedVideoTopics(): ReadonlySet<string>;
  getLookaheadConfig(): LookaheadConfig;
  setExcludedTopics?(topics: ReadonlySet<string>): void;
  setMultiTopicRangeReader?(reader: MultiTopicRangeReaderFn | undefined): void;
  onDiscontinuity(reason: DiscontinuityReason, targetTimeNs?: bigint): number;
  onSeekBackfill(
    epoch: number,
    targetTimeNs: bigint,
    videoMessages: readonly MessageEvent<CompressedVideo>[],
  ): void;
  onSpeedChange(speed: PlaybackSpeed): { needsRewind: boolean };
  onPlaybackStateChange(state: PlaybackSyncState): void;
  /**
   * Attempt an instant O(1) zero-decode seek directly from DecodedFrameCache / warm track state.
   * Returns `true` when all visible tracks hit and committed atomically, allowing IterablePlayer
   * to bypass destructive iterator teardown.
   */
  tryInstantSeek?(targetTime: Time): boolean;
  /**
   * Attempt a 1-delta warm intra-GOP forward step directly from main-thread cached compressed
   * messages in `(prevCurrentTime, targetTime]` (0 decoder resets, 0 backfill worker RPCs).
   * Returns `true` iff every visible track accepted the step atomically; `false` with zero mutation.
   */
  tryWarmForwardStep?(
    targetTime: Time,
    deltaVideoMessages: readonly MessageEvent<CompressedVideo>[],
  ): boolean;
  /** Toggle paused interactive caching mode (enables GOP burst caching; purges L1 on resume). */
  setPausedMode?(paused: boolean): void;
  /** Flush any pending rapid-scrub delta refinement or B-frame drain to exact target frame. */
  flushExactPausedFrame?(): Promise<void>;
  /**
   * Select the next planned presentation target time `T_k` aligned with the tracks' retained
   * lookahead schedule so wall-clock jitter never lands on a non-retained intermediate P-frame.
   */
  planNextTarget(args: {
    fromTimeNs: bigint;
    untilTimeNs: bigint;
    elapsedWallMs: number;
    targetSpeed: PlaybackSpeed;
  }): bigint;
  pushLookaheadMessages(args: {
    epoch: number;
    videoMessages: readonly MessageEvent<CompressedVideo>[];
    sourceWatermarkNs: bigint;
    sourceExhausted: boolean;
  }): void;
  preparePresentation(args: {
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
  >;
}

/** Minimal streaming decoder interface so TopicVideoTrack is cleanly testable with mock workers. */
export interface StreamVideoDecoderAdapter {
  initStreamPort(port: MessagePort): Promise<void>;
  submitStreamChunks(args: SubmitStreamChunksArgs): Promise<void>;
  resetStream(epoch: number): Promise<void>;
  recreateDecoder(epoch: number): Promise<void>;
  terminate(): void;
}

export type StreamVideoDecoderFactory = () => StreamVideoDecoderAdapter | WorkerImageDecoder;

export class LiveVideoFrameTracker {
  #current = 0;
  #max = 0;
  readonly #onChange?: (current: number, max: number) => void;

  public constructor(onChange?: (current: number, max: number) => void) {
    this.#onChange = onChange;
  }

  public getCurrent(): number {
    return this.#current;
  }

  public getMax(): number {
    return this.#max;
  }

  public acquired(): void {
    this.#current++;
    if (this.#current > this.#max) {
      this.#max = this.#current;
    }
    this.#onChange?.(this.#current, this.#max);
  }

  public closed(): void {
    this.#current = Math.max(0, this.#current - 1);
    this.#onChange?.(this.#current, this.#max);
  }
}

export function closeVideoFrameSafe(frame: VideoFrame | undefined): void {
  if (frame == undefined) {
    return;
  }
  try {
    frame.close();
  } catch {
    // Ignore double-close errors from already-closed VideoFrames.
  }
}
