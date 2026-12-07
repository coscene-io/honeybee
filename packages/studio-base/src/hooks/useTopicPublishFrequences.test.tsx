/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { renderHook } from "@testing-library/react";

import MockMessagePipelineProvider from "@foxglove/studio-base/components/MessagePipeline/MockMessagePipelineProvider";
import { useTopicPublishFrequencies } from "@foxglove/studio-base/hooks/useTopicPublishFrequences";
import { PlayerCapabilities, PlayerState } from "@foxglove/studio-base/players/types";

describe("useTopicPublishFrequencies", () => {
  it("calculates frequences for a static source", () => {
    const activeData: Partial<PlayerState["activeData"]> = {
      currentTime: { sec: 2, nsec: 0 },
      endTime: { sec: 10, nsec: 0 },
      startTime: { sec: 0, nsec: 0 },
      topicStats: new Map([
        [
          "topic_a",
          {
            numMessages: 10,
            firstMessageTime: { sec: 1, nsec: 0 },
            lastMessageTime: { sec: 5, nsec: 0 },
          },
        ],
        [
          "topic_b",
          {
            numMessages: 20,
            firstMessageTime: { sec: 2, nsec: 0 },
            lastMessageTime: { sec: 7, nsec: 0 },
          },
        ],
      ]),
    };

    const { result } = renderHook(useTopicPublishFrequencies, {
      wrapper: ({ children }) => (
        <MockMessagePipelineProvider
          activeData={activeData}
          capabilities={[PlayerCapabilities.playbackControl]}
        >
          {children}
        </MockMessagePipelineProvider>
      ),
    });

    expect(result.current).toStrictEqual({ topic_a: 2.25, topic_b: 3.8 });
  });

  it("updates frequences for a live source", () => {
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(1_000);

    try {
      let activeData: Partial<PlayerState["activeData"]> = {
        currentTime: { sec: 2, nsec: 0 },
        endTime: { sec: 10, nsec: 0 },
        startTime: { sec: 0, nsec: 0 },
        topicStats: new Map([
          ["topic_a", { numMessages: 10 }],
          ["topic_b", { numMessages: 20 }],
        ]),
      };

      const { result, rerender } = renderHook(useTopicPublishFrequencies, {
        wrapper: ({ children }) => (
          <MockMessagePipelineProvider activeData={activeData}>
            {children}
          </MockMessagePipelineProvider>
        ),
      });

      expect(result.current).toStrictEqual({});

      nowSpy.mockReturnValue(2_000);
      activeData = {
        currentTime: { sec: 3, nsec: 0 },
        endTime: { sec: 10, nsec: 0 },
        startTime: { sec: 0, nsec: 0 },
        topicStats: new Map([
          ["topic_a", { numMessages: 20 }],
          ["topic_b", { numMessages: 40 }],
        ]),
      };
      rerender();

      expect(result.current).toStrictEqual({ topic_a: 10, topic_b: 20 });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("keeps referential stability and avoids re-renders when currentTime ticks on a static source", () => {
    const sharedStats = new Map([
      [
        "topic_a",
        {
          numMessages: 10,
          firstMessageTime: { sec: 1, nsec: 0 },
          lastMessageTime: { sec: 5, nsec: 0 },
        },
      ],
    ]);
    const capabilities = [PlayerCapabilities.playbackControl];
    const startTime = { sec: 0, nsec: 0 };
    const endTime = { sec: 10, nsec: 0 };
    let currentTime = { sec: 2, nsec: 0 };
    let renderCount = 0;

    const { result, rerender } = renderHook(
      () => {
        renderCount++;
        return useTopicPublishFrequencies();
      },
      {
        wrapper: ({ children }) => (
          <MockMessagePipelineProvider
            activeData={{ currentTime, startTime, endTime, topicStats: sharedStats }}
            capabilities={capabilities}
          >
            {children}
          </MockMessagePipelineProvider>
        ),
      },
    );

    const firstFrequencies = result.current;
    expect(firstFrequencies).toStrictEqual({ topic_a: 2.25 });
    const rendersAfterMount = renderCount;

    currentTime = { sec: 3, nsec: 0 };
    rerender();
    currentTime = { sec: 4, nsec: 0 };
    rerender();

    // Wrapper rerenders re-invoke the hook, but the returned map identity never churns
    // and MessagePipeline store updates from currentTime alone trigger 0 extra store renders.
    expect(result.current).toBe(firstFrequencies);
    expect(renderCount - rendersAfterMount).toBe(2);
  });

  it("throttles live source recomputation to 1 Hz", () => {
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(1_000);

    try {
      let activeData: Partial<PlayerState["activeData"]> = {
        currentTime: { sec: 2, nsec: 0 },
        endTime: { sec: 10, nsec: 0 },
        startTime: { sec: 0, nsec: 0 },
        topicStats: new Map([["topic_a", { numMessages: 10 }]]),
      };

      const { result, rerender } = renderHook(useTopicPublishFrequencies, {
        wrapper: ({ children }) => (
          <MockMessagePipelineProvider activeData={activeData}>
            {children}
          </MockMessagePipelineProvider>
        ),
      });

      const initialResult = result.current;
      expect(initialResult).toStrictEqual({});

      // Within the 1s throttle window, returns the previous reference without recomputing.
      nowSpy.mockReturnValue(1_500);
      activeData = {
        currentTime: { sec: 2, nsec: 500_000_000 },
        endTime: { sec: 10, nsec: 0 },
        startTime: { sec: 0, nsec: 0 },
        topicStats: new Map([["topic_a", { numMessages: 15 }]]),
      };
      rerender();
      expect(result.current).toBe(initialResult);

      // Once >= 1000ms has elapsed, recomputes live frequencies.
      nowSpy.mockReturnValue(2_000);
      activeData = {
        currentTime: { sec: 3, nsec: 0 },
        endTime: { sec: 10, nsec: 0 },
        startTime: { sec: 0, nsec: 0 },
        topicStats: new Map([["topic_a", { numMessages: 20 }]]),
      };
      rerender();
      expect(result.current).toStrictEqual({ topic_a: 10 });
    } finally {
      nowSpy.mockRestore();
    }
  });
});
