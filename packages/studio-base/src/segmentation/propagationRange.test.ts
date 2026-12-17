// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  MAX_PROPAGATION_RANGE,
  estimatedRangeFrames,
  loadPropagationRange,
  measuredCameraFps,
  parsePropagationRange,
  propagationRangeFrames,
} from "./propagationRange";
import type { SourceFrameLoader } from "./sourceFrames";
import type { SegmentationFrame } from "./types";

/** Ten frames per second from t = 1 s, plus one frame of another camera. */
const frames: SegmentationFrame[] = [
  ...Array.from({ length: 30 }, (_, index) => ({
    id: `f${index}`,
    videoId: "cam",
    index,
    timestampSec: index / 10,
    logTimeNs: String(1_000_000_000n + BigInt(index) * 100_000_000n),
    imageUrl: "",
  })),
  {
    id: "other",
    videoId: "other-cam",
    index: 0,
    timestampSec: 1.6,
    logTimeNs: "2600000000",
    imageUrl: "",
  },
].reverse();
const seed = frames.find((frame) => frame.id === "f15")!;
const ids = (list: SegmentationFrame[]) => list.map((frame) => frame.id);

describe("parsePropagationRange", () => {
  it.each([
    ["10", "seconds", 10],
    [" 0.5 ", "seconds", 0.5],
    ["1.25", "seconds", 1.25],
    ["60", "seconds", 60],
    ["1", "frames", 1],
    ["1800", "frames", 1800],
  ] as const)("accepts %j %s", (text, unit, value) => {
    expect(parsePropagationRange(text, unit)).toEqual({ range: { unit, value } });
  });

  it.each([
    ["", "seconds", "rangeInvalidSeconds"],
    ["abc", "seconds", "rangeInvalidSeconds"],
    ["-1", "seconds", "rangeInvalidSeconds"],
    ["0", "seconds", "rangeInvalidSeconds"],
    ["0.000", "seconds", "rangeInvalidSeconds"],
    ["1e3", "seconds", "rangeInvalidSeconds"],
    ["1.2345", "seconds", "rangeInvalidSeconds"],
    ["60.001", "seconds", "rangeTooLarge"],
    ["0", "frames", "rangeInvalidFrames"],
    ["2.5", "frames", "rangeInvalidFrames"],
    ["1801", "frames", "rangeTooLarge"],
  ] as const)("rejects %j %s", (text, unit, error) => {
    expect(parsePropagationRange(text, unit)).toEqual({ error });
  });
});

describe("propagationRangeFrames", () => {
  it("takes the frames within the seconds on each side, seed excluded, in time order", () => {
    const range = { unit: "seconds", value: 0.3 } as const;
    expect(ids(propagationRangeFrames(frames, seed, "forward", range))).toEqual([
      "f16",
      "f17",
      "f18",
    ]);
    expect(ids(propagationRangeFrames(frames, seed, "backward", range))).toEqual([
      "f12",
      "f13",
      "f14",
    ]);
  });

  it("takes that many frames next to the seed on its camera", () => {
    const range = { unit: "frames", value: 2 } as const;
    expect(ids(propagationRangeFrames(frames, seed, "forward", range))).toEqual(["f16", "f17"]);
    expect(ids(propagationRangeFrames(frames, seed, "backward", range))).toEqual(["f13", "f14"]);
  });

  it("ends at the edge of the recording", () => {
    const range = { unit: "frames", value: 100 } as const;
    expect(propagationRangeFrames(frames, seed, "forward", range)).toHaveLength(14);
    expect(propagationRangeFrames(frames, seed, "backward", range)).toHaveLength(15);
  });
});

describe("propagationRangeFrames on uneven input", () => {
  /** `count` frames of one camera every `stepNs` from t = 0, in reverse order. */
  const camera = (count: number, stepNs: bigint): SegmentationFrame[] =>
    Array.from({ length: count }, (_, index) => ({
      id: `c${index}`,
      videoId: "cam",
      index,
      timestampSec: 0,
      logTimeNs: String(BigInt(index) * stepNs),
      imageUrl: "",
    })).reverse();

  it("counts each log time once when a stream repeats a message", () => {
    const listed = camera(10, 100n);
    const duplicates = listed.map((frame) => ({ ...frame, id: `${frame.id}-again` }));
    const seed5 = listed.find((frame) => frame.id === "c5")!;
    const range = { unit: "frames", value: 3 } as const;
    const forward = propagationRangeFrames([...listed, ...duplicates], seed5, "forward", range);
    expect(forward.map((frame) => frame.logTimeNs)).toEqual(["600", "700", "800"]);
    const backward = propagationRangeFrames([...duplicates, ...listed], seed5, "backward", range);
    expect(backward.map((frame) => frame.logTimeNs)).toEqual(["200", "300", "400"]);
  });

  it("cuts a range of seconds to the frame limit on a fast camera, nearest the seed first", () => {
    // 4000 frames at 200 fps: 20 s, of which 60 s would reach all.
    const fast = camera(4000, 5_000_000n);
    const first = fast.find((frame) => frame.id === "c0")!;
    const forward = propagationRangeFrames(fast, first, "forward", { unit: "seconds", value: 60 });
    expect(forward).toHaveLength(MAX_PROPAGATION_RANGE.frames);
    expect(forward[0]!.id).toBe("c1");
    expect(forward.at(-1)!.id).toBe(`c${MAX_PROPAGATION_RANGE.frames}`);
    const last = fast.find((frame) => frame.id === "c3999")!;
    const backward = propagationRangeFrames(fast, last, "backward", { unit: "seconds", value: 60 });
    expect(backward).toHaveLength(MAX_PROPAGATION_RANGE.frames);
    expect(backward.at(-1)!.id).toBe("c3998");
  });

  it("measures a camera's frame rate on its listed frames, ignoring unread gaps", () => {
    // 30 fps frames in two read windows far apart, plus duplicates and another camera.
    const readWindow = (from: number) =>
      Array.from({ length: 10 }, (_, index) => ({
        id: `w${from}-${index}`,
        videoId: "cam",
        index,
        timestampSec: 0,
        logTimeNs: String(BigInt(from) * 1_000_000_000n + BigInt(index) * 33_333_333n),
        imageUrl: "",
      }));
    const listed = [...readWindow(0), ...readWindow(50), ...readWindow(0)];
    expect(measuredCameraFps(listed, "cam")).toBeCloseTo(30, 3);
    expect(measuredCameraFps(listed, "other")).toBeUndefined();
    expect(measuredCameraFps(listed.slice(0, 1), "cam")).toBeUndefined();
  });

  it("estimates frames from the camera's frame rate", () => {
    expect(estimatedRangeFrames(10, 30)).toBe(300);
    expect(estimatedRangeFrames(2.5, 29.97)).toBe(75);
    expect(estimatedRangeFrames(10, 0)).toBeUndefined();
    expect(estimatedRangeFrames(10, undefined)).toBeUndefined();
  });
});

describe("loadPropagationRange", () => {
  const loader = () =>
    ({
      ensureRange: jest.fn(async () => {}),
      ensureFollowing: jest.fn(async () => {}),
      ensurePreceding: jest.fn(async () => {}),
    }) as unknown as SourceFrameLoader & {
      ensureRange: jest.Mock;
      ensureFollowing: jest.Mock;
      ensurePreceding: jest.Mock;
    };

  it("reads the time range around the seed for seconds", async () => {
    const source = loader();
    await loadPropagationRange(source, 5_000_000_000n, ["forward", "backward"], {
      unit: "seconds",
      value: 1.5,
    });
    expect(source.ensureRange.mock.calls).toEqual([[3_500_000_000n, 6_500_000_000n]]);
    await loadPropagationRange(source, 5_000_000_000n, ["forward"], {
      unit: "seconds",
      value: 2,
    });
    expect(source.ensureRange.mock.calls[1]).toEqual([5_000_000_000n, 7_000_000_000n]);
  });

  it("reads that many neighbouring frames for frames", async () => {
    const source = loader();
    await loadPropagationRange(source, 5n, ["backward"], { unit: "frames", value: 30 });
    expect(source.ensurePreceding.mock.calls).toEqual([[5n, 30]]);
    expect(source.ensureFollowing).not.toHaveBeenCalled();
    expect(source.ensureRange).not.toHaveBeenCalled();
  });
});
