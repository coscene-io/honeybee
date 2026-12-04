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

export type AcquireKeyframeSearchLockFn = () => () => void;

export type SkewPolicy = "mark_stale" | "clear_on_stale";
export type StallPolicy = "hold_group" | "degrade_stalled_panel";

export type SyncCoordinatorConfig = {
  enabled: boolean;
  /** Number of pre-decoded presentation slots kept in each track's DecodedSlotRing (clamped 2..4). */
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
      unchanged?: boolean;
      frameSeq: number;
      event: MessageEvent<CompressedVideo>;
      receiveTimeNs: bigint;
      mediaTimeNs: bigint;
      skewMs: number;
      onFrameClosed?: () => void;
    }
  | {
      status: "stale_source";
      frame?: VideoFrame;
      unchanged?: boolean;
      frameSeq: number;
      event: MessageEvent<CompressedVideo>;
      receiveTimeNs: bigint;
      mediaTimeNs: bigint;
      skewMs: number;
      reason: "source_gap" | "after_last_frame";
      streamEnded: boolean;
      clearDisplay: boolean;
      onFrameClosed?: () => void;
    }
  | { status: "no_frame_before_t" }
  | { status: "waiting_keyframe" }
  | { status: "decoder_recovering"; reason?: string }
  | { status: "decoder_stalled"; lastCommittedReceiveTimeNs?: bigint; stallDurationMs: number }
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
  getManagedVideoTopics(): ReadonlySet<string>;
  getLookaheadConfig(): LookaheadConfig;
  setExcludedTopics?(topics: ReadonlySet<string>): void;
  onDiscontinuity(reason: DiscontinuityReason, targetTimeNs?: bigint): number;
  onSeekBackfill(
    epoch: number,
    targetTimeNs: bigint,
    videoMessages: readonly MessageEvent<CompressedVideo>[],
  ): void;
  onSpeedChange(speed: PlaybackSpeed): { needsRewind: boolean };
  onPlaybackStateChange(state: PlaybackSyncState): void;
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
