// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  loadPropagationRange,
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
