// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { TopicDecoderEvent } from "./types";

export const FORMAT_H264 = 0;
export const FORMAT_H265 = 1;
export const FORMAT_MASK_CODEC_BIT = 1 << 0;
export const FORMAT_MASK_HAS_PUBLISH_TIME_BIT = 1 << 1;

export type PoolWorkerBootstrapMessage = {
  type: "init-port";
  port: MessagePort;
  /** Per-worker GOP ring byte cap partitioned from the global 24 MiB pool budget. */
  maxGopRingBytes?: number;
};

export type PoolWorkerInMessage =
  | {
      type: "open-session";
      topicId: number;
      topic: string;
    }
  | {
      type: "submit-batch";
      topicId: number;
      epoch: number;
      hwAccel: HardwareAcceleration;
      count: number;
      slab: ArrayBuffer;
      frameSeqs: Int32Array;
      receiveTimesNs: BigInt64Array;
      publishTimesNs: BigInt64Array;
      offsets: Uint32Array;
      lengths: Uint32Array;
      gopIds: Int32Array;
      flags: Uint16Array;
      retainMask: Uint8Array;
      formatMask: Uint8Array;
      optimizeForLatency?: boolean;
      cacheAllInGop?: boolean;
      cacheCopyMinReceiveTimeNs?: bigint;
      cacheRetainedFrames?: boolean;
      cacheResizeWidth?: number;
      flushBFrames?: boolean;
    }
  | {
      type: "reset-stream";
      topicId: number;
      epoch: number;
    }
  | {
      type: "recreate-decoder";
      topicId: number;
      epoch: number;
      hwAccel: HardwareAcceleration;
    }
  | {
      type: "decode-snapshot";
      topicId: number;
      requestId: number;
      epoch: number;
      targetReceiveTimeNs: bigint;
      match?: "exact";
    }
  | {
      type: "replay-gop";
      topicId: number;
      epoch: number;
      targetReceiveTimeNs: bigint;
      hwAccel: HardwareAcceleration;
      optimizeForLatency?: boolean;
      targetFrameSeq?: number;
      retainAllInGop?: boolean;
      cacheCopyMinReceiveTimeNs?: bigint;
      cacheResizeWidth?: number;
      burstEndReceiveTimeNs?: bigint;
      expectedPrefixCount?: number;
      flushBFrames?: boolean;
    }
  | {
      type: "flush-diagnostics";
      topicId: number;
    }
  | {
      type: "close-session";
      topicId: number;
    };

export type PoolWorkerOutMessage =
  | {
      type: "event";
      topicId: number;
      event: TopicDecoderEvent;
    }
  | {
      type: "snapshot-result";
      topicId: number;
      requestId: number;
      frame?: VideoFrame;
    }
  | {
      type: "session-closed";
      topicId: number;
    };
