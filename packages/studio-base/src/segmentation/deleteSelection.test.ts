// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { deleteSelectedInCurrentFrame, selectedDeleteTarget } from "./deleteSelection";
import { frameAnnotationKeys } from "./frameWindows";
import { frameInstanceKey } from "./service";
import { createSeedDocument } from "./testing/mockService";
import type { SegmentationNodeRef } from "./types";

describe("selectedDeleteTarget", () => {
  const document = createSeedDocument();

  it("never widens to the focused node: only the selection counts", () => {
    expect(selectedDeleteTarget(document, [], "frame-3")).toEqual({ polygons: [], instances: [] });
    expect(
      selectedDeleteTarget(document, [{ type: "instance", id: "instance-1" }], "frame-3"),
    ).toEqual({ polygons: [], instances: ["instance-1"] });
  });

  it("expands a class to its instances and drops polygons of other frames", () => {
    const classId = document.instances.find((item) => item.id === "instance-1")!.classId;
    const target = selectedDeleteTarget(
      document,
      [
        { type: "class", id: classId },
        { type: "polygon", id: "instance-2-polygon-4" },
      ],
      "frame-3",
    );
    expect(target.instances).toContain("instance-1");
    expect(target.polygons).toEqual([]);
    expect(
      selectedDeleteTarget(document, [{ type: "polygon", id: "instance-2-polygon-3" }], "frame-3")
        .polygons,
    ).toEqual(["instance-2-polygon-3"]);
  });

  it("leaves out instances with nothing on the frame", () => {
    expect(
      selectedDeleteTarget(document, [{ type: "instance", id: "instance-1" }], "no-such-frame"),
    ).toEqual({ polygons: [], instances: [] });
  });
});

describe("frameAnnotationKeys", () => {
  it("lists loaded, summarized and unreadable annotations of the given frames", () => {
    const document = createSeedDocument();
    const loaded = frameInstanceKey("frame-1", "instance-1");
    const summarized = frameInstanceKey("frame-2", "instance-1");
    const { [summarized]: dropped, ...rest } = document.annotations;
    expect(dropped).toBeDefined();
    const keys = frameAnnotationKeys(
      {
        ...document,
        annotations: rest,
        annotationSummaries: { [summarized]: { polygonCount: 1, pointCount: 4 } },
      },
      new Set(["frame-1", "frame-2"]),
    );
    expect(keys).toContain(loaded);
    expect(keys).toContain(summarized);
    expect(keys.every((key) => ["frame-1", "frame-2"].includes(JSON.parse(key)[0] as string))).toBe(
      true,
    );
  });
});

describe("deleteSelectedInCurrentFrame", () => {
  function fakeState(selection: SegmentationNodeRef[]) {
    const state = {
      document: createSeedDocument(),
      selection,
      currentFrameId: "frame-3" as string | undefined,
      deletePolygon: jest.fn(),
      deleteInstance: jest.fn(),
      runTransaction: jest.fn((_label: unknown, command: () => undefined) => {
        command();
      }),
      setSelection: jest.fn(),
    };
    return state;
  }

  it("deletes the selection once, reports the count and clears the selection", () => {
    const state = fakeState([{ type: "instance", id: "instance-1" }]);
    expect(deleteSelectedInCurrentFrame(state)).toBe(1);
    expect(state.deleteInstance).toHaveBeenCalledWith("instance-1", "frame");
    expect(state.setSelection).toHaveBeenCalledWith([]);
  });

  it("does nothing, and reports zero, once the selection is empty", () => {
    const state = fakeState([]);
    expect(deleteSelectedInCurrentFrame(state)).toBe(0);
    expect(state.runTransaction).not.toHaveBeenCalled();
    expect(state.setSelection).not.toHaveBeenCalled();
  });
});
