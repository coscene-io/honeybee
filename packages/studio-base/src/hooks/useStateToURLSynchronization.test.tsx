/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/
//
// This file incorporates work covered by the following copyright and
// permission notice:
//
//   Copyright 2019-2021 Cruise LLC
//
//   This source code is licensed under the Apache License, Version 2.0,
//   found at http://www.apache.org/licenses/LICENSE-2.0
//   You may not use this file except in compliance with the License.

import { act, renderHook } from "@testing-library/react";
import { ReactNode } from "react";

import {
  useMessagePipeline,
  useMessagePipelineGetter,
  useMessagePipelineSubscribe,
} from "@foxglove/studio-base/components/MessagePipeline";
import { useStateToURLSynchronization } from "@foxglove/studio-base/hooks/useStateToURLSynchronization";
import { useSyncTimeFromUrl } from "@foxglove/studio-base/hooks/useSyncTimeFromUrl";
import { PlayerPresence } from "@foxglove/studio-base/players/types";
import EventsProvider from "@foxglove/studio-base/providers/EventsProvider";
import { parseAppURLState } from "@foxglove/studio-base/util/appURLState";
import * as browserSession from "@foxglove/studio-base/util/browserSession";

jest.mock("@foxglove/studio-base/util/browserSession", () => ({
  ...jest.requireActual("@foxglove/studio-base/util/browserSession"),
  getBrowserSession: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/CurrentLayoutContext");
jest.mock("@foxglove/studio-base/components/MessagePipeline");

function setupMockPipeline(getState: () => unknown): {
  emit: () => void;
} {
  const listeners = new Set<(ctx: unknown) => void>();
  (useMessagePipeline as jest.Mock).mockImplementation((selector) => selector(getState()));
  (useMessagePipelineGetter as jest.Mock).mockReturnValue(getState);
  (useMessagePipelineSubscribe as jest.Mock).mockReturnValue((listener: (ctx: unknown) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  return {
    emit() {
      const state = getState();
      for (const listener of listeners) {
        listener(state);
      }
    },
  };
}

describe("useStateToURLSynchronization", () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    { capabilities: [], presence: PlayerPresence.NOT_PRESENT },
    { capabilities: [], presence: PlayerPresence.INITIALIZING },
    { capabilities: [], presence: PlayerPresence.BUFFERING },
    { capabilities: [], presence: PlayerPresence.RECONNECTING },
    { capabilities: [], presence: PlayerPresence.ERROR },
    { capabilities: ["playbackControl"], presence: PlayerPresence.INITIALIZING },
  ])("preserves a launch seek while the player is not ready (%j)", ({ capabilities, presence }) => {
    const originalUrl =
      "http://localhost/viz?ds=coscene-data-platform&ds.key=record&layoutId=layout&time=2025-04-07T02%3A08%3A22.721000000Z#detail";
    window.history.replaceState(undefined, "", originalUrl);
    setupMockPipeline(() => ({
      playerState: { activeData: undefined, capabilities, presence },
    }));
    renderHook(useStateToURLSynchronization, {
      wrapper: ({ children }) => <EventsProvider>{children}</EventsProvider>,
    });
    expect(window.location.href).toBe(originalUrl);
  });

  it("clears the recording time only when its replacement is ready and cannot seek", () => {
    const originalUrl =
      "http://localhost/viz?ds=coscene-websocket&ds.key=live&time=2025-04-07T02%3A08%3A22.721000000Z#detail";
    window.history.replaceState(undefined, "", originalUrl);
    let presence = PlayerPresence.INITIALIZING;
    setupMockPipeline(() => ({ playerState: { capabilities: [], presence } }));
    const { rerender } = renderHook(useStateToURLSynchronization);
    expect(window.location.href).toBe(originalUrl);
    presence = PlayerPresence.PRESENT;
    rerender();
    const expected = new URL(originalUrl);
    expected.searchParams.delete("time");
    expect(window.location.href).toBe(expected.href);
  });

  it("does not apply a discarded live-source seek to a later recording", () => {
    window.history.replaceState(undefined, "", "http://localhost/viz?time=1970-01-01T00:00:01Z");
    const state: { seekPlayback?: jest.Mock } = {};
    setupMockPipeline(() => ({
      playerState: {
        presence: PlayerPresence.PRESENT,
        capabilities: state.seekPlayback == undefined ? [] : ["playbackControl"],
      },
      seekPlayback: state.seekPlayback,
    }));
    const { rerender } = renderHook(() => {
      useSyncTimeFromUrl({ time: { sec: 1, nsec: 0 } });
      useStateToURLSynchronization();
    });
    expect(new URL(window.location.href).searchParams.has("time")).toBe(false);
    state.seekPlayback = jest.fn();
    rerender();
    expect(state.seekPlayback).not.toHaveBeenCalled();
  });

  it("applies the launch seek once when an initializing recording becomes ready", () => {
    const seekPlayback = jest.fn();
    let presence = PlayerPresence.INITIALIZING;
    setupMockPipeline(() => ({
      playerState: {
        presence,
        capabilities: presence === PlayerPresence.PRESENT ? ["playbackControl"] : [],
      },
      seekPlayback: presence === PlayerPresence.PRESENT ? seekPlayback : undefined,
    }));
    const target = { time: { sec: 1, nsec: 0 } };
    const { rerender } = renderHook(() => {
      useSyncTimeFromUrl(target);
    });
    expect(seekPlayback).not.toHaveBeenCalled();
    presence = PlayerPresence.PRESENT;
    rerender();
    expect(seekPlayback).toHaveBeenCalledTimes(1);
    expect(seekPlayback).toHaveBeenCalledWith(target.time);
    rerender();
    expect(seekPlayback).toHaveBeenCalledTimes(1);
  });

  it("updates the url with a stable source time", () => {
    window.history.replaceState(undefined, "", "http://localhost/");
    const spy = jest.spyOn(window.history, "replaceState");

    setupMockPipeline(() => ({
      playerState: {
        activeData: {
          currentTime: { sec: 1, nsec: 1 },
        },
        capabilities: ["playbackControl"],
        urlState: {
          sourceId: "test-source",
          parameters: { a: "one", b: "two" },
        },
      },
    }));

    const wrapper = ({ children }: { children: ReactNode }) => (
      <EventsProvider>{children}</EventsProvider>
    );

    renderHook(useStateToURLSynchronization, { wrapper });

    expect(spy).toHaveBeenCalledWith(
      undefined,
      "",
      "http://localhost/?time=1970-01-01T00%3A00%3A01.000000001Z",
    );
  });

  it("debounces subscribed currentTime updates at 500ms with maxWait without re-rendering", () => {
    jest.useFakeTimers();
    window.history.replaceState(undefined, "", "http://localhost/");
    let currentTime = { sec: 1, nsec: 0 };
    const pipeline = setupMockPipeline(() => ({
      playerState: {
        activeData: { currentTime },
        capabilities: ["playbackControl"],
        presence: PlayerPresence.PRESENT,
      },
    }));

    let renderCount = 0;
    const { unmount } = renderHook(() => {
      renderCount += 1;
      useStateToURLSynchronization();
    });

    expect(renderCount).toBe(1);
    expect(parseAppURLState(new URL(window.location.href))?.time).toEqual({ sec: 1, nsec: 0 });

    // Continuous ticks every 200ms should flush at 500ms via maxWait without causing re-renders.
    currentTime = { sec: 2, nsec: 0 };
    pipeline.emit();
    jest.advanceTimersByTime(200);
    currentTime = { sec: 3, nsec: 0 };
    pipeline.emit();
    jest.advanceTimersByTime(200);
    currentTime = { sec: 4, nsec: 0 };
    pipeline.emit();
    expect(parseAppURLState(new URL(window.location.href))?.time).toEqual({ sec: 1, nsec: 0 });

    jest.advanceTimersByTime(100);
    expect(parseAppURLState(new URL(window.location.href))?.time).toEqual({ sec: 4, nsec: 0 });
    expect(renderCount).toBe(1);

    // Trailing debounce after a single tick flushes after 500ms.
    currentTime = { sec: 5, nsec: 0 };
    pipeline.emit();
    jest.advanceTimersByTime(499);
    expect(parseAppURLState(new URL(window.location.href))?.time).toEqual({ sec: 4, nsec: 0 });
    jest.advanceTimersByTime(1);
    expect(parseAppURLState(new URL(window.location.href))?.time).toEqual({ sec: 5, nsec: 0 });
    expect(renderCount).toBe(1);

    // Unmount cancels pending updates.
    currentTime = { sec: 6, nsec: 0 };
    pipeline.emit();
    unmount();
    jest.advanceTimersByTime(500);
    expect(parseAppURLState(new URL(window.location.href))?.time).toEqual({ sec: 5, nsec: 0 });
  });

  it("preserves pending 500ms debounce and avoids redundant history.replaceState on PRESENT <-> BUFFERING transitions", () => {
    jest.useFakeTimers();
    window.history.replaceState(undefined, "", "http://localhost/");
    let currentTime: { sec: number; nsec: number } | undefined = { sec: 1, nsec: 0 };
    let presence = PlayerPresence.PRESENT;
    const pipeline = setupMockPipeline(() => ({
      playerState: {
        activeData: currentTime == undefined ? undefined : { currentTime },
        capabilities: ["playbackControl"],
        presence,
      },
    }));

    const replaceStateSpy = jest.spyOn(window.history, "replaceState");
    const { rerender } = renderHook(useStateToURLSynchronization);
    expect(replaceStateSpy).toHaveBeenCalledTimes(1);
    replaceStateSpy.mockClear();

    // Flipping PRESENT -> BUFFERING -> PRESENT when currentTime has not changed should not spam replaceState.
    presence = PlayerPresence.BUFFERING;
    rerender();
    presence = PlayerPresence.PRESENT;
    rerender();
    expect(replaceStateSpy).not.toHaveBeenCalled();

    // Flipping PRESENT -> BUFFERING -> PRESENT while a 500ms debounce is pending must preserve the timer.
    currentTime = { sec: 2, nsec: 0 };
    pipeline.emit();
    jest.advanceTimersByTime(200);
    presence = PlayerPresence.BUFFERING;
    rerender();
    jest.advanceTimersByTime(100);
    presence = PlayerPresence.PRESENT;
    rerender();
    expect(replaceStateSpy).not.toHaveBeenCalled();
    expect(parseAppURLState(new URL(window.location.href))?.time).toEqual({ sec: 1, nsec: 0 });

    jest.advanceTimersByTime(200);
    expect(replaceStateSpy).toHaveBeenCalledTimes(1);
    expect(parseAppURLState(new URL(window.location.href))?.time).toEqual({ sec: 2, nsec: 0 });

    // Dropping currentTime to undefined while canSeek stays true clears lastSyncedTime so the next
    // defined timestamp syncs immediately.
    replaceStateSpy.mockClear();
    currentTime = undefined;
    pipeline.emit();
    currentTime = { sec: 10, nsec: 0 };
    pipeline.emit();
    expect(replaceStateSpy).toHaveBeenCalledTimes(1);
    expect(parseAppURLState(new URL(window.location.href))?.time).toEqual({ sec: 10, nsec: 0 });
  });
});

it("captures the latest position on a session boundary and does not erase it during teardown", () => {
  localStorage.setItem("coScene_org_jwt", "Bearer initial");
  const session = new browserSession.BrowserSession();
  jest.mocked(browserSession.getBrowserSession).mockReturnValue(session);
  window.history.replaceState(undefined, "", "/viz?ds.key=record&layoutId=layout#panel");
  let currentTime = { sec: 1, nsec: 0 };
  let capabilities = ["playbackControl"];
  setupMockPipeline(() => ({
    playerState: { activeData: { currentTime }, capabilities, presence: PlayerPresence.PRESENT },
  }));
  const { rerender } = renderHook(useStateToURLSynchronization);
  currentTime = { sec: 5, nsec: 123 };
  rerender();
  act(() => {
    localStorage.setItem("coScene_org_jwt", "Bearer replacement");
    session.reconcile();
  });
  capabilities = [];
  rerender();
  expect(parseAppURLState(new URL(window.location.href))?.time).toEqual(currentTime);
  expect(window.location.hash).toBe("#panel");
  expect(new URL(window.location.href).searchParams.get("ds.key")).toBe("record");
  localStorage.removeItem("coScene_org_jwt");
});
