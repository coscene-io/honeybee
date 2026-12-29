// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as _ from "lodash-es";
import race from "race-as-promised";

import { MessageEvent } from "@foxglove/studio";
import { IndexedDbMessageStore } from "@foxglove/studio-base/persistence/IndexedDbMessageStore";
import { mockTopicSelection } from "@foxglove/studio-base/test/mocks/mockTopicSelection";

import { BufferedIterableSource } from "./BufferedIterableSource";
import { CachingIterableSource } from "./CachingIterableSource";
import {
  GetBackfillMessagesArgs,
  IIterableSource,
  Initalization,
  IteratorResult,
  MessageIteratorArgs,
} from "./IIterableSource";

function waiter(count: number) {
  let resolver: () => void;

  let notificationSignal = new Promise<void>((resolve) => {
    resolver = resolve;
  });

  return {
    wait: async () => {
      for (let i = 0; i < count; ++i) {
        await notificationSignal;
        // eslint-disable-next-line no-loop-func
        notificationSignal = new Promise<void>((resolve) => {
          resolver = resolve;
        });
      }
    },
    notify: () => {
      resolver();
    },
  };
}

async function delay(ms: number): Promise<"timeout"> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
  return "timeout";
}

class TestSource implements IIterableSource {
  public async initialize(): Promise<Initalization> {
    return {
      start: { sec: 0, nsec: 0 },
      end: { sec: 10, nsec: 0 },
      topics: [],
      topicStats: new Map(),
      profile: undefined,
      problems: [],
      datatypes: new Map(),
      publishersByTopic: new Map(),
    };
  }

  public async *messageIterator(
    _args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult>> {}

  public async getBackfillMessages(_args: GetBackfillMessagesArgs): Promise<MessageEvent[]> {
    return [];
  }
}

describe("BufferedIterableSource", () => {
  it("should construct and initialize", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source);

    await bufferedSource.initialize();
    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 0 }]);
  });

  it("should produce messages that the source produces", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source);

    await bufferedSource.initialize();

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (let i = 0; i < 8; ++i) {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "a",
            receiveTime: { sec: i, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            schemaName: "foo",
          },
        };
      }
    };

    const messageIterator = bufferedSource.messageIterator({
      topics: mockTopicSelection("a"),
    });

    // confirm messages are what we expect
    for (let i = 0; i < 8; ++i) {
      const iterResult = messageIterator.next();
      await expect(iterResult).resolves.toEqual({
        done: false,
        value: {
          type: "message-event",
          msgEvent: {
            receiveTime: { sec: i, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            topic: "a",
            schemaName: "foo",
          },
        },
      });
    }

    // The message iterator should be done since we have no more data to read from the source
    const iterResult = messageIterator.next();
    await expect(iterResult).resolves.toEqual({
      done: true,
    });

    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 1 }]);
  });

  it("aborts the pending source iterator when the buffered iterator is returned", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source);

    await bufferedSource.initialize();

    const sourceStarted = waiter(1);

    source.messageIterator = async function* messageIterator(
      args: MessageIteratorArgs & { abortSignal?: AbortSignal },
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      sourceStarted.notify();
      await new Promise<void>((resolve) => {
        args.abortSignal?.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
      yield* [];
    };

    const messageIterator = bufferedSource.messageIterator({
      topics: mockTopicSelection("a"),
      start: { sec: 0, nsec: 0 },
    });
    await sourceStarted.wait();

    const result = await race([
      messageIterator.return?.().then(() => "returned" as const) ?? Promise.resolve("no-return"),
      delay(50),
    ]);

    expect(result).toBe("returned");
  });

  it("aborts the pending source iterator when the producer is stopped", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source);

    await bufferedSource.initialize();

    const sourceStarted = waiter(1);

    source.messageIterator = async function* messageIterator(
      args: MessageIteratorArgs & { abortSignal?: AbortSignal },
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      sourceStarted.notify();
      await new Promise<void>((resolve) => {
        args.abortSignal?.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
      yield* [];
    };

    const messageIterator = bufferedSource.messageIterator({
      topics: mockTopicSelection("a"),
      start: { sec: 0, nsec: 0 },
    });
    await sourceStarted.wait();

    const result = await race([
      bufferedSource.stopProducer().then(() => "stopped" as const),
      delay(50),
    ]);

    expect(result).toBe("stopped");
    await messageIterator.return?.();
  });

  it("seals spill storage even when the producer rejects during termination", async () => {
    const source = new TestSource();
    const producerStarted = waiter(1);
    let rejectProducer: (() => void) | undefined;
    source.messageIterator = async function* messageIterator(): AsyncIterableIterator<
      Readonly<IteratorResult>
    > {
      producerStarted.notify();
      await new Promise<void>((resolve) => {
        rejectProducer = resolve;
      });
      yield* [];
      throw new Error("producer failed");
    };
    const discardSpy = jest.spyOn(IndexedDbMessageStore.prototype, "discardAndSeal");
    const bufferedSource = new BufferedIterableSource(source, {
      spillCache: { sourceId: "producer-failure" },
    });

    try {
      await bufferedSource.initialize();
      bufferedSource.messageIterator({
        topics: mockTopicSelection("a"),
        start: { sec: 0, nsec: 0 },
      });
      await producerStarted.wait();
      rejectProducer?.();

      await expect(bufferedSource.terminate()).rejects.toThrow("producer failed");
      expect(discardSpy).toHaveBeenCalledTimes(1);
      expect(discardSpy).toHaveBeenCalledWith("pending-delete");
    } finally {
      discardSpy.mockRestore();
    }
  });

  it("should produce messages after buffering is complete", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source);

    await bufferedSource.initialize();

    let count = 0;
    const signal = waiter(1);

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      count += 1;

      for (let i = 0; i < 8; ++i) {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "a",
            receiveTime: { sec: i, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            schemaName: "foo",
          },
        };
      }
      signal.notify();
    };

    {
      const messageIterator = bufferedSource.messageIterator({
        topics: mockTopicSelection("a"),
      });

      // confirm messages are what we expect
      for (let i = 0; i < 8; ++i) {
        const iterResult = messageIterator.next();
        await expect(iterResult).resolves.toEqual({
          done: false,
          value: {
            type: "message-event",
            msgEvent: {
              receiveTime: { sec: i, nsec: 0 },
              message: undefined,
              sizeInBytes: 0,
              topic: "a",
              schemaName: "foo",
            },
          },
        });
      }

      // The message iterator should be done since we have no more data to read from the source
      const iterResult = messageIterator.next();
      await expect(iterResult).resolves.toEqual({
        done: true,
      });
    }

    expect(count).toEqual(1);
  });

  it("should indicate loaded ranges are done even when last message is before end", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source);

    await bufferedSource.initialize();

    const signal = waiter(1);

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (let i = 0; i < 8; ++i) {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "a",
            receiveTime: { sec: i, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            schemaName: "foo",
          },
        };
      }
      signal.notify();
    };

    const messageIterator = bufferedSource.messageIterator({
      topics: mockTopicSelection("a"),
    });

    await signal.wait();

    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 1 }]);

    // confirm messages are what we expect
    for (let i = 0; i < 8; ++i) {
      const iterResult = messageIterator.next();
      await expect(iterResult).resolves.toEqual({
        done: false,
        value: {
          type: "message-event",
          msgEvent: {
            receiveTime: { sec: i, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            topic: "a",
            schemaName: "foo",
          },
        },
      });
    }

    // The message iterator should be done since we have no more data to read from the source
    const iterResult = messageIterator.next();
    await expect(iterResult).resolves.toEqual({
      done: true,
    });
  });

  it("should indicate loading ranges when partially buffered", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source);

    await bufferedSource.initialize();

    const partialBuffer = waiter(6);
    const doneYield = waiter(1);

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (let i = 0; i < 8; ++i) {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "a",
            receiveTime: { sec: i, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            schemaName: "foo",
          },
        };
        partialBuffer.notify();
      }
      doneYield.notify();
    };

    bufferedSource.messageIterator({
      topics: mockTopicSelection("a"),
    });

    await partialBuffer.wait();

    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 0.4999999999 }]);

    // When the underlying source has finished loading, the _end_ is reached even if the last message is not at the end time
    await doneYield.wait();
    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 1 }]);
  });

  it("should yield correct messages when starting a new iterator before the the cached items", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source);

    await bufferedSource.initialize();

    {
      const doneYield = waiter(1);

      source.messageIterator = async function* messageIterator(
        _args: MessageIteratorArgs,
      ): AsyncIterableIterator<Readonly<IteratorResult>> {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "a",
            receiveTime: { sec: 5, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            schemaName: "foo",
          },
        };
        doneYield.notify();
      };

      const messageIterator = bufferedSource.messageIterator({
        topics: mockTopicSelection("a"),
        start: { sec: 5, nsec: 0 },
      });

      await doneYield.wait();
      expect(bufferedSource.loadedRanges()).toEqual([{ start: 0.5, end: 1 }]);
      await messageIterator.return?.();
      await bufferedSource.stopProducer();
    }

    // A new message iterator at the start time should properly a new message then the other messages
    {
      const doneYield = waiter(1);

      source.messageIterator = async function* messageIterator(
        _args: MessageIteratorArgs,
      ): AsyncIterableIterator<Readonly<IteratorResult>> {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "a",
            receiveTime: { sec: 1, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            schemaName: "foo",
          },
        };
        doneYield.notify();
      };

      const messageIterator = bufferedSource.messageIterator({
        topics: mockTopicSelection("a"),
        start: { sec: 0, nsec: 0 },
      });

      await doneYield.wait();

      expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 1 }]);

      {
        {
          const iterResult = messageIterator.next();
          await expect(iterResult).resolves.toEqual({
            done: false,
            value: {
              type: "message-event",
              msgEvent: {
                receiveTime: { sec: 1, nsec: 0 },
                message: undefined,
                sizeInBytes: 0,
                topic: "a",
                schemaName: "foo",
              },
            },
          });
        }

        {
          const iterResult = messageIterator.next();
          await expect(iterResult).resolves.toEqual({
            done: false,
            value: {
              type: "message-event",
              msgEvent: {
                receiveTime: { sec: 5, nsec: 0 },
                message: undefined,
                sizeInBytes: 0,
                topic: "a",
                schemaName: "foo",
              },
            },
          });
        }
      }

      {
        const iterResult = messageIterator.next();
        await expect(iterResult).resolves.toEqual({
          done: true,
        });
      }
    }
  });

  it("should wait to buffer more messages until reading moves forward", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source, {
      readAheadDuration: { sec: 1, nsec: 0 },
      minReadAheadDuration: { sec: 0, nsec: 0 },
    });

    await bufferedSource.initialize();

    let signal = waiter(1);

    const debounceNotify = _.debounce(() => {
      signal.notify();
    }, 500);

    let messageIteratorCount = 0;
    source.messageIterator = async function* messageIterator(
      args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      expect(args).toEqual(
        expect.objectContaining({
          topics: mockTopicSelection("a"),
          start: { sec: 0, nsec: 0 },
          end: { sec: 10, nsec: 0 },
          consumptionType: "partial",
        }),
      );
      expect(args.abortSignal).toBeInstanceOf(AbortSignal);
      messageIteratorCount += 1;

      for (let i = 0; i < 8; ++i) {
        debounceNotify();
        yield {
          type: "message-event",
          msgEvent: {
            topic: "a",
            receiveTime: { sec: i, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            schemaName: "foo",
          },
        };
      }
    };

    const messageIterator = bufferedSource.messageIterator({
      topics: mockTopicSelection("a"),
    });

    // Reading the first message buffers some data
    await messageIterator.next();

    // Wait for the buffered iterable source to stop reading messages
    await signal.wait();

    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 0.1999999999 }]);

    // Reading the second message buffers more data
    signal = waiter(1);
    await messageIterator.next();
    await signal.wait();
    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 0.2999999999 }]);

    // We should have called the messageIterator method only once
    expect(messageIteratorCount).toEqual(1);
  });

  it("should buffer minimum duration ahead before messages can be read", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source, {
      readAheadDuration: { sec: 3, nsec: 0 },
      minReadAheadDuration: { sec: 2, nsec: 0 },
    });

    await bufferedSource.initialize();

    const signal = waiter(1);

    const debounceNotify = _.debounce(() => {
      signal.notify();
    }, 500);

    let messageIteratorCount = 0;
    source.messageIterator = async function* messageIterator(
      args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      expect(args).toEqual(
        expect.objectContaining({
          topics: mockTopicSelection("a"),
          start: { sec: 0, nsec: 0 },
          end: { sec: 10, nsec: 0 },
          consumptionType: "partial",
        }),
      );
      expect(args.abortSignal).toBeInstanceOf(AbortSignal);
      messageIteratorCount += 1;

      for (let i = 0; i < 8; ++i) {
        debounceNotify();
        yield {
          type: "message-event",
          msgEvent: {
            topic: "a",
            receiveTime: { sec: i, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            schemaName: "foo",
          },
        };
      }
    };

    const messageIterator = bufferedSource.messageIterator({
      topics: mockTopicSelection("a"),
    });

    // Reading the first message should buffer a minimum amount
    await messageIterator.next();
    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 0.2999999999 }]);
    // Reading the next message should not increase the buffer
    await messageIterator.next();
    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 0.2999999999 }]);
    // Next message should increase the buffer again
    await messageIterator.next();
    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 0.3999999999 }]);
    // Let the buffer read to the end
    await signal.wait();
    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 0.5999999999 }]);

    // We should have called the messageIterator method only once
    expect(messageIteratorCount).toEqual(1);
  });

  it("should adjust buffer position when reading while buffering", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source, {
      readAheadDuration: { sec: 1, nsec: 0 },
    });

    await bufferedSource.initialize();

    let count = 0;
    const signal = waiter(1);

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (let i = 0; i < 8; ++i) {
        count += 1;
        if (count === 4) {
          signal.notify();
        }

        yield {
          type: "message-event",
          msgEvent: {
            topic: "a",
            receiveTime: { sec: i, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            schemaName: "foo",
          },
        };
      }
    };

    const messageIterator = bufferedSource.messageIterator({
      topics: mockTopicSelection("a"),
    });

    {
      // read the first message { sec: 0, nsec: 0 }
      const iterResult = messageIterator.next();
      void iterResult;
    }

    {
      // read message { sec: 1, nsec: 0 }, which should set the read head to { sec: 2, nsec: 0 }
      const iterResult = messageIterator.next();
      void iterResult;
    }

    await signal.wait();
    expect(count).toEqual(4);
  });

  it("should support stamp iterator results and wait to buffer more messages until reading moves forward", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source, {
      readAheadDuration: { sec: 1, nsec: 0 },
    });

    await bufferedSource.initialize();

    let signal = waiter(1);

    const debounceNotify = _.debounce(() => {
      signal.notify();
    }, 500);

    let messageIteratorCount = 0;
    source.messageIterator = async function* messageIterator(
      args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      expect(args).toEqual(
        expect.objectContaining({
          topics: mockTopicSelection("a"),
          start: { sec: 0, nsec: 0 },
          end: { sec: 10, nsec: 0 },
          consumptionType: "partial",
        }),
      );
      expect(args.abortSignal).toBeInstanceOf(AbortSignal);
      messageIteratorCount += 1;

      for (let i = 0; i < 8; ++i) {
        debounceNotify();
        yield {
          type: "stamp",
          stamp: { sec: i, nsec: 0 },
        };
      }
    };

    const messageIterator = bufferedSource.messageIterator({
      topics: mockTopicSelection("a"),
    });

    // Reading the first message buffers some data
    await messageIterator.next();

    // Wait for the buffered iterable source to stop reading messages
    await signal.wait();

    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 0.0999999999 }]);

    // Reading the second message buffers more data
    signal = waiter(1);
    await messageIterator.next();
    await signal.wait();
    expect(bufferedSource.loadedRanges()).toEqual([{ start: 0, end: 0.1999999999 }]);

    // We should have called the messageIterator method only once
    expect(messageIteratorCount).toEqual(1);
  });

  it("should exit producer when waiting for readhead to move past stamp", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source, {
      readAheadDuration: { sec: 1, nsec: 0 },
    });

    await bufferedSource.initialize();

    const signal = waiter(1);

    const debounceNotify = _.debounce(() => {
      signal.notify();
    }, 500);

    let messageIteratorCount = 0;
    source.messageIterator = async function* messageIterator(
      args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      expect(args).toEqual(
        expect.objectContaining({
          topics: mockTopicSelection("a"),
          start: { sec: 0, nsec: 0 },
          end: { sec: 10, nsec: 0 },
          consumptionType: "partial",
        }),
      );
      expect(args.abortSignal).toBeInstanceOf(AbortSignal);
      messageIteratorCount += 1;

      for (let i = 0; i < 8; ++i) {
        debounceNotify();
        yield {
          type: "stamp",
          stamp: { sec: i, nsec: 0 },
        };
      }
    };

    const messageIterator = bufferedSource.messageIterator({
      topics: mockTopicSelection("a"),
    });

    // Reading the first message buffers some data
    await messageIterator.next();

    // Wait for the buffered iterable source to stop reading messages
    await signal.wait();
    expect(messageIteratorCount).toEqual(1);

    // Exit the message iterator which will request a stop to the producer thread for the buffered source
    await messageIterator.return?.();
    expect(messageIteratorCount).toEqual(1);
  });

  it("exposes hasBufferedResult(), isProducerDone(), and emits dataAvailable for non-blocking lookahead drain", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source);
    await bufferedSource.initialize();

    let dataAvailableEvents = 0;
    bufferedSource.on("dataAvailable", () => {
      dataAvailableEvents++;
    });

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (let i = 0; i < 4; i++) {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "cam",
            receiveTime: { sec: i, nsec: 0 },
            message: undefined,
            sizeInBytes: 10,
            schemaName: "foxglove.CompressedVideo",
          },
        };
      }
    };

    const iter = bufferedSource.messageIterator({
      topics: mockTopicSelection("cam"),
    });

    // Allow producer microtasks to enqueue into cache.
    for (let i = 0; i < 10 && !bufferedSource.hasBufferedResult(); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(bufferedSource.hasBufferedResult()).toBe(true);
    expect(dataAvailableEvents).toBeGreaterThanOrEqual(1);

    // Drain all 4 messages without blocking.
    for (let i = 0; i < 4; i++) {
      const next = await iter.next();
      expect(next.done).toBe(false);
    }
    const end = await iter.next();
    expect(end.done).toBe(true);
    expect(bufferedSource.hasBufferedResult()).toBe(false);
    expect(bufferedSource.isProducerDone()).toBe(true);
  });

  it("caps producer read-ahead to <=2s in paused prefetch mode and expands on resume", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source, {
      readAheadDuration: { sec: 10, nsec: 0 },
      minReadAheadDuration: { sec: 0, nsec: 0 },
    });
    await bufferedSource.initialize();

    let yieldedCount = 0;
    let stopSignal = waiter(1);
    const debounceStop = _.debounce(() => {
      stopSignal.notify();
    }, 100);

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (let sec = 0; sec <= 10; sec++) {
        yieldedCount++;
        debounceStop();
        yield {
          type: "message-event",
          msgEvent: {
            topic: "cam",
            receiveTime: { sec, nsec: 0 },
            message: { sec },
            sizeInBytes: 10,
            schemaName: "foo",
          },
        };
      }
    };

    bufferedSource.setPausedPrefetchMode(true);
    const iter = bufferedSource.messageIterator({
      topics: mockTopicSelection("cam"),
      start: { sec: 0, nsec: 0 },
    });

    await stopSignal.wait();
    // With paused prefetch capped at 2s, producer stops right past t=2s (sec=0,1,2,3 -> 4 msgs),
    // rather than eagerly reading the full 10s window.
    expect(yieldedCount).toBeLessThanOrEqual(4);

    // Resuming playback expands read-ahead back to 10s and wakes the producer immediately.
    stopSignal = waiter(1);
    bufferedSource.setPausedPrefetchMode(false);
    await stopSignal.wait();
    expect(yieldedCount).toBe(11);

    await iter.return?.();
    await bufferedSource.terminate();
  });

  it("tightens read-ahead to <=2s in background mode and restores on foreground without affecting paused mode", async () => {
    const source = new TestSource();
    const bufferedSource = new BufferedIterableSource(source, {
      readAheadDuration: { sec: 10, nsec: 0 },
      minReadAheadDuration: { sec: 0, nsec: 0 },
    });
    await bufferedSource.initialize();

    let yieldedCount = 0;
    let stopSignal = waiter(1);
    const debounceStop = _.debounce(() => {
      stopSignal.notify();
    }, 100);

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (let sec = 0; sec <= 10; sec++) {
        yieldedCount++;
        debounceStop();
        yield {
          type: "message-event",
          msgEvent: {
            topic: "cam",
            receiveTime: { sec, nsec: 0 },
            message: { sec },
            sizeInBytes: 10,
            schemaName: "foo",
          },
        };
      }
    };

    bufferedSource.setBackgroundMode("background");
    const iter = bufferedSource.messageIterator({
      topics: mockTopicSelection("cam"),
      start: { sec: 0, nsec: 0 },
    });

    await stopSignal.wait();
    expect(yieldedCount).toBeLessThanOrEqual(4);

    // Returning to foreground restores full 10s read-ahead immediately.
    stopSignal = waiter(1);
    bufferedSource.setBackgroundMode("foreground");
    await stopSignal.wait();
    expect(yieldedCount).toBe(11);

    await iter.return?.();
    await bufferedSource.terminate();
  });

  it("syncs consumer #readHead advanced by drainBatch() before trimming cache on background mode", async () => {
    const source = new TestSource();
    source.initialize = async () => ({
      start: { sec: 0, nsec: 0 },
      end: { sec: 60, nsec: 0 },
      topics: [],
      topicStats: new Map(),
      profile: undefined,
      problems: [],
      datatypes: new Map(),
      publishersByTopic: new Map(),
    });
    const bufferedSource = new BufferedIterableSource(source, {
      readAheadDuration: { sec: 60, nsec: 0 },
      minReadAheadDuration: { sec: 0, nsec: 0 },
      maxCacheSizeBytes: 1000,
    });
    await bufferedSource.initialize();

    const produced = waiter(1);
    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (const sec of [0, 5, 45, 50]) {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "cam",
            receiveTime: { sec, nsec: 0 },
            message: { sec },
            sizeInBytes: 100,
            schemaName: "foo",
          },
        };
      }
      produced.notify();
    };

    const callOrder: string[] = [];
    const realSetHead = Object.getOwnPropertyDescriptor(
      CachingIterableSource.prototype,
      "setCurrentReadHead",
    )?.value as (this: CachingIterableSource, head: { sec: number; nsec: number }) => void;
    const realTrim = Object.getOwnPropertyDescriptor(
      CachingIterableSource.prototype,
      "trimOutsideHotWindow",
    )?.value as (this: CachingIterableSource, maxBytes?: number) => void;
    const setHeadSpy = jest
      .spyOn(CachingIterableSource.prototype, "setCurrentReadHead")
      .mockImplementation(function (this: CachingIterableSource, head) {
        callOrder.push(`setCurrentReadHead:${head.sec}`);
        realSetHead.call(this, head);
      });
    const trimSpy = jest
      .spyOn(CachingIterableSource.prototype, "trimOutsideHotWindow")
      .mockImplementation(function (this: CachingIterableSource, maxBytes) {
        callOrder.push("trimOutsideHotWindow");
        realTrim.call(this, maxBytes);
      });

    try {
      const iter = bufferedSource.messageIterator({
        topics: mockTopicSelection("cam"),
        start: { sec: 0, nsec: 0 },
      });
      await produced.wait();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(bufferedSource.isProducerDone()).toBe(true);

      // Advance consumer #readHead to t=50s via drainBatch() after producer is done.
      callOrder.length = 0;
      const drained = bufferedSource.drainBatch({ sec: 50, nsec: 0 }, 10);
      expect(drained).toHaveLength(4);

      // Entering background mode MUST sync setCurrentReadHead(50s) BEFORE trimOutsideHotWindow().
      bufferedSource.setBackgroundMode("background");
      expect(callOrder).toEqual(["setCurrentReadHead:50", "trimOutsideHotWindow"]);
      expect(
        bufferedSource.readCachedRange({
          topics: new Set(["cam"]),
          start: { sec: 45, nsec: 0 },
          end: { sec: 50, nsec: 0 },
        }).complete,
      ).toBe(true);

      await iter.return?.();
      await bufferedSource.terminate();
    } finally {
      setHeadSpy.mockRestore();
      trimSpy.mockRestore();
    }
  });
});
