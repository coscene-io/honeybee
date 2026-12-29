// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import { EncodedPacketSink, Input, VideoSampleSink } from "mediabunny";
import type { EncodedPacket, VideoSample } from "mediabunny";

import { fromNanoSec } from "@foxglove/rostime";

import { Mp4MediabunnyController } from "./Mp4MediabunnyController";

jest.mock("mediabunny", () => ({
  CustomSource: jest.fn(),
  EncodedPacketSink: jest.fn(),
  Input: jest.fn(),
  MP4: {},
  VideoSampleSink: jest.fn(),
}));

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function videoFrameAt(timestampSeconds: number): VideoFrame {
  return {
    close: jest.fn(),
    clone: jest.fn(() => videoFrameAt(timestampSeconds)),
    timestampSeconds,
  } as unknown as VideoFrame;
}

function videoSampleAt(timestampSeconds: number): VideoSample {
  return {
    close: jest.fn(),
    duration: 0.25,
    timestamp: timestampSeconds,
    toVideoFrame: jest.fn(() => videoFrameAt(timestampSeconds)),
  } as unknown as VideoSample;
}

async function* packets(): AsyncGenerator<EncodedPacket> {
  yield {
    duration: 10,
    sequenceNumber: 0,
    timestamp: 0,
  } as EncodedPacket;
}

async function* noSamples(samples: VideoSample[]): AsyncGenerator<VideoSample> {
  for (const sample of samples) {
    yield sample;
  }
}

function frameTimestamp(frame: VideoFrame): number {
  return (frame as unknown as { timestampSeconds: number }).timestampSeconds;
}

describe("Mp4MediabunnyController", () => {
  it("resolves concurrent renderable requests at their own timestamps", async () => {
    const firstSample = deferred<VideoSample>();
    const firstSampleRequested = deferred<void>();
    const getSample = jest
      .fn<Promise<VideoSample>, [number]>()
      .mockImplementation(async (timestampSeconds) => {
        if (timestampSeconds === 1) {
          firstSampleRequested.resolve();
          return await firstSample.promise;
        }
        return videoSampleAt(timestampSeconds);
      });
    const track = {
      canDecode: jest.fn(async () => true),
      getCodec: jest.fn(async () => "avc"),
      getDecoderConfig: jest.fn(async () => ({ codec: "avc1.640028" })),
      getDisplayHeight: jest.fn(async () => 1080),
      getDisplayWidth: jest.fn(async () => 1920),
      getDurationFromMetadata: jest.fn(async () => 10),
      getFirstTimestamp: jest.fn(async () => 0),
      getRotation: jest.fn(async () => 0),
    };

    (Input as jest.Mock).mockImplementation(() => ({
      dispose: jest.fn(),
      getPrimaryVideoTrack: jest.fn(async () => track),
    }));
    (EncodedPacketSink as jest.Mock).mockImplementation(() => ({ packets }));
    (VideoSampleSink as jest.Mock).mockImplementation(() => ({
      getSample,
      samples: jest.fn(() => noSamples([])),
    }));

    const controller = new Mp4MediabunnyController("https://example.com/video.mp4");
    const frameAtOne = controller.getFrame(fromNanoSec(1_000_000_000n));
    await firstSampleRequested.promise;

    const firstFrameAtFour = controller.getFrame(fromNanoSec(4_000_000_000n));
    const frameAtEight = controller.getFrame(fromNanoSec(8_000_000_000n));
    const secondFrameAtFour = controller.getFrame(fromNanoSec(4_000_000_000n));
    firstSample.resolve(videoSampleAt(1));

    const frames = await Promise.all([
      frameAtOne,
      firstFrameAtFour,
      frameAtEight,
      secondFrameAtFour,
    ]);
    expect(frames.map(frameTimestamp)).toEqual([1, 4, 8, 4]);
    expect(getSample.mock.calls.map(([timestampSeconds]) => timestampSeconds)).toEqual([1, 4, 8]);

    await controller.dispose();
  });

  it("disposes promptly while a frame request is blocked on a slow range read", async () => {
    const sampleRequested = deferred<void>();
    let rejectSample!: (error: Error) => void;
    const blockedSample = new Promise<VideoSample>((_resolve, reject) => {
      rejectSample = reject;
    });
    const getSample = jest.fn(async () => {
      sampleRequested.resolve();
      return await blockedSample;
    });
    const track = {
      canDecode: jest.fn(async () => true),
      getCodec: jest.fn(async () => "avc"),
      getDecoderConfig: jest.fn(async () => ({ codec: "avc1.640028" })),
      getDisplayHeight: jest.fn(async () => 1080),
      getDisplayWidth: jest.fn(async () => 1920),
      getDurationFromMetadata: jest.fn(async () => 10),
      getFirstTimestamp: jest.fn(async () => 0),
      getRotation: jest.fn(async () => 0),
    };
    // Mirror Mediabunny semantics: disposing the input cancels in-flight sink operations.
    const inputDispose = jest.fn(() => {
      rejectSample(new Error("Input disposed"));
    });

    (Input as jest.Mock).mockImplementation(() => ({
      dispose: inputDispose,
      getPrimaryVideoTrack: jest.fn(async () => track),
    }));
    (EncodedPacketSink as jest.Mock).mockImplementation(() => ({ packets }));
    (VideoSampleSink as jest.Mock).mockImplementation(() => ({
      getSample,
      samples: jest.fn(() => noSamples([])),
    }));

    const controller = new Mp4MediabunnyController("https://example.com/video.mp4");
    const blockedFrame = controller.getFrame(fromNanoSec(1_000_000_000n));
    await sampleRequested.promise;

    // Without disposing the input first, this would wait for the blocked range read to settle.
    await controller.dispose();
    expect(inputDispose).toHaveBeenCalled();
    await expect(blockedFrame).rejects.toThrow("Input disposed");
  });

  it("clamps pre-roll frames to the timeline start", async () => {
    async function* preRollPackets(): AsyncGenerator<EncodedPacket> {
      yield { duration: 0.04, sequenceNumber: 0, timestamp: -0.02 } as EncodedPacket;
      yield { duration: 0.04, sequenceNumber: 1, timestamp: 0.02 } as EncodedPacket;
      // Ends exactly at the timeline start, so it is never visible.
      yield { duration: 0.01, sequenceNumber: 2, timestamp: -0.01 } as EncodedPacket;
    }
    const track = {
      canDecode: jest.fn(async () => true),
      getCodec: jest.fn(async () => "avc"),
      getDecoderConfig: jest.fn(async () => ({ codec: "avc1.640028" })),
      getDisplayHeight: jest.fn(async () => 1080),
      getDisplayWidth: jest.fn(async () => 1920),
      getDurationFromMetadata: jest.fn(async () => 10),
      getFirstTimestamp: jest.fn(async () => -0.02),
      getRotation: jest.fn(async () => 0),
    };

    (Input as jest.Mock).mockImplementation(() => ({
      dispose: jest.fn(),
      getPrimaryVideoTrack: jest.fn(async () => track),
    }));
    (EncodedPacketSink as jest.Mock).mockImplementation(() => ({ packets: preRollPackets }));
    (VideoSampleSink as jest.Mock).mockImplementation(() => ({
      getSample: jest.fn(),
      samples: jest.fn(() => noSamples([])),
    }));

    const controller = new Mp4MediabunnyController("https://example.com/video.mp4");
    const info = await controller.initialize();
    expect(info.frames).toEqual([
      { timestampNs: 0n, durationNs: 20_000_000n },
      { timestampNs: 20_000_000n, durationNs: 40_000_000n },
    ]);

    await controller.dispose();
  });

  it("seeks once via samples() without double-decoding via getSample(), caps live frames at 2, and executes 0 copyTo() readbacks during playback", async () => {
    async function* multiPackets(): AsyncGenerator<EncodedPacket> {
      for (let i = 0; i < 6; i++) {
        yield {
          duration: 0.25,
          sequenceNumber: i,
          timestamp: i * 0.25,
        } as EncodedPacket;
      }
    }

    const createdCloseSpies: jest.Mock[] = [];
    const copyToSpy = jest.fn(async () => [{ offset: 0, stride: 1920 }]);
    const trackedSampleAt = (timestampSeconds: number): VideoSample => {
      const close = jest.fn();
      const frame = {
        close,
        clone: jest.fn(() => videoFrameAt(timestampSeconds)),
        format: "NV12",
        codedWidth: 1920,
        codedHeight: 1080,
        displayWidth: 1920,
        displayHeight: 1080,
        timestamp: Math.round(timestampSeconds * 1e6),
        duration: 250_000,
        colorSpace: {},
        allocationSize: jest.fn(() => 3 * 1024 * 1024),
        copyTo: copyToSpy,
        timestampSeconds,
      } as unknown as VideoFrame;
      return {
        close: jest.fn(),
        duration: 0.25,
        timestamp: timestampSeconds,
        toVideoFrame: jest.fn(() => {
          createdCloseSpies.push(close);
          return frame;
        }),
      } as unknown as VideoSample;
    };

    const getSample = jest.fn(async (ts: number) => trackedSampleAt(ts));
    const samples = jest.fn((startSec?: number) => {
      const fromSec = startSec ?? 0;
      const matching: VideoSample[] = [];
      for (let i = 0; i < 6; i++) {
        const ts = i * 0.25;
        if (ts + 0.25 > fromSec) {
          matching.push(trackedSampleAt(ts));
        }
      }
      return noSamples(matching);
    });

    const track = {
      canDecode: jest.fn(async () => true),
      getCodec: jest.fn(async () => "avc"),
      getDecoderConfig: jest.fn(async () => ({ codec: "avc1.640028" })),
      getDisplayHeight: jest.fn(async () => 1080),
      getDisplayWidth: jest.fn(async () => 1920),
      getDurationFromMetadata: jest.fn(async () => 1.5),
      getFirstTimestamp: jest.fn(async () => 0),
      getRotation: jest.fn(async () => 0),
    };

    (Input as jest.Mock).mockImplementation(() => ({
      dispose: jest.fn(),
      getPrimaryVideoTrack: jest.fn(async () => track),
    }));
    (EncodedPacketSink as jest.Mock).mockImplementation(() => ({ packets: multiPackets }));
    (VideoSampleSink as jest.Mock).mockImplementation(() => ({
      getSample,
      samples,
    }));

    const controller = new Mp4MediabunnyController("https://example.com/video.mp4");

    // Step forward through frames 0 -> 0.25 -> 0.5: single samples() iterator, ZERO getSample(), ZERO copyTo()!
    const f0 = await controller.getFrame(fromNanoSec(0n));
    const f1 = await controller.getFrame(fromNanoSec(250_000_000n));
    const f2 = await controller.getFrame(fromNanoSec(500_000_000n));
    expect([frameTimestamp(f0), frameTimestamp(f1), frameTimestamp(f2)]).toEqual([0, 0.25, 0.5]);
    expect(getSample).not.toHaveBeenCalled();
    expect(samples).toHaveBeenCalledTimes(1);
    expect(copyToSpy).not.toHaveBeenCalled();
    expect(controller.getOffSurfaceCacheBytes()).toBe(0);
    expect(controller.getLiveFrameCount()).toBeLessThanOrEqual(2);

    // Re-watching current frame (0.5) and advancing to prefetched frame (0.75) hit in O(1) without re-seeking.
    const rewatch2 = await controller.getFrame(fromNanoSec(500_000_000n));
    const next3 = await controller.getFrame(fromNanoSec(750_000_000n));
    expect([frameTimestamp(rewatch2), frameTimestamp(next3)]).toEqual([0.5, 0.75]);
    expect(getSample).not.toHaveBeenCalled();
    expect(samples).toHaveBeenCalledTimes(1);
    expect(copyToSpy).not.toHaveBeenCalled();
    expect(controller.getLiveFrameCount()).toBeLessThanOrEqual(2);

    await controller.dispose();
    expect(controller.getCachedFrameCount()).toBe(0);
    // Every cached base VideoFrame produced by toVideoFrame() must be closed on dispose.
    for (const closeSpy of createdCloseSpies) {
      expect(closeSpy).toHaveBeenCalled();
    }
  });

  it("caches paused frames off-surface up to <= 16 MiB/track for backward stepping and purges immediately on resume or document.hidden", async () => {
    const originalVideoFrame = (globalThis as { VideoFrame?: unknown }).VideoFrame;
    const originalDocument = (globalThis as { document?: unknown }).document;
    const visibilityListeners = new Set<() => void>();
    const mockDoc = {
      hidden: false,
      visibilityState: "visible",
      addEventListener: jest.fn((type: string, fn: () => void) => {
        if (type === "visibilitychange") {
          visibilityListeners.add(fn);
        }
      }),
      removeEventListener: jest.fn((type: string, fn: () => void) => {
        if (type === "visibilitychange") {
          visibilityListeners.delete(fn);
        }
      }),
    };

    class MockReconstructedVideoFrame {
      public readonly timestampSeconds: number;
      public readonly close = jest.fn();
      public clone(): MockReconstructedVideoFrame {
        return new MockReconstructedVideoFrame(new Uint8Array(0), {
          timestamp: this.timestampSeconds * 1e6,
        });
      }
      public constructor(_buf: Uint8Array, init: { timestamp: number }) {
        this.timestampSeconds = init.timestamp / 1e6;
      }
    }

    (globalThis as unknown as { VideoFrame: typeof MockReconstructedVideoFrame }).VideoFrame =
      MockReconstructedVideoFrame;
    (globalThis as unknown as { document: typeof mockDoc }).document = mockDoc;

    async function* multiPackets(): AsyncGenerator<EncodedPacket> {
      for (let i = 0; i < 6; i++) {
        yield { duration: 0.25, sequenceNumber: i, timestamp: i * 0.25 } as EncodedPacket;
      }
    }

    const FRAME_BYTES = 5 * 1024 * 1024; // 5 MiB each -> <= 3 frames fit in 16 MiB cap!
    const copyToSpy = jest.fn(async () => [{ offset: 0, stride: 1920 }]);
    const sampleAt = (ts: number): VideoSample => {
      const frame = {
        close: jest.fn(),
        clone: jest.fn(() => videoFrameAt(ts)),
        format: "NV12",
        codedWidth: 1920,
        codedHeight: 1080,
        displayWidth: 1920,
        displayHeight: 1080,
        timestamp: Math.round(ts * 1e6),
        duration: 250_000,
        colorSpace: {},
        allocationSize: jest.fn(() => FRAME_BYTES),
        copyTo: copyToSpy,
        timestampSeconds: ts,
      } as unknown as VideoFrame;
      return {
        close: jest.fn(),
        duration: 0.25,
        timestamp: ts,
        toVideoFrame: jest.fn(() => frame),
      } as unknown as VideoSample;
    };

    const samples = jest.fn((startSec?: number) => {
      const fromSec = startSec ?? 0;
      const matching: VideoSample[] = [];
      for (let i = 0; i < 6; i++) {
        const ts = i * 0.25;
        if (ts + 0.25 > fromSec) {
          matching.push(sampleAt(ts));
        }
      }
      return noSamples(matching);
    });

    const track = {
      canDecode: jest.fn(async () => true),
      getCodec: jest.fn(async () => "avc"),
      getDecoderConfig: jest.fn(async () => ({ codec: "avc1.640028" })),
      getDisplayHeight: jest.fn(async () => 1080),
      getDisplayWidth: jest.fn(async () => 1920),
      getDurationFromMetadata: jest.fn(async () => 1.5),
      getFirstTimestamp: jest.fn(async () => 0),
      getRotation: jest.fn(async () => 0),
    };

    (Input as jest.Mock).mockImplementation(() => ({
      dispose: jest.fn(),
      getPrimaryVideoTrack: jest.fn(async () => track),
    }));
    (EncodedPacketSink as jest.Mock).mockImplementation(() => ({ packets: multiPackets }));
    (VideoSampleSink as jest.Mock).mockImplementation(() => ({
      getSample: jest.fn(),
      samples,
    }));

    try {
      const controller = new Mp4MediabunnyController("https://example.com/video.mp4");

      // Explicit paused mode enables <= 16 MiB/track off-surface cache (4 x 5 MiB evicts oldest to stay <= 15 MiB!).
      controller.setPlaybackActive(false);
      await controller.getFrame(fromNanoSec(0n));
      await controller.getFrame(fromNanoSec(250_000_000n));
      await controller.getFrame(fromNanoSec(500_000_000n));
      await controller.getFrame(fromNanoSec(750_000_000n));
      expect(copyToSpy).toHaveBeenCalledTimes(4);
      expect(controller.getLiveFrameCount()).toBeLessThanOrEqual(2);
      expect(controller.getOffSurfaceCacheBytes()).toBeLessThanOrEqual(16 * 1024 * 1024);
      expect(controller.getOffSurfaceCacheBytes()).toBe(15 * 1024 * 1024);

      // Stepping back to 0.25s (demoted from 2-slot live cache, still in 16 MiB off-surface cache!) hits with 0 re-seeks!
      const backHit = await controller.getFrame(fromNanoSec(250_000_000n));
      expect(frameTimestamp(backHit)).toBe(0.25);
      expect(samples).toHaveBeenCalledTimes(1);

      // Resuming playback immediately clears off-surface cache to 0 bytes AND skips copyTo()!
      controller.setPlaybackActive(true);
      expect(controller.getOffSurfaceCacheBytes()).toBe(0);
      copyToSpy.mockClear();
      await controller.getFrame(fromNanoSec(1_000_000_000n));
      expect(copyToSpy).not.toHaveBeenCalled();
      expect(controller.getOffSurfaceCacheBytes()).toBe(0);

      // Paused cache is also purged immediately on document.hidden!
      controller.setPlaybackActive(false);
      await controller.getFrame(fromNanoSec(1_250_000_000n));
      expect(controller.getOffSurfaceCacheBytes()).toBeGreaterThan(0);
      mockDoc.hidden = true;
      mockDoc.visibilityState = "hidden";
      for (const listener of visibilityListeners) {
        listener();
      }
      expect(controller.getOffSurfaceCacheBytes()).toBe(0);
      expect(controller.getCachedFrameCount()).toBe(0);

      await controller.dispose();
      expect(visibilityListeners.size).toBe(0);
    } finally {
      (globalThis as { VideoFrame?: unknown }).VideoFrame = originalVideoFrame;
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  });

  it("never overlaps iterator.next() across concurrent multi-timestamp requests and suppresses prefetch on backward cache hits", async () => {
    async function* multiPackets(): AsyncGenerator<EncodedPacket> {
      for (let i = 0; i < 10; i++) {
        yield {
          duration: 0.25,
          sequenceNumber: i,
          timestamp: i * 0.25,
        } as EncodedPacket;
      }
    }

    let activeNextCalls = 0;
    let maxConcurrentNextCalls = 0;
    let totalNextCalls = 0;

    const trackedGenerator = (startSec: number): AsyncGenerator<VideoSample> => {
      const timestamps: number[] = [];
      for (let i = 0; i < 10; i++) {
        const ts = i * 0.25;
        if (ts + 0.25 > startSec) {
          timestamps.push(ts);
        }
      }
      let idx = 0;
      const gen: AsyncGenerator<VideoSample> = {
        async next() {
          totalNextCalls++;
          activeNextCalls++;
          maxConcurrentNextCalls = Math.max(maxConcurrentNextCalls, activeNextCalls);
          // Async yield to expose any overlapping iterator.next() race with prefetch.
          await Promise.resolve();
          await Promise.resolve();
          activeNextCalls--;
          if (idx >= timestamps.length) {
            return { done: true, value: undefined };
          }
          const ts = timestamps[idx++]!;
          return { done: false, value: videoSampleAt(ts) };
        },
        async return() {
          idx = timestamps.length;
          return { done: true, value: undefined };
        },
        async throw(err) {
          throw err;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
        async [Symbol.asyncDispose]() {
          idx = timestamps.length;
        },
      };
      return gen;
    };

    const track = {
      canDecode: jest.fn(async () => true),
      getCodec: jest.fn(async () => "avc"),
      getDecoderConfig: jest.fn(async () => ({ codec: "avc1.640028" })),
      getDisplayHeight: jest.fn(async () => 1080),
      getDisplayWidth: jest.fn(async () => 1920),
      getDurationFromMetadata: jest.fn(async () => 2.5),
      getFirstTimestamp: jest.fn(async () => 0),
      getRotation: jest.fn(async () => 0),
    };

    (Input as jest.Mock).mockImplementation(() => ({
      dispose: jest.fn(),
      getPrimaryVideoTrack: jest.fn(async () => track),
    }));
    (EncodedPacketSink as jest.Mock).mockImplementation(() => ({ packets: multiPackets }));
    (VideoSampleSink as jest.Mock).mockImplementation(() => ({
      getSample: jest.fn(),
      samples: jest.fn((startSec?: number) => trackedGenerator(startSec ?? 0)),
    }));

    const controller = new Mp4MediabunnyController("https://example.com/video.mp4");

    // Fire concurrent multi-timestamp requests in the same tick -> MUST serialize iterator.next().
    const [f0, f1, f2] = await Promise.all([
      controller.getFrame(fromNanoSec(0n)),
      controller.getFrame(fromNanoSec(250_000_000n)),
      controller.getFrame(fromNanoSec(500_000_000n)),
    ]);
    expect([frameTimestamp(f0), frameTimestamp(f1), frameTimestamp(f2)]).toEqual([0, 0.25, 0.5]);
    expect(maxConcurrentNextCalls).toBe(1);

    // Let idle forward prefetch settle (prefetch up to PREFETCH_AHEAD_FRAMES = 1 frame ahead: 0.75s).
    for (let i = 0; i < 12; i++) {
      await Promise.resolve();
    }
    const callsAfterIdlePrefetch = totalNextCalls;
    // Exactly 3 requested frames (0, 0.25, 0.5) + 1 prefetched frame (0.75) = 4 iterator.next() calls.
    expect(callsAfterIdlePrefetch).toBe(4);

    // Cache hit on prefetched 0.75s followed immediately by backward cache hit on 0.5s MUST trigger
    // ZERO additional prefetch iterator.next() calls!
    const [f3, b2] = await Promise.all([
      controller.getFrame(fromNanoSec(750_000_000n)),
      controller.getFrame(fromNanoSec(500_000_000n)),
    ]);
    expect([frameTimestamp(f3), frameTimestamp(b2)]).toEqual([0.75, 0.5]);
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    expect(totalNextCalls).toBe(callsAfterIdlePrefetch);
    expect(maxConcurrentNextCalls).toBe(1);

    await controller.dispose();
  });

  it("discards in-flight copyTo() snapshots on setPlaybackActive(true) and cancels in-flight prefetch on document.hidden", async () => {
    const originalVideoFrame = (globalThis as { VideoFrame?: unknown }).VideoFrame;
    const originalDocument = (globalThis as { document?: unknown }).document;
    const visibilityListeners = new Set<() => void>();
    const mockDoc = {
      hidden: false,
      visibilityState: "visible",
      addEventListener: jest.fn((type: string, fn: () => void) => {
        if (type === "visibilitychange") {
          visibilityListeners.add(fn);
        }
      }),
      removeEventListener: jest.fn((type: string, fn: () => void) => {
        if (type === "visibilitychange") {
          visibilityListeners.delete(fn);
        }
      }),
    };

    class MockVideoFrame {
      public readonly close = jest.fn();
    }
    (globalThis as unknown as { VideoFrame: typeof MockVideoFrame }).VideoFrame = MockVideoFrame;
    (globalThis as unknown as { document: typeof mockDoc }).document = mockDoc;

    async function* multiPackets(): AsyncGenerator<EncodedPacket> {
      for (let i = 0; i < 4; i++) {
        yield { duration: 0.25, sequenceNumber: i, timestamp: i * 0.25 } as EncodedPacket;
      }
    }

    const pendingCopyTo = deferred<PlaneLayout[]>();
    const copyToStarted = deferred<void>();
    const pendingPrefetchNext = deferred<IteratorResult<VideoSample>>();
    const prefetchNextStarted = deferred<void>();
    const prefetchedFrameClose = jest.fn();

    let nextIndex = 0;
    const controlledSamples = (): AsyncGenerator<VideoSample> => ({
      async next() {
        const idx = nextIndex++;
        if (idx === 0) {
          const ts = 0;
          const frame = {
            close: jest.fn(),
            clone: jest.fn(() => videoFrameAt(ts)),
            format: "NV12",
            codedWidth: 1920,
            codedHeight: 1080,
            displayWidth: 1920,
            displayHeight: 1080,
            timestamp: 0,
            duration: 250_000,
            colorSpace: {},
            allocationSize: jest.fn(() => 3 * 1024 * 1024),
            copyTo: jest.fn(async () => {
              copyToStarted.resolve();
              return await pendingCopyTo.promise;
            }),
            timestampSeconds: ts,
          } as unknown as VideoFrame;
          return {
            done: false,
            value: {
              close: jest.fn(),
              duration: 0.25,
              timestamp: ts,
              toVideoFrame: jest.fn(() => frame),
            } as unknown as VideoSample,
          };
        }
        if (idx === 1) {
          return { done: false, value: videoSampleAt(0.25) };
        }
        if (idx === 2) {
          prefetchNextStarted.resolve();
          return await pendingPrefetchNext.promise;
        }
        return { done: true, value: undefined };
      },
      async return() {
        return { done: true, value: undefined };
      },
      async throw(err) {
        throw err;
      },
      [Symbol.asyncIterator]() {
        return this;
      },
      async [Symbol.asyncDispose]() {},
    });

    const track = {
      canDecode: jest.fn(async () => true),
      getCodec: jest.fn(async () => "avc"),
      getDecoderConfig: jest.fn(async () => ({ codec: "avc1.640028" })),
      getDisplayHeight: jest.fn(async () => 1080),
      getDisplayWidth: jest.fn(async () => 1920),
      getDurationFromMetadata: jest.fn(async () => 1.0),
      getFirstTimestamp: jest.fn(async () => 0),
      getRotation: jest.fn(async () => 0),
    };

    (Input as jest.Mock).mockImplementation(() => ({
      dispose: jest.fn(),
      getPrimaryVideoTrack: jest.fn(async () => track),
    }));
    (EncodedPacketSink as jest.Mock).mockImplementation(() => ({ packets: multiPackets }));
    (VideoSampleSink as jest.Mock).mockImplementation(() => ({
      getSample: jest.fn(),
      samples: jest.fn(() => controlledSamples()),
    }));

    try {
      const controller = new Mp4MediabunnyController("https://example.com/video.mp4");

      // 1. Mid-copyTo race: paused getFrame starts copyTo(), then setPlaybackActive(true) runs before copyTo() settles.
      controller.setPlaybackActive(false);
      const frame0Promise = controller.getFrame(fromNanoSec(0n));
      await copyToStarted.promise;
      controller.setPlaybackActive(true);
      pendingCopyTo.resolve([{ offset: 0, stride: 1920 }]);
      await frame0Promise;
      expect(controller.getOffSurfaceCacheBytes()).toBe(0);

      // 2. Mid-prefetch document.hidden race: frame 0.25 finishes -> prefetch starts awaiting frame 0.5 ->
      // document becomes hidden -> prefetch resolves -> MUST close VideoFrame and leave cache empty!
      await controller.getFrame(fromNanoSec(250_000_000n));
      await prefetchNextStarted.promise;
      mockDoc.hidden = true;
      mockDoc.visibilityState = "hidden";
      for (const listener of visibilityListeners) {
        listener();
      }
      expect(controller.getCachedFrameCount()).toBe(0);

      const prefetchedFrame = {
        close: prefetchedFrameClose,
        clone: jest.fn(() => videoFrameAt(0.5)),
        timestampSeconds: 0.5,
      } as unknown as VideoFrame;
      pendingPrefetchNext.resolve({
        done: false,
        value: {
          close: jest.fn(),
          duration: 0.25,
          timestamp: 0.5,
          toVideoFrame: jest.fn(() => prefetchedFrame),
        } as unknown as VideoSample,
      });
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
      expect(prefetchedFrameClose).toHaveBeenCalledTimes(1);
      expect(controller.getCachedFrameCount()).toBe(0);
      expect(controller.getLiveFrameCount()).toBe(0);

      await controller.dispose();
    } finally {
      (globalThis as { VideoFrame?: unknown }).VideoFrame = originalVideoFrame;
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  });

  it("auto-purges paused off-surface cache after 15s idle in worker contexts without document", async () => {
    const originalVideoFrame = (globalThis as { VideoFrame?: unknown }).VideoFrame;
    const originalDocument = (globalThis as { document?: unknown }).document;
    class MockVideoFrame {
      public readonly close = jest.fn();
    }
    (globalThis as unknown as { VideoFrame: typeof MockVideoFrame }).VideoFrame = MockVideoFrame;
    (globalThis as { document?: unknown }).document = undefined;

    async function* multiPackets(): AsyncGenerator<EncodedPacket> {
      yield { duration: 0.25, sequenceNumber: 0, timestamp: 0 } as EncodedPacket;
      yield { duration: 0.25, sequenceNumber: 1, timestamp: 0.25 } as EncodedPacket;
    }

    const sampleAt = (ts: number): VideoSample => {
      const frame = {
        close: jest.fn(),
        clone: jest.fn(() => videoFrameAt(ts)),
        format: "NV12",
        codedWidth: 1920,
        codedHeight: 1080,
        displayWidth: 1920,
        displayHeight: 1080,
        timestamp: Math.round(ts * 1e6),
        duration: 250_000,
        colorSpace: {},
        allocationSize: jest.fn(() => 4 * 1024 * 1024),
        copyTo: jest.fn(async () => [{ offset: 0, stride: 1920 }]),
        timestampSeconds: ts,
      } as unknown as VideoFrame;
      return {
        close: jest.fn(),
        duration: 0.25,
        timestamp: ts,
        toVideoFrame: jest.fn(() => frame),
      } as unknown as VideoSample;
    };

    const track = {
      canDecode: jest.fn(async () => true),
      getCodec: jest.fn(async () => "avc"),
      getDecoderConfig: jest.fn(async () => ({ codec: "avc1.640028" })),
      getDisplayHeight: jest.fn(async () => 1080),
      getDisplayWidth: jest.fn(async () => 1920),
      getDurationFromMetadata: jest.fn(async () => 0.5),
      getFirstTimestamp: jest.fn(async () => 0),
      getRotation: jest.fn(async () => 0),
    };

    (Input as jest.Mock).mockImplementation(() => ({
      dispose: jest.fn(),
      getPrimaryVideoTrack: jest.fn(async () => track),
    }));
    (EncodedPacketSink as jest.Mock).mockImplementation(() => ({ packets: multiPackets }));
    (VideoSampleSink as jest.Mock).mockImplementation(() => ({
      getSample: jest.fn(),
      samples: jest.fn(() => noSamples([sampleAt(0), sampleAt(0.25)])),
    }));

    jest.useFakeTimers();
    try {
      const controller = new Mp4MediabunnyController("https://example.com/video.mp4");
      controller.setPlaybackActive(false);
      await controller.getFrame(fromNanoSec(0n));
      expect(controller.getOffSurfaceCacheBytes()).toBe(4 * 1024 * 1024);

      jest.advanceTimersByTime(15_000);
      expect(controller.getOffSurfaceCacheBytes()).toBe(0);

      await controller.dispose();
    } finally {
      jest.useRealTimers();
      (globalThis as { VideoFrame?: unknown }).VideoFrame = originalVideoFrame;
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  });
});
