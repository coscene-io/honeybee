// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { createStore } from "zustand/vanilla";

import { type TopicFrames, topicFrameIndex } from "../frameIndex";
import { frameOfKey } from "../frameWindows";
import {
  type MaskOverlayControls,
  type MaskOverlayDisplay,
  type SegmentationMaskGeometry,
  type SegmentationMaskOverlay,
  type SegmentationMaskOverlaySource,
  type SegmentationMaskStyle,
} from "../imageSource";
import type { LiveSegmentationService } from "../liveService";
import { clearMaskGeometryCaches, maskOf } from "../maskGeometry";
import { OVERLAY_COLORS, instanceStyles } from "../overlayColors";
import type { SegmentationRuntime, SegmentationSession } from "../runtime";
import { tableKeysChangedSince, frameInstanceKey } from "../service";
import type {
  FrameInstance,
  SegmentationDocument,
  SegmentationFrame,
  SegmentationStore,
} from "../types";
import { MAX_MASK_SLOTS } from "./maskPlanes";

/** Read-only overlay opacity (no session open); the editor's own slider drives it otherwise. */
const PREVIEW_OPACITY = 0.45;
/** Initial opacity of the editor's mask slider. */
export const DEFAULT_EDITOR_OPACITY = 0.5;

const DEFAULT_CONTROLS: MaskOverlayDisplay = {
  opacity: DEFAULT_EDITOR_OPACITY,
  peekOriginal: false,
};

export function createMaskOverlayControls(): MaskOverlayControls {
  return createStore<MaskOverlayDisplay>(() => DEFAULT_CONTROLS);
}

/** Index of the first time strictly after `time`, by binary search (times.length when none). */
function firstAfter(times: readonly bigint[], time: bigint): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid]! <= time) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function hexColor(hex: string | undefined): [number, number, number] {
  const match =
    /^#?([0-9a-f]{6})$/i.exec(hex ?? "") ?? /^#([0-9a-f]{6})$/i.exec(OVERLAY_COLORS.unclassified)!;
  const value = parseInt(match[1]!, 16);
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

type CachedGeometry = {
  doc: SegmentationDocument;
  frameId: string;
  instances: SegmentationDocument["instances"];
  /** The observation key of each instance on this frame, in `instances` order. */
  keys: string[];
  /** What each key held when the geometry was built, by identity (observations are immutable). */
  observations: (FrameInstance | undefined)[];
  geometry?: SegmentationMaskGeometry;
};

/** Same instance ids in the same order: the observation keys of a frame are unchanged. */
function sameInstanceIds(
  left: SegmentationDocument["instances"],
  right: SegmentationDocument["instances"],
): boolean {
  return (
    left === right ||
    (left.length === right.length &&
      left.every((instance, slot) => instance.id === right[slot]!.id))
  );
}

/** `upcoming` answers kept for reuse (a few per Image panel); past this the oldest is dropped. */
const SCAN_LIMIT = 64;

/** Frames whose geometry id survives document changes; past this the oldest-used is dropped. */
const LAST_GEOMETRY_LIMIT = 2048;

export type MaskOverlaySourceStats = {
  truncatedFrames: number;
  sizeMismatches: number;
  /** Geometry ids handed out; a steady document should stop growing this. */
  idsIssued: number;
  /** Frames whose geometry was rebuilt from the document; a new document rebuilds only its changes. */
  framesBuilt: number;
};

/**
 * Reads the shared segmentation session: the editing runtime when the session is open, otherwise
 * the read-only preview runtime. Mask observations only; polygons stay on the SVG layer.
 */
export function createMaskOverlaySource({
  session: sessionStore,
}: {
  session: SegmentationSession;
}): SegmentationMaskOverlaySource & {
  stats: MaskOverlaySourceStats;
} {
  let nextId = 1;
  let topics: Map<string, TopicFrames> | undefined;
  /**
   * Geometry per topic + log time and what it was built from. A new document (one per propagated
   * result) only invalidates the frames whose observations it replaced: the others are checked
   * by identity, one lookup per instance, instead of being rebuilt.
   */
  const geometries = new Map<string, CachedGeometry>();
  /**
   * Last geometry per topic + log time. It outlives document changes, so registering frames during
   * playback (a new frame list every frame) keeps ids, and so the built bit planes, of unchanged
   * frames. Any change of size, instances or counts gets a new id. An LRU bounded by
   * LAST_GEOMETRY_LIMIT, so switching records does not keep every frame ever shown.
   */
  const lastGeometry = new Map<string, SegmentationMaskGeometry>();
  const stats: MaskOverlaySourceStats = {
    truncatedFrames: 0,
    sizeMismatches: 0,
    idsIssued: 0,
    framesBuilt: 0,
  };

  function state(): SegmentationStore | undefined {
    const session = sessionStore.getState();
    const runtime: SegmentationRuntime | undefined = session.open
      ? session.runtime
      : session.previewRuntime;
    return runtime?.store.getState();
  }

  /** Frames changed between two annotation tables, per older table, for the newest table asked. */
  let changes:
    | {
        to: SegmentationDocument["annotations"];
        byFrom: Map<SegmentationDocument["annotations"], ReadonlySet<string> | undefined>;
      }
    | undefined;
  function changedFrames(
    from: SegmentationDocument["annotations"],
    to: SegmentationDocument["annotations"],
  ): ReadonlySet<string> | undefined {
    if (changes?.to !== to) {
      changes = { to, byFrom: new Map() };
    }
    if (!changes.byFrom.has(from)) {
      const keys = tableKeysChangedSince(from, to);
      changes.byFrom.set(from, keys && new Set([...keys].map(frameOfKey)));
    }
    return changes.byFrom.get(from);
  }
  /**
   * Last `upcoming` answer per query. An Image panel asks on every document change, and one
   * without masks asks for its whole topic; while the changed frames are on other topics (a run
   * propagating on another camera) the answer stands without visiting a frame.
   */
  const scans = new Map<
    string,
    { doc: SegmentationDocument; entry: TopicFrames; result: SegmentationMaskGeometry[] }
  >();
  const topicFrameIds = new WeakMap<TopicFrames, Set<string>>();
  function scanStillValid(
    scan: { doc: SegmentationDocument; entry: TopicFrames },
    doc: SegmentationDocument,
    entry: TopicFrames,
  ): boolean {
    if (scan.entry !== entry || !sameInstanceIds(scan.doc.instances, doc.instances)) {
      return false;
    }
    const changed = changedFrames(scan.doc.annotations, doc.annotations);
    if (!changed) {
      return false;
    }
    let ids = topicFrameIds.get(entry);
    if (!ids) {
      ids = new Set(entry.frames.map((frame) => frame.id));
      topicFrameIds.set(entry, ids);
    }
    for (const id of changed) {
      if (ids.has(id)) {
        return false;
      }
    }
    return true;
  }

  /**
   * The shared frame index. Geometry is keyed by topic and log time and checked against the frame
   * and its observations, so it stays valid when frames are registered: playback registers a
   * window at a time, and rebuilding every cached frame then stalls the picture.
   */
  function index(doc: SegmentationDocument): Map<string, TopicFrames> {
    topics = topicFrameIndex(doc);
    return topics;
  }

  function geometryOf(
    doc: SegmentationDocument,
    topic: string,
    frame: SegmentationFrame,
  ): SegmentationMaskGeometry | undefined {
    const cacheKey = `${topic}\u0000${frame.logTimeNs}`;
    const cached = geometries.get(cacheKey);
    if (cached?.doc === doc) {
      return cached.geometry;
    }
    const sameKeys =
      cached?.frameId === frame.id && sameInstanceIds(cached.instances, doc.instances);
    // Usually the document is one patch newer: its lineage names the frames it changed. Otherwise
    // compare this frame's observations by identity.
    const changed = sameKeys ? changedFrames(cached.doc.annotations, doc.annotations) : undefined;
    if (
      sameKeys &&
      (changed
        ? !changed.has(frame.id)
        : cached.keys.every((key, slot) => doc.annotations[key] === cached.observations[slot]))
    ) {
      cached.doc = doc;
      cached.instances = doc.instances;
      return cached.geometry;
    }
    const keys = sameKeys
      ? cached.keys
      : doc.instances.map((instance) => frameInstanceKey(frame.id, instance.id));
    const observations = keys.map((key) => doc.annotations[key]);
    stats.framesBuilt++;
    const instanceIds: string[] = [];
    const counts: string[] = [];
    let width = 0;
    let height = 0;
    for (const [slot, instance] of doc.instances.entries()) {
      const mask = maskOf(observations[slot]);
      if (!mask) {
        continue;
      }
      if (instanceIds.length === 0) {
        width = mask.width;
        height = mask.height;
      } else if (mask.width !== width || mask.height !== height) {
        // One frame has one decoded size; never stretch a mask bound to another size.
        stats.sizeMismatches++;
        continue;
      }
      if (instanceIds.length === MAX_MASK_SLOTS) {
        stats.truncatedFrames++;
        break;
      }
      instanceIds.push(instance.id);
      counts.push(mask.counts);
    }
    let geometry: SegmentationMaskGeometry | undefined;
    if (instanceIds.length > 0) {
      const previous = lastGeometry.get(cacheKey);
      const same =
        previous?.width === width &&
        previous.height === height &&
        previous.counts.length === counts.length &&
        previous.instanceIds.length === instanceIds.length &&
        previous.counts.every((value, slot) => value === counts[slot]) &&
        previous.instanceIds.every((value, slot) => value === instanceIds[slot]);
      if (!same) {
        stats.idsIssued++;
      }
      geometry = same
        ? previous
        : { id: nextId++, topic, logTimeNs: frame.logTimeNs, width, height, instanceIds, counts };
    }
    geometries.delete(cacheKey);
    if (geometries.size >= LAST_GEOMETRY_LIMIT) {
      geometries.delete(geometries.keys().next().value!);
    }
    geometries.set(cacheKey, {
      doc,
      frameId: frame.id,
      instances: doc.instances,
      keys,
      observations,
      geometry,
    });
    if (geometry) {
      lastGeometry.delete(cacheKey);
      lastGeometry.set(cacheKey, geometry);
      if (lastGeometry.size > LAST_GEOMETRY_LIMIT) {
        lastGeometry.delete(lastGeometry.keys().next().value!);
      }
    }
    return geometry;
  }

  /**
   * Last style per geometry and the inputs it was computed from. Every Image panel asks for its
   * frame's style on every render frame; without this each call rebuilt two Maps and four arrays.
   */
  const styles = new WeakMap<
    MaskOverlayDisplay,
    WeakMap<SegmentationMaskGeometry, { inputs: readonly unknown[]; style: SegmentationMaskStyle }>
  >();

  function styleOf(
    store: SegmentationStore,
    doc: SegmentationDocument,
    geometry: SegmentationMaskGeometry,
    controls: MaskOverlayDisplay,
  ): SegmentationMaskStyle {
    const session = sessionStore.getState();
    let panelStyles = styles.get(controls);
    if (panelStyles == undefined) {
      panelStyles = new WeakMap();
      styles.set(controls, panelStyles);
    }
    const inputs = [
      session.open,
      store.viewMode,
      store.focus,
      store.selection,
      doc.classes,
      doc.instances,
    ] as const;
    const cached = panelStyles.get(geometry);
    if (cached?.inputs.every((value, index) => value === inputs[index]) === true) {
      return cached.style;
    }
    const style = computeStyle(store, doc, geometry, { editing: session.open, controls });
    panelStyles.set(geometry, { inputs, style });
    return style;
  }

  function computeStyle(
    store: SegmentationStore,
    doc: SegmentationDocument,
    geometry: SegmentationMaskGeometry,
    { editing, controls }: { editing: boolean; controls: MaskOverlayDisplay },
  ): SegmentationMaskStyle {
    const hiddenAll = editing && (store.viewMode === "original" || controls.peekOriginal);
    const instanceTable = instanceStyles(doc);
    const matches = (ref: { type: string; id: string } | undefined, instanceId: string) =>
      ref != undefined &&
      ((ref.type === "instance" && ref.id === instanceId) ||
        (ref.type === "class" && instanceTable.get(instanceId)?.classId === ref.id));
    return {
      colors: geometry.instanceIds.map((id) => hexColor(instanceTable.get(id)?.color)),
      visible: geometry.instanceIds.map(
        (id) => !hiddenAll && (!editing || store.viewMode === "all" || matches(store.focus, id)),
      ),
      selected: geometry.instanceIds.map(
        (id) =>
          editing && (matches(store.focus, id) || store.selection.some((ref) => matches(ref, id))),
      ),
      opacity: editing ? controls.opacity : PREVIEW_OPACITY,
    };
  }

  return {
    stats,
    expects(topic) {
      const current = sessionStore.getState();
      const runtime = current.open ? current.runtime : current.previewRuntime;
      const service = runtime?.service as Partial<LiveSegmentationService> | undefined;
      return service?.timelineHasTopic?.(topic) === true;
    },
    frame(topic, logTimeNs, controls = DEFAULT_CONTROLS) {
      const store = state();
      const doc = store?.document;
      if (!store || !doc) {
        return undefined;
      }
      const entry = index(doc).get(topic);
      const position = entry?.byLogTime.get(logTimeNs);
      const frame = position == undefined ? undefined : entry!.frames[position];
      const geometry = frame ? geometryOf(doc, topic, frame) : undefined;
      return geometry ? { geometry, style: styleOf(store, doc, geometry, controls) } : undefined;
    },
    upcoming(topic, logTimeNs, { minFrames, maxFrames, horizonNs }) {
      const doc = state()?.document;
      if (!doc) {
        return [];
      }
      const entry = index(doc).get(topic);
      if (!entry) {
        return [];
      }
      const scanKey = `${topic}\u0000${logTimeNs}\u0000${minFrames}\u0000${maxFrames}\u0000${horizonNs}`;
      const scan = scans.get(scanKey);
      if (scan && (scan.doc === doc || scanStillValid(scan, doc, entry))) {
        scan.doc = doc;
        return scan.result;
      }
      const time = BigInt(logTimeNs);
      // The displayed frame, or (between registered frames) the slot before the next later one.
      const start = entry.byLogTime.get(logTimeNs) ?? firstAfter(entry.times, time) - 1;
      const out: SegmentationMaskGeometry[] = [];
      const until = time + horizonNs;
      for (let i = start + 1; i < entry.frames.length && i <= start + maxFrames; i++) {
        if (i > start + minFrames && entry.times[i]! > until) {
          break;
        }
        const geometry = geometryOf(doc, topic, entry.frames[i]!);
        if (geometry) {
          out.push(geometry);
        }
      }
      scans.delete(scanKey);
      scans.set(scanKey, { doc, entry, result: out });
      if (scans.size > SCAN_LIMIT) {
        scans.delete(scans.keys().next().value!);
      }
      return out;
    },
  };
}

/**
 * Publishes the session's masks to every Image panel of a host, until the returned function is
 * called.
 */
export function installMaskOverlaySource({
  session,
  overlay,
}: {
  session: SegmentationSession;
  overlay: SegmentationMaskOverlay;
}): () => void {
  overlay.set(createMaskOverlaySource({ session }));
  let unsubscribeRuntime: (() => void) | undefined;
  let watched: SegmentationRuntime | undefined;
  const invalidate = () => {
    overlay.invalidate();
  };
  const watch = () => {
    const state = session.getState();
    const runtime = state.open ? state.runtime : state.previewRuntime;
    if (runtime !== watched) {
      if (watched != undefined) {
        // Another recording (or none): the decoded masks of the previous one are dead weight.
        clearMaskGeometryCaches();
      }
      unsubscribeRuntime?.();
      watched = runtime;
      const unsubscribeStore = runtime?.store.subscribe((next, previous) => {
        if (
          next.document !== previous.document ||
          next.viewMode !== previous.viewMode ||
          next.focus !== previous.focus ||
          next.selection !== previous.selection
        ) {
          invalidate();
        }
      });
      // `expects` follows the timeline, which can learn a camera has annotations before any of
      // its frames are loaded.
      const unsubscribeTimeline = (
        runtime?.service as Partial<LiveSegmentationService> | undefined
      )?.subscribeTimeline?.(invalidate);
      unsubscribeRuntime =
        runtime == undefined
          ? undefined
          : () => {
              unsubscribeStore?.();
              unsubscribeTimeline?.();
            };
    }
    invalidate();
  };
  watch();
  const unsubscribeSession = session.subscribe((next, previous) => {
    if (
      next.open !== previous.open ||
      next.runtime !== previous.runtime ||
      next.previewRuntime !== previous.previewRuntime
    ) {
      watch();
    }
  });
  return () => {
    unsubscribeSession();
    unsubscribeRuntime?.();
    unsubscribeRuntime = undefined;
    overlay.set(undefined);
  };
}
