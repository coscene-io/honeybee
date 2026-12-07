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
    }
  | {
      type: "progress";
      epoch: number;
      lastCompletedFrameSeq: number;
      decodeQueueSize: number;
      droppedSinceLast: number;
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
  getStats(): { hwActive: number; hwCap: number; swActive: number };
}

export interface TopicDecoderSession {
  readonly topic: string;
  readonly topicId: number;
  submitBatch(args: {
    epoch: number;
    items: readonly SubmitSlabItem[];
    hwAccel: HardwareAcceleration;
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
   * Optional worker-local GOP replay (e.g. after codec reclamation) without re-transferring bytes.
   */
  replayGop?(args: {
    epoch: number;
    targetReceiveTimeNs: bigint;
    hwAccel: HardwareAcceleration;
  }): void;
  flushDiagnostics(): void;
  close(): void;
}

export interface IDecodeWorkerPool {
  readonly broker: IHardwareDecoderBroker;
  openSession(topic: string, onEvent: (ev: TopicDecoderEvent) => void): TopicDecoderSession;
  dispose(): void;
}
