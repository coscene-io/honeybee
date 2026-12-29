// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { CompressedVideo } from "./ImageTypes";

const mockVideoPlayers: MockVideoPlayer[] = [];
const mockH264GetFrameInfo = jest.fn((data: Uint8Array) => ({
  isKeyFrame: data[4] === 0x65,
  mayNeedRewrite: data[5] === 0xfe,
}));
const mockH264RewriteForLowLatencyDecoding = jest.fn(
  (data: Uint8Array) => new Uint8Array([...data, 0xaa]),
);
const mockH265GetFrameInfo = jest.fn((data: Uint8Array) => ({
  isKeyFrame: data[4] === 0x26,
  mayNeedRewrite: false as const,
}));
const mockH265ParseDecoderConfig = jest.fn((data: Uint8Array) =>
  data[5] === 0xff ? undefined : { codec: "hev1.mock" },
);
let mockInitImpl: (() => Promise<void>) | undefined;
let mockQueueFramesImpl:
  | ((
      frames: readonly unknown[],
      onFrame: (frame: { frame: VideoFrame; metadata: unknown }) => void,
      options?: { deadlineMs?: number; signal?: AbortSignal },
    ) => void | Promise<void>)
  | undefined;
let mockSubmitStreamChunkImpl:
  | ((
      chunk: {
        data: Uint8Array;
        timestampMicros: number;
        type: "key" | "delta";
        retainOutput: boolean;
        transferable?: boolean;
        metadata: unknown;
      },
      callbacks: {
        onOutput: (frame: {
          frame: VideoFrame;
          metadata: unknown;
          decodeQueueSize: number;
        }) => void;
        onProgress?: (progress: { metadata: unknown; decodeQueueSize: number }) => void;
      },
    ) => boolean)
  | undefined;

jest.mock("@coscene-io/comlink", () => ({
  expose: jest.fn(),
  transfer: <T>(value: T) => value,
}));

jest.mock("@foxglove/den/video", () => {
  class MockedVideoPlayer {
    readonly #errorListeners = new Set<(error: Error) => void>();
    readonly #codecReclaimedListeners = new Set<(error: Error) => void>();
    public initialized = false;
    public readonly init = jest.fn(async (_config: VideoDecoderConfig, _options?: unknown) => {
      if (mockInitImpl != undefined) {
        await mockInitImpl();
      }
      this.initialized = true;
    });
    public readonly isInitialized = jest.fn(() => this.initialized);
    public readonly resetForSeek = jest.fn(() => {
      this.initialized = false;
    });
    public readonly resetStream = jest.fn(() => {
      this.initialized = false;
    });
    public readonly recreateDecoder = jest.fn((_options?: { preserveConfig?: boolean }) => {
      this.initialized = _options?.preserveConfig === true;
    });
    public readonly cancelPendingStream = jest.fn();
    public readonly discardQueuedFramesExcept = jest.fn();
    public readonly queueFrames = jest.fn(
      async (
        frames: readonly unknown[],
        onFrame: (frame: { frame: VideoFrame; metadata: unknown }) => void,
        options?: { deadlineMs?: number; signal?: AbortSignal },
      ) => {
        await mockQueueFramesImpl?.(frames, onFrame, options);
      },
    );
    public readonly submitStreamChunk = jest.fn(
      (
        chunk: {
          data: Uint8Array;
          timestampMicros: number;
          type: "key" | "delta";
          retainOutput: boolean;
          transferable?: boolean;
          metadata: unknown;
        },
        callbacks: {
          onOutput: (frame: {
            frame: VideoFrame;
            metadata: unknown;
            decodeQueueSize: number;
          }) => void;
          onProgress?: (progress: { metadata: unknown; decodeQueueSize: number }) => void;
        },
      ) => {
        if (mockSubmitStreamChunkImpl != undefined) {
          return mockSubmitStreamChunkImpl(chunk, callbacks);
        }
        return true;
      },
    );
    public readonly on = jest.fn((event: string, listener: (error: Error) => void) => {
      if (event === "error") {
        this.#errorListeners.add(listener);
      } else if (event === "codecReclaimed") {
        this.#codecReclaimedListeners.add(listener);
      }
      return this;
    });
    public readonly off = jest.fn((event: string, listener: (error: Error) => void) => {
      if (event === "error") {
        this.#errorListeners.delete(listener);
      } else if (event === "codecReclaimed") {
        this.#codecReclaimedListeners.delete(listener);
      }
      return this;
    });
    public emitError(error: Error): void {
      for (const listener of this.#errorListeners) {
        listener(error);
      }
    }
    public emitCodecReclaimed(error: Error): void {
      for (const listener of this.#codecReclaimedListeners) {
        listener(error);
      }
    }

    public constructor() {
      mockVideoPlayers.push(this);
    }
  }

  return {
    H264: {
      IsKeyframe: (data: Uint8Array) => data[4] === 0x65,
      GetFrameInfo: mockH264GetFrameInfo,
      RewriteForLowLatencyDecoding: mockH264RewriteForLowLatencyDecoding,
      ParseDecoderConfig: (data: Uint8Array) =>
        data[5] === 0xff ? undefined : { codec: "avc1.mock" },
    },
    H265: {
      IsKeyframe: jest.fn((data: Uint8Array) => data[4] === 0x26),
      GetFrameInfo: mockH265GetFrameInfo,
      ParseDecoderConfig: mockH265ParseDecoderConfig,
    },
    VideoPlayer: MockedVideoPlayer,
  };
});

type MockVideoPlayer = {
  initialized: boolean;
  init: jest.Mock<Promise<void>, [VideoDecoderConfig, unknown?]>;
  isInitialized: jest.Mock<boolean, []>;
  resetForSeek: jest.Mock<void, []>;
  resetStream: jest.Mock<void, []>;
  recreateDecoder: jest.Mock<void, [{ preserveConfig?: boolean }?]>;
  cancelPendingStream: jest.Mock<void, []>;
  discardQueuedFramesExcept: jest.Mock<void, [number?]>;
  queueFrames: jest.Mock;
  submitStreamChunk: jest.Mock;
  on: jest.Mock;
  off: jest.Mock;
  emitError: (error: Error) => void;
  emitCodecReclaimed: (error: Error) => void;
};

let service: typeof import("./WorkerImageDecoder.worker").service;

function h264Frame(sec: number, kind: "key" | "delta", marker = 0): CompressedVideo {
  return {
    format: "h264",
    data: new Uint8Array([0, 0, 0, 1, kind === "key" ? 0x65 : 0x41, marker]),
    timestamp: { sec, nsec: 0 },
    frame_id: "camera",
  };
}

function emitQueuedFrameFromCall(
  player: MockVideoPlayer,
  callIndex: number,
  frameIndex: number,
): VideoFrame {
  const call = player.queueFrames.mock.calls[callIndex]!;
  const queuedFrames = call[0] as Array<{
    metadata: { originalTimestamp: bigint; receiveTime: bigint };
  }>;
  const onFrame = call[1] as (frame: {
    frame: VideoFrame;
    metadata: { originalTimestamp: bigint; receiveTime: bigint };
  }) => void;
  const frame = { close: jest.fn() } as unknown as VideoFrame;
  onFrame({
    frame,
    metadata: queuedFrames[frameIndex]!.metadata,
  });
  return frame;
}

function emitLastQueuedFrame(player: MockVideoPlayer): VideoFrame {
  const call = player.queueFrames.mock.calls[player.queueFrames.mock.calls.length - 1]!;
  const queuedFrames = call[0] as Array<{
    metadata: { originalTimestamp: bigint; receiveTime: bigint };
  }>;
  return emitQueuedFrameFromCall(
    player,
    player.queueFrames.mock.calls.length - 1,
    queuedFrames.length - 1,
  );
}

function emitQueuedFrame(player: MockVideoPlayer, index: number): VideoFrame {
  return emitQueuedFrameFromCall(player, player.queueFrames.mock.calls.length - 1, index);
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
}

describe("WorkerImageDecoder worker video batches", () => {
  beforeEach(async () => {
    jest.resetModules();
    mockVideoPlayers.length = 0;
    jest.clearAllMocks();
    mockInitImpl = undefined;
    mockQueueFramesImpl = undefined;
    mockSubmitStreamChunkImpl = undefined;
    service = (await import("./WorkerImageDecoder.worker")).service;
  });

  afterEach(() => {
    jest.useRealTimers();
    service.resetVideoDecoder();
  });

  it("keeps a stable stream timestamp base across forward batches", async () => {
    const firstResultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      frames: [
        { frame: h264Frame(1, "key"), receiveTime: 1n },
        { frame: h264Frame(2, "delta"), receiveTime: 2n },
      ],
    });
    await flushPromises();

    const player = mockVideoPlayers[0]!;
    expect(
      player.queueFrames.mock.calls[0]![0].map(
        (frame: { timestampMicros: number }) => frame.timestampMicros,
      ),
    ).toEqual([0, 1_000_000]);
    emitLastQueuedFrame(player);
    await expect(firstResultPromise).resolves.toMatchObject({ type: "TargetFrame" });

    const secondResultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 2,
      targetFrameTimeoutMs: 1000,
      frames: [
        { frame: h264Frame(3, "key"), receiveTime: 3n },
        { frame: h264Frame(4, "delta"), receiveTime: 4n },
      ],
    });
    await flushPromises();

    expect(
      player.queueFrames.mock.calls[1]![0].map(
        (frame: { timestampMicros: number }) => frame.timestampMicros,
      ),
    ).toEqual([2_000_000, 3_000_000]);
    emitLastQueuedFrame(player);
    await expect(secondResultPromise).resolves.toMatchObject({ type: "TargetFrame" });
  });

  it("rejects a second batch while the previous batch is pending", async () => {
    const firstResultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      frames: [{ frame: h264Frame(1, "key"), receiveTime: 1n }],
    });
    await flushPromises();

    const player = mockVideoPlayers[0]!;
    expect(player.queueFrames).toHaveBeenCalledTimes(1);

    const secondResultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 2,
      targetFrameTimeoutMs: 1000,
      frames: [{ frame: h264Frame(2, "delta"), receiveTime: 2n }],
    });

    await expect(secondResultPromise).rejects.toThrow(
      "Cannot decode a new video batch while another batch is in progress",
    );
    expect(player.queueFrames).toHaveBeenCalledTimes(1);

    emitQueuedFrameFromCall(player, 0, 0);
    await expect(firstResultPromise).resolves.toMatchObject({ type: "TargetFrame" });
  });

  it("rebases after reset without reusing a decoder timestamp", async () => {
    const firstResultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      frames: [{ frame: h264Frame(5, "key"), receiveTime: 5n }],
    });
    await flushPromises();
    const player = mockVideoPlayers[0]!;
    emitLastQueuedFrame(player);
    await firstResultPromise;

    service.resetVideoDecoder();

    const secondResultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 2,
      targetFrameTimeoutMs: 1000,
      frames: [{ frame: h264Frame(5, "key"), receiveTime: 10n }],
    });
    await flushPromises();

    expect(
      player.queueFrames.mock.calls[1]![0].map(
        (frame: { timestampMicros: number }) => frame.timestampMicros,
      ),
    ).toEqual([1]);
    emitLastQueuedFrame(player);
    await expect(secondResultPromise).resolves.toMatchObject({ type: "TargetFrame" });
  });

  it("uses unique decode timestamps for duplicate original timestamps", async () => {
    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      frames: [
        { frame: h264Frame(1, "key"), receiveTime: 10n },
        { frame: h264Frame(1, "delta"), receiveTime: 20n },
      ],
    });
    await flushPromises();

    const player = mockVideoPlayers[0]!;
    expect(
      player.queueFrames.mock.calls[0]![0].map(
        (frame: { timestampMicros: number }) => frame.timestampMicros,
      ),
    ).toEqual([0, 1]);

    let settled = false;
    void resultPromise.then(() => {
      settled = true;
    });
    emitQueuedFrame(player, 0);
    await flushPromises();
    expect(settled).toBe(false);

    emitQueuedFrame(player, 1);
    await expect(resultPromise).resolves.toMatchObject({
      type: "TargetFrame",
      originalTimestamp: 1_000_000_000n,
      receiveTime: 20n,
      batchIndex: 1,
    });
  });

  it("identifies the target by batch position when publish and receive timestamps repeat", async () => {
    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      frames: [
        { frame: h264Frame(1, "key"), receiveTime: 10n },
        { frame: h264Frame(1, "delta"), receiveTime: 10n },
      ],
    });
    await flushPromises();

    const player = mockVideoPlayers[0]!;
    let settled = false;
    void resultPromise.then(() => {
      settled = true;
    });
    emitQueuedFrame(player, 0);
    await flushPromises();
    expect(settled).toBe(false);

    emitQueuedFrame(player, 1);
    await expect(resultPromise).resolves.toMatchObject({
      type: "TargetFrame",
      originalTimestamp: 1_000_000_000n,
      receiveTime: 10n,
      batchIndex: 1,
    });
  });

  it("rewrites H264 frames marked mayNeedRewrite before queueing", async () => {
    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      frames: [{ frame: h264Frame(1, "key", 0xfe), receiveTime: 1n }],
    });
    await flushPromises();

    const player = mockVideoPlayers[0]!;
    const queuedFrames = player.queueFrames.mock.calls[0]![0] as Array<{ data: Uint8Array }>;
    expect(mockH264RewriteForLowLatencyDecoding).toHaveBeenCalledWith(
      new Uint8Array([0, 0, 0, 1, 0x65, 0xfe]),
    );
    expect(queuedFrames[0]!.data).toEqual(new Uint8Array([0, 0, 0, 1, 0x65, 0xfe, 0xaa]));

    emitLastQueuedFrame(player);
    await expect(resultPromise).resolves.toMatchObject({ type: "TargetFrame" });
  });

  it("rejects empty batches and invalid timeout ranges", async () => {
    await expect(
      service.decodeVideoFrames({
        retainLateTarget: true,
        requestId: 1,
        targetFrameTimeoutMs: 30,
        frames: [],
      }),
    ).rejects.toThrow("Cannot decode an empty video batch");
    await expect(
      service.decodeVideoFrames({
        retainLateTarget: true,
        requestId: 2,
        targetFrameTimeoutMs: 100,
        anyFrameTimeoutMs: 30,
        frames: [{ frame: h264Frame(1, "key"), receiveTime: 1n }],
      }),
    ).rejects.toThrow("anyFrameTimeoutMs must be greater than or equal to targetFrameTimeoutMs");
  });

  it("anchors frame timeouts at decode submission without resetting the decoder on soft timeout", async () => {
    jest.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    mockQueueFramesImpl = async (_frames, _onFrame, options) => {
      capturedSignal = options?.signal;
      await new Promise<void>(() => {
        // Simulates a stalled WebCodecs decode queue that never emits dequeue.
      });
    };

    let settled = false;
    const resultPromise = service
      .decodeVideoFrames({
        requestId: 1,
        targetFrameTimeoutMs: 30,
        frames: [{ frame: h264Frame(1, "key"), receiveTime: 1n }],
      })
      .then((result) => {
        settled = true;
        return result;
      });
    await flushPromises();

    await jest.advanceTimersByTimeAsync(29);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    await expect(resultPromise).resolves.toEqual({ type: "Timeout", requestId: 1 });
    expect(capturedSignal?.aborted).toBe(true);
    expect(mockVideoPlayers[0]!.resetForSeek).not.toHaveBeenCalled();
  });

  it("returns an exact target that is the first output after the target timeout", async () => {
    jest.useFakeTimers();
    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 30,
      anyFrameTimeoutMs: 100,
      frames: [{ frame: h264Frame(1, "key"), receiveTime: 1n }],
    });
    await flushPromises();

    await jest.advanceTimersByTimeAsync(30);
    const targetFrame = emitLastQueuedFrame(mockVideoPlayers[0]!);

    await expect(resultPromise).resolves.toMatchObject({
      type: "TargetFrame",
      frame: targetFrame,
      originalTimestamp: 1_000_000_000n,
      receiveTime: 1n,
    });
    await expect(service.awaitTargetFrame({ requestId: 1, timeoutMs: 10_000 })).resolves.toEqual({
      type: "Aborted",
      requestId: 1,
    });
  });

  it("aborts the active batch when the decoder fails after its queue drains", async () => {
    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      frames: [{ frame: h264Frame(1, "key"), receiveTime: 1n }],
    });
    await flushPromises();

    const player = mockVideoPlayers[0]!;
    player.emitError(new DOMException("decoder failed", "EncodingError"));

    await expect(resultPromise).resolves.toEqual({ type: "Aborted", requestId: 1 });
    await expect(service.awaitTargetFrame({ requestId: 1, timeoutMs: 10_000 })).resolves.toEqual({
      type: "Aborted",
      requestId: 1,
    });
    expect(player.resetForSeek).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalled();
    jest.mocked(console.error).mockClear();
  });

  it("aborts the only late-target waiter on a post-drain decoder error", async () => {
    jest.useFakeTimers();
    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 30,
      frames: [{ frame: h264Frame(1, "key"), receiveTime: 1n }],
    });
    await flushPromises();
    await jest.advanceTimersByTimeAsync(30);
    await expect(resultPromise).resolves.toEqual({ type: "Timeout", requestId: 1 });

    const awaitTargetPromise = service.awaitTargetFrame({ requestId: 1, timeoutMs: 10_000 });
    const player = mockVideoPlayers[0]!;
    player.emitError(new DOMException("decoder failed", "EncodingError"));

    await expect(awaitTargetPromise).resolves.toEqual({ type: "Aborted", requestId: 1 });
    expect(player.resetForSeek).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalled();
    jest.mocked(console.error).mockClear();
  });

  it("aborts a late-target waiter when its timeout expires", async () => {
    jest.useFakeTimers();
    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 30,
      frames: [{ frame: h264Frame(1, "key"), receiveTime: 1n }],
    });
    await flushPromises();
    await jest.advanceTimersByTimeAsync(30);
    await expect(resultPromise).resolves.toEqual({ type: "Timeout", requestId: 1 });

    const awaitTargetPromise = service.awaitTargetFrame({ requestId: 1, timeoutMs: 100 });
    await jest.advanceTimersByTimeAsync(100);

    await expect(awaitTargetPromise).resolves.toEqual({ type: "Aborted", requestId: 1 });
    expect(mockVideoPlayers[0]!.resetForSeek).not.toHaveBeenCalled();
  });

  it("returns a decoded target immediately on arrival without waiting for the decoder queue to drain", async () => {
    let capturedSignal: AbortSignal | undefined;
    mockQueueFramesImpl = async (_frames, _onFrame, options) => {
      capturedSignal = options?.signal;
      await new Promise<void>(() => {
        // Queue drain stays pending while the target frame already arrived.
      });
    };

    const resultPromise = service.decodeVideoFrames({
      requestId: 1,
      targetFrameTimeoutMs: 30,
      frames: [{ frame: h264Frame(1, "key"), receiveTime: 1n }],
    });
    await flushPromises();

    emitLastQueuedFrame(mockVideoPlayers[0]!);
    await expect(resultPromise).resolves.toMatchObject({ type: "TargetFrame" });
    expect(capturedSignal?.aborted).toBe(true);
    expect(mockVideoPlayers[0]!.resetForSeek).not.toHaveBeenCalled();
  });

  it("preserves a reordered target that arrives before an earlier frame", async () => {
    let resolveDrain: (() => void) | undefined;
    mockQueueFramesImpl = async () => {
      await new Promise<void>((resolve) => {
        resolveDrain = resolve;
      });
    };

    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 30,
      frames: [
        { frame: h264Frame(1, "key"), receiveTime: 1n },
        { frame: h264Frame(2, "delta"), receiveTime: 2n },
      ],
    });
    await flushPromises();

    const player = mockVideoPlayers[0]!;
    const targetFrame = emitQueuedFrame(player, 1);
    const earlierFrame = emitQueuedFrame(player, 0);
    expect((earlierFrame as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);

    resolveDrain?.();
    await expect(resultPromise).resolves.toMatchObject({
      type: "TargetFrame",
      frame: targetFrame,
      receiveTime: 2n,
    });
  });

  it("handles an asynchronous queueFrames rejection", async () => {
    mockQueueFramesImpl = async () => {
      throw new Error("decoder reset");
    };

    await expect(
      service.decodeVideoFrames({
        retainLateTarget: true,
        requestId: 1,
        targetFrameTimeoutMs: 30,
        frames: [{ frame: h264Frame(1, "key"), receiveTime: 1n }],
      }),
    ).resolves.toEqual({ type: "Aborted", requestId: 1 });
    await expect(service.awaitTargetFrame({ requestId: 1, timeoutMs: 10_000 })).resolves.toEqual({
      type: "Aborted",
      requestId: 1,
    });
    expect(console.error).toHaveBeenCalled();
    jest.mocked(console.error).mockClear();
  });

  it("does not report a timeout when no frame can be submitted", async () => {
    await expect(
      service.decodeVideoFrames({
        retainLateTarget: true,
        requestId: 1,
        targetFrameTimeoutMs: 30,
        frames: [{ frame: h264Frame(1, "key", 0xff), receiveTime: 1n }],
      }),
    ).resolves.toEqual({ type: "Aborted", requestId: 1 });
    await expect(service.awaitTargetFrame({ requestId: 1, timeoutMs: 10_000 })).resolves.toEqual({
      type: "Aborted",
      requestId: 1,
    });
    expect(mockVideoPlayers[0]?.queueFrames).not.toHaveBeenCalled();
  });

  it("returns FrameOutOfOrder when a replay batch contains decreasing original timestamps", async () => {
    const result = await service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      frames: [
        { frame: h264Frame(2, "key"), receiveTime: 20n },
        { frame: h264Frame(1, "delta"), receiveTime: 10n },
      ],
    });

    expect(result).toEqual({ type: "FrameOutOfOrder", requestId: 1 });
    expect(mockVideoPlayers[0]?.resetForSeek).toHaveBeenCalled();
  });

  it.each(["key", "delta"] as const)(
    "returns FrameOutOfOrder when a new %s batch starts before the previous batch",
    async (kind) => {
      const firstResultPromise = service.decodeVideoFrames({
        retainLateTarget: true,
        requestId: 1,
        targetFrameTimeoutMs: 1000,
        frames: [{ frame: h264Frame(2, "key"), receiveTime: 20n }],
      });
      await flushPromises();
      const player = mockVideoPlayers[0]!;
      emitLastQueuedFrame(player);
      await expect(firstResultPromise).resolves.toMatchObject({ type: "TargetFrame" });

      await expect(
        service.decodeVideoFrames({
          retainLateTarget: true,
          requestId: 2,
          targetFrameTimeoutMs: 1000,
          frames: [{ frame: h264Frame(1, kind), receiveTime: 10n }],
        }),
      ).resolves.toEqual({ type: "FrameOutOfOrder", requestId: 2 });
      expect(player.queueFrames).toHaveBeenCalledTimes(1);
      expect(player.resetForSeek).toHaveBeenCalledTimes(1);
    },
  );

  it("returns an available delta intermediate at the target timeout even with Any disabled", async () => {
    jest.useFakeTimers();
    const initialized = service.decodeVideoFrames({
      requestId: 1,
      targetFrameTimeoutMs: 30,
      frames: [{ frame: h264Frame(1, "key"), receiveTime: 1n }],
    });
    await flushPromises();
    const player = mockVideoPlayers[0]!;
    const keyframe = emitLastQueuedFrame(player);
    await expect(initialized).resolves.toMatchObject({ type: "TargetFrame" });
    keyframe.close();

    const result = service.decodeVideoFrames({
      requestId: 2,
      targetFrameTimeoutMs: 30,
      anyFrameTimeoutMs: undefined,
      retainLateTarget: false,
      frames: [
        { frame: h264Frame(2, "delta"), receiveTime: 2n },
        { frame: h264Frame(3, "delta"), receiveTime: 3n },
      ],
    });
    const settled = jest.fn();
    void result.then(settled);
    await flushPromises();
    const intermediate = emitQueuedFrame(player, 0);
    await jest.advanceTimersByTimeAsync(29);
    expect(settled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({
      type: "IntermediateFrame",
      frame: intermediate,
      receiveTime: 2n,
      batchIndex: 0,
    });
    expect((intermediate as unknown as { close: jest.Mock }).close).not.toHaveBeenCalled();
    const late = emitLastQueuedFrame(player);
    expect((late as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
  });

  it("resolves awaitTargetFrame when the target frame arrives after an intermediate frame", async () => {
    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 0,
      anyFrameTimeoutMs: 1000,
      frames: [
        { frame: h264Frame(1, "key"), receiveTime: 10n },
        { frame: h264Frame(2, "delta"), receiveTime: 20n },
      ],
    });
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const player = mockVideoPlayers[0]!;
    const intermediateFrame = emitQueuedFrameFromCall(player, 0, 0);
    await expect(resultPromise).resolves.toMatchObject({
      type: "IntermediateFrame",
      originalTimestamp: 1_000_000_000n,
      receiveTime: 10n,
    });
    expect(player.discardQueuedFramesExcept).toHaveBeenLastCalledWith(1_000_000);
    expect((intermediateFrame as unknown as { close: jest.Mock }).close).not.toHaveBeenCalled();

    const awaitPromise = service.awaitTargetFrame({ requestId: 1, timeoutMs: 10_000 });
    const targetFrame = emitQueuedFrame(player, 1);
    await expect(awaitPromise).resolves.toMatchObject({
      type: "TargetFrame",
      originalTimestamp: 2_000_000_000n,
      receiveTime: 20n,
    });
    expect((targetFrame as unknown as { close: jest.Mock }).close).not.toHaveBeenCalled();
  });

  it("aborts an active exact replay batch and closes its late outputs on reset", async () => {
    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      anyFrameTimeoutMs: 1000,
      frames: [
        { frame: h264Frame(1, "key"), receiveTime: 10n },
        { frame: h264Frame(2, "delta"), receiveTime: 20n },
      ],
    });
    await flushPromises();

    const player = mockVideoPlayers[0]!;
    service.resetVideoDecoder();

    await expect(resultPromise).resolves.toMatchObject({ type: "Aborted", requestId: 1 });
    expect(player.resetForSeek).toHaveBeenCalled();
    const staleFrame = emitQueuedFrame(player, 0);
    expect((staleFrame as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
  });

  it("does not queue frames after reset interrupts decoder initialization", async () => {
    let resolveInit: (() => void) | undefined;
    mockInitImpl = async () => {
      await new Promise<void>((resolve) => {
        resolveInit = resolve;
      });
    };

    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      frames: [{ frame: h264Frame(1, "key"), receiveTime: 10n }],
    });
    await flushPromises();
    const player = mockVideoPlayers[0]!;

    service.resetVideoDecoder();
    resolveInit?.();

    await expect(resultPromise).resolves.toEqual({ type: "Aborted", requestId: 1 });
    expect(player.queueFrames).not.toHaveBeenCalled();
  });

  it("aborts pending awaitTargetFrame on decoder reset", async () => {
    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 0,
      anyFrameTimeoutMs: 1000,
      frames: [
        { frame: h264Frame(1, "key"), receiveTime: 10n },
        { frame: h264Frame(2, "delta"), receiveTime: 20n },
      ],
    });
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 0));

    emitQueuedFrame(mockVideoPlayers[0]!, 0);
    await expect(resultPromise).resolves.toMatchObject({ type: "IntermediateFrame" });

    const awaitPromise = service.awaitTargetFrame({ requestId: 1, timeoutMs: 10_000 });
    service.resetVideoDecoder();
    await expect(awaitPromise).resolves.toEqual({ type: "Aborted", requestId: 1 });
  });

  it("aborts the previous awaitTargetFrame when a new batch starts", async () => {
    const firstResultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 0,
      anyFrameTimeoutMs: 1000,
      frames: [
        { frame: h264Frame(1, "key"), receiveTime: 10n },
        { frame: h264Frame(2, "delta"), receiveTime: 20n },
      ],
    });
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const player = mockVideoPlayers[0]!;
    emitQueuedFrame(player, 0);
    await expect(firstResultPromise).resolves.toMatchObject({ type: "IntermediateFrame" });
    const awaitFirstTarget = service.awaitTargetFrame({ requestId: 1, timeoutMs: 10_000 });

    const secondResultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 2,
      targetFrameTimeoutMs: 1000,
      frames: [{ frame: h264Frame(3, "key"), receiveTime: 30n }],
    });
    await expect(awaitFirstTarget).resolves.toEqual({ type: "Aborted", requestId: 1 });
    await flushPromises();

    emitLastQueuedFrame(player);
    await expect(secondResultPromise).resolves.toMatchObject({ type: "TargetFrame" });
  });

  it("closes late non-target frames after returning an intermediate frame", async () => {
    const resultPromise = service.decodeVideoFrames({
      retainLateTarget: true,
      requestId: 1,
      targetFrameTimeoutMs: 0,
      anyFrameTimeoutMs: 1000,
      frames: [
        { frame: h264Frame(1, "key"), receiveTime: 10n },
        { frame: h264Frame(2, "delta"), receiveTime: 20n },
        { frame: h264Frame(3, "delta"), receiveTime: 30n },
      ],
    });
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const player = mockVideoPlayers[0]!;
    emitQueuedFrame(player, 0);
    await expect(resultPromise).resolves.toMatchObject({ type: "IntermediateFrame" });

    const lateNonTarget = emitQueuedFrame(player, 1);
    expect((lateNonTarget as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
  });
  it.each(["intermediate", "timeout"])(
    "playback %s closes late outputs without retaining a target",
    async (resultKind) => {
      jest.useFakeTimers();
      const promise = service.decodeVideoFrames({
        retainLateTarget: false,
        requestId: 1,
        targetFrameTimeoutMs: 30,
        anyFrameTimeoutMs: 100,
        frames: [
          { frame: h264Frame(1, "key"), receiveTime: 1n },
          { frame: h264Frame(2, "delta"), receiveTime: 2n },
        ],
      });
      await flushPromises();
      const player = mockVideoPlayers[0]!;
      if (resultKind === "intermediate") {
        emitQueuedFrame(player, 0);
      }
      await jest.advanceTimersByTimeAsync(100);
      await expect(promise).resolves.toMatchObject({
        type: resultKind === "intermediate" ? "IntermediateFrame" : "Timeout",
      });
      const late = emitLastQueuedFrame(player);
      expect((late as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
      expect(player.discardQueuedFramesExcept).toHaveBeenLastCalledWith(undefined);
      await expect(
        service.awaitTargetFrame({ requestId: 1, timeoutMs: 100 }),
      ).resolves.toMatchObject({ type: "Aborted" });
    },
  );

  it("reuses pre-parsed frameInfo without rescanning NALUs and honors shared-buffer transfer safety", async () => {
    const sharedBacking = new Uint8Array([0, 0, 0, 1, 0x65, 0, 0, 0, 0, 1, 0x41, 0]);
    const sharedView1 = sharedBacking.subarray(0, 6);
    const sharedView2 = sharedBacking.subarray(6, 12);
    const soleOwned = new Uint8Array([0, 0, 0, 1, 0x41, 0]);

    const resultPromise = service.decodeVideoFrames({
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      h264HardwareAcceleration: "no-preference",
      frames: [
        {
          frame: {
            format: "h264",
            data: sharedView1,
            timestamp: { sec: 1, nsec: 0 },
            frame_id: "camera",
          },
          receiveTime: 1n,
          frameInfo: { type: "key", mayNeedRewrite: false },
        },
        {
          frame: {
            format: "h264",
            data: sharedView2,
            timestamp: { sec: 2, nsec: 0 },
            frame_id: "camera",
          },
          receiveTime: 2n,
          frameInfo: { type: "delta", mayNeedRewrite: false },
        },
        {
          frame: {
            format: "h264",
            data: soleOwned,
            timestamp: { sec: 3, nsec: 0 },
            frame_id: "camera",
          },
          receiveTime: 3n,
          frameInfo: { type: "delta", mayNeedRewrite: false },
        },
      ],
    });
    await flushPromises();

    const player = mockVideoPlayers[0]!;
    expect(mockH264GetFrameInfo).not.toHaveBeenCalled();
    expect(player.init).toHaveBeenCalledWith(
      { codec: "avc1.mock" },
      { hardwareAcceleration: "no-preference" },
    );
    const queuedFrames = player.queueFrames.mock.calls[0]![0] as Array<{ transferable?: boolean }>;
    expect(queuedFrames.map((f) => f.transferable)).toEqual([false, false, true]);

    emitLastQueuedFrame(player);
    await expect(resultPromise).resolves.toMatchObject({ type: "TargetFrame" });
  });

  it("keeps HEVC on default prefer-hardware even when h264HardwareAcceleration is set", async () => {
    const hevcFrame: CompressedVideo = {
      format: "h265",
      data: new Uint8Array([0, 0, 0, 1, 0x26, 0]),
      timestamp: { sec: 1, nsec: 0 },
      frame_id: "camera",
    };

    const resultPromise = service.decodeVideoFrames({
      requestId: 1,
      targetFrameTimeoutMs: 1000,
      h264HardwareAcceleration: "no-preference",
      frames: [{ frame: hevcFrame, receiveTime: 1n }],
    });
    await flushPromises();

    const player = mockVideoPlayers[0]!;
    expect(mockH265GetFrameInfo).toHaveBeenCalledTimes(1);
    // Called without an options override so VideoPlayer uses its default "prefer-hardware".
    expect(player.init).toHaveBeenCalledWith({ codec: "hev1.mock" });

    emitLastQueuedFrame(player);
    await expect(resultPromise).resolves.toMatchObject({ type: "TargetFrame" });
  });

  describe("streaming MessagePort API", () => {
    function createMockPort(): {
      port: MessagePort;
      postMessage: jest.Mock;
      close: jest.Mock;
    } {
      const postMessage = jest.fn();
      const close = jest.fn();
      return {
        port: { postMessage, close } as unknown as MessagePort,
        postMessage,
        close,
      };
    }

    it("streams retained decoded-frame (with transfer) and non-retained progress messages while reusing frameInfo", async () => {
      const { port, postMessage } = createMockPort();
      service.initStreamPort(port);

      const frame0 = h264Frame(1, "key");
      const frame1 = h264Frame(2, "delta");

      await service.submitStreamChunks({
        epoch: 1,
        chunks: [
          {
            frame: frame0,
            receiveTimeNs: 1_000n,
            frameSeq: 10,
            retainOutput: false,
            frameInfo: { type: "key", mayNeedRewrite: false },
          },
          {
            frame: frame1,
            receiveTimeNs: 2_000n,
            frameSeq: 11,
            retainOutput: true,
            frameInfo: { type: "delta", mayNeedRewrite: false },
          },
        ],
      });

      const player = mockVideoPlayers[0]!;
      expect(mockH264GetFrameInfo).not.toHaveBeenCalled();
      expect(player.submitStreamChunk).toHaveBeenCalledTimes(2);

      // Fire onProgress for chunk 0 and onOutput for chunk 1.
      const call0 = player.submitStreamChunk.mock.calls[0]!;
      const call1 = player.submitStreamChunk.mock.calls[1]!;
      call0[1].onProgress({ metadata: call0[0].metadata, decodeQueueSize: 1 });

      const decodedVideoFrame = { close: jest.fn() } as unknown as VideoFrame;
      call1[1].onOutput({
        frame: decodedVideoFrame,
        metadata: call1[0].metadata,
        decodeQueueSize: 0,
      });

      expect(postMessage).toHaveBeenNthCalledWith(1, {
        type: "progress",
        epoch: 1,
        lastCompletedFrameSeq: 10,
        decodeQueueSize: 1,
      });
      expect(postMessage).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          type: "decoded-frame",
          epoch: 1,
          frameSeq: 11,
          receiveTimeNs: 2_000n,
          originalTimestampNs: 2_000_000_000n,
          frame: decodedVideoFrame,
          decodeQueueSize: 0,
        }),
        [decodedVideoFrame],
      );
      expect((decodedVideoFrame as unknown as { close: jest.Mock }).close).not.toHaveBeenCalled();

      // A stale-epoch onOutput after resetStream closes its frame instead of posting.
      service.resetStream(2);
      const staleFrame = { close: jest.fn() } as unknown as VideoFrame;
      call1[1].onOutput({
        frame: staleFrame,
        metadata: call1[0].metadata,
        decodeQueueSize: 0,
      });
      expect((staleFrame as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
      expect(postMessage).toHaveBeenCalledTimes(2);
    });

    it("serializes concurrent submitStreamChunks and drops queued pre-reset batches on same-epoch resetStream", async () => {
      const { port } = createMockPort();
      service.initStreamPort(port);

      let resolveInit: (() => void) | undefined;
      mockInitImpl = async () => {
        await new Promise<void>((resolve) => {
          resolveInit = resolve;
        });
      };

      const call1 = service.submitStreamChunks({
        epoch: 1,
        chunks: [
          { frame: h264Frame(1, "key"), receiveTimeNs: 1n, frameSeq: 1, retainOutput: true },
        ],
      });
      const call2 = service.submitStreamChunks({
        epoch: 1,
        chunks: [
          { frame: h264Frame(2, "delta"), receiveTimeNs: 2n, frameSeq: 2, retainOutput: true },
        ],
      });
      await flushPromises();

      // Reset with the SAME epoch before init resolves: both pre-reset calls must be skipped.
      service.resetStream(1);
      resolveInit?.();
      await Promise.all([call1, call2]);

      const player = mockVideoPlayers[0]!;
      expect(player.submitStreamChunk).not.toHaveBeenCalled();

      // Post-reset submission runs cleanly.
      mockInitImpl = undefined;
      await service.submitStreamChunks({
        epoch: 1,
        chunks: [
          { frame: h264Frame(3, "key"), receiveTimeNs: 3n, frameSeq: 3, retainOutput: true },
        ],
      });
      expect(player.submitStreamChunk).toHaveBeenCalledTimes(1);
    });

    it("posts out-of-order, decoder-error, and codec-reclaimed once without duplicates", async () => {
      const { port, postMessage } = createMockPort();
      service.initStreamPort(port);

      await service.submitStreamChunks({
        epoch: 1,
        chunks: [
          { frame: h264Frame(5, "key"), receiveTimeNs: 5n, frameSeq: 1, retainOutput: true },
        ],
      });
      const player = mockVideoPlayers[0]!;

      // 1. Out-of-order frame resets stream and posts out-of-order.
      await service.submitStreamChunks({
        epoch: 1,
        chunks: [
          { frame: h264Frame(4, "delta"), receiveTimeNs: 4n, frameSeq: 2, retainOutput: true },
        ],
      });
      expect(player.resetStream).toHaveBeenCalledTimes(1);
      expect(postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: "out-of-order", epoch: 1, frameSeq: 2 }),
      );

      // 2. Synchronous throw after VideoPlayer emits codecReclaimed posts ONLY ONE codec-reclaimed.
      await service.submitStreamChunks({
        epoch: 2,
        chunks: [
          { frame: h264Frame(6, "key"), receiveTimeNs: 6n, frameSeq: 3, retainOutput: true },
        ],
      });
      postMessage.mockClear();
      mockSubmitStreamChunkImpl = () => {
        const err = new DOMException("hardware decoder reclaimed", "QuotaExceededError");
        player.emitCodecReclaimed(err);
        throw err;
      };
      await service.submitStreamChunks({
        epoch: 2,
        chunks: [
          { frame: h264Frame(7, "delta"), receiveTimeNs: 7n, frameSeq: 4, retainOutput: true },
        ],
      });
      expect(player.recreateDecoder).toHaveBeenCalledWith({ preserveConfig: true });
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: "codec-reclaimed", epoch: 2, frameSeq: 4 }),
      );
      expect(console.warn).toHaveBeenCalled();
      jest.mocked(console.warn).mockClear();

      // 3. Explicit recreateDecoder updates epoch and abandons old decoder.
      service.recreateDecoder(3);
      expect(player.recreateDecoder).toHaveBeenLastCalledWith();

      // 4. Async decoder-error posts decoder-error and resets stream.
      postMessage.mockClear();
      player.emitError(new DOMException("decode failure", "EncodingError"));
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: "decoder-error", epoch: 3, message: "decode failure" }),
      );
      expect(console.error).toHaveBeenCalled();
      jest.mocked(console.error).mockClear();
    });
  });

  describe("decodeRawImageToBitmap", () => {
    it("isolates scratch pixel buffers across overlapping concurrent decodes so pixels are never corrupted", async () => {
      const originalImageData = (globalThis as { ImageData?: unknown }).ImageData;
      const originalCreateImageBitmap = (globalThis as { createImageBitmap?: unknown })
        .createImageBitmap;

      class ZeroCopyImageData {
        public readonly data: Uint8ClampedArray;
        public readonly width: number;
        public readonly height: number;
        public constructor(
          dataOrWidth: Uint8ClampedArray | number,
          width: number,
          height?: number,
        ) {
          if (dataOrWidth instanceof Uint8ClampedArray) {
            this.data = dataOrWidth;
            this.width = width;
            this.height = height ?? 1;
          } else {
            this.width = dataOrWidth;
            this.height = width;
            this.data = new Uint8ClampedArray(this.width * this.height * 4);
          }
        }
      }

      const pendingBitmaps: Array<{
        imageData: ZeroCopyImageData;
        resolve: (bitmap: ImageBitmap) => void;
      }> = [];

      (globalThis as unknown as { ImageData: typeof ZeroCopyImageData }).ImageData =
        ZeroCopyImageData;
      (
        globalThis as unknown as {
          createImageBitmap: (img: ZeroCopyImageData) => Promise<ImageBitmap>;
        }
      ).createImageBitmap = async (img: ZeroCopyImageData) =>
        await new Promise<ImageBitmap>((resolve) => {
          pendingBitmaps.push({ imageData: img, resolve });
        });

      try {
        const makeRaw = (r: number, g: number, b: number) => ({
          timestamp: { sec: 0, nsec: 0 },
          frame_id: "cam",
          width: 2,
          height: 1,
          encoding: "rgb8",
          step: 6,
          data: new Uint8Array([r, g, b, r, g, b]),
        });

        // Start two concurrent RawImage decodes BEFORE either createImageBitmap resolves.
        const p1 = service.decodeRawImageToBitmap(makeRaw(255, 0, 0), {});
        const p2 = service.decodeRawImageToBitmap(makeRaw(0, 0, 255), {});

        expect(pendingBitmaps).toHaveLength(2);
        // Distinct backing buffers: Call 2 MUST NOT have overwritten Call 1's ImageData pixels!
        expect(pendingBitmaps[0]!.imageData.data.buffer).not.toBe(
          pendingBitmaps[1]!.imageData.data.buffer,
        );
        expect(Array.from(pendingBitmaps[0]!.imageData.data)).toEqual([
          255, 0, 0, 255, 255, 0, 0, 255,
        ]);
        expect(Array.from(pendingBitmaps[1]!.imageData.data)).toEqual([
          0, 0, 255, 255, 0, 0, 255, 255,
        ]);

        const bmp1 = { width: 2, height: 1, close: jest.fn() } as unknown as ImageBitmap;
        const bmp2 = { width: 2, height: 1, close: jest.fn() } as unknown as ImageBitmap;
        pendingBitmaps[0]!.resolve(bmp1);
        pendingBitmaps[1]!.resolve(bmp2);
        expect(await Promise.all([p1, p2])).toEqual([bmp1, bmp2]);
      } finally {
        (globalThis as { ImageData?: unknown }).ImageData = originalImageData;
        (globalThis as { createImageBitmap?: unknown }).createImageBitmap =
          originalCreateImageBitmap;
      }
    });

    it("caps pooled raw scratch buffers at 1 and frees the scratch buffer after 5s idle", async () => {
      const originalImageData = (globalThis as { ImageData?: unknown }).ImageData;
      const originalCreateImageBitmap = (globalThis as { createImageBitmap?: unknown })
        .createImageBitmap;

      class ZeroCopyImageData {
        public readonly data: Uint8ClampedArray;
        public readonly width: number;
        public readonly height: number;
        public constructor(
          dataOrWidth: Uint8ClampedArray | number,
          width: number,
          height?: number,
        ) {
          if (dataOrWidth instanceof Uint8ClampedArray) {
            this.data = dataOrWidth;
            this.width = width;
            this.height = height ?? 1;
          } else {
            this.width = dataOrWidth;
            this.height = width;
            this.data = new Uint8ClampedArray(this.width * this.height * 4);
          }
        }
      }

      const observedBuffers: ArrayBufferLike[] = [];
      (globalThis as unknown as { ImageData: typeof ZeroCopyImageData }).ImageData =
        ZeroCopyImageData;
      (
        globalThis as unknown as {
          createImageBitmap: (img: ZeroCopyImageData) => Promise<ImageBitmap>;
        }
      ).createImageBitmap = async (img: ZeroCopyImageData) => {
        observedBuffers.push(img.data.buffer);
        return { width: img.width, height: img.height, close: jest.fn() };
      };

      jest.useFakeTimers();
      try {
        // Flush any buffer left pooled by prior tests.
        jest.advanceTimersByTime(5_000);

        const raw = {
          timestamp: { sec: 0, nsec: 0 },
          frame_id: "cam",
          width: 4,
          height: 2,
          encoding: "rgb8",
          step: 12,
          data: new Uint8Array(24).fill(120),
        };

        await service.decodeRawImageToBitmap(raw, {});
        await service.decodeRawImageToBitmap(raw, {});
        // Sequential decodes within 5s reuse the single pooled scratch buffer (0 realloc churn).
        expect(observedBuffers).toHaveLength(2);
        expect(observedBuffers[1]).toBe(observedBuffers[0]);

        // After 5s idle, the pooled scratch buffer is freed -> next decode allocates a fresh buffer.
        jest.advanceTimersByTime(5_000);
        await service.decodeRawImageToBitmap(raw, {});
        expect(observedBuffers).toHaveLength(3);
        expect(observedBuffers[2]).not.toBe(observedBuffers[0]);

        // Clear timer cleanly before leaving fake timers.
        jest.advanceTimersByTime(5_000);
      } finally {
        jest.useRealTimers();
        (globalThis as { ImageData?: unknown }).ImageData = originalImageData;
        (globalThis as { createImageBitmap?: unknown }).createImageBitmap =
          originalCreateImageBitmap;
      }
    });
  });
});
