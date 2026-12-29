// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

export type DecoderPriority = "hero" | "visible" | "thumbnail" | "hidden";

export type VideoDiagnosticFindingKind =
  | "bFrame"
  | "order"
  | "regression"
  | "gap"
  | "empty"
  | "annexB"
  | "malformed"
  | "parameters"
  | "decodeError";

export type TopicDiagnosticsFinding = {
  kind: VideoDiagnosticFindingKind;
  key?: string;
  start: bigint;
  end: bigint;
  duration?: number;
  detail?: string;
  clock?: "imageClock" | "recordClock";
  open?: boolean;
  resetDecoder?: boolean;
};

export type SubmitSlabItem = {
  frameSeq: number;
  receiveTimeNs: bigint;
  /** Optional media/publish timestamp; omit when the input packet lacks a valid integer timestamp. */
  publishTimeNs?: bigint;
  format: "h264" | "h265";
  data: Uint8Array;
  /** NalFlags bitmask if pre-scanned by caller, else 0 (worker scans in-place). */
  nalFlags: number;
  retainOutput: boolean;
  /** Monotonic IDR counter for intra-GOP forward seek tracking. */
  gopId: number;
};

export type TopicDiagnosticsDelta = {
  topic: string;
  format: "h264" | "h265";
  coverage: Array<{ start: bigint; end: bigint }>;
  sawKey: boolean;
  reorder?: boolean;
  bFrameTimes?: Array<{ log: bigint; media?: bigint; bFrame: boolean | undefined }>;
  findings?: TopicDiagnosticsFinding[];
  recentGap?: { duration: number; clock: "imageClock" | "recordClock" };
  longestGap?: { duration: number; clock: "imageClock" | "recordClock" };
};

/**
 * Off-surface CPU RAM pixel buffer captured via `VideoFrame.copyTo()` inside a worker or
 * cache layer so decoded frames can be reconstructed pixel-identically without pinning
 * scarce WebCodecs hardware decoder surfaces.
 */
export type RawDecodedFramePlanes = Readonly<{
  buffer: Uint8Array;
  format: VideoPixelFormat;
  codedWidth: number;
  codedHeight: number;
  displayWidth: number;
  displayHeight: number;
  timestamp: number;
  duration?: number;
  layout: readonly PlaneLayout[];
  colorSpace?: VideoColorSpaceInit;
}>;

export type TopicDecoderEvent =
  | {
      type: "decoded-frame";
      epoch: number;
      frameSeq: number;
      receiveTimeNs: bigint;
      originalTimestampNs: bigint;
      frame: VideoFrame;
      submittedAtMs: number;
      decodedAtMs: number;
      decodeQueueSize: number;
      lastCompletedFrameSeq: number;
      droppedSinceLast: number;
      /** Pure worker-side decoder busy time accumulated for this output batch in ms. */
      workerBusyMs?: number;
      /** Pure decoder wall latency for this frame from `decode()` to `output` in ms. */
      pureDecodeMs?: number;
    }
  | {
      type: "cached-frame-planes";
      epoch: number;
      frameSeq: number;
      receiveTimeNs: bigint;
      originalTimestampNs: bigint;
      isKeyframe: boolean;
      planes: RawDecodedFramePlanes;
    }
  | {
      type: "cached-frame-bitmap";
      epoch: number;
      frameSeq: number;
      receiveTimeNs: bigint;
      originalTimestampNs: bigint;
      isKeyframe: boolean;
      bitmap: ImageBitmap;
      logicalWidth: number;
      logicalHeight: number;
      byteSize: number;
    }
  | {
      type: "replay-gop-miss";
      epoch: number;
      targetReceiveTimeNs: bigint;
    }
  | {
      type: "progress";
      epoch: number;
      lastCompletedFrameSeq: number;
      decodeQueueSize: number;
      droppedSinceLast: number;
      /** Pure worker-side decoder busy time accumulated for this progress batch in ms. */
      workerBusyMs?: number;
    }
  | {
      type: "diagnostics-delta";
      delta: TopicDiagnosticsDelta;
    }
  | {
      type: "decoder-error" | "out-of-order" | "codec-reclaimed";
      epoch: number;
      frameSeq: number;
      message: string;
    };

export interface IHardwareDecoderBroker {
  /**
   * Request a WebCodecs `HardwareAcceleration` hint for a topic while enforcing the
   * platform HW decoder cap (default 12 macOS, 8 Win/Linux; auto-decrements on QuotaExceededError).
   */
  acquireHint(
    topic: string,
    format: "h264" | "h265",
    priority: DecoderPriority,
    userOverride?: HardwareAcceleration,
  ): HardwareAcceleration;
  updatePriority(topic: string, priority: DecoderPriority): void;
  /** Decrements HW cap and returns the fallback acceleration hint ("prefer-software" for H.264). */
  reportQuotaExceeded(topic: string): HardwareAcceleration;
  /** Keep the selected backend for the lifetime of the submitted decoder. */
  markSubmitted(topic: string): void;
  /** Return a completion callback to invoke once the worker has actually closed the decoder. */
  beginClose(topic: string): () => void;
  /**
   * Release an active H.264 HW lease immediately when a Tier-0 hidden/scrolled-out panel closes
   * its underlying decoder, allowing visible software-assigned cameras to promote cleanly to HW.
   */
  releaseHardwareLease?(topic: string): boolean;
  /**
   * Report sustained severe throughput collapse on an HW-leased track (silent Windows
   * MediaFoundation SW fallback) so the broker decrements `hwCap` and avoids oversubscribing DXVA.
   */
  reportThroughputCollapse?(topic: string): boolean;
  /**
   * Read-only check whether a previously software-assigned H.264 topic is eligible for
   * immediate promotion to an available HW decoder slot.
   */
  canPromoteToHardware?(topic: string): boolean;
  /**
   * Attempt to promote a previously software-assigned H.264 topic back to hardware acceleration
   * when an HW slot becomes available. Returns the promoted hint or undefined if unavailable.
   */
  tryPromoteToHardware?(topic: string): HardwareAcceleration | undefined;
  /** Monotonic counter incremented whenever an HW slot is released (for O(1) GOP-boundary checks). */
  getHwSlotReleaseGeneration?(): number;
  getStats(): { hwActive: number; hwCap: number; swActive: number };
}

export interface TopicDecoderSession {
  readonly topic: string;
  readonly topicId: number;
  submitBatch(args: {
    epoch: number;
    items: readonly SubmitSlabItem[];
    hwAccel: HardwareAcceleration;
    /** Override `VideoDecoderConfig.optimizeForLatency` (false for continuous >= 2x non-B-frame playback). */
    optimizeForLatency?: boolean;
    /** Copy frames in this batch off-surface into paused micro-ring (bounded by `cacheCopyMinReceiveTimeNs`). */
    cacheAllInGop?: boolean;
    /** Lower bound timestamp for `cacheAllInGop` micro-ring capture (skips early GOP prefix frames). */
    cacheCopyMinReceiveTimeNs?: bigint;
    /** Non-blockingly capture retained outputs into paused micro-ring. */
    cacheRetainedFrames?: boolean;
    /** Preferred GPU-downscaled width for paused micro-ring ImageBitmap capture (default 640px). */
    cacheResizeWidth?: number;
    /** Immediately flush B-frame reorder DPB at end of batch (paused exact seek; skips 60ms idle wait). */
    flushBFrames?: boolean;
  }): void;
  resetStream(epoch: number): void;
  recreateDecoder(epoch: number, hwAccel: HardwareAcceleration): void;
  /**
   * Re-decode a single full-resolution frame (e.g. Download PNG / Segmentation) from the
   * worker-side GOP slab ring without disturbing the live streaming decoder's DPB frontier.
   */
  decodeSnapshot(
    epoch: number,
    targetReceiveTimeNs: bigint,
    match?: "exact",
  ): Promise<VideoFrame | undefined>;
  /**
   * Worker-local GOP replay from the worker's compressed GOP ring without re-transferring bytes.
   */
  replayGop?(args: {
    epoch: number;
    targetReceiveTimeNs: bigint;
    hwAccel: HardwareAcceleration;
    /** Override `VideoDecoderConfig.optimizeForLatency` (default true for paused seek/step). */
    optimizeForLatency?: boolean;
    /** Frame sequence number expected by caller for the target frame output. */
    targetFrameSeq?: number;
    /** When true, materialize paused micro-ring entries for decoded frames >= `cacheCopyMinReceiveTimeNs`. */
    retainAllInGop?: boolean;
    /** Lower bound timestamp for `retainAllInGop` micro-ring capture (skips early GOP prefix frames). */
    cacheCopyMinReceiveTimeNs?: bigint;
    /** Preferred GPU-downscaled width for paused micro-ring ImageBitmap capture (default 640px). */
    cacheResizeWidth?: number;
    /** Optional upper bound timestamp when burst-caching beyond `targetReceiveTimeNs` inside the GOP. */
    burstEndReceiveTimeNs?: bigint;
    /** Minimum expected prefix chunk count up to `targetReceiveTimeNs` (misses if worker GOP dropped disposable frames). */
    expectedPrefixCount?: number;
    /** Immediately flush B-frame DPB on paused seek instead of waiting 60ms. */
    flushBFrames?: boolean;
  }): void;
  flushDiagnostics(): void;
  close(): void;
}

export interface IDecodeWorkerPool {
  readonly broker: IHardwareDecoderBroker;
  openSession(topic: string, onEvent: (ev: TopicDecoderEvent) => void): TopicDecoderSession;
  dispose(): void;
}
