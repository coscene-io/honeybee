// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { truncateToMicros } from "./frameTime";
import { summaryHasGeometry } from "./maskGeometry";
import { frameIndexOf } from "./segmentationTreeIndex";
import { frameInstanceKey } from "./service";
import type { SegmentationDocument, SegmentationFrame } from "./types";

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
   * Stretches of consecutive annotated frames, by the camera's frame rate. Ascending and apart; a
   * lone frame has both ends equal.
   */
  segments: TimelineSpan[];
  /** The camera's frame interval, to tell frames next to the clock from far ones. */
  framePeriodMicros: bigint;
  /** Undefined when the server merged frames into longer spans, which hides their number. */
  frameCount: number | undefined;
};

/** Enough cells for a sidebar-wide bar; more would be thinner than a pixel. */
const CELLS = 160;

type TimelinePointBase = {
  /** Point timestamps from the server timeline, deduplicated and ascending. */
  times: bigint[];
  timeSet: Set<bigint>;
  /** Cached full AnnotationCoverage when no local edits differ from the server timeline. */
  cached?: {
    startMicros: bigint;
    durationMicros: number;
    framePeriodMicros: bigint;
    coverage: AnnotationCoverage;
  };
};

const pointBases = new WeakMap<readonly TimelineSpan[], TimelinePointBase | "merged">();

function pointBaseOf(serverSpans: readonly TimelineSpan[]): TimelinePointBase | undefined {
  const cached = pointBases.get(serverSpans);
  if (cached === "merged") {
    return undefined;
  }
  if (cached) {
    return cached;
  }
  const timeSet = new Set<bigint>();
  for (const { fromMicros, toMicros } of serverSpans) {
    if (fromMicros !== toMicros) {
      pointBases.set(serverSpans, "merged");
      return undefined;
    }
    timeSet.add(fromMicros);
  }
  const times = [...timeSet].sort(compareMicros);
  const base: TimelinePointBase = { times, timeSet };
  pointBases.set(serverSpans, base);
  return base;
}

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
  const listedFrames = index.framesByVideo.get(videoId) ?? [];
  const durationMicros = (index.videoById.get(videoId)?.durationSec ?? 0) * 1e6;
  const startMicros = truncateToMicros(startNs);
  const framePeriodMicros = framePeriodOf(
    index.videoById.get(videoId)?.fps ?? 0,
    listedFrames,
    durationMicros,
  );
  const serverSpans = byVideo.get(videoId)?.get(instanceId);
  const pointBase = serverSpans ? pointBaseOf(serverSpans) : undefined;
  if (pointBase) {
    // Fast path for point-range timelines (the live backend): check whether any listed frame's
    // summary actually disagrees with the server timeline before rebuilding and sorting all spans.
    let differs = false;
    for (const frame of listedFrames) {
      const micros = truncateToMicros(frame.logTimeNs);
      const hasHere = summaryHasGeometry(
        document.annotationSummaries[frameInstanceKey(frame.id, instanceId)],
      );
      if (hasHere !== pointBase.timeSet.has(micros)) {
        differs = true;
        break;
      }
    }
    if (!differs) {
      if (
        pointBase.cached?.startMicros === startMicros &&
        pointBase.cached.durationMicros === durationMicros &&
        pointBase.cached.framePeriodMicros === framePeriodMicros
      ) {
        return pointBase.cached.coverage;
      }
      const cells = new Set<number>();
      const cellOf = (micros: bigint) =>
        Math.min(
          CELLS - 1,
          Math.max(
            0,
            Math.floor((Number(micros - startMicros) / Math.max(1, durationMicros)) * CELLS),
          ),
        );
      const maxGap = framePeriodMicros > 0n ? (framePeriodMicros * 3n) / 2n : undefined;
      const segments: TimelineSpan[] = [];
      for (const micros of pointBase.times) {
        cells.add(cellOf(micros));
        const last = segments.at(-1);
        if (last && (maxGap == undefined || micros - last.toMicros <= maxGap)) {
          last.toMicros = micros;
        } else {
          segments.push({ fromMicros: micros, toMicros: micros });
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
      const coverage: AnnotationCoverage = {
        runs,
        times: pointBase.times,
        segments,
        framePeriodMicros,
        frameCount: pointBase.times.length,
      };
      pointBase.cached = { startMicros, durationMicros, framePeriodMicros, coverage };
      return coverage;
    }
  }
  const times = new Set<bigint>();
  const listed = new Set<bigint>();
  for (const frame of listedFrames) {
    const micros = truncateToMicros(frame.logTimeNs);
    listed.add(micros);
    if (summaryHasGeometry(document.annotationSummaries[frameInstanceKey(frame.id, instanceId)])) {
      times.add(micros);
    }
  }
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
  /** Starts of merged spans: in `times` to seek to, but the span itself covers them. */
  const spanStarts = new Set<bigint>();
  let merged = false;
  for (const { fromMicros, toMicros } of serverSpans ?? []) {
    if (fromMicros !== toMicros) {
      merged = true;
      times.add(fromMicros);
      spanStarts.add(fromMicros);
      spans.push({ fromMicros, toMicros });
      mark(fromMicros, toMicros);
    } else if (!listed.has(fromMicros)) {
      times.add(fromMicros);
    }
  }
  for (const micros of times) {
    if (!spanStarts.has(micros)) {
      spans.push({ fromMicros: micros, toMicros: micros });
    }
    mark(micros, micros);
  }
  const segments = segmentSpans(
    merged
      ? trimDeleted(
          spans,
          listedFrames,
          (frame) =>
            summaryHasGeometry(
              document.annotationSummaries[frameInstanceKey(frame.id, instanceId)],
            ),
          framePeriodMicros,
        )
      : spans,
    framePeriodMicros,
  );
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
    framePeriodMicros,
    frameCount: merged ? undefined : times.size,
  };
}

/**
 * The camera's frame interval: from its frame rate when the video has one (the live document has
 * none), else the median gap between the frames listed so far, else two bar cells. Zero when none
 * of them is known.
 */
function framePeriodOf(
  fps: number,
  frames: readonly SegmentationFrame[],
  durationMicros: number,
): bigint {
  if (fps > 0) {
    return BigInt(Math.round(1e6 / fps));
  }
  const median = medianGapOf(frames);
  return median ?? BigInt(Math.round((durationMicros / CELLS) * 2));
}

const medianGaps = new WeakMap<readonly SegmentationFrame[], bigint | undefined>();

/** The median gap between listed frames, undefined with fewer than two. Cached per frame list. */
function medianGapOf(frames: readonly SegmentationFrame[]): bigint | undefined {
  if (medianGaps.has(frames)) {
    return medianGaps.get(frames);
  }
  const times = frames.map((frame) => truncateToMicros(frame.logTimeNs)).sort(compareMicros);
  const gaps: bigint[] = [];
  for (let i = 1; i < times.length; i++) {
    const gap = times[i]! - times[i - 1]!;
    if (gap > 0n) {
      gaps.push(gap);
    }
  }
  const median =
    gaps.length > 0 ? gaps.sort(compareMicros)[Math.floor(gaps.length / 2)] : undefined;
  medianGaps.set(frames, median);
  return median;
}

const compareMicros = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

const byStart = (a: TimelineSpan, b: TimelineSpan) => compareMicros(a.fromMicros, b.fromMicros);

/**
 * Joins spans whose frames follow each other: a gap of up to one and a half frame intervals is no
 * missing frame. (A shown bar cell is no measure: it is wider than a frame on a long recording
 * and narrower on a short one.) With no known frame interval (zero) nothing tells frames apart, so
 * everything is one stretch.
 */
export function segmentSpans(
  spans: readonly TimelineSpan[],
  framePeriodMicros: bigint,
): TimelineSpan[] {
  const maxGap = framePeriodMicros > 0n ? (framePeriodMicros * 3n) / 2n : undefined;
  const segments: TimelineSpan[] = [];
  for (const span of [...spans].sort(byStart)) {
    const last = segments.at(-1);
    if (last && (maxGap == undefined || span.fromMicros - last.toMicros <= maxGap)) {
      if (span.toMicros > last.toMicros) {
        last.toMicros = span.toMicros;
      }
    } else {
      segments.push({ ...span });
    }
  }
  return segments;
}

/**
 * The ends of a span the server merged may be listed frames deleted here since: move such an end
 * inwards to the next listed frame with geometry, so a jump never lands on a frame that is gone.
 * A span with no such frame inside keeps its ends: what lies there is not listed.
 */
function trimDeleted(
  spans: readonly TimelineSpan[],
  frames: readonly SegmentationFrame[],
  hasGeometry: (frame: SegmentationFrame) => boolean,
  framePeriodMicros: bigint,
): TimelineSpan[] {
  const listed = frames
    .map((frame) => ({ micros: truncateToMicros(frame.logTimeNs), alive: hasGeometry(frame) }))
    .sort((a, b) => compareMicros(a.micros, b.micros));
  const deleted = new Set(listed.filter((frame) => !frame.alive).map((frame) => frame.micros));
  const alive = listed.filter((frame) => frame.alive).map((frame) => frame.micros);
  const maxGap = (framePeriodMicros * 3n) / 2n;
  /** Whether the listed frames follow each other from one end of the span to the other. */
  const listedThroughout = (from: bigint, to: bigint) => {
    if (framePeriodMicros <= 0n) {
      return false;
    }
    let previous = from;
    for (const { micros } of listed) {
      if (micros < from || micros > to) {
        continue;
      }
      if (micros - previous > maxGap) {
        return false;
      }
      previous = micros;
    }
    return to - previous <= maxGap;
  };
  /**
   * The first frame with geometry from a deleted end towards `limit`, passing only listed frames
   * that follow each other: across a gap the unlisted frames may hold annotations, so the end stays.
   */
  const nextAlive = (
    edge: bigint,
    limit: bigint,
    ordered: readonly { micros: bigint; alive: boolean }[],
  ): bigint | undefined => {
    const forward = limit > edge;
    let previous = edge;
    for (const { micros, alive: withGeometry } of ordered) {
      const distance = forward ? micros - edge : edge - micros;
      if (distance <= 0n) {
        continue;
      }
      if ((forward ? micros > limit : micros < limit) || framePeriodMicros <= 0n) {
        return undefined;
      }
      const step = forward ? micros - previous : previous - micros;
      if (step > maxGap) {
        return undefined;
      }
      if (withGeometry) {
        return micros;
      }
      previous = micros;
    }
    return undefined;
  };
  return spans.flatMap((span) => {
    if (span.fromMicros === span.toMicros) {
      return [span];
    }
    const { fromMicros, toMicros } = span;
    // Where the listed frames cover the span without a gap every frame is known: none left means
    // the span is gone. Across a gap the unlisted frames may still hold annotations.
    if (
      listedThroughout(fromMicros, toMicros) &&
      !alive.some((micros) => micros >= fromMicros && micros <= toMicros)
    ) {
      return [];
    }
    const from = deleted.has(fromMicros)
      ? (nextAlive(fromMicros, toMicros, listed) ?? fromMicros)
      : fromMicros;
    const to = deleted.has(toMicros)
      ? (nextAlive(toMicros, from, [...listed].reverse()) ?? toMicros)
      : toMicros;
    return [{ fromMicros: from, toMicros: to }];
  });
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

/** Where to go from the clock: the nearest start or end of a stretch of annotations. */
export type AnnotationJump = "previous" | "next";

/**
 * The log time to seek to for a jump to the start or end of the stretch before or after the
 * clock; undefined when there is none that way. The camera may show a frame a little before the
 * clock (cameras differ in rate): for "previous" that frame is where the user is, or it would
 * return to the edge already on screen. "Next" goes by the clock.
 */
export function annotationJumpTarget(
  { segments, framePeriodMicros }: AnnotationCoverage,
  jump: AnnotationJump,
  clockNs: bigint | undefined,
  shownNs?: bigint,
): bigint | undefined {
  if (clockNs == undefined) {
    return undefined;
  }
  let at = truncateToMicros(clockNs);
  if (jump === "previous" && shownNs != undefined) {
    const shown = truncateToMicros(shownNs);
    if (shown <= at && at - shown <= framePeriodMicros * 2n) {
      at = shown;
    }
  }
  const edges: bigint[] = [];
  for (const { fromMicros, toMicros } of segments) {
    edges.push(fromMicros);
    if (toMicros !== fromMicros) {
      edges.push(toMicros);
    }
  }
  const target =
    jump === "next" ? edges.find((edge) => edge > at) : edges.filter((edge) => edge < at).at(-1);
  // Wire times are cut to microseconds: aim at the end of that microsecond (see above).
  return target == undefined ? undefined : target * 1000n + 999n;
}
