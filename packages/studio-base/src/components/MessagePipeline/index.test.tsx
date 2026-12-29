/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, render, renderHook } from "@testing-library/react";
import { useContext, useEffect, type PropsWithChildren } from "react";

import MockS3FileServiceContextProvider from "@foxglove/studio-base/context/MockS3FileServiceContextProvider";
import MockUrdfStorageContextProvider from "@foxglove/studio-base/context/MockUrdfStorageContextProvider";
import type { MessageEvent, PlayerStateActiveData } from "@foxglove/studio-base/players/types";

import FakePlayer from "./FakePlayer";
import {
  ContextInternal,
  MessagePipelineProvider,
  useMessagePipeline,
  useMessagePipelineGetter,
  type MessagePipelineContext,
} from "./index";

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

  it("preserves the zero-React-commit fast path across steady synchronized ticks with stable progress", async () => {
    const player = new FakePlayer();
    let capturedStore: React.ContextType<typeof ContextInternal>;
    let consumerRenders = 0;

    const selectProgressRanges = (ctx: MessagePipelineContext) =>
      ctx.playerState.progress.fullyLoadedFractionRanges;

    function ProgressConsumer(): ReactNull {
      const store = useContext(ContextInternal);
      useEffect(() => {
        capturedStore = store;
      }, [store]);
      useMessagePipeline(selectProgressRanges);
      consumerRenders++;
      return ReactNull;
    }

    render(
      <MockS3FileServiceContextProvider>
        <MockUrdfStorageContextProvider>
          <MessagePipelineProvider player={player}>
            <ProgressConsumer />
          </MessagePipelineProvider>
        </MockUrdfStorageContextProvider>
      </MockS3FileServiceContextProvider>,
    );

    const coordinator = capturedStore!.getState().syncCoordinator!;
    coordinator.setAttachedToPlayer("attached");
    const isActiveSpy = jest.spyOn(coordinator, "isActive").mockReturnValue(true);
    const awaitSettledSpy = jest.spyOn(coordinator, "awaitCommitSettled").mockResolvedValue();
    const stableProgress = { fullyLoadedFractionRanges: [{ start: 0, end: 1 }] };

    await act(async () => {
      await player.emit({
        progress: stableProgress,
        activeData: {
          ...activeData,
          isPlaying: true,
          messages: [],
          currentTime: { sec: 1, nsec: 0 },
          presentationCommitId: 1,
        },
      });
    });

    const rendersAfterWarmup = consumerRenders;
    for (let i = 2; i <= 6; i++) {
      await act(async () => {
        await player.emit({
          progress: stableProgress,
          activeData: {
            ...activeData,
            isPlaying: true,
            messages: [],
            currentTime: { sec: 1, nsec: i * 16_000_000 },
            presentationCommitId: i,
          },
        });
      });
    }

    expect(consumerRenders).toBe(rendersAfterWarmup);
    expect(awaitSettledSpy).toHaveBeenCalledTimes(6);

    awaitSettledSpy.mockRestore();
    isActiveSpy.mockRestore();
  });
});
