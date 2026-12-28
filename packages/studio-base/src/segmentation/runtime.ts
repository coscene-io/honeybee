// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { createStore } from "zustand/vanilla";
import type { StoreApi } from "zustand/vanilla";

import type { DraftHistory } from "./editHistory";
import { SegmentationError } from "./errors";
import type { SegmentationViewControls } from "./imageSource";
import type { LiveSegmentationService } from "./liveService";
import type { NativeImageView } from "./nativeImageTransform";
import {
  mergeSourceMetadata,
  mergeSourceMetadataWithChanges,
  noteTableDerivation,
  sourceMetadataChanges,
  tableKeysChangedSince,
  type SegmentationService,
} from "./service";
import { createSegmentationStore, type SegmentationStoreOptions } from "./store";
import { submissionProgress } from "./submissionQueue";
import type { SegmentationDocument, SegmentationStore } from "./types";

export type SegmentationRuntime = {
  store: ReturnType<typeof createSegmentationStore>;
  service: SegmentationService;
  initialize: () => Promise<void>;
  registerSource: (source: Pick<SegmentationDocument, "videos" | "frames">) => void;
  dispose: () => void;
};

export type SegmentationRuntimeOptions = Pick<SegmentationStoreOptions, "creationToolSetting">;

/** One runtime is shared by the canvas, Space sidebar, workflows and Moment references. */
/** How long timeline presence changes are collected before they are published together. */
const TIMELINE_COALESCE_MS = 50;

export function createSegmentationRuntime(
  /** The live AnnotationService adapter; tests pass the in-memory mock. Never modified. */
  service: SegmentationService,
  /** Source metadata (record, videos, frames) known when the session opens. */
  document?: SegmentationDocument,
  options: SegmentationRuntimeOptions = {},
): SegmentationRuntime {
  // Replaced, never changed in place: its arrays are part of published store state.
  let metadata: Pick<SegmentationDocument, "videos" | "frames"> | undefined = document
    ? { videos: document.videos, frames: document.frames }
    : undefined;
  // The live service also knows, from ListTimelineRanges, which unloaded frames have geometry.
  const live = service as Partial<LiveSegmentationService>;
  const timelineSummaries = live.timelineSummaries;
  let projected:
    | {
        summaries: SegmentationDocument["annotationSummaries"];
        timeline: Readonly<SegmentationDocument["annotationSummaries"]>;
      }
    | undefined;
  /** Timeline keys changed in place since the last projection, not applied yet. */
  let timelineChanges = new Set<string>();
  const takeTimelineChanges = () => {
    for (const key of live.takeTimelineChanges?.() ?? []) {
      timelineChanges.add(key);
    }
  };
  /**
   * The timeline's presence under the loaded and staged summaries. When the timeline table is the
   * one projected last (changed only in place at known keys) and the summaries derive from the
   * last projection, only the changed keys are looked at again, not the whole table: a window
   * registered late in a long recording costs its own frames.
   */
  const projectSummaries = (
    summaries: SegmentationDocument["annotationSummaries"],
    timeline: Readonly<SegmentationDocument["annotationSummaries"]>,
  ): SegmentationDocument["annotationSummaries"] => {
    const changed =
      projected?.timeline === timeline
        ? tableKeysChangedSince(projected.summaries, summaries)
        : undefined;
    const pending = timelineChanges;
    timelineChanges = new Set();
    if (changed) {
      const keys = pending.size === 0 ? changed : new Set([...changed, ...pending]);
      let next: SegmentationDocument["annotationSummaries"] | undefined;
      for (const key of keys) {
        const own = summaries[key];
        // Loaded geometry wins; otherwise the timeline's presence, if any.
        const wanted = own != undefined && own.fromTimeline !== true ? own : timeline[key];
        if (wanted === own) {
          continue;
        }
        next ??= { ...summaries };
        if (wanted) {
          next[key] = wanted;
        } else {
          delete next[key];
        }
      }
      if (!next) {
        return summaries;
      }
      noteTableDerivation(summaries, next, keys);
      return next;
    }
    const next: SegmentationDocument["annotationSummaries"] = { ...timeline };
    for (const key in summaries) {
      const summary = summaries[key]!;
      if (summary.fromTimeline !== true) {
        next[key] = summary;
      }
    }
    return next;
  };
  /**
   * Rebuilds and submission responses may carry an older metadata snapshot: project the source
   * tables, and the timeline's presence for unloaded frames (loaded geometry wins). Staged
   * geometry is untouched. Returns the same document when it is already projected.
   */
  const project = (
    doc: SegmentationDocument,
    { deferTimeline = false }: { deferTimeline?: boolean } = {},
  ): SegmentationDocument => {
    const framesStale =
      metadata != undefined && (doc.frames !== metadata.frames || doc.videos !== metadata.videos);
    const timeline = timelineSummaries?.();
    takeTimelineChanges();
    const summariesStale =
      timeline != undefined &&
      (doc.annotationSummaries !== projected?.summaries ||
        timeline !== projected.timeline ||
        (!deferTimeline && timelineChanges.size > 0));
    if (!framesStale && !summariesStale) {
      return doc;
    }
    let annotationSummaries = doc.annotationSummaries;
    if (summariesStale) {
      annotationSummaries = projectSummaries(annotationSummaries, timeline);
      projected = { summaries: annotationSummaries, timeline };
    }
    return { ...doc, ...metadata, annotationSummaries };
  };
  // The store reads the service through this view, which adds the known source metadata. The
  // required methods are forwarded to `service` when they are called. Optional members (flags and
  // methods a service may not offer) are taken as the service has them now: the runtime is created
  // once the service is complete.
  const storeService: SegmentationService = {
    supportsPropagationContext: service.supportsPropagationContext,
    supportsMultiInstanceSeeds: service.supportsMultiInstanceSeeds,
    supportsInstanceMerge: service.supportsInstanceMerge,
    updateSourceMetadata: service.updateSourceMetadata?.bind(service),
    getPropagationCapabilities: service.getPropagationCapabilities?.bind(service),
    cancelPropagation: service.cancelPropagation?.bind(service),
    dispose: service.dispose?.bind(service),
    releaseFrames: service.releaseFrames?.bind(service),
    segmentFrame: service.segmentFrame?.bind(service),
    loadFrameWindow: async (videoId, startSec, endSec, signal) =>
      await service.loadFrameWindow(videoId, startSec, endSec, signal),
    propagate: (request, signal, hooks) => service.propagate(request, signal, hooks),
    loadDocument: async (signal?: AbortSignal) => {
      const loaded = await service.loadDocument(signal);
      if (!metadata) {
        return loaded;
      }
      const merged = mergeSourceMetadata(loaded, metadata);
      metadata = { videos: merged.videos, frames: merged.frames };
      service.updateSourceMetadata?.(metadata);
      return { ...merged, ...metadata };
    },
    submit: async (request, onFramesSaved) => {
      const result = await service.submit(request, onFramesSaved);
      return metadata ? { ...result, document: { ...result.document, ...metadata } } : result;
    },
  };
  const store = createSegmentationStore(storeService, {
    ...options,
    projectDocument: (doc) => project(doc),
  });
  const reproject = (options?: { deferTimeline?: boolean }) => {
    const current = store.getState().document;
    const next = current ? project(current, options) : undefined;
    if (next && next !== current) {
      store.setState({ document: next });
    }
  };
  /**
   * Timeline presence changes come in bursts: every camera registers its next window at about the
   * same time. Publishing the summary table copies it, so the burst is published once.
   */
  let timelineTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleTimeline = () => {
    timelineTimer ??= setTimeout(() => {
      timelineTimer = undefined;
      reproject();
    }, TIMELINE_COALESCE_MS);
  };
  // Timeline presence that arrives later (a camera registered after the read) re-runs the overlay.
  const detachTimeline = (service as Partial<LiveSegmentationService>).subscribeTimeline?.(
    scheduleTimeline,
  );
  let initialized: Promise<void> | undefined;
  return {
    store,
    service,
    initialize: async () => {
      await (initialized ??= store
        .getState()
        .initialize()
        .then(() => {
          if (!store.getState().document) {
            const failure = store.getState().error;
            throw failure != undefined
              ? new Error(failure)
              : new SegmentationError("errorInitializeFailed");
          }
        })
        .catch((error: unknown) => {
          initialized = undefined;
          throw error;
        }));
    },
    registerSource: (source: Pick<SegmentationDocument, "videos" | "frames">) => {
      const current = store.getState().document ?? document;
      if (!current) {
        return;
      }
      // Image panels register on every rendered frame. Publishing an unchanged table would replace
      // the document, redraw every mask layer and so render again: a frame loop for the session.
      if (
        current.frames === metadata?.frames &&
        current.videos === metadata.videos &&
        !sourceMetadataChanges(metadata, source)
      ) {
        return;
      }
      const { document: merged, added } = mergeSourceMetadataWithChanges(current, source);
      if (merged === current && current.frames === metadata?.frames) {
        return;
      }
      // Masks are bound to the size they were read at; a camera that now decodes at another size
      // must have its loaded frames read and classified again.
      const previous = new Map(current.videos.map((video) => [video.id, video]));
      const resized = new Set(
        merged.videos
          .filter((video) => {
            const before = previous.get(video.id);
            return (
              before?.width != undefined &&
              before.height != undefined &&
              (video.width !== before.width || video.height !== before.height)
            );
          })
          .map(({ id }) => id),
      );
      const next = { videos: merged.videos, frames: merged.frames };
      service.updateSourceMetadata?.(next, { added });
      metadata = next;
      if (resized.size > 0) {
        store.getState().invalidateVideoGeometry(resized);
      }
      // The frames now; their timeline presence with the rest of the burst.
      reproject({ deferTimeline: true });
    },
    dispose: () => {
      if (timelineTimer != undefined) {
        clearTimeout(timelineTimer);
        timelineTimer = undefined;
      }
      detachTimeline?.();
      store.getState().dispose();
      service.dispose?.();
    },
  };
}

/** Provenance of pixels accepted by the real Image Panel bridge, not a relabelled frame URL. */
export type DecodedSegmentationFrame = {
  recordId: string;
  videoId: string;
  frameId: string;
  panelId: string;
  bindingKey: string;
  bindingGeneration: number;
  seekTime: number;
  decodedIdentity: object;
  imageUrl: string;
  nativeView?: NativeImageView;
  /** The Image panel's own camera, for an annotation canvas laid over it. */
  viewControls?: SegmentationViewControls;
  /** The panel's camera is zoomed or panned away from its fit (`viewControls.hasModifiedView`). */
  viewModified?: boolean;
  presentation?: { id: number; signal: AbortSignal };
};

/** One image panel's view of the shared record session. */
export type SegmentationSurface = {
  frameId?: string;
  imageUrl?: string;
  sourceReady: boolean;
  decodedFrame?: DecodedSegmentationFrame;
};

export type SegmentationSessionState = {
  runtime: SegmentationRuntime | undefined;
  /** Read-only annotations for the open recording. Editing still uses `runtime`. */
  previewRuntime: SegmentationRuntime | undefined;
  /** Exact displayed frame per Image panel for the read-only overview. */
  previewFrames: Record<string, string | undefined>;
  open: boolean;
  /** Canvas that receives new edits. Other open canvases stay visible. */
  panelId: string | undefined;
  /** The panel holding the edit: its frame is ready to edit. Mirrors its surface. */
  sourceReady: boolean;
  /** Live image panels, keyed by panel id. The instance tree reads every frame listed here. */
  surfaces: Record<string, SegmentationSurface>;
  /** Frame that received the first vertex. Unset while the stroke can still start on any canvas. */
  strokeFrameId?: string;
  /** The points of the drawing in progress, set by the canvas that holds them (see editHistory). */
  draftHistory?: DraftHistory;
  presentation?: { id: number; signal: AbortSignal };
  /**
   * `spatial://` values put in a moment form while their target was not submitted. They stay
   * suspect even after the runtime that knew the target is gone (see `momentReferences`).
   */
  unsubmittedReferences?: ReadonlySet<string>;
  /** The side workflow panel of the in-panel workbench, driven from the panel header menu. */
  workflow: { open: boolean; target?: string; nonce: number };
  /** Moves the player clock to an exact log time. Set by mounted image panels. */
  seek?: (logTimeNs: bigint) => void;
  /** Starts playback. Set with `seek`. */
  play?: () => void;
  /** Pauses playback. Set with `seek`. */
  pause?: () => void;
  /** The player clock now, to tell whether the user moved it. Set with `seek`. */
  playback?: () => PlaybackSnapshot | undefined;
  /** Calls `listener` on every player update (read `playback` in it); returns the unsubscribe. */
  subscribePlayback?: (listener: () => void) => () => void;
};

/** What the player is doing: a seek, a moved clock or playing all tell of a user's action. */
export type PlaybackSnapshot = {
  clockNs: bigint;
  lastSeekTime: number;
  isPlaying: boolean;
};

export type SegmentationSession = StoreApi<SegmentationSessionState>;

/** A fresh session: nothing open, no runtime. One per `SegmentationHost`. */
export function createSegmentationSession(): SegmentationSession {
  return createStore<SegmentationSessionState>(() => ({
    runtime: undefined,
    previewRuntime: undefined,
    previewFrames: {},
    open: false,
    panelId: undefined,
    sourceReady: true,
    surfaces: {},
    workflow: { open: false, nonce: 0 },
  }));
}

/** Opens the side workflow panel of the in-panel workbench, optionally scrolled to a section. */
export function openWorkflowPanel(session: SegmentationSession, target?: string): void {
  session.setState((state) => ({
    workflow: { open: true, target, nonce: state.workflow.nonce + 1 },
  }));
}

/** Leaves segmentation: every canvas closes; staged edits stay in the runtime. */
export function endSegmentationSession(session: SegmentationSession): void {
  session.setState({ open: false, sourceReady: false, workflow: { open: false, nonce: 0 } });
}

export function activateSegmentationRuntime(
  session: SegmentationSession,
  runtime: SegmentationRuntime,
): void {
  session.setState({ runtime });
}

/** Work the user would lose if the runtime went away: staged or unsaved edits, or a running run. */
function holdsUnsavedWork(runtime: SegmentationRuntime): boolean {
  const state = runtime.store.getState();
  return (
    state.stagedOperations.length > 0 ||
    state.submissionQueue.some((batch) => batch.status !== "succeeded") ||
    state.propagation.status === "running" ||
    state.propagation.status === "stopping"
  );
}

type HeldRuntime = {
  runtime: SegmentationRuntime;
  holders: Set<string>;
  /** Stops forwarding the runtime's changes to the registry's subscribers. */
  unwatch: () => void;
  /** Set while the runtime has no holder but unsaved work: collects it once that is saved. */
  awaitClean?: () => void;
};

export type SegmentationStoreListener = (
  runtime: SegmentationRuntime,
  state: SegmentationStore,
  previous: SegmentationStore,
) => void;

/**
 * The runtimes of a session, shared between image panels. A runtime is keyed by user, recording and
 * backend; panels (holders) acquire and release it, and it is disposed once nobody holds it and it
 * has no unsaved work. One registry per `SegmentationHost`.
 */
export type SegmentationRegistry = {
  /**
   * The shared runtime for `key`, created on first use. `holder` (an image panel) holds it until it
   * releases it or acquires another key. A runtime nobody holds is disposed, once it has no unsaved
   * work; until then a holder that comes back gets it again.
   */
  acquire: (
    key: string,
    holder: string,
    create: () => SegmentationRuntime,
  ) => { runtime: SegmentationRuntime; created: boolean };
  /**
   * Drop what `holder` holds. Collection waits a microtask, so a panel that remounts in the same
   * commit (a layout change, StrictMode) keeps its runtime.
   */
  release: (holder: string) => void;
  /**
   * Whether any runtime holds work the user has not saved: staged edits, a batch that has not
   * succeeded, or a running propagation. A page unload would lose it.
   */
  hasUnsavedWork: () => boolean;
  /**
   * Whether any runtime has a batch queued or being saved. Unlike staged edits, a page unload now
   * may leave half of it written (catalog changes without their frames).
   */
  hasSubmissionsInFlight: () => boolean;
  /**
   * Calls `listener` whenever `hasUnsavedWork` or `hasSubmissionsInFlight` may answer differently;
   * returns the unsubscribe.
   */
  subscribe: (listener: () => void) => () => void;
  /**
   * Calls `listener` with every store change of every runtime held, not only the session's: a
   * batch keeps saving after the user moves on to another recording. Returns the unsubscribe.
   */
  subscribeStores: (listener: SegmentationStoreListener) => () => void;
  /** Every runtime held, also those whose recording is no longer on screen. */
  runtimes: () => SegmentationRuntime[];
  /** Runtimes alive in the registry, for diagnostics and tests. */
  heldCount: () => number;
  /** Disposes every runtime, unsaved work included: the registry's owner is going away. */
  dispose: () => void;
};

export function createSegmentationRegistry(session: SegmentationSession): SegmentationRegistry {
  const heldRuntimes = new Map<string, HeldRuntime>();
  const holderKeys = new Map<string, string>();
  const listeners = new Set<() => void>();
  const storeListeners = new Set<SegmentationStoreListener>();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  function collect(key: string): void {
    const held = heldRuntimes.get(key);
    if (!held) {
      return;
    }
    if (held.holders.size > 0) {
      held.awaitClean?.();
      held.awaitClean = undefined;
      return;
    }
    if (holdsUnsavedWork(held.runtime)) {
      // Staged edits outlive their canvases (see endSegmentationSession); keep them until saved.
      held.awaitClean ??= held.runtime.store.subscribe(() => {
        if (!holdsUnsavedWork(held.runtime)) {
          collect(key);
        }
      });
      return;
    }
    discard(key, held);
  }

  function discard(key: string, held: HeldRuntime): void {
    held.awaitClean?.();
    held.awaitClean = undefined;
    heldRuntimes.delete(key);
    const current = session.getState();
    if (current.runtime === held.runtime || current.previewRuntime === held.runtime) {
      session.setState({
        ...(current.runtime === held.runtime
          ? { runtime: undefined, open: false, workflow: { open: false, nonce: 0 } }
          : {}),
        ...(current.previewRuntime === held.runtime ? { previewRuntime: undefined } : {}),
      });
    }
    held.unwatch();
    held.runtime.dispose();
    notify();
  }

  const release = (holder: string): void => {
    const key = holderKeys.get(holder);
    if (key == undefined) {
      return;
    }
    holderKeys.delete(holder);
    heldRuntimes.get(key)?.holders.delete(holder);
    queueMicrotask(() => {
      collect(key);
    });
  };

  return {
    acquire(key, holder, create) {
      if (holderKeys.has(holder) && holderKeys.get(holder) !== key) {
        release(holder);
      }
      let held = heldRuntimes.get(key);
      const created = held == undefined;
      if (!held) {
        const runtime = create();
        const unwatch = runtime.store.subscribe((state, previous) => {
          notify();
          for (const listener of storeListeners) {
            listener(runtime, state, previous);
          }
        });
        held = { runtime, holders: new Set(), unwatch };
        heldRuntimes.set(key, held);
        notify();
      }
      held.holders.add(holder);
      holderKeys.set(holder, key);
      collect(key);
      return { runtime: held.runtime, created };
    },
    release,
    hasUnsavedWork: () => [...heldRuntimes.values()].some((held) => holdsUnsavedWork(held.runtime)),
    hasSubmissionsInFlight: () =>
      [...heldRuntimes.values()].some(
        (held) => submissionProgress(held.runtime.store.getState()).inFlight > 0,
      ),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeStores(listener) {
      storeListeners.add(listener);
      return () => {
        storeListeners.delete(listener);
      };
    },
    runtimes: () => [...heldRuntimes.values()].map((held) => held.runtime),
    heldCount: () => heldRuntimes.size,
    dispose() {
      holderKeys.clear();
      for (const [key, held] of [...heldRuntimes]) {
        held.holders.clear();
        discard(key, held);
      }
    },
  };
}
