// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import EventEmitter from "eventemitter3";

import { Condvar } from "@foxglove/den/async";
import Log from "@foxglove/log";
import { add as addTime, compare, clampTime, fromSec, toSec } from "@foxglove/rostime";
import { Time, MessageEvent } from "@foxglove/studio";
import {
  getReadAheadDurationDefaultTime,
  getReadAheadDurationMinTime,
} from "@foxglove/studio-base/constants/appSettingsDefaults";
import type { MessageCacheMetricSink } from "@foxglove/studio-base/persistence/IndexedDbMessageStore";
import { CircularQueue } from "@foxglove/studio-base/services/videoSync/CircularQueue";
import { Range } from "@foxglove/studio-base/util/ranges";

import { CachingIterableSource } from "./CachingIterableSource";
import {
  GetBackfillMessagesArgs,
  IIterableSource,
  Initalization,
  IteratorResult,
  MessageIteratorArgs,
} from "./IIterableSource";

const log = Log.getLogger(__filename);

const DEFAULT_READ_AHEAD_DURATION = getReadAheadDurationDefaultTime();
const DEFAULT_MIN_READ_AHEAD_DURATION = getReadAheadDurationMinTime();
const PAUSED_PREFETCH_MAX_SEC = 2;

type Options = {
  // How far ahead to buffer
  readAheadDuration?: Time;
  // The minimum duration to buffer before playback resumes
  minReadAheadDuration?: Time;
  // Max. cache size in bytes
  maxCacheSizeBytes?: number;
  // Optional IndexedDB-backed overflow cache for evicted playback ranges.
  spillCache?: {
    sourceId: string;
    metricSink?: MessageCacheMetricSink;
  };
};

interface EventTypes {
  /** Dispatched when the loaded ranges have changed. Use `loadedRanges()` to get the new ranges. */
  loadedRangesChange: () => void;
  /** Dispatched opportunistically when newly produced results enter the in-memory read cache or producer finishes. */
  dataAvailable: () => void;
}

/**
 * BufferedIterableSource proxies access to IIterableSource. It buffers the messageIterator by
 * reading ahead in the underlying source.
 *
 * The architecture of BufferedIterableSource follows a producer-consumer model. The messageIterator
 * is the consumer and reads messages from cache while the startProducer method produces messages by
 * reading from the underlying source and populating the cache.
 */
class BufferedIterableSource<MessageType = unknown>
  extends EventEmitter<EventTypes>
  implements IIterableSource<MessageType>
{
  public readonly sourceType: "serialized" | "deserialized";
  #source: CachingIterableSource<MessageType>;

  #readDone = false;
  #aborted = false;

  // The producer uses this signal to notify a waiting consumer there is data to consume.
  #readSignal = new Condvar();

  // The consumer uses this signal to notify a waiting producer that something has been consumed.
  #writeSignal = new Condvar();

  // The producer loads results into the cache and the consumer reads from the cache.
  #cache = new CircularQueue<IteratorResult<MessageType>>(64);

  // The location of the consumer read head
  #readHead: Time = { sec: 0, nsec: 0 };

  // The promise for the current producer. The message generator starts a producer and awaits the
  // producer before exiting.
  #producer?: Promise<void>;
  #producerAbortController?: AbortController;
  #terminatePromise?: Promise<void>;

  #initResult?: Initalization;

  // Base and speed-adjusted lookahead durations
  readonly #baseReadAheadDuration: Time;
  #readAheadDuration: Time;
  #playbackSpeed = 1.0;
  #pausedPrefetchMode = false;
  #backgroundMode = false;

  // The minimum duration to buffer before playback resumes
  #minReadAheadDuration: Time;

  public constructor(
    source: IIterableSource<MessageType> & { sourceType?: "serialized" | "deserialized" },
    opt?: Options,
  ) {
    super();

    this.sourceType = source.sourceType ?? "deserialized";
    this.#baseReadAheadDuration = opt?.readAheadDuration ?? DEFAULT_READ_AHEAD_DURATION;
    this.#readAheadDuration = this.#baseReadAheadDuration;
    this.#minReadAheadDuration = opt?.minReadAheadDuration ?? DEFAULT_MIN_READ_AHEAD_DURATION;
    this.#source = new CachingIterableSource<MessageType>(source, {
      maxTotalSize: opt?.maxCacheSizeBytes,
      spillCache: opt?.spillCache,
    });

    if (compare(this.#readAheadDuration, this.#minReadAheadDuration) < 0) {
      throw new Error("Invariant: readAheadDuration < minReadAheadDuration");
    }

    // pass-through the range change event
    this.#source.on("loadedRangesChange", () => this.emit("loadedRangesChange"));
  }

  public async initialize(): Promise<Initalization> {
    this.#initResult = await this.#source.initialize();
    return this.#initResult;
  }

  async #startProducer(args: MessageIteratorArgs): Promise<void> {
    if (!this.#initResult) {
      throw new Error("Invariant: uninitialized");
    }

    if (args.topics.size === 0) {
      this.#readDone = true;
      return;
    }

    log.debug("Starting producer");

    // Clear the cache and start producing into an empty array, the consumer removes elements from
    // the start of the array.
    this.#cache.clear();

    const producerAbortController = new AbortController();
    this.#producerAbortController = producerAbortController;
    const abortProducer = () => {
      this.#aborted = true;
      producerAbortController.abort();
      this.#readSignal.notifyAll();
      this.#writeSignal.notifyAll();
    };

    if (args.abortSignal?.aborted === true) {
      abortProducer();
    } else {
      args.abortSignal?.addEventListener("abort", abortProducer, { once: true });
    }

    try {
      const sourceIterator = this.#source.messageIterator({
        topics: args.topics,
        start: this.#readHead,
        consumptionType: "partial",
        fetchCompleteTopicState: args.fetchCompleteTopicState,
        abortSignal: producerAbortController.signal,
      });

      // Messages are read from the source until reaching the readUntil time. Then we wait for the read head
      // to move forward and adjust readUntil
      // 信息会被读取直到达到readUntil时间。然后我们等待读取指针往前移动并调整readUntil。
      let readUntil = clampTime(
        addTime(this.#readHead, this.#readAheadDuration),
        this.#initResult.start,
        this.#initResult.end,
      );

      let enqueuedSinceDataEvent = 0;

      for await (const result of sourceIterator) {
        if (this.#aborted) {
          return;
        }

        // Update the target readUntil to be ahead of the latest readHead
        //
        // Since reading a result from the iterator is async, we update the readUntil after we have
        // the result so we can have the latest readHead
        readUntil = addTime(this.#readHead, this.#readAheadDuration);

        // When receiving a stamp result we enqueue the result into the cache and notify a reader.
        // 在收到stamp结果时，我们将结果排入缓存并通知消费者。
        // stamp 代表单次请求的数据已经完全读完了 准备发起下一次请求
        if (result.type === "stamp" && compare(result.stamp, readUntil) >= 0) {
          // Continue to wait until our stamp time surpasses the readUntil and we know that
          // we should read more data.
          // 请求回来的数据大于我们的预请求量，等待读取指针继续读取之后再将数据放入缓存
          while (compare(result.stamp, readUntil) >= 0) {
            // The producer may have aborted while we are waiting for the read head to progress
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (this.#aborted) {
              return;
            }

            // enqueue the stamp and wakeup the reader
            // but the reader might not be reading - cause it is not being read from
            const wasEmpty = this.#cache.size() === 0;
            this.#cache.push(result);
            this.#readSignal.notifyAll();
            if (wasEmpty) {
              enqueuedSinceDataEvent = 0;
              this.emit("dataAvailable");
            }

            await this.#writeSignal.wait();
            readUntil = addTime(this.#readHead, this.#readAheadDuration);
          }
          continue;
        }

        const wasEmpty = this.#cache.size() === 0;
        this.#cache.push(result);
        enqueuedSinceDataEvent++;
        if (wasEmpty || enqueuedSinceDataEvent >= 32) {
          enqueuedSinceDataEvent = 0;
          this.emit("dataAvailable");
        }

        // We tend to expect message revents (not problems) so optimistically grab the receive time
        // and minReadAheadUntil
        const receiveTime =
          result.type === "message-event"
            ? result.msgEvent.receiveTime
            : result.type === "stamp"
              ? result.stamp
              : undefined;

        // Make sure that we have buffered enough ahead before telling the consumer to try reading again.
        const minReadAheadUntil = addTime(this.#readHead, this.#minReadAheadDuration);
        if (receiveTime && compare(receiveTime, minReadAheadUntil) < 0) {
          continue;
        }

        // Indicate to the consumer that it can try reading again
        this.#readSignal.notifyAll();

        this.#source.setCurrentReadHead(this.#readHead);

        // Keep reading while the messages we receive are <= the readUntil time and while
        // there is still space for reading new messages into the cache
        if (
          receiveTime == undefined ||
          (compare(receiveTime, readUntil) <= 0 && this.#source.canReadMore())
        ) {
          continue;
        }

        // If we didn't load anything into the cache keep reading
        if (this.#cache.size() === 0) {
          continue;
        }

        // Wait for consumer thread to read something before trying to load more data
        await this.#writeSignal.wait();
      }
    } finally {
      args.abortSignal?.removeEventListener("abort", abortProducer);
      if (this.#producerAbortController === producerAbortController) {
        this.#producerAbortController = undefined;
      }
      // Indicate to the consumer that it can try reading again
      this.#readSignal.notifyAll();
      this.#readDone = true;
      this.emit("dataAvailable");
    }

    log.debug("producer done");
  }

  /** Calls stopProducer, clears cache, and terminates sources */
  // Returning the stored promise directly preserves identity across concurrent callers.
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  public terminate(): Promise<void> {
    this.#terminatePromise ??= this.#terminateImpl();
    return this.#terminatePromise;
  }

  async #terminateImpl(): Promise<void> {
    let firstError: unknown;
    try {
      await this.stopProducer();
    } catch (error) {
      firstError = error;
    }

    this.#cache.clear();
    this.#source.removeAllListeners("loadedRangesChange");
    try {
      await this.#source.terminate();
    } catch (error) {
      if (firstError == undefined) {
        firstError = error;
      } else {
        log.warn("Source termination also failed after the producer stopped with an error", error);
      }
    }

    if (firstError != undefined) {
      if (firstError instanceof Error) {
        throw firstError;
      }
      throw new Error(
        typeof firstError === "string" ? firstError : "Buffered iterable source termination failed",
      );
    }
  }

  public async stopProducer(): Promise<void> {
    log.debug("Stopping producer");
    this.#aborted = true;
    this.#producerAbortController?.abort();
    this.#readSignal.notifyAll();
    this.#writeSignal.notifyAll();
    const producer = this.#producer;
    try {
      await producer;
    } finally {
      if (this.#producer === producer) {
        this.#producer = undefined;
      }
    }
  }

  public loadedRanges(): Range[] {
    return this.#source.loadedRanges();
  }

  public getCacheSize(): number {
    return this.#source.getCacheSize();
  }

  /** Returns true when at least one IteratorResult is already cached for non-blocking lookahead drain. */
  public hasBufferedResult(): boolean {
    return this.#cache.size() > 0;
  }

  /** Returns true once the background producer has finished reading all results from the source. */
  public isProducerDone(): boolean {
    return this.#readDone;
  }

  #computeEffectiveReadAheadDuration(): Time {
    const baseSec = toSec(this.#baseReadAheadDuration);
    const minSec = toSec(this.#minReadAheadDuration);
    if (this.#pausedPrefetchMode || this.#backgroundMode) {
      return fromSec(Math.max(minSec, Math.min(PAUSED_PREFETCH_MAX_SEC, baseSec)));
    }
    const scaledSec =
      this.#playbackSpeed <= 1
        ? baseSec
        : Math.max(minSec, Math.min(30, Math.max(2, baseSec * this.#playbackSpeed)));
    return fromSec(scaledSec);
  }

  /**
   * Signal tab visibility changes (`"background"` when `document.hidden === true`).
   * Caps producer read-ahead to a tight <=2s window and trims cold cache blocks outside the
   * ±10s playhead hot window while hidden, restoring normal speed-scaled read-ahead when visible.
   */
  public setBackgroundMode(mode: "background" | "foreground"): void {
    const hidden = mode === "background";
    if (this.#backgroundMode === hidden) {
      return;
    }
    this.#backgroundMode = hidden;
    this.#readAheadDuration = this.#computeEffectiveReadAheadDuration();
    if (hidden) {
      // Sync latest consumer #readHead (which drainBatch/messageIterator may have advanced while
      // the producer was paused or done) before trimming blocks outside the ±10s hot window.
      this.#source.setCurrentReadHead(this.#readHead);
      this.#source.trimOutsideHotWindow();
    } else if (!this.#pausedPrefetchMode) {
      this.#writeSignal.notifyAll();
    }
  }

  /**
   * Toggle compact paused prefetch mode. When paused (e.g. seeking, scrubbing, or stepping
   * frame-by-frame), caps producer read-ahead to a tight <=2s local neighborhood instead of
   * fetching 20s+ of video. Expands back to speed-scaled read-ahead immediately on playback resume.
   */
  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  public setPausedPrefetchMode(paused: boolean): void {
    if (this.#pausedPrefetchMode === paused) {
      return;
    }
    this.#pausedPrefetchMode = paused;
    this.#readAheadDuration = this.#computeEffectiveReadAheadDuration();
    if (!paused) {
      this.#writeSignal.notifyAll();
    }
  }

  /** Scale the producer read-ahead horizon for high-speed playback (e.g. 4x-16x), clamped [2s, 30s]. */
  public setPlaybackSpeed(speed: number): void {
    this.#playbackSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1.0;
    this.#readAheadDuration = this.#computeEffectiveReadAheadDuration();
    this.#source.setPlaybackSpeed(this.#playbackSpeed);
    this.#writeSignal.notifyAll();
  }

  /**
   * Synchronously drain up to `maxCount` buffered results whose timestamp is <= `endTime`
   * (or stops before the first message strictly > `endTime`). Eliminates hundreds of async
   * generator `.next()` hops per tick on high-speed multi-camera playback.
   */
  public drainBatch(
    endTime: Time,
    maxCount: number,
    maxBytes = Number.POSITIVE_INFINITY,
  ): Readonly<IteratorResult<MessageType>>[] {
    const out: Readonly<IteratorResult<MessageType>>[] = [];
    if (maxCount <= 0 || this.#cache.size() === 0) {
      return out;
    }
    let drainedBytes = 0;
    while (out.length < maxCount && this.#cache.size() > 0) {
      const next = this.#cache.peek()!;
      if (next.type === "message-event" && compare(next.msgEvent.receiveTime, endTime) > 0) {
        break;
      }
      if (
        next.type === "message-event" &&
        out.length > 0 &&
        drainedBytes + next.msgEvent.sizeInBytes > maxBytes
      ) {
        break;
      }
      this.#cache.shift();
      if (next.type === "stamp") {
        this.#readHead = next.stamp;
        out.push(next);
        if (compare(next.stamp, endTime) >= 0) {
          break;
        }
        continue;
      }
      if (next.type === "message-event") {
        this.#readHead = next.msgEvent.receiveTime;
        drainedBytes += next.msgEvent.sizeInBytes;
      }
      out.push(next);
    }
    if (out.length > 0) {
      this.#writeSignal.notifyAll();
    }
    return out;
  }

  /** Cache-first synchronous range read for keyframe lookbacks (falls back to source on miss). */
  public readCachedRange(args: { topics: ReadonlySet<string>; start: Time; end: Time }): {
    complete: boolean;
    messages: MessageEvent<MessageType>[];
  } {
    return this.#source.readCachedRange(args);
  }

  public messageIterator(
    args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult<MessageType>>> {
    if (!this.#initResult) {
      throw new Error("Invariant: uninitialized");
    }

    if (this.#producer) {
      throw new Error("Invariant: BufferedIterableSource allows only one messageIterator");
    }

    const start = args.start ?? this.#initResult.start;

    // Setup the initial cacheUntilTime to start buffing data
    this.#readHead = start;

    this.#aborted = false;
    this.#readDone = false;

    // Create and start the producer when the messageIterator function is called.
    this.#producer = this.#startProducer(args);

    // Rather than messageIterator itself being a generator, we return a generator function. This is
    // so the setup code above will run when the messageIterator is called rather than when .next()
    // is called the first time. This behavior is important because we want the producer to start
    // producing immediately.
    //
    // Alias `this` to `self` for use in the generator function because we can't make fat-arrow
    // generator functions
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const gen = (async function* bufferedIterableGenerator() {
      try {
        if (args.topics.size === 0) {
          return;
        }

        for (;;) {
          const item = self.#cache.shift();
          if (!item) {
            if (self.#readDone) {
              break;
            }

            // Wait for more stuff to load
            await self.#readSignal.wait();
            continue;
          }

          if (item.type === "stamp") {
            self.#readHead = item.stamp;
          }

          // When there is a new message update the readHead for the producer to know where we are
          // currently reading
          if (item.type === "message-event") {
            self.#readHead = item.msgEvent.receiveTime;
          }

          // Notify the producer thread that it can load more data. Since our producer and consumer are on the same _thread_
          // this notification is picked up on the next tick.
          self.#writeSignal.notifyAll();

          yield item;
        }
      } finally {
        log.debug("ending buffered message iterator");
        await self.stopProducer();
      }
    })();

    // If `.next()` was never called (suspended-start while paused), JS skips a generator's
    // `finally` block on `.return()` — explicitly stop the background producer so it never
    // thrashes the worker / HTTP Range cache during subsequent cold seeks!
    const origReturn = gen.return.bind(gen);
    gen.return = async (value) => {
      const result = await origReturn(value);
      await self.stopProducer();
      return result;
    };
    return gen;
  }

  public async getBackfillMessages(
    args: GetBackfillMessagesArgs,
  ): Promise<MessageEvent<MessageType>[]> {
    return await this.#source.getBackfillMessages(args);
  }
}

export { BufferedIterableSource };
