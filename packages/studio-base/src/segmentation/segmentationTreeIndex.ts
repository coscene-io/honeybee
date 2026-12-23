// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  cameraFrameStrip,
  compareLogTimeNs,
  sortCameraFrames,
  type CameraStripCell,
} from "./cameraFrames";
import { summaryHasGeometry } from "./maskGeometry";
import { frameInstanceKey, sourceFrameTable, tableKeysChangedSince } from "./service";
import type { SourceFrameLoaders } from "./sourceFrames";
import type {
  SegmentationDocument,
  SegmentationFrame,
  SegmentationInstance,
  SegmentationVideo,
} from "./types";

/** Lookups the tree needs every render, built once per frame list instead of scanned per row. */
export type FrameIndex = {
  frameById: ReadonlyMap<string, SegmentationFrame>;
  videoById: Map<string, SegmentationVideo>;
  /** Each camera's frames in log-time order, one per log time (as `sortCameraFrames`). */
  framesByVideo: Map<string, SegmentationFrame[]>;
  /** A frame's position in its camera's `framesByVideo` list. */
  positionById: ReadonlyMap<string, number>;
  /** Each camera's frames in document order, duplicates included, as `frames.filter` gave. */
  framesOfVideo: Map<string, SegmentationFrame[]>;
  /** Each camera's frames by their `index` field, for the single-video presence row. */
  frameByVideoIndex: Map<string, Map<number, SegmentationFrame>>;
};

type FrameIndexEntry = {
  length: number;
  videos: readonly SegmentationVideo[];
  videosLength: number;
  index: FrameIndex;
};

/**
 * Keyed by the frame array. The runtime grows the frame and video arrays in place while playback
 * registers frames, so their lengths are part of the key too. Both are only ever added to.
 */
const frameIndexes = new WeakMap<readonly SegmentationFrame[], FrameIndexEntry>();

/** One camera's part of a `FrameIndex`. */
type VideoFrameIndex = {
  byId: Map<string, SegmentationFrame>;
  sorted: SegmentationFrame[];
  positions: Map<string, number>;
  ofVideo: SegmentationFrame[];
  byIndex: Map<number, SegmentationFrame>;
};

function videoFrameIndexOf(list: readonly SegmentationFrame[]): VideoFrameIndex {
  const byId = new Map<string, SegmentationFrame>();
  const byIndex = new Map<number, SegmentationFrame>();
  for (const frame of list) {
    byId.set(frame.id, frame);
    if (!byIndex.has(frame.index)) {
      byIndex.set(frame.index, frame);
    }
  }
  const sorted = sortCameraFrames(list);
  const positions = new Map<string, number>();
  sorted.forEach((frame, position) => positions.set(frame.id, position));
  return { byId, sorted, positions, ofVideo: [...list], byIndex };
}

/**
 * The camera's index when its list only grew at the end in log-time order (playback registering
 * the next window): only the new frames are added. The lookup maps are shared with the earlier
 * index; an ID it never listed is not asked of it.
 */
function appendedVideoIndex(
  previous: VideoFrameIndex,
  list: readonly SegmentationFrame[],
): VideoFrameIndex | undefined {
  const count = previous.ofVideo.length;
  if (list.length <= count) {
    return undefined;
  }
  for (let i = 0; i < count; i++) {
    if (list[i] !== previous.ofVideo[i]) {
      return undefined;
    }
  }
  const tail = list.slice(count);
  let last = previous.sorted.at(-1)?.logTimeNs;
  for (const frame of tail) {
    if (
      (last != undefined && compareLogTimeNs(frame.logTimeNs, last) <= 0) ||
      previous.byIndex.has(frame.index)
    ) {
      return undefined;
    }
    last = frame.logTimeNs;
  }
  const { byId, positions, byIndex } = previous;
  const sorted = previous.sorted.concat(tail);
  tail.forEach((frame, offset) => {
    byId.set(frame.id, frame);
    byIndex.set(frame.index, frame);
    positions.set(frame.id, previous.sorted.length + offset);
  });
  return { byId, sorted, positions, ofVideo: previous.ofVideo.concat(tail), byIndex };
}

/** Per merged video list (changed in place, so with its version). */
const videoFrameIndexes = new WeakMap<
  readonly SegmentationFrame[],
  { version: number; index: VideoFrameIndex }
>();

/** Lookups over every camera's own map, in camera order; built per camera, not per table. */
class CameraMaps<V> implements ReadonlyMap<string, V> {
  readonly #maps: readonly ReadonlyMap<string, V>[];
  /** At construction: the camera maps of an older index may grow later. */
  public readonly size: number;
  public constructor(maps: readonly ReadonlyMap<string, V>[]) {
    this.#maps = maps;
    this.size = maps.reduce((total, map) => total + map.size, 0);
  }
  public get(key: string): V | undefined {
    for (const map of this.#maps) {
      const value = map.get(key);
      if (value != undefined) {
        return value;
      }
    }
    return undefined;
  }
  public has(key: string): boolean {
    return this.#maps.some((map) => map.has(key));
  }
  public *entries(): MapIterator<[string, V]> {
    for (const map of this.#maps) {
      yield* map.entries();
    }
  }
  public *keys(): MapIterator<string> {
    for (const map of this.#maps) {
      yield* map.keys();
    }
  }
  public *values(): MapIterator<V> {
    for (const map of this.#maps) {
      yield* map.values();
    }
  }
  public [Symbol.iterator](): MapIterator<[string, V]> {
    return this.entries();
  }
  public forEach(callback: (value: V, key: string, map: ReadonlyMap<string, V>) => void): void {
    for (const [key, value] of this.entries()) {
      callback(value, key, this);
    }
  }
}

export function frameIndexOf(
  document: Pick<SegmentationDocument, "frames" | "videos">,
): FrameIndex {
  const cached = frameIndexes.get(document.frames);
  if (
    cached?.length === document.frames.length &&
    cached.videos === document.videos &&
    cached.videosLength === document.videos.length
  ) {
    return cached.index;
  }
  // A merged table names each camera's list and its version: only changed cameras are rebuilt.
  const table = sourceFrameTable(document.frames);
  if (table) {
    const parts: VideoFrameIndex[] = [];
    const framesByVideo = new Map<string, SegmentationFrame[]>();
    const framesOfVideo = new Map<string, SegmentationFrame[]>();
    const frameByVideoIndex = new Map<string, Map<number, SegmentationFrame>>();
    for (const [videoId, { frames, version }] of table) {
      let part = videoFrameIndexes.get(frames);
      if (part?.version !== version) {
        part = {
          version,
          index: (part && appendedVideoIndex(part.index, frames)) ?? videoFrameIndexOf(frames),
        };
        videoFrameIndexes.set(frames, part);
      }
      parts.push(part.index);
      framesByVideo.set(videoId, part.index.sorted);
      framesOfVideo.set(videoId, part.index.ofVideo);
      frameByVideoIndex.set(videoId, part.index.byIndex);
    }
    const index: FrameIndex = {
      frameById: new CameraMaps(parts.map((part) => part.byId)),
      videoById: new Map(document.videos.map((video) => [video.id, video])),
      framesByVideo,
      positionById: new CameraMaps(parts.map((part) => part.positions)),
      framesOfVideo,
      frameByVideoIndex,
    };
    frameIndexes.set(document.frames, {
      length: document.frames.length,
      videos: document.videos,
      videosLength: document.videos.length,
      index,
    });
    return index;
  }
  const frameById = new Map<string, SegmentationFrame>();
  const byVideo = new Map<string, SegmentationFrame[]>();
  const frameByVideoIndex = new Map<string, Map<number, SegmentationFrame>>();
  for (const frame of document.frames) {
    frameById.set(frame.id, frame);
    const list = byVideo.get(frame.videoId);
    if (list) {
      list.push(frame);
    } else {
      byVideo.set(frame.videoId, [frame]);
    }
    let byIndex = frameByVideoIndex.get(frame.videoId);
    if (!byIndex) {
      byIndex = new Map();
      frameByVideoIndex.set(frame.videoId, byIndex);
    }
    if (!byIndex.has(frame.index)) {
      byIndex.set(frame.index, frame);
    }
  }
  const framesByVideo = new Map<string, SegmentationFrame[]>();
  const positionById = new Map<string, number>();
  for (const [videoId, list] of byVideo) {
    const sorted = sortCameraFrames(list);
    framesByVideo.set(videoId, sorted);
    sorted.forEach((frame, position) => positionById.set(frame.id, position));
  }
  const index: FrameIndex = {
    frameById,
    videoById: new Map(document.videos.map((video) => [video.id, video])),
    framesByVideo,
    positionById,
    framesOfVideo: byVideo,
    frameByVideoIndex,
  };
  frameIndexes.set(document.frames, {
    length: document.frames.length,
    videos: document.videos,
    videosLength: document.videos.length,
    index,
  });
  return index;
}

const instancesByClassCache = new WeakMap<
  readonly SegmentationInstance[],
  Map<string, SegmentationInstance[]>
>();

export function instancesByClass(
  instances: readonly SegmentationInstance[],
): Map<string, SegmentationInstance[]> {
  const cached = instancesByClassCache.get(instances);
  if (cached) {
    return cached;
  }
  const grouped = new Map<string, SegmentationInstance[]>();
  for (const instance of instances) {
    const list = grouped.get(instance.classId);
    if (list) {
      list.push(instance);
    } else {
      grouped.set(instance.classId, [instance]);
    }
  }
  instancesByClassCache.set(instances, grouped);
  return grouped;
}

type StripCacheEntry = {
  frames: readonly SegmentationFrame[];
  length: number;
  /** Which cells are loaded depends on the host's loaders. */
  sourceFrames: SourceFrameLoaders;
  version: number;
  cells: Map<string, CameraStripCell[]>;
};

/** Per summary table: cells by instance and shown frame. */
const stripCaches = new WeakMap<SegmentationDocument["annotationSummaries"], StripCacheEntry>();
/** The summary table of the newest entry, so the next table can start from its cells. */
let latestStripSummaries: WeakRef<SegmentationDocument["annotationSummaries"]> | undefined;

/**
 * The cells of `previous` that a new summary table leaves as they were: those whose frames hold
 * none of the changed keys of their instance. Undefined when the change is not known.
 */
function carriedCells(
  previous: StripCacheEntry,
  from: SegmentationDocument["annotationSummaries"],
  to: SegmentationDocument["annotationSummaries"],
): Map<string, CameraStripCell[]> | undefined {
  const changed = tableKeysChangedSince(from, to);
  if (!changed) {
    return undefined;
  }
  const framesByInstance = new Map<string, Set<string>>();
  for (const key of changed) {
    const [frameId, instanceId] = JSON.parse(key) as [string, string];
    let frames = framesByInstance.get(instanceId);
    if (!frames) {
      frames = new Set();
      framesByInstance.set(instanceId, frames);
    }
    frames.add(frameId);
  }
  const cells = new Map<string, CameraStripCell[]>();
  for (const [key, list] of previous.cells) {
    const frames = framesByInstance.get(key.slice(0, key.indexOf("\u0000")));
    if (!frames || !list.some((cell) => cell.frameId != undefined && frames.has(cell.frameId))) {
      cells.set(key, list);
    }
  }
  return cells;
}

/**
 * One camera's ±20 cells for an instance around the frame it shows, from the frame index.
 * Cached until the summaries, the frame list or what the frame loaders have read change.
 */
export function cameraStripCells(
  document: Pick<SegmentationDocument, "frames" | "videos" | "annotationSummaries">,
  instanceId: string,
  frameId: string,
  sourceFrames: SourceFrameLoaders,
): CameraStripCell[] {
  let entry = stripCaches.get(document.annotationSummaries);
  const version = sourceFrames.version();
  const reusable = (candidate: StripCacheEntry | undefined): candidate is StripCacheEntry =>
    candidate?.frames === document.frames &&
    candidate.length === document.frames.length &&
    candidate.sourceFrames === sourceFrames &&
    candidate.version === version;
  if (!reusable(entry)) {
    // A table derived from the last one (an edit, propagated results) keeps the cells of the
    // frames it did not change, instead of every row's strip being worked out again.
    const previousSummaries = latestStripSummaries?.deref();
    const previous = previousSummaries ? stripCaches.get(previousSummaries) : undefined;
    entry = {
      frames: document.frames,
      length: document.frames.length,
      sourceFrames,
      version,
      cells:
        (reusable(previous)
          ? carriedCells(previous, previousSummaries!, document.annotationSummaries)
          : undefined) ?? new Map(),
    };
    stripCaches.set(document.annotationSummaries, entry);
    latestStripSummaries = new WeakRef(document.annotationSummaries);
  }
  const key = `${instanceId}\u0000${frameId}`;
  const cached = entry.cells.get(key);
  if (cached) {
    return cached;
  }
  const index = frameIndexOf(document);
  const frame = index.frameById.get(frameId);
  const position = index.positionById.get(frameId);
  const sorted = frame ? index.framesByVideo.get(frame.videoId) : undefined;
  const cells =
    frame && sorted && position != undefined
      ? cameraFrameStrip({
          frames: sorted,
          presorted: { center: position },
          currentFrameId: frameId,
          isAnnotated: (id) =>
            summaryHasGeometry(document.annotationSummaries[frameInstanceKey(id, instanceId)]),
          isLoaded: sourceFrames.get(frame.videoId)?.isLoaded,
        })
      : [];
  entry.cells.set(key, cells);
  return cells;
}
