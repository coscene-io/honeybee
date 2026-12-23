// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as _ from "lodash-es";
import { v4 as uuidv4 } from "uuid";
import { createStore, StoreApi } from "zustand";

import { getLineColor } from "@foxglove/studio-base/util/plotColors";

import {
  SegmentationError,
  type OperationLabelKey,
  type SegmentationErrorCode,
  segmentationErrorText,
} from "./errors";
import { evictFrames, frameAnnotationKeys, frameOfKey, mergeFrameWindow } from "./frameWindows";
import {
  maskObservation,
  maskOfRuns,
  maskToEditorPolygons,
  mergeObservations,
  polygonObservation,
  polygonsOf,
  runsOfPolygons,
} from "./maskGeometry";
import { normalizedPolygonProblem, type NormalizedPolygonProblem } from "./normalizedPolygon";
import { createPropagationRunner } from "./propagationRunner";
import { SEGMENTATION_WINDOW_SEC, segmentationWindow } from "./segmentationWindow";
import {
  applySegmentationPatch,
  applySegmentationPatches,
  cloneSegmentation,
  frameInstanceKey,
  SegmentationService,
  validateFrameWindow,
} from "./service";
import type { StoreInternals } from "./storeInternals";
import { createSubmissionQueue } from "./submissionQueue";
import {
  CreationTool,
  FrameInstance,
  NormalizedPoint,
  SegmentationDocument,
  SegmentationFrame,
  SegmentationPatch,
  SegmentationNodeRef,
  SegmentationPolygon,
  SegmentationStore,
  StagedOperation,
} from "./types";

const POLYGON_PROBLEMS: Record<NormalizedPolygonProblem, SegmentationErrorCode> = {
  coordinates: "errorPolygonCoordinates",
  vertices: "errorPolygonVertices",
  area: "errorPolygonArea",
};

/** Loaded frame geometry kept in memory (a few KB per mask frame at most). */
const MAX_LOADED_FRAMES = 3000;

/** A stored polygon is complete: at least three vertices enclosing a nonzero area. */
function validateCompletePolygon(points: NormalizedPoint[]) {
  const problem = normalizedPolygonProblem(points);
  if (problem) {
    throw new SegmentationError(POLYGON_PROBLEMS[problem]);
  }
}

/** Where the store keeps what outlives it. Every field is optional; tests pass none. */
export type SegmentationStoreOptions = {
  /**
   * Applied to every document the store publishes, inside the same update, so subscribers never
   * see an unprojected document. Must return its input when there is nothing to change.
   */
  projectDocument?: (document: SegmentationDocument) => SegmentationDocument;
  /** Frames whose geometry stays in memory; farther ones are read again when needed. */
  maxLoadedFrames?: number;
  /** The remembered creation tool (an app setting). Without it the choice lasts for this store. */
  creationToolSetting?: {
    get: () => unknown;
    set: (tool: CreationTool) => void;
  };
};

/** New annotations start with quick annotation; a remembered "polygon" choice is kept. */
function initialCreationTool(
  setting: SegmentationStoreOptions["creationToolSetting"],
): CreationTool {
  try {
    return setting?.get() === "polygon" ? "polygon" : "quick";
  } catch {
    return "quick";
  }
}

/** Keep only existing refs; an explicit frame limits polygon refs to that frame. */
export function filterSegmentationSelection(
  document: SegmentationDocument,
  selection: readonly SegmentationNodeRef[],
  frameId?: string,
): SegmentationNodeRef[] {
  if (selection.length === 0) {
    return [];
  }
  const classes = new Set(document.classes.map((item) => item.id));
  const instances = new Set(document.instances.map((item) => item.id));
  const polygons = new Set(
    Object.values(document.annotations)
      .filter((item) => frameId == undefined || item.frameId === frameId)
      .flatMap((item) => polygonsOf(item).map((polygon) => polygon.id)),
  );
  return selection.filter((node) =>
    node.type === "class"
      ? classes.has(node.id)
      : node.type === "instance"
        ? instances.has(node.id)
        : polygons.has(node.id),
  );
}

/** One independent vanilla Zustand store per record. React consumers use useStore(store, selector). */
export function createSegmentationStore(
  service: SegmentationService,
  options: SegmentationStoreOptions = {},
): StoreApi<SegmentationStore> {
  let base: SegmentationDocument | undefined;
  let windowController: AbortController | undefined;
  /** Background playback reads, keyed by window. Aborted when the store is disposed. */
  const prefetches = new Map<
    string,
    { controller: AbortController; done: Promise<void>; startSec: number; endSec: number }
  >();
  const abortPrefetches = () => {
    for (const { controller } of prefetches.values()) {
      controller.abort();
    }
    prefetches.clear();
  };
  let loadEpoch = 0;
  let capabilityEpoch = 0;
  /** Bumped when initialize replaces the record context: reads and runs from before are void. */
  let documentEpoch = 0;
  /** Acknowledged saves, and the save that last rewrote each annotation key. */
  let saveSeq = 0;
  const savedKeys = new Map<string, number>();
  /** Keys a save rewrote after `seq`: a read that started at `seq` holds pre-save values there. */
  const savedAfter =
    (seq: number) =>
    (key: string): boolean =>
      (savedKeys.get(key) ?? 0) > seq;
  let disposed = false;
  const isDisposed = () => disposed;
  const loadedFrames = new Set<string>();
  /** See `setPlaybackWindow`; bumped when playback jumps rather than moving on to the next window. */
  let playbackWindowSec: number | undefined;
  let playbackEpoch = 0;
  /** Frames that were loaded and then evicted or invalidated; see `unreadSpan`. */
  const droppedFrames = new Set<string>();
  let transaction: { id: string; labelKey: OperationLabelKey } | undefined;
  // Each entry is one immutable command (possibly several grouped operations).
  let redoStack: StagedOperation[][] = [];
  const store = createStore<SegmentationStore>((rawSet, get) => {
    const project = options.projectDocument;
    function set(partial: Partial<SegmentationStore>): void {
      rawSet(
        project && partial.document ? { ...partial, document: project(partial.document) } : partial,
      );
    }
    function assertEditable() {
      if (isDisposed()) {
        throw new SegmentationError("errorDisposed");
      }
      if (["running", "stopping"].includes(get().propagation.status)) {
        throw new SegmentationError("errorStopPropagationBeforeEditing");
      }
    }
    function document(): SegmentationDocument {
      const value = get().document;
      if (!value) {
        throw new SegmentationError("errorNotInitialized");
      }
      return value;
    }
    /**
     * The published frame table. The runtime grows it as cameras register frames, so it can be
     * newer than the base's copy from the last document read or save.
     */
    function sourceFrames(): SegmentationDocument["frames"] {
      return get().document?.frames ?? base?.frames ?? [];
    }
    function frameId(): string {
      const id = get().currentFrameId;
      if (!id) {
        throw new SegmentationError("errorSelectFrame");
      }
      return id;
    }
    function prunedRefs(next: SegmentationDocument) {
      const current = get();
      const focus = filterSegmentationSelection(next, current.focus ? [current.focus] : [])[0];
      return {
        selection: filterSegmentationSelection(next, current.selection, current.currentFrameId),
        focus,
        ...(!focus
          ? {
              editing: false,
              drawing: undefined,
              ...(current.viewMode === "instance" ? { viewMode: "all" as const } : {}),
            }
          : {}),
        // A drawing session ends with its instance (deleted, merged away or undone).
        ...(current.drawing &&
        !next.instances.some((instance) => instance.id === current.drawing!.instanceId)
          ? { drawing: undefined }
          : {}),
      };
    }
    /** Frames with edits that have not been saved: their base geometry must stay. */
    function framesWithUnsavedEdits(): Set<string> {
      const frames = new Set<string>();
      const operations = [
        ...get().submissionQueue.flatMap((batch) =>
          batch.status === "succeeded" ? [] : batch.operations,
        ),
        ...get().stagedOperations,
      ];
      for (const { patch } of operations) {
        for (const key of [
          ...Object.keys(patch.annotations ?? {}),
          ...Object.keys(patch.polygonChanges ?? {}),
        ]) {
          frames.add(frameOfKey(key));
        }
      }
      return frames;
    }
    /**
     * Start of the window that playback (every camera at once) shows: the latest one an image
     * panel reported, else the current frame's. Geometry is kept nearest this window.
     */
    function activeWindowStart(): number | undefined {
      if (playbackWindowSec != undefined) {
        return playbackWindowSec;
      }
      const current = sourceFrames().find((frame) => frame.id === get().currentFrameId);
      return current ? segmentationWindow(current.timestampSec, Infinity).startSec : undefined;
    }
    /** True when a window is the one playback shows or the next one it will show. */
    function nearPlayback(startSec: number, endSec: number): boolean {
      const anchor = activeWindowStart();
      return (
        anchor == undefined ||
        (endSec >= anchor && startSec <= anchor + 2 * SEGMENTATION_WINDOW_SEC)
      );
    }
    /**
     * Which of the `considered` frames fit in `maxLoadedFrames`. The current frame and frames with
     * unsaved edits always stay. Then, in order: `preferred` frames (a window the user asked for),
     * the frames of every camera in the active window, and the rest by distance from it. Within
     * each, frames nearer the current frame (else the window start) go first. A read and the eviction after it agree on the same cut, so a frame
     * dropped for lack of room is not read again until playback moves or room frees up. Undefined
     * (keep everything) with no active window.
     */
    function retainedFrames(
      considered: (frame: SegmentationFrame) => boolean,
      preferred?: (frame: SegmentationFrame) => boolean,
    ): Set<string> | undefined {
      const anchor = activeWindowStart();
      if (anchor == undefined) {
        return undefined;
      }
      const limit = options.maxLoadedFrames ?? MAX_LOADED_FRAMES;
      const end = anchor + SEGMENTATION_WINDOW_SEC;
      const currentId = get().currentFrameId;
      const focusSec =
        sourceFrames().find((frame) => frame.id === currentId)?.timestampSec ?? anchor;
      const unsaved = framesWithUnsavedEdits();
      const keep = new Set<string>();
      const rest: { frame: SegmentationFrame; rank: number; near: number }[] = [];
      for (const frame of sourceFrames()) {
        if (!considered(frame)) {
          continue;
        }
        const t = frame.timestampSec;
        const near = Math.abs(t - focusSec);
        if (frame.id === currentId || unsaved.has(frame.id)) {
          keep.add(frame.id);
        } else if (preferred?.(frame) === true) {
          rest.push({ frame, rank: -2, near });
        } else if (t >= anchor && t <= end) {
          rest.push({ frame, rank: -1, near });
        } else {
          rest.push({ frame, rank: t > end ? t - end : anchor - t, near });
        }
      }
      rest.sort((a, b) => {
        if (a.rank !== b.rank) {
          return a.rank - b.rank;
        }
        if (a.near !== b.near) {
          return a.near - b.near;
        }
        if (a.frame.timestampSec !== b.frame.timestampSec) {
          return b.frame.timestampSec - a.frame.timestampSec;
        }
        return a.frame.id < b.frame.id ? -1 : a.frame.id > b.frame.id ? 1 : 0;
      });
      for (const { frame } of rest) {
        if (keep.size >= limit) {
          break;
        }
        keep.add(frame.id);
      }
      return keep;
    }
    /**
     * Keeps the geometry of at most `maxLoadedFrames` frames (see `retainedFrames`). Without this a
     * long recording played through with masks would hold all of its RLE geometry.
     */
    function evictDistantFrames(preferred?: (frame: SegmentationFrame) => boolean): void {
      const limit = options.maxLoadedFrames ?? MAX_LOADED_FRAMES;
      if (!base || loadedFrames.size <= limit) {
        return;
      }
      const keep = retainedFrames((frame) => loadedFrames.has(frame.id), preferred);
      if (!keep) {
        return;
      }
      const evicted = new Set<string>();
      for (const id of loadedFrames) {
        if (!keep.has(id)) {
          evicted.add(id);
        }
      }
      if (evicted.size === 0) {
        return;
      }
      base = evictFrames(base, evicted);
      for (const id of evicted) {
        loadedFrames.delete(id);
        droppedFrames.add(id);
      }
      service.releaseFrames?.(evicted);
    }
    /**
     * What a read of this window still has to cover. Once some of its frames are loaded and the
     * others are frames registered after it was read (decoded or listed later), only their span is
     * read, not the whole window again. Undefined (the whole window) when nothing or everything is
     * loaded, or when a frame that was loaded has been dropped since (evicted or invalidated): a
     * dropped frame far from the current one would stretch the span and be dropped again.
     */
    function unreadSpan(
      videoId: string,
      startSec: number,
      endSec: number,
    ): { startSec: number; endSec: number } | undefined {
      let loaded = false;
      let from = Number.POSITIVE_INFINITY;
      let to = Number.NEGATIVE_INFINITY;
      for (const frame of sourceFrames()) {
        if (
          frame.videoId !== videoId ||
          frame.timestampSec < startSec ||
          frame.timestampSec > endSec
        ) {
          continue;
        }
        if (loadedFrames.has(frame.id)) {
          loaded = true;
        } else if (droppedFrames.has(frame.id)) {
          return undefined;
        } else {
          from = Math.min(from, frame.timestampSec);
          to = Math.max(to, frame.timestampSec);
        }
      }
      return loaded && from <= to ? { startSec: from, endSec: to } : undefined;
    }
    function rebuild() {
      if (!base) {
        return;
      }
      const patches: SegmentationPatch[] = [];
      for (const batch of get().submissionQueue) {
        if (batch.status === "succeeded") {
          continue;
        }
        for (const operation of batch.operations) {
          patches.push(operation.patch);
        }
      }
      for (const operation of get().stagedOperations) {
        patches.push(operation.patch);
      }
      const next = applySegmentationPatches(base, patches);
      set({
        document: next,
        persistedTargets: { classes: base.classes, instances: base.instances },
        ...prunedRefs(next),
      });
    }
    function stage(
      labelKey: OperationLabelKey,
      patch: SegmentationPatch,
      options?: { internal?: true; exitEditing?: true },
    ) {
      if (!options?.internal) {
        assertEditable();
      }
      const normalized = cloneSegmentation(patch);
      for (const [key, next] of Object.entries(normalized.annotations ?? {})) {
        if (!next) {
          continue;
        }
        const previous = document().annotations[key];
        if (next.kind === "mask" || previous?.kind === "mask") {
          // One authoritative representation: a mask, or a change between representations,
          // replaces the whole observation. An identical mask rewrites nothing.
          if (
            next.kind === "mask" &&
            previous?.kind === "mask" &&
            previous.mask.counts === next.mask.counts &&
            previous.mask.width === next.mask.width &&
            previous.mask.height === next.mask.height
          ) {
            delete normalized.annotations![key];
          }
          continue;
        }
        const before = polygonsOf(previous);
        const polygons = Object.fromEntries(
          next.polygons
            .filter(
              (polygon) =>
                !_.isEqual(
                  before.find((item) => item.id === polygon.id),
                  polygon,
                ),
            )
            .map((polygon) => [polygon.id, polygon]),
        );
        const changes = {
          ...Object.fromEntries(
            before
              .filter((polygon) => !next.polygons.some((item) => item.id === polygon.id))
              .map((polygon) => [polygon.id, undefined]),
          ),
          ...polygons,
        };
        normalized.polygonChanges = {
          ...normalized.polygonChanges,
          [key]: { frameId: next.frameId, instanceId: next.instanceId, polygons: changes },
        };
        delete normalized.annotations![key];
      }
      if (
        normalized.annotations &&
        Object.keys(normalized.annotations).length === 0 &&
        Object.keys(patch.annotations ?? {}).length > 0 &&
        Object.keys(normalized).every((field) => field === "annotations")
      ) {
        return;
      }
      const operation: StagedOperation = {
        id: uuidv4(),
        labelKey: transaction?.labelKey ?? labelKey,
        ...(transaction ? { groupId: transaction.id } : {}),
        patch: normalized,
      };
      redoStack = [];
      // The document already is base + queue + staging: apply the new command on top of it
      // instead of replaying everything (undo, saves and window reads still rebuild).
      const next = applySegmentationPatch(document(), normalized);
      set({
        canRedo: false,
        stagedOperations: [...get().stagedOperations, operation],
        error: undefined,
        document: next,
        ...prunedRefs(next),
        ...(options?.exitEditing === true ? { editing: false, drawing: undefined } : {}),
      });
    }
    /** The instance's observation on the current frame (a private clone), once its geometry is loaded. */
    function observation(instanceId: string): FrameInstance | undefined {
      if (!loadedFrames.has(frameId())) {
        throw new SegmentationError("errorFrameGeometryLoading");
      }
      if (!document().instances.some((instance) => instance.id === instanceId)) {
        throw new SegmentationError("errorUnknownInstance");
      }
      const value = document().annotations[frameInstanceKey(frameId(), instanceId)];
      return value ? cloneSegmentation(value) : undefined;
    }
    function topicOf(targetFrameId: string): string | undefined {
      const frame = document().frames.find((item) => item.id === targetFrameId);
      return document().videos.find((video) => video.id === frame?.videoId)?.topic;
    }
    /** The decoded source size of a frame's topic; geometry is never bound to a guessed size. */
    function sourceSize(targetFrameId: string): { width: number; height: number } {
      const frame = document().frames.find((item) => item.id === targetFrameId);
      const video = document().videos.find((item) => item.id === frame?.videoId);
      if (
        video?.width == undefined ||
        video.height == undefined ||
        video.width <= 0 ||
        video.height <= 0
      ) {
        throw new SegmentationError("errorSourceSizeUnknown");
      }
      return { width: video.width, height: video.height };
    }
    function findPolygon(polygonId: string): FrameInstance & { kind: "polygons" } {
      const found = Object.values(document().annotations).find(
        (item) =>
          item.frameId === frameId() &&
          polygonsOf(item).some((polygon) => polygon.id === polygonId),
      );
      if (found?.kind !== "polygons") {
        throw new SegmentationError("errorUnknownPolygon");
      }
      return cloneSegmentation(found);
    }
    function stageObservation(
      labelKey: OperationLabelKey,
      targetFrameId: string,
      instanceId: string,
      next: FrameInstance | undefined,
      options?: { exitEditing?: true },
    ) {
      stage(
        labelKey,
        { annotations: { [frameInstanceKey(targetFrameId, instanceId)]: next } },
        options,
      );
    }
    function checkedName(name: string, kind: "Class" | "Instance"): string {
      const value = name.trim();
      if (value.length === 0 || value.length > 100) {
        throw new SegmentationError(
          kind === "Class" ? "errorClassNameLength" : "errorInstanceNameLength",
        );
      }
      return value;
    }
    /** A mask is bound to the size the current frame's camera decodes at; never rescaled. */
    function assertMaskFitsFrame(mask: { width: number; height: number }): void {
      const size = sourceSize(frameId());
      if (mask.width !== size.width || mask.height !== size.height) {
        throw new SegmentationError("errorMaskSizeMismatch", {
          maskWidth: mask.width,
          maskHeight: mask.height,
          width: size.width,
          height: size.height,
        });
      }
    }
    // Instances are numbered "#N" across the whole record; the next one is max(existing N) + 1.
    function nextInstanceName(instances: readonly { name: string }[]): string {
      let highest = 0;
      for (const instance of instances) {
        const match = /^#(\d+)$/.exec(instance.name.trim());
        if (match?.[1] != undefined) {
          highest = Math.max(highest, Number(match[1]));
        }
      }
      return `#${highest + 1}`;
    }
    function exitEditing() {
      set({ editing: false, drawing: undefined });
    }
    let previousOverlay: "all" | "instance" = "all";
    function assertNavigation() {
      if (["running", "stopping"].includes(get().propagation.status)) {
        throw new SegmentationError("errorStopPropagationBeforeContext");
      }
      if (isDisposed()) {
        throw new SegmentationError("errorDisposed");
      }
    }
    async function initialize(mode: "open" | "reconcile" = "open"): Promise<boolean> {
      if (isDisposed()) {
        return false;
      }
      const reconcile = mode === "reconcile";
      const epoch = ++loadEpoch;
      if (reconcile) {
        windowController?.abort();
        windowController = undefined;
        abortPrefetches();
      }
      const readStart = saveSeq;
      set({ loading: true, error: undefined });
      void get().refreshPropagationCapabilities();
      try {
        const loaded = await service.loadDocument();
        // A read that raced a save may predate it; the acknowledged document is newer.
        if (isDisposed() || epoch !== loadEpoch || readStart !== saveSeq) {
          return false;
        }
        // A document read omits geometry. Keep redo, and loaded geometry as a placeholder until
        // its window is read again, only when the authoritative metadata is unchanged. Every
        // window is re-read either way: the server may have changed since it was loaded.
        const metadata = (doc: SegmentationDocument) => {
          // Summaries are derived: exact for loaded windows, timeline placeholders otherwise.
          const {
            annotations: _annotations,
            unreadableObservations: _unreadable,
            annotationSummaries: _summaries,
            ...rest
          } = doc;
          return rest;
        };
        const sameBase = base != undefined && _.isEqual(metadata(base), metadata(loaded));
        loadedFrames.clear();
        droppedFrames.clear();
        if (!sameBase) {
          redoStack = [];
          ++documentEpoch;
        }
        base =
          sameBase && !reconcile
            ? {
                ...loaded,
                annotations: { ...base!.annotations, ...loaded.annotations },
                ...(base!.unreadableObservations
                  ? { unreadableObservations: base!.unreadableObservations }
                  : {}),
              }
            : loaded;
        const first =
          (sameBase || reconcile
            ? loaded.frames.find((frame) => frame.id === get().currentFrameId)
            : undefined) ?? loaded.frames[0];
        set({
          currentFrameId: first?.id,
          canRedo: redoStack.length > 0,
        });
        rebuild();
        if (first && !loadedFrames.has(first.id)) {
          const { startSec, endSec } = segmentationWindow(
            first.timestampSec,
            loaded.videos.find((video) => video.id === first.videoId)?.durationSec ??
              SEGMENTATION_WINDOW_SEC,
          );
          await get().loadFrameWindow(first.videoId, startSec, endSec);
        }
        return !isDisposed() && epoch === loadEpoch && (!first || loadedFrames.has(first.id));
      } catch (error) {
        if (!isDisposed() && epoch === loadEpoch) {
          set({ error: segmentationErrorText(error) });
        }
        return false;
      } finally {
        if (!isDisposed() && epoch === loadEpoch) {
          set({ loading: false });
        }
      }
    }
    const context: StoreInternals = {
      service,
      get,
      set,
      subscribe: (listener) => store.subscribe(listener),
      isDisposed,
      base: () => base,
      setBase: (next) => {
        base = next;
      },
      loadedFrames,
      documentEpoch: () => documentEpoch,
      saveSeq: () => saveSeq,
      savedAfter,
      reconcileFailedSubmission: async () => await initialize("reconcile"),
      recordSave: (keys) => {
        ++saveSeq;
        for (const key of keys) {
          savedKeys.set(key, saveSeq);
        }
      },
      rebuild,
      prunedRefs,
      clearRedo: () => {
        redoStack = [];
      },
      assertEditable,
      document,
      inTransaction: () => transaction != undefined,
    };
    const queue = createSubmissionQueue(context);
    const propagation = createPropagationRunner(context);
    return {
      document: undefined,
      persistedTargets: undefined,
      currentFrameId: undefined,
      viewMode: "all",
      focus: undefined,
      selection: [],
      editing: false,
      drawing: undefined,
      creationTool: initialCreationTool(options.creationToolSetting),
      interactionResetVersion: 0,
      drawingGeneration: 0,
      stagedOperations: [],
      canRedo: false,
      submissionQueue: [],
      loading: false,
      frameWindowError: undefined,
      error: undefined,
      supportsInstanceMerge: service.supportsInstanceMerge === true,
      propagationCapabilities: undefined,
      propagationCapabilitiesError: undefined,
      propagationCapabilitiesLoading: false,
      propagation: { status: "idle", processedFrames: 0 },
      async refreshPropagationCapabilities() {
        if (isDisposed()) {
          return;
        }
        const epoch = ++capabilityEpoch;
        set({
          propagationCapabilities: undefined,
          propagationCapabilitiesError: undefined,
          propagationCapabilitiesLoading: service.getPropagationCapabilities != undefined,
        });
        if (!service.getPropagationCapabilities) {
          return;
        }
        try {
          const capabilities = await service.getPropagationCapabilities();
          if (!isDisposed() && epoch === capabilityEpoch) {
            set({ propagationCapabilities: cloneSegmentation(capabilities) });
          }
        } catch (error) {
          if (!isDisposed() && epoch === capabilityEpoch) {
            set({ propagationCapabilitiesError: segmentationErrorText(error) });
          }
        } finally {
          if (!isDisposed() && epoch === capabilityEpoch) {
            set({ propagationCapabilitiesLoading: false });
          }
        }
      },
      async initialize() {
        await initialize();
      },
      invalidateVideoGeometry(videoIds) {
        if (isDisposed() || !base) {
          return;
        }
        const frames = sourceFrames();
        const ids = new Set(
          frames.filter(({ videoId }) => videoIds.has(videoId)).map(({ id }) => id),
        );
        ++documentEpoch;
        windowController?.abort();
        windowController = undefined;
        abortPrefetches();
        base = evictFrames(base, ids);
        const annotationSummaries = Object.fromEntries(
          Object.entries(base.annotationSummaries).filter(([key]) => !ids.has(frameOfKey(key))),
        );
        base = { ...base, annotationSummaries };
        for (const id of ids) {
          loadedFrames.delete(id);
          droppedFrames.add(id);
        }
        service.releaseFrames?.(ids, { forgetSummaries: true });
        const current = get().currentFrameId;
        rebuild();
        set({ loading: false, frameWindowError: undefined });
        if (
          current != undefined &&
          !loadedFrames.has(current) &&
          !["running", "stopping"].includes(get().propagation.status)
        ) {
          void get().retryCurrentFrameWindow();
        }
      },
      isFrameReady(id) {
        // Loaded ids are only ever frames of the current table (initialize clears them, and frames
        // are never removed), so this does not scan the table: preview checks run per frame.
        return !isDisposed() && get().document != undefined && loadedFrames.has(id);
      },
      setPlaybackWindow(windowStartSec) {
        if (windowStartSec === playbackWindowSec) {
          return;
        }
        const movedOn =
          windowStartSec != undefined &&
          playbackWindowSec != undefined &&
          windowStartSec === playbackWindowSec + SEGMENTATION_WINDOW_SEC;
        playbackWindowSec = windowStartSec;
        if (movedOn) {
          return;
        }
        ++playbackEpoch;
        // A jump: background reads for windows playback no longer shows or approaches are void.
        for (const [prefetchKey, entry] of prefetches) {
          if (!nearPlayback(entry.startSec, entry.endSec)) {
            entry.controller.abort();
            prefetches.delete(prefetchKey);
          }
        }
      },
      async retryCurrentFrameWindow() {
        assertNavigation();
        const frame = get().document?.frames.find((item) => item.id === get().currentFrameId);
        if (!frame) {
          return;
        }
        const failure = get().frameWindowError;
        const sameRange =
          failure?.videoId === frame.videoId &&
          frame.timestampSec >= failure.startSec &&
          frame.timestampSec <= failure.endSec;
        const duration = document().videos.find((video) => video.id === frame.videoId)!.durationSec;
        const { startSec, endSec } = sameRange
          ? failure
          : segmentationWindow(frame.timestampSec, duration);
        await get().loadFrameWindow(frame.videoId, startSec, endSec);
      },
      async prefetchFrameWindow(videoId, windowStartSec, windowEndSec) {
        validateFrameWindow(windowStartSec, windowEndSec);
        // Not narrowed: `base` is reassigned across the await below.
        const current: SegmentationDocument | undefined = base;
        if (isDisposed() || !current) {
          return;
        }
        const inRange = (frame: { timestampSec: number }) =>
          frame.timestampSec >= windowStartSec && frame.timestampSec <= windowEndSec;
        const requested = sourceFrames().filter(
          (frame) => frame.videoId === videoId && inRange(frame),
        );
        if (requested.every((frame) => loadedFrames.has(frame.id))) {
          return;
        }
        const key = JSON.stringify([videoId, windowStartSec, windowEndSec])!;
        const running = prefetches.get(key);
        if (running) {
          await running.done;
          return;
        }
        // Past the memory budget, read only the frames that eviction would keep (every camera's
        // frames of this window count, nearest the active window first), so a full cache does not
        // read the far end of the window again after each eviction.
        let wanted = requested;
        const limit = options.maxLoadedFrames ?? MAX_LOADED_FRAMES;
        const unloadedInRange = sourceFrames().reduce(
          (count, frame) => count + (inRange(frame) && !loadedFrames.has(frame.id) ? 1 : 0),
          0,
        );
        if (loadedFrames.size + unloadedInRange > limit) {
          const keep = retainedFrames((frame) => loadedFrames.has(frame.id) || inRange(frame));
          if (keep) {
            wanted = requested.filter((frame) => keep.has(frame.id));
          }
        }
        if (wanted.every((frame) => loadedFrames.has(frame.id))) {
          return;
        }
        const clipped = wanted.length < requested.length;
        const wantedStart = clipped
          ? Math.min(...wanted.map((frame) => frame.timestampSec))
          : windowStartSec;
        const wantedEnd = clipped
          ? Math.max(...wanted.map((frame) => frame.timestampSec))
          : windowEndSec;
        // Frames registered since the window was read: read just their span.
        const { startSec, endSec } = unreadSpan(videoId, wantedStart, wantedEnd) ?? {
          startSec: wantedStart,
          endSec: wantedEnd,
        };
        const inWindow = (frame: { videoId: string; timestampSec: number }) =>
          frame.videoId === videoId &&
          frame.timestampSec >= startSec &&
          frame.timestampSec <= endSec;
        const controller = new AbortController();
        const epoch = documentEpoch;
        const playback = playbackEpoch;
        const readStart = saveSeq;
        const done = (async () => {
          try {
            const frameWindow = await service.loadFrameWindow(
              videoId,
              startSec,
              endSec,
              controller.signal,
            );
            if (isDisposed() || controller.signal.aborted || !base || epoch !== documentEpoch) {
              return;
            }
            // Playback jumped elsewhere while this read was out: it must not displace what the
            // new position shows.
            if (playback !== playbackEpoch && !nearPlayback(windowStartSec, windowEndSec)) {
              return;
            }
            // A frame loaded meanwhile, by the foreground or by an edit, keeps what it has.
            const filled = new Set(
              sourceFrames()
                .filter((frame) => inWindow(frame) && !loadedFrames.has(frame.id))
                .map((frame) => frame.id),
            );
            base = mergeFrameWindow(base, frameWindow, filled, savedAfter(readStart));
            for (const id of filled) {
              loadedFrames.add(id);
            }
            evictDistantFrames();
            rebuild();
          } catch {
            // Playback keeps going; the foreground load on pause reports any error.
          } finally {
            if (prefetches.get(key)?.controller === controller) {
              prefetches.delete(key);
            }
          }
        })();
        prefetches.set(key, { controller, done, startSec: windowStartSec, endSec: windowEndSec });
        await done;
      },
      async loadFrameWindow(videoId, windowStartSec, windowEndSec) {
        assertNavigation();
        validateFrameWindow(windowStartSec, windowEndSec);
        // Frames registered since the window was read: read just their span, the rest is loaded.
        const { startSec, endSec } = unreadSpan(videoId, windowStartSec, windowEndSec) ?? {
          startSec: windowStartSec,
          endSec: windowEndSec,
        };
        windowController?.abort();
        const controller = new AbortController();
        const epoch = documentEpoch;
        const readStart = saveSeq;
        windowController = controller;
        set({ loading: true, error: undefined, frameWindowError: undefined });
        try {
          const frameWindow = await service.loadFrameWindow(
            videoId,
            startSec,
            endSec,
            controller.signal,
          );
          if (isDisposed() || controller.signal.aborted || !base || epoch !== documentEpoch) {
            return;
          }
          // Loaded geometry is the authority for its own summary (tree and frame-strip counts).
          // A save acknowledged while this read was in flight keeps what it wrote.
          const windowFrames = new Set(
            sourceFrames()
              .filter(
                (frame) =>
                  frame.videoId === videoId &&
                  frame.timestampSec >= startSec &&
                  frame.timestampSec <= endSec,
              )
              .map((frame) => frame.id),
          );
          base = mergeFrameWindow(base, frameWindow, windowFrames, savedAfter(readStart));
          for (const id of windowFrames) {
            loadedFrames.add(id);
          }
          // The window just asked for stays, even before playback reports it.
          evictDistantFrames((frame) => windowFrames.has(frame.id));
          rebuild();
        } catch (error) {
          if (!isDisposed() && !controller.signal.aborted) {
            set({
              error: segmentationErrorText(error),
              frameWindowError: {
                videoId,
                // A retry asks for the window; what it still has to read is worked out again.
                startSec: windowStartSec,
                endSec: windowEndSec,
                message: segmentationErrorText(error),
              },
            });
          }
        } finally {
          if (!isDisposed() && windowController === controller) {
            set({ loading: false });
          }
        }
      },
      setCurrentFrame(id) {
        assertNavigation();
        const frame = document().frames.find((item) => item.id === id);
        if (!frame) {
          throw new SegmentationError("errorUnknownFrame");
        }
        set({
          currentFrameId: id,
          drawing: undefined,
          selection: filterSegmentationSelection(document(), get().selection, id),
        });
        if (!loadedFrames.has(id)) {
          const duration = document().videos.find(
            (video) => video.id === frame.videoId,
          )!.durationSec;
          const { startSec, endSec } = segmentationWindow(frame.timestampSec, duration);
          void get().loadFrameWindow(frame.videoId, startSec, endSec);
        }
      },
      toggleOriginal() {
        const { viewMode, focus, setViewMode } = get();
        setViewMode(viewMode === "original" ? (focus ? previousOverlay : "all") : "original");
      },
      setViewMode(mode) {
        assertNavigation();
        const current = get().viewMode;
        if (mode === "original" && current !== "original") {
          previousOverlay = current;
        }
        set({ viewMode: mode });
      },
      setFocus(focus) {
        assertNavigation();
        const current = get();
        // Moving focus to another object completes an edit in progress. Narrowing or widening it
        // within one instance (the instance, or one of its polygons) keeps editing.
        const owner = (ref: SegmentationNodeRef | undefined): string | undefined => {
          if (ref?.type === "instance") {
            return ref.id;
          }
          if (ref?.type === "polygon") {
            return Object.values(current.document?.annotations ?? {}).find(
              (item) =>
                item.frameId === current.currentFrameId &&
                polygonsOf(item).some((polygon) => polygon.id === ref.id),
            )?.instanceId;
          }
          return undefined;
        };
        const sameInstance = owner(focus) != undefined && owner(focus) === owner(current.focus);
        const switching =
          current.editing &&
          !sameInstance &&
          (focus?.type !== current.focus?.type || focus?.id !== current.focus?.id);
        set({
          focus,
          ...(focus == undefined && current.viewMode === "instance"
            ? { viewMode: "all" as const }
            : {}),
          ...(switching || (current.drawing && owner(focus) !== current.drawing.instanceId)
            ? { drawing: undefined }
            : {}),
          ...(switching ? { editing: false } : {}),
        });
      },
      setSelection(selection) {
        assertNavigation();
        set({ selection: cloneSegmentation(selection) });
      },
      setEditing(editing) {
        assertEditable();
        set({ editing, drawing: undefined });
      },
      startDrawing(instanceId, tool) {
        assertEditable();
        if (!document().instances.some((instance) => instance.id === instanceId)) {
          throw new SegmentationError("errorUnknownInstance");
        }
        if (tool) {
          get().setCreationTool(tool);
        }
        set({
          drawing: { instanceId, frameId: frameId() },
          drawingGeneration: get().drawingGeneration + 1,
          editing: true,
          focus: { type: "instance", id: instanceId },
          ...(get().viewMode === "original" ? { viewMode: "all" as const } : {}),
        });
      },
      retargetDrawing(targetFrameId) {
        assertEditable();
        const drawing = get().drawing;
        if (!drawing) {
          throw new SegmentationError("errorNothingDrawn");
        }
        if (!document().frames.some((frame) => frame.id === targetFrameId)) {
          throw new SegmentationError("errorUnknownFrame");
        }
        if (!loadedFrames.has(targetFrameId)) {
          throw new SegmentationError("errorFrameGeometryLoading");
        }
        set({
          currentFrameId: targetFrameId,
          drawing: { ...drawing, frameId: targetFrameId },
          editing: true,
          selection: filterSegmentationSelection(document(), get().selection, targetFrameId),
        });
      },
      cancelDrawing() {
        set({ drawing: undefined });
      },
      setCreationTool(tool) {
        try {
          options.creationToolSetting?.set(tool);
        } catch {
          // The setting may be unavailable; the choice still applies to this session.
        }
        set({ creationTool: tool });
      },
      addClass(name = "New class") {
        assertEditable();
        const trimmed = checkedName(name, "Class");
        const existing = document().classes.find((item) => item.name === trimmed);
        if (existing) {
          return existing.id;
        }
        const id = uuidv4();
        // The app's categorical palette, the same colours plots use for series.
        stage("opLabelCreateClass", {
          classes: {
            [id]: { id, name: trimmed, color: getLineColor(undefined, document().classes.length) },
          },
        });
        exitEditing();
        return id;
      },
      renameClass(id, name) {
        const item = document().classes.find((value) => value.id === id);
        if (!item) {
          throw new SegmentationError("errorUnknownClass");
        }
        const trimmed = checkedName(name, "Class");
        if (document().classes.some((value) => value.id !== id && value.name === trimmed)) {
          throw new SegmentationError("errorClassNameExists");
        }
        stage("opLabelRenameClass", { classes: { [id]: { ...item, name: trimmed } } });
        exitEditing();
      },
      deleteClass(id) {
        if (!document().classes.some((item) => item.id === id)) {
          throw new SegmentationError("errorUnknownClass");
        }
        const instances = Object.fromEntries(
          document()
            .instances.filter((instance) => instance.classId === id)
            .map((instance) => [instance.id, undefined]),
        );
        stage(
          "opLabelDeleteClassAndInstances",
          { classes: { [id]: undefined }, instances },
          { exitEditing: true },
        );
      },
      renameInstance(id, name) {
        const instance = document().instances.find((item) => item.id === id);
        if (!instance) {
          throw new SegmentationError("errorUnknownInstance");
        }
        stage("opLabelRenameInstance", {
          instances: { [id]: { ...instance, name: checkedName(name, "Instance") } },
        });
        exitEditing();
      },
      mergeClasses(sourceIds, targetClassId) {
        if (!document().classes.some((item) => item.id === targetClassId)) {
          throw new SegmentationError("errorUnknownTargetClass");
        }
        const sources = sourceIds.filter((id) => id !== targetClassId);
        if (sources.some((id) => !document().classes.some((item) => item.id === id))) {
          throw new SegmentationError("errorUnknownSourceClass");
        }
        stage(
          "opLabelMoveClassInstances",
          {
            instances: Object.fromEntries(
              document()
                .instances.filter((instance) => sources.includes(instance.classId))
                .map((instance) => [instance.id, { ...instance, classId: targetClassId }]),
            ),
          },
          { exitEditing: true },
        );
      },
      addInstance(classId, name) {
        if (!document().classes.some((item) => item.id === classId)) {
          throw new SegmentationError("errorUnknownClass");
        }
        const id = uuidv4();
        stage("opLabelCreateInstance", {
          instances: {
            [id]: {
              id,
              classId,
              name:
                name == undefined
                  ? nextInstanceName(document().instances)
                  : checkedName(name, "Instance"),
            },
          },
        });
        exitEditing();
        return id;
      },
      moveInstance(id, classId) {
        const item = document().instances.find((value) => value.id === id);
        if (!item || !document().classes.some((value) => value.id === classId)) {
          throw new SegmentationError("errorUnknownInstanceOrClass");
        }
        stage(
          "opLabelMoveInstance",
          { instances: { [id]: { ...item, classId } } },
          { exitEditing: true },
        );
      },
      deleteInstance(id, scope = "all") {
        if (!document().instances.some((item) => item.id === id)) {
          throw new SegmentationError("errorUnknownInstance");
        }
        stage(
          "opLabelDeleteInstance",
          scope === "frame"
            ? { annotations: { [frameInstanceKey(frameId(), id)]: undefined } }
            : { instances: { [id]: undefined } },
          { exitEditing: true },
        );
      },
      deleteFrameAnnotations(frameIds, instanceIds) {
        const keys = new Set(frameAnnotationKeys(document(), new Set(frameIds), instanceIds));
        if (keys.size === 0) {
          return 0;
        }
        stage(
          "opLabelDeleteFrameAnnotations",
          { annotations: Object.fromEntries([...keys].map((key) => [key, undefined])) },
          { exitEditing: true },
        );
        return keys.size;
      },
      addPolygon(instanceId, points) {
        validateCompletePolygon(points);
        const current = observation(instanceId);
        const id = uuidv4();
        const topic = topicOf(frameId());
        const added: FrameInstance = {
          frameId: frameId(),
          instanceId,
          kind: "polygons",
          polygons: [
            { id, points: cloneSegmentation(points), ...(topic == undefined ? {} : { topic }) },
          ],
        };
        stageObservation(
          "opLabelCreatePolygon",
          frameId(),
          instanceId,
          mergeObservations(current, added, instanceId),
        );
        set({ focus: { type: "instance", id: instanceId }, editing: true, drawing: undefined });
        return id;
      },
      addMask(instanceId, mask, mode = "union") {
        assertMaskFitsFrame(mask);
        const added = maskObservation(frameId(), instanceId, cloneSegmentation(mask));
        if (!added) {
          throw new SegmentationError("errorEmptyMask");
        }
        stageObservation(
          "opLabelQuickAnnotate",
          frameId(),
          instanceId,
          mode === "replace"
            ? added
            : mergeObservations(observation(instanceId), added, instanceId),
        );
        set({ focus: { type: "instance", id: instanceId }, editing: true, drawing: undefined });
      },
      replaceMask(instanceId, mask, labelKey = "opLabelBrush") {
        assertMaskFitsFrame(mask);
        observation(instanceId);
        stageObservation(
          labelKey,
          frameId(),
          instanceId,
          maskObservation(frameId(), instanceId, cloneSegmentation(mask)),
        );
      },
      convertToMask(instanceId) {
        const current = observation(instanceId);
        if (current?.kind !== "polygons") {
          throw new SegmentationError("errorConvertNeedsPolygon");
        }
        const size = sourceSize(frameId());
        const mask = maskOfRuns(runsOfPolygons(current.polygons, size.width, size.height), "merge");
        const next = maskObservation(frameId(), instanceId, mask);
        if (!next) {
          throw new SegmentationError("errorPolygonsCoverNoPixel");
        }
        stageObservation("opLabelConvertToMask", frameId(), instanceId, next);
      },
      convertToPolygons(instanceId) {
        const current = observation(instanceId);
        if (current?.kind !== "mask") {
          throw new SegmentationError("errorConvertNeedsMask");
        }
        const next = polygonObservation(
          frameId(),
          instanceId,
          maskToEditorPolygons(current.mask, topicOf(frameId())),
        );
        if (!next) {
          throw new SegmentationError("errorMaskTooThin");
        }
        stageObservation("opLabelConvertToPolygons", frameId(), instanceId, next);
      },
      setPolygonPoints(id, points) {
        validateCompletePolygon(points);
        const current = findPolygon(id);
        current.polygons = current.polygons.map((polygon) =>
          polygon.id === id ? { ...polygon, points: cloneSegmentation(points) } : polygon,
        );
        stageObservation("opLabelEditPolygon", current.frameId, current.instanceId, current);
      },
      deletePolygon(id) {
        const current = findPolygon(id);
        stageObservation(
          "opLabelDeletePolygon",
          current.frameId,
          current.instanceId,
          polygonObservation(
            current.frameId,
            current.instanceId,
            current.polygons.filter((polygon) => polygon.id !== id),
          ),
          { exitEditing: true },
        );
      },
      mergeInstances(sourceIds, targetInstanceId) {
        if (service.supportsInstanceMerge !== true) {
          throw new SegmentationError("errorInstanceMergeUnsupported");
        }
        if (!document().instances.some((instance) => instance.id === targetInstanceId)) {
          throw new SegmentationError("errorUnknownInstance");
        }
        const sources = sourceIds.filter((id) => id !== targetInstanceId);
        if (sources.some((id) => !document().instances.some((item) => item.id === id))) {
          throw new SegmentationError("errorUnknownSourceInstance");
        }
        stage(
          "opLabelMergeInstances",
          {
            instances: Object.fromEntries(sources.map((id) => [id, undefined])),
            instanceMerges: Object.fromEntries(sources.map((id) => [id, targetInstanceId])),
          },
          { exitEditing: true },
        );
      },
      mergePolygons(polygonIds, targetInstanceId) {
        if (!document().instances.some((instance) => instance.id === targetInstanceId)) {
          throw new SegmentationError("errorUnknownInstance");
        }
        const annotations = Object.values(document().annotations);
        const remaining = new Map<string, FrameInstance & { kind: "polygons" }>();
        // Each polygon moves to the target instance on its own frame: the tree lists polygons of
        // every visible camera, not only the current frame's.
        const movedByFrame = new Map<string, SegmentationPolygon[]>();
        for (const id of polygonIds) {
          const owner =
            annotations.find(
              (item) =>
                item.frameId === frameId() && polygonsOf(item).some((polygon) => polygon.id === id),
            ) ??
            annotations.find(
              (item) =>
                loadedFrames.has(item.frameId) &&
                polygonsOf(item).some((polygon) => polygon.id === id),
            );
          if (owner?.kind !== "polygons") {
            throw new SegmentationError("errorUnknownPolygon");
          }
          if (owner.instanceId === targetInstanceId) {
            continue;
          }
          const key = frameInstanceKey(owner.frameId, owner.instanceId);
          const source = remaining.get(key) ?? cloneSegmentation(owner);
          const moved = movedByFrame.get(owner.frameId) ?? [];
          moved.push(source.polygons.find((polygon) => polygon.id === id)!);
          movedByFrame.set(owner.frameId, moved);
          source.polygons = source.polygons.filter((polygon) => polygon.id !== id);
          remaining.set(key, source);
        }
        const changes: Record<string, FrameInstance | undefined> = {};
        for (const [key, source] of remaining) {
          changes[key] = polygonObservation(source.frameId, source.instanceId, source.polygons);
        }
        for (const [movedFrameId, polygons] of movedByFrame) {
          const targetKey = frameInstanceKey(movedFrameId, targetInstanceId);
          const target = document().annotations[targetKey];
          // Polygons moved onto a mask are rasterized into it (one representation).
          changes[targetKey] = mergeObservations(
            target ? cloneSegmentation(target) : undefined,
            { frameId: movedFrameId, instanceId: targetInstanceId, kind: "polygons", polygons },
            targetInstanceId,
          );
        }
        stage("opLabelMovePolygons", { annotations: changes }, { exitEditing: true });
      },
      runTransaction(labelKey, command) {
        assertEditable();
        if (transaction) {
          command();
          return;
        }
        const previous = get();
        const previousRedoStack = redoStack;
        transaction = { id: uuidv4(), labelKey };
        try {
          command();
        } catch (error) {
          redoStack = previousRedoStack;
          // A snapshot of published state, already projected.
          rawSet(previous, true);
          throw error;
        } finally {
          transaction = undefined;
        }
      },
      undo() {
        assertEditable();
        const operations = get().stagedOperations;
        const groupId = operations.at(-1)?.groupId;
        let keep = Math.max(0, operations.length - 1);
        if (groupId) {
          while (keep > 0 && operations[keep - 1]?.groupId === groupId) {
            keep--;
          }
        }
        const undone = operations.slice(keep);
        if (undone.length > 0) {
          redoStack = [...redoStack, undone];
        }
        set({ stagedOperations: operations.slice(0, keep), canRedo: redoStack.length > 0 });
        exitEditing();
        rebuild();
      },
      redo() {
        assertEditable();
        const operations = redoStack.at(-1);
        if (!operations) {
          return;
        }
        redoStack = redoStack.slice(0, -1);
        set({
          stagedOperations: [...get().stagedOperations, ...operations],
          canRedo: redoStack.length > 0,
        });
        exitEditing();
        rebuild();
      },
      revertStaging() {
        assertEditable();
        redoStack = [];
        set({
          canRedo: false,
          stagedOperations: [],
          editing: false,
          drawing: undefined,
          interactionResetVersion: get().interactionResetVersion + 1,
        });
        rebuild();
      },
      ...queue,
      startPropagation: propagation.startPropagation,
      stopPropagation: propagation.stopPropagation,
      async segmentFrame(request, signal) {
        if (!service.segmentFrame) {
          throw new SegmentationError("errorQuickAnnotationNeedsCloudRecord");
        }
        return await service.segmentFrame(request, signal);
      },
      clearError() {
        set({ error: undefined });
      },
      dispose() {
        disposed = true;
        redoStack = [];
        // Teardown is silent: keep the last public snapshot for mounted consumers.
        // The disposed guard prevents replay even if that snapshot advertised redo.
        ++capabilityEpoch;
        ++loadEpoch;
        windowController?.abort();
        abortPrefetches();
        propagation.dispose();
      },
    };
  });
  return store;
}
