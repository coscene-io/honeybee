// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { encodeCounts } from "./maskCodec";
import { maskObservation } from "./maskGeometry";
import { mergeFrameWindow } from "./frameWindows";
import {
  annotationKeysChangedSince,
  applySegmentationPatches,
  frameInstanceKey,
  patchAnnotationKeys,
  patchRemovesInstances,
} from "./service";
import type { FrameInstance, SegmentationDocument, SegmentationPatch } from "./types";

const FRAMES = 30;
const INSTANCES = ["a", "b", "c"];

function mask(frameId: string, instanceId: string): FrameInstance {
  return maskObservation(frameId, instanceId, {
    counts: encodeCounts([4, 2, 10]),
    width: 4,
    height: 4,
  })!;
}

function documentWithObservations(): SegmentationDocument {
  const annotations: Record<string, FrameInstance> = {};
  for (let frame = 0; frame < FRAMES; frame++) {
    for (const instanceId of INSTANCES) {
      annotations[frameInstanceKey(`f${frame}`, instanceId)] = mask(`f${frame}`, instanceId);
    }
  }
  // An unloaded frame known only from its summary.
  const unloaded = frameInstanceKey("unloaded", "b");
  return {
    record: { id: "r", name: "r" },
    videos: [],
    frames: [],
    classes: [{ id: "cls", name: "cls", color: "#ff0000" }],
    instances: INSTANCES.map((id) => ({ id, classId: "cls", name: id })),
    annotations,
    annotationSummaries: {
      [unloaded]: { polygonCount: 0, pointCount: 0, fromTimeline: true },
    },
  };
}

/** The scan every patch used to pay, kept as the reference. */
function scannedKeys(document: SegmentationDocument, patch: SegmentationPatch): string[] {
  const keys = new Set([
    ...Object.keys(patch.annotations ?? {}),
    ...Object.keys(patch.polygonChanges ?? {}),
  ]);
  for (const key of new Set([
    ...Object.keys(document.annotationSummaries),
    ...Object.keys(document.annotations),
  ])) {
    const [frameId, instanceId] = JSON.parse(key) as [string, string];
    if (
      (patch.instances && instanceId in patch.instances && !patch.instances[instanceId]) ||
      patch.instanceMerges?.[instanceId]
    ) {
      keys.add(key);
      const targetId = patch.instanceMerges?.[instanceId];
      if (targetId) {
        keys.add(frameInstanceKey(frameId, targetId));
      }
    }
  }
  return [...keys];
}

const PATCHES: Record<string, SegmentationPatch> = {
  propagatedFrame: { annotations: { [frameInstanceKey("f40", "a")]: mask("f40", "a") } },
  clearedObservation: { annotations: { [frameInstanceKey("f3", "b")]: undefined } },
  polygonEdit: {
    polygonChanges: {
      [frameInstanceKey("f4", "c")]: { frameId: "f4", instanceId: "c", polygons: {} },
    },
  },
  rename: { instances: { a: { id: "a", classId: "cls", name: "renamed" } } },
  newInstance: {
    instances: { d: { id: "d", classId: "cls", name: "d" } },
    annotations: { [frameInstanceKey("f1", "d")]: mask("f1", "d") },
  },
  classOnly: { classes: { cls: { id: "cls", name: "x", color: "#00ff00" } } },
  removal: { instances: { b: undefined } },
  merge: { instanceMerges: { c: "a" } },
};

describe("patchAnnotationKeys", () => {
  it.each(Object.entries(PATCHES))("names the same keys as a full scan: %s", (_name, patch) => {
    const document = documentWithObservations();
    expect(new Set(patchAnnotationKeys(document, patch))).toEqual(
      new Set(scannedKeys(document, patch)),
    );
  });

  it("scans the document only for removals and merges", () => {
    expect(
      Object.entries(PATCHES)
        .filter(([, patch]) => patchRemovesInstances(patch))
        .map(([name]) => name),
    ).toEqual(["removal", "merge"]);
    const document = documentWithObservations();
    const parse = jest.spyOn(JSON, "parse");
    try {
      patchAnnotationKeys(document, PATCHES.propagatedFrame!);
      expect(parse).not.toHaveBeenCalled();
      patchAnnotationKeys(document, PATCHES.removal!);
      expect(parse).toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });
});

describe("applySegmentationPatches", () => {
  it("gives the same document in one pass as one patch at a time", () => {
    const document = documentWithObservations();
    const patches = Object.values(PATCHES);
    const stepwise = patches.reduce(
      (current, patch) => applySegmentationPatches(current, [patch]),
      document,
    );
    expect(applySegmentationPatches(document, patches)).toEqual(stepwise);
  });
});

describe("annotationKeysChangedSince", () => {
  it("names every key whose observation differs along a chain of patches", () => {
    const tables = [documentWithObservations()];
    for (const patch of Object.values(PATCHES)) {
      tables.push(applySegmentationPatches(tables.at(-1)!, [patch]));
    }
    for (let from = 0; from < tables.length; from++) {
      for (let to = from; to < tables.length; to++) {
        const before = tables[from]!.annotations;
        const after = tables[to]!.annotations;
        const changed = annotationKeysChangedSince(before, after);
        expect(changed).toBeDefined();
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
          if (before[key] !== after[key]) {
            expect(changed!.has(key)).toBe(true);
          }
        }
      }
    }
    // One step names only what that patch wrote.
    const last = tables.length - 1;
    expect(annotationKeysChangedSince(tables[1]!.annotations, tables[2]!.annotations)).toEqual(
      new Set([frameInstanceKey("f3", "b")]),
    );
    expect(
      annotationKeysChangedSince(tables[last]!.annotations, tables[0]!.annotations),
    ).toBeUndefined();
  });

  it("does not know tables made another way, or too far back", () => {
    const document = documentWithObservations();
    const read = mergeFrameWindow(document, { annotations: {} }, new Set(["f0"]));
    expect(annotationKeysChangedSince(document.annotations, read.annotations)).toBeUndefined();
    let current = document;
    for (let index = 0; index < 5; index++) {
      current = applySegmentationPatches(current, [PATCHES.propagatedFrame!]);
    }
    expect(
      annotationKeysChangedSince(document.annotations, current.annotations, 4),
    ).toBeUndefined();
    expect(annotationKeysChangedSince(document.annotations, current.annotations, 5)).toEqual(
      new Set([frameInstanceKey("f40", "a")]),
    );
  });
});
