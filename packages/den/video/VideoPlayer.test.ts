// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { VideoPlayer } from "./VideoPlayer";

class MockVideoFrame {
  public readonly close = jest.fn();
  public readonly codedWidth = 640;
  public readonly codedHeight = 480;

  public constructor(public readonly timestamp: number) {}
}

class MockEncodedVideoChunk {
  public readonly timestamp: number;
  public readonly transfer: ArrayBuffer[] | undefined;

  public constructor(init: EncodedVideoChunkInit & { transfer?: ArrayBuffer[] }) {
    this.timestamp = init.timestamp;
    this.transfer = init.transfer;
  }
}

class MockVideoDecoder {
  public static readonly instances: MockVideoDecoder[] = [];
  public static isConfigSupported = jest.fn<Promise<VideoDecoderSupport>, [VideoDecoderConfig]>(
    async (config) => ({ supported: true, config }),
  );

  public state: CodecState = "unconfigured";
  public decodeQueueSize = 0;
  public readonly chunks: MockEncodedVideoChunk[] = [];
  public configuredConfig: VideoDecoderConfig | undefined;
  public decodeError: Error | undefined;
  public decodeErrorOnCall: number | undefined;
  public decodeCallCount = 0;
  public configureCount = 0;
  public resetCount = 0;
  readonly #eventTarget = new EventTarget();

  public constructor(private readonly init: VideoDecoderInit) {
    MockVideoDecoder.instances.push(this);
  }

  public configure(config: VideoDecoderConfig): void {
    this.configureCount++;
    this.configuredConfig = config;
    this.state = "configured";
  }

  public decode(chunk: MockEncodedVideoChunk): void {
    const callIndex = this.decodeCallCount++;
    if (
      this.decodeError != undefined &&
      (this.decodeErrorOnCall == undefined || this.decodeErrorOnCall === callIndex)
    ) {
      throw this.decodeError;
    }
    this.chunks.push(chunk);
    this.decodeQueueSize++;
  }

  public emitError(error: DOMException): void {
    this.state = "closed";
    this.decodeQueueSize = 0;
    this.init.error(error);
  }

  public emitFrame(timestamp: number): MockVideoFrame {
    this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1);
    this.#eventTarget.dispatchEvent(new Event("dequeue"));
    return this.emitOutput(timestamp);
  }

  public emitOutput(timestamp: number): MockVideoFrame {
    const frame = new MockVideoFrame(timestamp);
    this.init.output(frame as unknown as VideoFrame);
    return frame;
  }

  public consumeWithoutOutput(): void {
    this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1);
    this.#eventTarget.dispatchEvent(new Event("dequeue"));
  }

  public addEventListener(type: string, listener: EventListener): void {
    this.#eventTarget.addEventListener(type, listener);
    if (type === "dequeue") {
      this.#dequeueListeners.add(listener);
    }
  }

  public removeEventListener(type: string, listener: EventListener): void {
    this.#eventTarget.removeEventListener(type, listener);
    if (type === "dequeue") {
      this.#dequeueListeners.delete(listener);
    }
  }

  public dequeueListenerCount(): number {
    return this.#dequeueListeners.size;
  }

  readonly #dequeueListeners = new Set<EventListener>();

  public reset(): void {
    this.resetCount++;
    this.state = "unconfigured";
    this.decodeQueueSize = 0;
  }

  public readonly flush = jest.fn(async (): Promise<void> => {});

  public close(): void {
    this.state = "closed";
    this.decodeQueueSize = 0;
  }
}

describe("VideoPlayer", () => {
  let originalVideoDecoder: unknown;
  let originalEncodedVideoChunk: unknown;

  beforeAll(() => {
    const globals = globalThis as unknown as {
      VideoDecoder?: unknown;
      EncodedVideoChunk?: unknown;
    };
    originalVideoDecoder = globals.VideoDecoder;
    originalEncodedVideoChunk = globals.EncodedVideoChunk;
    globals.VideoDecoder = MockVideoDecoder;
    globals.EncodedVideoChunk = MockEncodedVideoChunk;
  });

  afterAll(() => {
    const globals = globalThis as unknown as {
      VideoDecoder?: unknown;
      EncodedVideoChunk?: unknown;
    };
    globals.VideoDecoder = originalVideoDecoder;
    globals.EncodedVideoChunk = originalEncodedVideoChunk;
  });

  beforeEach(() => {
    jest.useFakeTimers();
    VideoPlayer.ClearConfigSupportCache();
    MockVideoDecoder.instances.length = 0;
    MockVideoDecoder.isConfigSupported.mockClear();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("configures the decoder with the supported hardware acceleration preference", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });

    const decoder = MockVideoDecoder.instances[0];
    if (decoder == undefined) {
      throw new Error("Expected a VideoDecoder instance");
    }

    expect(MockVideoDecoder.isConfigSupported).toHaveBeenCalledWith({
      codec: "avc1.640028",
      optimizeForLatency: true,
      hardwareAcceleration: "prefer-hardware",
    });
    expect(decoder.configuredConfig).toEqual({
      codec: "avc1.640028",
      optimizeForLatency: true,
      hardwareAcceleration: "prefer-hardware",
    });
  });

  it("keeps optimizeForLatency=true unconditionally for non-B-frame streams and only sets false when hasBFrames=true", async () => {
    const pNonB = new VideoPlayer();
    await pNonB.init(
      { codec: "avc1.640028" },
      { hardwareAcceleration: "prefer-hardware", hasBFrames: false },
    );
    expect(MockVideoDecoder.instances[0]?.configuredConfig).toEqual({
      codec: "avc1.640028",
      optimizeForLatency: true,
      hardwareAcceleration: "prefer-hardware",
    });

    const pBFrame = new VideoPlayer();
    await pBFrame.init(
      { codec: "avc1.640028" },
      { hardwareAcceleration: "prefer-hardware", hasBFrames: true },
    );
    expect(MockVideoDecoder.instances[1]?.configuredConfig).toEqual({
      codec: "avc1.640028",
      optimizeForLatency: false,
      hardwareAcceleration: "prefer-hardware",
    });
  });

  it("does not configure a decoder when reset interrupts initialization", async () => {
    let resolveSupport: ((result: VideoDecoderSupport) => void) | undefined;
    MockVideoDecoder.isConfigSupported.mockImplementationOnce(
      async () =>
        await new Promise<VideoDecoderSupport>((resolve) => {
          resolveSupport = resolve;
        }),
    );
    const player = new VideoPlayer();

    const initPromise = player.init({ codec: "avc1.640028" });
    await Promise.resolve();
    player.resetForSeek();
    resolveSupport?.({ supported: true, config: { codec: "avc1.640028" } });
    await initPromise;

    expect(player.isInitialized()).toBe(false);
  });

  it("resolves decodeAndWaitForFrame with the frame matching the submitted timestamp", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;

    const framePromise = player.decodeAndWaitForFrame(new Uint8Array([1]), 2.9, "key");
    const earlierFrame = decoder.emitFrame(1);
    const targetFrame = decoder.emitFrame(2);

    await expect(framePromise).resolves.toBe(targetFrame);
    expect(earlierFrame.close).not.toHaveBeenCalled();
  });

  it("closes a frame emitted after its exact-timestamp waiter timed out", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;

    const framePromise = player.decodeAndWaitForFrame(new Uint8Array([1]), 10, "key", 1);
    jest.advanceTimersByTime(1);
    await expect(framePromise).resolves.toBeUndefined();

    const lateFrame = decoder.emitFrame(10);
    expect(lateFrame.close).toHaveBeenCalledTimes(1);
    expect(player.bufferedFrameCount()).toBe(0);
  });

  it("queues a batch and returns decoded frames with their metadata without buffering them", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;
    const decoded: Array<{ frame: VideoFrame; metadata: string }> = [];

    const queuePromise = player.queueFrames(
      [
        { data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "key" },
        { data: new Uint8Array([2]), timestampMicros: 20, type: "delta", metadata: "delta" },
      ],
      (frame) => decoded.push(frame),
    );

    expect(decoder.chunks.map((chunk) => chunk.timestamp)).toEqual([10, 20]);

    const keyFrame = decoder.emitFrame(10);
    const deltaFrame = decoder.emitFrame(20);
    await queuePromise;

    expect(decoded).toEqual([
      { frame: keyFrame, metadata: "key" },
      { frame: deltaFrame, metadata: "delta" },
    ]);
    expect(player.bufferedFrameCount()).toBe(0);
    expect(player.getLatestFrame()).toBeUndefined();
  });

  it("reports decoder queue size as frames are decoded", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;

    const queuePromise = player.queueFrames(
      [
        { data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "key" },
        { data: new Uint8Array([2]), timestampMicros: 20, type: "delta", metadata: "delta" },
      ],
      () => {},
    );

    expect(player.decodeQueueSize()).toBe(2);

    decoder.emitFrame(10);
    expect(player.decodeQueueSize()).toBe(1);

    decoder.emitFrame(20);
    await queuePromise;
  });

  it("waits for the decoder queue to drain before resolving a queued batch", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;
    const settled = jest.fn();

    const queuePromise = player
      .queueFrames(
        [
          { data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "key" },
          { data: new Uint8Array([2]), timestampMicros: 20, type: "delta", metadata: "delta" },
        ],
        () => {},
      )
      .then(settled);

    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(decoder.dequeueListenerCount()).toBe(1);

    decoder.emitFrame(10);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    decoder.emitFrame(20);
    await queuePromise;
    expect(settled).toHaveBeenCalledTimes(1);
    expect(decoder.dequeueListenerCount()).toBe(0);
  });

  it("drops queued callbacks except for the one retained late target", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;
    const decoded = jest.fn();

    const queuePromise = player.queueFrames(
      [
        { data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "old" },
        { data: new Uint8Array([2]), timestampMicros: 20, type: "delta", metadata: "target" },
      ],
      decoded,
    );
    decoder.consumeWithoutOutput();
    decoder.consumeWithoutOutput();
    await queuePromise;

    player.discardQueuedFramesExcept(20);
    const discardedFrame = decoder.emitOutput(10);
    const targetFrame = decoder.emitOutput(20);

    expect(discardedFrame.close).toHaveBeenCalledTimes(1);
    expect(decoded).toHaveBeenCalledTimes(1);
    expect(decoded).toHaveBeenCalledWith({ frame: targetFrame, metadata: "target" });
  });

  it("rejects a second queued batch until the current decoder queue drains", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;

    const firstBatch = player.queueFrames(
      [{ data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "first" }],
      () => {},
    );
    await expect(
      player.queueFrames(
        [{ data: new Uint8Array([2]), timestampMicros: 20, type: "delta", metadata: "second" }],
        () => {},
      ),
    ).rejects.toThrow("Cannot queue a new video batch while the previous batch is decoding");

    decoder.emitFrame(10);
    await firstBatch;
    const secondBatch = player.queueFrames(
      [{ data: new Uint8Array([2]), timestampMicros: 20, type: "delta", metadata: "second" }],
      () => {},
    );
    decoder.emitFrame(20);
    await expect(secondBatch).resolves.toBeUndefined();
  });

  it("rejects a queued batch when decode throws synchronously", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;
    decoder.decodeError = new Error("bad chunk");

    await expect(
      player.queueFrames(
        [{ data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "bad" }],
        () => {},
      ),
    ).rejects.toThrow("bad chunk");
    expect(decoder.dequeueListenerCount()).toBe(0);
  });

  it("resets a partially queued batch after a synchronous decode error and waits for a new keyframe", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;
    const staleDecoded = jest.fn();
    decoder.decodeError = new Error("bad delta");
    decoder.decodeErrorOnCall = 1;

    await expect(
      player.queueFrames(
        [
          { data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "stale-key" },
          {
            data: new Uint8Array([2]),
            timestampMicros: 20,
            type: "delta",
            metadata: "bad-delta",
          },
        ],
        staleDecoded,
      ),
    ).rejects.toThrow("bad delta");

    expect(decoder.resetCount).toBe(1);
    expect(decoder.configureCount).toBe(2);
    expect(decoder.decodeQueueSize).toBe(0);
    const staleFrame = decoder.emitOutput(10);
    expect(staleDecoded).not.toHaveBeenCalled();
    expect(staleFrame.close).toHaveBeenCalledTimes(1);

    decoder.decodeError = undefined;
    await expect(
      player.queueFrames(
        [{ data: new Uint8Array([3]), timestampMicros: 30, type: "delta", metadata: "delta" }],
        () => {},
      ),
    ).rejects.toThrow("No video frames were submitted to the decoder");
    expect(decoder.chunks.map((chunk) => chunk.timestamp)).toEqual([10]);

    const recoveredDecoded = jest.fn();
    const recoveredBatch = player.queueFrames(
      [{ data: new Uint8Array([4]), timestampMicros: 40, type: "key", metadata: "recovered" }],
      recoveredDecoded,
    );
    const recoveredFrame = decoder.emitFrame(40);
    await expect(recoveredBatch).resolves.toBeUndefined();
    expect(recoveredDecoded).toHaveBeenCalledWith({
      frame: recoveredFrame,
      metadata: "recovered",
    });
  });

  it("rejects a queued batch and removes its listener when the decoder reports an error", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;
    const decoded = jest.fn();
    const queuePromise = player.queueFrames(
      [{ data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "bad" }],
      decoded,
    );
    expect(decoder.dequeueListenerCount()).toBe(1);

    decoder.emitError(new DOMException("decoder failed", "EncodingError"));

    await expect(queuePromise).rejects.toThrow("decoder failed");
    expect(decoder.dequeueListenerCount()).toBe(0);
    const lateFrame = decoder.emitOutput(10);
    expect(decoded).not.toHaveBeenCalled();
    expect(lateFrame.close).toHaveBeenCalledTimes(1);

    const replacementDecoder = MockVideoDecoder.instances[1]!;
    expect(replacementDecoder.state).toBe("configured");
    await expect(
      player.queueFrames(
        [{ data: new Uint8Array([2]), timestampMicros: 20, type: "delta", metadata: "delta" }],
        () => {},
      ),
    ).rejects.toThrow("No video frames were submitted to the decoder");
    expect(replacementDecoder.chunks).toHaveLength(0);

    const recoveredDecoded = jest.fn();
    const recoveredBatch = player.queueFrames(
      [{ data: new Uint8Array([3]), timestampMicros: 30, type: "key", metadata: "recovered" }],
      recoveredDecoded,
    );
    const recoveredFrame = replacementDecoder.emitFrame(30);
    await expect(recoveredBatch).resolves.toBeUndefined();
    expect(recoveredDecoded).toHaveBeenCalledWith({
      frame: recoveredFrame,
      metadata: "recovered",
    });
  });

  it("invalidates queued callbacks when an EncodingError arrives after queue drain", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;
    const decoded = jest.fn();

    const queuePromise = player.queueFrames(
      [{ data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "target" }],
      decoded,
    );
    decoder.consumeWithoutOutput();
    await expect(queuePromise).resolves.toBeUndefined();

    decoder.emitError(new DOMException("decoder failed", "EncodingError"));
    const impossibleLateFrame = decoder.emitOutput(10);

    expect(decoded).not.toHaveBeenCalled();
    expect(impossibleLateFrame.close).toHaveBeenCalledTimes(1);
  });

  it("closes queued frames that arrive after reset", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;
    const decoded = jest.fn();

    const queuePromise = player.queueFrames(
      [{ data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "stale" }],
      decoded,
    );
    expect(decoder.dequeueListenerCount()).toBe(1);
    player.resetForSeek();
    await queuePromise;

    const staleFrame = decoder.emitFrame(10);

    expect(decoder.dequeueListenerCount()).toBe(0);
    expect(decoded).not.toHaveBeenCalled();
    expect(staleFrame.close).toHaveBeenCalledTimes(1);
    expect(player.bufferedFrameCount()).toBe(0);
  });

  it("settles a queued batch and removes its dequeue listener when closed", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;

    const queuePromise = player.queueFrames(
      [{ data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "pending" }],
      () => {},
    );
    expect(decoder.dequeueListenerCount()).toBe(1);

    player.close();

    await queuePromise;
    expect(decoder.dequeueListenerCount()).toBe(0);
  });

  it("supports hardwareAcceleration override in init options", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" }, { hardwareAcceleration: "no-preference" });

    const decoder = MockVideoDecoder.instances[0]!;
    expect(MockVideoDecoder.isConfigSupported).toHaveBeenCalledWith({
      codec: "avc1.640028",
      optimizeForLatency: true,
      hardwareAcceleration: "no-preference",
    });
    expect(decoder.configuredConfig?.hardwareAcceleration).toBe("no-preference");
  });

  it("closes stale outputs and ignores stale errors from replaced or closed decoder instances", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const oldDecoder = MockVideoDecoder.instances[0]!;
    const onError = jest.fn();
    const onFrame = jest.fn();
    player.on("error", onError);
    player.on("frame", onFrame);

    player.recreateDecoder({ preserveConfig: true });
    const newDecoder = MockVideoDecoder.instances[1]!;
    expect(newDecoder.state).toBe("configured");

    // Stray output and error from the abandoned decoder must be dropped/closed cleanly.
    const strayFrame = oldDecoder.emitOutput(42);
    expect(strayFrame.close).toHaveBeenCalledTimes(1);
    expect(onFrame).not.toHaveBeenCalled();

    oldDecoder.emitError(new DOMException("stale error", "EncodingError"));
    expect(onError).not.toHaveBeenCalled();

    // New decoder continues working normally.
    const onOutput = jest.fn();
    expect(
      player.submitStreamChunk(
        {
          data: new Uint8Array([1]),
          timestampMicros: 100,
          type: "key",
          retainOutput: true,
          metadata: "fresh",
        },
        { onOutput },
      ),
    ).toBe(true);
    const freshFrame = newDecoder.emitFrame(100);
    expect(onOutput).toHaveBeenCalledWith(
      expect.objectContaining({
        frame: freshFrame,
        metadata: "fresh",
        decodeQueueSize: 0,
      }),
    );
  });

  it("emits codecReclaimed for QuotaExceededError and falls back to error when unhandled", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;
    const onReclaimed = jest.fn();
    const onError = jest.fn();
    player.on("codecReclaimed", onReclaimed);
    player.on("error", onError);

    decoder.emitError(new DOMException("hardware decoder reclaimed", "QuotaExceededError"));
    expect(onReclaimed).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    // Without a codecReclaimed listener, falls back to error event for legacy callers.
    const legacyPlayer = new VideoPlayer();
    await legacyPlayer.init({ codec: "avc1.640028" });
    const legacyDecoder = MockVideoDecoder.instances[1]!;
    const legacyError = jest.fn();
    legacyPlayer.on("error", legacyError);

    legacyDecoder.emitError(new DOMException("reclaimed", "QuotaExceededError"));
    expect(legacyError).toHaveBeenCalledTimes(1);
  });

  it("submits streaming chunks non-blockingly, closes non-retained frames immediately, and transfers only sole-owned full ArrayBuffers", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;

    const onOutput = jest.fn();
    const onProgress = jest.fn();

    const soleOwned = new Uint8Array([1, 2, 3, 4]);
    const backing = new Uint8Array([0, 9, 8, 7, 6]);
    const subarrayView = backing.subarray(1, 4);
    const nonTransferable = new Uint8Array([5, 6]);

    // Delta before keyframe is skipped.
    expect(
      player.submitStreamChunk(
        {
          data: nonTransferable,
          timestampMicros: 5,
          type: "delta",
          retainOutput: true,
          metadata: "early-delta",
        },
        { onOutput, onProgress },
      ),
    ).toBe(false);

    expect(
      player.submitStreamChunk(
        {
          data: soleOwned,
          timestampMicros: 10,
          type: "key",
          retainOutput: false,
          transferable: true,
          metadata: { seq: 1 },
        },
        { onOutput, onProgress },
      ),
    ).toBe(true);
    expect(
      player.submitStreamChunk(
        {
          data: subarrayView,
          timestampMicros: 20,
          type: "delta",
          retainOutput: true,
          transferable: true,
          metadata: { seq: 2 },
        },
        { onOutput, onProgress },
      ),
    ).toBe(true);
    expect(
      player.submitStreamChunk(
        {
          data: nonTransferable,
          timestampMicros: 30,
          type: "delta",
          retainOutput: true,
          transferable: false,
          metadata: { seq: 3 },
        },
        { onOutput, onProgress },
      ),
    ).toBe(true);

    // Transfer safety: only sole-owned full ArrayBuffer with transferable=true gets transfer list.
    expect(decoder.chunks[0]!.transfer).toEqual([soleOwned.buffer]);
    expect(decoder.chunks[1]!.transfer).toBeUndefined();
    expect(decoder.chunks[2]!.transfer).toBeUndefined();

    // Non-retained frame is immediately closed and fires onProgress instead of onOutput.
    const frame1 = decoder.emitFrame(10);
    expect(frame1.close).toHaveBeenCalledTimes(1);
    expect(onOutput).not.toHaveBeenCalled();
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { seq: 1 }, decodeQueueSize: 2 }),
    );

    // Retained frame is handed to onOutput without being closed.
    const frame2 = decoder.emitFrame(20);
    expect(frame2.close).not.toHaveBeenCalled();
    expect(onOutput).toHaveBeenCalledWith(
      expect.objectContaining({
        frame: frame2,
        metadata: { seq: 2 },
        decodeQueueSize: 1,
      }),
    );

    // cancelPendingStream discards remaining callback without resetting decoder.
    player.cancelPendingStream();
    expect(decoder.resetCount).toBe(0);
    const frame3 = decoder.emitFrame(30);
    expect(frame3.close).toHaveBeenCalledTimes(1);
    expect(onOutput).toHaveBeenCalledTimes(1);
    expect(player.bufferedFrameCount()).toBe(0);
  });

  it("honors queueFrames deadlineMs and AbortSignal without resetting the decoder", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" });
    const decoder = MockVideoDecoder.instances[0]!;

    // 1. Deadline expiry settles queueFrames without calling reset().
    const deadlineBatch = player.queueFrames(
      [{ data: new Uint8Array([1]), timestampMicros: 10, type: "key", metadata: "k1" }],
      () => {},
      { deadlineMs: performance.now() + 25 },
    );
    expect(decoder.dequeueListenerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(25);
    await expect(deadlineBatch).resolves.toBeUndefined();
    expect(decoder.dequeueListenerCount()).toBe(0);
    expect(decoder.resetCount).toBe(0);

    // 2. AbortSignal settles queueFrames synchronously and allows immediate follow-up batch.
    const controller = new AbortController();
    const abortedBatch = player.queueFrames(
      [{ data: new Uint8Array([2]), timestampMicros: 20, type: "delta", metadata: "d1" }],
      () => {},
      { signal: controller.signal },
    );
    controller.abort();
    await expect(abortedBatch).resolves.toBeUndefined();
    expect(decoder.dequeueListenerCount()).toBe(0);
    expect(decoder.resetCount).toBe(0);

    const followUp = player.queueFrames(
      [{ data: new Uint8Array([3]), timestampMicros: 30, type: "delta", metadata: "d2" }],
      () => {},
    );
    decoder.decodeQueueSize = 1;
    decoder.emitFrame(30);
    await expect(followUp).resolves.toBeUndefined();
  });

  it("lazily creates VideoDecoder on first init and caches isConfigSupported across players", async () => {
    const player1 = new VideoPlayer();
    // Lazy creation: no VideoDecoder instantiated before init().
    expect(MockVideoDecoder.instances).toHaveLength(0);

    await player1.init({ codec: "avc1.640028", codedWidth: 1920, codedHeight: 1080 });
    expect(MockVideoDecoder.instances).toHaveLength(1);
    expect(MockVideoDecoder.isConfigSupported).toHaveBeenCalledTimes(1);

    // Second player with identical config + hwAccel hits session cache (0 extra probes).
    const player2 = new VideoPlayer();
    await player2.init({ codec: "avc1.640028", codedWidth: 1920, codedHeight: 1080 });
    expect(MockVideoDecoder.instances).toHaveLength(2);
    expect(MockVideoDecoder.isConfigSupported).toHaveBeenCalledTimes(1);

    // Different hardwareAcceleration misses cache and probes once.
    const player3 = new VideoPlayer();
    await player3.init(
      { codec: "avc1.640028", codedWidth: 1920, codedHeight: 1080 },
      { hardwareAcceleration: "prefer-software" },
    );
    expect(MockVideoDecoder.isConfigSupported).toHaveBeenCalledTimes(2);
  });

  it("correlates B-frame POC reordered streaming outputs cleanly and supports flush()", async () => {
    const player = new VideoPlayer();
    await player.init({ codec: "avc1.640028" }, { hasBFrames: true });
    const decoder = MockVideoDecoder.instances[0]!;
    expect(decoder.configuredConfig?.optimizeForLatency).toBe(false);

    const outputs: Array<{ seq: number; pts: number }> = [];
    const callbacks = {
      onOutput: ({
        frame,
        metadata,
      }: {
        frame: VideoFrame;
        metadata: { seq: number; pts: number };
      }) => {
        outputs.push(metadata);
        frame.close();
      },
    };

    // Submit in decode order (I0, P3, B1, B2) with monotonic decode tokens 1..4.
    player.submitStreamChunk(
      {
        data: new Uint8Array([1]),
        timestampMicros: 1,
        type: "key",
        retainOutput: true,
        metadata: { seq: 0, pts: 0 },
      },
      callbacks,
    );
    player.submitStreamChunk(
      {
        data: new Uint8Array([2]),
        timestampMicros: 2,
        type: "delta",
        retainOutput: true,
        metadata: { seq: 1, pts: 100 },
      },
      callbacks,
    );
    player.submitStreamChunk(
      {
        data: new Uint8Array([3]),
        timestampMicros: 3,
        type: "delta",
        retainOutput: true,
        metadata: { seq: 2, pts: 33 },
      },
      callbacks,
    );
    player.submitStreamChunk(
      {
        data: new Uint8Array([4]),
        timestampMicros: 4,
        type: "delta",
        retainOutput: true,
        metadata: { seq: 3, pts: 66 },
      },
      callbacks,
    );

    expect(player.hasPendingStreamOutput()).toBe(true);

    // Emit in POC presentation order: I0 (1), B1 (3), B2 (4), P3 (2).
    decoder.emitFrame(1);
    decoder.emitFrame(3);
    decoder.emitFrame(4);
    await player.flush();
    expect(decoder.flush).toHaveBeenCalledTimes(1);
    decoder.emitFrame(2);

    expect(player.hasPendingStreamOutput()).toBe(false);
    expect(outputs).toEqual([
      { seq: 0, pts: 0 },
      { seq: 2, pts: 33 },
      { seq: 3, pts: 66 },
      { seq: 1, pts: 100 },
    ]);

    // Per WebCodecs spec, flush() resets keyframe requirement so a following delta is ignored until keyframe.
    expect(
      player.submitStreamChunk(
        {
          data: new Uint8Array([5]),
          timestampMicros: 5,
          type: "delta",
          retainOutput: true,
          metadata: { seq: 4, pts: 133 },
        },
        callbacks,
      ),
    ).toBe(false);

    // discardStreamTimestamp marks a single token discarded without resetting the decoder.
    expect(
      player.submitStreamChunk(
        {
          data: new Uint8Array([6]),
          timestampMicros: 6,
          type: "key",
          retainOutput: true,
          metadata: { seq: 5, pts: 166 },
        },
        callbacks,
      ),
    ).toBe(true);
    expect(player.hasPendingStreamTimestamp(6)).toBe(true);
    player.discardStreamTimestamp(6);
    expect(player.hasPendingStreamTimestamp(6)).toBe(false);
    const discarded = decoder.emitFrame(6);
    expect(discarded.close).toHaveBeenCalledTimes(1);
    expect(outputs).toHaveLength(4);
  });

  it("caches VideoDecoder.isConfigSupported() for configs with description and colorSpace, and reports pureDecodeMs", async () => {
    const descA = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const descASame = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const descB = new Uint8Array([1, 2, 3, 4, 5, 7]);
    const colorSpace: VideoColorSpaceInit = {
      primaries: "bt709",
      transfer: "bt709",
      matrix: "bt709",
      fullRange: false,
    };

    const p1 = new VideoPlayer();
    await p1.init({
      codec: "avc1.640028",
      codedWidth: 1920,
      codedHeight: 1080,
      description: descA,
      colorSpace,
    });
    expect(MockVideoDecoder.isConfigSupported).toHaveBeenCalledTimes(1);

    // Identical description bytes + colorSpace MUST hit the cache (no second isConfigSupported call)!
    const p2 = new VideoPlayer();
    await p2.init({
      codec: "avc1.640028",
      codedWidth: 1920,
      codedHeight: 1080,
      description: descASame,
      colorSpace: { ...colorSpace },
    });
    expect(MockVideoDecoder.isConfigSupported).toHaveBeenCalledTimes(1);

    // Different description bytes MUST miss cache.
    const p3 = new VideoPlayer();
    await p3.init({
      codec: "avc1.640028",
      codedWidth: 1920,
      codedHeight: 1080,
      description: descB,
      colorSpace,
    });
    expect(MockVideoDecoder.isConfigSupported).toHaveBeenCalledTimes(2);

    // Different colorSpace MUST miss cache.
    const p4 = new VideoPlayer();
    await p4.init({
      codec: "avc1.640028",
      codedWidth: 1920,
      codedHeight: 1080,
      description: descA,
      colorSpace: { ...colorSpace, fullRange: true },
    });
    expect(MockVideoDecoder.isConfigSupported).toHaveBeenCalledTimes(3);

    // pureDecodeMs is populated on streaming decoded frames.
    let observedPureDecodeMs: number | undefined;
    p1.submitStreamChunk(
      {
        data: new Uint8Array([9]),
        timestampMicros: 10,
        type: "key",
        retainOutput: true,
        metadata: { id: 1 },
      },
      {
        onOutput: ({ frame, pureDecodeMs }) => {
          observedPureDecodeMs = pureDecodeMs;
          frame.close();
        },
      },
    );
    MockVideoDecoder.instances[0]!.emitFrame(10);
    expect(observedPureDecodeMs).toBeGreaterThanOrEqual(0);
  });
});
