// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";

import { ComlinkWrap } from "@foxglove/den/worker";
import { RawImage } from "@foxglove/schemas";

import type { CompressedVideo } from "./ImageTypes";
import { decodeRawImage, RawImageOptions } from "./decodeImage";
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
   * decode raw image, raw image will be large, the cost of decoding raw image is much less
   * than the cost of worker transmission, so decode raw image directly in the main thread
   */
  public async decode(
    image: RosImage | RawImage,
    options: Partial<RawImageOptions>,
  ): Promise<ImageData> {
    const result = new ImageData(image.width, image.height);
    decodeRawImage(image, options, result.data);
    return result;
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
