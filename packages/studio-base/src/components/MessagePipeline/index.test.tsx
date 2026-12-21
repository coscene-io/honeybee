/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";

import MockS3FileServiceContextProvider from "@foxglove/studio-base/context/MockS3FileServiceContextProvider";
import MockUrdfStorageContextProvider from "@foxglove/studio-base/context/MockUrdfStorageContextProvider";
import type { MessageEvent, PlayerStateActiveData } from "@foxglove/studio-base/players/types";

import FakePlayer from "./FakePlayer";
import { MessagePipelineProvider, useMessagePipelineGetter } from "./index";

const TOPIC = "/camera";

const image: MessageEvent = {
  topic: TOPIC,
  receiveTime: { sec: 1, nsec: 0 },
  message: {},
  schemaName: "sensor_msgs/CompressedImage",
  sizeInBytes: 0,
};

const activeData: PlayerStateActiveData = {
  messages: [image],
  totalBytesReceived: 0,
  currentTime: { sec: 1, nsec: 0 },
  startTime: { sec: 0, nsec: 0 },
  endTime: { sec: 2, nsec: 0 },
  isPlaying: false,
  repeatEnabled: false,
  speed: 1,
  lastSeekTime: 0,
  topics: [],
  topicStats: new Map(),
  datatypes: new Map(),
};

/** Lets the debounced subscription update reach the player. */
async function flushSubscriptions() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

async function pausedWithOnePanel() {
  const player = new FakePlayer();
  const { result } = renderHook(() => useMessagePipelineGetter(), {
    wrapper: ({ children }: PropsWithChildren) => (
      <MockS3FileServiceContextProvider>
        <MockUrdfStorageContextProvider>
          <MessagePipelineProvider player={player}>{children}</MessagePipelineProvider>
        </MockUrdfStorageContextProvider>
      </MockS3FileServiceContextProvider>
    ),
  });
  act(() => {
    result.current().setSubscriptions("old", [{ topic: TOPIC }]);
  });
  await flushSubscriptions();
  await act(async () => {
    await player.emit({ activeData });
  });
  expect(result.current().messageEventsBySubscriberId.get("old")).toEqual([image]);
  return { player, pipeline: result.current };
}

describe("MessagePipelineProvider", () => {
  it("hands the last message to a panel that replaces the topic's only subscriber while paused", async () => {
    const { player, pipeline } = await pausedWithOnePanel();
    const setSubscriptions = jest.spyOn(player, "setSubscriptions");
    act(() => {
      pipeline().setSubscriptions("old", []);
      pipeline().setSubscriptions("new", [{ topic: TOPIC }]);
    });
    // The player sees no topic change, so it will not backfill: this is the panel's only chance.
    expect(pipeline().messageEventsBySubscriberId.get("new")).toEqual([image]);
    await flushSubscriptions();
    expect(setSubscriptions.mock.calls.map(([subs]) => subs.map(({ topic }) => topic))).toEqual([
      [TOPIC],
    ]);
  });

  it.each(["pending", "empty", "other", "camera"])(
    "only hands off messages from the new seek (%s backfill)",
    async (backfill) => {
      const { player, pipeline } = await pausedWithOnePanel();
      const currentTime = { sec: 0, nsec: 0 };
      const frame = {
        ...image,
        topic: backfill === "other" ? "/other" : TOPIC,
        receiveTime: currentTime,
      };
      await act(async () => {
        await player.emit({
          activeData: {
            ...activeData,
            currentTime,
            lastSeekTime: backfill === "pending" ? 0 : 1,
            acceptedSeek:
              backfill === "pending"
                ? { sequence: 1, started: 0, target: currentTime, backfillPending: true }
                : undefined,
            messages: backfill === "empty" || backfill === "pending" ? [] : [frame],
          },
        });
      });
      act(() => {
        pipeline().setSubscriptions("old", []);
        pipeline().setSubscriptions("new", [{ topic: TOPIC }]);
      });
      expect(pipeline().messageEventsBySubscriberId.get("new")).toEqual(
        backfill === "camera" ? [frame] : undefined,
      );
    },
  );

  it("does not replay a message from before the player dropped the topic", async () => {
    const { player, pipeline } = await pausedWithOnePanel();
    act(() => {
      pipeline().setSubscriptions("old", []);
    });
    await flushSubscriptions();
    expect(player.subscriptions).toEqual([]);
    act(() => {
      pipeline().setSubscriptions("new", [{ topic: TOPIC }]);
    });
    expect(pipeline().messageEventsBySubscriberId.get("new")).toBeUndefined();
  });
});
