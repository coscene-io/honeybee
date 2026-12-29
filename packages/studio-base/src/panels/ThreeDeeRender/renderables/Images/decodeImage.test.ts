/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { H264 } from "@foxglove/den/video";

import { CompressedImageTypes, CompressedVideo } from "./ImageTypes";
import { StillImageWorkerPool } from "./WorkerImageDecoder";
import {
  DEFAULT_DECODED_BITMAP_CACHE_MAX_BYTES,
  DecodedImageBitmapCache,
  LOW_MEMORY_DECODED_BITMAP_CACHE_MAX_BYTES,
  decodeCompressedImageToBitmap,
  isCachedImageBitmap,
  isVideoKeyframe,
  getVideoDecoderConfig,
  decodeRawImage,
  parseJpegDimensions,
} from "./decodeImage";
import { Image as RosImage } from "../../ros";

function createMockTime() {
  return { sec: 0, nsec: 0 };
}

function createMockVideoFrame(override?: Partial<CompressedVideo>): CompressedVideo {
  return {
    data: new Uint8Array([]),
    format: "h264",
    timestamp: createMockTime(),
    frame_id: "frame_video",
    ...override,
  };
}

describe("decodeCompressedImageToBitmap", () => {
  it("should decode a compressed image to an ImageBitmap", async () => {
    const mockImage: CompressedImageTypes = {
      data: new Uint8Array([1, 2, 3]),
      format: "jpeg",
      timestamp: createMockTime(),
      frame_id: "frame_1",
    };
    const bitmap = await decodeCompressedImageToBitmap(mockImage);
    expect(bitmap).toBeInstanceOf(ImageBitmap);
  });
});

describe("parseJpegDimensions", () => {
  function makeMinimalJpegHeader(width: number, height: number, sofMarker = 0xc0): Uint8Array {
    // SOI + APP0 (length 6) + SOF0/SOF2 (length 11: precision=8, H, W, comps=3) + SOS
    return new Uint8Array([
      0xff,
      0xd8, // SOI
      0xff,
      0xe0,
      0x00,
      0x06,
      0x4a,
      0x46,
      0x49,
      0x46, // APP0 payload
      0xff,
      sofMarker,
      0x00,
      0x0b, // segment length 11
      0x08, // precision
      (height >>> 8) & 0xff,
      height & 0xff,
      (width >>> 8) & 0xff,
      width & 0xff,
      0x03,
      0x01,
      0x11,
      0x00,
      0xff,
      0xda, // SOS
    ]);
  }

  it("extracts exact width and height from SOF0 and SOF2 JPEG headers", () => {
    expect(parseJpegDimensions(makeMinimalJpegHeader(1920, 1080, 0xc0))).toEqual({
      width: 1920,
      height: 1080,
    });
    expect(parseJpegDimensions(makeMinimalJpegHeader(3840, 2160, 0xc2))).toEqual({
      width: 3840,
      height: 2160,
    });
  });

  it("returns undefined for non-JPEG or truncated buffers", () => {
    expect(parseJpegDimensions(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeUndefined();
    expect(parseJpegDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xc0]))).toBeUndefined();
    expect(parseJpegDimensions(new Uint8Array([]))).toBeUndefined();
  });
});

describe("DecodedImageBitmapCache", () => {
  const makeBitmap = (width: number, height: number) => {
    const close = jest.fn();
    return {
      bitmap: { width, height, close } as unknown as ImageBitmap,
      close,
    };
  };

  it("serves O(1) LRU hits, evicts unpinned bitmaps under byte budget, protects pinned entries, and closes all on dispose", () => {
    // Budget fits exactly 2 bitmaps of 10x10 RGBA (400 bytes each = 800 bytes).
    const cache = new DecodedImageBitmapCache({ maxBytes: 800, maxEntries: 10 });
    const b1 = makeBitmap(10, 10);
    const b2 = makeBitmap(10, 10);
    const b3 = makeBitmap(10, 10);
    const k1 = DecodedImageBitmapCache.makeKey("/cam0", 1n, "p1");
    const k2 = DecodedImageBitmapCache.makeKey("/cam0", 2n, "p1");
    const k3 = DecodedImageBitmapCache.makeKey("/cam0", 3n, "p1");

    expect(cache.get(k1)).toBeUndefined();
    cache.set(k1, "/cam0", b1.bitmap);
    cache.set(k2, "/cam0", b2.bitmap);
    expect(isCachedImageBitmap(b1.bitmap)).toBe(true);
    expect(isCachedImageBitmap(b2.bitmap)).toBe(true);

    // Pin k1 so inserting k3 MUST evict k2 instead of pinned k1!
    cache.pin("panel-1", k1);
    cache.set(k3, "/cam0", b3.bitmap);
    expect(cache.get(k1)).toBe(b1.bitmap);
    expect(cache.get(k2)).toBeUndefined();
    expect(cache.get(k3)).toBe(b3.bitmap);
    expect(b1.close).not.toHaveBeenCalled();
    expect(b2.close).toHaveBeenCalledTimes(1);
    expect(isCachedImageBitmap(b2.bitmap)).toBe(false);

    // Unpin + evictUnpinned closes remaining entries cleanly.
    cache.unpin("panel-1");
    cache.evictUnpinned();
    expect(b1.close).toHaveBeenCalledTimes(1);
    expect(b3.close).toHaveBeenCalledTimes(1);
    expect(cache.getStats().size).toBe(0);

    cache.dispose();
  });

  it("preserves a pinned canonical bitmap when a duplicate decode races on the same key", () => {
    const cache = new DecodedImageBitmapCache({ maxBytes: 1024 * 1024, maxEntries: 10 });
    const first = makeBitmap(16, 16);
    const duplicate = makeBitmap(16, 16);
    const key = DecodedImageBitmapCache.makeKey("/cam0", 100n, "p1");

    const canonical1 = cache.set(key, "/cam0", first.bitmap);
    cache.pin("panel-1", key);
    expect(canonical1).toBe(first.bitmap);

    // Concurrent second panel finishes decoding the same immutable frame key:
    // MUST NOT close the pinned first bitmap; closes duplicate and returns canonical first!
    const canonical2 = cache.set(key, "/cam0", duplicate.bitmap);
    expect(canonical2).toBe(first.bitmap);
    expect(first.close).not.toHaveBeenCalled();
    expect(duplicate.close).toHaveBeenCalledTimes(1);
    expect(isCachedImageBitmap(first.bitmap)).toBe(true);
    expect(isCachedImageBitmap(duplicate.bitmap)).toBe(false);

    cache.dispose();
    expect(first.close).toHaveBeenCalledTimes(1);
  });

  it("enforces lean 24 MiB default (16 MiB on <= 4 GiB) budget and evicts unpinned entries on document.hidden", () => {
    const originalDeviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    try {
      Object.defineProperty(navigator, "deviceMemory", { value: 8, configurable: true });
      const standardCache = new DecodedImageBitmapCache();
      expect(standardCache.getMaxBytes()).toBe(24 * 1024 * 1024);
      expect(DEFAULT_DECODED_BITMAP_CACHE_MAX_BYTES).toBe(24 * 1024 * 1024);

      const pinnedBmp = makeBitmap(16, 16);
      const unpinnedBmp = makeBitmap(16, 16);
      const k1 = DecodedImageBitmapCache.makeKey("/cam0", 1n);
      const k2 = DecodedImageBitmapCache.makeKey("/cam0", 2n);
      standardCache.set(k1, "/cam0", pinnedBmp.bitmap);
      standardCache.set(k2, "/cam0", unpinnedBmp.bitmap);
      standardCache.pin("panel-1", k1);

      Object.defineProperty(document, "hidden", { value: true, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(unpinnedBmp.close).toHaveBeenCalledTimes(1);
      expect(pinnedBmp.close).not.toHaveBeenCalled();
      expect(standardCache.getStats().size).toBe(1);
      standardCache.dispose();

      Object.defineProperty(navigator, "deviceMemory", { value: 4, configurable: true });
      const lowMemCache = new DecodedImageBitmapCache();
      expect(lowMemCache.getMaxBytes()).toBe(16 * 1024 * 1024);
      expect(LOW_MEMORY_DECODED_BITMAP_CACHE_MAX_BYTES).toBe(16 * 1024 * 1024);
      lowMemCache.dispose();
    } finally {
      Object.defineProperty(navigator, "deviceMemory", {
        value: originalDeviceMemory,
        configurable: true,
      });
      if (originalHidden != undefined) {
        Object.defineProperty(document, "hidden", originalHidden);
      } else {
        Object.defineProperty(document, "hidden", { value: false, configurable: true });
      }
    }
  });
});

describe("StillImageWorkerPool", () => {
  it("caps default worker count at <= 2 even on high-core machines", () => {
    const originalConcurrency = navigator.hardwareConcurrency;
    try {
      Object.defineProperty(navigator, "hardwareConcurrency", { value: 16, configurable: true });
      const pool16 = new StillImageWorkerPool();
      expect(pool16.getMaxWorkers()).toBe(2);
      pool16.dispose();

      Object.defineProperty(navigator, "hardwareConcurrency", { value: 2, configurable: true });
      const pool2 = new StillImageWorkerPool();
      expect(pool2.getMaxWorkers()).toBe(1);
      pool2.dispose();
    } finally {
      Object.defineProperty(navigator, "hardwareConcurrency", {
        value: originalConcurrency,
        configurable: true,
      });
    }
  });
});

describe("isVideoKeyframe", () => {
  it("should return true for a keyframe", () => {
    const mockVideoFrame = createMockVideoFrame({
      data: new Uint8Array([0x65]), // Mock IDR NAL unit
    });
    jest.spyOn(H264, "IsKeyframe").mockReturnValue(true);
    expect(isVideoKeyframe(mockVideoFrame)).toBe(true);
  });

  it("should return false for a non-keyframe", () => {
    const mockVideoFrame = createMockVideoFrame({
      data: new Uint8Array([0x41]), // Mock non-IDR NAL unit
    });
    jest.spyOn(H264, "IsKeyframe").mockReturnValue(false);
    expect(isVideoKeyframe(mockVideoFrame)).toBe(false);
  });
});

describe("getVideoDecoderConfig", () => {
  it("should return a VideoDecoderConfig for h264 format", () => {
    const mockVideoFrame = createMockVideoFrame({
      data: new Uint8Array([0x67]), // Mock SPS NAL unit
    });
    const mockConfig = { codec: "avc1.42E01E" };
    jest.spyOn(H264, "ParseDecoderConfig").mockReturnValue(mockConfig);
    expect(getVideoDecoderConfig(mockVideoFrame)).toEqual(mockConfig);
  });

  it("should return undefined for unsupported formats", () => {
    const mockVideoFrame = createMockVideoFrame({
      data: new Uint8Array([0x00]),
    });
    expect(getVideoDecoderConfig(mockVideoFrame)).toBeUndefined();
  });
});

describe("decodeRawImage", () => {
  function createMockROSImage(override?: Partial<RosImage>): RosImage {
    return {
      encoding: "rgb8",
      width: 2,
      height: 2,
      step: 6,
      data: new Uint8Array([]),
      header: {
        frame_id: "",
        stamp: {
          sec: 0,
          nsec: 0,
        },
        seq: undefined,
      },
      is_bigendian: false,
      ...override,
    };
  }

  it.each([
    ["yuv422", 10],
    ["uyvy", 10],
    ["yuv422_yuy2", 10],
    ["yuyv", 10],
    ["rgb8", 6],
    ["rgba8", 8],
    ["bgra8", 8],
    ["bgr8", 6],
    ["8UC3", 6],
    ["32FC1", 8],
    ["bayer_rggb8", 8],
    ["bayer_bggr8", 8],
    ["bayer_gbrg8", 8],
    ["bayer_grbg8", 8],
    ["mono8", 6],
    ["8UC1", 6],
  ])("should not throw for supported encoding: %s", (encoding, step) => {
    expect(() => {
      const mockImage = createMockROSImage({
        step,
        encoding,
        data: new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0]),
      });
      const output = new Uint8ClampedArray(12);
      decodeRawImage(mockImage, {}, output);
    }).not.toThrow();
  });

  it("should throw an error for unsupported encoding", () => {
    const mockImage = createMockROSImage({
      encoding: "unsupported",
    });
    const output = new Uint8ClampedArray(12);
    expect(() => {
      decodeRawImage(mockImage, {}, output);
    }).toThrow("Unsupported encoding unsupported");
  });

  it.each([
    ["yuv422", 10],
    ["uyvy", 10],
    ["yuv422_yuy2", 10],
    ["yuyv", 10],
    ["rgb8", 6],
    ["rgba8", 8],
    ["bgra8", 8],
    ["bgr8", 6],
    ["8UC3", 6],
    ["32FC1", 8],
    ["bayer_rggb8", 8],
    ["bayer_bggr8", 8],
    ["bayer_gbrg8", 8],
    ["bayer_grbg8", 8],
    ["mono8", 6],
    ["8UC1", 6],
  ])("should not throw for supported encoding: %s", (encoding, step) => {
    expect(() => {
      const mockImage = createMockROSImage({
        step,
        encoding,
        data: new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0]),
      });
      const output = new Uint8ClampedArray(12);
      decodeRawImage(mockImage, {}, output);
    }).not.toThrow();
  });
});
