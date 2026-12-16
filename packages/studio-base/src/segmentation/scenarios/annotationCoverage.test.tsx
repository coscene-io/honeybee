/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, within } from "@testing-library/react";

import { annotationCoverage, type RecordTimeline } from "../annotationCoverage";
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
    const bar = within(row).getByRole("button");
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
