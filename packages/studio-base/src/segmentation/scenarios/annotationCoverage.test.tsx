/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, within } from "@testing-library/react";

import {
  annotationCoverage,
  annotationJumpTarget,
  type RecordTimeline,
} from "../annotationCoverage";
import { SegmentationTree } from "../components/SegmentationTree/SegmentationTree";
import { truncateToMicros } from "../frameTime";
import { summarizeObservation } from "../maskGeometry";
import { createSegmentationStore } from "../store";
import { fixture } from "./fixtures/canvas";
import { installSegmentationTestHost, render, testHost } from "../testing/host";
import { createMockSegmentationService } from "../testing/mockService";

installSegmentationTestHost();

/** 20 listed frames in a 100 s recording; the server also knows times far from them. */
function farDocument() {
  const document = fixture();
  document.videos[0]!.durationSec = 100;
  return document;
}

const startMicros = (document: ReturnType<typeof fixture>) =>
  truncateToMicros(document.frames[0]!.logTimeNs) -
  BigInt(Math.round(document.frames[0]!.timestampSec * 1e6));

function timelineOf(
  document: ReturnType<typeof fixture>,
  instanceId: string,
  seconds: readonly number[],
): RecordTimeline {
  const start = startMicros(document);
  const spans = seconds.map((sec) => {
    const micros = start + BigInt(sec * 1e6);
    return { fromMicros: micros, toMicros: micros };
  });
  return {
    startNs: start * 1000n,
    byVideo: new Map([[document.videos[0]!.id, new Map([[instanceId, spans]])]]),
  };
}

describe("annotation coverage", () => {
  it("counts annotated frames of the whole recording, with local edits on listed frames", () => {
    const document = farDocument();
    const videoId = document.videos[0]!.id;
    document.annotationSummaries = {};
    // 0 s is a listed frame where the instance was deleted locally; the others are not listed.
    const timeline = timelineOf(document, "instance-1", [0, 50, 51, 90]);
    const coverage = annotationCoverage(document, timeline, videoId, "instance-1");
    expect(coverage.frameCount).toBe(3);
    // Neighbouring cells are drawn as one stretch.
    expect(coverage.runs).toHaveLength(2);
    expect(coverage.runs[0]!.from).toBeCloseTo(0.5);
    expect(annotationCoverage(document, timeline, videoId, "instance-2").times).toEqual([]);
  });

  it("finds where the annotation starts and ends, and the edge before or after the clock", () => {
    const document = farDocument();
    const videoId = document.videos[0]!.id;
    document.annotationSummaries = {};
    // Two stretches: 20-21 s and 60 s, far enough apart to be separate on the bar.
    const timeline = timelineOf(document, "instance-1", [20, 20.5, 21, 60]);
    const coverage = annotationCoverage(document, timeline, videoId, "instance-1");
    expect(coverage.segments).toHaveLength(2);
    const start = startMicros(document);
    const ns = (sec: number) => (start + BigInt(Math.round(sec * 1e6))) * 1000n;
    const jump = (kind: "start" | "end" | "previous" | "next", clockSec?: number) => {
      const target = annotationJumpTarget(
        coverage,
        kind,
        clockSec == undefined ? undefined : ns(clockSec),
      );
      return target == undefined ? undefined : Number(truncateToMicros(target) - start) / 1e6;
    };
    expect(jump("start")).toBe(20);
    expect(jump("end")).toBe(60);
    expect(jump("next", 0)).toBe(20);
    // From the edge it was just sent to, the next jump moves on.
    expect(annotationJumpTarget(coverage, "next", ns(20) + 999n)).toBe(
      (start + 21_000_000n) * 1000n + 999n,
    );
    expect(jump("next", 20.5)).toBe(21);
    expect(jump("next", 30)).toBe(60);
    expect(jump("next", 60)).toBeUndefined();
    expect(jump("previous", 30)).toBe(21);
    expect(jump("previous", 21)).toBe(20);
    expect(jump("previous", 20)).toBeUndefined();
    expect(jump("next")).toBeUndefined();
    expect(
      annotationJumpTarget(
        annotationCoverage(document, timeline, videoId, "instance-2"),
        "start",
        undefined,
      ),
    ).toBeUndefined();
  });

  it("does not guess a frame count when the server merged frames into spans", () => {
    const document = farDocument();
    const videoId = document.videos[0]!.id;
    const start = startMicros(document);
    const timeline: RecordTimeline = {
      startNs: start * 1000n,
      byVideo: new Map([
        [
          videoId,
          new Map([
            ["instance-1", [{ fromMicros: start + 50_000_000n, toMicros: start + 75_000_000n }]],
          ]),
        ],
      ]),
    };
    document.annotationSummaries = {};
    const coverage = annotationCoverage(document, timeline, videoId, "instance-1");
    expect(coverage.frameCount).toBeUndefined();
    expect(coverage.runs).toHaveLength(1);
    expect(coverage.runs[0]!.to - coverage.runs[0]!.from).toBeGreaterThan(0.24);
  });

  it("lists them in the tree far from the current frame and seeks to the nearest on click", async () => {
    const document = farDocument();
    document.annotations = {};
    document.annotationSummaries = {};
    const store = createSegmentationStore(
      createMockSegmentationService({ document, controls: { delayMs: 0 } }),
    );
    await store.getState().initialize();
    const seek = jest.fn();
    testHost().session.setState({ seek });
    let timeline = timelineOf(document, "instance-1", [50, 90]);
    let notify = () => {};
    const timelineSource = {
      recordTimeline: () => timeline,
      subscribeTimeline: (listener: () => void) => {
        notify = listener;
        return () => {};
      },
    };
    render(<SegmentationTree store={store} timelineSource={timelineSource} />);
    const row = screen.getByTestId(/^coverage-instance-1-/);
    expect(within(row).getByText("2 frames")).toBeTruthy();
    const bar = within(row).getByRole("button", { name: /annotated frames/ });
    jest.spyOn(bar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 7));
    fireEvent.click(bar, { clientX: 85, detail: 1 });
    expect(truncateToMicros(seek.mock.calls[0]![0] as bigint)).toBe(
      startMicros(document) + 90_000_000n,
    );
    // After a save the timeline is read again.
    act(() => {
      timeline = timelineOf(document, "instance-1", [50, 70, 90]);
      notify();
    });
    expect(within(screen.getByTestId(/^coverage-instance-1-/)).getByText("3 frames")).toBeTruthy();
    store.getState().dispose();
  });

  it("jumps from the buttons of a row to the start, the end and the edges around the clock", async () => {
    const document = farDocument();
    document.annotations = {};
    document.annotationSummaries = {};
    const store = createSegmentationStore(
      createMockSegmentationService({ document, controls: { delayMs: 0 } }),
    );
    await store.getState().initialize();
    const seek = jest.fn();
    const start = startMicros(document);
    testHost().session.setState({
      seek,
      playback: () => ({
        clockNs: (start + 50_000_000n) * 1000n,
        lastSeekTime: 0,
        isPlaying: false,
      }),
    });
    const timeline = timelineOf(document, "instance-1", [20, 50, 90]);
    render(
      <SegmentationTree
        store={store}
        timelineSource={{ recordTimeline: () => timeline, subscribeTimeline: () => () => {} }}
      />,
    );
    const row = screen.getByTestId(/^coverage-instance-1-/);
    const seekedSec = () =>
      Number(truncateToMicros(seek.mock.calls.at(-1)![0] as bigint) - start) / 1e6;
    fireEvent.click(within(row).getByRole("button", { name: /annotation starts/ }));
    expect(seekedSec()).toBe(20);
    fireEvent.click(within(row).getByRole("button", { name: /annotation ends/ }));
    expect(seekedSec()).toBe(90);
    fireEvent.click(within(row).getByRole("button", { name: /previous/ }));
    expect(seekedSec()).toBe(20);
    fireEvent.click(within(row).getByRole("button", { name: /next/ }));
    expect(seekedSec()).toBe(90);
    store.getState().dispose();
  });

  it("lists a frame annotated but not submitted after the clock moved far away", async () => {
    const document = farDocument();
    const { annotations } = document;
    const [key, drawn] = Object.entries(annotations).find(
      ([, item]) => item.instanceId === "instance-1",
    )!;
    document.annotations = { [key]: drawn };
    document.annotationSummaries = { [key]: summarizeObservation(drawn) };
    const store = createSegmentationStore(
      createMockSegmentationService({ document, controls: { delayMs: 0 } }),
    );
    await store.getState().initialize();
    const timeline = timelineOf(document, "instance-1", []);
    render(
      <SegmentationTree
        store={store}
        timelineSource={{ recordTimeline: () => timeline, subscribeTimeline: () => () => {} }}
      />,
    );
    expect(within(screen.getByTestId(/^coverage-instance-1-/)).getByText("1 frame")).toBeTruthy();
    expect(screen.queryByTestId(/^coverage-instance-2-/)).toBeNull();
    store.getState().dispose();
  });
});
