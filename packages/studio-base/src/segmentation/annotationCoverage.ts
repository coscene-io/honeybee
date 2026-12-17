// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { truncateToMicros } from "./frameTime";
import { summaryHasGeometry } from "./maskGeometry";
import { frameIndexOf } from "./segmentationTreeIndex";
import { frameInstanceKey } from "./service";
import type { SegmentationDocument } from "./types";

/** Annotated frames of one instance on one camera; a single frame when both ends are equal. */
export type TimelineSpan = { fromMicros: bigint; toMicros: bigint };

/**
 * Where the server has annotations, over the whole recording and by video and instance id. Unlike
 * the document's summaries it does not depend on which source frames have been listed, so it is
 * complete wherever the clock is.
 */
export type RecordTimeline = {
  startNs: bigint;
  byVideo: ReadonlyMap<string, ReadonlyMap<string, readonly TimelineSpan[]>>;
};

export type AnnotationCoverage = {
  /** Stretches to draw, as fractions of the recording. */
  runs: { from: number; to: number }[];
  /** Start of every span, ascending. */
  times: bigint[];
  /**
   * Stretches of annotations, as the bar draws them: spans in neighbouring cells are one segment.
   * Ascending and apart; a lone frame has both ends equal.
   */
  segments: TimelineSpan[];
  /** Undefined when the server merged frames into longer spans, which hides their number. */
  frameCount: number | undefined;
};

/** Enough cells for a sidebar-wide bar; more would be thinner than a pixel. */
const CELLS = 160;

/**
 * The server's timeline with local edits on top: on a listed frame the document knows better, as
 * it has what was drawn or deleted since.
 */
export function annotationCoverage(
  document: SegmentationDocument,
  { startNs, byVideo }: RecordTimeline,
  videoId: string,
  instanceId: string,
): AnnotationCoverage {
  const index = frameIndexOf(document);
  const times = new Set<bigint>();
  const listed = new Set<bigint>();
  for (const frame of index.framesByVideo.get(videoId) ?? []) {
    const micros = truncateToMicros(frame.logTimeNs);
    listed.add(micros);
    if (summaryHasGeometry(document.annotationSummaries[frameInstanceKey(frame.id, instanceId)])) {
      times.add(micros);
    }
  }
  const durationMicros = (index.videoById.get(videoId)?.durationSec ?? 0) * 1e6;
  const startMicros = truncateToMicros(startNs);
  const cells = new Set<number>();
  const cellOf = (micros: bigint) =>
    Math.min(
      CELLS - 1,
      Math.max(0, Math.floor((Number(micros - startMicros) / Math.max(1, durationMicros)) * CELLS)),
    );
  const mark = (from: bigint, to: bigint) => {
    for (let cell = cellOf(from); cell <= cellOf(to); cell++) {
      cells.add(cell);
    }
  };
  const spans: TimelineSpan[] = [];
  let merged = false;
  for (const { fromMicros, toMicros } of byVideo.get(videoId)?.get(instanceId) ?? []) {
    if (fromMicros !== toMicros) {
      merged = true;
      times.add(fromMicros);
      spans.push({ fromMicros, toMicros });
      mark(fromMicros, toMicros);
    } else if (!listed.has(fromMicros)) {
      times.add(fromMicros);
    }
  }
  for (const micros of times) {
    spans.push({ fromMicros: micros, toMicros: micros });
    mark(micros, micros);
  }
  spans.sort((a, b) => (a.fromMicros < b.fromMicros ? -1 : a.fromMicros > b.fromMicros ? 1 : 0));
  const segments: TimelineSpan[] = [];
  for (const span of spans) {
    const last = segments.at(-1);
    if (last && cellOf(span.fromMicros) <= cellOf(last.toMicros) + 1) {
      if (span.toMicros > last.toMicros) {
        last.toMicros = span.toMicros;
      }
    } else {
      segments.push({ ...span });
    }
  }
  const runs: AnnotationCoverage["runs"] = [];
  for (const cell of [...cells].sort((a, b) => a - b)) {
    const last = runs.at(-1);
    if (last?.to === cell / CELLS) {
      last.to = (cell + 1) / CELLS;
    } else {
      runs.push({ from: cell / CELLS, to: (cell + 1) / CELLS });
    }
  }
  return {
    runs,
    times: [...times].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    segments,
    frameCount: merged ? undefined : times.size,
  };
}

const localInstances = new WeakMap<SegmentationDocument["annotations"], Map<string, Set<string>>>();

/** Instances with loaded or locally drawn geometry, by video. One pass per annotation table. */
function localInstancesOf(document: SegmentationDocument): Map<string, Set<string>> {
  let byVideo = localInstances.get(document.annotations);
  if (!byVideo) {
    byVideo = new Map();
    const { frameById } = frameIndexOf(document);
    for (const { frameId, instanceId } of Object.values(document.annotations)) {
      const videoId = frameById.get(frameId)?.videoId;
      if (videoId != undefined) {
        const instances = byVideo.get(videoId);
        if (instances) {
          instances.add(instanceId);
        } else {
          byVideo.set(videoId, new Set([instanceId]));
        }
      }
    }
    localInstances.set(document.annotations, byVideo);
  }
  return byVideo;
}

/** Whether an instance may have anything to list on a camera: on the server, or only here yet. */
export function hasAnnotationCoverage(
  document: SegmentationDocument,
  { byVideo }: RecordTimeline,
  videoId: string,
  instanceId: string,
): boolean {
  return (
    byVideo.get(videoId)?.has(instanceId) === true ||
    localInstancesOf(document).get(videoId)?.has(instanceId) === true
  );
}

/** The annotated time nearest to a position on the bar, as a log time to seek to. */
export function nearestAnnotatedLogTime(
  { times }: AnnotationCoverage,
  startNs: bigint,
  offsetSec: number,
): bigint | undefined {
  const target = truncateToMicros(startNs) + BigInt(Math.round(offsetSec * 1e6));
  const distance = (micros: bigint) => (micros > target ? micros - target : target - micros);
  let best: bigint | undefined;
  for (const micros of times) {
    if (best == undefined || distance(micros) < distance(best)) {
      best = micros;
    }
  }
  // Wire times are cut to microseconds. Aim at the end of that microsecond, or the player would
  // show the frame before.
  return best == undefined ? undefined : best * 1000n + 999n;
}

/** Where to go on one camera's annotations, from the first one to the last. */
export type AnnotationJump = "start" | "end" | "previous" | "next";

/**
 * The log time to seek to for a jump. "previous" and "next" move to the nearest start or end of a
 * stretch of annotations before or after the clock; undefined when there is none that way.
 */
export function annotationJumpTarget(
  { segments }: AnnotationCoverage,
  jump: AnnotationJump,
  clockNs: bigint | undefined,
): bigint | undefined {
  const edges: bigint[] = [];
  for (const { fromMicros, toMicros } of segments) {
    edges.push(fromMicros);
    if (toMicros !== fromMicros) {
      edges.push(toMicros);
    }
  }
  let target: bigint | undefined;
  if (jump === "start") {
    target = edges[0];
  } else if (jump === "end") {
    target = edges.at(-1);
  } else if (clockNs != undefined) {
    const clock = truncateToMicros(clockNs);
    target =
      jump === "next"
        ? edges.find((edge) => edge > clock)
        : edges.filter((edge) => edge < clock).at(-1);
  }
  // Wire times are cut to microseconds: aim at the end of that microsecond (see above).
  return target == undefined ? undefined : target * 1000n + 999n;
}
