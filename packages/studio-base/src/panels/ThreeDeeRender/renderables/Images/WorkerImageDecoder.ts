// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";

import { ComlinkWrap } from "@foxglove/den/worker";
import { RawImage } from "@foxglove/schemas";

import type { CompressedImageTypes, CompressedVideo } from "./ImageTypes";
import { decodeCompressedImageToBitmap, decodeRawImage, RawImageOptions } from "./decodeImage";
import { Image as RosImage } from "../../ros";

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
  /** Optional A/B override for H.264 hardwareAcceleration ("prefer-hardware" default vs "no-preference"); HEVC always uses "prefer-hardware". */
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
  /** Optional A/B override for H.264 hardwareAcceleration ("prefer-hardware" default vs "no-preference"); HEVC always uses "prefer-hardware". */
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

/**
 * Provides a worker that can process RawImages on a background thread.
 *
 * The input image data must be **copied** to the worker, because image messages may be used
 * concurrently by other panels and features of the app. However, the resulting decoded data is
 * [transferred](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects)
 * back to the main thread.
 */

type WorkerService = (typeof import("./WorkerImageDecoder.worker"))["service"];
export class WorkerImageDecoder {
  #remote: Comlink.Remote<WorkerService>;
  #dispose: () => void;

  public constructor() {
    const { remote, dispose } = ComlinkWrap<WorkerService>(
      new Worker(new URL("./WorkerImageDecoder.worker", import.meta.url)),
    );
    this.#remote = remote;
    this.#dispose = dispose;
  }

  /**
   * Decodes a RawImage off the main thread in the worker when Web Workers are available,
   * falling back cleanly to synchronous main-thread decoding in non-Worker environments (tests).
   */
  public async decode(
    image: RosImage | RawImage,
    options: Partial<RawImageOptions>,
  ): Promise<ImageData> {
    if (typeof Worker !== "undefined") {
      return await this.#remote.decodeRawImage(image, options);
    }
    const result = new ImageData(image.width, image.height);
    decodeRawImage(image, options, result.data);
    return result;
  }

  /**
   * Decodes a RawImage off the main thread into a transferable GPU `ImageBitmap` (reusing a
   * pooled worker scratch buffer to avoid per-frame `new ImageData` churn), falling back cleanly
   * to `ImageData` when Workers or `createImageBitmap` are unavailable.
   */
  public async decodeRawToBitmap(
    image: RosImage | RawImage,
    options: Partial<RawImageOptions>,
  ): Promise<ImageBitmap | ImageData> {
    if (typeof Worker !== "undefined") {
      return await this.#remote.decodeRawImageToBitmap(image, options);
    }
    const result = new ImageData(image.width, image.height);
    decodeRawImage(image, options, result.data);
    return result;
  }

  /**
   * Decodes a CompressedImage (JPEG/PNG/WebP) off the main thread in the worker and transfers
   * the resulting GPU `ImageBitmap` zero-copy back to the main thread.
   */
  public async decodeCompressedImage(
    image: CompressedImageTypes,
    resizeWidth?: number,
  ): Promise<ImageBitmap> {
    if (typeof Worker !== "undefined") {
      const bytes = image.data instanceof Uint8Array ? image.data : Uint8Array.from(image.data);
      return await this.#remote.decodeCompressedImage(bytes, image.format, resizeWidth);
    }
    return await decodeCompressedImageToBitmap(image, resizeWidth);
  }

  public async decodeVideoFrames(args: DecodeVideoFramesArgs): Promise<DecodeVideoFramesResult> {
    return await this.#remote.decodeVideoFrames(args);
  }

  public async awaitTargetFrame(args: AwaitTargetFrameArgs): Promise<AwaitTargetFrameResult> {
    return await this.#remote.awaitTargetFrame(args);
  }

  public async resetVideoDecoder(): Promise<void> {
    await this.#remote.resetVideoDecoder();
  }

  public async cancelTargetFrame(requestId: number): Promise<void> {
    await this.#remote.cancelTargetFrame(requestId);
  }

  public async initStreamPort(port: MessagePort): Promise<void> {
    await this.#remote.initStreamPort(Comlink.transfer(port, [port]));
  }

  public async submitStreamChunks(args: SubmitStreamChunksArgs): Promise<void> {
    await this.#remote.submitStreamChunks(args);
  }

  public async resetStream(epoch: number): Promise<void> {
    await this.#remote.resetStream(epoch);
  }

  public async recreateDecoder(epoch: number): Promise<void> {
    await this.#remote.recreateDecoder(epoch);
  }

  public terminate(): void {
    this.#dispose();
  }
}

type PooledStillDecoder = {
  decoder: WorkerImageDecoder;
  inFlight: number;
};

const MAX_STILL_IMAGE_WORKERS = 2;

function defaultStillImagePoolSize(): number {
  const cores =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    navigator.hardwareConcurrency > 0
      ? navigator.hardwareConcurrency
      : 4;
  return Math.min(MAX_STILL_IMAGE_WORKERS, Math.max(1, Math.floor(cores / 2)));
}

/**
 * Shared pool of `WorkerImageDecoder` workers for offloading `CompressedImage` (JPEG/PNG/WebP)
 * and `RawImage` decoding across multiple camera panels without blocking the main thread.
 * Falls back transparently to main-thread decoding when `Worker` is unavailable.
 */
export class StillImageWorkerPool {
  readonly #maxWorkers: number;
  readonly #createDecoder: () => WorkerImageDecoder;
  readonly #slots: PooledStillDecoder[] = [];
  #workerUnavailable = false;

  public constructor(options?: { maxWorkers?: number; createDecoder?: () => WorkerImageDecoder }) {
    this.#maxWorkers = Math.max(1, Math.trunc(options?.maxWorkers ?? defaultStillImagePoolSize()));
    this.#createDecoder = options?.createDecoder ?? (() => new WorkerImageDecoder());
  }

  public getWorkerCount(): number {
    return this.#slots.length;
  }

  public getMaxWorkers(): number {
    return this.#maxWorkers;
  }

  public isWorkerAvailable(): boolean {
    return !this.#workerUnavailable && typeof Worker !== "undefined";
  }

  public async decodeCompressedImage(
    image: CompressedImageTypes,
    resizeWidth?: number,
  ): Promise<ImageBitmap> {
    const slot = this.#acquireSlot();
    if (slot == undefined) {
      return await decodeCompressedImageToBitmap(image, resizeWidth);
    }
    slot.inFlight++;
    try {
      return await slot.decoder.decodeCompressedImage(image, resizeWidth);
    } finally {
      slot.inFlight = Math.max(0, slot.inFlight - 1);
    }
  }

  public async decodeRawToBitmap(
    image: RosImage | RawImage,
    options: Partial<RawImageOptions>,
  ): Promise<ImageBitmap | ImageData> {
    const slot = this.#acquireSlot();
    if (slot == undefined) {
      const result = new ImageData(image.width, image.height);
      decodeRawImage(image, options, result.data);
      return result;
    }
    slot.inFlight++;
    try {
      return await slot.decoder.decodeRawToBitmap(image, options);
    } finally {
      slot.inFlight = Math.max(0, slot.inFlight - 1);
    }
  }

  public dispose(): void {
    for (const slot of this.#slots) {
      slot.decoder.terminate();
    }
    this.#slots.length = 0;
  }

  #acquireSlot(): PooledStillDecoder | undefined {
    if (this.#workerUnavailable || typeof Worker === "undefined") {
      return undefined;
    }
    for (const slot of this.#slots) {
      if (slot.inFlight === 0) {
        return slot;
      }
    }
    if (this.#slots.length < this.#maxWorkers) {
      try {
        const slot: PooledStillDecoder = {
          decoder: this.#createDecoder(),
          inFlight: 0,
        };
        this.#slots.push(slot);
        return slot;
      } catch {
        if (this.#slots.length === 0) {
          this.#workerUnavailable = true;
          return undefined;
        }
      }
    }
    let best = this.#slots[0]!;
    for (let i = 1; i < this.#slots.length; i++) {
      if (this.#slots[i]!.inFlight < best.inFlight) {
        best = this.#slots[i]!;
      }
    }
    return best;
  }
}

let sharedStillImageWorkerPool: StillImageWorkerPool | undefined;

export function getSharedStillImageWorkerPool(): StillImageWorkerPool {
  sharedStillImageWorkerPool ??= new StillImageWorkerPool();
  return sharedStillImageWorkerPool;
}

export function resetSharedStillImageWorkerPool(): void {
  sharedStillImageWorkerPool?.dispose();
  sharedStillImageWorkerPool = undefined;
}
