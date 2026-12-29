// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { NalFlags, VideoPlayer } from "@foxglove/den/video";

import { DecodePoolWorkerRuntime } from "./DecodePoolWorkerRuntime";
import {
  DEFAULT_GLOBAL_GOP_RING_BYTES,
  DecodeWorkerPool,
  computeWorkerGopRingBytes,
  defaultMaxWorkers,
} from "./DecodeWorkerPool";
import { HardwareDecoderBroker } from "./HardwareDecoderBroker";
import type { TopicDecoderEvent } from "./types";

// Real libx264 (bf=2) packets from inspectVideoPacket.test.ts
const H264_BFRAME_KEY = Uint8Array.from(
  Buffer.from(
    "00000109100000016764000aacd94426c044000003000400000300283c48965800000168ebe3cb22c00000016588840012fffee8c9fccb2b2fe3d437b34629b349a71cc23d1d23feb907664bc821c159078b89c1",
    "hex",
  ),
);
const H264_P_FRAME = Uint8Array.from(Buffer.from("0000010930000001419a236c411ffeb52bef", "hex"));
const H264_B_FRAME = Uint8Array.from(Buffer.from("0000010950000001419e4178821f02c7", "hex"));

// Non-low-latency H.264 Baseline SPS (no VUI) + PPS + IDR
const H264_NON_LL_KEY = new Uint8Array([
  0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x0a, 0xf8, 0x41, 0xa2, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c,
  0x80, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84,
]);

class MockVideoFrame {
  public readonly close = jest.fn();
  public readonly codedWidth = 1920;
  public readonly codedHeight = 1080;

  public constructor(public readonly timestamp: number) {}
}

class MockEncodedVideoChunk {
  public readonly type: "key" | "delta";
  public readonly data: Uint8Array;
  public readonly timestamp: number;
  public readonly transfer: ArrayBuffer[] | undefined;

  public constructor(init: EncodedVideoChunkInit & { transfer?: ArrayBuffer[] }) {
    this.type = init.type;
    this.data = new Uint8Array(
      init.data instanceof ArrayBuffer
        ? init.data
        : new Uint8Array(
            (init.data as ArrayBufferView).buffer,
            (init.data as ArrayBufferView).byteOffset,
            (init.data as ArrayBufferView).byteLength,
          ),
    );
    this.timestamp = init.timestamp;
    this.transfer = init.transfer;
  }
}

class MockVideoDecoder {
  public static readonly instances: MockVideoDecoder[] = [];
  public static isConfigSupported = jest.fn<Promise<VideoDecoderSupport>, [VideoDecoderConfig]>(
    async (config) => ({ supported: true, config }),
  );
  public static autoEmitOnFlush = false;

  public state: CodecState = "unconfigured";
  public decodeQueueSize = 0;
  public readonly chunks: MockEncodedVideoChunk[] = [];
  public readonly bufferedTimestamps: number[] = [];
  public configuredConfig: VideoDecoderConfig | undefined;
  public flushCount = 0;
  public needsKeyframe = true;
  public decodeError: Error | undefined;

  public constructor(private readonly init: VideoDecoderInit) {
    MockVideoDecoder.instances.push(this);
  }

  public configure(config: VideoDecoderConfig): void {
    this.configuredConfig = config;
    this.state = "configured";
    this.needsKeyframe = true;
  }

  public decode(chunk: MockEncodedVideoChunk): void {
    if (this.decodeError != undefined) {
      throw this.decodeError;
    }
    if (chunk.type === "key") {
      this.needsKeyframe = false;
    } else if (this.needsKeyframe) {
      // Enforce W3C WebCodecs spec §3.3: delta after configure() or flush() throws DataError!
      throw new DOMException(
        "Failed to execute 'decode' on 'VideoDecoder': A key frame is required after configure() or flush().",
        "DataError",
      );
    }
    this.chunks.push(chunk);
    this.bufferedTimestamps.push(chunk.timestamp);
    this.decodeQueueSize++;
  }

  public emitOutput(timestamp: number): MockVideoFrame {
    const idx = this.bufferedTimestamps.indexOf(timestamp);
    if (idx >= 0) {
      this.bufferedTimestamps.splice(idx, 1);
    }
    this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1);
    const frame = new MockVideoFrame(timestamp);
    this.init.output(frame as unknown as VideoFrame);
    return frame;
  }

  public emitError(error: DOMException): void {
    this.state = "closed";
    this.decodeQueueSize = 0;
    this.init.error(error);
  }

  public async flush(): Promise<void> {
    this.flushCount++;
    this.needsKeyframe = true;
    if (MockVideoDecoder.autoEmitOnFlush) {
      const pending = [...this.bufferedTimestamps];
      for (const ts of pending) {
        this.emitOutput(ts);
      }
    }
  }

  public reset(): void {
    this.state = "unconfigured";
    this.decodeQueueSize = 0;
    this.needsKeyframe = true;
    this.bufferedTimestamps.length = 0;
  }

  public close(): void {
    this.state = "closed";
    this.decodeQueueSize = 0;
    this.bufferedTimestamps.length = 0;
  }
}

class InProcessPort {
  readonly #listeners = new Set<(event: MessageEvent) => void>();
  public peer?: InProcessPort;
  public closed = false;
  public throwOnPost = false;
  public postedTransfers: Transferable[][] = [];

  public addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    if (type === "message") {
      this.#listeners.add(listener);
    }
  }

  public removeEventListener(type: string, listener: (event: MessageEvent) => void): void {
    if (type === "message") {
      this.#listeners.delete(listener);
    }
  }

  public start(): void {
    // no-op
  }

  public postMessage(message: unknown, transfer?: Transferable[]): void {
    if (this.throwOnPost) {
      throw new Error("port closed");
    }
    if (this.closed || this.peer == undefined || this.peer.closed) {
      return;
    }
    if (transfer != undefined) {
      this.postedTransfers.push([...transfer]);
    }
    const event = { data: message } as MessageEvent;
    for (const listener of [...this.peer.#listeners]) {
      listener(event);
    }
  }

  public close(): void {
    this.closed = true;
    this.#listeners.clear();
  }
}

function createInProcessChannel(): { port1: MessagePort; port2: MessagePort } {
  const port1 = new InProcessPort();
  const port2 = new InProcessPort();
  port1.peer = port2;
  port2.peer = port1;
  return {
    port1: port1 as unknown as MessagePort,
    port2: port2 as unknown as MessagePort,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 24; i++) {
    await Promise.resolve();
  }
}

describe("DecodeWorkerPool + DecodePoolWorkerRuntime", () => {
  let originalVideoDecoder: unknown;
  let originalEncodedVideoChunk: unknown;
  let nowMs = 1000;
  let runtimes: DecodePoolWorkerRuntime[] = [];

  function createPool(options?: {
    maxWorkers?: number;
    hwCap?: number;
    maxGopRingBytes?: number;
    diagnosticsFlushIntervalMs?: number;
  }): DecodeWorkerPool {
    return new DecodeWorkerPool({
      maxWorkers: options?.maxWorkers ?? 2,
      broker: new HardwareDecoderBroker({ defaultHwCap: options?.hwCap ?? 8 }),
      createMessageChannel: createInProcessChannel,
      createWorker: () => {
        const runtime = new DecodePoolWorkerRuntime({
          maxGopRingBytes: options?.maxGopRingBytes,
          diagnosticsFlushIntervalMs: options?.diagnosticsFlushIntervalMs ?? 250,
          now: () => nowMs,
        });
        runtimes.push(runtime);
        return {
          postMessage: (msg: unknown) => {
            runtime.handleBootstrapMessage(msg);
          },
          terminate: () => {
            runtime.dispose();
          },
        };
      },
    });
  }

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
    nowMs = 1000;
    runtimes = [];
    MockVideoDecoder.instances.length = 0;
    MockVideoDecoder.isConfigSupported.mockClear();
    MockVideoDecoder.autoEmitOnFlush = false;
    VideoPlayer.ClearConfigSupportCache();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("keeps a live H.264 slot occupied across priority changes until its decoder is closed", async () => {
    const pool = createPool({ maxWorkers: 2, hwCap: 1 });
    const submit = async (
      session: ReturnType<typeof pool.openSession>,
      priority: "hero" | "thumbnail",
      seq: number,
    ) => {
      const hwAccel = pool.broker.acquireHint(session.topic, "h264", priority);
      session.submitBatch({
        epoch: 1,
        hwAccel,
        items: [
          {
            frameSeq: seq,
            receiveTimeNs: BigInt(seq) * 1_000_000n,
            format: "h264",
            data: H264_NON_LL_KEY,
            nalFlags: 0,
            retainOutput: true,
            gopId: seq,
          },
        ],
      });
      await flushMicrotasks();
    };
    const thumb = pool.openSession("/thumb", jest.fn());
    const hero = pool.openSession("/hero", jest.fn());
    await submit(thumb, "thumbnail", 1);
    await submit(hero, "hero", 1);
    const [first, second] = MockVideoDecoder.instances;
    expect(first?.configuredConfig?.hardwareAcceleration).toBe("prefer-hardware");
    expect(second?.configuredConfig?.hardwareAcceleration).toBe("prefer-software");
    pool.broker.updatePriority("/thumb", "hidden");
    const other = pool.openSession("/other", jest.fn());
    await submit(other, "hero", 1);
    expect(MockVideoDecoder.instances[2]?.configuredConfig?.hardwareAcceleration).toBe(
      "prefer-software",
    );
    expect(first?.state).toBe("configured");
    thumb.close();
    expect(first?.state).toBe("closed");
    const next = pool.openSession("/next", jest.fn());
    await submit(next, "hero", 1);
    expect(MockVideoDecoder.instances[3]?.configuredConfig?.hardwareAcceleration).toBe(
      "prefer-hardware",
    );
    pool.dispose();
  });

  it("shards 12 topics across fixed maxWorkers=3 and never detaches caller source ArrayBuffers", async () => {
    const pool = createPool({ maxWorkers: 3 });
    expect(pool.getWorkerCount()).toBe(0);

    const sessions = Array.from({ length: 12 }, (_, idx) =>
      pool.openSession(`/cam${idx}`, () => {}),
    );
    expect(pool.getWorkerCount()).toBe(3);

    // Caller owns source buffer (simulating CachingIterableSource); submitBatch MUST NOT detach it.
    const sourceBacking = new Uint8Array(H264_NON_LL_KEY.length + 16);
    sourceBacking.set(H264_NON_LL_KEY, 8);
    const sourceSlice = sourceBacking.subarray(8, 8 + H264_NON_LL_KEY.length);
    const originalCopy = sourceSlice.slice();

    sessions[0]!.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 1,
          receiveTimeNs: 1_000_000n,
          publishTimeNs: 1_000_000n,
          format: "h264",
          data: sourceSlice,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();

    // Source buffer must remain non-detached and byte-identical.
    expect(sourceBacking.buffer.byteLength).toBe(H264_NON_LL_KEY.length + 16);
    expect(sourceSlice).toEqual(originalCopy);

    // Rewritten SPS chunk should transfer its exact-sized buffer zero-copy into EncodedVideoChunk.
    const decoder = MockVideoDecoder.instances[0]!;
    expect(decoder.chunks).toHaveLength(1);
    expect(decoder.chunks[0]!.transfer).toHaveLength(1);

    pool.dispose();
  });

  it("decodes B-frame (bf=2) streams with zero false out-of-order resets, zero SPS rewrite, POC correlation, and idle flush", async () => {
    const pool = createPool({ maxWorkers: 2 });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_bf", (ev) => events.push(ev));

    // Submit decode order: I0 (PTS 0), P3 (PTS 100ms), B1 (PTS 33ms), B2 (PTS 66ms)
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 10,
          receiveTimeNs: 100_000_000n,
          publishTimeNs: 0n,
          format: "h264",
          data: H264_BFRAME_KEY,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
        {
          frameSeq: 11,
          receiveTimeNs: 133_000_000n,
          publishTimeNs: 100_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
        {
          frameSeq: 12,
          receiveTimeNs: 166_000_000n,
          publishTimeNs: 33_000_000n, // PTS dip < 100ms!
          format: "h264",
          data: H264_B_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
        {
          frameSeq: 13,
          receiveTimeNs: 200_000_000n,
          publishTimeNs: 66_000_000n,
          format: "h264",
          data: H264_B_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();

    const decoder = MockVideoDecoder.instances[0]!;
    expect(decoder.configuredConfig?.optimizeForLatency).toBe(false);
    expect(decoder.chunks).toHaveLength(4);
    // Zero out-of-order resets!
    expect(events.filter((e) => e.type === "out-of-order")).toHaveLength(0);
    // B-frame SPS MUST NOT be rewritten (chunk 0 data equals original keyframe bytes).
    expect(decoder.chunks[0]!.data).toEqual(H264_BFRAME_KEY);

    // Emit in POC order: I0 (token 1), B1 (token 3), B2 (token 4); leave P3 (token 2) buffered.
    decoder.emitOutput(1);
    decoder.emitOutput(3);
    decoder.emitOutput(4);

    // Advance 60ms idle watchdog -> drains P3 via an EPHEMERAL decoder without calling flush() on live decoder!
    MockVideoDecoder.autoEmitOnFlush = true;
    await jest.advanceTimersByTimeAsync(60);
    await flushMicrotasks();
    expect(decoder.flushCount).toBe(0);
    expect(decoder.needsKeyframe).toBe(false);
    expect(MockVideoDecoder.instances).toHaveLength(2);
    expect(MockVideoDecoder.instances[1]!.flushCount).toBe(1);
    expect(MockVideoDecoder.instances[1]!.state).toBe("closed");

    const decodedEvents = events.filter(
      (e): e is Extract<TopicDecoderEvent, { type: "decoded-frame" }> => e.type === "decoded-frame",
    );
    expect(decodedEvents.map((e) => ({ seq: e.frameSeq, pts: e.originalTimestampNs }))).toEqual([
      { seq: 10, pts: 0n },
      { seq: 12, pts: 33_000_000n },
      { seq: 13, pts: 66_000_000n },
      { seq: 11, pts: 100_000_000n },
    ]);
    for (const ev of decodedEvents) {
      ev.frame.close();
    }

    // Resuming playback with delta frames after ephemeral drain MUST NOT throw keyframe-required!
    // And when live decoder later shifts out its buffered duplicate P3 (token 2), it closes silently.
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 14,
          receiveTimeNs: 233_000_000n,
          publishTimeNs: 200_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();
    expect(events.filter((e) => e.type === "decoder-error")).toHaveLength(0);
    const duplicateFromLiveDpb = decoder.emitOutput(2);
    expect(duplicateFromLiveDpb.close).toHaveBeenCalledTimes(1);
    decoder.emitOutput(5);
    const resumedFrame = events.find(
      (e): e is Extract<TopicDecoderEvent, { type: "decoded-frame" }> =>
        e.type === "decoded-frame" && e.frameSeq === 14,
    );
    expect(resumedFrame).toBeDefined();
    resumedFrame!.frame.close();

    // True backward receiveTimeNs regression DOES emit out-of-order.
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 15,
          receiveTimeNs: 50_000_000n,
          publishTimeNs: 50_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();
    expect(events.some((e) => e.type === "out-of-order" && e.frameSeq === 15)).toBe(true);

    pool.dispose();
  });

  it("coalesces non-retained progress IPC and piggybacks droppedSinceLast onto decoded-frame", async () => {
    const pool = createPool({ maxWorkers: 1 });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_fast", (ev) => events.push(ev));

    // Submit 6 frames: 5 non-retained + 1 retained (high queue depth > 2 during first 3 outputs).
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      items: Array.from({ length: 6 }, (_, i) => ({
        frameSeq: i + 1,
        receiveTimeNs: BigInt((i + 1) * 10_000_000),
        publishTimeNs: BigInt((i + 1) * 10_000_000),
        format: "h264" as const,
        data: i === 0 ? H264_NON_LL_KEY : H264_P_FRAME,
        nalFlags: 0,
        retainOutput: i === 5,
        gopId: 1,
      })),
    });
    await flushMicrotasks();
    const decoder = MockVideoDecoder.instances[0]!;

    // Emit tokens 1, 2, 3 within 2ms while decodeQueueSize stays > 2 (5, 4, 3).
    // First output triggers immediate progress because lastProgressEmitMs=0; next 2 are coalesced!
    nowMs = 1000;
    decoder.emitOutput(1); // queueSize=5 -> nowMs - 0 >= 16 -> emits 1 progress
    nowMs = 1002;
    decoder.emitOutput(2); // queueSize=4 -> coalesced
    nowMs = 1004;
    decoder.emitOutput(3); // queueSize=3 -> coalesced

    expect(events.filter((e) => e.type === "progress")).toHaveLength(1);

    // Emit token 6 (retained) -> piggybacks droppedSinceLast=2 onto decoded-frame without extra progress!
    nowMs = 1006;
    decoder.emitOutput(6);
    const decoded = events.find(
      (e): e is Extract<TopicDecoderEvent, { type: "decoded-frame" }> => e.type === "decoded-frame",
    );
    expect(decoded).toBeDefined();
    expect(decoded!.droppedSinceLast).toBe(2);
    expect(decoded!.lastCompletedFrameSeq).toBe(6);
    decoded!.frame.close();

    // Remaining outputs drop queueSize <= 2 -> emits low-water progress immediately.
    nowMs = 1008;
    decoder.emitOutput(4); // queueSize=1 <= 2 -> immediate progress
    expect(events.filter((e) => e.type === "progress")).toHaveLength(2);

    pool.dispose();
  });

  it("decodes full-res snapshots from worker GOP ring without disturbing live decoder and flushes diagnostics on cadence/seek/error/close", async () => {
    const pool = createPool({ maxWorkers: 1, diagnosticsFlushIntervalMs: 250 });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_diag", (ev) => events.push(ev));

    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 1,
          receiveTimeNs: 1_000_000_000n,
          publishTimeNs: 1_000_000_000n,
          format: "h264",
          data: H264_NON_LL_KEY,
          nalFlags:
            NalFlags.AnnexB |
            NalFlags.Keyframe |
            NalFlags.HasSps |
            NalFlags.HasPps |
            NalFlags.MayNeedSpsRewrite,
          retainOutput: true,
          gopId: 1,
        },
        {
          frameSeq: 2,
          receiveTimeNs: 1_033_000_000n,
          publishTimeNs: 1_033_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: NalFlags.AnnexB,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();

    // Diagnostics not yet flushed before 250ms timer
    expect(events.filter((e) => e.type === "diagnostics-delta")).toHaveLength(0);

    // 250ms timer flushes diagnostics delta
    await jest.advanceTimersByTimeAsync(250);
    const deltas1 = events.filter(
      (e): e is Extract<TopicDecoderEvent, { type: "diagnostics-delta" }> =>
        e.type === "diagnostics-delta",
    );
    expect(deltas1).toHaveLength(1);
    expect(deltas1[0]!.delta.sawKey).toBe(true);
    expect(deltas1[0]!.delta.coverage).toEqual([{ start: 1_000_000_000n, end: 1_033_000_000n }]);

    // decodeSnapshot decodes target from worker GOP ring using a separate ephemeral VideoDecoder
    const liveDecoder = MockVideoDecoder.instances[0]!;
    MockVideoDecoder.autoEmitOnFlush = true;
    // The GOP spans this timestamp but contains no such source frame.
    await expect(session.decodeSnapshot(1, 1_010_000_000n, "exact")).resolves.toBeUndefined();
    const snapFrame = await session.decodeSnapshot(1, 1_033_000_000n);
    expect(snapFrame).toBeDefined();
    expect(MockVideoDecoder.instances).toHaveLength(2);
    // Ephemeral snapshot decoder was flushed and closed; live decoder untouched!
    expect(MockVideoDecoder.instances[1]!.flushCount).toBe(1);
    expect(MockVideoDecoder.instances[1]!.state).toBe("closed");
    expect(liveDecoder.state).toBe("configured");
    snapFrame!.close();

    // Submit 1 more packet then call resetStream -> flushes diagnostics immediately (before 250ms)!
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 3,
          receiveTimeNs: 1_066_000_000n,
          publishTimeNs: 1_066_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();
    session.resetStream(2);
    expect(events.filter((e) => e.type === "diagnostics-delta")).toHaveLength(2);

    // Submit 1 more packet then close() -> flushes final diagnostics delta before shutdown!
    session.submitBatch({
      epoch: 2,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 4,
          receiveTimeNs: 2_000_000_000n,
          publishTimeNs: 2_000_000_000n,
          format: "h264",
          data: H264_NON_LL_KEY,
          nalFlags: 0,
          retainOutput: true,
          gopId: 2,
        },
      ],
    });
    await flushMicrotasks();
    session.close();
    expect(events.filter((e) => e.type === "diagnostics-delta")).toHaveLength(3);

    pool.dispose();
  });

  it("handles codec-reclaimed (QuotaExceededError) and replays worker GOP ring with fallback hwAccel", async () => {
    const pool = createPool({ maxWorkers: 1 });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_reclaim", (ev) => events.push(ev));

    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 1,
          receiveTimeNs: 1_000n,
          publishTimeNs: 1_000n,
          format: "h264",
          data: H264_NON_LL_KEY,
          nalFlags: 0,
          retainOutput: false,
          gopId: 1,
        },
        {
          frameSeq: 2,
          receiveTimeNs: 2_000n,
          publishTimeNs: 2_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();

    const firstDecoder = MockVideoDecoder.instances[0]!;
    firstDecoder.emitError(new DOMException("GPU codec reclaimed", "QuotaExceededError"));
    expect(events.some((e) => e.type === "codec-reclaimed")).toBe(true);
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();

    // Broker downgrades to prefer-software and worker replays its cached GOP without re-transfer!
    const fallbackAccel = pool.broker.reportQuotaExceeded("/cam_reclaim");
    expect(fallbackAccel).toBe("prefer-software");
    session.replayGop?.({
      epoch: 2,
      targetReceiveTimeNs: 2_000n,
      hwAccel: fallbackAccel,
    });
    await flushMicrotasks();

    const secondDecoder = MockVideoDecoder.instances[1]!;
    expect(secondDecoder.configuredConfig?.hardwareAcceleration).toBe("prefer-software");
    expect(secondDecoder.chunks).toHaveLength(2);
    secondDecoder.emitOutput(secondDecoder.chunks[1]!.timestamp);

    const recovered = events.find(
      (e): e is Extract<TopicDecoderEvent, { type: "decoded-frame" }> =>
        e.type === "decoded-frame" && e.epoch === 2,
    );
    expect(recovered).toBeDefined();
    expect(recovered!.frameSeq).toBe(2);
    expect(recovered!.receiveTimeNs).toBe(2_000n);
    recovered!.frame.close();

    pool.dispose();
  });

  it("orders backward-seek GOPs cleanly, rejects uncached future snapshots, propagates worker crash epoch, and handles omitted publishTimeNs", async () => {
    const workerErrorListeners: EventListener[] = [];
    const pool = new DecodeWorkerPool({
      maxWorkers: 1,
      broker: new HardwareDecoderBroker({ defaultHwCap: 8 }),
      createMessageChannel: createInProcessChannel,
      createWorker: () => {
        const runtime = new DecodePoolWorkerRuntime({
          diagnosticsFlushIntervalMs: 250,
          now: () => nowMs,
        });
        runtimes.push(runtime);
        return {
          postMessage: (msg: unknown) => {
            runtime.handleBootstrapMessage(msg);
          },
          terminate: () => {
            runtime.dispose();
          },
          addEventListener: (type, listener) => {
            if (type === "error") {
              workerErrorListeners.push(listener);
            }
          },
          removeEventListener: () => {},
        };
      },
    });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_seek", (ev) => events.push(ev));

    // 1. Ingest GOP@10s..12s first (epoch 1)
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 100,
          receiveTimeNs: 10_000_000_000n,
          publishTimeNs: 10_000_000_000n,
          format: "h264",
          data: H264_NON_LL_KEY,
          nalFlags: 0,
          retainOutput: true,
          gopId: 10,
        },
        {
          frameSeq: 101,
          receiveTimeNs: 12_000_000_000n,
          publishTimeNs: 12_000_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 10,
        },
      ],
    });
    await flushMicrotasks();

    // 2. Backward seek to GOP@5s..7s (epoch 2) with omitted publishTimeNs
    session.resetStream(2);
    session.submitBatch({
      epoch: 2,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 50,
          receiveTimeNs: 5_000_000_000n,
          format: "h264",
          data: H264_NON_LL_KEY,
          nalFlags: 0,
          retainOutput: true,
          gopId: 5,
        },
        {
          frameSeq: 51,
          receiveTimeNs: 7_000_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 5,
        },
      ],
    });
    await flushMicrotasks();
    session.flushDiagnostics();

    // Omitted publishTimeNs must NOT emit false regression findings and must measure gaps on recordClock
    const diagDeltas = events.filter(
      (e): e is Extract<TopicDecoderEvent, { type: "diagnostics-delta" }> =>
        e.type === "diagnostics-delta",
    );
    const epoch2Delta = diagDeltas[diagDeltas.length - 1]!.delta;
    expect(epoch2Delta.findings?.some((f) => f.kind === "regression")).toBe(false);
    const gapFinding = epoch2Delta.findings?.find((f) => f.kind === "gap");
    expect(gapFinding?.clock).toBe("recordClock");

    // 3. Snapshot for 11s MUST resolve GOP@10s..12s (not GOP@5s..7s!), and 50s MUST return undefined
    MockVideoDecoder.autoEmitOnFlush = true;
    const snap11s = await session.decodeSnapshot(2, 11_000_000_000n);
    expect(snap11s).toBeDefined();
    snap11s!.close();
    await expect(session.decodeSnapshot(2, 50_000_000_000n)).resolves.toBeUndefined();

    // 4. Worker crash emits the session's active epoch (epoch 2, not 0)
    session.resetStream(3);
    for (const listener of workerErrorListeners) {
      listener(new Event("error"));
    }
    expect(console.error).toHaveBeenCalled();
    jest.mocked(console.error).mockClear();
    expect(events.some((e) => e.type === "decoder-error" && e.epoch === 3)).toBe(true);

    pool.dispose();
  });

  it("evicts oldest GOPs when worker GOP ring exceeds byte cap and flushes diagnostics on explicit flushDiagnostics() and decoder-error", async () => {
    // Tiny 40-byte GOP ring budget forces eviction of GOP 1 when GOP 2 arrives.
    const pool = createPool({ maxWorkers: 1, maxGopRingBytes: 40 });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_evict", (ev) => events.push(ev));

    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 1,
          receiveTimeNs: 1_000n,
          publishTimeNs: 1_000n,
          format: "h264",
          data: H264_NON_LL_KEY,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
        {
          frameSeq: 2,
          receiveTimeNs: 2_000n,
          publishTimeNs: 2_000n,
          format: "h264",
          data: H264_NON_LL_KEY,
          nalFlags: 0,
          retainOutput: true,
          gopId: 2,
        },
      ],
    });
    await flushMicrotasks();

    // Explicit flushDiagnostics() delivers delta immediately without waiting 250ms.
    session.flushDiagnostics();
    expect(events.filter((e) => e.type === "diagnostics-delta")).toHaveLength(1);

    // GOP 1 (1_000n) was evicted due to 40-byte cap, while GOP 2 (2_000n) remains snapshottable.
    MockVideoDecoder.autoEmitOnFlush = true;
    await expect(session.decodeSnapshot(1, 1_000n)).resolves.toBeUndefined();
    const gop2Snap = await session.decodeSnapshot(1, 2_000n);
    expect(gop2Snap).toBeDefined();
    gop2Snap!.close();

    // Decoder error flushes diagnostics immediately and records decodeError finding.
    const decoder = MockVideoDecoder.instances[0]!;
    decoder.emitError(new DOMException("corrupt slice", "EncodingError"));
    expect(console.error).toHaveBeenCalled();
    jest.mocked(console.error).mockClear();

    const errorDelta = events.filter(
      (e): e is Extract<TopicDecoderEvent, { type: "diagnostics-delta" }> =>
        e.type === "diagnostics-delta",
    )[1];
    expect(errorDelta).toBeDefined();
    expect(errorDelta!.delta.findings?.some((f) => f.kind === "decodeError")).toBe(true);
    expect(events.some((e) => e.type === "decoder-error")).toBe(true);

    pool.dispose();
  });

  it("flushes paused B-frame seeks immediately with flushBFrames:true (0ms wait, 0 ephemeral decoders)", async () => {
    const pool = createPool({ maxWorkers: 1 });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_bf_paused", (ev) => events.push(ev));

    MockVideoDecoder.autoEmitOnFlush = true;
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      flushBFrames: true,
      items: [
        {
          frameSeq: 1,
          receiveTimeNs: 100_000_000n,
          publishTimeNs: 0n,
          format: "h264",
          data: H264_BFRAME_KEY,
          nalFlags: 0,
          retainOutput: false,
          gopId: 1,
        },
        {
          frameSeq: 2,
          receiveTimeNs: 133_000_000n,
          publishTimeNs: 100_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
        {
          frameSeq: 3,
          receiveTimeNs: 166_000_000n,
          publishTimeNs: 33_000_000n,
          format: "h264",
          data: H264_B_FRAME,
          nalFlags: 0,
          retainOutput: false,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();

    // Only 1 VideoDecoder instance (ZERO ephemeral decoder spinup!) and flushed immediately with 0 timer advance!
    expect(MockVideoDecoder.instances).toHaveLength(1);
    const decoder = MockVideoDecoder.instances[0]!;
    expect(decoder.flushCount).toBe(1);
    const decoded = events.filter(
      (e): e is Extract<TopicDecoderEvent, { type: "decoded-frame" }> => e.type === "decoded-frame",
    );
    expect(decoded.map((d) => d.frameSeq)).toEqual([2]);
    expect(decoded[0]!.workerBusyMs).toBeGreaterThanOrEqual(0);
    for (const ev of decoded) {
      ev.frame.close();
    }
    pool.dispose();
  });

  it("supports zero-transfer worker replayGop() with burst caching and emits replay-gop-miss on cache miss", async () => {
    const pool = createPool({ maxWorkers: 1 });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_replay", (ev) => events.push(ev));

    // Seed worker GOP ring with a 3-frame GOP [0ms, 33ms, 66ms].
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 1,
          receiveTimeNs: 100_000_000n,
          publishTimeNs: 100_000_000n,
          format: "h264",
          data: H264_NON_LL_KEY,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
        {
          frameSeq: 2,
          receiveTimeNs: 133_000_000n,
          publishTimeNs: 133_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
        {
          frameSeq: 3,
          receiveTimeNs: 166_000_000n,
          publishTimeNs: 166_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();
    const decoder = MockVideoDecoder.instances[0]!;
    decoder.emitOutput(1);
    decoder.emitOutput(2);
    decoder.emitOutput(3);
    for (const ev of events) {
      if (ev.type === "decoded-frame") {
        ev.frame.close();
      }
    }
    events.length = 0;

    // Replay GOP directly in worker (0 main-thread byte transfer!) targeting 133ms.
    session.replayGop!({
      epoch: 2,
      targetReceiveTimeNs: 133_000_000n,
      targetFrameSeq: 20,
      hwAccel: "prefer-hardware",
      retainAllInGop: true,
      burstEndReceiveTimeNs: 166_000_000n,
    });
    await flushMicrotasks();

    // Emit replayed tokens on the freshly recreated decoder (instances[1]); target 133ms arrives with frameSeq 20!
    const replayedDecoder = MockVideoDecoder.instances[1]!;
    replayedDecoder.emitOutput(4);
    replayedDecoder.emitOutput(5);
    replayedDecoder.emitOutput(6);
    const replayed = events.filter(
      (e): e is Extract<TopicDecoderEvent, { type: "decoded-frame" }> => e.type === "decoded-frame",
    );
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.frameSeq).toBe(20);
    expect(replayed[0]!.receiveTimeNs).toBe(133_000_000n);
    replayed[0]!.frame.close();

    // Requesting a non-existent GOP emits replay-gop-miss so TopicVideoTrack falls back cleanly!
    session.replayGop!({
      epoch: 3,
      targetReceiveTimeNs: 999_000_000_000n,
      targetFrameSeq: 30,
      hwAccel: "prefer-hardware",
    });
    await flushMicrotasks();
    expect(events.some((e) => e.type === "replay-gop-miss" && e.epoch === 3)).toBe(true);

    // Requesting replayGop with expectedPrefixCount > stored prefix (incomplete playback GOP) emits replay-gop-miss!
    session.replayGop!({
      epoch: 4,
      targetReceiveTimeNs: 133_000_000n,
      targetFrameSeq: 40,
      hwAccel: "prefer-hardware",
      retainAllInGop: true,
      expectedPrefixCount: 5,
    });
    await flushMicrotasks();
    expect(events.some((e) => e.type === "replay-gop-miss" && e.epoch === 4)).toBe(true);

    pool.dispose();
  });

  it("never deadlocks waitForBurstCapacity() on B-frame streams holding 4+ queued chunks until flush()", async () => {
    const pool = createPool({ maxWorkers: 1 });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_bf_burst", (ev) => events.push(ev));

    // MockVideoDecoder does NOT emit frames during decode(); all 5 B-frame chunks remain buffered
    // in decodeQueueSize (reaching 4 and 5 >= MAX_BURST_INFLIGHT_SURFACES) until player.flush()!
    MockVideoDecoder.autoEmitOnFlush = true;
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      cacheAllInGop: true,
      flushBFrames: true,
      items: [
        {
          frameSeq: 1,
          receiveTimeNs: 100_000_000n,
          publishTimeNs: 0n,
          format: "h264",
          data: H264_BFRAME_KEY,
          nalFlags: 0,
          retainOutput: false,
          gopId: 1,
        },
        {
          frameSeq: 2,
          receiveTimeNs: 133_000_000n,
          publishTimeNs: 100_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: false,
          gopId: 1,
        },
        {
          frameSeq: 3,
          receiveTimeNs: 166_000_000n,
          publishTimeNs: 33_000_000n,
          format: "h264",
          data: H264_B_FRAME,
          nalFlags: 0,
          retainOutput: false,
          gopId: 1,
        },
        {
          frameSeq: 4,
          receiveTimeNs: 200_000_000n,
          publishTimeNs: 66_000_000n,
          format: "h264",
          data: H264_B_FRAME,
          nalFlags: 0,
          retainOutput: false,
          gopId: 1,
        },
        {
          frameSeq: 5,
          receiveTimeNs: 233_000_000n,
          publishTimeNs: 133_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    // Must complete in microtasks WITHOUT advancing any deadlock timers!
    await flushMicrotasks();
    await flushMicrotasks();

    const decoder = MockVideoDecoder.instances[0]!;
    expect(decoder.chunks).toHaveLength(5);
    expect(decoder.flushCount).toBe(1);
    const decoded = events.filter(
      (e): e is Extract<TopicDecoderEvent, { type: "decoded-frame" }> => e.type === "decoded-frame",
    );
    expect(decoded.map((d) => d.frameSeq)).toEqual([5]);
    decoded[0]!.frame.close();
    pool.dispose();
  });

  it("never leaks stale frameSeq from warmup/replayGop and clears postFlushNeedsWarmup on concurrent resetStream during flush()", async () => {
    const pool = createPool({ maxWorkers: 1 });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_warmup_seq", (ev) => events.push(ev));

    // Seed epoch 1 with HIGH frameSeq values (900, 901) + flushBFrames: true so postFlushNeedsWarmup arms!
    MockVideoDecoder.autoEmitOnFlush = true;
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      flushBFrames: true,
      items: [
        {
          frameSeq: 900,
          receiveTimeNs: 100_000_000n,
          publishTimeNs: 0n,
          format: "h264",
          data: H264_BFRAME_KEY,
          nalFlags: 0,
          retainOutput: false,
          gopId: 1,
        },
        {
          frameSeq: 901,
          receiveTimeNs: 133_000_000n,
          publishTimeNs: 100_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();
    await flushMicrotasks();
    for (const ev of events) {
      if (ev.type === "decoded-frame") {
        ev.frame.close();
      }
    }
    events.length = 0;

    // 1. Replay GOP with a LOWER targetFrameSeq (5 < 900): non-target chunk MUST use sentinel -1
    // so progress/decoded events NEVER advance lastCompletedFrameSeq to 900!
    MockVideoDecoder.autoEmitOnFlush = false;
    session.replayGop!({
      epoch: 2,
      targetReceiveTimeNs: 133_000_000n,
      targetFrameSeq: 5,
      hwAccel: "prefer-hardware",
      retainAllInGop: true,
    });
    await flushMicrotasks();
    await flushMicrotasks();
    const replayDec = MockVideoDecoder.instances[1]!;
    replayDec.emitOutput(3); // non-target IDR (sentinel -1)
    const progressBeforeTarget = events.filter(
      (e): e is Extract<TopicDecoderEvent, { type: "progress" }> => e.type === "progress",
    );
    expect(progressBeforeTarget.every((p) => p.lastCompletedFrameSeq < 5)).toBe(true);
    replayDec.emitOutput(4); // target (frameSeq = 5)
    const targetEv = events.find(
      (e): e is Extract<TopicDecoderEvent, { type: "decoded-frame" }> => e.type === "decoded-frame",
    );
    expect(targetEv?.frameSeq).toBe(5);
    expect(targetEv?.lastCompletedFrameSeq).toBe(5);
    targetEv!.frame.close();
    events.length = 0;

    // 2. Concurrent resetStream DURING an in-flight await player.flush() must NOT leak postFlushNeedsWarmup!
    let resolveFlush!: () => void;
    const deferredFlush = new Promise<void>((resolve) => {
      resolveFlush = resolve;
    });
    jest.spyOn(replayDec, "flush").mockImplementationOnce(async () => {
      replayDec.flushCount++;
      replayDec.needsKeyframe = true;
      await deferredFlush;
    });
    session.submitBatch({
      epoch: 2,
      hwAccel: "prefer-hardware",
      flushBFrames: true,
      items: [
        {
          frameSeq: 6,
          receiveTimeNs: 166_000_000n,
          publishTimeNs: 33_000_000n,
          format: "h264",
          data: H264_B_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();
    await flushMicrotasks();
    // Reset while flush() is still awaiting, then let old flush resolve!
    session.resetStream(3);
    resolveFlush();
    await flushMicrotasks();
    await flushMicrotasks();

    // After reset, submitting a new delta without a keyframe must NOT silently replay the stale GOP
    // from leaked postFlushNeedsWarmup!
    const chunksBefore = replayDec.chunks.length;
    session.submitBatch({
      epoch: 3,
      hwAccel: "prefer-hardware",
      items: [
        {
          frameSeq: 10,
          receiveTimeNs: 200_000_000n,
          publishTimeNs: 200_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();
    await flushMicrotasks();
    // Because decoder was reset and postFlushNeedsWarmup did NOT leak, 0 warmup chunks were submitted!
    expect(replayDec.chunks.length).toBe(chunksBefore);

    pool.dispose();
  });

  it("skips off-surface copyTo() on early GOP prefix frames below cacheCopyMinReceiveTimeNs", async () => {
    const pool = createPool({ maxWorkers: 1 });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_bounded_copy", (ev) => events.push(ev));

    // Submit 4-frame GOP [100, 133, 166, 200ms] with cacheAllInGop:true and cacheCopyMinReceiveTimeNs = 166ms.
    // Frames 100ms & 133ms MUST close immediately in HW (non-retained progress) without copyTo();
    // only 166ms (cache-only) and 200ms (present-and-cache) retain output!
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      cacheAllInGop: true,
      cacheCopyMinReceiveTimeNs: 166_000_000n,
      items: [
        {
          frameSeq: 1,
          receiveTimeNs: 100_000_000n,
          publishTimeNs: 100_000_000n,
          format: "h264",
          data: H264_NON_LL_KEY,
          nalFlags: 0,
          retainOutput: false,
          gopId: 1,
        },
        {
          frameSeq: 2,
          receiveTimeNs: 133_000_000n,
          publishTimeNs: 133_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: false,
          gopId: 1,
        },
        {
          frameSeq: 3,
          receiveTimeNs: 166_000_000n,
          publishTimeNs: 166_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: false,
          gopId: 1,
        },
        {
          frameSeq: 4,
          receiveTimeNs: 200_000_000n,
          publishTimeNs: 200_000_000n,
          format: "h264",
          data: H264_P_FRAME,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();

    const decoder = MockVideoDecoder.instances[0]!;
    const f1 = decoder.emitOutput(1);
    const f2 = decoder.emitOutput(2);
    const f3 = decoder.emitOutput(3);
    const f4 = decoder.emitOutput(4);
    // Early prefix frames 1 & 2 closed immediately by VideoPlayer without copyTo()!
    expect(f1.close).toHaveBeenCalledTimes(1);
    expect(f2.close).toHaveBeenCalledTimes(1);
    // Frame 3 was cache-only (closed immediately since MockVideoFrame has no copyTo) and frame 4 was presented!
    expect(f3.close).toHaveBeenCalledTimes(1);
    expect(f4.close).not.toHaveBeenCalled();
    const decoded = events.filter(
      (e): e is Extract<TopicDecoderEvent, { type: "decoded-frame" }> => e.type === "decoded-frame",
    );
    expect(decoded).toHaveLength(1);
    expect(decoded[0]!.frameSeq).toBe(4);
    decoded[0]!.frame.close();

    pool.dispose();
  });

  it("uses lean worker cap min(4, max(2, ceil(cores/2))) and partitions 24 MiB global GOP ring across workers", () => {
    expect(defaultMaxWorkers(2)).toBe(2);
    expect(defaultMaxWorkers(4)).toBe(2);
    expect(defaultMaxWorkers(6)).toBe(3);
    expect(defaultMaxWorkers(8)).toBe(4);
    expect(defaultMaxWorkers(16)).toBe(4);

    expect(DEFAULT_GLOBAL_GOP_RING_BYTES).toBe(24 * 1024 * 1024);
    expect(computeWorkerGopRingBytes(2)).toBe(12 * 1024 * 1024);
    expect(computeWorkerGopRingBytes(3)).toBe(8 * 1024 * 1024);
    expect(computeWorkerGopRingBytes(4)).toBe(6 * 1024 * 1024);

    // Pool without explicit per-runtime override propagates partitioned 24 MiB / maxWorkers budget via init-port!
    const pool = createPool({ maxWorkers: 4 });
    pool.openSession("/cam0", () => {});
    expect(runtimes).toHaveLength(1);
    expect(runtimes[0]!.getMaxGopRingBytes()).toBe(6 * 1024 * 1024);
    pool.dispose();
  });

  it("prefers GPU-downscaled ImageBitmap micro-ring capture (0 copyTo!) and emits 0 copies on replayGop(retainAllInGop=false)", async () => {
    const origCreateImageBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
    const closeBitmapSpy = jest.fn();
    const createBitmapSpy = jest.fn(async (_src: unknown, opts?: { resizeWidth?: number }) => {
      const w = opts?.resizeWidth ?? 1920;
      const h = Math.round((1080 * w) / 1920);
      return { width: w, height: h, close: closeBitmapSpy };
    });
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = createBitmapSpy;

    try {
      const pool = createPool({ maxWorkers: 1 });
      const events: TopicDecoderEvent[] = [];
      const session = pool.openSession("/cam_bm", (ev) => events.push(ev));

      // 1. Seed GOP with cacheAllInGop=false (normal playback/cold seek) -> ZERO createImageBitmap calls!
      session.submitBatch({
        epoch: 1,
        hwAccel: "prefer-hardware",
        optimizeForLatency: false,
        items: [
          {
            frameSeq: 1,
            receiveTimeNs: 100_000_000n,
            publishTimeNs: 100_000_000n,
            format: "h264",
            data: H264_NON_LL_KEY,
            nalFlags: 0,
            retainOutput: true,
            gopId: 1,
          },
          {
            frameSeq: 2,
            receiveTimeNs: 133_000_000n,
            publishTimeNs: 133_000_000n,
            format: "h264",
            data: H264_P_FRAME,
            nalFlags: 0,
            retainOutput: true,
            gopId: 1,
          },
        ],
      });
      await flushMicrotasks();
      const dec0 = MockVideoDecoder.instances[0]!;
      expect(dec0.configuredConfig?.optimizeForLatency).toBe(false);
      dec0.emitOutput(1);
      dec0.emitOutput(2);
      await flushMicrotasks();
      expect(createBitmapSpy).not.toHaveBeenCalled();

      // 2. replayGop with retainAllInGop=false -> STILL zero createImageBitmap calls and optimizeForLatency=true!
      session.replayGop!({
        epoch: 2,
        targetReceiveTimeNs: 133_000_000n,
        hwAccel: "prefer-hardware",
        optimizeForLatency: true,
        targetFrameSeq: 10,
        retainAllInGop: false,
      });
      await flushMicrotasks();
      const dec1 = MockVideoDecoder.instances[1]!;
      expect(dec1.configuredConfig?.optimizeForLatency).toBe(true);
      dec1.emitOutput(3);
      dec1.emitOutput(4);
      await flushMicrotasks();
      expect(createBitmapSpy).not.toHaveBeenCalled();

      // 3. replayGop with retainAllInGop=true (paused backward step) -> GPU-downscaled 640px ImageBitmap!
      session.replayGop!({
        epoch: 3,
        targetReceiveTimeNs: 133_000_000n,
        hwAccel: "prefer-hardware",
        optimizeForLatency: true,
        targetFrameSeq: 20,
        retainAllInGop: true,
        cacheCopyMinReceiveTimeNs: 100_000_000n,
        cacheResizeWidth: 640,
      });
      await flushMicrotasks();
      const dec2 = MockVideoDecoder.instances[2]!;
      dec2.emitOutput(5);
      dec2.emitOutput(6);
      await flushMicrotasks();
      expect(createBitmapSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ resizeWidth: 640 }),
      );
      const bmEvents = events.filter(
        (e): e is Extract<TopicDecoderEvent, { type: "cached-frame-bitmap" }> =>
          e.type === "cached-frame-bitmap",
      );
      expect(bmEvents.length).toBeGreaterThanOrEqual(1);
      expect(bmEvents[0]!.logicalWidth).toBe(1920);
      expect(bmEvents[0]!.logicalHeight).toBe(1080);
      expect(bmEvents[0]!.bitmap.width).toBe(640);
      expect(bmEvents[0]!.bitmap.height).toBe(360);

      pool.dispose();
    } finally {
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origCreateImageBitmap;
    }
  });

  it("never tears down a live decoder for optimizeForLatency switch on SPS-less IDRs, but switches cleanly on IDRs carrying inline SPS/PPS", async () => {
    const H264_SPS_LESS_IDR = new Uint8Array([0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
    const pool = createPool({ maxWorkers: 1 });
    const events: TopicDecoderEvent[] = [];
    const session = pool.openSession("/cam_idr_switch", (ev) => events.push(ev));

    // 1. Initialize with optimizeForLatency=true using GOP 0 keyframe (carries SPS+PPS+IDR).
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      optimizeForLatency: true,
      items: [
        {
          frameSeq: 1,
          receiveTimeNs: 100_000_000n,
          publishTimeNs: 100_000_000n,
          format: "h264",
          data: H264_NON_LL_KEY,
          nalFlags: 0,
          retainOutput: true,
          gopId: 1,
        },
      ],
    });
    await flushMicrotasks();
    const dec0 = MockVideoDecoder.instances[0]!;
    expect(dec0.configuredConfig?.optimizeForLatency).toBe(true);
    dec0.emitOutput(1);
    await flushMicrotasks();

    // 2. Submit an SPS-less IDR with optimizeForLatency=false -> MUST NOT recreate/close dec0!
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      optimizeForLatency: false,
      items: [
        {
          frameSeq: 2,
          receiveTimeNs: 1_000_000_000n,
          publishTimeNs: 1_000_000_000n,
          format: "h264",
          data: H264_SPS_LESS_IDR,
          nalFlags: NalFlags.AnnexB | NalFlags.Keyframe,
          retainOutput: true,
          gopId: 2,
        },
      ],
    });
    await flushMicrotasks();
    expect(MockVideoDecoder.instances).toHaveLength(1);
    expect(dec0.state).toBe("configured");
    expect(dec0.chunks).toHaveLength(2);
    dec0.emitOutput(2);
    await flushMicrotasks();

    // 3. Submit an IDR WITH inline SPS+PPS and optimizeForLatency=false -> cleanly switches to dec1!
    session.submitBatch({
      epoch: 1,
      hwAccel: "prefer-hardware",
      optimizeForLatency: false,
      items: [
        {
          frameSeq: 3,
          receiveTimeNs: 2_000_000_000n,
          publishTimeNs: 2_000_000_000n,
          format: "h264",
          data: H264_NON_LL_KEY,
          nalFlags: 0,
          retainOutput: true,
          gopId: 3,
        },
      ],
    });
    await flushMicrotasks();
    expect(MockVideoDecoder.instances).toHaveLength(2);
    const dec1 = MockVideoDecoder.instances[1]!;
    expect(dec1.configuredConfig?.optimizeForLatency).toBe(false);
    dec1.emitOutput(3);

    pool.dispose();
  });
});
