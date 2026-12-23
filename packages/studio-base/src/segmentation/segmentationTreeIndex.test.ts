// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { topicFrameIndex, videoFrameAt } from "./frameIndex";
import { cameraStripCells, frameIndexOf } from "./segmentationTreeIndex";
import { applySegmentationPatch, frameInstanceKey, mergeSourceMetadata } from "./service";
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

describe("indexes over a growing merged frame table", () => {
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
  const frame = (videoId: string, at: number) => ({
    id: `${videoId}:${at}`,
    videoId,
    index: 0,
    timestampSec: at / 30,
    logTimeNs: String(1_000_000_000_000n + BigInt(at) * 33_333_333n),
    imageUrl: "",
  });
  const range = (videoId: string, from: number, to: number) =>
    Array.from({ length: to - from }, (_, k) => frame(videoId, from + k));

  it("answer as indexes built from the whole table, after appends and an earlier window", () => {
    let doc: SegmentationDocument = {
      record: { id: "rec", name: "rec" },
      videos: [video("a"), video("b")],
      frames: [],
      classes: [],
      instances: [],
      annotations: {},
      annotationSummaries: {},
    };
    const steps = [
      range("a", 0, 50),
      range("b", 0, 50),
      range("a", 50, 100),
      range("a", 200, 250),
      range("a", 100, 200),
      range("b", 50, 60),
    ];
    for (const step of steps) {
      doc = mergeSourceMetadata(doc, { videos: [], frames: step });
      // Read between steps, as rendering does, so the next step can reuse it.
      const index = frameIndexOf(doc);
      const topics = topicFrameIndex(doc);
      const fresh = { ...doc, frames: [...doc.frames] };
      const expected = frameIndexOf(fresh);
      const expectedTopics = topicFrameIndex(fresh);
      for (const item of doc.frames) {
        expect(index.frameById.get(item.id)).toBe(expected.frameById.get(item.id));
        expect(index.positionById.get(item.id)).toBe(expected.positionById.get(item.id));
        expect(videoFrameAt(doc, item.videoId, item.logTimeNs)).toBe(item);
      }
      expect(index.frameById.size).toBe(doc.frames.length);
      expect([...index.frameById.keys()]).toEqual([...expected.frameById.keys()]);
      expect(index.framesByVideo).toEqual(expected.framesByVideo);
      expect(index.framesOfVideo).toEqual(expected.framesOfVideo);
      expect(index.frameByVideoIndex).toEqual(expected.frameByVideoIndex);
      for (const [topic, entry] of expectedTopics) {
        expect(topics.get(topic)!.frames).toEqual(entry.frames);
        expect(topics.get(topic)!.times).toEqual(entry.times);
      }
    }
  });
});
