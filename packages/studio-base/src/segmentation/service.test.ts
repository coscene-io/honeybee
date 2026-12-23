// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { mergeFrameWindow } from "./frameWindows";
import { encodeCounts } from "./maskCodec";
import { maskObservation } from "./maskGeometry";
import {
  tableKeysChangedSince,
  applySegmentationPatches,
  frameInstanceKey,
  mergeSourceMetadata,
  mergeSourceMetadataWithChanges,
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

describe("tableKeysChangedSince", () => {
  it("names every key whose observation differs along a chain of patches", () => {
    const tables = [documentWithObservations()];
    for (const patch of Object.values(PATCHES)) {
      tables.push(applySegmentationPatches(tables.at(-1)!, [patch]));
    }
    for (let from = 0; from < tables.length; from++) {
      for (let to = from; to < tables.length; to++) {
        const before = tables[from]!.annotations;
        const after = tables[to]!.annotations;
        const changed = tableKeysChangedSince(before, after);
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
    expect(tableKeysChangedSince(tables[1]!.annotations, tables[2]!.annotations)).toEqual(
      new Set([frameInstanceKey("f3", "b")]),
    );
    expect(
      tableKeysChangedSince(tables[last]!.annotations, tables[0]!.annotations),
    ).toBeUndefined();
  });

  it("does not know tables made another way, or too far back", () => {
    const document = documentWithObservations();
    const read = mergeFrameWindow(document, { annotations: {} }, new Set(["f0"]));
    expect(tableKeysChangedSince(document.annotations, read.annotations)).toBeUndefined();
    let current = document;
    for (let index = 0; index < 5; index++) {
      current = applySegmentationPatches(current, [PATCHES.propagatedFrame!]);
    }
    expect(tableKeysChangedSince(document.annotations, current.annotations, 4)).toBeUndefined();
    expect(tableKeysChangedSince(document.annotations, current.annotations, 5)).toEqual(
      new Set([frameInstanceKey("f40", "a")]),
    );
  });
});

describe("merging source frames into a merged table", () => {
  const record = { id: "rec", name: "rec" };
  const video = (id: string) => ({
    id,
    recordId: "rec",
    name: id,
    topic: `/${id}`,
    durationSec: 1000,
    fps: 30,
    sizeBytes: 0,
    mediaUrl: "",
  });
  const frame = (videoId: string, at: number, suffix = "") => ({
    id: `${videoId}:${at}${suffix}`,
    videoId,
    index: 0,
    timestampSec: at / 30,
    logTimeNs: String(1_000_000_000_000n + BigInt(at) * 33_333_333n),
    imageUrl: "",
  });
  const range = (videoId: string, from: number, to: number) =>
    Array.from({ length: to - from }, (_, k) => frame(videoId, from + k));
  const empty = (): SegmentationDocument => ({
    record,
    videos: [video("cam-b"), video("cam-a")],
    frames: [],
    classes: [],
    instances: [],
    annotations: {},
    annotationSummaries: {},
  });
  /** The whole-table merge: a copy of the frames array has no merge history. */
  const fully = (doc: SegmentationDocument, frames: SegmentationDocument["frames"]) =>
    mergeSourceMetadata({ ...doc, frames: [...doc.frames] }, { videos: [], frames });

  it("gives what merging the whole table gives, for appends, gaps filled later and new cameras", () => {
    const steps = [
      range("cam-a", 0, 300),
      range("cam-b", 0, 300),
      range("cam-a", 600, 900),
      // A window before the last one: the frames after it move up.
      range("cam-a", 300, 600),
      [...range("cam-b", 300, 310), frame("cam-b", 305, "x"), frame("cam-b", 0)],
      range("cam-c", 0, 5),
    ];
    let incremental = empty();
    incremental = { ...incremental, videos: [...incremental.videos, video("cam-c")] };
    let reference = incremental;
    for (const step of steps) {
      const before = incremental.frames;
      const merged = mergeSourceMetadataWithChanges(incremental, { videos: [], frames: step });
      reference = fully(reference, step);
      expect(merged.document.frames).toEqual(reference.frames);
      expect(new Set(merged.added.map((item) => item.id))).toEqual(
        new Set(
          step.filter((item) => !before.some((old) => old.id === item.id)).map((item) => item.id),
        ),
      );
      incremental = merged.document;
    }
    // Indices count per camera in time order.
    expect(
      incremental.frames.filter((item) => item.videoId === "cam-a").map((item) => item.index),
    ).toEqual(Array.from({ length: 900 }, (_, k) => k));
  });

  it("keeps earlier frames and returns the same document when nothing is new", () => {
    const first = mergeSourceMetadata(empty(), { videos: [], frames: range("cam-a", 0, 300) });
    const next = mergeSourceMetadata(first, { videos: [], frames: range("cam-a", 300, 600) });
    expect(next.frames.slice(0, 300).every((item, k) => item === first.frames[k])).toBe(true);
    expect(mergeSourceMetadata(next, { videos: [], frames: range("cam-a", 100, 200) })).toBe(next);
    expect(mergeSourceMetadata(next, { videos: [video("cam-a")], frames: [] })).toBe(next);
    // Merging into an older table still gives the full result.
    expect(
      mergeSourceMetadata(first, { videos: [], frames: range("cam-a", 300, 600) }).frames,
    ).toEqual(next.frames);
  });

  it("rejects a frame that contradicts a listed one", () => {
    const first = mergeSourceMetadata(empty(), { videos: [], frames: range("cam-a", 0, 3) });
    expect(() =>
      mergeSourceMetadata(first, {
        videos: [],
        frames: [{ ...frame("cam-a", 1), timestampSec: 99 }],
      }),
    ).toThrow();
  });

  it("does not sort or compare the whole table again when a window is added late in a recording", () => {
    // Ten minutes of three 30 fps cameras, registered a window at a time.
    let doc = empty();
    doc = { ...doc, videos: [...doc.videos, video("cam-c")] };
    for (let win = 0; win < 60; win++) {
      for (const camera of ["cam-a", "cam-b", "cam-c"]) {
        doc = mergeSourceMetadata(doc, {
          videos: [],
          frames: range(camera, win * 300, win * 300 + 300),
        });
      }
    }
    expect(doc.frames).toHaveLength(54_000);
    const compare = jest.spyOn(String.prototype, "localeCompare");
    try {
      doc = mergeSourceMetadata(doc, { videos: [], frames: range("cam-b", 18_000, 18_300) });
    } finally {
      compare.mockRestore();
    }
    expect(doc.frames).toHaveLength(54_300);
    // Sorting the new window and placing it; a full merge compares about n·log n times.
    expect(compare.mock.calls.length).toBeLessThan(5000);
  });
});
