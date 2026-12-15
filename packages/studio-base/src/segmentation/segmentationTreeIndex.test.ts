// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { cameraStripCells } from "./segmentationTreeIndex";
import { applySegmentationPatch, frameInstanceKey } from "./service";
import { createSourceFrameLoaders } from "./sourceFrames";
import { createSeedDocument } from "./testing/mockService";
import type { SegmentationDocument } from "./types";

const triangle = [
  { x: 0.1, y: 0.1 },
  { x: 0.3, y: 0.1 },
  { x: 0.1, y: 0.3 },
];

describe("cameraStripCells", () => {
  it("keeps the strips a derived summary table did not change and matches a fresh build", () => {
    const loaders = createSourceFrameLoaders();
    loaders.register({
      videoId: "video-1",
      isLoaded: () => true,
      ensureRange: async () => {},
      subscribe: () => () => {},
    } as unknown as Parameters<typeof loaders.register>[0]);
    const seed = createSeedDocument();
    const cells = (doc: SegmentationDocument, instanceId: string, frameId: string) =>
      cameraStripCells(doc, instanceId, frameId, loaders);
    const before = { ...seed };
    const near = cells(before, "instance-1", "frame-5");
    const far = cells(before, "instance-1", "frame-100");
    const other = cells(before, "instance-2", "frame-5");
    // A propagated result on frame-8 of instance-1: inside the first strip only.
    const after = applySegmentationPatch(before, {
      annotations: {
        [frameInstanceKey("frame-8", "instance-1")]: undefined,
      },
    });
    expect(cells(after, "instance-1", "frame-100")).toBe(far);
    expect(cells(after, "instance-2", "frame-5")).toBe(other);
    const changed = cells(after, "instance-1", "frame-5");
    expect(changed).not.toBe(near);
    expect(changed.find((cell) => cell.frameId === "frame-8")?.state).toBe("empty");
    // Same cells as a table nobody derived it from (a copy) gives.
    const copy = { ...after, annotationSummaries: { ...after.annotationSummaries } };
    for (const [instanceId, frameId] of [
      ["instance-1", "frame-5"],
      ["instance-1", "frame-100"],
      ["instance-2", "frame-5"],
    ] as const) {
      expect(cells(copy, instanceId, frameId)).toEqual(cells(after, instanceId, frameId));
    }
    // A write adds presence on the frame that had none.
    const redrawn = applySegmentationPatch(after, {
      polygonChanges: {
        [frameInstanceKey("frame-8", "instance-1")]: {
          frameId: "frame-8",
          instanceId: "instance-1",
          polygons: { p: { id: "p", points: triangle } },
        },
      },
    });
    expect(
      cells(redrawn, "instance-1", "frame-5").find((cell) => cell.frameId === "frame-8")?.state,
    ).toBe("annotated");
  });
});
