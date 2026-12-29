// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as _ from "lodash-es";

import {
  decodeBGR8,
  decodeBGRA8,
  decodeBayerBGGR8,
  decodeBayerGBRG8,
  decodeBayerGRBG8,
  decodeBayerRGGB8,
  decodeFloat1c,
  decodeMono16,
  decodeMono8,
  decodeRGB8,
  decodeRGBA8,
  decodeUYVY,
  decodeYUYV,
} from "@foxglove/den/image";
import { H264, H265 } from "@foxglove/den/video";
import { RawImage } from "@foxglove/schemas";

import { CompressedImageTypes, CompressedVideo } from "./ImageTypes";
import { Image as RosImage } from "../../ros";
import { ColorModeSettings, getColorConverter } from "../colorMode";

/**
 * Fast O(header) JPEG dimension parser (reads SOF0/SOF1/SOF2 markers in <5us, 0 allocations).
 * Returns `undefined` for non-JPEG or malformed buffers so callers safely fall back to full decode.
 */
export function parseJpegDimensions(
  data: Uint8Array,
): { width: number; height: number } | undefined {
  if (data.byteLength < 4 || data[0] !== 0xff || data[1] !== 0xd8) {
    return undefined;
  }
  let offset = 2;
  const len = data.byteLength;
  while (offset + 4 <= len) {
    if (data[offset] !== 0xff) {
      return undefined;
    }
    while (offset < len && data[offset] === 0xff) {
      offset++;
    }
    if (offset >= len) {
      return undefined;
    }
    const marker = data[offset++]!;
    if (marker === 0xd9 || marker === 0xda) {
      // EOI or SOS (entropy-coded scan): no SOF found before scan.
      return undefined;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    if (offset + 2 > len) {
      return undefined;
    }
    const segmentLength = (data[offset]! << 8) | data[offset + 1]!;
    if (segmentLength < 2 || offset + segmentLength > len) {
      return undefined;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 7 > len) {
        return undefined;
      }
      const height = (data[offset + 3]! << 8) | data[offset + 4]!;
      const width = (data[offset + 5]! << 8) | data[offset + 6]!;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    offset += segmentLength;
  }
  return undefined;
}

export async function decodeCompressedImageToBitmap(
  image: CompressedImageTypes,
  resizeWidth?: number,
): Promise<ImageBitmap> {
  const bitmapData = new Blob([image.data as Uint8Array<ArrayBuffer>], {
    type: `image/${image.format}`,
  });
  return await createImageBitmap(
    bitmapData,
    resizeWidth != undefined ? { resizeWidth, resizeQuality: "low" } : undefined,
  );
}

export const DEFAULT_DECODED_BITMAP_CACHE_MAX_BYTES = 24 * 1024 * 1024;
export const LOW_MEMORY_DECODED_BITMAP_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_DECODED_BITMAP_CACHE_MAX_ENTRIES = 64;

type CachedBitmapEntry = {
  key: string;
  topic: string;
  bitmap: ImageBitmap;
  width: number;
  height: number;
  byteSize: number;
};

export type DecodedImageBitmapCacheStats = Readonly<{
  hits: number;
  misses: number;
  evictions: number;
  bytes: number;
  size: number;
}>;

/**
 * Tracks all ImageBitmap instances currently owned by any `DecodedImageBitmapCache` so
 * viewports never prematurely close cache-owned bitmaps on frame replacement or unmount.
 */
const cacheOwnedBitmaps = new WeakSet<ImageBitmap>();

export function isCachedImageBitmap(bitmap: ImageBitmap): boolean {
  return cacheOwnedBitmaps.has(bitmap);
}

function defaultBitmapCacheBudgetBytes(): number {
  const deviceMemory =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
      : undefined;
  if (typeof deviceMemory === "number" && Number.isFinite(deviceMemory) && deviceMemory <= 4) {
    return LOW_MEMORY_DECODED_BITMAP_CACHE_MAX_BYTES;
  }
  return DEFAULT_DECODED_BITMAP_CACHE_MAX_BYTES;
}

function closeBitmapSafe(bitmap: ImageBitmap): void {
  cacheOwnedBitmaps.delete(bitmap);
  try {
    bitmap.close();
  } catch {
    // Already closed or detached.
  }
}

/**
 * Bounded LRU cache of decoded `ImageBitmap` frames for `CompressedImage` (MJPEG/PNG/WebP)
 * and `RawImage` topics, keyed by `(topic, receiveTimeNs, variantKey)`.
 *
 * Enables O(1) zero-decode stepping, rewinding, and repeated re-watch loops while capping
 * VRAM usage and deterministically closing evicted bitmaps (never evicting a bitmap pinned
 * by a currently displayed panel).
 */
export class DecodedImageBitmapCache {
  readonly #entries = new Map<string, CachedBitmapEntry>();
  readonly #pinnedByConsumer = new Map<string, string>();
  readonly #maxBytes: number;
  readonly #maxEntries: number;
  #bytes = 0;
  #hits = 0;
  #misses = 0;
  #evictions = 0;
  #visibilityHandler: (() => void) | undefined;

  public constructor(options?: { maxBytes?: number; maxEntries?: number }) {
    this.#maxBytes = Math.max(1, Math.trunc(options?.maxBytes ?? defaultBitmapCacheBudgetBytes()));
    this.#maxEntries = Math.max(
      1,
      Math.trunc(options?.maxEntries ?? DEFAULT_DECODED_BITMAP_CACHE_MAX_ENTRIES),
    );
    if (typeof document !== "undefined") {
      this.#visibilityHandler = () => {
        if (document.hidden || document.visibilityState === "hidden") {
          this.evictUnpinned();
        }
      };
      document.addEventListener("visibilitychange", this.#visibilityHandler);
    }
  }

  public static makeKey(topic: string, receiveTimeNs: bigint, variantKey = ""): string {
    return `${topic}\0${receiveTimeNs.toString()}\0${variantKey}`;
  }

  public get(key: string): ImageBitmap | undefined {
    const entry = this.#entries.get(key);
    if (entry == undefined) {
      this.#misses++;
      return undefined;
    }
    // Promote to MRU end.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    this.#hits++;
    return entry.bitmap;
  }

  /**
   * Stores `bitmap` under immutable key `key` and returns the canonical cached `ImageBitmap`.
   * If `key` is already cached (e.g. concurrent decodes across panels sharing the same topic),
   * the existing entry is preserved & promoted to MRU (protecting pinned consumers from
   * use-after-close crashes) and the redundant incoming bitmap is closed immediately.
   */
  public set(
    key: string,
    topic: string,
    bitmap: ImageBitmap,
    width = bitmap.width,
    height = bitmap.height,
  ): ImageBitmap {
    const existing = this.#entries.get(key);
    if (existing != undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, existing);
      if (existing.bitmap !== bitmap) {
        closeBitmapSafe(bitmap);
      }
      return existing.bitmap;
    }

    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    const byteSize = safeW * safeH * 4;

    cacheOwnedBitmaps.add(bitmap);
    this.#entries.set(key, { key, topic, bitmap, width: safeW, height: safeH, byteSize });
    this.#bytes += byteSize;
    this.#evictIfNeeded(key);
    return bitmap;
  }

  public pin(consumerId: string, key: string | undefined): void {
    if (key == undefined) {
      this.#pinnedByConsumer.delete(consumerId);
    } else {
      this.#pinnedByConsumer.set(consumerId, key);
    }
  }

  public unpin(consumerId: string): void {
    this.#pinnedByConsumer.delete(consumerId);
  }

  public clearTopic(topic: string): void {
    const pinned = this.#pinnedKeys();
    for (const [key, entry] of [...this.#entries.entries()]) {
      if (entry.topic !== topic || pinned.has(key)) {
        continue;
      }
      this.#entries.delete(key);
      this.#bytes = Math.max(0, this.#bytes - entry.byteSize);
      closeBitmapSafe(entry.bitmap);
    }
  }

  public evictUnpinned(): void {
    const pinned = this.#pinnedKeys();
    for (const [key, entry] of [...this.#entries.entries()]) {
      if (pinned.has(key)) {
        continue;
      }
      this.#entries.delete(key);
      this.#bytes = Math.max(0, this.#bytes - entry.byteSize);
      this.#evictions++;
      closeBitmapSafe(entry.bitmap);
    }
  }

  public clear(): void {
    this.#pinnedByConsumer.clear();
    for (const entry of this.#entries.values()) {
      closeBitmapSafe(entry.bitmap);
    }
    this.#entries.clear();
    this.#bytes = 0;
  }

  public dispose(): void {
    if (this.#visibilityHandler != undefined && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.#visibilityHandler);
      this.#visibilityHandler = undefined;
    }
    this.clear();
  }

  public getMaxBytes(): number {
    return this.#maxBytes;
  }

  public getStats(): DecodedImageBitmapCacheStats {
    return {
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions,
      bytes: this.#bytes,
      size: this.#entries.size,
    };
  }

  #pinnedKeys(): Set<string> {
    return new Set(this.#pinnedByConsumer.values());
  }

  #evictIfNeeded(keepKey: string): void {
    if (this.#bytes <= this.#maxBytes && this.#entries.size <= this.#maxEntries) {
      return;
    }
    const pinned = this.#pinnedKeys();
    for (const [key, entry] of this.#entries) {
      if (this.#bytes <= this.#maxBytes && this.#entries.size <= this.#maxEntries) {
        break;
      }
      if (key === keepKey || pinned.has(key)) {
        continue;
      }
      this.#entries.delete(key);
      this.#bytes = Math.max(0, this.#bytes - entry.byteSize);
      this.#evictions++;
      closeBitmapSafe(entry.bitmap);
    }
  }
}

let sharedDecodedImageBitmapCache: DecodedImageBitmapCache | undefined;

export function getSharedDecodedImageBitmapCache(): DecodedImageBitmapCache {
  sharedDecodedImageBitmapCache ??= new DecodedImageBitmapCache();
  return sharedDecodedImageBitmapCache;
}

export function resetSharedDecodedImageBitmapCache(): void {
  sharedDecodedImageBitmapCache?.dispose();
  sharedDecodedImageBitmapCache = undefined;
}

export function isVideoKeyframe(frameMsg: { format?: string; data?: ArrayLike<number> }): boolean {
  if (frameMsg.data == undefined) {
    return false;
  }
  switch (frameMsg.format) {
    case "h264": {
      // Search for an IDR NAL unit to determine if this is a keyframe
      return H264.IsKeyframe(frameMsg.data);
    }

    case "h265": {
      return H265.IsKeyframe(frameMsg.data);
    }
  }
  return false;
}

export function getVideoDecoderConfig(frameMsg: CompressedVideo): VideoDecoderConfig | undefined {
  switch (frameMsg.format) {
    case "h264": {
      // Search for an SPS NAL unit to initialize the decoder. This should precede each keyframe
      return H264.ParseDecoderConfig(frameMsg.data);
    }

    case "h265": {
      return H265.ParseDecoderConfig(frameMsg.data);
    }
  }

  return undefined;
}

export const IMAGE_DEFAULT_COLOR_MODE_SETTINGS: Required<
  Omit<ColorModeSettings, "colorField" | "minValue" | "maxValue">
> = {
  colorMode: "gradient",
  flatColor: "#ffffff",
  gradient: ["#000000", "#ffffff"],
  colorMap: "turbo",
  explicitAlpha: 0,
};
const MIN_MAX_16_BIT = { minValue: 0, maxValue: 65535 };

export type RawImageOptions = ColorModeSettings;

/**
 * See also:
 * https://github.com/ros2/common_interfaces/blob/366eea24ffce6c87f8860cbcd27f4863f46ad822/sensor_msgs/include/sensor_msgs/image_encodings.hpp
 */
export function decodeRawImage(
  image: RosImage | RawImage,
  options: Partial<RawImageOptions>,
  output: Uint8ClampedArray,
): void {
  const { encoding, width, height, step } = image;
  const is_bigendian = "is_bigendian" in image ? image.is_bigendian : false;
  const rawData = image.data as Uint8Array;
  switch (encoding) {
    case "yuv422":
    case "uyvy":
      decodeUYVY(rawData, width, height, step, output);
      break;
    case "yuv422_yuy2":
    case "yuyv":
      decodeYUYV(rawData, width, height, step, output);
      break;
    case "rgb8":
      decodeRGB8(rawData, width, height, step, output);
      break;
    case "rgba8":
      decodeRGBA8(rawData, width, height, step, output);
      break;
    case "bgra8":
      decodeBGRA8(rawData, width, height, step, output);
      break;
    case "bgr8":
    case "8UC3":
      decodeBGR8(rawData, width, height, step, output);
      break;
    case "32FC1":
      decodeFloat1c(rawData, width, height, step, is_bigendian, output);
      break;
    case "bayer_rggb8":
      decodeBayerRGGB8(rawData, width, height, step, output);
      break;
    case "bayer_bggr8":
      decodeBayerBGGR8(rawData, width, height, step, output);
      break;
    case "bayer_gbrg8":
      decodeBayerGBRG8(rawData, width, height, step, output);
      break;
    case "bayer_grbg8":
      decodeBayerGRBG8(rawData, width, height, step, output);
      break;
    case "mono8":
    case "8UC1":
      decodeMono8(rawData, width, height, step, output);
      break;
    case "mono16":
    case "16UC1": {
      // combine options with defaults. lodash merge makes sure undefined values in options are replaced with defaults
      // whereas a normal spread would allow undefined values to overwrite defaults
      const settings = _.merge({}, IMAGE_DEFAULT_COLOR_MODE_SETTINGS, MIN_MAX_16_BIT, options);
      if (settings.colorMode === "rgba-fields" || settings.colorMode === "flat") {
        throw Error(`${settings.colorMode} color mode is not supported for mono16 images`);
      }
      const min = settings.minValue;
      const max = settings.maxValue;
      const tempColor = { r: 0, g: 0, b: 0, a: 0 };
      const converter = getColorConverter(
        settings as ColorModeSettings & {
          colorMode: typeof settings.colorMode;
        },
        min,
        max,
      );
      decodeMono16(rawData, width, height, step, is_bigendian, output, {
        minValue: options.minValue,
        maxValue: options.maxValue,
        colorConverter: (value: number) => {
          converter(tempColor, value);
          return tempColor;
        },
      });
      break;
    }
    default:
      throw new Error(`Unsupported encoding ${encoding}`);
  }
}
