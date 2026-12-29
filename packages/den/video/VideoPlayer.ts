// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private fields to WeakMap lookups on hot video decode paths; TS private uses direct V8 IC slots. */

import { Mutex } from "async-mutex";
import EventEmitter from "eventemitter3";

import Logger from "@foxglove/log";

// foxglove-depcheck-used: @types/dom-webcodecs

export type VideoPlayerEventTypes = {
  frame: (frame: VideoFrame) => void;
  debug: (message: string) => void;
  warn: (message: string) => void;
  error: (error: Error) => void;
  codecReclaimed: (error: Error) => void;
};

export type VideoPlayerInitOptions = {
  /**
   * Hardware acceleration hint for `VideoDecoder.configure()`.
   * Defaults to `"prefer-hardware"`.
   */
  hardwareAcceleration?: HardwareAcceleration;
  /**
   * Set to `true` when the stream's SPS declares B-frame reordering (`max_num_reorder_frames > 0`).
   * Keeps `optimizeForLatency: false` so hardware decoders preserve POC display-order reordering.
   */
  hasBFrames?: boolean;
  /**
   * Override `VideoDecoderConfig.optimizeForLatency` for non-B-frame streams.
   * Defaults to `true` (single-frame seek/step responsiveness). During continuous `>= 2x`
   * non-B-frame playback, passing `false` enables GPU command batching in Windows
   * MediaFoundation / D3D11VA for 30–50% higher peak HW throughput.
   */
  optimizeForLatency?: boolean;
};

export type QueuedVideoFrame<TMetadata> = {
  data: Uint8Array;
  timestampMicros: number;
  type: "key" | "delta";
  metadata: TMetadata;
  /** Caller asserts `data.buffer` is sole-owned and safe to transfer to `EncodedVideoChunk`. */
  transferable?: boolean;
};

export type QueuedDecodedVideoFrame<TMetadata> = {
  frame: VideoFrame;
  metadata: TMetadata;
};

export type QueueFramesOptions = {
  /** Absolute `performance.now()` deadline after which waiting for `decodeQueueSize === 0` returns without resetting. */
  deadlineMs?: number;
  /** Optional abort signal to stop waiting for `decodeQueueSize === 0` without resetting. */
  signal?: AbortSignal;
};

export type StreamVideoChunk<TMetadata> = {
  data: Uint8Array;
  timestampMicros: number;
  type: "key" | "delta";
  retainOutput: boolean;
  metadata: TMetadata;
  /** Caller asserts `data.buffer` is sole-owned and safe to transfer to `EncodedVideoChunk`. */
  transferable?: boolean;
};

export type StreamDecodedVideoFrame<TMetadata> = {
  frame: VideoFrame;
  metadata: TMetadata;
  decodeQueueSize: number;
  /** Pure decoder wall time from `VideoDecoder.decode()` call to `output` callback in ms. */
  pureDecodeMs?: number;
};

export type StreamChunkProgress<TMetadata> = {
  metadata: TMetadata;
  decodeQueueSize: number;
  /** Pure decoder wall time from `VideoDecoder.decode()` call to `output` callback in ms. */
  pureDecodeMs?: number;
};

export type StreamChunkCallbacks<TMetadata> = {
  onOutput: (frame: StreamDecodedVideoFrame<TMetadata>) => void;
  onProgress?: (progress: StreamChunkProgress<TMetadata>) => void;
};

type TransferableEncodedVideoChunkInit = EncodedVideoChunkInit & {
  transfer?: ArrayBuffer[];
};

type StreamCallbackEntry = {
  retainOutput: boolean;
  metadata: unknown;
  submittedAtMs: number;
  onOutput: (frame: StreamDecodedVideoFrame<unknown>) => void;
  onProgress?: (progress: StreamChunkProgress<unknown>) => void;
};

type ActiveQueueBatch = {
  error?: Error;
  settle?: (error?: Error) => void;
};

const log = Logger.getLogger(__filename);
const MAX_BUFFERED_FRAMES = 1;
const MAX_TIMED_OUT_TIMESTAMPS = 1024;

/**
 * Session-level cache for `VideoDecoder.isConfigSupported()`, keyed by the active
 * `VideoDecoder` constructor and `${codec}|${codedWidth}x${codedHeight}|...|${hwAccel}|${lowLatency}`.
 * Eliminates repeated 5-40ms MediaFoundation / VideoToolbox / VAAPI probe stalls across
 * multiple camera tracks and decoder recreations.
 */
const configSupportCacheByDecoder = new WeakMap<typeof VideoDecoder, Map<string, boolean>>();

function hashDescriptionBytes(description: AllowSharedBufferSource): string {
  const bytes =
    description instanceof ArrayBuffer
      ? new Uint8Array(description)
      : ArrayBuffer.isView(description)
        ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
        : new Uint8Array(description);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i++) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193);
  }
  return `${bytes.byteLength}:${(hash >>> 0).toString(16)}`;
}

function serializeColorSpaceKey(colorSpace: VideoColorSpaceInit): string {
  return `${colorSpace.primaries ?? ""}/${colorSpace.transfer ?? ""}/${colorSpace.matrix ?? ""}/${
    colorSpace.fullRange === true ? 1 : colorSpace.fullRange === false ? 0 : ""
  }`;
}

function buildConfigSupportCacheKey(config: VideoDecoderConfig): string {
  const descKey = config.description != undefined ? hashDescriptionBytes(config.description) : "";
  const colorKey = config.colorSpace != undefined ? serializeColorSpaceKey(config.colorSpace) : "";
  return `${config.codec}|${config.codedWidth ?? 0}x${config.codedHeight ?? 0}|${
    config.displayAspectWidth ?? 0
  }x${config.displayAspectHeight ?? 0}|${config.hardwareAcceleration ?? "default"}|${
    config.optimizeForLatency === true ? 1 : 0
  }|${descKey}|${colorKey}`;
}

function getCachedConfigSupport(config: VideoDecoderConfig): boolean | undefined {
  const key = buildConfigSupportCacheKey(config);
  return configSupportCacheByDecoder.get(VideoDecoder)?.get(key);
}

function setCachedConfigSupport(config: VideoDecoderConfig, support: { supported: boolean }): void {
  const key = buildConfigSupportCacheKey(config);
  let cache = configSupportCacheByDecoder.get(VideoDecoder);
  if (cache == undefined) {
    cache = new Map();
    configSupportCacheByDecoder.set(VideoDecoder, cache);
  }
  cache.set(key, support.supported);
}

function isCodecReclaimedError(error: unknown): error is Error {
  return (
    typeof error === "object" &&
    error != undefined &&
    "name" in error &&
    (error as { name?: unknown }).name === "QuotaExceededError"
  );
}

function makeEncodedVideoChunk(args: {
  type: "key" | "delta";
  data: Uint8Array;
  timestamp: number;
  transferable?: boolean;
}): EncodedVideoChunk {
  const { type, data, timestamp, transferable } = args;
  const init: TransferableEncodedVideoChunkInit = { type, data, timestamp };
  if (
    transferable === true &&
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
  ) {
    init.transfer = [data.buffer];
  }
  return new EncodedVideoChunk(init);
}

/**
 * A wrapper around the WebCodecs VideoDecoder API that uses an async queue model
 * for high-performance decoding. Frames are submitted to the decoder without waiting
 * for each frame to complete, and decoded frames are buffered for retrieval.
 *
 * This design is optimized for high-speed playback scenarios where blocking on each
 * frame decode would cause performance issues and visual artifacts.
 */
export class VideoPlayer extends EventEmitter<VideoPlayerEventTypes> {
  /** Lazily instantiated on first `init()` to avoid allocating idle hardware sessions. */
  private decoder: VideoDecoder | undefined;
  private currentDecoderConfig: VideoDecoderConfig | undefined;
  private initGeneration = 0;
  private decoderInstanceId = 0;
  private readonly mutex = new Mutex();
  private currentCodedSize: { width: number; height: number } | undefined;

  /** Buffer of decoded frames, newest frames are pushed to the end */
  private frameBuffer: VideoFrame[] = [];

  /** Whether we have received a keyframe and can start decoding */
  private foundKeyFrame = false;

  private pendingByTimestamp = new Map<
    number,
    { resolve: (frame: VideoFrame | undefined) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private timedOutTimestamps = new Set<number>();
  private queuedByTimestamp = new Map<
    number,
    {
      metadata: unknown;
      onFrame: (frame: QueuedDecodedVideoFrame<unknown>) => void;
    }
  >();
  private discardQueuedTimestamps = new Set<number>();
  private streamCallbacks = new Map<number, StreamCallbackEntry>();
  private discardStreamTimestamps = new Set<number>();
  private activeQueueBatch: ActiveQueueBatch | undefined;

  // Stores the last decoded frame as an ImageBitmap, should be set after decode()
  public lastImageBitmap: ImageBitmap | undefined;

  /** Reports whether video decoding is supported in this browser session */
  public static IsSupported(): boolean {
    return self.isSecureContext && "VideoDecoder" in globalThis;
  }

  /** Clears the session-level `VideoDecoder.isConfigSupported()` cache (useful for tests). */
  public static ClearConfigSupportCache(): void {
    if (typeof VideoDecoder !== "undefined") {
      configSupportCacheByDecoder.delete(VideoDecoder);
    }
  }

  public constructor() {
    super();
  }

  private createDecoder(): VideoDecoder {
    const instanceId = ++this.decoderInstanceId;
    return new VideoDecoder({
      output: (videoFrame: VideoFrame) => {
        if (instanceId !== this.decoderInstanceId) {
          videoFrame.close();
          return;
        }
        this.handleDecoderOutput(videoFrame);
      },
      error: (error) => {
        if (instanceId !== this.decoderInstanceId) {
          return;
        }
        this.handleDecoderError(error);
      },
    });
  }

  private handleDecoderOutput(videoFrame: VideoFrame): void {
    // Update coded size from the frame
    this.currentCodedSize ??= { width: 0, height: 0 };
    this.currentCodedSize.width = videoFrame.codedWidth;
    this.currentCodedSize.height = videoFrame.codedHeight;

    this.emit("frame", videoFrame);

    const streamEntry = this.streamCallbacks.get(videoFrame.timestamp);
    if (streamEntry != undefined) {
      this.streamCallbacks.delete(videoFrame.timestamp);
      const queueSize = this.decodeQueueSize();
      const pureDecodeMs = Math.max(0, performance.now() - streamEntry.submittedAtMs);
      if (!streamEntry.retainOutput) {
        videoFrame.close();
        streamEntry.onProgress?.({
          metadata: streamEntry.metadata,
          decodeQueueSize: queueSize,
          pureDecodeMs,
        });
      } else {
        streamEntry.onOutput({
          frame: videoFrame,
          metadata: streamEntry.metadata,
          decodeQueueSize: queueSize,
          pureDecodeMs,
        });
      }
      return;
    }

    if (this.discardStreamTimestamps.delete(videoFrame.timestamp)) {
      videoFrame.close();
      return;
    }

    const queued = this.queuedByTimestamp.get(videoFrame.timestamp);
    if (queued) {
      this.queuedByTimestamp.delete(videoFrame.timestamp);
      queued.onFrame({ frame: videoFrame, metadata: queued.metadata });
      return;
    }

    if (this.discardQueuedTimestamps.delete(videoFrame.timestamp)) {
      videoFrame.close();
      return;
    }

    const pending = this.pendingByTimestamp.get(videoFrame.timestamp);
    if (pending) {
      this.pendingByTimestamp.delete(videoFrame.timestamp);
      clearTimeout(pending.timer);
      pending.resolve(videoFrame);
      return;
    }

    if (this.timedOutTimestamps.delete(videoFrame.timestamp)) {
      videoFrame.close();
      return;
    }

    this.frameBuffer.push(videoFrame);
    while (this.frameBuffer.length > MAX_BUFFERED_FRAMES) {
      this.frameBuffer.shift()?.close();
    }
  }

  private handleDecoderError(error: Error): void {
    const batch = this.activeQueueBatch;
    if (batch?.settle != undefined) {
      batch.settle(error);
    } else if (batch != undefined) {
      batch.error = error;
    }

    // A decoder error is terminal for every callback that was registered against this
    // decoder generation. In particular, decodeQueueSize may reach zero before WebCodecs
    // reports an EncodingError, after queueFrames() has already returned. Do not leave those
    // callbacks looking like viable late outputs.
    this.clearPending();
    this.clearQueued({ discardOutput: true });
    this.clearStream({ discardOutput: true });
    this.foundKeyFrame = false;

    if (isCodecReclaimedError(error)) {
      this.emit("codecReclaimed", error);
      if (this.listenerCount("codecReclaimed") === 0) {
        this.emit("error", error);
      }
      return;
    }

    this.emit("error", error);
  }

  /**
   * Configures the VideoDecoder with the given VideoDecoderConfig. This must
   * be called before decode() will accept frames.
   */
  public async init(
    decoderConfig: VideoDecoderConfig,
    options?: VideoPlayerInitOptions,
  ): Promise<void> {
    const initGeneration = this.initGeneration;
    await this.mutex.runExclusive(async () => {
      // Optimize for latency means we do not have to call flush() in every decode() call
      // See <https://github.com/w3c/webcodecs/issues/206>
      // When the stream declares B-frame reordering, keep optimizeForLatency=false so the
      // decoder preserves full DPB picture reordering. During continuous >= 2x non-B-frame
      // streaming, callers may also pass optimizeForLatency=false to unlock GPU command batching.
      const optimizeForLatency =
        decoderConfig.optimizeForLatency ??
        (options?.hasBFrames === true ? false : (options?.optimizeForLatency ?? true));
      const latencyConfig: VideoDecoderConfig = { ...decoderConfig, optimizeForLatency };
      const preferredAcceleration =
        decoderConfig.hardwareAcceleration ?? options?.hardwareAcceleration ?? "prefer-hardware";

      let selectedConfig: VideoDecoderConfig = {
        ...latencyConfig,
        hardwareAcceleration: preferredAcceleration,
      };

      let supported = getCachedConfigSupport(selectedConfig);
      if (supported == undefined) {
        const support = await VideoDecoder.isConfigSupported(selectedConfig);
        if (initGeneration !== this.initGeneration) {
          return;
        }
        supported = support.supported === true;
        setCachedConfigSupport(selectedConfig, { supported });
      }

      if (!supported) {
        log.warn(
          `VideoDecoder does not support configuration ${JSON.stringify(
            selectedConfig,
          )}. Trying without '${preferredAcceleration}'`,
        );
        // If preferred acceleration is not supported, try without it
        selectedConfig = latencyConfig;
        supported = getCachedConfigSupport(selectedConfig);
        if (supported == undefined) {
          const support = await VideoDecoder.isConfigSupported(selectedConfig);
          if (initGeneration !== this.initGeneration) {
            return;
          }
          supported = support.supported === true;
          setCachedConfigSupport(selectedConfig, { supported });
        }
      }

      if (!supported) {
        const err = new Error(
          `VideoDecoder does not support configuration ${JSON.stringify(decoderConfig)}`,
        );
        this.emit("error", err);
        return;
      }

      if (initGeneration !== this.initGeneration) {
        return;
      }

      if (this.decoder == undefined || this.decoder.state === "closed") {
        if (this.decoder != undefined) {
          this.emit("debug", "VideoDecoder is closed, creating a new one");
        }
        this.decoder = this.createDecoder();
      }

      this.emit("debug", `Configuring VideoDecoder with ${JSON.stringify(selectedConfig)}`);
      this.decoder.configure(selectedConfig);
      this.currentDecoderConfig = selectedConfig;
      this.currentCodedSize = undefined;
      if (selectedConfig.codedWidth != undefined && selectedConfig.codedHeight != undefined) {
        this.currentCodedSize = {
          width: selectedConfig.codedWidth,
          height: selectedConfig.codedHeight,
        };
      }
    });
  }

  /** Returns true if the VideoDecoder is open and configured, ready for decoding. */
  public isInitialized(): boolean {
    return this.decoder?.state === "configured";
  }

  /** Returns the VideoDecoderConfig given to init(), or undefined if init() has not been called. */
  public decoderConfig(): VideoDecoderConfig | undefined {
    return this.currentDecoderConfig;
  }

  public decodeQueueSize(): number {
    return this.decoder?.state === "configured" ? this.decoder.decodeQueueSize : 0;
  }

  /** Returns true when at least one streaming chunk callback is still awaiting decoder output. */
  public hasPendingStreamOutput(): boolean {
    return this.streamCallbacks.size > 0;
  }

  /** Returns true when a specific streaming decode token is still awaiting decoder output. */
  public hasPendingStreamTimestamp(timestampMicros: number): boolean {
    return this.streamCallbacks.has(Math.trunc(timestampMicros));
  }

  /**
   * Marks a single pending streaming decode token to be closed and ignored on arrival
   * without resetting or flushing the underlying decoder's DPB reference chain.
   */
  public discardStreamTimestamp(timestampMicros: number): void {
    const ts = Math.trunc(timestampMicros);
    if (this.streamCallbacks.delete(ts)) {
      this.discardStreamTimestamps.add(ts);
      this.trimTimestampSet(this.discardStreamTimestamps);
    }
  }

  /** Returns the dimensions of the coded video frames, if known. */
  public codedSize(): { width: number; height: number } | undefined {
    return this.currentCodedSize;
  }

  /**
   * Flushes any pictures buffered in the decoder's reorder DPB (essential for ephemeral
   * B-frame decoders). Per the W3C WebCodecs spec, `VideoDecoder.flush()` requires a key
   * frame on the next `decode()`, so `foundKeyFrame` is reset to `false`.
   */
  public async flush(): Promise<void> {
    if (this.decoder?.state === "configured" && typeof this.decoder.flush === "function") {
      this.foundKeyFrame = false;
      await this.decoder.flush();
    }
  }

  /**
   * Submits a chunk of encoded video bitstream to the decoder for async decoding.
   * This method returns immediately without waiting for the decode to complete.
   * Use getLatestFrame() to retrieve decoded frames.
   *
   * @param data A chunk of encoded video bitstream
   * @param timestampMicros The timestamp of the chunk in microseconds
   * @param type "key" if this chunk contains a keyframe, "delta" otherwise
   */
  public decodeAsync(data: Uint8Array, timestampMicros: number, type: "key" | "delta"): void {
    if (this.decoder == undefined || this.decoder.state === "unconfigured") {
      this.emit("debug", "Waiting for initialization...");
      return;
    }

    if (this.decoder.state === "closed") {
      this.emit("warn", "VideoDecoder is closed, creating a new one");
      this.decoder = this.createDecoder();
      this.emit("debug", "Waiting for initialization...");
      return;
    }

    // Track keyframe state - we need a keyframe before we can decode delta frames
    if (type === "key") {
      this.foundKeyFrame = true;
    }

    if (!this.foundKeyFrame) {
      return;
    }

    try {
      this.decoder.decode(new EncodedVideoChunk({ type, data, timestamp: timestampMicros }));
    } catch (unk) {
      const error = new Error(
        `Failed to decode ${data.byteLength} byte chunk at time ${timestampMicros}: ${
          (unk as Error).message
        }`,
      );
      this.emit("error", error);
    }
  }

  /**
   * Non-blocking chunk submission for the streaming lookahead pipeline.
   * Never awaits `decodeQueueSize === 0`; correlates outputs strictly by `timestampMicros`
   * (supporting out-of-order POC B-frame output natively) and immediately closes non-retained
   * intermediate `VideoFrame`s inside `output()`.
   */
  public submitStreamChunk<TMetadata>(
    chunk: StreamVideoChunk<TMetadata>,
    callbacks: StreamChunkCallbacks<TMetadata>,
  ): boolean {
    if (this.decoder == undefined || this.decoder.state === "unconfigured") {
      this.emit("debug", "Waiting for initialization...");
      return false;
    }

    if (this.decoder.state === "closed") {
      this.emit("warn", "VideoDecoder is closed, creating a new one");
      this.decoder = this.createDecoder();
      this.emit("debug", "Waiting for initialization...");
      return false;
    }

    if (chunk.type === "key") {
      this.foundKeyFrame = true;
    }
    if (!this.foundKeyFrame) {
      return false;
    }

    const ts = Math.trunc(chunk.timestampMicros);
    this.discardStreamTimestamps.delete(ts);
    this.streamCallbacks.set(ts, {
      retainOutput: chunk.retainOutput,
      metadata: chunk.metadata,
      submittedAtMs: performance.now(),
      onOutput: callbacks.onOutput as (frame: StreamDecodedVideoFrame<unknown>) => void,
      onProgress: callbacks.onProgress as
        ((progress: StreamChunkProgress<unknown>) => void) | undefined,
    });

    try {
      this.decoder.decode(
        makeEncodedVideoChunk({
          type: chunk.type,
          data: chunk.data,
          timestamp: ts,
          transferable: chunk.transferable,
        }),
      );
      return true;
    } catch (unk) {
      this.streamCallbacks.delete(ts);
      if (isCodecReclaimedError(unk)) {
        this.emit("codecReclaimed", unk);
        if (this.listenerCount("codecReclaimed") === 0) {
          this.emit("error", unk);
        }
        throw unk;
      }
      const error = new Error(
        `Failed to decode ${chunk.data.byteLength} byte chunk at time ${ts}: ${
          (unk as Error).message
        }`,
      );
      this.emit("error", error);
      throw error;
    }
  }

  /**
   * Takes a chunk of encoded video bitstream, sends it to the VideoDecoder,
   * and returns a Promise that resolves to the decoded VideoFrame. If the
   * VideoDecoder is not yet configured, we are waiting on a keyframe, or we
   * time out waiting for the decoder to return a frame, this will return
   * undefined.
   *
   * @param data A chunk of encoded video bitstream
   * @param timestampMicros The timestamp of the chunk of encoded video
   *   bitstream in microseconds relative to the start of the stream
   * @param type "key" if this chunk contains a keyframe, "delta" otherwise
   * @returns A VideoFrame or undefined if no frame was decoded
   */
  public async decode(
    data: Uint8Array,
    timestampMicros: number,
    type: "key" | "delta",
  ): Promise<VideoFrame | undefined> {
    // Submit frame for async decoding
    this.decodeAsync(data, timestampMicros, type);

    // Return the latest available frame (if any)
    return this.getLatestFrame();
  }

  public async queueFrames<TMetadata>(
    frames: readonly QueuedVideoFrame<TMetadata>[],
    onFrame: (frame: QueuedDecodedVideoFrame<TMetadata>) => void,
    options?: QueueFramesOptions,
  ): Promise<void> {
    if (this.activeQueueBatch != undefined) {
      throw new Error("Cannot queue a new video batch while the previous batch is decoding");
    }
    const batch: ActiveQueueBatch = {};
    this.activeQueueBatch = batch;

    try {
      if (this.decoder?.state === "closed") {
        this.emit("warn", "VideoDecoder is closed, creating a new one");
        this.decoder = this.createDecoder();
      }

      if (this.decoder == undefined || this.decoder.state === "unconfigured") {
        this.emit("debug", "Waiting for initialization...");
        throw new Error("Video decoder is not configured");
      }

      let submittedFrameCount = 0;
      for (const frame of frames) {
        if (frame.type === "key") {
          this.foundKeyFrame = true;
        }
        if (!this.foundKeyFrame) {
          continue;
        }

        const ts = Math.trunc(frame.timestampMicros);
        this.discardQueuedTimestamps.delete(ts);
        this.queuedByTimestamp.set(ts, {
          metadata: frame.metadata,
          onFrame: onFrame as (frame: QueuedDecodedVideoFrame<unknown>) => void,
        });

        try {
          this.decoder.decode(
            makeEncodedVideoChunk({
              type: frame.type,
              data: frame.data,
              timestamp: ts,
              transferable: frame.transferable,
            }),
          );
          submittedFrameCount++;
        } catch (unk) {
          this.queuedByTimestamp.delete(ts);
          if (isCodecReclaimedError(unk)) {
            this.emit("codecReclaimed", unk);
            if (this.listenerCount("codecReclaimed") === 0) {
              this.emit("error", unk);
            }
            throw unk;
          }
          const error = new Error(
            `Failed to decode ${frame.data.byteLength} byte chunk at time ${ts}: ${
              (unk as Error).message
            }`,
          );
          this.emit("error", error);
          throw error;
        }
      }

      if (submittedFrameCount === 0) {
        throw new Error("No video frames were submitted to the decoder");
      }

      await this.waitForDecodeQueueToDrain(batch, options);
    } catch (error) {
      // A decode failure can leave earlier chunks from this batch in the decoder queue, or close
      // the decoder entirely. Reset and restore it so those chunks cannot overlap the next batch,
      // which must start decoding from a new keyframe.
      this.resetAfterQueueFailure();
      throw error;
    } finally {
      if (this.activeQueueBatch === batch) {
        this.activeQueueBatch = undefined;
      }
    }
  }

  /** Discards queued output callbacks except for an optional frame that may still arrive late. */
  public discardQueuedFramesExcept(timestampMicros?: number): void {
    const retainedTimestamp =
      timestampMicros == undefined ? undefined : Math.trunc(timestampMicros);
    for (const timestamp of this.queuedByTimestamp.keys()) {
      if (timestamp === retainedTimestamp) {
        continue;
      }
      this.queuedByTimestamp.delete(timestamp);
      this.discardQueuedTimestamps.add(timestamp);
    }
    this.trimTimestampSet(this.discardQueuedTimestamps);
  }

  /**
   * Cancels pending streaming callbacks without resetting the underlying decoder (so in-flight
   * outputs are closed on arrival while preserving the decoder's DPB reference chain).
   */
  public cancelPendingStream(): void {
    this.clearStream({ discardOutput: true });
  }

  /** Resets the decoder for a new stream epoch while preserving the current decoder config. */
  public resetStream(): void {
    this.resetForSeek();
  }

  /**
   * Abandons the current `VideoDecoder` instance and constructs a fresh one with a new instance
   * generation so stray outputs/errors from a hung or reclaimed decoder are immediately ignored
   * and closed.
   */
  public recreateDecoder(options?: { preserveConfig?: boolean }): void {
    this.initGeneration++;
    this.settleActiveQueueBatch();

    const oldDecoder = this.decoder;
    // Increment instanceId even when lazily deferring decoder creation so stray outputs/errors
    // from `oldDecoder` are deterministically closed/ignored.
    this.decoderInstanceId++;
    this.decoder = undefined;
    if (oldDecoder != undefined) {
      try {
        if (oldDecoder.state !== "closed") {
          oldDecoder.close();
        }
      } catch {
        // Closing an already-reclaimed or errored decoder may throw; ignore.
      }
    }

    for (const frame of this.frameBuffer) {
      frame.close();
    }
    this.frameBuffer = [];

    this.clearPending();
    this.clearQueued({ discardOutput: true });
    this.clearStream({ discardOutput: true });
    this.foundKeyFrame = false;

    if (options?.preserveConfig === true && this.currentDecoderConfig != undefined) {
      try {
        const replacement = this.createDecoder();
        replacement.configure(this.currentDecoderConfig);
        this.decoder = replacement;
        return;
      } catch {
        this.decoder = undefined;
        // Fall through and leave unconfigured so the next keyframe re-initializes cleanly.
      }
    }

    this.currentDecoderConfig = undefined;
    this.currentCodedSize = undefined;
  }

  private async waitForDecodeQueueToDrain(
    batch: ActiveQueueBatch,
    options?: QueueFramesOptions,
  ): Promise<void> {
    if (batch.error != undefined) {
      throw batch.error;
    }
    const decoder = this.decoder;
    if (decoder?.state !== "configured" || decoder.decodeQueueSize === 0) {
      return;
    }
    if (options?.signal?.aborted === true) {
      return;
    }
    const remainingMs =
      options?.deadlineMs != undefined ? options.deadlineMs - performance.now() : undefined;
    if (remainingMs != undefined && remainingMs <= 0) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const signal = options?.signal;

      const listener = (): void => {
        if (batch.error != undefined) {
          settle(batch.error);
        } else if (decoder.state !== "configured" || decoder.decodeQueueSize === 0) {
          settle();
        }
      };
      const onAbort = (): void => {
        settle();
      };
      const settle = (error?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        decoder.removeEventListener("dequeue", listener);
        if (deadlineTimer != undefined) {
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
        }
        if (signal != undefined) {
          signal.removeEventListener("abort", onAbort);
        }
        batch.settle = undefined;
        if (error == undefined && this.activeQueueBatch === batch) {
          this.activeQueueBatch = undefined;
        }
        if (error != undefined) {
          reject(error);
        } else {
          resolve();
        }
      };

      batch.settle = settle;
      decoder.addEventListener("dequeue", listener);
      if (signal != undefined) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (remainingMs != undefined) {
        deadlineTimer = setTimeout(() => {
          deadlineTimer = undefined;
          settle();
        }, remainingMs);
      }
      listener();
    });
  }

  private settleActiveQueueBatch(): void {
    const batch = this.activeQueueBatch;
    this.activeQueueBatch = undefined;
    batch?.settle?.();
  }

  private resetAfterQueueFailure(): void {
    this.resetForSeek();
    if (this.currentDecoderConfig == undefined || this.decoder?.state === "configured") {
      return;
    }
    if (this.decoder == undefined || this.decoder.state === "closed") {
      this.decoder = this.createDecoder();
    }
    this.decoder.configure(this.currentDecoderConfig);
  }

  /**
   * Returns the latest decoded frame from the buffer, closing all older frames.
   * Returns undefined if no frames are available.
   */
  public getLatestFrame(): VideoFrame | undefined {
    if (this.frameBuffer.length === 0) {
      return undefined;
    }

    // Get the latest frame (last in buffer)
    const latestFrame = this.frameBuffer.pop();

    // Close all older frames to free resources
    for (const oldFrame of this.frameBuffer) {
      oldFrame.close();
    }
    this.frameBuffer = [];

    return latestFrame;
  }

  /**
   * Returns the number of frames currently buffered.
   */
  public bufferedFrameCount(): number {
    return this.frameBuffer.length;
  }

  public async decodeAndWaitForFrame(
    data: Uint8Array,
    timestampMicros: number,
    type: "key" | "delta",
    timeoutMs = 1000,
  ): Promise<VideoFrame | undefined> {
    if (this.decoder == undefined || this.decoder.state === "unconfigured") {
      return undefined;
    }

    if (this.decoder.state === "closed") {
      this.emit("warn", "VideoDecoder is closed, creating a new one");
      this.decoder = this.createDecoder();
      return undefined;
    }

    if (type === "key") {
      this.foundKeyFrame = true;
    }
    if (!this.foundKeyFrame) {
      return undefined;
    }

    const ts = Math.trunc(timestampMicros);
    this.timedOutTimestamps.delete(ts);

    const existing = this.pendingByTimestamp.get(ts);
    if (existing) {
      clearTimeout(existing.timer);
      this.pendingByTimestamp.delete(ts);
      existing.resolve(undefined);
    }

    const framePromise = new Promise<VideoFrame | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingByTimestamp.delete(ts);
        this.timedOutTimestamps.add(ts);
        if (this.timedOutTimestamps.size > MAX_TIMED_OUT_TIMESTAMPS) {
          const oldestTimedOutTimestamp = this.timedOutTimestamps.values().next().value;
          if (oldestTimedOutTimestamp != undefined) {
            this.timedOutTimestamps.delete(oldestTimedOutTimestamp);
          }
        }
        resolve(undefined);
      }, timeoutMs);
      this.pendingByTimestamp.set(ts, { resolve, timer });
    });

    try {
      this.decoder.decode(new EncodedVideoChunk({ type, data, timestamp: ts }));
    } catch (unk) {
      const pending = this.pendingByTimestamp.get(ts);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingByTimestamp.delete(ts);
        pending.resolve(undefined);
      }
      this.emit(
        "error",
        new Error(
          `Failed to decode ${data.byteLength} byte chunk at time ${ts}: ${(unk as Error).message}`,
        ),
      );
      return undefined;
    }

    return await framePromise;
  }

  private clearPending(): void {
    for (const pending of this.pendingByTimestamp.values()) {
      clearTimeout(pending.timer);
      pending.resolve(undefined);
    }
    this.pendingByTimestamp.clear();
    this.timedOutTimestamps.clear();
  }

  private clearQueued(options: { discardOutput: boolean }): void {
    const { discardOutput } = options;
    if (discardOutput) {
      for (const timestamp of this.queuedByTimestamp.keys()) {
        this.discardQueuedTimestamps.add(timestamp);
      }
      this.trimTimestampSet(this.discardQueuedTimestamps);
    } else {
      this.discardQueuedTimestamps.clear();
    }
    this.queuedByTimestamp.clear();
  }

  private clearStream(options: { discardOutput: boolean }): void {
    const { discardOutput } = options;
    if (discardOutput) {
      for (const timestamp of this.streamCallbacks.keys()) {
        this.discardStreamTimestamps.add(timestamp);
      }
      this.trimTimestampSet(this.discardStreamTimestamps);
    } else {
      this.discardStreamTimestamps.clear();
    }
    this.streamCallbacks.clear();
  }

  private trimTimestampSet(timestamps: Set<number>): void {
    while (timestamps.size > MAX_TIMED_OUT_TIMESTAMPS) {
      const oldestTimestamp = timestamps.values().next().value;
      if (oldestTimestamp == undefined) {
        break;
      }
      timestamps.delete(oldestTimestamp);
    }
  }

  /**
   * Reset the VideoDecoder and clear any pending frames, but do not clear any
   * cached stream information or decoder configuration. This should be called
   * when seeking to a new position in the stream.
   *
   * Note: After reset(), the decoder goes to "unconfigured" state, so we
   * reconfigure it with the saved config.
   */
  public resetForSeek(): void {
    this.initGeneration++;
    this.settleActiveQueueBatch();

    if (this.decoder?.state === "configured") {
      this.decoder.reset();
      // After reset(), decoder is in "unconfigured" state, need to reconfigure
      if (this.currentDecoderConfig) {
        this.decoder.configure(this.currentDecoderConfig);
      }
    }

    // Clear the frame buffer
    for (const frame of this.frameBuffer) {
      frame.close();
    }
    this.frameBuffer = [];

    this.clearPending();
    this.clearQueued({ discardOutput: true });
    this.clearStream({ discardOutput: true });

    // Reset keyframe tracking - need a new keyframe after seek
    this.foundKeyFrame = false;
  }

  /**
   * Close the VideoDecoder and clear any pending frames. Also clear any cached
   * stream information or decoder configuration.
   */
  public close(): void {
    this.initGeneration++;
    this.decoderInstanceId++;
    this.settleActiveQueueBatch();

    const oldDecoder = this.decoder;
    this.decoder = undefined;
    if (oldDecoder != undefined && oldDecoder.state !== "closed") {
      oldDecoder.close();
    }

    // Clear the frame buffer
    for (const frame of this.frameBuffer) {
      frame.close();
    }
    this.frameBuffer = [];

    this.clearPending();
    this.clearQueued({ discardOutput: false });
    this.clearStream({ discardOutput: false });
    this.foundKeyFrame = false;
  }
}
