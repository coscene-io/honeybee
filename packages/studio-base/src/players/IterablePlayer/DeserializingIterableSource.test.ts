// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { MessageEvent } from "@foxglove/studio";
import {
  GetBackfillMessagesArgs,
  IIterableSource,
  ISerializedIterableSource,
  Initalization,
  IteratorResult,
  MessageIteratorArgs,
} from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import { estimateObjectSize } from "@foxglove/studio-base/players/messageMemoryEstimation";

import { DeserializedSourceWrapper } from "./DeserializedSourceWrapper";
import { DeserializingIterableSource } from "./DeserializingIterableSource";
import {
  attachNalScanMeta,
  attachPreDecodedCompressedVideo,
  getNalScanMeta,
} from "./workerCursorBatchDuration";

const textEncoder = new TextEncoder();

async function* defaultMessageIterator(
  _args: MessageIteratorArgs,
): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
  for (let i = 0; i < 8; ++i) {
    const message = textEncoder.encode(JSON.stringify({ foo: "bar", iteration: i }));
    yield {
      type: "message-event",
      msgEvent: {
        topic: "json_topic",
        receiveTime: { sec: 0, nsec: i * 1e8 },
        message,
        sizeInBytes: message.byteLength,
        schemaName: "some_type",
      },
    };
  }
}

class TestSource implements ISerializedIterableSource {
  public readonly sourceType = "serialized";

  public async initialize(): Promise<Initalization> {
    return {
      start: { sec: 0, nsec: 0 },
      end: { sec: 10, nsec: 0 },
      topics: [
        {
          name: "json_topic",
          schemaName: "some_type",
          messageEncoding: "json",
        },
      ],
      topicStats: new Map(),
      profile: undefined,
      problems: [],
      datatypes: new Map(),
      publishersByTopic: new Map(),
    };
  }

  public async *messageIterator(
    _args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {}

  public async getBackfillMessages(
    _args: GetBackfillMessagesArgs,
  ): Promise<MessageEvent<Uint8Array>[]> {
    return [];
  }
}

describe("DeserializingIterableSources", () => {
  it("should construct and initialize", async () => {
    const source = new TestSource();
    const deserSource = new DeserializingIterableSource(source);

    const initResult = await deserSource.initialize();
    expect(initResult.problems).toStrictEqual([]);
  });

  it("deserializes messages from raw bytes", async () => {
    const source = new TestSource();
    const deserSource = new DeserializingIterableSource(source);
    await deserSource.initialize();

    source.messageIterator = defaultMessageIterator;
    const messageIterator = deserSource.messageIterator({
      topics: new Map([["json_topic", { topic: "json_topic" }]]),
    });

    for (let i = 0; i < 8; ++i) {
      const iterResult = messageIterator.next();
      await expect(iterResult).resolves.toEqual({
        done: false,
        value: {
          type: "message-event",
          msgEvent: {
            receiveTime: { sec: 0, nsec: i * 1e8 },
            message: { foo: "bar", iteration: i },
            sizeInBytes: 36,
            topic: "json_topic",
            schemaName: "some_type",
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

  it("performs message slicing", async () => {
    const source = new TestSource();
    const deserSource = new DeserializingIterableSource(source);
    await deserSource.initialize();

    source.messageIterator = defaultMessageIterator;
    const messageIterator = deserSource.messageIterator({
      topics: new Map([["json_topic", { topic: "json_topic", fields: ["iteration"] }]]),
    });
    const slicedMessageSizeEstimate = estimateObjectSize({ iteration: 1 });

    for (let i = 0; i < 8; ++i) {
      const iterResult = messageIterator.next();
      await expect(iterResult).resolves.toEqual({
        done: false,
        value: {
          type: "message-event",
          msgEvent: {
            receiveTime: { sec: 0, nsec: i * 1e8 },
            message: { iteration: i },
            sizeInBytes: slicedMessageSizeEstimate,
            topic: "json_topic",
            schemaName: "some_type",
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

  it("correctly estimates message sizes for sliced and non-sliced messages", async () => {
    const source = new TestSource();
    const deserSource = new DeserializingIterableSource(source);
    await deserSource.initialize();

    source.messageIterator = defaultMessageIterator;

    const nonslicedMessageIterator = deserSource.messageIterator({
      topics: new Map([["json_topic", { topic: "json_topic" }]]),
    });
    const slicedMessageIterator = deserSource.messageIterator({
      topics: new Map([["json_topic", { topic: "json_topic", fields: ["foo"] }]]),
    });
    const slicedMessageSizeEstimate = estimateObjectSize({ foo: "bar" });

    for (let i = 0; i < 8; ++i) {
      const iterResult = nonslicedMessageIterator.next();
      await expect(iterResult).resolves.toMatchObject({
        done: false,
        value: {
          type: "message-event",
          msgEvent: {
            message: { foo: "bar", iteration: i },
            sizeInBytes: 36,
          },
        },
      });
    }

    for (let i = 0; i < 8; ++i) {
      const iterResult = slicedMessageIterator.next();
      await expect(iterResult).resolves.toMatchObject({
        done: false,
        value: {
          type: "message-event",
          msgEvent: {
            message: { foo: "bar" },
            sizeInBytes: slicedMessageSizeEstimate,
          },
        },
      });
    }

    // Both message iterators should be done since we have no more data to read from the source
    await expect(nonslicedMessageIterator.next()).resolves.toEqual({
      done: true,
    });
    await expect(slicedMessageIterator.next()).resolves.toEqual({
      done: true,
    });
  });

  it("handles deserialization errors in message iteration", async () => {
    const source = new TestSource();
    const deserSource = new DeserializingIterableSource(source);

    const initResult = await deserSource.initialize();
    expect(initResult.problems).toStrictEqual([]);
    await deserSource.initialize();

    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
      for (let i = 0; i < 8; ++i) {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "json_topic",
            receiveTime: { sec: 0, nsec: i * 1e8 },
            // Every second message is invalid.
            message:
              i % 2 === 0
                ? textEncoder.encode("non-valid json")
                : textEncoder.encode(JSON.stringify({ foo: "bar", iteration: i })),
            sizeInBytes: 0,
            schemaName: "some_type",
          },
        };
      }
    };

    const messageIterator = deserSource.messageIterator({
      topics: new Map([["json_topic", { topic: "json_topic" }]]),
    });

    for (let i = 0; i < 8; ++i) {
      const iterResult = messageIterator.next();
      await expect(iterResult).resolves.toMatchObject({
        done: false,
        value: {
          type: i % 2 === 0 ? "problem" : "message-event",
        },
      });
    }
  });

  it("handles deserialization errors for backfill messages", async () => {
    const source = new TestSource();
    const deserSource = new DeserializingIterableSource(source);

    const initResult = await deserSource.initialize();
    expect(initResult.problems).toStrictEqual([]);
    await deserSource.initialize();

    source.getBackfillMessages = async (_args: GetBackfillMessagesArgs) => {
      return new Array(8).fill(1).map((_val, i) => {
        return {
          topic: "json_topic",
          receiveTime: { sec: 0, nsec: i * 1e8 },
          // Every second message is invalid.
          message:
            i % 2 === 0
              ? textEncoder.encode("non-valid json")
              : textEncoder.encode(JSON.stringify({ foo: "bar", iteration: i })),
          sizeInBytes: 0,
          schemaName: "some_type",
        };
      });
    };

    const messages = await deserSource.getBackfillMessages({
      time: { sec: 0, nsec: 0 },
      topics: new Map([["json_topic", { topic: "json_topic" }]]),
    });
    expect(messages.length).toBe(4);
    expect(console.error).toHaveBeenCalledTimes(4);
    (console.error as jest.Mock).mockClear();
  });

  it("does not inflate P-frame sizeInBytes to the first I-frame size for binary video topics", async () => {
    const schemaData = textEncoder.encode("string frame_id\nuint8[] data\n");
    const encodeRos1Msg = (frameId: string, payloadBytes: number): Uint8Array => {
      const frameBytes = textEncoder.encode(frameId);
      const buf = new Uint8Array(4 + frameBytes.byteLength + 4 + payloadBytes);
      const view = new DataView(buf.buffer);
      view.setUint32(0, frameBytes.byteLength, true);
      buf.set(frameBytes, 4);
      view.setUint32(4 + frameBytes.byteLength, payloadBytes, true);
      buf.fill(0xab, 4 + frameBytes.byteLength + 4);
      return buf;
    };

    const iFrameBytes = encodeRos1Msg("cam0", 400_000);
    const pFrameBytes = encodeRos1Msg("cam0", 10_000);

    const videoSource: ISerializedIterableSource = {
      sourceType: "serialized",
      async initialize() {
        return {
          start: { sec: 0, nsec: 0 },
          end: { sec: 1, nsec: 0 },
          topics: [
            {
              name: "/cam0/h264",
              schemaName: "test_msgs/CompressedVideo",
              messageEncoding: "ros1",
              schemaEncoding: "ros1msg",
              schemaData,
            },
          ],
          topicStats: new Map(),
          profile: "ros1",
          problems: [],
          datatypes: new Map(),
          publishersByTopic: new Map(),
        };
      },
      async *messageIterator() {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "/cam0/h264",
            receiveTime: { sec: 0, nsec: 0 },
            message: iFrameBytes,
            sizeInBytes: iFrameBytes.byteLength,
            schemaName: "test_msgs/CompressedVideo",
          },
        };
        yield {
          type: "message-event",
          msgEvent: {
            topic: "/cam0/h264",
            receiveTime: { sec: 0, nsec: 33_000_000 },
            message: pFrameBytes,
            sizeInBytes: pFrameBytes.byteLength,
            schemaName: "test_msgs/CompressedVideo",
          },
        };
      },
      async getBackfillMessages() {
        return [];
      },
    };

    const deserSource = new DeserializingIterableSource(videoSource);
    await deserSource.initialize();

    const received: MessageEvent[] = [];
    for await (const res of deserSource.messageIterator({
      topics: new Map([["/cam0/h264", { topic: "/cam0/h264" }]]),
    })) {
      if (res.type === "message-event") {
        received.push(res.msgEvent);
      }
    }

    expect(received).toHaveLength(2);
    expect(received[0]!.sizeInBytes).toBeGreaterThanOrEqual(400_000);
    expect(received[0]!.sizeInBytes).toBeLessThan(402_000);
    // P-frame must reflect its ~10 KB payload, NOT the 400 KB I-frame size!
    expect(received[1]!.sizeInBytes).toBeGreaterThanOrEqual(10_000);
    expect(received[1]!.sizeInBytes).toBeLessThan(12_000);
  });

  it("accounts dynamic binary payloads accurately in DeserializedSourceWrapper without I-frame inflation", async () => {
    const inner: IIterableSource = {
      async initialize() {
        return {
          start: { sec: 0, nsec: 0 },
          end: { sec: 1, nsec: 0 },
          topics: [{ name: "/cam0", schemaName: "foxglove.CompressedVideo" }],
          topicStats: new Map(),
          profile: undefined,
          problems: [],
          datatypes: new Map(),
          publishersByTopic: new Map(),
        };
      },
      async *messageIterator() {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "/cam0",
            receiveTime: { sec: 0, nsec: 0 },
            message: { frame_id: "cam0", format: "h264", data: new Uint8Array(350_000) },
            sizeInBytes: 350_000,
            schemaName: "foxglove.CompressedVideo",
          },
        };
        yield {
          type: "message-event",
          msgEvent: {
            topic: "/cam0",
            receiveTime: { sec: 0, nsec: 33_000_000 },
            message: { frame_id: "cam0", format: "h264", data: new Uint8Array(8_000) },
            sizeInBytes: 8_000,
            schemaName: "foxglove.CompressedVideo",
          },
        };
      },
      async getBackfillMessages() {
        return [];
      },
    };

    const wrapper = new DeserializedSourceWrapper(inner);
    await wrapper.initialize();

    const received: MessageEvent[] = [];
    for await (const res of wrapper.messageIterator({
      topics: new Map([["/cam0", { topic: "/cam0" }]]),
    })) {
      if (res.type === "message-event") {
        received.push(res.msgEvent);
      }
    }

    expect(received).toHaveLength(2);
    expect(received[0]!.sizeInBytes).toBeGreaterThanOrEqual(350_000);
    expect(received[0]!.sizeInBytes).toBeLessThan(352_000);
    expect(received[1]!.sizeInBytes).toBeGreaterThanOrEqual(8_000);
    expect(received[1]!.sizeInBytes).toBeLessThan(10_000);
  });

  it("preserves Symbol.for('honeybee.nalScanMeta') across DeserializedSourceWrapper and uses preDecoded fast path in DeserializingIterableSource", async () => {
    const nalMeta = {
      nalFlags: 3,
      isKeyframe: true,
      mayNeedRewrite: false,
      isDisposable: false,
      hasConfig: false,
      hasBFrames: false,
      format: "h264" as const,
      byteLength: 4,
    };

    // 1. DeserializedSourceWrapper preserves NAL_SCAN_META_SYMBOL when unsliced and omits when sliced.
    const inner: IIterableSource = {
      async initialize() {
        return {
          start: { sec: 0, nsec: 0 },
          end: { sec: 1, nsec: 0 },
          topics: [{ name: "/cam0", schemaName: "foxglove.CompressedVideo" }],
          topicStats: new Map(),
          profile: undefined,
          problems: [],
          datatypes: new Map(),
          publishersByTopic: new Map(),
        };
      },
      async *messageIterator() {
        const msgEvent: MessageEvent = {
          topic: "/cam0",
          receiveTime: { sec: 0, nsec: 0 },
          message: {
            timestamp: { sec: 0, nsec: 0 },
            frame_id: "cam0",
            format: "h264",
            data: new Uint8Array([1, 2, 3, 4]),
          },
          sizeInBytes: 4,
          schemaName: "foxglove.CompressedVideo",
        };
        attachNalScanMeta(msgEvent, nalMeta);
        yield { type: "message-event", msgEvent };
      },
      async getBackfillMessages() {
        return [];
      },
    };
    const wrapper = new DeserializedSourceWrapper(inner);
    await wrapper.initialize();

    const unsliced: MessageEvent[] = [];
    for await (const res of wrapper.messageIterator({
      topics: new Map([["/cam0", { topic: "/cam0" }]]),
    })) {
      if (res.type === "message-event") {
        unsliced.push(res.msgEvent);
      }
    }
    expect(getNalScanMeta(unsliced[0])).toEqual(nalMeta);

    const sliced: MessageEvent[] = [];
    for await (const res of wrapper.messageIterator({
      topics: new Map([["/cam0", { topic: "/cam0", fields: ["format"] }]]),
    })) {
      if (res.type === "message-event") {
        sliced.push(res.msgEvent);
      }
    }
    expect(getNalScanMeta(sliced[0])).toBeUndefined();

    // 2. DeserializingIterableSource uses preDecoded fast path without calling JSON.parse on valid hint.
    const source = new TestSource();
    const deser = new DeserializingIterableSource(source);
    await deser.initialize();
    const rawBuf = new Uint8Array([0xaa, 0xbb, 0x00, 0x00, 0x01, 0x65]);
    source.messageIterator = async function* () {
      const rawEvent: MessageEvent<Uint8Array> = {
        topic: "json_topic",
        receiveTime: { sec: 1, nsec: 0 },
        message: rawBuf, // NOT valid JSON — proves fast path skipped JSON deserializer!
        sizeInBytes: rawBuf.byteLength,
        schemaName: "foxglove.CompressedVideo",
      };
      attachNalScanMeta(rawEvent, nalMeta);
      attachPreDecodedCompressedVideo(rawEvent, {
        timestamp: { sec: 1, nsec: 0 },
        frame_id: "cam0",
        format: "h264",
        dataOffset: 2,
        dataLength: 4,
      });
      yield { type: "message-event", msgEvent: rawEvent };
    };

    const fastOut: MessageEvent[] = [];
    for await (const res of deser.messageIterator({
      topics: new Map([["json_topic", { topic: "json_topic" }]]),
    })) {
      if (res.type === "message-event") {
        fastOut.push(res.msgEvent);
      }
    }
    expect(fastOut).toHaveLength(1);
    expect(fastOut[0]!.message).toEqual({
      timestamp: { sec: 1, nsec: 0 },
      frame_id: "cam0",
      format: "h264",
      data: new Uint8Array([0x00, 0x00, 0x01, 0x65]),
    });
    expect(getNalScanMeta(fastOut[0])).toEqual(nalMeta);

    // 3. Invalid negative dataLength in preDecoded falls back safely to standard deserialize.
    const validJsonBuf = textEncoder.encode(JSON.stringify({ ok: 1 }));
    source.messageIterator = async function* () {
      const rawEvent: MessageEvent<Uint8Array> = {
        topic: "json_topic",
        receiveTime: { sec: 2, nsec: 0 },
        message: validJsonBuf,
        sizeInBytes: validJsonBuf.byteLength,
        schemaName: "some_type",
      };
      attachPreDecodedCompressedVideo(rawEvent, {
        timestamp: { sec: 2, nsec: 0 },
        frame_id: "cam0",
        format: "h264",
        dataOffset: 0,
        dataLength: -4,
      });
      yield { type: "message-event", msgEvent: rawEvent };
    };
    const fallbackOut: MessageEvent[] = [];
    for await (const res of deser.messageIterator({
      topics: new Map([["json_topic", { topic: "json_topic" }]]),
    })) {
      if (res.type === "message-event") {
        fallbackOut.push(res.msgEvent);
      }
    }
    expect(fallbackOut).toHaveLength(1);
    expect(fallbackOut[0]!.message).toEqual({ ok: 1 });
  });
});
