// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create, type MessageInitShape, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, type Client } from "@connectrpc/connect";
import race from "race-as-promised";

import type ConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import {
  PropagateAnnotationRequest_PropagateAnnotation_Direction as PropagationDirection,
  AnnotationService,
  type Frame as WireFrame,
  FrameSchema,
  type FrameSnapshot as WireFrameSnapshot,
  FrameSnapshotSchema,
  type ListTimelineRangesResponse_TimelineRange as WireTimelineRange,
  SaveAnnotationRequestSchema,
} from "@foxglove/studio-base/services/api/spatial-annotation";
import { expectingCodes } from "@foxglove/studio-base/util/coscene/rpcContext";

import type { RecordTimeline, TimelineSpan } from "./annotationCoverage";
import {
  AnnotationRpcError,
  PAYLOAD_TOO_LARGE,
  SegmentationError,
  segmentationErrorText,
  segmentationText,
} from "./errors";
import {
  FrameTimeIndex,
  microsToIso,
  microsToTimestamp,
  truncateToMicros,
  windowBoundaryMicros,
  wireFrameTimeMicros,
} from "./frameTime";
import { frameOfKey, mergeFrameWindow } from "./frameWindows";
import {
  inferMaskFrameSize,
  maskCountsCoverage,
  maskRunsFromCounts,
  validateMaskCounts,
} from "./maskCodec";
import {
  observationHasGeometry,
  polygonObservation,
  primeMaskAreaCache,
  summarizeObservation,
} from "./maskGeometry";
import { describeViolation, toContractPolygon } from "./polygonContract";
import { quickSegment } from "./quickSegment";
import { isSegmentationRecordName } from "./recordName";
import { SEGMENTATION_WINDOW_SEC } from "./segmentationWindow";
import {
  applySegmentationPatches,
  cloneSegmentation,
  frameInstanceKey,
  mergeSourceMetadata,
  mergeSourceMetadataWithChanges,
  patchAnnotationKeys,
  patchRemovesInstances,
  resolvePropagationSeeds,
  type SegmentationService,
  sourceFramesById,
  validateFrameWindow,
} from "./service";
import type {
  AnnotationSummary,
  FrameInstance,
  FrameWindow,
  ObservationGeometry,
  PropagationResult,
  SegmentationClass,
  SegmentationDocument,
  SegmentationFrame,
  SegmentationInstance,
  SegmentationPatch,
  SegmentationPolygon,
  SegmentationVideo,
  SubmitResult,
  UnreadableObservation,
} from "./types";
import { isUuid, polygonWireId } from "./wireIds";

export type AnnotationClient = Client<typeof AnnotationService>;
type WireFrameInit = MessageInitShape<typeof FrameSchema>;
/** One changed frame of a submission, as sent. `video` is the camera as it was when encoded. */
type PreparedSnapshot = { video: SegmentationVideo; snapshot: WireFrameSnapshot };

/** ListFrames rejects windows longer than this; longer local windows are read in pieces. */
const MAX_WINDOW_MICROS = BigInt(SEGMENTATION_WINDOW_SEC) * 1_000_000n;
const PAGE_SIZE = 1000;
/** 1000 pages of 1000: far beyond any record; only a misbehaving server reaches it. */
const MAX_PAGES = 1000;
/** How long an early window listing waits to be claimed by its loadFrameWindow. */
const WIRE_PREFETCH_TTL_MS = 30_000;
/**
 * Limits of one SaveAnnotation, well below the server's own (1000 frames, 16 MiB), because a proxy
 * in front of it may accept less. Bytes, not observations, decide: mask sizes vary too much. The
 * byte limit stays under 1 MiB to leave room for the gRPC-Web framing around the message.
 */
const MAX_SAVE_BYTES = 1000 * 1024;
const MAX_SAVE_FRAMES = 500;
/**
 * Models the backend accepts for mask/polygon seeds: it rejects anything but sam2.1-motion with
 * INVALID_ARGUMENT, and sam3.1 from the contract example is not deployed.
 */
const LIVE_PROPAGATION_MODELS = ["sam2.1-motion"];

export type LiveServiceDiagnostics = {
  recordName: string;
  /** Last ListTimelineRanges failure per topic (the tree then has no unloaded presence). */
  timelineErrors: Record<string, string>;
  /** Server observations whose frame_time matched no registered local frame. */
  unregisteredObservations: number;
  /** Server observations on a frame_time that two local frames truncate to. */
  collidingObservations: number;
  /** Server observations or propagation frames whose time is missing or not microsecond aligned. */
  misalignedTimes: number;
  /** Timeline ranges (in the current timeline) whose bounds are missing or not microsecond aligned. */
  misalignedRanges: number;
  /** Local microsecond collisions per topic. */
  localCollisions: Record<string, number>;
  /** Server masks whose counts do not decode at the topic's source size. */
  maskSizeMismatches: number;
  /** Frames read from the service (complete snapshots). */
  loadedFrames: number;
  /** Frames the last submission attempt has saved so far, and when its latest request succeeded. */
  lastSave?: { frames: number; at: number };
};

export type LiveSegmentationService = SegmentationService & {
  readonly backend: "live";
  readonly recordName: string;
  /**
   * Presence from ListTimelineRanges for registered frames whose geometry is not loaded. Frames
   * registered, loaded or released change this table in place (copying it per window would cost
   * the whole recording); a rebuild replaces it.
   */
  timelineSummaries: () => Readonly<Record<string, AnnotationSummary>>;
  /**
   * The keys changed in place in the `timelineSummaries()` table since the previous call, which
   * clears them. A replaced table is a new object: compare the whole table then.
   */
  takeTimelineChanges: () => ReadonlySet<string>;
  /** Called after timeline presence changes outside a document read (a camera registered later). */
  subscribeTimeline: (listener: () => void) => () => void;
  /** Annotated times over the whole recording. Stable until `subscribeTimeline` fires. */
  recordTimeline: () => RecordTimeline;
  diagnostics: () => LiveServiceDiagnostics;
  /**
   * Why some cameras show no annotation presence on frames whose geometry is not loaded yet, or
   * undefined. Stable between changes; `subscribeTimeline` fires when it changes.
   */
  timelineWarning: () => string | undefined;
  /**
   * Whether the timelines of these cameras are known: `pending` while one is still being read,
   * `warning` when a read failed. Frames whose geometry is not loaded show their annotations only
   * through the timeline, so a bulk edit over them waits for it. Read when `subscribeTimeline`
   * fires.
   */
  timelineStateFor: (videoIds: readonly string[]) => { pending: boolean; warning?: string };
  /**
   * Whether a listing of this topic has returned a mask observation, before any of its frames is
   * loaded (the preview lists a window while its frame times are read); `subscribeTimeline` fires
   * when it becomes true. Polygons alone do not count: only masks need the 3D renderer.
   */
  expectsMasks: (topic: string) => boolean;
};

export { AnnotationRpcError } from "./errors";

/** `Code.FailedPrecondition` (9) → `FAILED_PRECONDITION`; unknown numbers stay numeric. */
export function rpcCodeName(code: number): string {
  const name = (Code as unknown as Record<number, string | undefined>)[code];
  return name == undefined ? String(code) : name.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
}

/** The code of a failed call. A bare HTTP 413 reaches us as UNKNOWN with only this message. */
function rpcErrorCode(error: ConnectError): string {
  return error.code === Code.Unknown && error.rawMessage === "HTTP 413"
    ? PAYLOAD_TOO_LARGE
    : rpcCodeName(error.code);
}

/**
 * The server's refusal of a propagation whose range touches more than one source MCAP of the
 * topic (`AnnotationPropagationMedia.select`): the first version reads a single file per run.
 * The status carries no structured reason (no `google.rpc.ErrorInfo`), so this matches the
 * server's wording; if it changes, the refusal falls back to the generic message with the
 * server's text, which still says what happened.
 */
const MULTIPLE_SOURCE_FILES = /multiple source MCAP files/i;

/** The service's refusal of a save over its size or frame limit (RESOURCE_EXHAUSTED). */
const SUBMISSION_LIMIT = /submission limit exceeded/i;

/**
 * A propagation failure the user can act on: a range that spans several source files says so and
 * how to work around it, instead of the server's English text. Undefined for other failures.
 */
export function multipleSourceFilesError(
  code: string,
  detail: string,
  cause?: unknown,
): SegmentationError | undefined {
  return code === "FAILED_PRECONDITION" && MULTIPLE_SOURCE_FILES.test(detail)
    ? new SegmentationError("errorPropagationMultipleSourceFiles", {}, { cause })
    : undefined;
}

/**
 * A ConnectError as an AnnotationRpcError; anything else (including cancellation, which callers
 * detect through their abort signal) unchanged.
 */
function toRpcError(error: unknown): unknown {
  if (error instanceof ConnectError && error.code !== Code.Canceled) {
    return new AnnotationRpcError(rpcErrorCode(error), describeRpcError(error), {
      cause: error,
      detail: error.rawMessage,
    });
  }
  return error;
}

/** gRPC status as a short user-facing message, e.g. "FAILED_PRECONDITION: …". */
function describeRpcError(error: unknown): string {
  if (error instanceof ConnectError) {
    return `${rpcErrorCode(error)}: ${error.rawMessage}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function idOf(resourceName: string): string {
  const id = resourceName.slice(resourceName.lastIndexOf("/") + 1);
  if (id.length === 0) {
    throw new Error(`Invalid resource name ${resourceName}`);
  }
  return id;
}

function sizeOf(video: SegmentationVideo): { width: number; height: number } {
  if (
    video.width == undefined ||
    video.height == undefined ||
    video.width <= 0 ||
    video.height <= 0
  ) {
    // Masks and pixel polygons cannot be bound without the decoded source size; never guess.
    throw new SegmentationError("errorSourceSizeUnknownForTopic", {
      topic: video.topic ?? video.id,
    });
  }
  return { width: video.width, height: video.height };
}

/** Index of the first frame at or after `micros` in frames sorted by time. */
function lowerBound(frames: readonly { micros: bigint }[], micros: bigint): number {
  let low = 0;
  let high = frames.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (frames[mid]!.micros < micros) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/** `prepared` without the observations of `instanceIds`. */
function withoutInstances(
  prepared: PreparedSnapshot,
  instanceIds: ReadonlySet<string>,
): PreparedSnapshot {
  const annotations = prepared.snapshot.annotations.filter(
    (wire) => !instanceIds.has(idOf(wire.instance)),
  );
  return annotations.length === prepared.snapshot.annotations.length
    ? prepared
    : { ...prepared, snapshot: { ...prepared.snapshot, annotations } };
}

/**
 * Splits a save into requests within MAX_SAVE_BYTES and MAX_SAVE_FRAMES, in order. A frame is never
 * split, because its snapshot replaces the whole frame. One that is too large goes after the others,
 * without the observations of `removed`, the instances this submission deletes next: they must not
 * be what makes it too large. If it still is, it gets its own request at the very end, so that
 * everything else is saved when the server refuses it.
 * Lazy: each request is measured just before it is sent.
 */
function* saveRequests(
  record: string,
  snapshots: ReadonlyMap<string, PreparedSnapshot>,
  removed: ReadonlySet<string>,
): Generator<Map<string, PreparedSnapshot>> {
  const encodedSize = (init: MessageInitShape<typeof SaveAnnotationRequestSchema>) =>
    toBinary(SaveAnnotationRequestSchema, create(SaveAnnotationRequestSchema, init)).byteLength;
  const emptySize = encodedSize({ record });
  function* fill(
    items: ReadonlyMap<string, PreparedSnapshot>,
    onTooLarge: (frameId: string, prepared: PreparedSnapshot) => void,
  ): Generator<Map<string, PreparedSnapshot>> {
    let frames = new Map<string, PreparedSnapshot>();
    let size = emptySize;
    for (const [frameId, prepared] of items) {
      // Repeated fields concatenate, so the sizes of one-frame requests add up exactly.
      const frameSize = encodedSize({ frames: [prepared.snapshot] });
      if (emptySize + frameSize > MAX_SAVE_BYTES) {
        onTooLarge(frameId, prepared);
        continue;
      }
      if (
        frames.size > 0 &&
        (frames.size >= MAX_SAVE_FRAMES || size + frameSize > MAX_SAVE_BYTES)
      ) {
        yield frames;
        frames = new Map();
        size = emptySize;
      }
      frames.set(frameId, prepared);
      size += frameSize;
    }
    if (frames.size > 0) {
      yield frames;
    }
  }
  const reduced = new Map<string, PreparedSnapshot>();
  yield* fill(snapshots, (frameId, prepared) => {
    reduced.set(frameId, withoutInstances(prepared, removed));
  });
  const alone: Map<string, PreparedSnapshot>[] = [];
  yield* fill(reduced, (frameId, prepared) => {
    alone.push(new Map([[frameId, prepared]]));
  });
  yield* alone;
}

/** `pending`, or the abort of `signal` if that comes first. */
async function raceAbort<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal == undefined) {
    return await pending;
  }
  throwIfAborted(signal);
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await race([pending, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("Aborted", "AbortError");
  }
}

/**
 * A document the caller may keep: new containers for everything the adapter edits in place, the
 * same (immutable) observation, catalog and source values. A deep copy of every loaded mask
 * would cost a full document walk per save.
 */
function snapshotOfDocument(document: SegmentationDocument): SegmentationDocument {
  const { unreadableObservations, ...rest } = document;
  return {
    ...rest,
    classes: [...document.classes],
    instances: [...document.instances],
    annotations: { ...document.annotations },
    annotationSummaries: { ...document.annotationSummaries },
    ...(unreadableObservations ? { unreadableObservations: { ...unreadableObservations } } : {}),
  };
}

/**
 * Adapter from the editor's service boundary to the AnnotationService
 * (coscene.dataplatform.v1alpha3). The backend keeps only current state, with no revisions or version
 * checks. Saves from other tabs or users simply overwrite the frames they send (see
 * docs/segmentation-api-integration.md).
 */
export function createSegmentationServiceForClient(options: {
  client: AnnotationClient;
  /** `warehouses/{w}/projects/{p}/records/{r}` */
  recordName: string;
  /** Recording start; frame windows are offsets from it. */
  startNs: bigint;
  /** Source metadata (record id, videos, frames) known when the session opens. */
  document: SegmentationDocument;
  models?: string[];
}): LiveSegmentationService {
  const { client, recordName, startNs } = options;
  const models = options.models ?? LIVE_PROPAGATION_MODELS;
  let doc: SegmentationDocument = {
    ...cloneSegmentation(options.document),
    classes: [],
    instances: [],
    annotations: {},
    annotationSummaries: {},
  };
  /** Frames whose complete server snapshot is in `doc.annotations`. */
  const loadedFrames = new Set<string>();
  /** `occluded` has no editor field; keep the server value so a save does not reset it. */
  const occluded = new Map<string, boolean>();
  /**
   * Server observations the editor cannot show (`doc.unreadableObservations`), as read. A frame
   * snapshot replaces the whole frame, so they are re-sent verbatim until the user replaces or
   * clears that instance on that frame.
   */
  const opaqueWires = new Map<string, WireFrame>();
  const indexes = new Map<string, FrameTimeIndex>();
  /**
   * Bumped by every save. A read that started before a save must not replace what that save wrote
   * (or bring back an instance it deleted): the server answered from the state before it.
   */
  let saveEpoch = 0;
  const frameSavedAt = new Map<string, number>();
  const instanceDeletedAt = new Map<string, number>();
  /**
   * Frames saved by the submission that has not finished yet, so that its retry skips them: sending
   * them again would overwrite what others saved since. One is enough: a failed submission is
   * retried or discarded before another one is sent.
   */
  let unfinished: { requestId: string; savedFrames: Set<string> } | undefined;
  const ranges = new Map<string, WireTimelineRange[]>();
  let summaries: Record<string, AnnotationSummary> = {};
  /** Keys changed in place in `summaries` not taken yet; see takeTimelineChanges. */
  let summaryChanges: Set<string> | undefined;
  const timelineListeners = new Set<() => void>();
  /** Latest timeline read per camera, shared with previews while a new camera is loading. */
  const timelineReads = new Map<string, Promise<void>>();
  /** Aborts reads this service starts on its own (a camera registered later); see dispose(). */
  const background = new AbortController();
  let timelineWarning: string | undefined;
  /** Reads that have finished, either way; a read not in here is still in flight. */
  const settledReads = new WeakSet<Promise<void>>();
  /** False until the first timeline refresh has finished: nothing is known before that. */
  let timelineReady = false;
  /** Topics a listing has shown a mask on; see expectsMasks. */
  const maskTopics = new Set<string>();
  function noteMaskTopic(topic: string, wires: readonly WireFrame[]): void {
    if (!maskTopics.has(topic) && wires.some((wire) => wire.geometry.case === "mask")) {
      maskTopics.add(topic);
      notifyTimeline();
    }
  }
  let recordTimeline: RecordTimeline | undefined;
  /** `ranges` by instance. Rebuilt on demand after they change. */
  function buildRecordTimeline(): RecordTimeline {
    const byVideo = new Map<string, Map<string, TimelineSpan[]>>();
    for (const [videoId, items] of ranges) {
      const byInstance = new Map<string, TimelineSpan[]>();
      for (const range of items) {
        const fromMicros = wireFrameTimeMicros(range.startTime);
        const toMicros = wireFrameTimeMicros(range.endTime);
        if (fromMicros == undefined || toMicros == undefined || toMicros < fromMicros) {
          continue;
        }
        const instanceId = idOf(range.instance);
        const spans = byInstance.get(instanceId);
        if (spans) {
          spans.push({ fromMicros, toMicros });
        } else {
          byInstance.set(instanceId, [{ fromMicros, toMicros }]);
        }
      }
      byVideo.set(videoId, byInstance);
    }
    return { startNs, byVideo };
  }
  const notifyTimeline = () => {
    for (const listener of timelineListeners) {
      listener();
    }
  };
  const diagnostics: LiveServiceDiagnostics = {
    recordName,
    timelineErrors: {},
    unregisteredObservations: 0,
    collidingObservations: 0,
    misalignedTimes: 0,
    misalignedRanges: 0,
    localCollisions: {},
    maskSizeMismatches: 0,
    loadedFrames: 0,
  };

  const classResource = (id: string) => `${recordName}/classes/${id}`;
  const instanceResource = (id: string) => `${recordName}/instances/${id}`;

  function requireUuid(id: string, kind: string): string {
    if (!isUuid(id)) {
      throw new SegmentationError("errorNotUuid", { kind, id });
    }
    return id;
  }

  function indexOf(videoId: string): FrameTimeIndex {
    let index = indexes.get(videoId);
    if (!index) {
      index = new FrameTimeIndex();
      indexes.set(videoId, index);
    }
    return index;
  }

  function reindex(frames: readonly SegmentationFrame[] = doc.frames): void {
    const videoIds = new Set<string>();
    for (const frame of frames) {
      indexOf(frame.videoId).add(frame);
      videoIds.add(frame.videoId);
    }
    for (const video of doc.videos.filter(
      (item) => frames === doc.frames || videoIds.has(item.id),
    )) {
      const count = indexes.get(video.id)?.collisionCount() ?? 0;
      if (count > 0) {
        diagnostics.localCollisions[video.topic ?? video.id] = count;
      }
    }
  }
  reindex();

  function videoOf(videoId: string): SegmentationVideo & { topic: string } {
    const video = doc.videos.find((item) => item.id === videoId);
    if (!video?.topic) {
      throw new Error(`Video ${videoId} has no topic`);
    }
    return video as SegmentationVideo & { topic: string };
  }

  /**
   * Adds to `into` the timeline summaries of `frames` (all of them, or only those whose geometry is
   * not loaded). Returns how many ranges have no usable times.
   */
  function timelineSummariesOf(
    frames: Iterable<SegmentationFrame>,
    into: Record<string, AnnotationSummary>,
    { includeLoaded = false }: { includeLoaded?: boolean } = {},
  ): number {
    const framesByVideo = new Map<string, { id: string; micros: bigint }[]>();
    for (const frame of frames) {
      if (
        (!includeLoaded && loadedFrames.has(frame.id)) ||
        (ranges.get(frame.videoId)?.length ?? 0) === 0
      ) {
        continue;
      }
      const list = framesByVideo.get(frame.videoId) ?? [];
      list.push({ id: frame.id, micros: truncateToMicros(frame.logTimeNs) });
      framesByVideo.set(frame.videoId, list);
    }
    let misaligned = 0;
    for (const [videoId, list] of framesByVideo) {
      list.sort((left, right) =>
        left.micros < right.micros ? -1 : left.micros > right.micros ? 1 : 0,
      );
      for (const range of ranges.get(videoId) ?? []) {
        const from = wireFrameTimeMicros(range.startTime);
        const to = wireFrameTimeMicros(range.endTime);
        if (from == undefined || to == undefined) {
          misaligned++;
          continue;
        }
        const instanceId = idOf(range.instance);
        // Frames are sorted: find the first at or after `from`, walk until past `to`.
        for (let i = lowerBound(list, from); i < list.length && list[i]!.micros <= to; i++) {
          into[frameInstanceKey(list[i]!.id, instanceId)] = {
            polygonCount: 0,
            pointCount: 0,
            fromTimeline: true,
          };
        }
      }
    }
    return misaligned;
  }

  /** Summaries from timeline ranges, for registered frames whose geometry is not loaded. */
  function rebuildSummaries(): void {
    const next: Record<string, AnnotationSummary> = {};
    diagnostics.misalignedRanges = timelineSummariesOf(doc.frames, next);
    summaries = next;
    summaryChanges = undefined;
  }

  function noteSummaryChange(key: string): void {
    (summaryChanges ??= new Set()).add(key);
  }

  /**
   * What `rebuildSummaries` would give after `frames` were registered or released: only their
   * entries are worked out, in place. Returns whether anything changed.
   */
  function addTimelineSummaries(frames: readonly SegmentationFrame[]): boolean {
    const entries: Record<string, AnnotationSummary> = {};
    timelineSummariesOf(frames, entries);
    let changed = false;
    for (const key in entries) {
      if (!(key in summaries)) {
        summaries[key] = entries[key]!;
        noteSummaryChange(key);
        changed = true;
      }
    }
    return changed;
  }

  function framesWithIds(ids: ReadonlySet<string>): SegmentationFrame[] {
    const byId = sourceFramesById(doc.frames);
    const frames: SegmentationFrame[] = [];
    for (const id of ids) {
      const frame = byId.get(id);
      if (frame) {
        frames.push(frame);
      }
    }
    return frames;
  }

  /** What `rebuildSummaries` would give after `frames` were loaded: their entries go. */
  function dropTimelineSummaries(frames: readonly SegmentationFrame[]): boolean {
    const entries: Record<string, AnnotationSummary> = {};
    timelineSummariesOf(frames, entries, { includeLoaded: true });
    let changed = false;
    for (const key in entries) {
      if (key in summaries) {
        delete summaries[key];
        noteSummaryChange(key);
        changed = true;
      }
    }
    return changed;
  }

  async function listAll<T>(
    page: (token: string) => Promise<{ items: T[]; next: string }>,
  ): Promise<T[]> {
    const items: T[] = [];
    const seen = new Set<string>();
    let token = "";
    do {
      // A server that hands back a token it already gave would otherwise loop forever.
      if (seen.size >= MAX_PAGES) {
        throw new Error(`Listing stopped after ${MAX_PAGES} pages`);
      }
      seen.add(token);
      const result = await page(token);
      items.push(...result.items);
      token = result.next;
      if (token.length > 0 && seen.has(token)) {
        throw new Error(`The service repeated page token ${token}`);
      }
    } while (token.length > 0);
    return items;
  }

  const listInstances = async (signal?: AbortSignal) =>
    await listAll(async (pageToken) => {
      const response = await client.listInstances(
        { parent: recordName, pageSize: PAGE_SIZE, pageToken },
        { signal },
      );
      return { items: response.instances, next: response.nextPageToken };
    });

  async function readTimeline(videoId: string, topic: string, signal?: AbortSignal): Promise<void> {
    const read: Promise<void> = listAll(async (pageToken) => {
      const response = await client.listTimelineRanges(
        { parent: recordName, topic, pageSize: PAGE_SIZE, pageToken },
        { signal },
      );
      return { items: response.timelineRanges, next: response.nextPageToken };
    }).then(
      (items) => {
        settledReads.add(read);
        if (timelineReads.get(videoId) === read) {
          ranges.set(videoId, items);
          recordTimeline = undefined;
          delete diagnostics.timelineErrors[topic];
        }
      },
      (error: unknown) => {
        settledReads.add(read);
        if (timelineReads.get(videoId) === read) {
          timelineReads.delete(videoId);
          ranges.delete(videoId);
          recordTimeline = undefined;
          throwIfAborted(signal);
          diagnostics.timelineErrors[topic] = describeRpcError(error);
        }
      },
    );
    timelineReads.set(videoId, read);
    await read;
  }

  /**
   * Reads again the timelines of cameras a save touched: each acknowledged frame drops its
   * camera's read record, and until they are read again those cameras count as unknown.
   */
  function refreshSavedTimelines(): void {
    const savedVideos = doc.videos.filter(
      (video) => ranges.has(video.id) && !timelineReads.has(video.id),
    );
    if (savedVideos.length > 0) {
      void refreshTimeline(background.signal, savedVideos)
        .then(notifyTimeline)
        .catch(() => {
          // Aborted by dispose(); per-topic failures are in diagnostics.timelineErrors.
        });
    }
  }

  async function refreshTimeline(signal?: AbortSignal, videos = doc.videos): Promise<void> {
    await Promise.all(
      videos.map(async (video) => {
        if (video.topic != undefined && video.topic !== "") {
          await readTimeline(video.id, video.topic, signal);
        }
      }),
    );
    rebuildSummaries();
    const errors = Object.entries(diagnostics.timelineErrors);
    const warning =
      errors.length === 0
        ? undefined
        : errors.map(([topic, error]) => `${topic}: ${error}`).join("; ");
    timelineReady = true;
    timelineWarning = warning;
    // Every caller publishes the read once it has landed (`.then(notifyTimeline)`).
  }

  /** The frame size a mask of another size was drawn at; undefined when its counts are malformed. */
  function maskSizeOf(counts: string, size: { width: number; height: number }) {
    try {
      return inferMaskFrameSize(maskCountsCoverage(counts), size.width, size.height);
    } catch {
      return undefined;
    }
  }

  /** A wire observation as editor geometry, or why the editor cannot show it. */
  function toObservation(
    wire: WireFrame,
    video: SegmentationVideo & { topic: string },
    size: { width: number; height: number },
    frameId: string,
  ): FrameInstance | { unreadable: string; noGeometry?: true } {
    const instanceId = idOf(wire.instance);
    if (wire.geometry.case === "mask") {
      const counts = wire.geometry.value.counts;
      let area: number;
      try {
        area = validateMaskCounts(counts, size.width, size.height);
      } catch (error) {
        diagnostics.maskSizeMismatches++;
        const madeFor = maskSizeOf(counts, size);
        if (madeFor) {
          // Same topic, another decoded size (e.g. another transcode quality): say which.
          return {
            unreadable: segmentationText("unreadableMaskOtherSize", {
              topic: video.topic,
              maskWidth: madeFor.width,
              maskHeight: madeFor.height,
              width: size.width,
              height: size.height,
            }),
          };
        }
        return {
          unreadable: segmentationText("unreadableMaskSize", {
            topic: video.topic,
            width: size.width,
            height: size.height,
            error: segmentationErrorText(error),
          }),
        };
      }
      primeMaskAreaCache(counts, area);
      return area > 0
        ? {
            frameId,
            instanceId,
            kind: "mask",
            mask: { counts, width: size.width, height: size.height },
          }
        : { unreadable: segmentationText("unreadableEmptyMask"), noGeometry: true };
    }
    if (wire.geometry.case === "polygons") {
      const observation = polygonObservation(
        frameId,
        instanceId,
        wire.geometry.value.polygons.map((polygon) => ({
          id: polygon.id,
          topic: video.topic,
          points: polygon.points.map((point) => ({
            x: point.x / size.width,
            y: point.y / size.height,
          })),
        })),
      );
      return (
        observation ?? {
          unreadable: segmentationText("unreadableFewVertices"),
          noGeometry: true,
        }
      );
    }
    return { unreadable: segmentationText("unreadableNoGeometry"), noGeometry: true };
  }

  /** ListFrames over `[fromMicros, toMicros)` of one camera, in windows the service accepts. */
  async function listWindowWires(
    videoId: string,
    fromMicros: bigint,
    toMicros: bigint,
    signal?: AbortSignal,
  ): Promise<WireFrame[]> {
    const { topic } = videoOf(videoId);
    const rangesToRead: { start: bigint; end: bigint }[] = [];
    for (let start = fromMicros; start < toMicros; start += MAX_WINDOW_MICROS) {
      const end = start + MAX_WINDOW_MICROS < toMicros ? start + MAX_WINDOW_MICROS : toMicros;
      rangesToRead.push({ start, end });
    }
    const wireChunks = await Promise.all(
      rangesToRead.map(
        async ({ start, end }) =>
          await listAll(async (pageToken) => {
            const response = await client.listFrames(
              {
                parent: recordName,
                topic,
                startTime: microsToTimestamp(start),
                endTime: microsToTimestamp(end),
                pageSize: PAGE_SIZE,
                pageToken,
              },
              { signal },
            );
            return { items: response.frames, next: response.nextPageToken };
          }),
      ),
    );
    return wireChunks.flat();
  }

  type WirePrefetch = {
    /** saveEpoch when the listing started: saves after it win over what it returns. */
    epoch: number;
    wires: Promise<WireFrame[]>;
    controller: AbortController;
    expiry?: ReturnType<typeof setTimeout>;
    cleanupSignal?: () => void;
  };
  /** Early window listings not consumed yet, by camera and wire range. */
  const wirePrefetches = new Map<string, WirePrefetch>();
  const wirePrefetchKey = (videoId: string, fromMicros: bigint, toMicros: bigint) =>
    `${videoId}\u0000${fromMicros}\u0000${toMicros}`;
  function dropWirePrefetch(key: string): void {
    const entry = wirePrefetches.get(key);
    if (!entry) {
      return;
    }
    wirePrefetches.delete(key);
    clearTimeout(entry.expiry);
    entry.cleanupSignal?.();
    entry.cleanupSignal = undefined;
    entry.controller.abort();
  }
  function takeWirePrefetch(
    videoId: string,
    fromMicros: bigint,
    toMicros: bigint,
  ): WirePrefetch | undefined {
    const key = wirePrefetchKey(videoId, fromMicros, toMicros);
    const entry = wirePrefetches.get(key);
    if (!entry || entry.controller.signal.aborted) {
      return undefined;
    }
    wirePrefetches.delete(key);
    clearTimeout(entry.expiry);
    entry.cleanupSignal?.();
    entry.cleanupSignal = undefined;
    return entry;
  }

  /** Reads `[fromMicros, toMicros)` of one topic and makes it the complete state of those frames. */
  async function readRange(
    videoId: string,
    fromMicros: bigint,
    toMicros: bigint,
    signal?: AbortSignal,
    onlyFrames?: ReadonlySet<string>,
  ): Promise<{
    annotations: Record<string, FrameInstance>;
    unreadable: Record<string, UnreadableObservation>;
    /** Frames this read made loaded. */
    covered: ReadonlySet<string>;
  }> {
    // A listing started before this camera's frames were registered (see prefetchWindowWires)
    // answers for its window. Its observations are matched here, against the frames registered
    // now, and saves since it started win over it exactly as over a read started then.
    const early =
      onlyFrames == undefined ? takeWirePrefetch(videoId, fromMicros, toMicros) : undefined;
    const startedAt = early?.epoch ?? saveEpoch;
    const changedSince = (frameId: string, instanceId?: string) =>
      (frameSavedAt.get(frameId) ?? 0) > startedAt ||
      (instanceId != undefined && (instanceDeletedAt.get(instanceId) ?? 0) > startedAt);
    let wireFrames: WireFrame[] | undefined;
    if (early) {
      try {
        wireFrames = await raceAbort(early.wires, signal);
      } catch {
        if (signal?.aborted === true) {
          early.controller.abort();
        }
        throwIfAborted(signal);
        // The early listing failed or was dropped by its caller: list again below.
      }
    }
    wireFrames ??= await listWindowWires(videoId, fromMicros, toMicros, signal);
    throwIfAborted(signal);
    noteMaskTopic(videoOf(videoId).topic, wireFrames);
    const covered = new Set<string>();
    const saved = new Set<string>();
    for (const frame of doc.frames) {
      if (frame.videoId !== videoId || (onlyFrames && !onlyFrames.has(frame.id))) {
        continue;
      }
      const micros = truncateToMicros(frame.logTimeNs);
      if (micros < fromMicros || micros >= toMicros) {
        continue;
      }
      if (changedSince(frame.id)) {
        if (!loadedFrames.has(frame.id)) {
          // The post-save state was evicted while the read was pending.
          return await readRange(videoId, fromMicros, toMicros, signal, onlyFrames);
        }
        saved.add(frame.id);
      } else {
        covered.add(frame.id);
      }
    }
    const video = videoOf(videoId);
    const index = indexOf(videoId);
    const annotations: Record<string, FrameInstance> = {};
    const unreadable: Record<string, UnreadableObservation> = {};
    const unreadableWires = new Map<string, WireFrame>();
    const size = wireFrames.length > 0 ? sizeOf(video) : undefined;
    for (const wire of wireFrames) {
      const wireMicros = wireFrameTimeMicros(wire.frameTime);
      if (wireMicros == undefined) {
        // No local frame can have this time; skip it rather than fail the whole window.
        diagnostics.misalignedTimes++;
        continue;
      }
      const resolved = index.resolve(wireMicros);
      if ("missing" in resolved) {
        if (resolved.missing === "collision") {
          diagnostics.collidingObservations++;
        } else {
          diagnostics.unregisteredObservations++;
        }
        continue;
      }
      const instanceId = idOf(wire.instance);
      if (!covered.has(resolved.frameId) || changedSince(resolved.frameId, instanceId)) {
        continue;
      }
      const observation = toObservation(wire, video, size!, resolved.frameId);
      const key = frameInstanceKey(resolved.frameId, instanceId);
      occluded.set(key, wire.occluded);
      if ("unreadable" in observation) {
        unreadable[key] = { frameId: resolved.frameId, instanceId, reason: observation.unreadable };
        unreadableWires.set(key, wire);
      } else {
        annotations[key] = observation;
      }
    }
    // A frame saved during the read already holds its newer state. Return the whole frame.
    for (const [key, annotation] of Object.entries(doc.annotations)) {
      if (covered.has(annotation.frameId)) {
        delete doc.annotations[key];
      } else if (saved.has(annotation.frameId)) {
        annotations[key] = annotation;
      }
    }
    for (const key of Object.keys(doc.annotationSummaries)) {
      if (covered.has(frameOfKey(key))) {
        delete doc.annotationSummaries[key];
      }
    }
    for (const key of occluded.keys()) {
      if (covered.has(frameOfKey(key)) && !(key in annotations) && !(key in unreadable)) {
        occluded.delete(key);
      }
    }
    for (const [key, annotation] of Object.entries(annotations)) {
      if (covered.has(annotation.frameId)) {
        // Mask observations are immutable; only polygon observations need defensive cloning.
        doc.annotations[key] =
          annotation.kind === "mask" ? annotation : cloneSegmentation(annotation);
        doc.annotationSummaries[key] = summarizeObservation(annotation);
      }
    }
    const keptUnreadable = Object.entries(doc.unreadableObservations ?? {}).filter(
      ([key, item]) => {
        if (covered.has(item.frameId)) {
          opaqueWires.delete(key);
          return false;
        }
        if (saved.has(item.frameId)) {
          unreadable[key] = item;
        }
        return true;
      },
    );
    for (const [key, wire] of unreadableWires) {
      opaqueWires.set(key, wire);
    }
    const nextUnreadable = {
      ...Object.fromEntries(keptUnreadable),
      ...Object.fromEntries(
        Object.entries(unreadable).filter(([, item]) => covered.has(item.frameId)),
      ),
    };
    if (Object.keys(nextUnreadable).length > 0) {
      doc.unreadableObservations = nextUnreadable;
    } else {
      delete doc.unreadableObservations;
    }
    for (const id of covered) {
      loadedFrames.add(id);
    }
    diagnostics.loadedFrames = loadedFrames.size;
    return { annotations, unreadable, covered };
  }

  /**
   * Forgets the geometry of frames the store no longer holds. A later save of one of them reads
   * it again first (ensureFramesLoaded), so its snapshot is complete. Summaries stay, as the store
   * keeps them for its evicted frames.
   */
  function releaseFrames(frameIds: ReadonlySet<string>, options?: { forgetSummaries: true }): void {
    for (const [key, annotation] of Object.entries(doc.annotations)) {
      if (frameIds.has(annotation.frameId)) {
        delete doc.annotations[key];
      }
    }
    if (doc.unreadableObservations) {
      for (const [key, item] of Object.entries(doc.unreadableObservations)) {
        if (frameIds.has(item.frameId)) {
          delete doc.unreadableObservations[key];
          opaqueWires.delete(key);
        }
      }
      if (Object.keys(doc.unreadableObservations).length === 0) {
        delete doc.unreadableObservations;
      }
    }
    for (const key of occluded.keys()) {
      if (frameIds.has(frameOfKey(key))) {
        occluded.delete(key);
      }
    }
    for (const id of frameIds) {
      loadedFrames.delete(id);
    }
    // Unloaded again: the timeline speaks for them, as a rebuild would have it.
    addTimelineSummaries(framesWithIds(frameIds));
    if (options?.forgetSummaries) {
      for (const key of Object.keys(doc.annotationSummaries)) {
        if (frameIds.has(frameOfKey(key))) {
          delete doc.annotationSummaries[key];
        }
      }
    }
    diagnostics.loadedFrames = loadedFrames.size;
  }

  /**
   * Reads every frame a save will snapshot. Unloaded frames of one camera are read together, in
   * time order, as the fewest ListFrames windows that cover them; cameras are read in parallel.
   */
  async function ensureFramesLoaded(frameIds: Iterable<string>): Promise<void> {
    const framesById = new Map(doc.frames.map((frame) => [frame.id, frame]));
    const byVideo = new Map<string, { frameId: string; micros: bigint }[]>();
    for (const frameId of frameIds) {
      if (loadedFrames.has(frameId)) {
        continue;
      }
      const frame = framesById.get(frameId);
      if (!frame) {
        throw new Error(`Frame ${frameId} is not in the media index`);
      }
      const list = byVideo.get(frame.videoId) ?? [];
      list.push({ frameId, micros: indexOf(frame.videoId).frameTimeOf(frame.id) });
      byVideo.set(frame.videoId, list);
    }
    await Promise.all(
      [...byVideo].map(async ([videoId, frames]) => {
        frames.sort((left, right) =>
          left.micros < right.micros ? -1 : left.micros > right.micros ? 1 : 0,
        );
        for (let i = 0; i < frames.length;) {
          const from = frames[i]!.micros;
          let last = from;
          const requested = new Set<string>();
          // One window holds every frame within MAX_WINDOW_MICROS of the first.
          while (i < frames.length && frames[i]!.micros - from < MAX_WINDOW_MICROS) {
            last = frames[i]!.micros;
            requested.add(frames[i]!.frameId);
            i++;
          }
          await readRange(videoId, from, last + 1n, undefined, requested);
        }
      }),
    );
  }

  function wirePolygons(
    polygons: SegmentationPolygon[],
    instanceName: string,
    size: { width: number; height: number },
    topic: string,
  ) {
    return polygons.map((polygon, index) => {
      if (polygon.topic != undefined && polygon.topic !== topic) {
        throw new Error(`Polygon ${polygon.id} belongs to ${polygon.topic}, not ${topic}`);
      }
      // Drafts never reach the document; a stored polygon below the contract minimum is a bug.
      if (polygon.points.length < 3) {
        throw new Error(
          `Polygon ${polygon.id} has ${polygon.points.length} vertices; a polygon needs at least 3`,
        );
      }
      // Check what AnnotationGeometry checks before any request, so a bad polygon is named
      // here instead of failing the whole save or propagation with INVALID_ARGUMENT.
      const { points, clamped, violation } = toContractPolygon(polygon.points, size);
      if (violation) {
        // A vertex outside the frame is moved onto its edge; say so, since the editor still draws
        // it where it was and the resulting overlap or repeat is otherwise invisible.
        throw new SegmentationError("errorPolygonContract", {
          topic,
          position: index + 1,
          violation: describeViolation(violation),
          clampNote: clamped ? segmentationText("errorPolygonClamped") : "",
          rule: violation,
        });
      }
      return { id: polygonWireId(recordName, instanceName, polygon.id), points };
    });
  }

  /**
   * One observation on the wire. Checks everything AnnotationGeometry checks and what it does not
   * (mask pixel total, coordinates within the frame), so a bad observation is named here instead
   * of failing the whole save, or being stored and later unreadable.
   */
  function wireObservation(
    annotation: { instanceId: string; frameId: string } & ObservationGeometry,
    topic: string,
    size: { width: number; height: number },
    frameTime: { seconds: bigint; nanos: number },
  ): WireFrameInit {
    const instance = instanceResource(requireUuid(annotation.instanceId, "Instance"));
    const occludedValue =
      occluded.get(frameInstanceKey(annotation.frameId, annotation.instanceId)) ?? false;
    if (annotation.kind === "mask") {
      const { mask } = annotation;
      if (mask.width !== size.width || mask.height !== size.height) {
        throw new Error(
          `Mask is bound to ${mask.width}×${mask.height}, but ${topic} decodes at ${size.width}×${size.height}`,
        );
      }
      // Throws unless the counts cover exactly width × height (the backend does not check this).
      if (maskRunsFromCounts(mask.counts, size.width, size.height).area === 0) {
        throw new SegmentationError("errorSaveEmptyMask", { topic });
      }
      return {
        instance,
        frameTime,
        occluded: occludedValue,
        geometry: { case: "mask" as const, value: { counts: mask.counts } },
      };
    }
    const polygons = wirePolygons(annotation.polygons, instance, size, topic);
    if (polygons.length === 0) {
      throw new SegmentationError("errorSavePolygonIncomplete", { topic });
    }
    return {
      instance,
      frameTime,
      occluded: occludedValue,
      geometry: { case: "polygons" as const, value: { polygons } },
    };
  }

  function snapshotsFor(candidate: SegmentationDocument, frameIds: Set<string>) {
    const byFrame = new Map<string, FrameInstance[]>();
    for (const annotation of Object.values(candidate.annotations)) {
      if (frameIds.has(annotation.frameId) && observationHasGeometry(annotation)) {
        const list = byFrame.get(annotation.frameId) ?? [];
        list.push(annotation);
        byFrame.set(annotation.frameId, list);
      }
    }
    // What the editor could not read is still on the server: keep it, untouched.
    const opaqueByFrame = new Map<string, WireFrame[]>();
    for (const [key, unreadable] of Object.entries(candidate.unreadableObservations ?? {})) {
      const wire = opaqueWires.get(key);
      if (frameIds.has(unreadable.frameId) && wire && !(key in candidate.annotations)) {
        const list = opaqueByFrame.get(unreadable.frameId) ?? [];
        list.push(wire);
        opaqueByFrame.set(unreadable.frameId, list);
      }
    }
    const framesById = new Map(candidate.frames.map((frame) => [frame.id, frame]));
    const snapshots = new Map<string, PreparedSnapshot>();
    for (const frameId of frameIds) {
      const frame = framesById.get(frameId);
      if (!frame) {
        throw new Error(`Frame ${frameId} is not in the media index`);
      }
      const video = videoOf(frame.videoId);
      const frameTime = microsToTimestamp(indexOf(frame.videoId).frameTimeOf(frameId));
      const observations: WireFrameInit[] = (byFrame.get(frameId) ?? [])
        .sort((left, right) => left.instanceId.localeCompare(right.instanceId))
        .map((annotation) => wireObservation(annotation, video.topic, sizeOf(video), frameTime));
      observations.push(...(opaqueByFrame.get(frameId) ?? []));
      snapshots.set(frameId, {
        video,
        snapshot: create(FrameSnapshotSchema, {
          topic: video.topic,
          frameTime,
          annotations: observations,
        }),
      });
    }
    return snapshots;
  }

  /**
   * `candidate` with the observations, on `frameIds`, of the `removed` instances. A snapshot
   * replaces the whole frame, so leaving them out would erase them before the instance itself is
   * deleted, and a submission that fails in between and is discarded would lose them for good.
   * DeleteInstance and DeleteClass remove them at the end.
   */
  function withRemovedInstances(
    candidate: SegmentationDocument,
    removed: ReadonlySet<string>,
    frameIds: ReadonlySet<string>,
  ): SegmentationDocument {
    if (removed.size === 0) {
      return candidate;
    }
    const removedOnly = <T extends { frameId: string; instanceId: string }>(
      items: Record<string, T> = {},
    ) =>
      Object.fromEntries(
        Object.entries(items).filter(
          ([, item]) => removed.has(item.instanceId) && frameIds.has(item.frameId),
        ),
      );
    return {
      ...candidate,
      annotations: { ...candidate.annotations, ...removedOnly(doc.annotations) },
      unreadableObservations: {
        ...candidate.unreadableObservations,
        ...removedOnly(doc.unreadableObservations),
      },
    };
  }

  /** Takes over the frames one SaveAnnotation wrote, as sent, from the document it was built from. */
  function acknowledgeFrames(
    sent: SegmentationDocument,
    snapshots: ReadonlyMap<string, PreparedSnapshot>,
  ): void {
    const epoch = ++saveEpoch;
    const retainedFrames = new Set<string>();
    const annotations: Record<string, FrameInstance> = {};
    const unreadable: Record<string, UnreadableObservation> = {};
    for (const key of occluded.keys()) {
      if (snapshots.has(frameOfKey(key))) {
        occluded.delete(key);
      }
    }
    for (const [frameId, { video, snapshot }] of snapshots) {
      timelineReads.delete(video.id);
      frameSavedAt.set(frameId, epoch);
      if (!loadedFrames.has(frameId)) {
        continue;
      }
      retainedFrames.add(frameId);
      const current = videoOf(video.id);
      const resized = video.width !== current.width || video.height !== current.height;
      for (const wire of snapshot.annotations) {
        const instanceId = idOf(wire.instance);
        const key = frameInstanceKey(frameId, instanceId);
        occluded.set(key, wire.occluded);
        if (resized) {
          // The frame was reloaded at a different size while this older snapshot was saving.
          const observation = toObservation(wire, current, sizeOf(current), frameId);
          if ("unreadable" in observation) {
            unreadable[key] = { frameId, instanceId, reason: observation.unreadable };
            opaqueWires.set(key, wire);
          } else {
            annotations[key] = observation;
          }
        } else if (sent.annotations[key]) {
          annotations[key] = sent.annotations[key];
        } else {
          const item = sent.unreadableObservations?.[key];
          if (item) {
            unreadable[key] = item;
            opaqueWires.set(key, wire);
          }
        }
      }
    }
    // Acknowledge only the frames the RPC wrote. Other windows may have loaded or been
    // released while the request was in flight, so keep their current state.
    doc = mergeFrameWindow(doc, { annotations, unreadable }, retainedFrames);
    for (const key of opaqueWires.keys()) {
      if (!(key in (doc.unreadableObservations ?? {}))) {
        opaqueWires.delete(key);
      }
    }
  }

  /**
   * One SaveAnnotation of `frames`. Returns them as written. The server refuses a whole request that
   * names an instance it does not have, and someone else may have deleted one of `removed` already:
   * then the request is sent again without the instances that are `gone`, which this fills in.
   */
  async function saveFrames(
    frames: Map<string, PreparedSnapshot>,
    removed: ReadonlySet<string>,
    gone: Set<string>,
  ): Promise<Map<string, PreparedSnapshot>> {
    const without = (ids: ReadonlySet<string>) =>
      new Map([...frames].map(([id, prepared]) => [id, withoutInstances(prepared, ids)]));
    const sent = without(gone);
    const namesRemoved = [...sent.values()].some(({ snapshot }) =>
      snapshot.annotations.some((wire) => removed.has(idOf(wire.instance))),
    );
    const save = async (items: Map<string, PreparedSnapshot>) =>
      await client.saveAnnotation({
        record: recordName,
        frames: [...items.values()].map(({ snapshot }) => snapshot),
      });
    try {
      await save(sent);
      return sent;
    } catch (error) {
      if (!namesRemoved || !(error instanceof ConnectError) || error.code !== Code.NotFound) {
        throw error;
      }
      const live = new Set((await listInstances()).map((item) => idOf(item.name)));
      const known = gone.size;
      for (const id of removed) {
        if (!live.has(id)) {
          gone.add(id);
        }
      }
      if (gone.size === known) {
        throw error;
      }
      const rest = without(gone);
      await save(rest);
      return rest;
    }
  }

  /**
   * A request of one frame cannot be split further: when it is too large, say which frame it is.
   * A proxy refuses it with HTTP 413; the service itself with RESOURCE_EXHAUSTED "Annotation
   * submission limit exceeded" (more than 16 MiB in one request). The service's other
   * RESOURCE_EXHAUSTED, a polygon over the vertex limit, is not about size and stays as it is.
   */
  function frameSaveError(frameId: string, error: unknown): unknown {
    const tooLarge =
      error instanceof ConnectError &&
      (rpcErrorCode(error) === PAYLOAD_TOO_LARGE ||
        (error.code === Code.ResourceExhausted && SUBMISSION_LIMIT.test(error.rawMessage)));
    if (!tooLarge) {
      return error;
    }
    const frame = doc.frames.find((item) => item.id === frameId)!;
    return new SegmentationError(
      "errorFrameTooLarge",
      { topic: videoOf(frame.videoId).topic, time: frame.timestampSec.toFixed(3) },
      { cause: error },
    );
  }

  async function createOrConverge(
    create: () => Promise<unknown>,
    update: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await create();
    } catch (error) {
      // A lost response may have created it; the contract says confirm and continue, never replay blindly.
      if (error instanceof ConnectError && error.code === Code.AlreadyExists) {
        await update();
        return;
      }
      throw error;
    }
  }

  async function deleteIfPresent(remove: () => Promise<unknown>): Promise<void> {
    try {
      await remove();
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        return;
      }
      throw error;
    }
  }

  async function syncCatalog(candidate: SegmentationDocument): Promise<{
    removedInstances: SegmentationInstance[];
    removedClasses: SegmentationClass[];
  }> {
    const classesBefore = new Map(doc.classes.map((item) => [item.id, item]));
    const instancesBefore = new Map(doc.instances.map((item) => [item.id, item]));
    for (const item of candidate.classes) {
      const before = classesBefore.get(item.id);
      const name = classResource(requireUuid(item.id, "Class"));
      const updateAll = async () =>
        await client.updateClass({
          class: { name, displayName: item.name, color: item.color },
          updateMask: { paths: ["display_name", "color"] },
        });
      if (!before) {
        await createOrConverge(
          async () =>
            await client.createClass(
              {
                parent: recordName,
                classId: item.id,
                class: { displayName: item.name, color: item.color },
              },
              expectingCodes(Code.AlreadyExists),
            ),
          updateAll,
        );
        doc.classes = [...doc.classes, cloneSegmentation(item)];
      } else if (before.name !== item.name || before.color !== item.color) {
        const paths = [
          ...(before.name !== item.name ? ["display_name"] : []),
          ...(before.color !== item.color ? ["color"] : []),
        ];
        await client.updateClass({
          class: { name, displayName: item.name, color: item.color },
          updateMask: { paths },
        });
        doc.classes = doc.classes.map((entry) =>
          entry.id === item.id ? cloneSegmentation(item) : entry,
        );
      }
    }
    for (const item of candidate.instances) {
      const before = instancesBefore.get(item.id);
      const name = instanceResource(requireUuid(item.id, "Instance"));
      const className = classResource(item.classId);
      const updateAll = async () =>
        await client.updateInstance({
          instance: { name, class: className, displayName: item.name },
          updateMask: { paths: ["display_name", "class"] },
        });
      if (!before) {
        await createOrConverge(
          async () =>
            await client.createInstance(
              {
                parent: recordName,
                instanceId: item.id,
                instance: { class: className, displayName: item.name },
              },
              expectingCodes(Code.AlreadyExists),
            ),
          updateAll,
        );
        doc.instances = [...doc.instances, cloneSegmentation(item)];
      } else if (before.name !== item.name || before.classId !== item.classId) {
        const paths = [
          ...(before.name !== item.name ? ["display_name"] : []),
          ...(before.classId !== item.classId ? ["class"] : []),
        ];
        await client.updateInstance({
          instance: { name, class: className, displayName: item.name },
          updateMask: { paths },
        });
        doc.instances = doc.instances.map((entry) =>
          entry.id === item.id ? cloneSegmentation(item) : entry,
        );
      }
    }
    const keptClasses = new Set(candidate.classes.map((item) => item.id));
    const keptInstances = new Set(candidate.instances.map((item) => item.id));
    return {
      removedClasses: doc.classes.filter((item) => !keptClasses.has(item.id)),
      removedInstances: doc.instances.filter((item) => !keptInstances.has(item.id)),
    };
  }

  const service: LiveSegmentationService = {
    backend: "live",
    recordName,
    timelineSummaries: () => summaries,
    takeTimelineChanges: () => {
      const changes = summaryChanges ?? new Set<string>();
      summaryChanges = undefined;
      return changes;
    },
    recordTimeline: () => (recordTimeline ??= buildRecordTimeline()),
    timelineWarning: () => timelineWarning,
    expectsMasks: (topic) => maskTopics.has(topic),
    timelineStateFor: (videoIds) => {
      const warnings: string[] = [];
      let pending = !timelineReady;
      for (const id of videoIds) {
        const topic = doc.videos.find((video) => video.id === id)?.topic;
        if (topic == undefined || topic === "") {
          continue;
        }
        const read = timelineReads.get(id);
        // A read in flight speaks for the camera, even over the failure of the read before it.
        if (read != undefined && !settledReads.has(read)) {
          pending = true;
          continue;
        }
        const failure = diagnostics.timelineErrors[topic];
        if (failure != undefined) {
          warnings.push(`${topic}: ${failure}`);
          continue;
        }
        if (read == undefined) {
          pending = true;
        }
      }
      return { pending, ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}) };
    },
    diagnostics: () => cloneSegmentation(diagnostics),
    supportsPropagationContext: true,
    supportsMultiInstanceSeeds: true,
    // See submit(): a merge could silently drop the source's frames on cameras not open here.
    supportsInstanceMerge: false,
    getPropagationCapabilities: async () => await Promise.resolve({ models: [...models] }),
    segmentFrame: async (request, signal) => {
      try {
        return await quickSegment(client, recordName, request, signal);
      } catch (error) {
        if (error instanceof ConnectError && error.code === Code.Canceled) {
          // A replaced or abandoned request, as toRpcError leaves it for every other operation.
          throw error;
        }
        throw error instanceof ConnectError
          ? new AnnotationRpcError(rpcErrorCode(error), describeRpcError(error), {
              cause: error,
              detail: error.rawMessage,
              operation: "quickAnnotation",
            })
          : new SegmentationError(
              "errorQuickAnnotationFailed",
              { error: segmentationErrorText(error) },
              { cause: error },
            );
      }
    },
    // No cancelPropagation: aborting the stream (the signal passed to `propagate`) is the STOP,
    // and the store acknowledges it when the iterator ends rather than on a no-op reply.
    releaseFrames,
    dispose() {
      background.abort();
      for (const key of [...wirePrefetches.keys()]) {
        dropWirePrefetch(key);
      }
      timelineListeners.clear();
    },
    subscribeTimeline: (listener) => {
      timelineListeners.add(listener);
      return () => {
        timelineListeners.delete(listener);
      };
    },
    updateSourceMetadata(metadata, changes) {
      // The runtime names the frames it just added: merge, index and summarize only those, so a
      // window registered late in a long recording does not cost the whole table again.
      const delta = changes
        ? mergeSourceMetadataWithChanges(doc, {
            videos: metadata.videos,
            frames: [...changes.added],
          })
        : undefined;
      let summariesChanged: boolean;
      if (delta?.document.frames.length === metadata.frames.length) {
        doc = delta.document;
        reindex(delta.added);
        summariesChanged = addTimelineSummaries(delta.added);
      } else {
        const before = summaries;
        doc = mergeSourceMetadata(doc, metadata);
        reindex();
        rebuildSummaries();
        summariesChanged = summaries !== before;
      }
      // Another camera joined after the document read: read its timeline once.
      const unread = doc.videos.filter(
        (video) => video.topic != undefined && video.topic !== "" && !timelineReads.has(video.id),
      );
      if (unread.length > 0) {
        void refreshTimeline(background.signal, unread)
          .then(notifyTimeline)
          .catch(() => {
            // Aborted by dispose(); per-topic failures are in diagnostics.timelineErrors.
          });
      } else if (summariesChanged) {
        notifyTimeline();
      }
    },
    async loadDocument(signal) {
      const [classes, instances] = await Promise.all([
        listAll(async (pageToken) => {
          const response = await client.listClasses(
            { parent: recordName, pageSize: PAGE_SIZE, pageToken },
            { signal },
          );
          return { items: response.classes, next: response.nextPageToken };
        }),
        listInstances(signal),
      ]);
      doc.classes = classes.map((item) => ({
        id: idOf(item.name),
        name: item.displayName,
        color: item.color,
      }));
      doc.instances = instances.map((item) => ({
        id: idOf(item.name),
        classId: idOf(item.class),
        name: item.displayName,
      }));
      // A fresh document read starts geometry over: windows are re-read from the service.
      doc.annotations = {};
      doc.annotationSummaries = {};
      delete doc.unreadableObservations;
      loadedFrames.clear();
      diagnostics.loadedFrames = 0;
      occluded.clear();
      opaqueWires.clear();
      for (const key of [...wirePrefetches.keys()]) {
        dropWirePrefetch(key);
      }
      // The timeline only feeds the tree's strips and the preview's window check; neither needs it
      // before the first masks. Read it in the background and publish it when it lands, so a long
      // timeline (one range per frame and instance pages in series) does not hold the first window.
      void refreshTimeline(background.signal)
        .then(notifyTimeline)
        .catch(() => {
          // Aborted by dispose(); per-topic failures are in diagnostics.timelineErrors.
        });
      return {
        ...cloneSegmentation(doc),
        annotations: {},
        annotationSummaries: { ...summaries },
      };
    },
    prefetchWindowWires(videoId, startSec, endSec, signal): Promise<boolean> | undefined {
      validateFrameWindow(startSec, endSec);
      const topic = doc.videos.find((video) => video.id === videoId)?.topic;
      if (signal?.aborted === true || topic == undefined || topic === "") {
        return undefined;
      }
      // The same wire range loadFrameWindow reads for this window.
      const from = windowBoundaryMicros(startNs, startSec);
      const to = windowBoundaryMicros(startNs, endSec) + 1n;
      const key = wirePrefetchKey(videoId, from, to);
      const existing = wirePrefetches.get(key);
      if (existing) {
        return existing.wires.then(
          (wires) => wires.length > 0,
          () => true,
        );
      }
      const controller = new AbortController();
      const entry: WirePrefetch = {
        epoch: saveEpoch,
        wires: listWindowWires(videoId, from, to, controller.signal),
        controller,
      };
      // Settled either way here; a consumer awaits it again and handles the failure.
      const hasObservations = entry.wires.then(
        (wires) => {
          noteMaskTopic(topic, wires);
          return wires.length > 0;
        },
        () => {
          if (wirePrefetches.get(key) === entry) {
            wirePrefetches.delete(key);
            clearTimeout(entry.expiry);
            entry.cleanupSignal?.();
            entry.cleanupSignal = undefined;
          }
          return true;
        },
      );
      // Unclaimed listings (frames already loaded, a window left behind) do not pile up.
      entry.expiry = setTimeout(() => {
        if (wirePrefetches.get(key) === entry) {
          dropWirePrefetch(key);
        }
      }, WIRE_PREFETCH_TTL_MS);
      if (signal != undefined) {
        const onAbort = () => {
          if (wirePrefetches.get(key) === entry) {
            dropWirePrefetch(key);
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupSignal = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }
      wirePrefetches.set(key, entry);
      return hasObservations;
    },
    async previewWindowMayHaveAnnotations(videoId, startSec, endSec) {
      // Saving invalidates the old timeline. Refresh it on the next preview of this camera.
      if (!timelineReads.has(videoId) && ranges.has(videoId)) {
        void refreshTimeline(background.signal, [videoOf(videoId)])
          .then(notifyTimeline)
          .catch(() => {
            // Aborted by dispose(); per-topic failures are in diagnostics.timelineErrors.
          });
        return true;
      }
      // Until this camera's timeline is read, a window may hold masks: reading it costs one
      // ListFrames, while waiting for the timeline would hold the first masks for every page.
      const read = timelineReads.get(videoId);
      const items = ranges.get(videoId);
      if (!read || !settledReads.has(read) || !items) {
        return true;
      }
      const start = windowBoundaryMicros(startNs, startSec);
      const end = windowBoundaryMicros(startNs, endSec);
      return items.some((range) => {
        const from = wireFrameTimeMicros(range.startTime);
        const to = wireFrameTimeMicros(range.endTime);
        return from == undefined || to == undefined || to < from || (from <= end && to >= start);
      });
    },
    async loadFrameWindow(videoId, startSec, endSec, signal): Promise<FrameWindow> {
      validateFrameWindow(startSec, endSec);
      // The local window is inclusive of `endSec`; the wire window is [start, end).
      const from = windowBoundaryMicros(startNs, startSec);
      const to = windowBoundaryMicros(startNs, endSec) + 1n;
      const { annotations, unreadable, covered } = await readRange(videoId, from, to, signal);
      // Only the frames this read loaded lose their timeline entries.
      dropTimelineSummaries(framesWithIds(covered));
      return {
        videoId,
        startSec,
        endSec,
        annotations: Object.fromEntries(
          Object.entries(annotations).map(([key, item]) => [
            key,
            item.kind === "mask" ? item : cloneSegmentation(item),
          ]),
        ),
        ...(Object.keys(unreadable).length > 0
          ? { unreadable: cloneSegmentation(unreadable) }
          : {}),
      };
    },
    /**
     * Not atomic: catalog creates and updates, then the changed frames in one or more
     * SaveAnnotation requests, then deletes. Each request is atomic, the submission is not. A
     * failure stops there; what was written before it stays on the server, and this adapter's state
     * reflects exactly those writes, so a retry of the same request converges (creates fall back to
     * updates, saved frames are skipped, deletes ignore NotFound). Until the deletes run, the
     * saved frames still hold the observations of the instances to delete (unless those make a
     * frame too large, or someone else deleted the instance already).
     */
    async submit(request, onFramesSaved): Promise<SubmitResult> {
      // A merge must save the source's frames on every topic of the record before DeleteInstance
      // cascades. The annotation API cannot list a record's topics and this session only knows the
      // open cameras, so a merge here could silently drop the source's other cameras. Refuse it.
      if (
        request.operations.some(
          (operation) => Object.keys(operation.patch.instanceMerges ?? {}).length > 0,
        )
      ) {
        throw new SegmentationError("errorMergeUnsupportedLive");
      }
      // 1. Every frame we send is a complete snapshot, so its server state must be loaded first.
      // Only an instance removal reads the document for its keys (the removed observations); the
      // patches before it are applied in one pass then, never one document copy per operation.
      let staged = doc;
      let pending: SegmentationPatch[] = [];
      const touchedKeys = new Set<string>();
      const surviving = new Set(doc.instances.map((item) => item.id));
      const deletedIds = new Set<string>();
      for (const { patch } of request.operations) {
        if (patchRemovesInstances(patch)) {
          staged = applySegmentationPatches(staged, pending);
          pending = [];
        }
        for (const key of patchAnnotationKeys(staged, patch)) {
          touchedKeys.add(key);
        }
        pending.push(patch);
        for (const [id, value] of Object.entries(patch.instances ?? {})) {
          if (value) {
            surviving.add(id);
            deletedIds.delete(id);
          } else {
            surviving.delete(id);
            deletedIds.add(id);
          }
        }
      }
      const touchedFrames = new Set<string>();
      for (const key of touchedKeys) {
        const [frameId, instanceId] = JSON.parse(key) as [string, string];
        // Deleting an instance removes its observations on the server (DeleteInstance cascades);
        // those frames are not re-sent, so unloaded frames are never overwritten.
        if (surviving.has(instanceId)) {
          touchedFrames.add(frameId);
        }
      }
      if (unfinished?.requestId !== request.id) {
        unfinished = { requestId: request.id, savedFrames: new Set() };
      }
      const { savedFrames } = unfinished;
      const totalFrames = touchedFrames.size;
      for (const frameId of savedFrames) {
        touchedFrames.delete(frameId);
      }
      await ensureFramesLoaded(touchedFrames);
      const candidate = applySegmentationPatches(
        doc,
        request.operations.map((operation) => operation.patch),
      );
      // Validate the whole save before the first write.
      const kept = new Set(candidate.instances.map((item) => item.id));
      const removed = new Set(doc.instances.map(({ id }) => id).filter((id) => !kept.has(id)));
      const toSave = withRemovedInstances(candidate, removed, touchedFrames);
      const snapshots = snapshotsFor(toSave, touchedFrames);
      // 2. Catalog first: frames may only reference existing instances.
      const { removedClasses, removedInstances } = await syncCatalog(candidate);
      // 3. The changed frames, acknowledged request by request: a failure keeps what was saved.
      const alreadySaved = totalFrames - snapshots.size;
      let saved = alreadySaved;
      if (totalFrames > 0) {
        onFramesSaved?.({ saved, total: totalFrames });
      }
      const gone = new Set<string>();
      for (const frames of saveRequests(recordName, snapshots, removed)) {
        try {
          acknowledgeFrames(toSave, await saveFrames(frames, removed, gone));
        } catch (error) {
          throw frames.size === 1 ? frameSaveError([...frames.keys()][0]!, error) : error;
        }
        for (const frameId of frames.keys()) {
          savedFrames.add(frameId);
        }
        saved += frames.size;
        onFramesSaved?.({ saved, total: totalFrames });
        diagnostics.lastSave = { frames: saved - alreadySaved, at: Date.now() };
      }
      // 4. Deletes last. A class whose instances all go is removed atomically with force.
      const removedClassIds = new Set(removedClasses.map((item) => item.id));
      for (const item of removedInstances) {
        if (removedClassIds.has(item.classId)) {
          continue;
        }
        await deleteIfPresent(
          async () =>
            await client.deleteInstance(
              { name: instanceResource(item.id) },
              expectingCodes(Code.NotFound),
            ),
        );
        instanceDeletedAt.set(item.id, ++saveEpoch);
        doc.instances = doc.instances.filter((entry) => entry.id !== item.id);
      }
      for (const item of removedClasses) {
        const remaining = doc.instances.filter(
          (entry) => entry.classId === item.id && surviving.has(entry.id),
        );
        if (remaining.length > 0) {
          throw new SegmentationError("errorClassHasInstances", { name: item.name });
        }
        await deleteIfPresent(
          async () =>
            await client.deleteClass(
              { name: classResource(item.id), force: true },
              expectingCodes(Code.NotFound),
            ),
        );
        const epoch = ++saveEpoch;
        for (const entry of doc.instances) {
          if (entry.classId === item.id) {
            instanceDeletedAt.set(entry.id, epoch);
          }
        }
        doc.classes = doc.classes.filter((entry) => entry.id !== item.id);
        doc.instances = doc.instances.filter((entry) => entry.classId !== item.id);
      }
      // From the request too: an earlier attempt may have deleted some instances before it failed.
      for (const { id } of removedInstances) {
        deletedIds.add(id);
      }
      if (deletedIds.size > 0) {
        // A delete cascades to every observation of the instance, including evicted frames.
        doc = applySegmentationPatches(doc, [
          { instances: Object.fromEntries([...deletedIds].map((id) => [id, undefined])) },
        ]);
      }
      // Superseded or cascaded-away unreadable observations are gone from the server too.
      for (const key of opaqueWires.keys()) {
        if (!(key in (doc.unreadableObservations ?? {}))) {
          opaqueWires.delete(key);
        }
      }
      for (const key of occluded.keys()) {
        if (!surviving.has((JSON.parse(key) as [string, string])[1])) {
          occluded.delete(key);
        }
      }
      // Keep the existing summaries for unloaded frames. Drop cascaded deletes immediately.
      if (deletedIds.size > 0 || removedClasses.length > 0) {
        const keptNames = new Set(doc.instances.map((item) => instanceResource(item.id)));
        for (const [videoId, videoRanges] of ranges) {
          ranges.set(
            videoId,
            videoRanges.filter((range) => keptNames.has(range.instance)),
          );
        }
        recordTimeline = undefined;
      }
      unfinished = undefined;
      rebuildSummaries();
      // What was saved is missing from the ranges read before. Read them again now: later, with
      // the clock elsewhere, they are all the tree knows about those frames.
      refreshSavedTimelines();
      // Observations are replaced, never changed in place, so the caller can share them. Only the
      // containers this adapter edits in place (reads and releases) are copied.
      return { document: snapshotOfDocument(doc) };
    },
    async *propagate(request, signal, hooks): AsyncIterable<PropagationResult> {
      const source = doc.frames.find((frame) => frame.id === request.fromFrameId);
      if (!source) {
        throw new SegmentationError("errorUnknownSourceFrame");
      }
      const video = videoOf(source.videoId);
      const size = sizeOf(video);
      const index = indexOf(source.videoId);
      const seedMicros = index.frameTimeOf(source.id);
      const endMicros = truncateToMicros(request.endTimeNs);
      // Earlier than the seed propagates backward (`direction: BACKWARD`).
      if (endMicros === seedMicros) {
        throw new SegmentationError("errorEndTimeEqualsSeed");
      }
      const seeds =
        request.seeds ??
        resolvePropagationSeeds(
          request,
          doc.annotations[frameInstanceKey(source.id, request.instanceId)],
        );
      const frameTime = microsToTimestamp(seedMicros);
      const wireSeeds = seeds.map((seed) =>
        wireObservation({ ...seed, frameId: source.id }, video.topic, size, frameTime),
      );
      const instanceIds = seeds.map((seed) => seed.instanceId);
      const stream = client.propagateAnnotation(
        {
          record: recordName,
          propagation: {
            topic: video.topic,
            seeds: wireSeeds,
            endTime: microsToTimestamp(endMicros),
            model: request.model ?? models[0]!,
            direction:
              endMicros < seedMicros ? PropagationDirection.BACKWARD : PropagationDirection.FORWARD,
          },
        },
        { signal },
      );
      let finished = false;
      /** Outputs that did not decode at the source size: left unchanged, reported at the end. */
      let undecodable = 0;
      for await (const response of stream) {
        const event = response.event;
        if (event.case === "ready") {
          hooks?.onReady?.();
        } else if (event.case === "frame") {
          const micros = wireFrameTimeMicros(event.value.frameTime);
          if (micros == undefined) {
            diagnostics.misalignedTimes++;
            continue;
          }
          const resolved = index.resolve(micros);
          if ("missing" in resolved) {
            if (resolved.missing === "collision") {
              diagnostics.collidingObservations++;
            } else {
              diagnostics.unregisteredObservations++;
            }
            continue;
          }
          const byInstance = new Map(
            event.value.annotations.map((wire) => [idOf(wire.instance), wire]),
          );
          // A frame event replaces every selected instance: an omitted one is cleared.
          for (const instanceId of instanceIds) {
            const wire = byInstance.get(instanceId);
            const decoded = wire ? toObservation(wire, video, size, resolved.frameId) : undefined;
            if (decoded && "unreadable" in decoded && decoded.noGeometry !== true) {
              // A mask that does not decode at the source size says nothing about the object.
              // Clearing would delete the instance on that frame; keep what is there instead.
              undecodable++;
              continue;
            }
            // Omitted, or decoded with no foreground: the object left the view on this frame.
            const observation: PropagationResult =
              decoded && !("unreadable" in decoded)
                ? decoded
                : { frameId: resolved.frameId, instanceId, kind: "empty" };
            if (observation.kind === "mask") {
              observation.mask.source = "propagation";
            }
            yield {
              ...observation,
              ...(request.context ? { context: cloneSegmentation(request.context) } : {}),
            };
          }
        } else if (event.case === "error") {
          const code = rpcCodeName(event.value.code);
          throw (
            multipleSourceFilesError(code, event.value.message) ??
            new AnnotationRpcError(code, `Propagation failed (${code}): ${event.value.message}`, {
              detail: event.value.message,
              operation: "propagation",
            })
          );
        } else if (event.case === "done") {
          finished = true;
          break;
        }
      }
      if (finished && undecodable > 0) {
        // Every decodable frame is already staged; fail the run so the skipped ones are seen.
        throw new SegmentationError("errorPropagationMaskSizeMismatch", {
          count: undecodable,
          topic: video.topic,
          width: size.width,
          height: size.height,
        });
      }
      if (!finished) {
        throwIfAborted(signal);
        // Received frames stay drafts; without `done` the run is not a complete success.
        throw new SegmentationError(
          endMicros < seedMicros
            ? "errorPropagationDisconnectedBefore"
            : "errorPropagationDisconnectedAfter",
          { time: microsToIso(seedMicros) },
        );
      }
    },
  };
  // Every RPC failure leaves the adapter as an AnnotationRpcError with its canonical code, so
  // callers can map it to a message without parsing text.
  const inner = service;
  return {
    ...inner,
    loadDocument: async (signal) => await withRpcErrors(inner.loadDocument(signal)),
    loadFrameWindow: async (videoId, startSec, endSec, signal) =>
      await withRpcErrors(inner.loadFrameWindow(videoId, startSec, endSec, signal)),
    // A submission that fails part way has still saved some frames: read their cameras' timelines
    // again, as a successful one does, so those cameras do not stay unknown.
    submit: async (request, onFramesSaved) =>
      await withRpcErrors(
        inner.submit(request, onFramesSaved).catch((error: unknown) => {
          refreshSavedTimelines();
          throw error;
        }),
      ),
    async *propagate(request, signal, hooks) {
      try {
        yield* inner.propagate(request, signal, hooks);
      } catch (error) {
        // The refusal can also come as the call's own status rather than an error event; any
        // other status keeps the usual "CODE: detail" form.
        throw (
          (error instanceof ConnectError
            ? multipleSourceFilesError(rpcErrorCode(error), error.rawMessage, error)
            : undefined) ?? toRpcError(error)
        );
      }
    },
  };
}

async function withRpcErrors<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    throw toRpcError(error);
  }
}

/**
 * The live service for a cloud record; undefined for sources it cannot address (local files).
 *
 * The protocol comes from `services/api/spatial-annotation` (a local snapshot of cosceneapis
 * PR #866; its README names the commit and how to switch to the published SDK). Transport is the
 * console API's gRPC-Web client (`ConsoleApi.rpcClient`), so auth, base URL and the desktop
 * session match every other record RPC. Propagation is a server stream on it.
 */
export function createLiveSegmentationService(args: {
  /** Undefined outside the console API provider: there is then no authenticated client. */
  consoleApi: Pick<ConsoleApi, "rpcClient"> | undefined;
  recordName: string | undefined;
  startNs: bigint;
  document: SegmentationDocument;
}): LiveSegmentationService | undefined {
  if (!isSegmentationRecordName(args.recordName) || !args.consoleApi) {
    return undefined;
  }
  return createSegmentationServiceForClient({
    client: args.consoleApi.rpcClient(AnnotationService),
    recordName: args.recordName,
    startNs: args.startNs,
    document: args.document,
  });
}
