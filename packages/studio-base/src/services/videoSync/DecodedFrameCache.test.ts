// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import type { RawDecodedFramePlanes } from "@foxglove/studio-base/services/videoDecode";

import {
  DEFAULT_DECODED_CACHE_L1_MAX_BYTES,
  DEFAULT_DECODED_CACHE_L2_MAX_BYTES,
  DecodedFrameCache,
  computeDecodedFrameCacheL2BudgetBytes,
} from "./DecodedFrameCache";
import { LiveVideoFrameTracker } from "./types";

class ReconstructableFakeVideoFrame {
  public readonly format: VideoPixelFormat;
  public readonly codedWidth: number;
  public readonly codedHeight: number;
  public readonly displayWidth: number;
  public readonly displayHeight: number;
  public readonly timestamp: number;
  public readonly visibleRect: { x: number; y: number; width: number; height: number };
  public readonly colorSpace: VideoColorSpaceInit | undefined;
  public readonly pixels: Uint8Array;
  public closed = false;

  public constructor(data: AllowSharedBufferSource | FakeImageBitmap, init: VideoFrameBufferInit) {
    if (data instanceof FakeImageBitmap) {
      this.format = "RGBA";
      this.codedWidth = data.width;
      this.codedHeight = data.height;
      this.displayWidth = init.displayWidth ?? data.width;
      this.displayHeight = init.displayHeight ?? data.height;
      this.timestamp = init.timestamp;
      this.visibleRect = { x: 0, y: 0, width: data.width, height: data.height };
      this.colorSpace = undefined;
      this.pixels = new Uint8Array(4);
      return;
    }
    this.format = init.format;
    this.codedWidth = init.codedWidth;
    this.codedHeight = init.codedHeight;
    this.displayWidth = init.displayWidth ?? init.codedWidth;
    this.displayHeight = init.displayHeight ?? init.codedHeight;
    this.timestamp = init.timestamp;
    this.visibleRect = init.visibleRect
      ? {
          x: init.visibleRect.x ?? 0,
          y: init.visibleRect.y ?? 0,
          width: init.visibleRect.width ?? init.codedWidth,
          height: init.visibleRect.height ?? init.codedHeight,
        }
      : { x: 0, y: 0, width: init.codedWidth, height: init.codedHeight };
    this.colorSpace = init.colorSpace;
    const view =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
    this.pixels = view.slice();
  }

  public clone(): ReconstructableFakeVideoFrame {
    if (this.closed) {
      throw new Error("Cannot clone closed VideoFrame");
    }
    return new ReconstructableFakeVideoFrame(this.pixels, {
      format: this.format,
      codedWidth: this.codedWidth,
      codedHeight: this.codedHeight,
      displayWidth: this.displayWidth,
      displayHeight: this.displayHeight,
      timestamp: this.timestamp,
      visibleRect: this.visibleRect,
      colorSpace: this.colorSpace,
    });
  }

  public close(): void {
    this.closed = true;
  }
}

class FakeImageBitmap {
  public closed = false;
  public readonly close = jest.fn(() => {
    this.closed = true;
  });

  public constructor(
    public readonly width: number,
    public readonly height: number,
  ) {}
}

function makeEvent(topic: string, receiveMs: number, slabBytes = 5): MessageEvent<CompressedVideo> {
  const sec = Math.floor(receiveMs / 1000);
  const nsec = (receiveMs % 1000) * 1_000_000;
  const slab = new Uint8Array(Math.max(5, slabBytes));
  slab.set([0, 0, 0, 1, 0x65], 0);
  return {
    topic,
    receiveTime: { sec, nsec },
    message: {
      timestamp: { sec, nsec },
      frame_id: topic,
      data: slab.subarray(0, 5),
      format: "h264",
    },
    schemaName: "foxglove.CompressedVideo",
    sizeInBytes: 5,
  };
}

function makePlanes(byteSize: number, fillByte: number): RawDecodedFramePlanes {
  const buffer = new Uint8Array(byteSize);
  buffer.fill(fillByte);
  return {
    format: "NV12",
    codedWidth: 64,
    codedHeight: 48,
    displayWidth: 64,
    displayHeight: 48,
    timestamp: 123_456,
    colorSpace: { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false },
    layout: [
      { offset: 0, stride: 64 },
      { offset: Math.floor((byteSize * 2) / 3), stride: 64 },
    ],
    buffer,
  };
}

describe("DecodedFrameCache (V2 Paused-Only <= 20 MiB Micro-Ring)", () => {
  const origVideoFrame = globalThis.VideoFrame;

  beforeEach(() => {
    (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = ReconstructableFakeVideoFrame;
  });

  afterEach(() => {
    jest.useRealTimers();
    (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = origVideoFrame;
  });

  it("reconstructs exact VideoFrame from planes fallback with zero L1 clones and strips event.message.data", () => {
    const tracker = new LiveVideoFrameTracker();
    const cache = new DecodedFrameCache({
      tracker,
      maxL2Bytes: 1024 * 1024,
      maxL1Bytes: 256 * 1024, // ignored in V2: L1 permanently 0
    });
    const planes = makePlanes(4608, 0xab);
    const event = makeEvent("/cam0", 1000, 4 * 1024 * 1024);

    expect(
      cache.putPlanes({
        topic: "/cam0",
        receiveTimeNs: 1_000_000_000n,
        publishTimeNs: 1_000_000_000n,
        isKeyframe: true,
        event,
        planes,
      }),
    ).toBe(true);

    // Zero L1 clones and zero live VideoFrame surfaces pinned!
    expect(DEFAULT_DECODED_CACHE_L1_MAX_BYTES).toBe(0);
    expect(cache.getStats().l1Entries).toBe(0);
    expect(cache.getStats().maxL1Bytes).toBe(0);
    expect(tracker.getCurrent()).toBe(0);
    expect(cache.has("/cam0", 1_000_000_000n)).toBe(true);
    expect(cache.hasFullRes("/cam0", 1_000_000_000n)).toBe(true);

    const checkedOut = cache.checkout("/cam0", 1_000_000_000n);
    expect(checkedOut).toBeDefined();
    // Scalar metadata only — NEVER retains event or backing 4 MiB packSlab!
    expect("event" in checkedOut!).toBe(false);
    expect(checkedOut!.metadata).toEqual({
      topic: "/cam0",
      receiveTimeNs: 1_000_000_000n,
      publishTimeNs: 1_000_000_000n,
      frameId: "/cam0",
      format: "h264",
      schemaName: "foxglove.CompressedVideo",
      isKeyframe: true,
    });
    expect(tracker.getCurrent()).toBe(1);
    const vf = checkedOut!.frame as unknown as ReconstructableFakeVideoFrame;
    expect(vf.format).toBe("NV12");
    expect(vf.codedWidth).toBe(64);
    expect(vf.codedHeight).toBe(48);
    expect(vf.pixels[0]).toBe(0xab);
    expect(vf.pixels[4607]).toBe(0xab);

    vf.close();
    checkedOut!.onFrameClosed();
    // Still 0 L1 clones after paused checkout!
    expect(cache.getStats().l1Entries).toBe(0);
    expect(tracker.getCurrent()).toBe(0);

    cache.dispose();
    expect(tracker.getCurrent()).toBe(0);
  });

  it("stores GPU-downscaled ImageBitmaps with logicalWidth/Height, closes on eviction/purge, and rejects playback writes", () => {
    const tracker = new LiveVideoFrameTracker();
    const cache = new DecodedFrameCache({
      tracker,
      maxL2Bytes: 2 * 1024 * 1024, // fits 2 x 640x360 RGBA (~0.88 MiB each)
    });

    const bm1 = new FakeImageBitmap(640, 360);
    const bm2 = new FakeImageBitmap(640, 360);
    const bm3 = new FakeImageBitmap(640, 360);

    expect(
      cache.putBitmap({
        topic: "/cam0",
        receiveTimeNs: 100_000_000n,
        publishTimeNs: 100_000_000n,
        isKeyframe: false,
        bitmap: bm1,
        logicalWidth: 1920,
        logicalHeight: 1080,
      }),
    ).toBe(true);
    expect(
      cache.putBitmap({
        topic: "/cam0",
        receiveTimeNs: 133_000_000n,
        publishTimeNs: 133_000_000n,
        isKeyframe: false,
        bitmap: bm2,
        logicalWidth: 1920,
        logicalHeight: 1080,
      }),
    ).toBe(true);
    // 3rd bitmap evicts bm1 and deterministically closes it!
    expect(
      cache.putBitmap({
        topic: "/cam0",
        receiveTimeNs: 166_000_000n,
        publishTimeNs: 166_000_000n,
        isKeyframe: false,
        bitmap: bm3,
        logicalWidth: 1920,
        logicalHeight: 1080,
      }),
    ).toBe(true);

    expect(bm1.close).toHaveBeenCalledTimes(1);
    expect(bm2.close).not.toHaveBeenCalled();
    expect(bm3.close).not.toHaveBeenCalled();
    expect(cache.has("/cam0", 100_000_000n)).toBe(false);
    expect(cache.has("/cam0", 133_000_000n)).toBe(true);
    // Downscaled 640x360 vs logical 1920x1080 -> hasFullRes is false (export/zoom decodes full-res!)
    expect(cache.hasFullRes("/cam0", 133_000_000n)).toBe(false);

    const preview = cache.checkoutPreview("/cam0", 133_000_000n);
    expect(preview?.kind).toBe("bitmap");
    if (preview?.kind === "bitmap") {
      expect(preview.bitmap).toBe(bm2);
      expect(preview.logicalWidth).toBe(1920);
      expect(preview.logicalHeight).toBe(1080);
      expect(preview.isFullRes).toBe(false);
    }
    expect(tracker.getCurrent()).toBe(0);

    // startPlayback() (`setPausedMode("playing")`) MUST immediately purge to 0 MiB and close all bitmaps!
    cache.setPausedMode("playing");
    expect(cache.getL2Bytes()).toBe(0);
    expect(cache.getL2Count()).toBe(0);
    expect(bm2.close).toHaveBeenCalledTimes(1);
    expect(bm3.close).toHaveBeenCalledTimes(1);

    // Insertions while playing MUST be rejected (closing incoming bitmap immediately -> 0 MiB playing!).
    const bmPlaying = new FakeImageBitmap(640, 360);
    expect(
      cache.putBitmap({
        topic: "/cam0",
        receiveTimeNs: 200_000_000n,
        publishTimeNs: 200_000_000n,
        isKeyframe: false,
        bitmap: bmPlaying,
        logicalWidth: 1920,
        logicalHeight: 1080,
      }),
    ).toBe(false);
    expect(bmPlaying.close).toHaveBeenCalledTimes(1);
    expect(
      cache.putPlanes({
        topic: "/cam0",
        receiveTimeNs: 200_000_000n,
        publishTimeNs: 200_000_000n,
        isKeyframe: false,
        planes: makePlanes(4608, 0x22),
      }),
    ).toBe(false);
    expect(cache.getL2Bytes()).toBe(0);

    cache.dispose();
  });

  it("purges immediately to 0 MiB on document.hidden and after 15s paused idle", () => {
    jest.useFakeTimers();
    const cache = new DecodedFrameCache({
      maxL2Bytes: 4 * 1024 * 1024,
      idlePurgeMs: 15_000,
    });

    const bmHidden = new FakeImageBitmap(640, 360);
    expect(
      cache.putBitmap({
        topic: "/cam0",
        receiveTimeNs: 33_000_000n,
        publishTimeNs: 33_000_000n,
        isKeyframe: true,
        bitmap: bmHidden,
        logicalWidth: 1920,
        logicalHeight: 1080,
      }),
    ).toBe(true);
    expect(cache.getL2Count()).toBe(1);

    // document.hidden purges ALL cached entries immediately to 0 MiB!
    cache.onDocumentHidden();
    expect(cache.getL2Count()).toBe(0);
    expect(cache.getL2Bytes()).toBe(0);
    expect(bmHidden.close).toHaveBeenCalledTimes(1);

    // Re-populate while paused and verify 15s idle purge!
    const bmIdle = new FakeImageBitmap(640, 360);
    expect(
      cache.putBitmap({
        topic: "/cam0",
        receiveTimeNs: 66_000_000n,
        publishTimeNs: 66_000_000n,
        isKeyframe: false,
        bitmap: bmIdle,
        logicalWidth: 1920,
        logicalHeight: 1080,
      }),
    ).toBe(true);
    jest.advanceTimersByTime(14_999);
    expect(cache.getL2Count()).toBe(1);
    expect(bmIdle.close).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(cache.getL2Count()).toBe(0);
    expect(cache.getL2Bytes()).toBe(0);
    expect(bmIdle.close).toHaveBeenCalledTimes(1);

    cache.dispose();
  });

  it("caps global paused micro-ring budget strictly <= 20 MiB regardless of deviceMemory", () => {
    const lowMem = computeDecodedFrameCacheL2BudgetBytes({ deviceMemory: 2 }, undefined);
    const midMem = computeDecodedFrameCacheL2BudgetBytes({ deviceMemory: 4 }, undefined);
    const highMem = computeDecodedFrameCacheL2BudgetBytes({ deviceMemory: 8 }, undefined);
    const hugeMem = computeDecodedFrameCacheL2BudgetBytes({ deviceMemory: 32 }, undefined);
    expect(lowMem).toBe(12 * 1024 * 1024);
    expect(midMem).toBe(16 * 1024 * 1024);
    expect(highMem).toBe(20 * 1024 * 1024);
    expect(hugeMem).toBe(DEFAULT_DECODED_CACHE_L2_MAX_BYTES);
    expect(DEFAULT_DECODED_CACHE_L2_MAX_BYTES).toBe(20 * 1024 * 1024);

    // Even explicit caller maxL2Bytes cannot exceed the 20 MiB hard ceiling!
    const clamped = new DecodedFrameCache({ maxL2Bytes: 512 * 1024 * 1024 });
    expect(clamped.getMaxL2Bytes()).toBe(20 * 1024 * 1024);
    clamped.dispose();
  });

  it("protects anchor frames ahead of normal frames during LRU eviction", () => {
    const tracker = new LiveVideoFrameTracker();
    const cache = new DecodedFrameCache({
      tracker,
      maxL2Bytes: 10_000, // fits 2 entries of 4608 bytes
    });

    cache.putPlanes({
      topic: "/cam0",
      receiveTimeNs: 1_000_000_000n,
      publishTimeNs: 1_000_000_000n,
      isKeyframe: false,
      priority: "anchor",
      planes: makePlanes(4608, 0xaa),
    });
    expect(cache.getEstimatedFrameBytes("/cam0")).toBe(4608);

    cache.putPlanes({
      topic: "/cam0",
      receiveTimeNs: 1_033_000_000n,
      publishTimeNs: 1_033_000_000n,
      isKeyframe: false,
      priority: "normal",
      planes: makePlanes(4608, 0xbb),
    });

    cache.putPlanes({
      topic: "/cam0",
      receiveTimeNs: 1_066_000_000n,
      publishTimeNs: 1_066_000_000n,
      isKeyframe: false,
      priority: "normal",
      planes: makePlanes(4608, 0xcc),
    });

    expect(cache.has("/cam0", 1_000_000_000n)).toBe(true);
    expect(cache.has("/cam0", 1_033_000_000n)).toBe(false);
    expect(cache.has("/cam0", 1_066_000_000n)).toBe(true);

    cache.dispose();
    expect(tracker.getCurrent()).toBe(0);
  });
});
