// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { framesAroundCurrent } from "./deleteFramesLogic";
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

  it("stays on the camera of the current frame", () => {
    expect(ids(5, 5, "side-1").every((id) => id.startsWith("side-"))).toBe(true);
    expect(framesAroundCurrent(document, "missing", 1, 1)).toEqual([]);
  });
});
