// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private fields to WeakMap lookups on hot video decode paths; TS private uses direct V8 IC slots. */

import Logger from "@foxglove/log";

import { HardwareDecoderBroker } from "./HardwareDecoderBroker";
import {
  FORMAT_H264,
  FORMAT_H265,
  FORMAT_MASK_HAS_PUBLISH_TIME_BIT,
  type PoolWorkerBootstrapMessage,
  type PoolWorkerInMessage,
  type PoolWorkerOutMessage,
} from "./protocol";
import type {
  IDecodeWorkerPool,
  IHardwareDecoderBroker,
  SubmitSlabItem,
  TopicDecoderEvent,
  TopicDecoderSession,
} from "./types";

const log = Logger.getLogger(__filename);

type WorkerLike = {
  postMessage(message: unknown, transfer: Transferable[]): void;
  postMessage(message: unknown): void;
  terminate: () => void;
  addEventListener?: (type: string, listener: EventListener) => void;
  removeEventListener?: (type: string, listener: EventListener) => void;
};

type MessageChannelLike = {
  port1: MessagePort;
  port2: MessagePort;
};

type PooledWorkerSlot = {
  worker: WorkerLike;
  port: MessagePort;
  onPortMessage: (event: MessageEvent) => void;
  sessions: Map<number, ActiveSessionRecord>;
  closingSessions: Map<
    number,
    { onEvent: (ev: TopicDecoderEvent) => void; finishClose: () => void }
  >;
  onWorkerError: EventListener;
};

type ActiveSessionRecord = {
  topicId: number;
  topic: string;
  slot: PooledWorkerSlot;
  onEvent: (ev: TopicDecoderEvent) => void;
  pendingSnapshots: Map<number, (frame: VideoFrame | undefined) => void>;
  lastEpoch: number;
  closed: boolean;
};

export type DecodeWorkerPoolOptions = {
  /** Maximum pooled Web Workers (defaults to `min(4, max(2, ceil(hardwareConcurrency / 2)))`). */
  maxWorkers?: number;
  broker?: IHardwareDecoderBroker;
  /** Test seam; production spawns `./DecodePool.worker`. */
  createWorker?: () => WorkerLike;
  /** Test seam for custom MessageChannel implementations. */
  createMessageChannel?: () => MessageChannelLike;
};

const BYTES_PER_CHUNK_META = 36;
export const DEFAULT_GLOBAL_GOP_RING_BYTES = 24 * 1024 * 1024;
const MIN_WORKER_GOP_RING_BYTES = 4 * 1024 * 1024;

export function defaultMaxWorkers(hardwareConcurrency?: number): number {
  const cores =
    hardwareConcurrency != undefined &&
    Number.isFinite(hardwareConcurrency) &&
    hardwareConcurrency > 0
      ? hardwareConcurrency
      : typeof navigator !== "undefined" &&
          typeof navigator.hardwareConcurrency === "number" &&
          navigator.hardwareConcurrency > 0
        ? navigator.hardwareConcurrency
        : 4;
  // Lean worker pool (2–4 workers on 4–8+ core PCs): WebCodecs executes inside Chrome's
  // Media/GPU process, so >4 JS workers only waste V8 isolate RAM and worsen DXVA/SW contention.
  return Math.min(4, Math.max(2, Math.ceil(cores / 2)));
}

export function computeWorkerGopRingBytes(workerCount: number): number {
  const count = Math.max(1, Math.trunc(workerCount));
  return Math.max(MIN_WORKER_GOP_RING_BYTES, Math.floor(DEFAULT_GLOBAL_GOP_RING_BYTES / count));
}

/**
 * Shared pool of WebCodecs decode workers (`min(4, max(2, ceil(cores / 2)))`) sharding
 * all camera topics over raw `MessagePort` binary slabs without Comlink RPC overhead.
 *
 * - Never detaches caller `ArrayBuffer`s (safe for `CachingIterableSource` & `VideoGopCache`).
 * - Works with or without COOP/COEP (`SharedArrayBuffer` not required).
 * - Lazily spawns workers on first `openSession()` and assigns sessions to the least-loaded worker.
 */
export class DecodeWorkerPool implements IDecodeWorkerPool {
  public readonly broker: IHardwareDecoderBroker;

  private readonly maxWorkers: number;
  private readonly createWorker: () => WorkerLike;
  private readonly createMessageChannel: () => MessageChannelLike;
  private readonly slots: PooledWorkerSlot[] = [];

  private nextTopicId = 1;
  private nextSnapshotRequestId = 1;
  private disposed = false;

  public constructor(options: DecodeWorkerPoolOptions = {}) {
    this.maxWorkers = Math.max(1, Math.trunc(options.maxWorkers ?? defaultMaxWorkers()));
    this.broker = options.broker ?? new HardwareDecoderBroker();
    this.createWorker =
      options.createWorker ?? (() => new Worker(new URL("./DecodePool.worker", import.meta.url)));
    this.createMessageChannel = options.createMessageChannel ?? (() => new MessageChannel());
  }

  public getWorkerCount(): number {
    return this.slots.length;
  }

  public openSession(topic: string, onEvent: (ev: TopicDecoderEvent) => void): TopicDecoderSession {
    if (this.disposed) {
      throw new Error("DecodeWorkerPool has been disposed");
    }

    const slot = this.acquireWorkerSlot();
    const topicId = this.nextTopicId++;
    const record: ActiveSessionRecord = {
      topicId,
      topic,
      slot,
      onEvent,
      pendingSnapshots: new Map(),
      lastEpoch: 0,
      closed: false,
    };
    slot.sessions.set(topicId, record);

    const openMsg: PoolWorkerInMessage = {
      type: "open-session",
      topicId,
      topic,
    };
    slot.port.postMessage(openMsg);

    return {
      topic,
      topicId,
      submitBatch: (args) => {
        if (record.closed || this.disposed || args.items.length === 0) {
          return;
        }
        if (args.epoch > record.lastEpoch) {
          record.lastEpoch = args.epoch;
        }
        this.broker.markSubmitted(record.topic);
        this.postBatchSlab(record, args.epoch, args.items, args.hwAccel, {
          optimizeForLatency: args.optimizeForLatency,
          cacheAllInGop: args.cacheAllInGop,
          cacheCopyMinReceiveTimeNs: args.cacheCopyMinReceiveTimeNs,
          cacheRetainedFrames: args.cacheRetainedFrames,
          cacheResizeWidth: args.cacheResizeWidth,
          flushBFrames: args.flushBFrames,
        });
      },
      resetStream: (epoch) => {
        if (record.closed || this.disposed) {
          return;
        }
        if (epoch > record.lastEpoch) {
          record.lastEpoch = epoch;
        }
        const msg: PoolWorkerInMessage = { type: "reset-stream", topicId, epoch };
        slot.port.postMessage(msg);
      },
      recreateDecoder: (epoch, hwAccel) => {
        if (record.closed || this.disposed) {
          return;
        }
        if (epoch > record.lastEpoch) {
          record.lastEpoch = epoch;
        }
        const msg: PoolWorkerInMessage = { type: "recreate-decoder", topicId, epoch, hwAccel };
        slot.port.postMessage(msg);
      },
      decodeSnapshot: async (epoch, targetReceiveTimeNs, match) => {
        if (record.closed || this.disposed) {
          return undefined;
        }
        const requestId = this.nextSnapshotRequestId++;
        return await new Promise<VideoFrame | undefined>((resolve) => {
          record.pendingSnapshots.set(requestId, resolve);
          const msg: PoolWorkerInMessage = {
            type: "decode-snapshot",
            topicId,
            requestId,
            epoch,
            targetReceiveTimeNs,
            match,
          };
          slot.port.postMessage(msg);
        });
      },
      replayGop: (args) => {
        if (record.closed || this.disposed) {
          return;
        }
        if (args.epoch > record.lastEpoch) {
          record.lastEpoch = args.epoch;
        }
        this.broker.markSubmitted(record.topic);
        const msg: PoolWorkerInMessage = {
          type: "replay-gop",
          topicId,
          epoch: args.epoch,
          targetReceiveTimeNs: args.targetReceiveTimeNs,
          hwAccel: args.hwAccel,
          optimizeForLatency: args.optimizeForLatency,
          targetFrameSeq: args.targetFrameSeq,
          retainAllInGop: args.retainAllInGop,
          cacheCopyMinReceiveTimeNs: args.cacheCopyMinReceiveTimeNs,
          cacheResizeWidth: args.cacheResizeWidth,
          burstEndReceiveTimeNs: args.burstEndReceiveTimeNs,
          expectedPrefixCount: args.expectedPrefixCount,
          flushBFrames: args.flushBFrames,
        };
        slot.port.postMessage(msg);
      },
      flushDiagnostics: () => {
        if (record.closed || this.disposed) {
          return;
        }
        const msg: PoolWorkerInMessage = { type: "flush-diagnostics", topicId };
        slot.port.postMessage(msg);
      },
      close: () => {
        this.closeSessionRecord(record);
      },
    };
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const slot of this.slots) {
      for (const record of [...slot.sessions.values()]) {
        record.closed = true;
        this.resolvePendingSnapshots(record);
        this.broker.beginClose(record.topic)();
      }
      slot.sessions.clear();
      for (const closing of slot.closingSessions.values()) {
        closing.finishClose();
      }
      slot.closingSessions.clear();
      slot.port.removeEventListener("message", slot.onPortMessage);
      slot.port.close();
      slot.worker.removeEventListener?.("error", slot.onWorkerError);
      slot.worker.terminate();
    }
    this.slots.length = 0;
  }

  // --- Internal Helpers ---

  private acquireWorkerSlot(): PooledWorkerSlot {
    // Prefer an idle slot if one already exists.
    for (const slot of this.slots) {
      if (slot.sessions.size === 0) {
        return slot;
      }
    }

    // Lazily spawn workers up to maxWorkers before sharing.
    if (this.slots.length < this.maxWorkers) {
      return this.spawnWorkerSlot();
    }

    // Assign to the least-loaded pooled worker.
    let best = this.slots[0]!;
    for (let i = 1; i < this.slots.length; i++) {
      const candidate = this.slots[i]!;
      if (candidate.sessions.size < best.sessions.size) {
        best = candidate;
      }
    }
    return best;
  }

  private spawnWorkerSlot(): PooledWorkerSlot {
    const worker = this.createWorker();
    const channel = this.createMessageChannel();
    const sessions = new Map<number, ActiveSessionRecord>();

    const onWorkerError: EventListener = (event: Event) => {
      const message =
        "message" in event && typeof (event as { message?: unknown }).message === "string"
          ? (event as { message: string }).message
          : "Decode pool worker crashed";
      log.error(`DecodeWorkerPool worker error: ${message}`);
      for (const record of [...sessions.values()]) {
        if (record.closed) {
          continue;
        }
        this.resolvePendingSnapshots(record);
        record.onEvent({
          type: "decoder-error",
          epoch: record.lastEpoch,
          frameSeq: -1,
          message,
        });
      }
    };

    const slot: PooledWorkerSlot = {
      worker,
      port: channel.port1,
      onPortMessage: (event: MessageEvent) => {
        this.handleWorkerOutMessage(slot, event.data as PoolWorkerOutMessage);
      },
      sessions,
      closingSessions: new Map(),
      onWorkerError,
    };

    channel.port1.addEventListener("message", slot.onPortMessage);
    channel.port1.start();
    worker.addEventListener?.("error", onWorkerError);

    const bootstrap: PoolWorkerBootstrapMessage = {
      type: "init-port",
      port: channel.port2,
      maxGopRingBytes: computeWorkerGopRingBytes(this.maxWorkers),
    };
    worker.postMessage(bootstrap, [channel.port2]);

    this.slots.push(slot);
    return slot;
  }

  private handleWorkerOutMessage(slot: PooledWorkerSlot, msg: PoolWorkerOutMessage): void {
    if (msg.type === "session-closed") {
      slot.closingSessions.get(msg.topicId)?.finishClose();
      slot.closingSessions.delete(msg.topicId);
      return;
    }

    const record = slot.sessions.get(msg.topicId);
    if (msg.type === "snapshot-result") {
      if (record == undefined || record.closed) {
        msg.frame?.close();
        return;
      }
      const resolver = record.pendingSnapshots.get(msg.requestId);
      record.pendingSnapshots.delete(msg.requestId);
      if (resolver != undefined) {
        resolver(msg.frame);
      } else {
        msg.frame?.close();
      }
      return;
    }

    if (record == undefined || record.closed) {
      if (msg.event.type === "diagnostics-delta") {
        slot.closingSessions.get(msg.topicId)?.onEvent(msg.event);
        return;
      }
      if (msg.event.type === "decoded-frame") {
        msg.event.frame.close();
      } else if (msg.event.type === "cached-frame-bitmap") {
        msg.event.bitmap.close();
      }
      return;
    }

    record.onEvent(msg.event);
  }

  private postBatchSlab(
    record: ActiveSessionRecord,
    epoch: number,
    items: readonly SubmitSlabItem[],
    hwAccel: HardwareAcceleration,
    options?: {
      optimizeForLatency?: boolean;
      cacheAllInGop?: boolean;
      cacheCopyMinReceiveTimeNs?: bigint;
      cacheRetainedFrames?: boolean;
      cacheResizeWidth?: number;
      flushBFrames?: boolean;
    },
  ): void {
    const count = items.length;
    let totalBytes = 0;
    for (let i = 0; i < count; i++) {
      totalBytes += items[i]!.data.byteLength;
    }

    // Pack all surviving chunks into 1 contiguous flat slab + 1 aligned metadata buffer.
    // Source `item.data.buffer` instances owned by CachingIterableSource are NEVER detached!
    const slab = new Uint8Array(totalBytes);
    const metaBuffer = new ArrayBuffer(count * BYTES_PER_CHUNK_META);

    const receiveTimesNs = new BigInt64Array(metaBuffer, 0, count);
    const publishTimesNs = new BigInt64Array(metaBuffer, count * 8, count);
    const frameSeqs = new Int32Array(metaBuffer, count * 16, count);
    const offsets = new Uint32Array(metaBuffer, count * 20, count);
    const lengths = new Uint32Array(metaBuffer, count * 24, count);
    const gopIds = new Int32Array(metaBuffer, count * 28, count);
    const flags = new Uint16Array(metaBuffer, count * 32, count);
    const retainMask = new Uint8Array(metaBuffer, count * 34, count);
    const formatMask = new Uint8Array(metaBuffer, count * 35, count);

    let byteOffset = 0;
    for (let i = 0; i < count; i++) {
      const item = items[i]!;
      const len = item.data.byteLength;
      if (len > 0) {
        slab.set(item.data, byteOffset);
      }
      receiveTimesNs[i] = item.receiveTimeNs;
      publishTimesNs[i] = item.publishTimeNs ?? 0n;
      frameSeqs[i] = item.frameSeq;
      offsets[i] = byteOffset;
      lengths[i] = len;
      gopIds[i] = item.gopId;
      flags[i] = item.nalFlags;
      retainMask[i] = item.retainOutput ? 1 : 0;
      const codecBit = item.format === "h265" ? FORMAT_H265 : FORMAT_H264;
      const hasPublishTimeBit =
        item.publishTimeNs != undefined ? FORMAT_MASK_HAS_PUBLISH_TIME_BIT : 0;
      formatMask[i] = codecBit | hasPublishTimeBit;
      byteOffset += len;
    }

    const msg: PoolWorkerInMessage = {
      type: "submit-batch",
      topicId: record.topicId,
      epoch,
      hwAccel,
      count,
      slab: slab.buffer,
      frameSeqs,
      receiveTimesNs,
      publishTimesNs,
      offsets,
      lengths,
      gopIds,
      flags,
      retainMask,
      formatMask,
      optimizeForLatency: options?.optimizeForLatency,
      cacheAllInGop: options?.cacheAllInGop,
      cacheCopyMinReceiveTimeNs: options?.cacheCopyMinReceiveTimeNs,
      cacheRetainedFrames: options?.cacheRetainedFrames,
      cacheResizeWidth: options?.cacheResizeWidth,
      flushBFrames: options?.flushBFrames,
    };

    record.slot.port.postMessage(msg, [slab.buffer, metaBuffer]);
  }

  private closeSessionRecord(record: ActiveSessionRecord): void {
    if (record.closed) {
      return;
    }
    record.closed = true;
    this.resolvePendingSnapshots(record);
    record.slot.sessions.delete(record.topicId);
    if (!this.disposed) {
      record.slot.closingSessions.set(record.topicId, {
        onEvent: record.onEvent,
        finishClose: this.broker.beginClose(record.topic),
      });
      const msg: PoolWorkerInMessage = { type: "close-session", topicId: record.topicId };
      record.slot.port.postMessage(msg);
    }
  }

  private resolvePendingSnapshots(record: ActiveSessionRecord): void {
    for (const resolve of record.pendingSnapshots.values()) {
      resolve(undefined);
    }
    record.pendingSnapshots.clear();
  }
}

let sharedDecodeWorkerPool: DecodeWorkerPool | undefined;

/** Returns the process-wide shared `DecodeWorkerPool` instance (lazily constructed). */
export function getSharedDecodeWorkerPool(): DecodeWorkerPool {
  sharedDecodeWorkerPool ??= new DecodeWorkerPool();
  return sharedDecodeWorkerPool;
}

/** Disposes and clears the singleton `DecodeWorkerPool` (intended for tests). */
export function resetSharedDecodeWorkerPool(): void {
  sharedDecodeWorkerPool?.dispose();
  sharedDecodeWorkerPool = undefined;
}
