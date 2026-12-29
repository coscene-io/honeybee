// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";

import {
  H264,
  H265,
  type QueuedVideoFrame,
  type StreamChunkCallbacks,
  VideoPlayer,
} from "@foxglove/den/video";
import Logger from "@foxglove/log";
import { isLessThan, Time, toMicroSec, toNanoSec } from "@foxglove/rostime";
import type { RawImage } from "@foxglove/schemas";

import type { CompressedVideo } from "./ImageTypes";
import { decodeCompressedImageToBitmap, decodeRawImage, type RawImageOptions } from "./decodeImage";
import type { Image as RosImage } from "../../ros";

const log = Logger.getLogger(__filename);

const MAX_POOLED_RAW_BUFFERS = 1;
const RAW_SCRATCH_IDLE_MS = 5_000;
const freeRawPixelBuffers: Uint8ClampedArray<ArrayBuffer>[] = [];
let rawScratchIdleTimer: ReturnType<typeof setTimeout> | undefined;

function cancelRawScratchIdleRelease(): void {
  if (rawScratchIdleTimer != undefined) {
    clearTimeout(rawScratchIdleTimer);
    rawScratchIdleTimer = undefined;
  }
}

function scheduleRawScratchIdleRelease(): void {
  cancelRawScratchIdleRelease();
  if (freeRawPixelBuffers.length === 0) {
    return;
  }
  rawScratchIdleTimer = setTimeout(() => {
    rawScratchIdleTimer = undefined;
    freeRawPixelBuffers.length = 0;
  }, RAW_SCRATCH_IDLE_MS);
  const timerWithUnref = rawScratchIdleTimer as unknown as { unref?: () => void };
  if (typeof timerWithUnref.unref === "function") {
    timerWithUnref.unref();
  }
}

function acquireScratchRawPixels(byteLength: number): Uint8ClampedArray<ArrayBuffer> {
  cancelRawScratchIdleRelease();
  for (let i = 0; i < freeRawPixelBuffers.length; i++) {
    const candidate = freeRawPixelBuffers[i]!;
    if (candidate.byteLength >= byteLength && candidate.byteLength <= byteLength * 4) {
      freeRawPixelBuffers.splice(i, 1);
      return candidate;
    }
  }
  if (freeRawPixelBuffers.length > 0) {
    freeRawPixelBuffers.pop();
  }
  return new Uint8ClampedArray(new ArrayBuffer(byteLength));
}

function releaseScratchRawPixels(buffer: Uint8ClampedArray<ArrayBuffer>): void {
  if (freeRawPixelBuffers.length < MAX_POOLED_RAW_BUFFERS) {
    freeRawPixelBuffers.push(buffer);
    scheduleRawScratchIdleRelease();
  }
}

async function decodeCompressedImageWorker(
  data: Uint8Array,
  format: string,
  resizeWidth?: number,
): Promise<ImageBitmap> {
  const bitmap = await decodeCompressedImageToBitmap(
    {
      data,
      format,
      timestamp: { sec: 0, nsec: 0 },
      frame_id: "",
    },
    resizeWidth,
  );
  return Comlink.transfer(bitmap, [bitmap]);
}

async function decodeRawImageWorker(
  image: RosImage | RawImage,
  options: Partial<RawImageOptions>,
): Promise<ImageData> {
  const result = new ImageData(image.width, image.height);
  decodeRawImage(image, options, result.data);
  return Comlink.transfer(result, [result.data.buffer]);
}

async function decodeRawImageToBitmapWorker(
  image: RosImage | RawImage,
  options: Partial<RawImageOptions>,
): Promise<ImageBitmap | ImageData> {
  const { width, height } = image;
  const byteLength = width * height * 4;
  if (typeof createImageBitmap === "function" && typeof ImageData === "function") {
    const scratch = acquireScratchRawPixels(byteLength);
    try {
      const view = scratch.byteLength === byteLength ? scratch : scratch.subarray(0, byteLength);
      decodeRawImage(image, options, view);
      const imageData = new ImageData(view, width, height);
      const bitmap = await createImageBitmap(imageData);
      return Comlink.transfer(bitmap, [bitmap]);
    } finally {
      releaseScratchRawPixels(scratch);
    }
  }
  return await decodeRawImageWorker(image, options);
}

let videoPlayer: VideoPlayer | undefined;
let initPromise: Promise<void> | undefined;
/** Track the last decoded frame's timestamp to detect out-of-order frames */
let lastDecodeTime: Time = { sec: 0, nsec: 0 };
let activeBatchAbort: (() => void) | undefined;
let streamBaseTimestampMicros: number | undefined;
let lastQueuedTimestampMicros: number | undefined;
let pendingTargetFrame: PendingTargetFrame | undefined;
let streamPort: MessagePort | undefined;
let streamEpoch = 0;
let streamResetGeneration = 0;
let lastStreamFrameSeq = -1;
let streamErrorReportedInSubmit = false;
let streamListenersAttachedPlayer: VideoPlayer | undefined;
let streamSubmitChain: Promise<void> = Promise.resolve();

export type VideoFrameMetadata = {
  type: "key" | "delta";
  mayNeedRewrite: boolean;
};

export type DecodeVideoFrameInput = {
  frame: CompressedVideo;
  receiveTime: bigint;
  frameInfo?: VideoFrameMetadata;
};

export type DecodeVideoFramesArgs = {
  frames: readonly DecodeVideoFrameInput[];
  requestId: number;
  targetFrameTimeoutMs: number;
  anyFrameTimeoutMs?: number;
  retainLateTarget?: boolean;
  h264HardwareAcceleration?: HardwareAcceleration;
};

export type DecodeVideoFramesResult =
  | {
      type: "TargetFrame" | "IntermediateFrame";
      requestId: number;
      frame: VideoFrame;
      originalTimestamp: bigint;
      receiveTime: bigint;
      batchIndex?: number;
    }
  | {
      type: "Timeout" | "Aborted" | "FrameOutOfOrder";
      requestId: number;
    };

export type AwaitTargetFrameArgs = {
  requestId: number;
  timeoutMs: number;
};

export type AwaitTargetFrameResult =
  | {
      type: "TargetFrame";
      requestId: number;
      frame: VideoFrame;
      originalTimestamp: bigint;
      receiveTime: bigint;
      batchIndex?: number;
    }
  | { type: "Aborted"; requestId: number };

export type StreamVideoChunkInput = {
  frame: CompressedVideo;
  receiveTimeNs: bigint;
  frameSeq: number;
  retainOutput: boolean;
  frameInfo?: VideoFrameMetadata;
};

export type SubmitStreamChunksArgs = {
  epoch: number;
  chunks: readonly StreamVideoChunkInput[];
  h264HardwareAcceleration?: HardwareAcceleration;
};

export type WorkerStreamOutMessage =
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
    }
  | {
      type: "progress";
      epoch: number;
      lastCompletedFrameSeq: number;
      decodeQueueSize: number;
    }
  | {
      type: "decoder-error" | "out-of-order" | "codec-reclaimed";
      epoch: number;
      frameSeq: number;
      message: string;
    };

type DecodedVideoFrameResult = {
  frame: VideoFrame;
  originalTimestamp: bigint;
  receiveTime: bigint;
  batchIndex: number;
};

type PendingTargetFrame = {
  requestId: number;
  originalTimestamp: bigint;
  receiveTime: bigint;
  retainedFrame?: DecodedVideoFrameResult;
  resolve?: (result: AwaitTargetFrameResult) => void;
  cleanup?: () => void;
};

type DecodeBatchState = {
  aborted: boolean;
  finished: boolean;
};

type StreamChunkMeta = {
  epoch: number;
  resetGeneration: number;
  frameSeq: number;
  receiveTimeNs: bigint;
  originalTimestampNs: bigint;
  submittedAtMs: number;
};

function isCodecReclaimedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error != undefined &&
    "name" in error &&
    (error as { name?: unknown }).name === "QuotaExceededError"
  );
}

function wasStreamErrorReportedInSubmit(): boolean {
  return streamErrorReportedInSubmit;
}

const STREAM_CHUNK_CALLBACKS: StreamChunkCallbacks<StreamChunkMeta> = {
  onOutput: ({ frame: decodedFrame, metadata, decodeQueueSize }) => {
    if (
      metadata.epoch !== streamEpoch ||
      metadata.resetGeneration !== streamResetGeneration ||
      streamPort == undefined
    ) {
      decodedFrame.close();
      return;
    }
    postStreamMessage(
      {
        type: "decoded-frame",
        epoch: metadata.epoch,
        frameSeq: metadata.frameSeq,
        receiveTimeNs: metadata.receiveTimeNs,
        originalTimestampNs: metadata.originalTimestampNs,
        frame: decodedFrame,
        submittedAtMs: metadata.submittedAtMs,
        decodedAtMs: performance.now(),
        decodeQueueSize,
      },
      [decodedFrame],
    );
  },
  onProgress: ({ metadata, decodeQueueSize }) => {
    if (
      metadata.epoch !== streamEpoch ||
      metadata.resetGeneration !== streamResetGeneration ||
      streamPort == undefined
    ) {
      return;
    }
    postStreamMessage({
      type: "progress",
      epoch: metadata.epoch,
      lastCompletedFrameSeq: metadata.frameSeq,
      decodeQueueSize,
    });
  },
};

function getVideoPlayer(): VideoPlayer {
  videoPlayer ??= new VideoPlayer();
  return videoPlayer;
}

function postStreamMessage(message: WorkerStreamOutMessage, transfer?: Transferable[]): void {
  if (streamPort == undefined) {
    if (message.type === "decoded-frame") {
      message.frame.close();
    }
    return;
  }
  if (transfer != undefined && transfer.length > 0) {
    streamPort.postMessage(message, transfer);
  } else {
    streamPort.postMessage(message);
  }
}

function handleStreamDecoderError(error: Error): void {
  // Legacy batch path (or retained late-target wait) attaches its own error listener while active.
  if (activeBatchAbort != undefined || pendingTargetFrame != undefined || streamPort == undefined) {
    return;
  }
  log.error(error);
  streamErrorReportedInSubmit = true;
  streamResetGeneration++;
  const epoch = streamEpoch;
  const frameSeq = lastStreamFrameSeq;
  initPromise = undefined;
  lastDecodeTime = { sec: 0, nsec: 0 };
  streamBaseTimestampMicros = undefined;
  videoPlayer?.resetStream();
  postStreamMessage({
    type: "decoder-error",
    epoch,
    frameSeq,
    message: error.message,
  });
}

function handleStreamCodecReclaimed(error: Error): void {
  if (activeBatchAbort != undefined || pendingTargetFrame != undefined || streamPort == undefined) {
    return;
  }
  log.warn(`Hardware video codec reclaimed: ${error.message}`);
  streamErrorReportedInSubmit = true;
  streamResetGeneration++;
  const epoch = streamEpoch;
  const frameSeq = lastStreamFrameSeq;
  initPromise = undefined;
  lastDecodeTime = { sec: 0, nsec: 0 };
  streamBaseTimestampMicros = undefined;
  videoPlayer?.recreateDecoder({ preserveConfig: true });
  postStreamMessage({
    type: "codec-reclaimed",
    epoch,
    frameSeq,
    message: error.message,
  });
}

function ensureStreamListeners(player: VideoPlayer): void {
  if (streamListenersAttachedPlayer === player) {
    return;
  }
  streamListenersAttachedPlayer?.off("error", handleStreamDecoderError);
  streamListenersAttachedPlayer?.off("codecReclaimed", handleStreamCodecReclaimed);
  player.on("error", handleStreamDecoderError);
  player.on("codecReclaimed", handleStreamCodecReclaimed);
  streamListenersAttachedPlayer = player;
}

function countSharedBuffers(
  entries: readonly { frame: CompressedVideo }[],
): Map<ArrayBufferLike, number> {
  const counts = new Map<ArrayBufferLike, number>();
  for (const entry of entries) {
    const buffer = entry.frame.data.buffer;
    counts.set(buffer, (counts.get(buffer) ?? 0) + 1);
  }
  return counts;
}

function isSoleOwnedFullArrayBuffer(
  data: Uint8Array,
  bufferCounts: ReadonlyMap<ArrayBufferLike, number>,
): boolean {
  return (
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength &&
    bufferCounts.get(data.buffer) === 1
  );
}

/**
 * Reset the video player when we detect out-of-order frames (e.g., seek backwards, or a GOP replay
 * on seek that starts before the last decoded frame). Keep the current decoder config so deltas in
 * the replayed GOP don't arrive while the decoder is cold-starting.
 */
function resetVideoPlayerForDisorder(): void {
  log.info("Received out-of-order frame, resetting video decoder");
  videoPlayer?.resetForSeek();
  initPromise = undefined;
  lastDecodeTime = { sec: 0, nsec: 0 };
  streamBaseTimestampMicros = undefined;
}

function closeDecodedVideoFrameResult(result: DecodedVideoFrameResult | undefined): void {
  result?.frame.close();
}

function abortPendingTargetFrame(): void {
  const pending = pendingTargetFrame;
  if (pending == undefined) {
    return;
  }
  pendingTargetFrame = undefined;
  pending.cleanup?.();
  closeDecodedVideoFrameResult(pending.retainedFrame);
  pending.resolve?.({ type: "Aborted", requestId: pending.requestId });
}

function completePendingTargetFrame(requestId: number): void {
  const pending = pendingTargetFrame;
  if (pending?.requestId !== requestId) {
    return;
  }
  pendingTargetFrame = undefined;
  pending.cleanup?.();
  closeDecodedVideoFrameResult(pending.retainedFrame);
}

function retainOrResolveTargetFrame(
  requestId: number,
  decodedFrame: DecodedVideoFrameResult,
  options: { isTarget: boolean },
): boolean {
  const pending = pendingTargetFrame;
  if (
    !options.isTarget ||
    pending?.requestId !== requestId ||
    pending.originalTimestamp !== decodedFrame.originalTimestamp ||
    pending.receiveTime !== decodedFrame.receiveTime
  ) {
    return false;
  }

  if (pending.resolve != undefined) {
    pendingTargetFrame = undefined;
    pending.cleanup?.();
    pending.resolve(
      Comlink.transfer({ type: "TargetFrame", requestId, ...decodedFrame }, [decodedFrame.frame]),
    );
  } else {
    closeDecodedVideoFrameResult(pending.retainedFrame);
    pending.retainedFrame = decodedFrame;
  }
  return true;
}

async function ensureInitialized(
  player: VideoPlayer,
  frame: CompressedVideo,
  chunkType: "key" | "delta",
  h264HardwareAcceleration?: HardwareAcceleration,
): Promise<boolean> {
  if (player.isInitialized()) {
    return true;
  }

  if (initPromise != undefined) {
    await initPromise;
    return player.isInitialized();
  }

  const decoderConfig = getDecoderConfig(frame);
  if (!decoderConfig || chunkType !== "key") {
    return false;
  }

  // Keep HEVC on "prefer-hardware"; allow optional A/B override for H.264.
  const initOptions =
    frame.format === "h264" && h264HardwareAcceleration != undefined
      ? { hardwareAcceleration: h264HardwareAcceleration }
      : undefined;

  initPromise = (
    initOptions != undefined ? player.init(decoderConfig, initOptions) : player.init(decoderConfig)
  ).finally(() => {
    initPromise = undefined;
  });
  await initPromise;
  return player.isInitialized();
}

async function decodeVideoFrames(args: DecodeVideoFramesArgs): Promise<DecodeVideoFramesResult> {
  const { frames, requestId, targetFrameTimeoutMs, anyFrameTimeoutMs, h264HardwareAcceleration } =
    args;
  if (activeBatchAbort != undefined) {
    throw new Error("Cannot decode a new video batch while another batch is in progress");
  }
  if (frames.length === 0) {
    throw new Error("Cannot decode an empty video batch");
  }
  if (anyFrameTimeoutMs != undefined && anyFrameTimeoutMs < targetFrameTimeoutMs) {
    throw new Error("anyFrameTimeoutMs must be greater than or equal to targetFrameTimeoutMs");
  }
  abortPendingTargetFrame();

  const batchState: DecodeBatchState = { aborted: false, finished: false };
  const drainAbortController = new AbortController();
  let finishBatch: ((result: DecodeVideoFramesResult) => void) | undefined;
  const abortThisBatch = () => {
    batchState.aborted = true;
    drainAbortController.abort();
    videoPlayer?.resetForSeek();
    streamBaseTimestampMicros = undefined;
    abortPendingTargetFrame();
    finishBatch?.({ type: "Aborted", requestId });
  };
  activeBatchAbort = abortThisBatch;

  try {
    const player = getVideoPlayer();
    player.discardQueuedFramesExcept();
    const bufferCounts = countSharedBuffers(frames);
    const queuedFrames: Array<
      QueuedVideoFrame<{
        originalTimestamp: bigint;
        receiveTime: bigint;
        batchIndex: number;
        isTarget: boolean;
      }>
    > = [];
    let previousBatchFrameTime: Time | undefined;

    for (let batchIndex = 0; batchIndex < frames.length; batchIndex++) {
      const entry = frames[batchIndex]!;
      if (isBatchAborted(batchState)) {
        return { type: "Aborted", requestId };
      }

      const frame = entry.frame;
      if (
        previousBatchFrameTime != undefined &&
        isLessThan(frame.timestamp, previousBatchFrameTime)
      ) {
        resetVideoPlayerForDisorder();
        return { type: "FrameOutOfOrder", requestId };
      }
      previousBatchFrameTime = frame.timestamp;

      // Detect out-of-order frames (e.g., from seek backwards or GOP replay).
      if (isLessThan(frame.timestamp, lastDecodeTime)) {
        resetVideoPlayerForDisorder();
        return { type: "FrameOutOfOrder", requestId };
      }
      lastDecodeTime = frame.timestamp;

      const frameInfo = entry.frameInfo ?? getVideoFrameInfo(frame);
      if (frameInfo == undefined) {
        continue;
      }

      if (!player.isInitialized()) {
        const initialized = await ensureInitialized(
          player,
          frame,
          frameInfo.type,
          h264HardwareAcceleration,
        );
        if (isBatchAborted(batchState)) {
          return { type: "Aborted", requestId };
        }
        if (!initialized) {
          continue;
        }
      }

      const frameTimestampMicros = toMicroSec(frame.timestamp);
      streamBaseTimestampMicros ??= frameTimestampMicros - (lastQueuedTimestampMicros ?? -1) - 1;
      let timestampMicros = Math.trunc(frameTimestampMicros - streamBaseTimestampMicros);
      if (timestampMicros < 0) {
        resetVideoPlayerForDisorder();
        return { type: "FrameOutOfOrder", requestId };
      }

      if (lastQueuedTimestampMicros != undefined && timestampMicros <= lastQueuedTimestampMicros) {
        timestampMicros = lastQueuedTimestampMicros + 1;
      }
      lastQueuedTimestampMicros = timestampMicros;

      const rewritten =
        frame.format === "h264" && frameInfo.mayNeedRewrite
          ? H264.RewriteForLowLatencyDecoding(frame.data)
          : undefined;
      const frameData = rewritten ?? frame.data;
      const transferable =
        rewritten != undefined || isSoleOwnedFullArrayBuffer(frame.data, bufferCounts);

      queuedFrames.push({
        data: frameData,
        timestampMicros,
        type: frameInfo.type,
        transferable,
        metadata: {
          originalTimestamp: toNanoSec(frame.timestamp),
          receiveTime: entry.receiveTime,
          batchIndex,
          isTarget: false,
        },
      });
    }

    if (queuedFrames.length === 0) {
      // No target was submitted, so there cannot be a late frame to await. Report a terminal
      // abort instead of a timeout so callers may retry this target after decoder recovery.
      return { type: "Aborted", requestId };
    }

    queuedFrames[queuedFrames.length - 1]!.metadata.isTarget = true;
    const targetOriginalTimestamp =
      queuedFrames[queuedFrames.length - 1]!.metadata.originalTimestamp;
    const targetReceiveTime = queuedFrames[queuedFrames.length - 1]!.metadata.receiveTime;
    pendingTargetFrame = {
      requestId,
      originalTimestamp: targetOriginalTimestamp,
      receiveTime: targetReceiveTime,
    };
    let latestFrame:
      | {
          frame: VideoFrame;
          originalTimestamp: bigint;
          receiveTime: bigint;
          batchIndex: number;
        }
      | undefined;
    let targetDecoded = false;
    let targetTimedOut = false;
    let targetTimer: ReturnType<typeof setTimeout> | undefined;
    let anyFrameTimer: ReturnType<typeof setTimeout> | undefined;

    const closeLatestFrame = () => {
      latestFrame?.frame.close();
      latestFrame = undefined;
    };

    const clearTimers = () => {
      if (targetTimer != undefined) {
        clearTimeout(targetTimer);
        targetTimer = undefined;
      }
      if (anyFrameTimer != undefined) {
        clearTimeout(anyFrameTimer);
        anyFrameTimer = undefined;
      }
    };

    let finish!: (result: DecodeVideoFramesResult) => void;
    const resultPromise = new Promise<DecodeVideoFramesResult>((resolve) => {
      finish = (resultToResolve) => {
        if (batchState.finished) {
          closeDecodeResultFrame(resultToResolve);
          return;
        }
        batchState.finished = true;
        clearTimers();
        drainAbortController.abort();
        finishBatch = undefined;
        if (
          resultToResolve.type !== "TargetFrame" &&
          resultToResolve.type !== "IntermediateFrame"
        ) {
          closeLatestFrame();
        } else if (latestFrame?.frame === resultToResolve.frame) {
          latestFrame = undefined;
        }
        resolve(resultToResolve);
      };
    });
    finishBatch = (result) => {
      finish(result);
    };

    const handleDecodedFrame = (decodedFrame: {
      frame: VideoFrame;
      metadata: {
        originalTimestamp: bigint;
        receiveTime: bigint;
        batchIndex: number;
        isTarget: boolean;
      };
    }) => {
      if (batchState.finished || batchState.aborted) {
        if (
          args.retainLateTarget !== true ||
          !retainOrResolveTargetFrame(
            requestId,
            {
              frame: decodedFrame.frame,
              ...decodedFrame.metadata,
            },
            { isTarget: decodedFrame.metadata.isTarget },
          )
        ) {
          decodedFrame.frame.close();
        }
        return;
      }

      const isTarget = decodedFrame.metadata.isTarget;
      if (targetDecoded && !isTarget) {
        decodedFrame.frame.close();
        return;
      }

      closeLatestFrame();
      latestFrame = { frame: decodedFrame.frame, ...decodedFrame.metadata };
      targetDecoded = isTarget;

      if (isTarget) {
        // Complete immediately once the target frame arrives rather than waiting on queue drain.
        completePendingTargetFrame(requestId);
        finish({ type: "TargetFrame", requestId, ...latestFrame });
      } else if (targetTimedOut) {
        finish({ type: "IntermediateFrame", requestId, ...latestFrame });
      }
    };

    const handleDecoderError = (error: Error): void => {
      if (pendingTargetFrame?.requestId !== requestId) {
        return;
      }

      log.error(error);
      batchState.aborted = true;
      drainAbortController.abort();
      // queueFrames() can settle before WebCodecs reports its terminal error. Reset the local
      // continuity state as well as aborting the one possible late-target waiter. This is also
      // safe while queueFrames() is unwinding; VideoPlayer's reset is idempotent for the batch.
      player.resetForSeek();
      initPromise = undefined;
      lastDecodeTime = { sec: 0, nsec: 0 };
      streamBaseTimestampMicros = undefined;
      abortPendingTargetFrame();
      if (!batchState.finished) {
        finish({ type: "Aborted", requestId });
      }
    };
    player.on("error", handleDecoderError);
    player.on("codecReclaimed", handleDecoderError);
    pendingTargetFrame.cleanup = () => {
      player.off("error", handleDecoderError);
      player.off("codecReclaimed", handleDecoderError);
    };

    // Anchor submission deadlines BEFORE awaiting queueFrames() so a stalled decode queue
    // cannot hang indefinitely before timers even start. Soft timeouts never reset the decoder.
    const maxTimeoutMs = anyFrameTimeoutMs ?? targetFrameTimeoutMs;
    const drainDeadlineMs = performance.now() + maxTimeoutMs;

    targetTimer = setTimeout(() => {
      targetTimer = undefined;
      targetTimedOut = true;
      if (latestFrame != undefined) {
        finish({ type: "IntermediateFrame", requestId, ...latestFrame });
      } else if (anyFrameTimer == undefined) {
        finish({ type: "Timeout", requestId });
      }
    }, targetFrameTimeoutMs);

    if (anyFrameTimeoutMs != undefined) {
      anyFrameTimer = setTimeout(() => {
        anyFrameTimer = undefined;
        if (latestFrame != undefined) {
          finish({ type: "IntermediateFrame", requestId, ...latestFrame });
        } else {
          finish({ type: "Timeout", requestId });
        }
      }, anyFrameTimeoutMs);
    }

    const queuePromise = player
      .queueFrames(queuedFrames, handleDecodedFrame, {
        deadlineMs: drainDeadlineMs,
        signal: drainAbortController.signal,
      })
      .catch((err: unknown) => {
        if (!batchState.aborted && !batchState.finished) {
          log.error(err);
          abortPendingTargetFrame();
          // The target was not retained after a decoder failure. A Timeout would incorrectly
          // advertise an awaitable late target and cause synchronized callers to consume it.
          finish({ type: "Aborted", requestId });
        }
      });

    const result = await resultPromise;
    void queuePromise;

    const retainLateTarget =
      args.retainLateTarget === true &&
      (result.type === "IntermediateFrame" || result.type === "Timeout");
    if (!retainLateTarget) {
      abortPendingTargetFrame();
    }
    player.discardQueuedFramesExcept(
      retainLateTarget ? queuedFrames[queuedFrames.length - 1]!.timestampMicros : undefined,
    );

    if (result.type === "TargetFrame" || result.type === "IntermediateFrame") {
      return Comlink.transfer(result, [result.frame]);
    }
    return result;
  } finally {
    if (activeBatchAbort === abortThisBatch) {
      activeBatchAbort = undefined;
    }
  }
}

function initStreamPort(port: MessagePort): void {
  if (streamPort != undefined && streamPort !== port) {
    streamPort.close();
  }
  streamPort = port;
  ensureStreamListeners(getVideoPlayer());
}

async function submitStreamChunks(args: SubmitStreamChunksArgs): Promise<void> {
  if (args.chunks.length === 0 || args.epoch < streamEpoch) {
    return;
  }

  const enqueuedResetGeneration = streamResetGeneration;
  const run = streamSubmitChain.then(async () => {
    await submitStreamChunksSerialized(args, enqueuedResetGeneration);
  });
  streamSubmitChain = run.catch((error: unknown) => {
    log.error(error);
  });
  await run;
}

async function submitStreamChunksSerialized(
  args: SubmitStreamChunksArgs,
  enqueuedResetGeneration: number,
): Promise<void> {
  const { epoch, chunks, h264HardwareAcceleration } = args;
  if (epoch < streamEpoch || enqueuedResetGeneration !== streamResetGeneration) {
    return;
  }
  if (epoch > streamEpoch) {
    streamEpoch = epoch;
  }

  const player = getVideoPlayer();
  ensureStreamListeners(player);
  const bufferCounts = countSharedBuffers(chunks);

  for (const chunk of chunks) {
    if (epoch !== streamEpoch || enqueuedResetGeneration !== streamResetGeneration) {
      return;
    }

    const frame = chunk.frame;
    if (isLessThan(frame.timestamp, lastDecodeTime)) {
      resetStream(epoch);
      postStreamMessage({
        type: "out-of-order",
        epoch,
        frameSeq: chunk.frameSeq,
        message: "Received out-of-order video frame timestamp",
      });
      return;
    }
    lastDecodeTime = frame.timestamp;

    const frameInfo = chunk.frameInfo ?? getVideoFrameInfo(frame);
    if (frameInfo == undefined) {
      continue;
    }

    if (!player.isInitialized()) {
      const initialized = await ensureInitialized(
        player,
        frame,
        frameInfo.type,
        h264HardwareAcceleration,
      );
      if (epoch !== streamEpoch || enqueuedResetGeneration !== streamResetGeneration) {
        return;
      }
      if (!initialized) {
        continue;
      }
    }

    const frameTimestampMicros = toMicroSec(frame.timestamp);
    streamBaseTimestampMicros ??= frameTimestampMicros - (lastQueuedTimestampMicros ?? -1) - 1;
    let timestampMicros = Math.trunc(frameTimestampMicros - streamBaseTimestampMicros);
    if (timestampMicros < 0) {
      resetStream(epoch);
      postStreamMessage({
        type: "out-of-order",
        epoch,
        frameSeq: chunk.frameSeq,
        message: "Video frame timestamp preceded stream base",
      });
      return;
    }

    if (lastQueuedTimestampMicros != undefined && timestampMicros <= lastQueuedTimestampMicros) {
      timestampMicros = lastQueuedTimestampMicros + 1;
    }
    lastQueuedTimestampMicros = timestampMicros;

    const rewritten =
      frame.format === "h264" && frameInfo.mayNeedRewrite
        ? H264.RewriteForLowLatencyDecoding(frame.data)
        : undefined;
    const frameData = rewritten ?? frame.data;
    const transferable =
      rewritten != undefined || isSoleOwnedFullArrayBuffer(frame.data, bufferCounts);

    const submittedAtMs = performance.now();
    lastStreamFrameSeq = chunk.frameSeq;

    const chunkMeta: StreamChunkMeta = {
      epoch,
      resetGeneration: enqueuedResetGeneration,
      frameSeq: chunk.frameSeq,
      receiveTimeNs: chunk.receiveTimeNs,
      originalTimestampNs: toNanoSec(frame.timestamp),
      submittedAtMs,
    };

    streamErrorReportedInSubmit = false;
    try {
      player.submitStreamChunk(
        {
          data: frameData,
          timestampMicros,
          type: frameInfo.type,
          retainOutput: chunk.retainOutput,
          transferable,
          metadata: chunkMeta,
        },
        STREAM_CHUNK_CALLBACKS,
      );
    } catch (error: unknown) {
      if (
        wasStreamErrorReportedInSubmit() ||
        epoch !== streamEpoch ||
        enqueuedResetGeneration !== streamResetGeneration
      ) {
        return;
      }
      streamResetGeneration++;
      initPromise = undefined;
      lastDecodeTime = { sec: 0, nsec: 0 };
      streamBaseTimestampMicros = undefined;
      const isReclaimed = isCodecReclaimedError(error);
      if (isReclaimed) {
        videoPlayer?.recreateDecoder({ preserveConfig: true });
      } else {
        videoPlayer?.resetStream();
      }
      postStreamMessage({
        type: isReclaimed ? "codec-reclaimed" : "decoder-error",
        epoch,
        frameSeq: chunk.frameSeq,
        message:
          typeof error === "object" && error != undefined && "message" in error
            ? String((error as { message?: unknown }).message)
            : String(error),
      });
      return;
    }
  }
}

function resetStream(epoch: number): void {
  if (epoch > streamEpoch) {
    streamEpoch = epoch;
  }
  streamResetGeneration++;
  videoPlayer?.resetStream();
  initPromise = undefined;
  lastDecodeTime = { sec: 0, nsec: 0 };
  streamBaseTimestampMicros = undefined;
}

function recreateDecoder(epoch: number): void {
  if (epoch > streamEpoch) {
    streamEpoch = epoch;
  }
  streamResetGeneration++;
  videoPlayer?.recreateDecoder();
  initPromise = undefined;
  lastDecodeTime = { sec: 0, nsec: 0 };
  streamBaseTimestampMicros = undefined;
}

function isBatchAborted(batchState: { aborted: boolean }): boolean {
  return batchState.aborted;
}

async function awaitTargetFrame(args: AwaitTargetFrameArgs): Promise<AwaitTargetFrameResult> {
  const pending = pendingTargetFrame;
  if (pending?.requestId !== args.requestId) {
    return { type: "Aborted", requestId: args.requestId };
  }

  const retainedFrame = pending.retainedFrame;
  if (retainedFrame != undefined) {
    pendingTargetFrame = undefined;
    pending.cleanup?.();
    return Comlink.transfer({ type: "TargetFrame", requestId: args.requestId, ...retainedFrame }, [
      retainedFrame.frame,
    ]);
  }

  return await new Promise<AwaitTargetFrameResult>((resolve) => {
    const previousCleanup = pending.cleanup;
    const timeout = setTimeout(() => {
      abortPendingTargetFrame();
    }, args.timeoutMs);
    pending.cleanup = () => {
      clearTimeout(timeout);
      previousCleanup?.();
    };
    pending.resolve = resolve;
  });
}

function getVideoFrameInfo(frame: CompressedVideo): VideoFrameMetadata | undefined {
  switch (frame.format) {
    case "h264": {
      const info = H264.GetFrameInfo(frame.data);
      return {
        type: info.isKeyFrame ? "key" : "delta",
        mayNeedRewrite: info.mayNeedRewrite,
      };
    }
    case "h265": {
      const info = H265.GetFrameInfo(frame.data);
      return {
        type: info.isKeyFrame ? "key" : "delta",
        mayNeedRewrite: info.mayNeedRewrite,
      };
    }
    default:
      return undefined;
  }
}

function getDecoderConfig(frame: CompressedVideo): VideoDecoderConfig | undefined {
  switch (frame.format) {
    case "h264":
      return H264.ParseDecoderConfig(frame.data);
    case "h265":
      return H265.ParseDecoderConfig(frame.data);
    default:
      return undefined;
  }
}

function resetVideoDecoder(): void {
  const abortActiveBatch = activeBatchAbort;
  activeBatchAbort = undefined;
  if (abortActiveBatch != undefined) {
    abortActiveBatch();
  } else {
    abortPendingTargetFrame();
    videoPlayer?.resetForSeek();
  }
  initPromise = undefined;
  lastDecodeTime = { sec: 0, nsec: 0 };
  streamBaseTimestampMicros = undefined;
}

function closeDecodeResultFrame(result: DecodeVideoFramesResult): void {
  if (result.type === "TargetFrame" || result.type === "IntermediateFrame") {
    result.frame.close();
  }
}

export const service = {
  decodeCompressedImage: decodeCompressedImageWorker,
  decodeRawImage: decodeRawImageWorker,
  decodeRawImageToBitmap: decodeRawImageToBitmapWorker,
  decodeVideoFrames,
  awaitTargetFrame,
  cancelTargetFrame: (requestId: number): void => {
    if (pendingTargetFrame?.requestId === requestId) {
      abortPendingTargetFrame();
    }
  },
  resetVideoDecoder,
  initStreamPort,
  submitStreamChunks,
  resetStream,
  recreateDecoder,
};
Comlink.expose(service);
