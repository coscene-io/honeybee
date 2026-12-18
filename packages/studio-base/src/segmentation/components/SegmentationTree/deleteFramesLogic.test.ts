// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { framesAroundCurrent, framesToDelete, parseFrameCount } from "./deleteFramesLogic";
import { createSeedDocument } from "../../testing/mockService";

describe("framesAroundCurrent", () => {
  const document = createSeedDocument();
  const ids = (before: number, after: number, current = "frame-5") =>
    framesAroundCurrent(document, current, before, after).map((frame) => frame.id);

  it("takes the current frame plus the requested frames either side, in time order", () => {
    expect(ids(0, 0)).toEqual(["frame-5"]);
    expect(ids(2, 3)).toEqual(["frame-3", "frame-4", "frame-5", "frame-6", "frame-7", "frame-8"]);
  });

  it("stops at the ends of the recording and ignores negative counts", () => {
    expect(ids(10, 1, "frame-2")).toEqual(["frame-0", "frame-1", "frame-2", "frame-3"]);
    expect(ids(-4, -4)).toEqual(["frame-5"]);
    expect(ids(0, 500, "frame-118")).toEqual(["frame-118", "frame-119"]);
  });

  it("lists one frame per log time", () => {
    const twin = {
      ...document.frames.find((frame) => frame.id === "frame-6")!,
      id: "frame-6-twin",
    };
    const result = framesAroundCurrent(
      { ...document, frames: [...document.frames, twin] },
      "frame-5",
      0,
      2,
    );
    expect(result.map((frame) => frame.id)).toEqual(["frame-5", "frame-6", "frame-7"]);
  });

  it("stays on the camera of the current frame", () => {
    expect(ids(5, 5, "side-1").every((id) => id.startsWith("side-"))).toBe(true);
    expect(framesAroundCurrent(document, "missing", 1, 1)).toEqual([]);
  });
});

describe("parseFrameCount", () => {
  it("accepts whole numbers up to the limit and rejects everything else", () => {
    expect(parseFrameCount("0")).toBe(0);
    expect(parseFrameCount(" 12 ")).toBe(12);
    expect(parseFrameCount("200")).toBe(200);
    for (const bad of ["", "-1", "1.5", "201", "abc", "1e2"]) {
      expect(parseFrameCount(bad)).toBeUndefined();
    }
  });
});

describe("framesToDelete", () => {
  const document = createSeedDocument();

  it("keeps to the current camera for the camera scope", () => {
    const result = framesToDelete(document, "frame-5", 1, 1, "camera");
    expect(result.frames.map((frame) => frame.id)).toEqual(["frame-4", "frame-5", "frame-6"]);
    expect(result.cameras).toBe(1);
  });

  it("takes every camera's frames inside the span for the all-cameras scope", () => {
    const first = document.frames.find((frame) => frame.id === "frame-5")!;
    const last = document.frames.find((frame) => frame.id === "frame-6")!;
    const side = { ...document.frames.find((frame) => frame.id === "side-0")!, id: "side-x" };
    side.logTimeNs = String((BigInt(first.logTimeNs) + BigInt(last.logTimeNs)) / 2n);
    const outside = { ...side, id: "side-out", logTimeNs: String(BigInt(last.logTimeNs) + 1n) };
    const result = framesToDelete(
      { ...document, frames: [...document.frames, side, outside] },
      "frame-5",
      0,
      1,
      "all",
    );
    expect(result.frames.map((frame) => frame.id).sort()).toEqual(["frame-5", "frame-6", "side-x"]);
    expect(result.cameras).toBe(2);
  });

  it("leaves out cameras that are not open for the all-cameras scope", () => {
    const first = document.frames.find((frame) => frame.id === "frame-5")!;
    const side = { ...document.frames.find((frame) => frame.id === "side-0")!, id: "side-x" };
    side.logTimeNs = first.logTimeNs;
    const withSide = { ...document, frames: [...document.frames, side] };
    // The side camera's panel was closed: its frames stay in the document but are not deleted.
    const result = framesToDelete(withSide, "frame-5", 0, 1, "all", (id) => id !== side.videoId);
    expect(result.frames.map((frame) => frame.id)).toEqual(["frame-5", "frame-6"]);
    expect(result.cameras).toBe(1);
    // The current camera stays even when the check says otherwise.
    expect(
      framesToDelete(withSide, "frame-5", 0, 1, "all", () => false).frames.map((f) => f.id),
    ).toEqual(["frame-5", "frame-6"]);
  });

  it("has nothing to delete without a current frame", () => {
    expect(framesToDelete(document, undefined, 1, 1, "all")).toEqual({ frames: [], cameras: 0 });
  });
});
