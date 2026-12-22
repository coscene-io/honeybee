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
import { frameInstanceKey } from "../service";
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
    const micros = start + BigInt(Math.round(sec * 1e6));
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

  /** Seconds from the recording start of the target a jump seeks to. */
  function jumper(document: ReturnType<typeof fixture>, timeline: RecordTimeline) {
    const coverage = annotationCoverage(document, timeline, document.videos[0]!.id, "instance-1");
    const start = startMicros(document);
    const ns = (sec: number) => (start + BigInt(Math.round(sec * 1e6))) * 1000n;
    const jump = (kind: "previous" | "next", clockSec?: number, shownSec?: number) => {
      const target = annotationJumpTarget(
        coverage,
        kind,
        clockSec == undefined ? undefined : ns(clockSec),
        shownSec == undefined ? undefined : ns(shownSec),
      );
      return target == undefined ? undefined : Number(truncateToMicros(target) - start) / 1e6;
    };
    return { coverage, jump, ns, start };
  }

  it("jumps to the edge of the stretch of annotations before or after the clock", () => {
    const document = farDocument();
    document.annotationSummaries = {};
    document.videos[0]!.fps = 30;
    // Frames 20 - 21 s at 30 fps and one at 60 s.
    const frames = Array.from({ length: 31 }, (_, i) => 20 + i / 30);
    const { coverage, jump, ns, start } = jumper(
      document,
      timelineOf(document, "instance-1", [...frames, 60]),
    );
    expect(coverage.segments).toHaveLength(2);
    expect(jump("next", 0)).toBe(20);
    // From the edge it was just sent to, the next jump moves on.
    expect(annotationJumpTarget(coverage, "next", ns(20) + 999n)).toBe(
      (start + BigInt(Math.round(21 * 1e6))) * 1000n + 999n,
    );
    expect(jump("next", 20.5)).toBe(21);
    expect(jump("next", 30)).toBe(60);
    expect(jump("next", 60)).toBeUndefined();
    expect(jump("previous", 30)).toBe(21);
    expect(jump("previous", 21)).toBe(20);
    expect(jump("previous", 20)).toBeUndefined();
    expect(jump("next")).toBeUndefined();
  });

  it("splits stretches by the camera's frame rate, not by the bar's cells", () => {
    // 5 fps on a 10 s recording: one bar cell is 62 ms, a frame 200 ms, yet it is one stretch.
    const slow = farDocument();
    slow.annotationSummaries = {};
    slow.videos[0]!.durationSec = 10;
    slow.videos[0]!.fps = 5;
    expect(
      jumper(slow, timelineOf(slow, "instance-1", [5, 5.2, 5.4, 5.6, 5.8, 6])).coverage.segments,
    ).toHaveLength(1);
    // 30 fps on a 30 min recording: a 3 s gap is far wider than a frame, though under a cell pair.
    const long = farDocument();
    long.annotationSummaries = {};
    long.videos[0]!.durationSec = 1800;
    long.videos[0]!.fps = 30;
    const seconds = [100, 100 + 1 / 30, 100 + 2 / 30, 103, 103 + 1 / 30];
    expect(jumper(long, timelineOf(long, "instance-1", seconds)).coverage.segments).toHaveLength(2);
  });

  /** The live document has no frame rate; the frame interval has to come from the listed frames. */
  function withListedFrames(periodSec: number, durationSec: number, count = 20) {
    const document = farDocument();
    document.annotationSummaries = {};
    document.videos[0]!.fps = 0;
    document.videos[0]!.durationSec = durationSec;
    const base = BigInt(document.frames[0]!.logTimeNs);
    document.frames = document.frames.slice(0, count).map((frame, i) => ({
      ...frame,
      timestampSec: i * periodSec,
      logTimeNs: String(base + BigInt(Math.round(i * periodSec * 1e9))),
    }));
    return document;
  }

  it("takes the frame interval from the listed frames when the video has no frame rate", () => {
    // 5 fps listed, 10 s recording: 6 frames in a row are one stretch, not six.
    const slow = withListedFrames(0.2, 10);
    expect(
      jumper(slow, timelineOf(slow, "instance-1", [5, 5.2, 5.4, 5.6, 5.8, 6])).coverage.segments,
    ).toHaveLength(1);
    // 30 fps listed, 30 min recording: gaps of 3 s and of 20 s both split stretches.
    for (const gap of [3, 20]) {
      const long = withListedFrames(1 / 30, 1800);
      const seconds = [100, 100 + 1 / 30, 100 + 2 / 30, 100 + gap, 100 + gap + 1 / 30];
      expect(jumper(long, timelineOf(long, "instance-1", seconds)).coverage.segments).toHaveLength(
        2,
      );
    }
  });

  it("makes one stretch when neither a recording length nor a frame interval is known", () => {
    const document = withListedFrames(0.2, 0, 1);
    const { coverage } = jumper(document, timelineOf(document, "instance-1", [50, 60, 90]));
    expect(coverage.segments).toHaveLength(1);
  });

  it("uses the frame the camera shows only to go back, as the clock is a little past it", () => {
    const document = farDocument();
    document.annotationSummaries = {};
    document.videos[0]!.fps = 10;
    const { jump } = jumper(
      document,
      timelineOf(document, "instance-1", [20, 20.1, 20.2, 60, 60.1]),
    );
    // The shown frame is the edge at 60 s; the clock, of a faster camera, is 20 ms ahead.
    expect(jump("previous", 60.02, 60)).toBe(20.2);
    expect(jump("previous", 60.02)).toBe(60);
    // A stale frame far from the clock does not count.
    expect(jump("previous", 60.02, 10)).toBe(60);
    // Going forward is by the clock: a frame behind it must not bring back an edge it passed.
    document.videos[0]!.fps = 30;
    const split = jumper(document, timelineOf(document, "instance-1", [20, 20.06, 60]));
    expect(split.jump("next", 20.066, 20)).toBe(60);
  });

  it("drops a merged span whose frames were all deleted here", () => {
    const document = farDocument();
    const videoId = document.videos[0]!.id;
    document.videos[0]!.fps = 0;
    const frames = document.frames.filter((frame) => frame.videoId === videoId);
    for (const frame of frames) {
      delete document.annotationSummaries[frameInstanceKey(frame.id, "instance-1")];
    }
    const micros = (index: number) => truncateToMicros(frames[index]!.logTimeNs);
    const timeline: RecordTimeline = {
      startNs: startMicros(document) * 1000n,
      byVideo: new Map([
        [videoId, new Map([["instance-1", [{ fromMicros: micros(2), toMicros: micros(6) }]]])],
      ]),
    };
    expect(jumper(document, timeline).coverage.segments).toEqual([]);
  });

  it("keeps a merged span that runs past the listed frames, as frames there may be annotated", () => {
    const document = farDocument();
    const videoId = document.videos[0]!.id;
    document.videos[0]!.fps = 0;
    const frames = document.frames.filter((frame) => frame.videoId === videoId);
    for (const frame of frames) {
      delete document.annotationSummaries[frameInstanceKey(frame.id, "instance-1")];
    }
    const micros = (index: number) => truncateToMicros(frames[index]!.logTimeNs);
    const timeline: RecordTimeline = {
      startNs: startMicros(document) * 1000n,
      byVideo: new Map([
        [
          videoId,
          new Map([["instance-1", [{ fromMicros: micros(2), toMicros: micros(6) + 10_000_000n }]]]),
        ],
      ]),
    };
    expect(jumper(document, timeline).coverage.segments).toHaveLength(1);
  });

  it("keeps jumps off frames deleted here from a span the server merged", () => {
    const document = farDocument();
    const videoId = document.videos[0]!.id;
    document.videos[0]!.fps = 5;
    const start = startMicros(document);
    // The server holds one span; the first two listed frames of it were deleted here. At 5 fps the
    // listed frames follow each other, so nothing unlisted lies between them.
    const [first, second, third] = document.frames.filter((frame) => frame.videoId === videoId);
    const micros = (frame: typeof first) => truncateToMicros(frame!.logTimeNs);
    for (const frame of [first!, second!]) {
      delete document.annotationSummaries[frameInstanceKey(frame.id, "instance-1")];
    }
    expect(Object.keys(document.annotationSummaries)).toContain(
      frameInstanceKey(third!.id, "instance-1"),
    );
    const timeline: RecordTimeline = {
      startNs: start * 1000n,
      byVideo: new Map([
        [
          videoId,
          new Map([
            ["instance-1", [{ fromMicros: micros(first), toMicros: micros(third) + 100_000n }]],
          ]),
        ],
      ]),
    };
    const { coverage } = jumper(document, timeline);
    expect(coverage.segments[0]!.fromMicros).toBe(micros(third));
  });

  it("does not move a span's ends across frames that are not listed", () => {
    const document = farDocument();
    const videoId = document.videos[0]!.id;
    document.videos[0]!.fps = 5;
    const frames = document.frames.filter((frame) => frame.videoId === videoId);
    const micros = (index: number) => truncateToMicros(frames[index]!.logTimeNs);
    const span = (deleted: readonly number[], unlisted: readonly number[]) => {
      const copy = farDocument();
      copy.videos[0]!.fps = 5;
      copy.frames = copy.frames.filter(
        (frame) => !unlisted.some((i) => frames[i]!.id === frame.id),
      );
      // Frames after the span hold no annotation, so nothing joins it from there.
      for (const [index, frame] of frames.entries()) {
        if (deleted.includes(index) || index > 9) {
          delete copy.annotationSummaries[frameInstanceKey(frame.id, "instance-1")];
        }
      }
      const timeline: RecordTimeline = {
        startNs: startMicros(copy) * 1000n,
        byVideo: new Map([
          [videoId, new Map([["instance-1", [{ fromMicros: micros(0), toMicros: micros(9) }]]])],
        ]),
      };
      return jumper(copy, timeline).coverage.segments;
    };
    // Frames 0 and 1 deleted here and listed: the span starts at frame 2.
    expect(span([0, 1], [])).toEqual([{ fromMicros: micros(2), toMicros: micros(9) }]);
    // Frame 1 is not listed, so the server's annotations may be there: the start stays.
    expect(span([0], [1])).toEqual([{ fromMicros: micros(0), toMicros: micros(9) }]);
    // The same at the end.
    expect(span([9, 8], [])).toEqual([{ fromMicros: micros(0), toMicros: micros(7) }]);
    expect(span([9], [8])).toEqual([{ fromMicros: micros(0), toMicros: micros(9) }]);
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
    const pause = jest.fn();
    testHost().session.setState({ seek, pause });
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
    expect(pause.mock.invocationCallOrder[0]!).toBeLessThan(seek.mock.invocationCallOrder[0]!);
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

  it("has buttons for the edge before and after the clock, and none for the ends of the bar", async () => {
    const document = farDocument();
    document.annotations = {};
    document.annotationSummaries = {};
    document.videos[0]!.fps = 30;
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
    expect(within(row).getAllByRole("button")).toHaveLength(3);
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
