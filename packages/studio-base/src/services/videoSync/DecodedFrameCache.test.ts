// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import type { RawDecodedFramePlanes } from "@foxglove/studio-base/services/videoDecode";

import { DecodedFrameCache, computeDecodedFrameCacheL2BudgetBytes } from "./DecodedFrameCache";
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

  public constructor(data: AllowSharedBufferSource, init: VideoFrameBufferInit) {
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

function makeEvent(topic: string, receiveMs: number): MessageEvent<CompressedVideo> {
  const sec = Math.floor(receiveMs / 1000);
  const nsec = (receiveMs % 1000) * 1_000_000;
  return {
    topic,
    receiveTime: { sec, nsec },
    message: {
      timestamp: { sec, nsec },
      frame_id: topic,
      data: new Uint8Array([0, 0, 0, 1, 0x65]),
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

describe("DecodedFrameCache", () => {
  const origVideoFrame = globalThis.VideoFrame;

  beforeEach(() => {
    (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = ReconstructableFakeVideoFrame;
  });

  afterEach(() => {
    (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = origVideoFrame;
  });

  it("reconstructs exact full-res VideoFrame with pixel fidelity, metadata, and balanced LiveVideoFrameTracker", () => {
    const tracker = new LiveVideoFrameTracker();
    const cache = new DecodedFrameCache({
      tracker,
      maxL2Bytes: 1024 * 1024,
      maxL1Bytes: 256 * 1024,
    });
    const planes = makePlanes(4608, 0xab);
    const event = makeEvent("/cam0", 1000);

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

    // L2 RAM stores raw bytes only -> ZERO live VideoFrame surfaces pinned!
    expect(tracker.getCurrent()).toBe(0);
    expect(cache.has("/cam0", 1_000_000_000n)).toBe(true);

    // Checkout reconstructs exact VideoFrame with matching pixels, visibleRect, and colorSpace.
    const checkedOut = cache.checkout("/cam0", 1_000_000_000n);
    expect(checkedOut).toBeDefined();
    expect(tracker.getCurrent()).toBe(1);
    const vf = checkedOut!.frame as unknown as ReconstructableFakeVideoFrame;
    expect(vf.format).toBe("NV12");
    expect(vf.codedWidth).toBe(64);
    expect(vf.codedHeight).toBe(48);
    expect(vf.displayWidth).toBe(64);
    expect(vf.displayHeight).toBe(48);
    expect(vf.colorSpace).toEqual({
      primaries: "bt709",
      transfer: "bt709",
      matrix: "bt709",
      fullRange: false,
    });
    expect(vf.pixels[0]).toBe(0xab);
    expect(vf.pixels[4607]).toBe(0xab);

    vf.close();
    checkedOut!.onFrameClosed();
    expect(tracker.getCurrent()).toBe(0);

    cache.dispose();
    expect(tracker.getCurrent()).toBe(0);
  });

  it("enforces L2 LRU byte eviction and purges paused L1 hot tier on document.hidden, resume, and dispose", () => {
    const tracker = new LiveVideoFrameTracker();
    const cache = new DecodedFrameCache({
      tracker,
      maxL2Bytes: 10_000, // fits at most 2 entries of 4608 bytes
      maxL1Bytes: 10_000,
    });
    cache.setPausedMode("paused");

    for (let i = 0; i < 3; i++) {
      cache.putPlanes({
        topic: "/cam0",
        receiveTimeNs: BigInt((i + 1) * 33_000_000),
        publishTimeNs: BigInt((i + 1) * 33_000_000),
        isKeyframe: i === 0,
        event: makeEvent("/cam0", (i + 1) * 33),
        planes: makePlanes(4608, 0x10 + i),
      });
    }

    // Oldest frame (33ms) was evicted by 10_000-byte LRU cap; frames 66ms and 99ms remain!
    expect(cache.has("/cam0", 33_000_000n)).toBe(false);
    expect(cache.has("/cam0", 66_000_000n)).toBe(true);
    expect(cache.has("/cam0", 99_000_000n)).toBe(true);
    expect(cache.getStats().l2Bytes).toBe(9216);

    // Paused checkout promotes to L1 hot cache while paused -> L1 holds 1 cached VideoFrame.
    const hit1 = cache.checkout("/cam0", 66_000_000n);
    expect(hit1).toBeDefined();
    hit1!.frame.close();
    hit1!.onFrameClosed();
    expect(cache.getStats().l1Entries).toBe(1);
    expect(tracker.getCurrent()).toBe(1);

    // document.hidden auto-purges L1 immediately -> 0 live VideoFrames!
    cache.onDocumentHidden();
    expect(cache.getStats().l1Entries).toBe(0);
    expect(tracker.getCurrent()).toBe(0);

    // Re-populate L1 in paused mode, then resume playback -> auto-purges L1 immediately!
    const hit2 = cache.checkout("/cam0", 99_000_000n);
    hit2!.frame.close();
    hit2!.onFrameClosed();
    expect(cache.getStats().l1Entries).toBe(1);
    cache.setPausedMode("playing");
    expect(cache.getStats().l1Entries).toBe(0);
    expect(tracker.getCurrent()).toBe(0);

    cache.dispose();
    expect(cache.getStats()).toMatchObject({ l2Entries: 0, l2Bytes: 0, l1Entries: 0, l1Bytes: 0 });
    expect(tracker.getCurrent()).toBe(0);
  });

  it("scales L2 RAM budget safely with deviceMemory", () => {
    const lowMem = computeDecodedFrameCacheL2BudgetBytes({ deviceMemory: 2 }, undefined);
    const highMem = computeDecodedFrameCacheL2BudgetBytes({ deviceMemory: 16 }, undefined);
    expect(lowMem).toBeLessThan(highMem);
    expect(highMem).toBeLessThanOrEqual(512 * 1024 * 1024);
  });

  it("protects anchor frames (seek targets / keyframes) ahead of normal streaming frames during L2 LRU eviction", () => {
    const tracker = new LiveVideoFrameTracker();
    const cache = new DecodedFrameCache({
      tracker,
      maxL2Bytes: 10_000, // fits 2 entries of 4608 bytes
      maxL1Bytes: 0,
    });

    // Insert 1 anchor frame (e.g. cold seek / loop-start target) + 1 normal streaming frame.
    cache.putPlanes({
      topic: "/cam0",
      receiveTimeNs: 1_000_000_000n,
      publishTimeNs: 1_000_000_000n,
      isKeyframe: false,
      priority: "anchor",
      event: makeEvent("/cam0", 1000),
      planes: makePlanes(4608, 0xaa),
    });
    expect(cache.getEstimatedFrameBytes("/cam0")).toBe(4608);

    cache.putPlanes({
      topic: "/cam0",
      receiveTimeNs: 1_033_000_000n,
      publishTimeNs: 1_033_000_000n,
      isKeyframe: false,
      priority: "normal",
      event: makeEvent("/cam0", 1033),
      planes: makePlanes(4608, 0xbb),
    });

    // Inserting a 3rd normal streaming frame MUST evict the older normal frame (1033ms), NOT the anchor (1000ms)!
    cache.putPlanes({
      topic: "/cam0",
      receiveTimeNs: 1_066_000_000n,
      publishTimeNs: 1_066_000_000n,
      isKeyframe: false,
      priority: "normal",
      event: makeEvent("/cam0", 1066),
      planes: makePlanes(4608, 0xcc),
    });

    expect(cache.has("/cam0", 1_000_000_000n)).toBe(true);
    expect(cache.has("/cam0", 1_033_000_000n)).toBe(false);
    expect(cache.has("/cam0", 1_066_000_000n)).toBe(true);

    cache.dispose();
    expect(tracker.getCurrent()).toBe(0);
  });
});
