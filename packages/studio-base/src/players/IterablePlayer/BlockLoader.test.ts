// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Immutable, MessageEvent } from "@foxglove/studio";
import PlayerProblemManager from "@foxglove/studio-base/players/PlayerProblemManager";
import { MessageBlock } from "@foxglove/studio-base/players/types";
import { mockTopicSelection } from "@foxglove/studio-base/test/mocks/mockTopicSelection";

import {
  BlockLoader,
  DEFAULT_BLOCK_LOADER_CACHE_SIZE_BYTES,
  getDefaultBlockLoaderCacheSizeBytes,
  LOW_MEMORY_BLOCK_LOADER_CACHE_SIZE_BYTES,
  MEMORY_INFO_PRELOADED_MSGS,
} from "./BlockLoader";
import {
  GetBackfillMessagesArgs,
  IDeserializedIterableSource,
  Initalization,
  IteratorResult,
  MessageIteratorArgs,
} from "./IIterableSource";

class TestSource implements IDeserializedIterableSource {
  public readonly sourceType = "deserialized";
  public async initialize(): Promise<Initalization> {
    return {
      start: { sec: 0, nsec: 0 },
      end: { sec: 10, nsec: 0 },
      topics: [],
      topicStats: new Map(),
      problems: [],
      profile: undefined,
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

const consoleErrorMock = console.error as ReturnType<typeof jest.fn>;

describe("BlockLoader", () => {
  it("forwards the stop signal to an in-flight preload source without a native cursor", async () => {
    const source = new TestSource();
    let entered!: () => void;
    const reading = new Promise<void>((r) => {
      entered = r;
    });
    let release!: () => void;
    const blocked = new Promise<void>((r) => {
      release = r;
    });
    let signal: AbortSignal | undefined;
    source.messageIterator = async function* (
      args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      signal = args.abortSignal;
      entered();
      await blocked;
      yield { type: "stamp", stamp: { sec: 1, nsec: 0 } };
    };
    const loader = new BlockLoader({
      maxBlocks: 2,
      cacheSizeBytes: 100,
      minBlockDurationNs: 1,
      source,
      start: { sec: 0, nsec: 0 },
      end: { sec: 1, nsec: 0 },
      problemManager: new PlayerProblemManager(),
    });
    loader.setTopics(mockTopicSelection("a"));
    const loading = loader.startLoading({ progress: async () => {} });
    await reading;
    await loader.stopLoading();
    const abortedWhileReading = signal?.aborted;
    release();
    await loading;
    expect(abortedWhileReading).toBe(true);
  });

  it.each([
    { changeTopics: true, failWith: "AbortError", shouldReload: true },
    { changeTopics: true, failWith: "NetworkError", shouldReload: false },
    { changeTopics: false, failWith: "AbortError", shouldReload: false },
  ])(
    "handles $failWith from the active read when changeTopics=$changeTopics",
    async ({ changeTopics, failWith, shouldReload }) => {
      const source = new TestSource();
      const loader = new BlockLoader({
        maxBlocks: 1,
        cacheSizeBytes: 100,
        minBlockDurationNs: 1,
        source,
        start: { sec: 0, nsec: 0 },
        end: { sec: 1, nsec: 0 },
        problemManager: new PlayerProblemManager(),
      });
      const topicsRead: string[][] = [];
      const error = new DOMException("source read failed", failWith);
      source.messageIterator = async function* ({ topics, abortSignal }: MessageIteratorArgs) {
        topicsRead.push([...topics.keys()]);
        if (topics.has("first")) {
          if (changeTopics) {
            loader.setTopics(mockTopicSelection("next"));
          }
          expect(abortSignal?.aborted).toBe(changeTopics);
          throw error;
        }
        yield { type: "stamp" as const, stamp: { sec: 1, nsec: 0 } };
      };
      loader.setTopics(mockTopicSelection("first"));
      const loading = loader.startLoading({
        progress: async () => {
          if (topicsRead.at(-1)?.[0] === "next") {
            await loader.stopLoading();
          }
        },
      });
      if (shouldReload) {
        await loading;
        expect(topicsRead).toEqual([["first"], ["next"]]);
      } else {
        await expect(loading).rejects.toBe(error);
      }
    },
  );

  it("should make an empty block loader", async () => {
    const loader = new BlockLoader({
      maxBlocks: 4,
      cacheSizeBytes: 1,
      minBlockDurationNs: 1,
      source: new TestSource(),
      start: { sec: 0, nsec: 0 },
      end: { sec: 2, nsec: 0 },
      problemManager: new PlayerProblemManager(),
    });

    await loader.startLoading({
      progress: async (progress) => {
        expect(progress).toEqual({
          fullyLoadedFractionRanges: [],
          messageCache: {
            blocks: [undefined, undefined, undefined, undefined],
            startTime: { sec: 0, nsec: 0 },
          },
          memoryInfo: {
            [MEMORY_INFO_PRELOADED_MSGS]: 0,
          },
        });
        await loader.stopLoading();
      },
    });

    expect.assertions(1);
  });

  it("should load the source into blocks", async () => {
    const source = new TestSource();

    const loader = new BlockLoader({
      maxBlocks: 5,
      cacheSizeBytes: 5,
      minBlockDurationNs: 1,
      source,
      start: { sec: 0, nsec: 0 },
      end: { sec: 9, nsec: 0 },
      problemManager: new PlayerProblemManager(),
    });

    const msgEvents: MessageEvent[] = [];
    for (let i = 0; i < 10; i += 3) {
      msgEvents.push({
        topic: "a",
        receiveTime: { sec: i, nsec: 0 },
        message: undefined,
        sizeInBytes: 1,
        schemaName: "foo",
      });
    }

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (const msgEvent of msgEvents) {
        yield {
          type: "message-event",
          msgEvent,
        };
      }
    };

    loader.setTopics(mockTopicSelection("a"));
    let count = 0;
    await loader.startLoading({
      progress: async (progress) => {
        if (++count < 5) {
          return;
        }

        expect(progress).toEqual({
          fullyLoadedFractionRanges: [
            {
              start: 0,
              end: 1,
            },
          ],
          messageCache: {
            blocks: [
              {
                messagesByTopic: {
                  a: [msgEvents[0]],
                },
                needTopics: new Map(),
                sizeInBytes: 1,
              },
              {
                messagesByTopic: {
                  a: [msgEvents[1]],
                },
                needTopics: new Map(),
                sizeInBytes: 1,
              },
              {
                messagesByTopic: {
                  a: [],
                },
                needTopics: new Map(),
                sizeInBytes: 0,
              },
              {
                messagesByTopic: {
                  a: [msgEvents[2]],
                },
                needTopics: new Map(),
                sizeInBytes: 1,
              },
              {
                messagesByTopic: {
                  a: [msgEvents[3]],
                },
                needTopics: new Map(),
                sizeInBytes: 1,
              },
            ],
            startTime: { sec: 0, nsec: 0 },
          },
          memoryInfo: {
            [MEMORY_INFO_PRELOADED_MSGS]: 4,
          },
        });

        await loader.stopLoading();
      },
    });

    expect.assertions(1);
  });

  it("should not load messages past max cache size", async () => {
    const source = new TestSource();

    const loader = new BlockLoader({
      maxBlocks: 2,
      cacheSizeBytes: 3,
      minBlockDurationNs: 1,
      source,
      start: { sec: 0, nsec: 0 },
      end: { sec: 9, nsec: 0 },
      problemManager: new PlayerProblemManager(),
    });

    const msgEvents: MessageEvent[] = [];
    for (let i = 0; i < 10; i += 3) {
      msgEvents.push({
        topic: "a",
        receiveTime: { sec: i, nsec: 0 },
        message: undefined,
        sizeInBytes: 1,
        schemaName: "foo",
      });
    }

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (const msgEvent of msgEvents) {
        yield {
          type: "message-event",
          msgEvent,
        };
      }
    };

    loader.setTopics(mockTopicSelection("a"));
    let progressCount = 0;
    await loader.startLoading({
      progress: async (progress) => {
        expect(progress).toMatchObject({
          fullyLoadedFractionRanges: [
            {
              start: 0,
              end: 0.5,
            },
          ],
          messageCache: {
            blocks: [
              {
                messagesByTopic: {
                  a: [msgEvents[0], msgEvents[1]],
                },
                needTopics: new Map(),
                sizeInBytes: 2,
              },
            ],
            startTime: { sec: 0, nsec: 0 },
          },
        });
        // need to wait for second progress call to receive cache full error
        if (++progressCount > 1) {
          await loader.stopLoading();
        }
      },
    });
    expect(consoleErrorMock.mock.calls[0] ?? []).toContain("cache-full");
    consoleErrorMock.mockClear();
    expect.assertions(3);
  });

  it("should remove unused topics on blocks if cache is full", async () => {
    const source = new TestSource();

    const loader = new BlockLoader({
      maxBlocks: 2,
      cacheSizeBytes: 6,
      minBlockDurationNs: 1,
      source,
      start: { sec: 0, nsec: 0 },
      end: { sec: 5, nsec: 0 },
      problemManager: new PlayerProblemManager(),
    });

    const msgEvents: MessageEvent[] = [];
    for (let i = 0; i < 4; ++i) {
      msgEvents.push({
        topic: "a",
        receiveTime: { sec: i, nsec: 0 },
        message: undefined,
        sizeInBytes: 1,
        schemaName: "foo",
      });
      msgEvents.push({
        topic: "b",
        receiveTime: { sec: i, nsec: 0 },
        message: undefined,
        sizeInBytes: 1,
        schemaName: "foo",
      });
    }

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (const msgEvent of msgEvents) {
        // need to filter iterator by requested topics since there's messages from more than 1 topic in here
        if (_args.topics.has(msgEvent.topic)) {
          yield {
            type: "message-event",
            msgEvent,
          };
        }
      }
    };

    loader.setTopics(mockTopicSelection("a"));
    let count = 0;
    await loader.startLoading({
      progress: async (progress) => {
        count++;
        if (count === 2) {
          expect(progress).toEqual({
            fullyLoadedFractionRanges: [
              {
                start: 0,
                end: 1,
              },
            ],
            messageCache: {
              blocks: [
                {
                  messagesByTopic: {
                    a: [msgEvents[0], msgEvents[2], msgEvents[4]],
                  },
                  sizeInBytes: 3,
                  needTopics: new Map(),
                },
                {
                  messagesByTopic: {
                    a: [msgEvents[6]],
                  },
                  sizeInBytes: 1,
                  needTopics: new Map(),
                },
              ],
              startTime: { sec: 0, nsec: 0 },
            },
            memoryInfo: {
              [MEMORY_INFO_PRELOADED_MSGS]: 4,
            },
          });
          await loader.stopLoading();
        }
      },
    });

    loader.setTopics(mockTopicSelection("b"));

    count = 0;
    // at the end of loading "b" topic it should have removed the "a" topic as its no longer used.
    await loader.startLoading({
      progress: async (progress) => {
        count += 1;
        if (count === 2) {
          expect(progress).toEqual({
            fullyLoadedFractionRanges: [
              {
                start: 0,
                end: 1,
              },
            ],
            messageCache: {
              blocks: [
                {
                  messagesByTopic: {
                    b: [msgEvents[1], msgEvents[3], msgEvents[5]],
                  },
                  sizeInBytes: 3,
                  needTopics: new Map(),
                },
                {
                  messagesByTopic: {
                    b: [msgEvents[7]],
                  },
                  sizeInBytes: 1,
                  needTopics: new Map(),
                },
              ],
              startTime: { sec: 0, nsec: 0 },
            },
            memoryInfo: {
              [MEMORY_INFO_PRELOADED_MSGS]: 4,
            },
          });
          await loader.stopLoading();
        }
      },
    });
    expect.assertions(2);
  });

  it("should avoid emitting progress when nothing changed", async () => {
    const source = new TestSource();

    const loader = new BlockLoader({
      maxBlocks: 2,
      cacheSizeBytes: 1,
      minBlockDurationNs: 1,
      source,
      start: { sec: 0, nsec: 0 },
      end: { sec: 5, nsec: 0 },
      problemManager: new PlayerProblemManager(),
    });

    const msgEvents: MessageEvent[] = [];
    for (let i = 0; i < 4; ++i) {
      msgEvents.push({
        topic: "a",
        receiveTime: { sec: i, nsec: 0 },
        message: undefined,
        sizeInBytes: 0,
        schemaName: "foo",
      });
    }

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (const msgEvent of msgEvents) {
        yield {
          type: "message-event",
          msgEvent,
        };
      }
    };

    loader.setTopics(mockTopicSelection("a"));
    let count = 0;
    await loader.startLoading({
      progress: async (progress) => {
        count += 1;
        if (count > 2) {
          throw new Error("Too many progress callbacks");
        }

        if (count === 2) {
          expect(progress).toEqual({
            fullyLoadedFractionRanges: [
              {
                start: 0,
                end: 1,
              },
            ],
            messageCache: {
              blocks: [
                {
                  messagesByTopic: {
                    a: [msgEvents[0], msgEvents[1], msgEvents[2]],
                  },
                  sizeInBytes: 0,
                  needTopics: new Map(),
                },
                {
                  messagesByTopic: {
                    a: [msgEvents[3]],
                  },
                  sizeInBytes: 0,
                  needTopics: new Map(),
                },
              ],
              startTime: { sec: 0, nsec: 0 },
            },
            memoryInfo: {
              [MEMORY_INFO_PRELOADED_MSGS]: 0,
            },
          });

          // eslint-disable-next-line require-yield
          source.messageIterator = async function* messageIterator(
            _args: MessageIteratorArgs,
          ): AsyncIterableIterator<Readonly<IteratorResult>> {
            throw new Error("Should not call iterator");
          };

          setTimeout(async () => {
            await loader.stopLoading();
          }, 500);
        }
      },
    });
  });

  it("should drop preloaded topics when subscription options change", async () => {
    const source = new TestSource();
    const maxBlockCount = 2;
    const loader = new BlockLoader({
      maxBlocks: maxBlockCount,
      cacheSizeBytes: 60,
      minBlockDurationNs: 1,
      source,
      start: { sec: 0, nsec: 0 },
      end: { sec: 9, nsec: 0 },
      problemManager: new PlayerProblemManager(),
    });

    const msgEvents: MessageEvent[] = [];
    for (let i = 0; i < 10; i += 1) {
      msgEvents.push({
        topic: "a",
        receiveTime: { sec: i, nsec: 0 },
        message: undefined,
        sizeInBytes: 10,
        schemaName: "foo",
      });
    }
    const slicedMsgEvents = msgEvents.map((msgEvent) => ({ ...msgEvent, sizeInBytes: 1 }));

    source.messageIterator = async function* messageIterator(
      args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      const fields = args.topics.get("a")?.fields;
      const events = fields ? slicedMsgEvents : msgEvents;
      for (const msgEvent of events) {
        yield {
          type: "message-event",
          msgEvent,
        };
      }
    };

    loader.setTopics(mockTopicSelection("a"));
    let progressCount = 0;
    await loader.startLoading({
      progress: async (progress) => {
        expect(progress).toMatchObject({
          fullyLoadedFractionRanges: [
            {
              start: 0,
              end: 0.5,
            },
          ],
          messageCache: {
            blocks: [
              {
                messagesByTopic: {
                  a: msgEvents.slice(0, 5),
                },
                needTopics: new Map(),
                sizeInBytes: 50,
              },
            ],
            startTime: { sec: 0, nsec: 0 },
          },
        });

        // need to wait for second progress call to receive cache full error
        if (++progressCount > 1) {
          await loader.stopLoading();
        }
      },
    });
    expect(consoleErrorMock.mock.calls[0] ?? []).toContain("cache-full");
    consoleErrorMock.mockClear();

    // Load the same topic but with message slicing. Since messages are much smaller then,
    // we expect that we can preload the full range.
    loader.setTopics(new Map([["a", { topic: "a", fields: ["some_field"] }]]));
    let count = 0;
    await loader.startLoading({
      progress: async (progress) => {
        count += 1;
        if (count > maxBlockCount) {
          throw new Error("Too many progress callbacks");
        }

        if (count === maxBlockCount) {
          expect(progress).toEqual({
            fullyLoadedFractionRanges: [
              {
                start: 0,
                end: 1.0,
              },
            ],
            messageCache: {
              blocks: [
                {
                  messagesByTopic: {
                    a: slicedMsgEvents.slice(0, 5),
                  },
                  needTopics: new Map(),
                  sizeInBytes: 5,
                },
                {
                  messagesByTopic: {
                    a: slicedMsgEvents.slice(5, 10),
                  },
                  needTopics: new Map(),
                  sizeInBytes: 5,
                },
              ],
              startTime: { sec: 0, nsec: 0 },
            },
            memoryInfo: {
              [MEMORY_INFO_PRELOADED_MSGS]: 10,
            },
          });

          await loader.stopLoading();
        }
      },
    });
  });

  it("should keep existing topic message references when removing another topic", async () => {
    const source = new TestSource();
    const maxBlockCount = 2;
    const loader = new BlockLoader({
      maxBlocks: maxBlockCount,
      cacheSizeBytes: 1_000,
      minBlockDurationNs: 1,
      source,
      start: { sec: 0, nsec: 0 },
      end: { sec: 9, nsec: 0 },
      problemManager: new PlayerProblemManager(),
    });

    const msgEvents: MessageEvent[] = [];
    for (let i = 0; i < 10; i += 1) {
      msgEvents.push({
        topic: "a",
        receiveTime: { sec: i, nsec: 0 },
        message: undefined,
        sizeInBytes: 10,
        schemaName: "foo",
      });
    }

    source.messageIterator = async function* messageIterator(
      args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (let i = 0; i < 10; ++i) {
        for (const [topic] of args.topics) {
          yield {
            type: "message-event",
            msgEvent: {
              topic,
              receiveTime: { sec: i, nsec: 0 },
              message: undefined,
              sizeInBytes: 10,
              schemaName: "foo",
            },
          };
        }
      }
    };

    loader.setTopics(mockTopicSelection("a", "b"));
    let lastBlocks: Immutable<(MessageBlock | undefined)[]> | undefined;
    await loader.startLoading({
      progress: async (progress) => {
        lastBlocks = progress.messageCache?.blocks;

        if (
          progress.fullyLoadedFractionRanges?.[0]?.start === 0 &&
          progress.fullyLoadedFractionRanges[0].end === 1
        ) {
          await loader.stopLoading();
        }
      },
    });

    const firstBlockLoad = lastBlocks;

    loader.setTopics(mockTopicSelection("a"));
    let count = 0;

    setTimeout(async () => {
      await loader.stopLoading();
    }, 1000);
    await loader.startLoading({
      progress: async (progress) => {
        lastBlocks = progress.messageCache?.blocks;
        count += 1;
      },
    });

    // There should not be any loading calls because the topic is already loaded
    expect(count).toEqual(0);

    // Topic _a_ does not change and should not be re-loaded into the blocks. The existing message
    // arrays should be unchanged.
    expect(firstBlockLoad?.[0]?.messagesByTopic["a"]).toBe(lastBlocks?.[0]?.messagesByTopic["a"]);
    expect(firstBlockLoad?.[1]?.messagesByTopic["a"]).toBe(lastBlocks?.[1]?.messagesByTopic["a"]);
  });

  it("ends a source-provided cursor when topics change during a block read", async () => {
    // Iterator-backed cursors return undefined from readUntil once the loader's abort controller
    // fires, so the topics-changed early return with live results is only reachable through a
    // source-provided message cursor - exactly the kind whose end() releases external resources
    // (open readers, network streams). That early return must not abandon the cursor.
    const source = new TestSource() as TestSource & {
      getMessageCursor?: IDeserializedIterableSource["getMessageCursor"];
    };
    let firstCursor = true;
    let firstCursorEnded = false;

    const loader = new BlockLoader({
      maxBlocks: 2,
      cacheSizeBytes: 100,
      minBlockDurationNs: 1,
      source,
      start: { sec: 0, nsec: 0 },
      end: { sec: 1, nsec: 0 },
      problemManager: new PlayerProblemManager(),
    });

    source.getMessageCursor = () => {
      const isFirst = firstCursor;
      firstCursor = false;
      return {
        next: async () => undefined,
        nextBatch: async () => undefined,
        readUntil: async (): Promise<IteratorResult[]> => {
          if (isFirst) {
            // Topics change while the read is in flight; this cursor still resolves results.
            loader.setTopics(mockTopicSelection("a", "b"));
          }
          return [];
        },
        end: async () => {
          if (isFirst) {
            firstCursorEnded = true;
          }
        },
      };
    };

    loader.setTopics(mockTopicSelection("a"));
    await loader.startLoading({
      progress: async () => {
        // The aborted first pass emits no progress; stop once the reload with new topics runs.
        await loader.stopLoading();
      },
    });

    expect(firstCursorEnded).toBe(true);
  });

  it("caps default preload budget to 256 MiB when deviceMemory <= 8 GiB while honoring explicit cacheSizeBytes", () => {
    expect(getDefaultBlockLoaderCacheSizeBytes(4)).toBe(LOW_MEMORY_BLOCK_LOADER_CACHE_SIZE_BYTES);
    expect(getDefaultBlockLoaderCacheSizeBytes(8)).toBe(LOW_MEMORY_BLOCK_LOADER_CACHE_SIZE_BYTES);
    expect(LOW_MEMORY_BLOCK_LOADER_CACHE_SIZE_BYTES).toBe(256 * 1024 * 1024);
    expect(getDefaultBlockLoaderCacheSizeBytes(16)).toBe(DEFAULT_BLOCK_LOADER_CACHE_SIZE_BYTES);
    expect(DEFAULT_BLOCK_LOADER_CACHE_SIZE_BYTES).toBe(1.0e9);
  });
});
