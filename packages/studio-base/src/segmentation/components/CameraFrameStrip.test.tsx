/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { ThemeProvider } from "@mui/material/styles";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";

import { fromNanoSec, toNanoSec } from "@foxglove/rostime";
import type { SubscribeMessageRange } from "@foxglove/studio-base/players/types";
import { createMuiTheme } from "@foxglove/theme";

import { CameraFrameStrip, preloadCameraStrip } from "./CameraFrameStrip";
import { frameInstanceKey } from "../service";
import {
  createSourceFrameLoader,
  createSourceFrameLoaders,
  SOURCE_FRAME_WINDOW_NS,
} from "../sourceFrames";
import { render, testHost, installSegmentationTestHost } from "../testing/host";
import { allowSlowRunner } from "../testing/slowRunner";
import type { SegmentationDocument, SegmentationFrame } from "../types";

allowSlowRunner();

installSegmentationTestHost();

const theme = createMuiTheme("light", "en");
const BASE = 1_774_926_583_567_900_570n;

function headFrames(count: number): SegmentationFrame[] {
  return Array.from({ length: count }, (_, index) => {
    const at = BASE + BigInt(index) * 33_197_332n + (index % 3 === 0 ? 2_000_000n : 0n);
    return {
      id: `head:${at}`,
      videoId: "head",
      index: 0,
      timestampSec: 0,
      logTimeNs: at.toString(),
      imageUrl: "",
    };
  });
}

function documentWith(frames: SegmentationFrame[], annotated: string[]): SegmentationDocument {
  return {
    frames,
    videos: [],
    annotationSummaries: Object.fromEntries(
      annotated.map((id) => [
        frameInstanceKey(id, "instance-1"),
        { polygonCount: 1, pointCount: 6 },
      ]),
    ),
  } as unknown as SegmentationDocument;
}

describe("CameraFrameStrip", () => {
  afterEach(() => {
    cleanup();
    testHost().session.setState({ seek: undefined });
  });

  it("seeks the clock to a cell's exact log time and marks unread frames", () => {
    const frames = headFrames(60);
    const seek = jest.fn();
    testHost().session.setState({ seek });
    const readUpTo = BigInt(frames[35]!.logTimeNs);
    const ensurePreceding = jest.fn(async () => {});
    const ensureFollowing = jest.fn(async () => {});
    testHost().sourceFrames.register({
      videoId: "head",
      ensureRange: async () => {},
      ensurePreceding,
      ensureFollowing,
      isLoaded: (_from, to) => to <= readUpTo,
      subscribe: () => () => {},
      dispose: () => {},
    });
    render(
      <ThemeProvider theme={theme}>
        <CameraFrameStrip
          document={documentWith(frames, [frames[30]!.id, frames[33]!.id])}
          instanceId="instance-1"
          sourceFrames={testHost().sourceFrames}
          frameId={frames[30]!.id}
          camera="front"
          color="#f00"
          disabled={false}
        />
      </ThemeProvider>,
    );
    const group = screen.getByRole("group", { name: "front, 20 frames on each side" });
    const cells = group.querySelectorAll("button");
    expect(cells).toHaveLength(41);
    expect(ensurePreceding).toHaveBeenCalledWith(BigInt(frames[30]!.logTimeNs), 20, {
      signal: expect.any(AbortSignal),
      maxWindows: 2,
    });
    expect(ensureFollowing).toHaveBeenCalledWith(BigInt(frames[30]!.logTimeNs), 20, {
      signal: expect.any(AbortSignal),
      maxWindows: 2,
    });
    expect(cells[23]!.dataset.state).toBe("annotated");
    expect(cells[26]!.dataset.state).toBe("unloaded");
    expect(cells[26]!.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "front +3 frames: annotated" }));
    expect(seek).toHaveBeenCalledWith(BigInt(frames[33]!.logTimeNs));
  });

  it("is hidden when the instance never appears near the shown frame", () => {
    const frames = headFrames(10);
    render(
      <ThemeProvider theme={theme}>
        <CameraFrameStrip
          document={documentWith(frames, [])}
          instanceId="instance-1"
          sourceFrames={testHost().sourceFrames}
          frameId={frames[5]!.id}
          camera="front"
          color="#f00"
          disabled={false}
        />
      </ThemeProvider>,
    );
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("marks cells as read when a loader finishes a window that adds no frames", () => {
    const frames = headFrames(10);
    let readUpTo = BigInt(frames[5]!.logTimeNs);
    let finishRead = () => {};
    testHost().sourceFrames.register({
      videoId: "head",
      ensureRange: async () => {},
      ensurePreceding: async () => {},
      ensureFollowing: async () => {},
      isLoaded: (_from, to) => to <= readUpTo,
      subscribe: (listener) => {
        finishRead = listener;
        return () => {};
      },
      dispose: () => {},
    });
    render(
      <ThemeProvider theme={theme}>
        <CameraFrameStrip
          document={documentWith(frames, [frames[5]!.id])}
          instanceId="instance-1"
          sourceFrames={testHost().sourceFrames}
          frameId={frames[5]!.id}
          camera="front"
          color="#f00"
          disabled={false}
        />
      </ThemeProvider>,
    );
    const cells = screen
      .getByRole("group", { name: "front, 20 frames on each side" })
      .querySelectorAll("button");
    expect(cells[22]!.dataset.state).toBe("unloaded");
    act(() => {
      readUpTo = BigInt(frames[9]!.logTimeNs);
      finishRead();
    });
    expect(cells[22]!.dataset.state).toBe("empty");
  });
});

describe("preloadCameraStrip", () => {
  it("reads a bounded span around a sparse camera's frame and stops when aborted", async () => {
    // Five minutes long; the camera has frames only in its first second.
    const frames = headFrames(10);
    const endNs = BASE + 300n * 1_000_000_000n;
    const reads: { startNs: bigint; open: boolean }[] = [];
    const subscribe: SubscribeMessageRange = (args) => {
      const startNs = toNanoSec(args.timeRange!.start);
      const endRead = toNanoSec(args.timeRange!.end);
      const read = { startNs, open: true };
      reads.push(read);
      void args.onNewRangeIterator(
        (async function* () {
          yield frames
            .map((frame) => BigInt(frame.logTimeNs))
            .filter((at) => at >= startNs && at <= endRead)
            .map((at) => ({
              topic: "/head",
              receiveTime: fromNanoSec(at),
              message: { timestamp: fromNanoSec(at) },
              schemaName: "foxglove.CompressedVideo",
              sizeInBytes: 0,
            }));
        })(),
      );
      return () => {
        read.open = false;
      };
    };
    const loader = createSourceFrameLoader({
      subscribeMessageRange: subscribe,
      topic: "/head",
      videoId: "head",
      startNs: BASE,
      endNs,
      register: () => {},
    });
    const loaders = createSourceFrameLoaders();
    loaders.register(loader);
    const controller = new AbortController();
    preloadCameraStrip(documentWith(frames, []), frames[0]!.id, loaders, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const windows = new Set(reads.map((read) => (read.startNs - BASE) / SOURCE_FRAME_WINDOW_NS));
    expect([...windows].sort()).toEqual([0n, 1n]);
    controller.abort();
    expect(reads.filter((read) => read.open)).toEqual([]);
    loader.dispose();
  });
});
