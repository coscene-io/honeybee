// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import race from "race-as-promised";

import { fromNanoSec, toNanoSec, type Time } from "@foxglove/rostime";
import type { SubscribeMessageRange } from "@foxglove/studio-base/players/types";

import { SegmentationError } from "./errors";
import { imageFrameIdentity } from "./imageSource";
import { SEGMENTATION_WINDOW_SEC } from "./segmentationWindow";
import type { SegmentationFrame } from "./types";

/** Frame times are read from the source in windows of this length. */
export const SOURCE_FRAME_WINDOW_NS = BigInt(SEGMENTATION_WINDOW_SEC) * 1_000_000_000n;
const RETRY_AFTER_MS = 5000;
/** Window reads one loader runs at once; the rest wait, and a cancelled wait never starts. */
const MAX_CONCURRENT_READS = 2;

/**
 * `signal` marks a caller that may stop needing the result: a window read whose every such caller
 * has aborted (and that no caller without a signal asked for) is cancelled at the source.
 */
export type SourceFrameReadOptions = { signal?: AbortSignal };
/** `maxWindows` bounds how many windows a neighbour search reads, the window of `fromNs` included. */
export type SourceFrameNeighborOptions = SourceFrameReadOptions & { maxWindows?: number };

type Stamp = { timestamp: Time; receiveTime: Time };

/**
 * One source frame per message stamp of a camera, in log-time order. The id is the message's own
 * times, so the same message is the same frame whichever path listed it.
 */
export function framesFromStamps(
  videoId: string,
  startNs: bigint,
  stamps: Iterable<Stamp>,
): SegmentationFrame[] {
  return [...stamps]
    .sort((a, b) => Number(toNanoSec(a.receiveTime) - toNanoSec(b.receiveTime)))
    .map((stamp, index) => ({
      id: `${videoId}:${imageFrameIdentity(stamp)}`,
      videoId,
      index,
      timestampSec: Number(toNanoSec(stamp.receiveTime) - startNs) / 1e9,
      logTimeNs: toNanoSec(stamp.receiveTime).toString(),
      imageUrl: "",
    }));
}

/**
 * Lists the frames of one camera from the data source, so stepping, snapping and propagation
 * do not depend on which frames the player happened to display. Reads message times only.
 */
export type SourceFrameLoader = {
  readonly videoId: string;
  /** Registers every frame in the windows that overlap `[fromNs, toNs]`. */
  ensureRange: (fromNs: bigint, toNs: bigint, options?: SourceFrameReadOptions) => Promise<void>;
  /**
   * Reads later windows until `count` frames after `fromNs` are known, the recording ends, or
   * `maxWindows` windows have been read.
   */
  ensureFollowing: (
    fromNs: bigint,
    count: number,
    options?: SourceFrameNeighborOptions,
  ) => Promise<void>;
  /** Like `ensureFollowing`, backwards from `fromNs`. */
  ensurePreceding: (
    fromNs: bigint,
    count: number,
    options?: SourceFrameNeighborOptions,
  ) => Promise<void>;
  /**
   * True when every window overlapping `[fromNs, toNs]` has been read, so the document lists all
   * frames there. Times outside the recording count as read: there is nothing more to list.
   */
  isLoaded: (fromNs: bigint, toNs: bigint) => boolean;
  /** Calls `listener` after another window has been read; returns the unsubscribe. */
  subscribe: (listener: () => void) => () => void;
  dispose: () => void;
};

/** The loader of each video bound to an open annotation session (`SegmentationHost.sourceFrames`). */
export type SourceFrameLoaders = {
  get: (videoId: string) => SourceFrameLoader | undefined;
  /**
   * Binds the loader to its video. The latest registration answers `get`; the returned function
   * unbinds it, and the loader registered before it (another panel showing the same video) answers
   * again.
   */
  register: (loader: SourceFrameLoader) => () => void;
  /** Changes whenever `get`, or a bound loader's `isLoaded`, may answer differently. */
  version: () => number;
  /** Calls `listener` after each change of `version`; returns the unsubscribe. */
  subscribe: (listener: () => void) => () => void;
};

export function createSourceFrameLoaders(): SourceFrameLoaders {
  /** Per video, every registered loader in registration order; only the last one is watched. */
  const bound = new Map<string, { loader: SourceFrameLoader; unwatch?: () => void }[]>();
  const listeners = new Set<() => void>();
  let version = 0;
  const changed = () => {
    version++;
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    get: (videoId) => bound.get(videoId)?.at(-1)?.loader,
    register(loader) {
      const stack = bound.get(loader.videoId) ?? [];
      const top = stack.at(-1);
      top?.unwatch?.();
      if (top) {
        top.unwatch = undefined;
      }
      const entry: { loader: SourceFrameLoader; unwatch?: () => void } = {
        loader,
        unwatch: loader.subscribe(changed),
      };
      stack.push(entry);
      bound.set(loader.videoId, stack);
      changed();
      return () => {
        const index = stack.indexOf(entry);
        if (index < 0) {
          return;
        }
        stack.splice(index, 1);
        if (!entry.unwatch) {
          return;
        }
        entry.unwatch();
        entry.unwatch = undefined;
        const next = stack.at(-1);
        if (next) {
          next.unwatch = next.loader.subscribe(changed);
        } else {
          bound.delete(loader.videoId);
        }
        changed();
      };
    },
    version: () => version,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function createSourceFrameLoader({
  subscribeMessageRange,
  topic,
  videoId,
  startNs,
  endNs,
  register,
}: {
  subscribeMessageRange: SubscribeMessageRange;
  topic: string;
  videoId: string;
  startNs: bigint;
  endNs: bigint;
  register: (frames: SegmentationFrame[]) => void;
}): SourceFrameLoader {
  const abort = new AbortController();
  const isDisposed = () => abort.signal.aborted;
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  type WindowRead = {
    done: Promise<void>;
    controller: AbortController;
    /** A caller without a signal asked for it: kept until it settles. */
    pinned: boolean;
    /** Callers with a signal that has not aborted yet. */
    waiters: number;
    settled: boolean;
  };
  const windows = new Map<bigint, WindowRead>();
  const loaded = new Map<bigint, Set<bigint>>();
  const listeners = new Set<() => void>();
  const lastWindow = endNs > startNs ? (endNs - startNs) / SOURCE_FRAME_WINDOW_NS : 0n;
  let running = 0;
  const queued: (() => void)[] = [];
  const cancelled = () => new SegmentationError("errorStampReadCancelled");
  const acquire = async (signal: AbortSignal) => {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(cancelled());
        return;
      }
      if (running < MAX_CONCURRENT_READS) {
        running++;
        resolve();
        return;
      }
      const start = () => {
        signal.removeEventListener("abort", drop);
        running++;
        resolve();
      };
      const drop = () => {
        const at = queued.indexOf(start);
        if (at >= 0) {
          queued.splice(at, 1);
        }
        reject(cancelled());
      };
      queued.push(start);
      signal.addEventListener("abort", drop, { once: true });
    });
  };
  const release = () => {
    running--;
    queued.shift()?.();
  };
  const startRead = (index: bigint): WindowRead => {
    const controller = new AbortController();
    const onDispose = () => {
      controller.abort();
    };
    abort.signal.addEventListener("abort", onDispose, { once: true });
    const from = startNs + index * SOURCE_FRAME_WINDOW_NS;
    const to = from + SOURCE_FRAME_WINDOW_NS - 1n;
    const done = (async () => {
      await acquire(controller.signal);
      try {
        const stamps = await readStamps(
          subscribeMessageRange,
          topic,
          fromNanoSec(from),
          fromNanoSec(to < endNs ? to : endNs),
          controller.signal,
        );
        if (isDisposed()) {
          return;
        }
        // Marked before registering, so views that re-render on the new frames see it as read.
        loaded.set(index, new Set(stamps.map((stamp) => toNanoSec(stamp.receiveTime))));
        if (stamps.length > 0) {
          register(framesFromStamps(videoId, startNs, stamps));
        }
        // Also for an empty window: it is now known to hold no frames.
        for (const listener of listeners) {
          listener();
        }
      } finally {
        release();
      }
    })();
    const entry: WindowRead = { done, controller, pinned: false, waiters: 0, settled: false };
    done.then(
      () => {
        entry.settled = true;
        abort.signal.removeEventListener("abort", onDispose);
      },
      () => {
        entry.settled = true;
        abort.signal.removeEventListener("abort", onDispose);
        if (isDisposed() || windows.get(index) !== entry) {
          return;
        }
        if (controller.signal.aborted) {
          windows.delete(index);
          return;
        }
        // A failed read may succeed later. Hold the failure briefly so playback ticks do not
        // retry it.
        const timer = setTimeout(() => {
          retryTimers.delete(timer);
          if (windows.get(index) === entry) {
            windows.delete(index);
          }
        }, RETRY_AFTER_MS);
        retryTimers.add(timer);
      },
    );
    return entry;
  };
  /**
   * Cancels a read nobody waits for any more. Deferred a microtask, so a view that unsubscribes and
   * subscribes again in one commit (an effect's cleanup, then its setup) keeps the read going.
   */
  const releaseIfUnused = (index: bigint, entry: WindowRead) => {
    queueMicrotask(() => {
      if (!entry.settled && !entry.pinned && entry.waiters === 0 && windows.get(index) === entry) {
        windows.delete(index);
        entry.controller.abort();
      }
    });
  };
  const loadWindow = async (index: bigint, signal?: AbortSignal): Promise<void> => {
    if (isDisposed() || index < 0n || index > lastWindow) {
      return;
    }
    let entry = windows.get(index);
    if (!entry) {
      entry = startRead(index);
      windows.set(index, entry);
    }
    const read = entry;
    let waiting = read.done;
    if (!signal) {
      read.pinned = true;
    } else {
      read.waiters++;
      let left = false;
      const leave = () => {
        if (!left) {
          left = true;
          read.waiters--;
          releaseIfUnused(index, read);
        }
      };
      if (signal.aborted) {
        leave();
        throw cancelled();
      }
      const stopped = new Promise<never>((_resolve, reject) => {
        const onAbort = () => {
          leave();
          reject(cancelled());
        };
        signal.addEventListener("abort", onAbort, { once: true });
        const forget = () => {
          signal.removeEventListener("abort", onAbort);
        };
        read.done.then(forget, forget);
      });
      stopped.catch(() => undefined);
      waiting = race([read.done, stopped]);
    }
    try {
      await waiting;
    } catch (error) {
      if (isDisposed()) {
        return;
      }
      throw error;
    }
  };
  const windowOf = (ns: bigint) => (ns <= startNs ? 0n : (ns - startNs) / SOURCE_FRAME_WINDOW_NS);
  const ensureNeighbors = async (
    fromNs: bigint,
    count: number,
    direction: 1n | -1n,
    { signal, maxWindows }: SourceFrameNeighborOptions = {},
  ) => {
    const fromWindow = windowOf(fromNs);
    const first = fromWindow > lastWindow ? lastWindow : fromWindow;
    const limit = maxWindows == undefined ? undefined : BigInt(Math.max(1, Math.floor(maxWindows)));
    const within = (index: bigint) =>
      index >= 0n &&
      index <= lastWindow &&
      (limit == undefined || (index - first) * direction < limit);
    let found = 0;
    for (let index = first; within(index); index += direction) {
      if (isDisposed() || found >= count) {
        return;
      }
      // Read ahead one window, but count only frames in the windows now known to be contiguous.
      if (within(index + direction)) {
        loadWindow(index + direction, signal).catch(() => undefined);
      }
      await loadWindow(index, signal);
      for (const time of loaded.get(index) ?? []) {
        if (direction > 0n ? time > fromNs : time < fromNs) {
          found++;
        }
      }
    }
  };
  const overlapsRecording = (fromNs: bigint, toNs: bigint) =>
    fromNs <= toNs && fromNs <= endNs && toNs >= startNs;
  return {
    videoId,
    ensureRange: async (fromNs, toNs, options) => {
      if (!overlapsRecording(fromNs, toNs)) {
        return;
      }
      const loads: Promise<void>[] = [];
      const last = toNs > endNs ? lastWindow : windowOf(toNs);
      for (let index = windowOf(fromNs); index <= last; index++) {
        loads.push(loadWindow(index, options?.signal));
      }
      await Promise.all(loads);
    },
    ensureFollowing: async (fromNs, count, options) => {
      await ensureNeighbors(fromNs, count, 1n, options);
    },
    ensurePreceding: async (fromNs, count, options) => {
      await ensureNeighbors(fromNs, count, -1n, options);
    },
    isLoaded: (fromNs, toNs) => {
      if (!overlapsRecording(fromNs, toNs)) {
        return true;
      }
      const last = toNs > endNs ? lastWindow : windowOf(toNs);
      for (let index = windowOf(fromNs); index <= last; index++) {
        if (!loaded.has(index)) {
          return false;
        }
      }
      return true;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: () => {
      listeners.clear();
      abort.abort();
      for (const timer of retryTimers) {
        clearTimeout(timer);
      }
      retryTimers.clear();
    },
  };
}

/**
 * Collects the stamps of `topic` messages received within `[start, end]`. The source still
 * deserializes each message; field slicing keeps the image bytes from being copied out to here.
 */
export async function readStamps(
  subscribeMessageRange: SubscribeMessageRange,
  topic: string,
  start: Time,
  end: Time,
  signal: AbortSignal,
): Promise<Stamp[]> {
  return await new Promise<Stamp[]>((resolve, reject) => {
    let settled = false;
    // The callback can finish before subscription setup returns.
    const subscription: { unsubscribe?: () => void } = {};
    const listeners = { abort: () => {} };
    const finish = (settle: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", listeners.abort);
      subscription.unsubscribe?.();
      settle();
    };
    listeners.abort = () => {
      finish(() => {
        reject(new SegmentationError("errorStampReadCancelled"));
      });
    };
    if (signal.aborted) {
      listeners.abort();
      return;
    }
    signal.addEventListener("abort", listeners.abort);
    const startNs = toNanoSec(start);
    const endNs = toNanoSec(end);
    subscription.unsubscribe = subscribeMessageRange({
      topic,
      timeRange: { start, end },
      // Only the stamps: the source drops the image payload before it leaves its worker.
      payload: { fields: ["header", "timestamp"] },
      onNewRangeIterator: async (iterator) => {
        const stamps: Stamp[] = [];
        try {
          for await (const batch of iterator) {
            for (const message of batch) {
              const receiveNs = toNanoSec(message.receiveTime);
              if (message.topic !== topic || receiveNs < startNs || receiveNs > endNs) {
                continue;
              }
              const value = message.message as {
                timestamp?: Time;
                header?: { stamp: Time };
              };
              stamps.push({
                timestamp: value.header?.stamp ?? value.timestamp ?? message.receiveTime,
                receiveTime: message.receiveTime,
              });
            }
            if (settled) {
              return;
            }
          }
          finish(() => {
            resolve(stamps);
          });
        } catch (error) {
          finish(() => {
            reject(error instanceof Error ? error : new Error(String(error)));
          });
        }
      },
    });
    if (subscription.unsubscribe == undefined) {
      finish(() => {
        reject(new SegmentationError("errorRangeReadUnsupported"));
      });
    }
  });
}
