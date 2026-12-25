// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create, type MessageInitShape, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { createGrpcWebTransport } from "@connectrpc/connect-web";
import { v4 as uuidv4 } from "uuid";

import {
  AnnotationService,
  FrameSchema,
  type Frame,
  type ListFramesRequest,
  type ListTimelineRangesResponse_TimelineRangeSchema,
  type PropagateAnnotationRequest,
  PropagateAnnotationRequest_PropagateAnnotation_Direction as PropagationDirection,
  type SaveAnnotationRequest,
  SaveAnnotationRequestSchema,
} from "@foxglove/studio-base/services/api/spatial-annotation";

import {
  FrameTimeIndex,
  microsToTimestamp,
  timestampToMicros,
  truncateToMicros,
  windowBoundaryMicros,
} from "./frameTime";
import { createSegmentationServiceForClient, createLiveSegmentationService } from "./liveService";
import { encodeCounts } from "./maskCodec";
import { maskObservation, maskOf, polygonsOf } from "./maskGeometry";
import { createSegmentationRuntime } from "./runtime";
import { applySegmentationPatches, frameInstanceKey, mergeSourceMetadata } from "./service";
import { createSegmentationStore } from "./store";
import type { PropagationResult, SegmentationDocument, StagedOperation } from "./types";

const R = "warehouses/w/projects/p/records/r";
const TOPIC = "/cam/h264";
const START_NS = 1_774_926_543_719_000_000n;
// Log times carry sub-microsecond digits, as the H.264 topic does; 33.333 ms apart.
const LOG_TIMES = [0, 1, 2, 3].map(
  (index) => START_NS + 1_000_000_000n + BigInt(index) * 33_333_789n,
);
const CLASS_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";

/**
 * loadDocument returns before the timeline is read: it is read in the background and published
 * once through subscribeTimeline. Tests of the timeline wait for that publication.
 */
/** Resolves when the service next publishes its timeline. */
async function nextTimeline(service: {
  subscribeTimeline: (listener: () => void) => () => void;
}): Promise<void> {
  await new Promise<void>((resolve) => {
    const unsubscribe = service.subscribeTimeline(() => {
      unsubscribe();
      resolve();
    });
  });
}

async function loadWithTimeline(service: {
  loadDocument: () => Promise<SegmentationDocument>;
  subscribeTimeline: (listener: () => void) => () => void;
  timelineStateFor: (videoIds: readonly string[]) => { pending: boolean };
}): Promise<SegmentationDocument> {
  // Published when the read has landed (and when a listing first shows a camera has masks).
  const published = nextTimeline(service);
  const document = await service.loadDocument();
  await published;
  const videoIds = document.videos.map((video) => video.id);
  while (service.timelineStateFor(videoIds).pending) {
    await nextTimeline(service);
  }
  return document;
}

function sourceDocument(logTimes = LOG_TIMES): SegmentationDocument {
  return {
    record: { id: "source-key", name: "CJ" },
    videos: [
      {
        id: "video",
        recordId: "source-key",
        name: TOPIC,
        topic: TOPIC,
        width: 640,
        height: 480,
        durationSec: 60,
        fps: 0,
        sizeBytes: 0,
        mediaUrl: "",
      },
    ],
    frames: logTimes.map((ns, index) => ({
      id: `video:${ns}`,
      videoId: "video",
      index,
      timestampSec: Number(ns - START_NS) / 1e9,
      logTimeNs: ns.toString(),
      imageUrl: "",
    })),
    classes: [],
    instances: [],
    annotations: {},
    annotationSummaries: {},
  };
}

type Server = {
  classes: Map<string, { name: string; displayName: string; color: string }>;
  instances: Map<string, { name: string; class: string; displayName: string }>;
  frames: Frame[];
  calls: string[];
  listFrames: ListFramesRequest[];
  saves: SaveAnnotationRequest[];
  propagate?: (request: PropagateAnnotationRequest) => AsyncIterable<unknown>;
  timelineError?: ConnectError;
  /** The next ListFrames answers from the state at call time, then waits for this before replying. */
  holdNextListFrames?: Promise<void>;
  /** Same for ListTimelineRanges. */
  holdNextTimeline?: Promise<void>;
  timelineReads: number;
  paginateTimeline: boolean;
  repeatClassPageToken?: boolean;
  /** SegmentFrame fails with this error. */
  segmentFrameError?: ConnectError;
  /** The next SaveAnnotation fails with this error. */
  failNextSave?: ConnectError;
  /** The SaveAnnotation after this many accepted ones fails, once. */
  failSaveAfter?: { saves: number; error: ConnectError };
  deleteInstanceError?: ConnectError;
  deleteClassError?: ConnectError;
  beforeNextSave?: () => Promise<void>;
  listClassesError?: ConnectError;
  /** Sent with every ListFrames page / ListTimelineRanges response, unfiltered. */
  rawFrames: Frame[];
  rawRanges: MessageInitShape<typeof ListTimelineRangesResponse_TimelineRangeSchema>[];
};

function setup(document = sourceDocument()) {
  const server: Server = {
    classes: new Map(),
    instances: new Map(),
    frames: [],
    calls: [],
    listFrames: [],
    saves: [],
    rawFrames: [],
    rawRanges: [],
    timelineReads: 0,
    paginateTimeline: false,
  };
  const transport = createRouterTransport(({ service }) => {
    service(AnnotationService, {
      listClasses: () => {
        if (server.listClassesError) {
          throw server.listClassesError;
        }
        return {
          classes: [...server.classes.values()],
          nextPageToken: server.repeatClassPageToken === true ? "again" : "",
        };
      },
      listInstances: () => ({ instances: [...server.instances.values()] }),
      listTimelineRanges: async (request) => {
        server.timelineReads++;
        if (server.timelineError) {
          throw server.timelineError;
        }
        const ranges = server.frames
          .filter(
            (frame) => request.instances.length === 0 || request.instances.includes(frame.instance),
          )
          .map((frame) => ({
            instance: frame.instance,
            topic: TOPIC,
            startTime: frame.frameTime,
            endTime: frame.frameTime,
          }));
        const hold = server.holdNextTimeline;
        server.holdNextTimeline = undefined;
        await hold;
        if (server.paginateTimeline && request.pageToken === "") {
          return { timelineRanges: ranges, nextPageToken: "remaining" };
        }
        const extra = server.rawRanges.filter((range) => range.topic === request.topic);
        return { timelineRanges: server.paginateTimeline ? extra : [...ranges, ...extra] };
      },
      listFrames: async (request) => {
        server.listFrames.push(request);
        const from = timestampToMicros(request.startTime!);
        const to = timestampToMicros(request.endTime!);
        if (to - from > 10_000_000n) {
          throw new ConnectError("window too long", Code.InvalidArgument);
        }
        const response = {
          frames: [
            ...server.frames.filter((frame) => {
              const micros = timestampToMicros(frame.frameTime!);
              return micros >= from && micros < to;
            }),
            ...server.rawFrames,
          ],
        };
        const hold = server.holdNextListFrames;
        server.holdNextListFrames = undefined;
        await hold;
        return response;
      },
      createClass: (request) => {
        server.calls.push(`createClass:${request.classId}`);
        const item = {
          name: `${R}/classes/${request.classId}`,
          displayName: request.class!.displayName,
          color: request.class!.color || "#123456",
        };
        server.classes.set(item.name, item);
        return item;
      },
      updateClass: (request) => {
        server.calls.push(`updateClass:${request.updateMask!.paths.join(",")}`);
        const item = {
          ...server.classes.get(request.class!.name)!,
          displayName: request.class!.displayName,
        };
        server.classes.set(item.name, item);
        return item;
      },
      deleteClass: (request) => {
        if (server.deleteClassError) {
          throw server.deleteClassError;
        }
        server.calls.push(`deleteClass:${request.force}`);
        server.classes.delete(request.name);
        return {};
      },
      createInstance: (request) => {
        server.calls.push(`createInstance:${request.instanceId}`);
        const item = {
          name: `${R}/instances/${request.instanceId}`,
          class: request.instance!.class,
          displayName: request.instance!.displayName,
        };
        server.instances.set(item.name, item);
        return item;
      },
      updateInstance: (request) => {
        server.calls.push(`updateInstance:${request.updateMask!.paths.join(",")}`);
        return request.instance!;
      },
      deleteInstance: (request) => {
        if (server.deleteInstanceError) {
          throw server.deleteInstanceError;
        }
        server.calls.push(`deleteInstance:${request.name}`);
        server.instances.delete(request.name);
        server.frames = server.frames.filter((frame) => frame.instance !== request.name);
        return {};
      },
      saveAnnotation: async (request) => {
        const beforeSave = server.beforeNextSave;
        server.beforeNextSave = undefined;
        await beforeSave?.();
        const failure = server.failNextSave;
        server.failNextSave = undefined;
        if (failure) {
          throw failure;
        }
        if (server.saves.length === server.failSaveAfter?.saves) {
          const { error } = server.failSaveAfter;
          server.failSaveAfter = undefined;
          throw error;
        }
        // As the server does: one unknown or deleted instance refuses the whole request.
        for (const { instance } of request.frames.flatMap((frame) => frame.annotations)) {
          if (!server.instances.has(instance)) {
            server.calls.push("saveAnnotation:NOT_FOUND");
            throw new ConnectError("Annotation resource not found", Code.NotFound);
          }
        }
        server.calls.push("saveAnnotation");
        server.saves.push(request);
        for (const snapshot of request.frames) {
          const micros = timestampToMicros(snapshot.frameTime!);
          server.frames = server.frames.filter(
            (frame) => timestampToMicros(frame.frameTime!) !== micros,
          );
          server.frames.push(...snapshot.annotations);
        }
        return {};
      },
      segmentFrame: () => {
        throw server.segmentFrameError ?? new ConnectError("not set up", Code.Unimplemented);
      },
      async *propagateAnnotation(request) {
        yield* server.propagate!(request) as AsyncIterable<never>;
      },
    });
  });
  const client = createClient(AnnotationService, transport);
  const service = createSegmentationServiceForClient({
    client,
    recordName: R,
    startNs: START_NS,
    document,
  });
  return { server, service, document, client };
}

function wireFrame(init: MessageInitShape<typeof FrameSchema>): Frame {
  return create(FrameSchema, init);
}

function frameTimeOf(ns: bigint) {
  return microsToTimestamp(truncateToMicros(ns));
}

function seedServer(server: Server) {
  server.classes.set(`${R}/classes/${CLASS_ID}`, {
    name: `${R}/classes/${CLASS_ID}`,
    displayName: "cup",
    color: "#ff0000",
  });
  server.instances.set(`${R}/instances/${OTHER_ID}`, {
    name: `${R}/instances/${OTHER_ID}`,
    class: `${R}/classes/${CLASS_ID}`,
    displayName: "cup 1",
  });
  server.frames.push(
    wireFrame({
      instance: `${R}/instances/${OTHER_ID}`,
      frameTime: frameTimeOf(LOG_TIMES[1]!),
      occluded: true,
      geometry: {
        case: "polygons",
        value: {
          polygons: [
            {
              id: uuidv4(),
              points: [
                { x: 64, y: 48 },
                { x: 320, y: 48 },
                { x: 320, y: 240 },
              ],
            },
          ],
        },
      },
    }),
  );
}

describe("frame time", () => {
  it("truncates log time to microseconds and never rounds", () => {
    expect(truncateToMicros(1_000_999_999n)).toBe(1_000_999n);
    expect(microsToTimestamp(1_000_999n)).toEqual({ seconds: 1n, nanos: 999_000 });
  });

  it("rejects a timestamp that is not microsecond aligned", () => {
    expect(() => timestampToMicros({ seconds: 1n, nanos: 500 })).toThrow(/microseconds/);
  });

  it("puts a window boundary on the nanosecond its float offset came from", () => {
    // 32.000001 * 1e9 is 32000000999.999996 in floating point; flooring lost the last microsecond.
    const durationNs = 32_000_001_000n;
    const offsetSec = Number(durationNs) / 1e9;
    expect(windowBoundaryMicros(START_NS, offsetSec)).toBe(truncateToMicros(START_NS + durationNs));
    expect(() => windowBoundaryMicros(START_NS, Number.NaN)).toThrow(/Invalid window offset/);
  });

  it("refuses frames of one topic that truncate to the same microsecond", () => {
    const index = new FrameTimeIndex();
    index.add({ id: "a", logTimeNs: "1000000100" });
    index.add({ id: "b", logTimeNs: "1000000900" });
    expect(index.resolve(1_000_000n)).toEqual({ missing: "collision", micros: 1_000_000n });
    expect(() => index.frameTimeOf("a")).toThrow(/truncate to the same microsecond/);
  });
});

describe("live annotation service", () => {
  it("reads the catalog and keeps the session usable when the timeline fails", async () => {
    const { server, service } = setup();
    seedServer(server);
    server.timelineError = new ConnectError(
      "Source media metadata is not configured",
      Code.FailedPrecondition,
    );
    const document = await loadWithTimeline(service);
    expect(document.classes).toEqual([{ id: CLASS_ID, name: "cup", color: "#ff0000" }]);
    expect(document.instances).toEqual([{ id: OTHER_ID, classId: CLASS_ID, name: "cup 1" }]);
    expect(service.diagnostics().timelineErrors[TOPIC]).toMatch(/^FAILED_PRECONDITION: /);
    // Shown to the user, not only kept in diagnostics.
    expect(service.timelineWarning()).toBe(
      `${TOPIC}: FAILED_PRECONDITION: Source media metadata is not configured`,
    );
    const listener = jest.fn();
    service.subscribeTimeline(listener);
    server.timelineError = undefined;
    await loadWithTimeline(service);
    expect(service.timelineWarning()).toBeUndefined();
    // Published when the read landed (and when its first page showed annotations).
    expect(listener).toHaveBeenCalled();
  });

  it("reports whether the timelines of given cameras are known, per camera", async () => {
    const { server, service } = setup();
    seedServer(server);
    // Nothing is read yet.
    expect(service.timelineStateFor(["video"])).toEqual({ pending: true });
    await loadWithTimeline(service);
    expect(service.timelineStateFor(["video"])).toEqual({ pending: false });
    // A camera this delete does not touch cannot hold it back.
    expect(service.timelineStateFor([])).toEqual({ pending: false });
    expect(service.timelineStateFor(["unknown-camera"])).toEqual({ pending: false });
    server.timelineError = new ConnectError("no metadata", Code.FailedPrecondition);
    await loadWithTimeline(service);
    expect(service.timelineStateFor(["video"])).toEqual({
      pending: false,
      warning: `${TOPIC}: FAILED_PRECONDITION: no metadata`,
    });
    expect(service.timelineStateFor([])).toEqual({ pending: false });
  });

  it("skips only windows proven empty by the complete timeline, including its endpoints", async () => {
    const { server, service } = setup();
    const check = service.previewWindowMayHaveAnnotations!.bind(service);
    expect(await check("video", 0, 10)).toBe(true);
    server.paginateTimeline = true;
    server.rawRanges.push({
      instance: `${R}/instances/${OTHER_ID}`,
      topic: TOPIC,
      startTime: frameTimeOf(START_NS + 10_000_000_000n),
      endTime: frameTimeOf(START_NS + 20_000_000_000n),
    });
    await loadWithTimeline(service);
    expect(await check("video", 0, 10)).toBe(true);
    expect(await check("video", 20, 30)).toBe(true);
    expect(await check("video", 30, 40)).toBe(false);
    expect(server.timelineReads).toBe(2);
    expect(server.listFrames).toHaveLength(0);

    server.rawRanges[0]!.endTime = undefined;
    await loadWithTimeline(service);
    expect(await check("video", 30, 40)).toBe(true);
    server.timelineError = new ConnectError("no timeline", Code.Unavailable);
    await loadWithTimeline(service);
    expect(await check("video", 30, 40)).toBe(true);
  });

  it("shares pending reads and keeps empty and annotated cameras independent", async () => {
    const { server, service, document } = setup();
    await loadWithTimeline(service);
    const cameras = [1, 2, 3, 4].map((n) => ({
      ...document.videos[0]!,
      id: `cam-${n}`,
      topic: `/cam/${n}`,
    }));
    server.rawRanges.push({
      instance: `${R}/instances/${OTHER_ID}`,
      topic: cameras[1]!.topic,
      startTime: frameTimeOf(LOG_TIMES[1]!),
      endTime: frameTimeOf(LOG_TIMES[1]!),
    });
    let release!: () => void;
    server.holdNextTimeline = new Promise((resolve) => {
      release = resolve;
    });
    const read = nextTimeline(service);
    service.updateSourceMetadata!({ videos: cameras, frames: [] });
    // While the new cameras' timelines are read, each of their windows may hold masks.
    const windows = cameras.map(
      async (camera) => await service.previewWindowMayHaveAnnotations!(camera.id, 0, 10),
    );
    expect(await service.previewWindowMayHaveAnnotations!("video", 0, 10)).toBe(false);
    expect(await Promise.all(windows)).toEqual([true, true, true, true]);
    release();
    await read;
    while (service.timelineStateFor(cameras.map((camera) => camera.id)).pending) {
      await nextTimeline(service);
    }
    expect(
      await Promise.all(
        cameras.map(
          async (camera) => await service.previewWindowMayHaveAnnotations!(camera.id, 0, 10),
        ),
      ),
    ).toEqual([false, true, false, false]);
    expect(server.timelineReads).toBe(5);
    expect(server.listFrames).toHaveLength(0);
  });

  it("marks unloaded frames from timeline ranges", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await loadWithTimeline(service);
    const key = frameInstanceKey(document.frames[1]!.id, OTHER_ID);
    expect(service.timelineSummaries()[key]).toEqual({
      polygonCount: 0,
      pointCount: 0,
      fromTimeline: true,
    });
  });

  it("includes timeline summaries from subsequent pages for the same topic", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    server.paginateTimeline = true;
    server.rawRanges.push({
      instance: `${R}/instances/${OTHER_ID}`,
      topic: TOPIC,
      startTime: frameTimeOf(LOG_TIMES[2]!),
      endTime: frameTimeOf(LOG_TIMES[2]!),
    });

    await loadWithTimeline(service);

    expect(server.timelineReads).toBe(2);
    expect(service.timelineSummaries()).toEqual({
      [frameInstanceKey(document.frames[1]!.id, OTHER_ID)]: {
        polygonCount: 0,
        pointCount: 0,
        fromTimeline: true,
      },
      [frameInstanceKey(document.frames[2]!.id, OTHER_ID)]: {
        polygonCount: 0,
        pointCount: 0,
        fromTimeline: true,
      },
    });
  });

  it("reads a window in aligned [start, end) pieces of at most ten seconds", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    const frameWindow = await service.loadFrameWindow("video", 0, 10);
    for (const request of server.listFrames) {
      expect(request.startTime!.nanos % 1000).toBe(0);
      expect(request.endTime!.nanos % 1000).toBe(0);
    }
    expect(server.listFrames).toHaveLength(2);
    const observation = frameWindow.annotations[frameInstanceKey(document.frames[1]!.id, OTHER_ID)];
    expect(polygonsOf(observation)[0]?.points[0]).toEqual({ x: 0.1, y: 0.1 });
    expect(polygonsOf(observation)[0]?.topic).toBe(TOPIC);
    // Loaded geometry replaces timeline presence.
    expect(service.timelineSummaries()).toEqual({});
  });

  it("loads the last frame of a window that ends at the recording's float duration", async () => {
    // A frame exactly at the end, on a microsecond whose float offset floors 1 ns low.
    const lastNs = START_NS + 32_000_001_000n;
    const { server, service, document } = setup(sourceDocument([...LOG_TIMES, lastNs]));
    seedServer(server);
    server.frames.push(
      wireFrame({
        instance: `${R}/instances/${OTHER_ID}`,
        frameTime: frameTimeOf(lastNs),
        geometry: {
          case: "polygons",
          value: {
            polygons: [
              {
                id: uuidv4(),
                points: [
                  { x: 64, y: 48 },
                  { x: 320, y: 48 },
                  { x: 320, y: 240 },
                ],
              },
            ],
          },
        },
      }),
    );
    await service.loadDocument();
    const endSec = Number(lastNs - START_NS) / 1e9;
    const frameWindow = await service.loadFrameWindow("video", 30, endSec);
    const lastFrame = document.frames[document.frames.length - 1]!;
    expect(frameWindow.annotations[frameInstanceKey(lastFrame.id, OTHER_ID)]).toBeDefined();
  });

  it("skips an observation or range whose frame_time is not microsecond aligned", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    const misalignedTime = { seconds: frameTimeOf(LOG_TIMES[2]!).seconds, nanos: 500 };
    server.rawRanges.push({
      instance: `${R}/instances/${OTHER_ID}`,
      topic: TOPIC,
      startTime: misalignedTime,
      endTime: misalignedTime,
    });
    await loadWithTimeline(service);
    expect(service.diagnostics().misalignedRanges).toBe(1);
    // The good range still marks its frame.
    expect(
      service.timelineSummaries()[frameInstanceKey(document.frames[1]!.id, OTHER_ID)],
    ).toBeDefined();
    server.rawFrames.push(
      wireFrame({
        instance: `${R}/instances/${OTHER_ID}`,
        frameTime: misalignedTime,
        geometry: { case: "mask", value: { counts: encodeCounts([640 * 480]) } },
      }),
    );
    const frameWindow = await service.loadFrameWindow("video", 0, 5);
    expect(
      frameWindow.annotations[frameInstanceKey(document.frames[1]!.id, OTHER_ID)],
    ).toBeDefined();
    expect(service.diagnostics().misalignedTimes).toBeGreaterThan(0);
  });

  it.each([false, true])(
    "returns the whole saved frame when a read races a save (released: %s)",
    async (released) => {
      const { server, service, document } = setup();
      seedServer(server);
      await loadWithTimeline(service);
      const frameId = document.frames[1]!.id;
      let release!: () => void;
      server.holdNextListFrames = new Promise((resolve) => {
        release = resolve;
      });
      // The read is answered from the state before the save below, and arrives after it.
      const racing = service.loadFrameWindow("video", 0, 5);
      const mine = uuidv4();
      const triangle = [
        { x: 0.5, y: 0.5 },
        { x: 0.75, y: 0.5 },
        { x: 0.75, y: 0.75 },
      ];
      await service.submit({
        id: uuidv4(),
        message: "",
        operations: [
          {
            id: uuidv4(),
            labelKey: "opLabelEditPolygon",
            patch: {
              instances: { [mine]: { id: mine, classId: CLASS_ID, name: "mug 2" } },
              annotations: {
                [frameInstanceKey(frameId, mine)]: {
                  frameId,
                  instanceId: mine,
                  kind: "polygons",
                  polygons: [{ id: "p1", points: triangle }],
                },
              },
            },
          },
        ],
      });
      if (released) {
        service.releaseFrames?.(new Set([frameId]));
      }
      release();
      const frameWindow = await racing;
      // The saved frame answers with its whole post-save state, untouched observations included, so
      // a caller that merges the window does not take the untouched one for a deletion.
      expect(
        Object.keys(frameWindow.annotations)
          .filter((key) => JSON.parse(key)[0] === frameId)
          .sort(),
      ).toEqual([frameInstanceKey(frameId, OTHER_ID), frameInstanceKey(frameId, mine)].sort());
      // The next save of that frame still carries what the first one wrote.
      await service.submit({
        id: uuidv4(),
        message: "",
        operations: [
          {
            id: uuidv4(),
            labelKey: "opLabelEditPolygon",
            patch: { annotations: { [frameInstanceKey(frameId, OTHER_ID)]: undefined } },
          },
        ],
      });
      const second = server.saves[1]!.frames[0]!.annotations.map((item) => item.instance);
      expect(second).toEqual([`${R}/instances/${mine}`]);
    },
  );

  it("reads a save's unloaded frames in one window and does not re-read the timeline", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await loadWithTimeline(service);
    const reads = server.timelineReads;
    const firstSec = document.frames[0]!.timestampSec;
    expect(await service.previewWindowMayHaveAnnotations!("video", firstSec, firstSec)).toBe(false);
    const mine = uuidv4();
    const triangle = [
      { x: 0.5, y: 0.5 },
      { x: 0.75, y: 0.5 },
      { x: 0.75, y: 0.75 },
    ];
    const frames = [document.frames[3]!, document.frames[0]!, document.frames[2]!];
    await service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        {
          id: uuidv4(),
          labelKey: "opLabelEditPolygon",
          patch: {
            instances: { [mine]: { id: mine, classId: CLASS_ID, name: "mug 2" } },
            annotations: Object.fromEntries(
              frames.map((frame) => [
                frameInstanceKey(frame.id, mine),
                {
                  frameId: frame.id,
                  instanceId: mine,
                  kind: "polygons" as const,
                  polygons: [{ id: `p-${frame.index}`, points: triangle }],
                },
              ]),
            ),
          },
        },
      ],
    });
    expect(server.listFrames).toHaveLength(1);
    expect(server.saves[0]!.frames).toHaveLength(3);
    expect(server.timelineReads).toBe(reads);
    // The save read skipped caching frame 1 between the requested frames.
    expect(service.timelineSummaries()).toEqual({
      [frameInstanceKey(document.frames[1]!.id, OTHER_ID)]: {
        polygonCount: 0,
        pointCount: 0,
        fromTimeline: true,
      },
    });
    // The save dropped the camera's timeline. Until it is read again every window may hold masks,
    // and the first preview of the camera starts that read in the background.
    const reread = nextTimeline(service);
    expect(await service.previewWindowMayHaveAnnotations!("video", 20, 30)).toBe(true);
    await reread;
    // A first observation in a formerly empty window is visible on returning to preview.
    expect(await service.previewWindowMayHaveAnnotations!("video", firstSec, firstSec)).toBe(true);
    expect(await service.previewWindowMayHaveAnnotations!("video", 20, 30)).toBe(false);
    expect(server.timelineReads).toBe(reads + 1);
  });

  it("drops an older timeline answer that arrives after a newer one", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    let release!: () => void;
    server.holdNextTimeline = new Promise((resolve) => {
      release = resolve;
    });
    const reads = server.timelineReads;
    const older = service.loadDocument();
    // Wait until the older read's timeline answer is taken (with the range), then change the server.
    while (server.timelineReads === reads) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    // The server state changes; the newer read sees no range.
    server.frames = [];
    await service.loadDocument();
    release();
    await older;
    expect(service.timelineSummaries()).toEqual({});
    expect(
      service.timelineSummaries()[frameInstanceKey(document.frames[1]!.id, OTHER_ID)],
    ).toBeUndefined();
  });

  it("stops a background timeline read on dispose", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    const listener = jest.fn();
    service.subscribeTimeline(listener);
    let release!: () => void;
    server.holdNextTimeline = new Promise((resolve) => {
      release = resolve;
    });
    const other = {
      ...document.videos[0]!,
      id: "video-2",
      topic: "/cam/other",
      name: "/cam/other",
    };
    service.updateSourceMetadata!({ videos: [...document.videos, other], frames: document.frames });
    // The synchronous notification for the new metadata is not the background read.
    listener.mockClear();
    service.dispose!();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listener).not.toHaveBeenCalled();
  });

  it("stops listing when the service repeats a page token", async () => {
    const { server, service } = setup();
    seedServer(server);
    server.repeatClassPageToken = true;
    await expect(service.loadDocument()).rejects.toThrow(/repeated page token/);
  });

  it("binds a mask to the topic's source size and reports counts of another size as unreadable", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    server.frames = [
      wireFrame({
        instance: `${R}/instances/${OTHER_ID}`,
        frameTime: frameTimeOf(LOG_TIMES[0]!),
        geometry: { case: "mask", value: { counts: encodeCounts([1000, 10, 640 * 480 - 1010]) } },
      }),
      wireFrame({
        instance: `${R}/instances/${OTHER_ID}`,
        frameTime: frameTimeOf(LOG_TIMES[2]!),
        geometry: { case: "mask", value: { counts: encodeCounts([10, 10, 80]) } },
      }),
    ];
    await service.loadDocument();
    const frameWindow = await service.loadFrameWindow("video", 0, 5);
    expect(
      maskOf(frameWindow.annotations[frameInstanceKey(document.frames[0]!.id, OTHER_ID)]),
    ).toMatchObject({
      width: 640,
      height: 480,
    });
    const mismatched = frameInstanceKey(document.frames[2]!.id, OTHER_ID);
    expect(frameWindow.annotations[mismatched]).toBeUndefined();
    expect(frameWindow.unreadable?.[mismatched]).toMatchObject({
      frameId: document.frames[2]!.id,
      instanceId: OTHER_ID,
      reason: expect.stringContaining("640×480"),
    });
    expect(service.diagnostics().maskSizeMismatches).toBe(1);
  });

  it("names the size a mask was annotated at when the same topic now decodes at another size", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    server.frames = [
      wireFrame({
        instance: `${R}/instances/${OTHER_ID}`,
        frameTime: frameTimeOf(LOG_TIMES[0]!),
        geometry: { case: "mask", value: { counts: encodeCounts([10, 10, 1280 * 720 - 20]) } },
      }),
    ];
    await service.loadDocument();
    const frameWindow = await service.loadFrameWindow("video", 0, 5);
    expect(
      frameWindow.unreadable?.[frameInstanceKey(document.frames[0]!.id, OTHER_ID)]?.reason,
    ).toContain("1280×720");
    expect(
      frameWindow.unreadable?.[frameInstanceKey(document.frames[0]!.id, OTHER_ID)]?.reason,
    ).toContain("640×480");
  });

  it("re-sends an unreadable observation verbatim until the user replaces that instance there", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    const foreign = encodeCounts([10, 10, 80]);
    server.frames = [
      wireFrame({
        instance: `${R}/instances/${OTHER_ID}`,
        frameTime: frameTimeOf(LOG_TIMES[1]!),
        occluded: true,
        geometry: { case: "mask", value: { counts: foreign } },
      }),
    ];
    await service.loadDocument();
    const frameId = document.frames[1]!.id;
    const frameWindow = await service.loadFrameWindow("video", 0, 5);
    const otherKey = frameInstanceKey(frameId, OTHER_ID);
    expect(frameWindow.unreadable?.[otherKey]).toBeDefined();
    const newInstance = uuidv4();
    const mineKey = frameInstanceKey(frameId, newInstance);
    const triangle = [
      { x: 0.5, y: 0.5 },
      { x: 0.75, y: 0.5 },
      { x: 0.75, y: 0.75 },
    ];
    await service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        {
          id: uuidv4(),
          labelKey: "opLabelEditPolygon",
          patch: {
            instances: { [newInstance]: { id: newInstance, classId: CLASS_ID, name: "mug 2" } },
            annotations: {
              [mineKey]: {
                frameId,
                instanceId: newInstance,
                kind: "polygons",
                polygons: [{ id: "p1", points: triangle }],
              },
            },
          },
        },
      ],
    });
    const kept = server.saves[0]!.frames[0]!.annotations.find((item) =>
      item.instance.endsWith(OTHER_ID),
    );
    // The frame snapshot would otherwise delete what the editor could not show.
    expect(kept?.geometry).toEqual({
      case: "mask",
      value: expect.objectContaining({ counts: foreign }),
    });
    expect(kept?.occluded).toBe(true);
    await service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        {
          id: uuidv4(),
          labelKey: "opLabelEditPolygon",
          patch: {
            annotations: {
              [otherKey]: {
                frameId,
                instanceId: OTHER_ID,
                kind: "polygons",
                polygons: [{ id: "p2", points: triangle }],
              },
            },
          },
        },
      ],
    });
    const replaced = server.saves[1]!.frames[0]!.annotations.filter((item) =>
      item.instance.endsWith(OTHER_ID),
    );
    expect(replaced).toHaveLength(1);
    expect(replaced[0]!.geometry.case).toBe("polygons");
    expect(replaced[0]!.occluded).toBe(true);
  });

  it("reads the timeline again after a save, without waiting for a preview or a new frame", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    server.frames = [];
    await service.loadDocument();
    const spans = () => service.recordTimeline().byVideo.get("video")?.get(OTHER_ID) ?? [];
    expect(spans()).toEqual([]);
    const before = service.recordTimeline();
    const changed = new Promise<void>((resolve) => {
      service.subscribeTimeline(resolve);
    });
    const frameId = document.frames[1]!.id;
    // The fake server answers reads from `frames`; it does not store what is saved.
    server.frames = [
      wireFrame({
        instance: `${R}/instances/${OTHER_ID}`,
        frameTime: frameTimeOf(LOG_TIMES[1]!),
      }),
    ];
    await service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        {
          id: uuidv4(),
          labelKey: "opLabelEditPolygon",
          patch: {
            annotations: {
              [frameInstanceKey(frameId, OTHER_ID)]: {
                frameId,
                instanceId: OTHER_ID,
                kind: "polygons",
                polygons: [
                  {
                    id: "p1",
                    points: [
                      { x: 0.5, y: 0.5 },
                      { x: 0.75, y: 0.5 },
                      { x: 0.75, y: 0.75 },
                    ],
                  },
                ],
              },
            },
          },
        },
      ],
    });
    await changed;
    const micros = truncateToMicros(LOG_TIMES[1]!);
    expect(spans()).toEqual([{ fromMicros: micros, toMicros: micros }]);
    expect(service.recordTimeline()).not.toBe(before);
    expect(service.recordTimeline()).toBe(service.recordTimeline());
  });

  it("refuses a mask whose counts do not cover the source frame before any write", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    const frameId = document.frames[1]!.id;
    await expect(
      service.submit({
        id: uuidv4(),
        message: "",
        operations: [
          {
            id: uuidv4(),
            labelKey: "opLabelEditPolygon",
            patch: {
              annotations: {
                [frameInstanceKey(frameId, OTHER_ID)]: {
                  frameId,
                  instanceId: OTHER_ID,
                  kind: "mask",
                  mask: { counts: encodeCounts([10, 10, 80]), width: 640, height: 480 },
                },
              },
            },
          },
        ],
      }),
    ).rejects.toThrow(/640×480/);
    expect(server.calls).not.toContain("saveAnnotation");
  });

  it("creates the catalog, then saves the complete snapshot of each changed frame", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    const newClass = uuidv4();
    const newInstance = uuidv4();
    const frameId = document.frames[1]!.id;
    const key = frameInstanceKey(frameId, newInstance);
    const operation: StagedOperation = {
      id: uuidv4(),
      labelKey: "opLabelEditPolygon",
      patch: {
        classes: { [newClass]: { id: newClass, name: "[it] mug", color: "#00ff00" } },
        instances: { [newInstance]: { id: newInstance, classId: newClass, name: "mug 1" } },
        polygonChanges: {
          [key]: {
            frameId,
            instanceId: newInstance,
            polygons: {
              p1: {
                id: "p1",
                points: [
                  { x: 0.5, y: 0.5 },
                  { x: 0.75, y: 0.5 },
                  { x: 0.75, y: 0.75 },
                ],
              },
              draft: { id: "draft", points: [{ x: 0.1, y: 0.1 }] },
            },
          },
        },
      },
    };
    await service.submit({ id: uuidv4(), message: "", operations: [operation] });
    expect(server.calls).toEqual([
      `createClass:${newClass}`,
      `createInstance:${newInstance}`,
      "saveAnnotation",
    ]);
    const [snapshot] = server.saves[0]!.frames;
    expect(snapshot!.topic).toBe(TOPIC);
    // Truncated, not rounded: ...789 ns → ...033 µs.
    expect(timestampToMicros(snapshot!.frameTime!)).toBe(truncateToMicros(LOG_TIMES[1]!));
    // The unloaded frame was read first, so the other instance (and its occlusion) is kept.
    expect(snapshot!.annotations.map((item) => item.instance).sort()).toEqual(
      [`${R}/instances/${OTHER_ID}`, `${R}/instances/${newInstance}`].sort(),
    );
    expect(snapshot!.annotations.find((item) => item.instance.endsWith(OTHER_ID))?.occluded).toBe(
      true,
    );
    const mine = snapshot!.annotations.find((item) => item.instance.endsWith(newInstance))!;
    expect(mine.geometry.case).toBe("polygons");
    // The one-vertex polygon is dropped before the wire (drafts never enter the document).
    expect(mine.geometry.case === "polygons" && mine.geometry.value.polygons).toHaveLength(1);
    expect(
      mine.geometry.case === "polygons" && mine.geometry.value.polygons[0]!.points[0],
    ).toMatchObject({ x: 320, y: 240 });
  });

  it("names a polygon the server would reject and writes nothing", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    const newClass = uuidv4();
    const newInstance = uuidv4();
    const frameId = document.frames[1]!.id;
    const polygon = (points: { x: number; y: number }[]): StagedOperation => ({
      id: uuidv4(),
      labelKey: "opLabelEditPolygon",
      patch: {
        classes: { [newClass]: { id: newClass, name: "[it] mug", color: "#00ff00" } },
        instances: { [newInstance]: { id: newInstance, classId: newClass, name: "mug 1" } },
        polygonChanges: {
          [frameInstanceKey(frameId, newInstance)]: {
            frameId,
            instanceId: newInstance,
            polygons: { p1: { id: "p1", points } },
          },
        },
      },
    });
    // A keyhole ring (a hole bridged into its outer ring) repeats its bridge vertices.
    await expect(
      service.submit({
        id: uuidv4(),
        message: "",
        operations: [
          polygon([
            { x: 0.1, y: 0.1 },
            { x: 0.5, y: 0.1 },
            { x: 0.3, y: 0.3 },
            { x: 0.35, y: 0.4 },
            { x: 0.3, y: 0.3 },
            { x: 0.5, y: 0.5 },
            { x: 0.1, y: 0.5 },
          ]),
        ],
      }),
    ).rejects.toThrow(/Polygon 1 on .*a repeated vertex.*Server rule: Duplicate polygon vertex/);
    expect(server.calls).toEqual([]);
    // A vertex clicked twice in a row is the same outline; it is sent once.
    await service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        polygon([
          { x: 0.5, y: 0.5 },
          { x: 0.75, y: 0.5 },
          { x: 0.75, y: 0.5 },
          { x: 0.75, y: 0.75 },
        ]),
      ],
    });
    const mine = server.saves[0]!.frames[0]!.annotations.find((item) =>
      item.instance.endsWith(newInstance),
    )!;
    expect(
      mine.geometry.case === "polygons" && mine.geometry.value.polygons[0]!.points,
    ).toHaveLength(3);
  });

  it("writes nothing when a changed frame cannot be read first", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    // The dev backend today: every frame read fails.
    server.listFrames.push = () => {
      throw new ConnectError(
        "Source media metadata is not configured for annotation",
        Code.FailedPrecondition,
      );
    };
    const newClass = uuidv4();
    const frameId = document.frames[2]!.id;
    await expect(
      service.submit({
        id: uuidv4(),
        message: "",
        operations: [
          {
            id: uuidv4(),
            labelKey: "opLabelEditPolygon",
            patch: {
              classes: { [newClass]: { id: newClass, name: "x", color: "#000000" } },
              polygonChanges: {
                [frameInstanceKey(frameId, OTHER_ID)]: {
                  frameId,
                  instanceId: OTHER_ID,
                  polygons: {
                    p: {
                      id: "p",
                      points: [
                        { x: 0.1, y: 0.1 },
                        { x: 0.2, y: 0.1 },
                        { x: 0.2, y: 0.2 },
                      ],
                    },
                  },
                },
              },
            },
          },
        ],
      }),
    ).rejects.toMatchObject({
      rpcCode: "FAILED_PRECONDITION",
      message: expect.stringContaining("not configured"),
    });
    // No catalog write ran ahead of the failed read.
    expect(server.calls).toEqual([]);
  });

  it("refuses an instance merge before any write", async () => {
    const { server, service } = setup();
    seedServer(server);
    await service.loadDocument();
    const target = uuidv4();
    await expect(
      service.submit({
        id: uuidv4(),
        message: "",
        operations: [
          {
            id: uuidv4(),
            labelKey: "opLabelEditPolygon",
            patch: {
              instances: { [target]: { id: target, classId: CLASS_ID, name: "t" } },
              instanceMerges: { [OTHER_ID]: target },
            },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "errorMergeUnsupportedLive" });
    expect(server.calls).toEqual([]);
  });

  it("deletes an instance with one RPC and does not resend its frames", async () => {
    const { server, service } = setup();
    seedServer(server);
    const document = await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    await service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        {
          id: uuidv4(),
          labelKey: "opLabelEditPolygon",
          patch: { instances: { [OTHER_ID]: undefined } },
        },
      ],
    });
    expect(server.calls).toEqual([`deleteInstance:${R}/instances/${OTHER_ID}`]);
    expect(document.classes).toHaveLength(1);
  });

  it("saves a long batch with a removal in it as applying its operations one by one would", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    const loaded = await service.loadDocument();
    const frameWindow = await service.loadFrameWindow("video", 0, 5);
    const instanceId = uuidv4();
    const frames = document.frames;
    const observation = (frame: number): StagedOperation => {
      const frameId = frames[frame]!.id;
      return {
        id: uuidv4(),
        labelKey: "opLabelPropagateFrame",
        patch: {
          annotations: {
            [frameInstanceKey(frameId, instanceId)]: maskObservation(frameId, instanceId, {
              counts: encodeCounts([1000 + frame, 10, 640 * 480 - 1010 - frame]),
              width: 640,
              height: 480,
            }),
          },
        },
      };
    };
    const operations: StagedOperation[] = [
      {
        id: uuidv4(),
        labelKey: "opLabelCreateInstance",
        patch: { instances: { [instanceId]: { id: instanceId, classId: CLASS_ID, name: "#2" } } },
      },
      observation(0),
      observation(2),
      // The seeded instance's only observation is on frame 1: it goes with it, unsent.
      {
        id: uuidv4(),
        labelKey: "opLabelDeleteInstance",
        patch: { instances: { [OTHER_ID]: undefined } },
      },
      observation(3),
      observation(0),
    ];
    const result = await service.submit({ id: uuidv4(), message: "", operations });
    expect(server.calls).toEqual([
      `createInstance:${instanceId}`,
      "saveAnnotation",
      `deleteInstance:${R}/instances/${OTHER_ID}`,
    ]);
    expect(
      server.saves[0]!.frames.map((snapshot) => timestampToMicros(snapshot.frameTime!)).sort(),
    ).toEqual([0, 2, 3].map((index) => truncateToMicros(LOG_TIMES[index]!)).sort());
    const stepwise = operations.reduce(
      (current, operation) => applySegmentationPatches(current, [operation.patch]),
      { ...loaded, annotations: frameWindow.annotations },
    );
    expect(result.document.annotations).toEqual(stepwise.annotations);
    expect(result.document.instances).toEqual(stepwise.instances);
  });

  it("hands over a saved document that later reads and releases do not change", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    const result = await service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        {
          id: uuidv4(),
          labelKey: "opLabelRenameClass",
          patch: { classes: { [CLASS_ID]: { id: CLASS_ID, name: "mug", color: "#ff0000" } } },
        },
      ],
    });
    const before = structuredClone(result.document);
    service.releaseFrames!(new Set(document.frames.map((frame) => frame.id)));
    await service.loadFrameWindow("video", 0, 5);
    expect(result.document).toEqual(before);
  });

  it("deletes a class and all its instances atomically", async () => {
    const { server, service } = setup();
    seedServer(server);
    await service.loadDocument();
    await service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        {
          id: uuidv4(),
          labelKey: "opLabelEditPolygon",
          patch: { classes: { [CLASS_ID]: undefined }, instances: { [OTHER_ID]: undefined } },
        },
      ],
    });
    expect(server.calls).toEqual(["deleteClass:true"]);
  });

  it("moves an instance to another class without deleting the source or saving frames", async () => {
    const { server, service } = setup();
    seedServer(server);
    const targetClassId = uuidv4();
    const targetClass = `${R}/classes/${targetClassId}`;
    server.classes.set(targetClass, { name: targetClass, displayName: "glass", color: "#123456" });
    await service.loadDocument();

    await service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        {
          id: uuidv4(),
          labelKey: "opLabelMoveInstance",
          patch: {
            instances: { [OTHER_ID]: { id: OTHER_ID, classId: targetClassId, name: "cup 1" } },
          },
        },
      ],
    });

    expect(server.calls).toEqual(["updateInstance:class"]);
    expect(server.classes.has(`${R}/classes/${CLASS_ID}`)).toBe(true);
    expect(server.saves).toEqual([]);
  });

  it("streams propagation and clears selected instances a frame omits", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    const requests: PropagateAnnotationRequest[] = [];
    server.propagate = async function* (request) {
      requests.push(request);
      yield { event: { case: "ready", value: { totalFrames: 2n } } };
      yield {
        event: {
          case: "frame",
          value: {
            frameTime: frameTimeOf(LOG_TIMES[2]!),
            annotations: [
              {
                instance: `${R}/instances/${OTHER_ID}`,
                frameTime: frameTimeOf(LOG_TIMES[2]!),
                geometry: {
                  case: "polygons",
                  value: {
                    polygons: [
                      {
                        id: uuidv4(),
                        points: [
                          { x: 1, y: 1 },
                          { x: 10, y: 1 },
                          { x: 10, y: 10 },
                        ],
                      },
                    ],
                  },
                },
              },
            ],
          },
        },
      };
      yield {
        event: { case: "frame", value: { frameTime: frameTimeOf(LOG_TIMES[3]!), annotations: [] } },
      };
      yield { event: { case: "done", value: { processedFrames: 2n, totalFrames: 2n } } };
    };
    const results: PropagationResult[] = [];
    const events: string[] = [];
    for await (const result of service.propagate(
      {
        instanceId: OTHER_ID,
        fromFrameId: document.frames[1]!.id,
        endTimeNs: LOG_TIMES[3]!.toString(),
      },
      new AbortController().signal,
      {
        onReady: () => {
          events.push("ready");
        },
      },
    )) {
      events.push("frame");
      results.push(result);
    }
    // The server's ready reaches the runner before any frame (it ends the preparation timeout).
    expect(events).toEqual(["ready", "frame", "frame"]);
    expect(requests[0]!.propagation!.seeds[0]!.frameTime).toEqual(
      expect.objectContaining(frameTimeOf(LOG_TIMES[1]!)),
    );
    expect(requests[0]!.propagation!.endTime!.nanos % 1000).toBe(0);
    // An instance missing from a frame event clears it there.
    expect(results.map((item) => [item.frameId, item.kind])).toEqual([
      [document.frames[2]!.id, "polygons"],
      [document.frames[3]!.id, "empty"],
    ]);
  });

  it("keeps a frame whose propagated mask does not decode at the source size", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    const maskFrame = (ns: bigint, counts: string) => ({
      event: {
        case: "frame",
        value: {
          frameTime: frameTimeOf(ns),
          annotations: [
            {
              instance: `${R}/instances/${OTHER_ID}`,
              frameTime: frameTimeOf(ns),
              geometry: { case: "mask", value: { counts } },
            },
          ],
        },
      },
    });
    server.propagate = async function* () {
      // 100 pixels, not 640 × 480.
      yield maskFrame(LOG_TIMES[2]!, encodeCounts([10, 10, 80]));
      yield maskFrame(LOG_TIMES[3]!, encodeCounts([1000, 10, 640 * 480 - 1010]));
      yield { event: { case: "done", value: { processedFrames: 2n, totalFrames: 2n } } };
    };
    const results: PropagationResult[] = [];
    await expect(
      (async () => {
        for await (const result of service.propagate(
          {
            instanceId: OTHER_ID,
            fromFrameId: document.frames[1]!.id,
            endTimeNs: LOG_TIMES[3]!.toString(),
          },
          new AbortController().signal,
        )) {
          results.push(result);
        }
      })(),
    ).rejects.toThrow(/640×480/);
    // The undecodable frame is not cleared (no "empty" result); the good one is still delivered.
    expect(results.map((item) => [item.frameId, item.kind])).toEqual([
      [document.frames[3]!.id, "mask"],
    ]);
  });

  it("sends the propagation direction the backend requires", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    const requests: PropagateAnnotationRequest[] = [];
    server.propagate = async function* (request) {
      requests.push(request);
      yield { event: { case: "done", value: { processedFrames: 0n, totalFrames: 0n } } };
    };
    for (const end of [LOG_TIMES[0]!, LOG_TIMES[3]!]) {
      const results: PropagationResult[] = [];
      for await (const result of service.propagate(
        { instanceId: OTHER_ID, fromFrameId: document.frames[1]!.id, endTimeNs: end.toString() },
        new AbortController().signal,
      )) {
        results.push(result);
      }
      expect(results).toEqual([]);
    }
    expect(requests.map((request) => request.propagation!.direction)).toEqual([
      PropagationDirection.BACKWARD,
      PropagationDirection.FORWARD,
    ]);
  });

  it("fails a stream that ends without done or reports an error event", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    server.propagate = async function* () {
      yield { event: { case: "ready", value: {} } };
      yield { event: { case: "error", value: { code: 14, message: "GPU unavailable" } } };
    };
    const run = async () => {
      const received: unknown[] = [];
      for await (const result of service.propagate(
        {
          instanceId: OTHER_ID,
          fromFrameId: document.frames[1]!.id,
          endTimeNs: LOG_TIMES[3]!.toString(),
        },
        new AbortController().signal,
      )) {
        received.push(result);
      }
      return received;
    };
    await expect(run()).rejects.toMatchObject({
      name: "AnnotationRpcError",
      rpcCode: "UNAVAILABLE",
      message: expect.stringContaining("GPU unavailable"),
    });
    server.propagate = async function* () {
      yield { event: { case: "ready", value: {} } };
    };
    await expect(run()).rejects.toMatchObject({ code: "errorPropagationDisconnectedAfter" });
  });

  it("explains a range across several source files, from an error event or the call status", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    const run = async () => {
      const received: unknown[] = [];
      for await (const result of service.propagate(
        {
          instanceId: OTHER_ID,
          fromFrameId: document.frames[1]!.id,
          endTimeNs: LOG_TIMES[3]!.toString(),
        },
        new AbortController().signal,
      )) {
        received.push(result);
      }
      return received;
    };
    const refusal = "Propagation across multiple source MCAP files is not supported";
    server.propagate = async function* () {
      yield {
        event: { case: "error", value: { code: Code.FailedPrecondition, message: refusal } },
      };
    };
    await expect(run()).rejects.toMatchObject({
      name: "SegmentationError",
      code: "errorPropagationMultipleSourceFiles",
    });
    // eslint-disable-next-line require-yield
    server.propagate = async function* () {
      throw new ConnectError(refusal, Code.FailedPrecondition);
    };
    await expect(run()).rejects.toMatchObject({ code: "errorPropagationMultipleSourceFiles" });
    // Another precondition keeps the server's reason, in the usual form for each path.
    // eslint-disable-next-line require-yield
    server.propagate = async function* () {
      throw new ConnectError("No model", Code.FailedPrecondition);
    };
    await expect(run()).rejects.toMatchObject({
      name: "AnnotationRpcError",
      rpcCode: "FAILED_PRECONDITION",
      message: "FAILED_PRECONDITION: No model",
    });
    server.propagate = async function* () {
      yield {
        event: { case: "error", value: { code: Code.FailedPrecondition, message: "No model" } },
      };
    };
    await expect(run()).rejects.toMatchObject({
      name: "AnnotationRpcError",
      rpcCode: "FAILED_PRECONDITION",
      detail: "No model",
    });
  });
});

const emptyDocument: SegmentationDocument = {
  record: { id: "r", name: "r" },
  videos: [],
  frames: [],
  classes: [],
  instances: [],
  annotations: {},
  annotationSummaries: {},
};
const recordName = "warehouses/w/projects/p/records/r";

describe("createLiveSegmentationService", () => {
  it("takes its client from the console API, which carries the desktop session", () => {
    const rpcClient = jest.fn().mockReturnValue({});
    const service = createLiveSegmentationService({
      consoleApi: { rpcClient },
      recordName,
      startNs: 0n,
      document: emptyDocument,
    });
    expect(service?.backend).toBe("live");
    expect(rpcClient).toHaveBeenCalledWith(AnnotationService);
  });

  it("creates nothing without a console API or a cloud record", () => {
    expect(
      createLiveSegmentationService({
        consoleApi: undefined,
        recordName,
        startNs: 0n,
        document: emptyDocument,
      }),
    ).toBeUndefined();
    const rpcClient = jest.fn();
    expect(
      createLiveSegmentationService({
        consoleApi: { rpcClient },
        recordName: "local.mcap",
        startNs: 0n,
        document: emptyDocument,
      }),
    ).toBeUndefined();
    expect(rpcClient).not.toHaveBeenCalled();
  });
});

describe("live adapter with the store", () => {
  const A = "33333333-3333-4333-8333-333333333333";
  const B = "44444444-4444-4444-8444-444444444444";
  const POLYGON_A = "55555555-5555-4555-8555-555555555555";
  // One frame per second for 30 s; 1 s windows keep the arithmetic readable.
  const times = Array.from(
    { length: 30 },
    (_, index) => START_NS + BigInt(index + 1) * 1_000_000_000n,
  );
  const polygon = (id: string, x: number) => ({
    geometry: {
      case: "polygons" as const,
      value: {
        polygons: [
          {
            id,
            points: [
              { x, y: 48 },
              { x: x + 100, y: 48 },
              { x: x + 100, y: 240 },
            ],
          },
        ],
      },
    },
  });

  async function liveStore() {
    const document = sourceDocument(times);
    const { server, service } = setup(document);
    server.classes.set(`${R}/classes/${CLASS_ID}`, {
      name: `${R}/classes/${CLASS_ID}`,
      displayName: "cup",
      color: "#ff0000",
    });
    for (const id of [A, B]) {
      server.instances.set(`${R}/instances/${id}`, {
        name: `${R}/instances/${id}`,
        class: `${R}/classes/${CLASS_ID}`,
        displayName: id === A ? "a" : "b",
      });
    }
    // A on every frame; B only on the first, next to A.
    for (const [index, ns] of times.entries()) {
      server.frames.push(
        wireFrame({
          ...polygon(index === 0 ? POLYGON_A : uuidv4(), 64),
          instance: `${R}/instances/${A}`,
          frameTime: frameTimeOf(ns),
        }),
      );
    }
    server.frames.push(
      wireFrame({
        ...polygon(uuidv4(), 300),
        instance: `${R}/instances/${B}`,
        frameTime: frameTimeOf(times[0]!),
      }),
    );
    const store = createSegmentationStore(service, { maxLoadedFrames: 8 });
    await store.getState().initialize();
    const first = document.frames[0]!;
    const far = document.frames[25]!;
    const goFar = async () => {
      store.getState().setCurrentFrame(far.id);
      await store.getState().loadFrameWindow("video", far.timestampSec - 4, far.timestampSec + 4);
    };
    const comeBack = async () => {
      store.getState().setCurrentFrame(first.id);
      await store.getState().loadFrameWindow("video", 0, first.timestampSec + 1);
    };
    const savedInstances = (save: SaveAnnotationRequest) =>
      save.frames
        .find((frame) => timestampToMicros(frame.frameTime!) === truncateToMicros(times[0]!))!
        .annotations.map((item) => item.instance)
        .sort();
    return { server, service, store, first, goFar, comeBack, savedInstances };
  }

  it("forgets the frames the store evicted and saves a re-read frame completely", async () => {
    const { server, service, store, first, goFar, comeBack, savedInstances } = await liveStore();
    expect(store.getState().isFrameReady(first.id)).toBe(true);

    await goFar();
    expect(store.getState().isFrameReady(first.id)).toBe(false);
    // The adapter holds what the store holds, not every window ever read.
    expect(service.diagnostics().loadedFrames).toBe(8);

    await comeBack();
    store.getState().setPolygonPoints(POLYGON_A, [
      { x: 0.1, y: 0.1 },
      { x: 0.3, y: 0.1 },
      { x: 0.3, y: 0.3 },
    ]);
    store.getState().submit("move a");
    await store.getState().waitForSubmissions();
    expect(store.getState().submissionQueue.map((batch) => batch.status)).toEqual(["succeeded"]);
    // Only A changed; B on the same frame is still saved with it.
    expect(savedInstances(server.saves[0]!)).toEqual([
      `${R}/instances/${A}`,
      `${R}/instances/${B}`,
    ]);
    store.getState().dispose();
  });

  it("keeps the complete state of frames with drafts or a batch waiting for retry", async () => {
    const { server, service, store, first, goFar, savedInstances } = await liveStore();
    store.getState().setPolygonPoints(POLYGON_A, [
      { x: 0.1, y: 0.1 },
      { x: 0.3, y: 0.1 },
      { x: 0.3, y: 0.3 },
    ]);
    // A staged draft protects the frame.
    await goFar();
    expect(store.getState().isFrameReady(first.id)).toBe(true);

    // So does a batch that failed and waits for retry.
    server.failNextSave = new ConnectError("busy", Code.Unavailable);
    store.getState().submit("move a");
    await store.getState().waitForSubmissions();
    expect(store.getState().submissionQueue.map((batch) => batch.status)).toEqual(["failed"]);
    await store.getState().loadFrameWindow("video", 10, 18);
    expect(store.getState().isFrameReady(first.id)).toBe(true);

    const reads = server.listFrames.length;
    store.getState().retrySubmission(store.getState().submissionQueue[0]!.id);
    await store.getState().waitForSubmissions();
    expect(store.getState().submissionQueue.map((batch) => batch.status)).toEqual(["succeeded"]);
    // The adapter still had the frame: the retry saved it without reading it again.
    expect(server.listFrames).toHaveLength(reads);
    expect(savedInstances(server.saves[0]!)).toEqual([
      `${R}/instances/${A}`,
      `${R}/instances/${B}`,
    ]);
    expect(service.diagnostics().loadedFrames).toBeGreaterThan(0);
    store.getState().dispose();
  });

  it("keeps the summaries of untouched loaded observations after a save", async () => {
    const { store, first } = await liveStore();
    store.getState().renameClass(CLASS_ID, "renamed");
    store.getState().submit("rename");
    await store.getState().waitForSubmissions();
    const summaries = store.getState().document!.annotationSummaries;
    expect(summaries[frameInstanceKey(first.id, B)]).toMatchObject({ polygonCount: 1 });
    expect(summaries[frameInstanceKey(first.id, A)]).toMatchObject({ polygonCount: 1 });
    store.getState().dispose();
  });

  it("keeps windows read during a save and leaves released geometry evicted", async () => {
    const { server, store, goFar } = await liveStore();
    const frames = store.getState().document!.frames;
    const evicted = frameInstanceKey(frames[1]!.id, A);
    const readDuringSave = frameInstanceKey(frames[25]!.id, A);
    expect(store.getState().document!.annotations[evicted]).toBeDefined();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const saving = new Promise<void>((resolve) => {
      server.beforeNextSave = async () => {
        resolve();
        await hold;
      };
    });
    store.getState().setPolygonPoints(POLYGON_A, [
      { x: 0.1, y: 0.1 },
      { x: 0.3, y: 0.1 },
      { x: 0.3, y: 0.3 },
    ]);
    store.getState().submit();
    await saving;
    try {
      await goFar();
      expect(store.getState().document!.annotations[readDuringSave]).toBeDefined();
      expect(store.getState().document!.annotations[evicted]).toBeUndefined();
    } finally {
      release();
    }
    await store.getState().waitForSubmissions();
    expect(store.getState().submissionQueue[0]?.status).toBe("succeeded");
    expect(store.getState().document!.annotations[readDuringSave]).toBeDefined();
    expect(store.getState().document!.annotations[evicted]).toBeUndefined();
    store.getState().dispose();
  });

  it("keeps a failed batch until the server confirms which changes persisted", async () => {
    const { server, store, first } = await liveStore();
    store.getState().renameClass(CLASS_ID, "persisted");
    store.getState().setPolygonPoints(POLYGON_A, [
      { x: 0.1, y: 0.1 },
      { x: 0.3, y: 0.1 },
      { x: 0.3, y: 0.3 },
    ]);
    server.failNextSave = new ConnectError("write failed", Code.Unavailable);
    const batch = store.getState().submit()!;
    await store.getState().waitForSubmissions();
    expect(server.classes.get(`${R}/classes/${CLASS_ID}`)?.displayName).toBe("persisted");

    server.listClassesError = new ConnectError("read failed", Code.Unavailable);
    store.getState().discardSubmission(batch);
    await store.getState().waitForSubmissions();
    expect(store.getState().submissionQueue[0]).toMatchObject({ id: batch, status: "failed" });
    expect(store.getState().error).toContain("read failed");

    server.listClassesError = undefined;
    store.getState().discardSubmission(batch);
    await store.getState().waitForSubmissions();
    expect(store.getState().submissionQueue).toEqual([]);
    expect(store.getState().document!.classes.find(({ id }) => id === CLASS_ID)?.name).toBe(
      "persisted",
    );
    expect(
      polygonsOf(store.getState().document!.annotations[frameInstanceKey(first.id, A)])[0]?.points,
    ).toEqual([
      { x: 0.1, y: 0.1 },
      { x: 164 / 640, y: 0.1 },
      { x: 164 / 640, y: 0.5 },
    ]);
    store.getState().dispose();
  });

  it("retains acknowledged geometry when discarding a batch whose delete failed", async () => {
    const { server, store, first } = await liveStore();
    const points = [
      { x: 0.125, y: 0.125 },
      { x: 0.25, y: 0.125 },
      { x: 0.25, y: 0.25 },
    ];
    store.getState().setPolygonPoints(POLYGON_A, points);
    store.getState().deleteInstance(B);
    server.deleteInstanceError = new ConnectError("delete failed", Code.Unavailable);
    const batch = store.getState().submit()!;
    await store.getState().waitForSubmissions();
    expect(server.saves).toHaveLength(1);
    expect(store.getState().submissionQueue[0]).toMatchObject({ id: batch, status: "failed" });

    store.getState().discardSubmission(batch);
    await store.getState().waitForSubmissions();
    const { annotations, instances } = store.getState().document!;
    expect(store.getState().submissionQueue).toEqual([]);
    expect(polygonsOf(annotations[frameInstanceKey(first.id, A)])[0]?.points).toEqual(points);
    expect(instances.some(({ id }) => id === B)).toBe(true);
    // B is still on the server, and so is its geometry on the frame saved before the delete.
    expect(annotations[frameInstanceKey(first.id, B)]).toBeDefined();
    store.getState().dispose();
  });

  it("keeps redo when a reread document differs only in its summaries", async () => {
    const { store } = await liveStore();
    store.getState().setPolygonPoints(POLYGON_A, [
      { x: 0.1, y: 0.1 },
      { x: 0.3, y: 0.1 },
      { x: 0.3, y: 0.3 },
    ]);
    store.getState().undo();
    expect(store.getState().canRedo).toBe(true);
    // The read carries timeline placeholders where the base has exact summaries.
    await store.getState().initialize();
    expect(store.getState().canRedo).toBe(true);
    store.getState().dispose();
  });
});

describe("saving frames in several requests", () => {
  // One-pixel runs: about 300 KB of counts, so three such masks fit in one request.
  const LARGE_COUNTS = encodeCounts(new Array<number>(640 * 480).fill(1));
  const SMALL_COUNTS = encodeCounts([1000, 10, 640 * 480 - 1010]);

  function maskOperation(frameId: string, instanceId: string, counts: string): StagedOperation {
    return {
      id: uuidv4(),
      labelKey: "opLabelPropagateFrame",
      patch: {
        annotations: {
          [frameInstanceKey(frameId, instanceId)]: maskObservation(frameId, instanceId, {
            counts,
            width: 640,
            height: 480,
          }),
        },
      },
    };
  }

  function createInstances(ids: string[]): StagedOperation {
    return {
      id: uuidv4(),
      labelKey: "opLabelCreateInstance",
      patch: {
        instances: Object.fromEntries(
          ids.map((id, index) => [id, { id, classId: CLASS_ID, name: `#${index}` }]),
        ),
      },
    };
  }

  async function setupFrames(count: number) {
    const times = Array.from(
      { length: count },
      (_value, index) => START_NS + 1_000_000_000n + BigInt(index) * 10_000_000n,
    );
    const context = setup(sourceDocument(times));
    seedServer(context.server);
    // The seeded observation sits on a time no frame here has.
    context.server.frames = [];
    await loadWithTimeline(context.service);
    const sentFrames = () =>
      context.server.saves.map((save) =>
        save.frames.map((frame) =>
          times.findIndex((ns) => truncateToMicros(ns) === timestampToMicros(frame.frameTime!)),
        ),
      );
    return { ...context, sentFrames };
  }

  it("splits by encoded size, after the catalog and before the deletes", async () => {
    const { server, service, document, sentFrames } = await setupFrames(8);
    const instanceId = uuidv4();
    const operations = [
      createInstances([instanceId]),
      {
        id: uuidv4(),
        labelKey: "opLabelDeleteInstance" as const,
        patch: { instances: { [OTHER_ID]: undefined } },
      },
      ...document.frames.map((frame) => maskOperation(frame.id, instanceId, LARGE_COUNTS)),
    ];
    const progress: unknown[] = [];
    const result = await service.submit({ id: uuidv4(), message: "", operations }, (item) =>
      progress.push(item),
    );
    expect(server.calls).toEqual([
      `createInstance:${instanceId}`,
      "saveAnnotation",
      "saveAnnotation",
      "saveAnnotation",
      `deleteInstance:${R}/instances/${OTHER_ID}`,
    ]);
    expect(sentFrames()).toEqual([
      [0, 1, 2],
      [3, 4, 5],
      [6, 7],
    ]);
    for (const save of server.saves) {
      // The HTTP body is the message plus a 5-byte gRPC-Web frame header.
      expect(toBinary(SaveAnnotationRequestSchema, save).byteLength + 5).toBeLessThan(1 << 20);
    }
    expect(progress).toEqual([0, 3, 6, 8].map((saved) => ({ saved, total: 8 })));
    expect(Object.keys(result.document.annotations)).toHaveLength(8);
    expect(service.diagnostics().lastSave?.frames).toBe(8);
  });

  it("sends at most 500 frames in one request", async () => {
    const { server, service, document } = await setupFrames(501);
    await service.submit({
      id: uuidv4(),
      message: "",
      operations: document.frames.map((frame) => maskOperation(frame.id, OTHER_ID, SMALL_COUNTS)),
    });
    expect(server.saves.map((save) => save.frames.length)).toEqual([500, 1]);
  });

  it("sends a frame above the limit last, in a request of its own, and names it when refused", async () => {
    const { server, service, document, sentFrames } = await setupFrames(3);
    const ids = Array.from({ length: 4 }, () => uuidv4());
    const request = {
      id: uuidv4(),
      message: "",
      operations: [
        createInstances(ids),
        maskOperation(document.frames[0]!.id, ids[0]!, SMALL_COUNTS),
        ...ids.map((id) => maskOperation(document.frames[1]!.id, id, LARGE_COUNTS)),
        maskOperation(document.frames[2]!.id, ids[0]!, SMALL_COUNTS),
      ],
    };
    server.failSaveAfter = { saves: 1, error: new ConnectError("HTTP 413", Code.Unknown) };
    await expect(service.submit(request)).rejects.toMatchObject({
      code: "errorFrameTooLarge",
      params: { topic: TOPIC, time: document.frames[1]!.timestampSec.toFixed(3) },
    });
    // Everything the server does accept is saved by then.
    expect(sentFrames()).toEqual([[0, 2]]);
    expect(service.diagnostics().lastSave?.frames).toBe(2);
    await service.submit(request);
    expect(sentFrames()).toEqual([[0, 2], [1]]);
    expect(server.saves[1]!.frames[0]!.annotations).toHaveLength(4);
    expect(toBinary(SaveAnnotationRequestSchema, server.saves[1]!).byteLength).toBeGreaterThan(
      1 << 20,
    );
  });

  it.each([
    ["Annotation submission limit exceeded", "errorFrameTooLarge"],
    ["Polygon exceeds 1024 vertices", undefined],
  ])("maps RESOURCE_EXHAUSTED %j on a single frame", async (message, code) => {
    const { server, service, document } = await setupFrames(3);
    const ids = Array.from({ length: 4 }, () => uuidv4());
    const request = {
      id: uuidv4(),
      message: "",
      operations: [
        createInstances(ids),
        maskOperation(document.frames[0]!.id, ids[0]!, SMALL_COUNTS),
        ...ids.map((id) => maskOperation(document.frames[1]!.id, id, LARGE_COUNTS)),
      ],
    };
    // The large frame goes last, alone: the second request.
    server.failSaveAfter = { saves: 1, error: new ConnectError(message, Code.ResourceExhausted) };
    await expect(service.submit(request)).rejects.toMatchObject(
      code
        ? { code, params: { topic: TOPIC, time: document.frames[1]!.timestampSec.toFixed(3) } }
        : { rpcCode: "RESOURCE_EXHAUSTED", detail: message },
    );
  });

  it("stops at a failed request, and the retry sends only the remaining frames", async () => {
    const { server, service, document, sentFrames } = await setupFrames(8);
    const request = {
      id: uuidv4(),
      message: "",
      operations: document.frames.map((frame) => maskOperation(frame.id, OTHER_ID, LARGE_COUNTS)),
    };
    server.failSaveAfter = { saves: 1, error: new ConnectError("HTTP 413", Code.Unknown) };
    const progress: unknown[] = [];
    await expect(service.submit(request, (item) => progress.push(item))).rejects.toMatchObject({
      rpcCode: "PAYLOAD_TOO_LARGE",
    });
    expect(sentFrames()).toEqual([[0, 1, 2]]);
    expect(progress).toEqual([0, 3].map((saved) => ({ saved, total: 8 })));

    expect(service.diagnostics().lastSave?.frames).toBe(3);

    // Someone else changes a saved frame before the retry.
    const onFirstFrame = (frame: Frame) =>
      timestampToMicros(frame.frameTime!) === truncateToMicros(document.frames[0]!.logTimeNs);
    const theirs = wireFrame({
      instance: `${R}/instances/${OTHER_ID}`,
      frameTime: frameTimeOf(BigInt(document.frames[0]!.logTimeNs)),
      geometry: { case: "mask", value: { counts: SMALL_COUNTS } },
    });
    server.frames = [...server.frames.filter((frame) => !onFirstFrame(frame)), theirs];

    progress.length = 0;
    const result = await service.submit(request, (item) => progress.push(item));
    expect(server.frames.filter(onFirstFrame)).toEqual([theirs]);
    expect(sentFrames()).toEqual([
      [0, 1, 2],
      [3, 4, 5],
      [6, 7],
    ]);
    expect(progress).toEqual([3, 6, 8].map((saved) => ({ saved, total: 8 })));
    expect(Object.keys(result.document.annotations)).toHaveLength(8);

    // Another submission of the same frames starts over.
    await service.submit({ ...request, id: uuidv4() });
    expect(server.saves.flatMap((save) => save.frames)).toHaveLength(16);
  });

  it("deletes nothing until every frame is saved", async () => {
    const { server, service, document } = await setupFrames(4);
    const instanceId = uuidv4();
    const deleted = `deleteInstance:${R}/instances/${OTHER_ID}`;
    const request = {
      id: uuidv4(),
      message: "",
      operations: [
        createInstances([instanceId]),
        {
          id: uuidv4(),
          labelKey: "opLabelDeleteInstance" as const,
          patch: { instances: { [OTHER_ID]: undefined } },
        },
        ...document.frames.map((frame) => maskOperation(frame.id, instanceId, LARGE_COUNTS)),
      ],
    };
    server.failSaveAfter = { saves: 1, error: new ConnectError("busy", Code.Unavailable) };
    await expect(service.submit(request)).rejects.toMatchObject({ rpcCode: "UNAVAILABLE" });
    expect(server.calls).not.toContain(deleted);

    // All frames are saved now, but the delete fails: the next retry only deletes.
    server.deleteInstanceError = new ConnectError("busy", Code.Unavailable);
    await expect(service.submit(request)).rejects.toMatchObject({ rpcCode: "UNAVAILABLE" });
    expect(server.saves).toHaveLength(2);
    server.deleteInstanceError = undefined;
    await service.submit(request);
    expect(server.saves).toHaveLength(2);
    expect(server.calls.at(-1)).toBe(deleted);
  });

  it("reads the timelines of cameras a failed submission already saved, so they do not stay unknown", async () => {
    const { server, service, document } = await setupFrames(4);
    const instanceId = uuidv4();
    const request = {
      id: uuidv4(),
      message: "",
      operations: [
        createInstances([instanceId]),
        ...document.frames.map((frame) => maskOperation(frame.id, instanceId, LARGE_COUNTS)),
      ],
    };
    expect(service.timelineStateFor(["video"])).toEqual({ pending: false });
    server.failSaveAfter = { saves: 1, error: new ConnectError("busy", Code.Unavailable) };
    await expect(service.submit(request)).rejects.toMatchObject({ rpcCode: "UNAVAILABLE" });
    // One request went through before the failure, which dropped the camera's timeline read.
    expect(server.saves).toHaveLength(1);
    for (let i = 0; i < 20 && service.timelineStateFor(["video"]).pending; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(service.timelineStateFor(["video"])).toEqual({ pending: false });
  });

  const deleteInstances = (ids: string[]): StagedOperation => ({
    id: uuidv4(),
    labelKey: "opLabelDeleteInstance",
    patch: { instances: Object.fromEntries(ids.map((id) => [id, undefined])) },
  });

  /** `ids` as instances on the server, each with `counts` on every frame. */
  function seedInstances(
    server: Server,
    document: SegmentationDocument,
    ids: string[],
    counts: string,
  ) {
    for (const id of ids) {
      const name = `${R}/instances/${id}`;
      server.instances.set(name, { name, class: `${R}/classes/${CLASS_ID}`, displayName: id });
      for (const frame of document.frames) {
        server.frames.push(
          wireFrame({
            instance: name,
            frameTime: frameTimeOf(BigInt(frame.logTimeNs)),
            geometry: { case: "mask", value: { counts } },
          }),
        );
      }
    }
  }
  const instancesIn = (save: SaveAnnotationRequest) =>
    save.frames.map((frame) => frame.annotations.map((item) => item.instance.split("/").pop()));

  it("does not let the instances it deletes make a frame too large", async () => {
    const { server, service, document, sentFrames } = await setupFrames(2);
    const [kept, first, second, added] = Array.from({ length: 4 }, () => uuidv4()) as [
      string,
      string,
      string,
      string,
    ];
    seedInstances(server, document, [kept, first, second], LARGE_COUNTS);
    // The second frame has room for what is deleted; the first does not.
    server.frames = server.frames.filter(
      (frame) =>
        !frame.instance.endsWith(second) ||
        timestampToMicros(frame.frameTime!) === truncateToMicros(document.frames[0]!.logTimeNs),
    );
    await service.loadDocument();
    const result = await service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        createInstances([added]),
        deleteInstances([first, second]),
        ...document.frames.map((frame) => maskOperation(frame.id, added, LARGE_COUNTS)),
      ],
    });
    expect(sentFrames()).toEqual([[1], [0]]);
    expect(instancesIn(server.saves[0]!)[0]).toHaveLength(3);
    expect(instancesIn(server.saves[0]!)[0]).toContain(first);
    expect(instancesIn(server.saves[1]!)[0]!.sort()).toEqual([kept, added].sort());
    expect(toBinary(SaveAnnotationRequestSchema, server.saves[1]!).byteLength).toBeLessThan(
      1000 * 1024,
    );
    expect(Object.keys(result.document.annotations)).toHaveLength(4);
  });

  it("saves when someone else already deleted an instance it deletes", async () => {
    const { server, service, document } = await setupFrames(8);
    const [gone, present, added] = Array.from({ length: 3 }, () => uuidv4()) as [
      string,
      string,
      string,
    ];
    seedInstances(server, document, [gone, present], SMALL_COUNTS);
    await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    server.instances.delete(`${R}/instances/${gone}`);
    server.frames = server.frames.filter((frame) => !frame.instance.endsWith(gone));
    const result = await service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        createInstances([added]),
        deleteInstances([gone, present]),
        ...document.frames.map((frame) => maskOperation(frame.id, added, LARGE_COUNTS)),
      ],
    });
    // Refused once; the requests after it leave the missing instance out from the start.
    expect(server.calls.filter((call) => call.startsWith("saveAnnotation"))).toEqual([
      "saveAnnotation:NOT_FOUND",
      "saveAnnotation",
      "saveAnnotation",
      "saveAnnotation",
    ]);
    // The other one is still there, so it stays on the frames until its own delete.
    for (const save of server.saves) {
      for (const instances of instancesIn(save)) {
        expect(instances.sort()).toEqual([present, added].sort());
      }
    }
    expect(server.frames.map((frame) => frame.instance.split("/").pop())).toEqual(
      document.frames.map(() => added),
    );
    expect(Object.keys(result.document.annotations)).toHaveLength(8);
  });

  it("still fails when an instance it keeps was deleted by someone else", async () => {
    const { server, service, document } = await setupFrames(1);
    const [kept, removed] = [uuidv4(), uuidv4()];
    seedInstances(server, document, [kept, removed], SMALL_COUNTS);
    await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    server.instances.delete(`${R}/instances/${kept}`);
    await expect(
      service.submit({
        id: uuidv4(),
        message: "",
        operations: [
          deleteInstances([removed]),
          maskOperation(document.frames[0]!.id, OTHER_ID, SMALL_COUNTS),
        ],
      }),
    ).rejects.toMatchObject({ rpcCode: "NOT_FOUND" });
    expect(server.calls).toEqual(["saveAnnotation:NOT_FOUND"]);
  });

  it("forgets a deleted instance's observations when a later delete needed a retry", async () => {
    const { server, service, document } = await setupFrames(2);
    const instanceId = uuidv4();
    seedInstances(server, document, [instanceId], SMALL_COUNTS);
    const emptyClass = uuidv4();
    const name = `${R}/classes/${emptyClass}`;
    server.classes.set(name, { name, displayName: "empty", color: "#123456" });
    await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    const request = {
      id: uuidv4(),
      message: "",
      operations: [
        deleteInstances([instanceId]),
        {
          id: uuidv4(),
          labelKey: "opLabelDeleteClass" as const,
          patch: { classes: { [emptyClass]: undefined } },
        },
      ],
    };
    server.deleteClassError = new ConnectError("busy", Code.Unavailable);
    await expect(service.submit(request)).rejects.toMatchObject({ rpcCode: "UNAVAILABLE" });
    expect(server.calls).toEqual([`deleteInstance:${R}/instances/${instanceId}`]);

    server.deleteClassError = undefined;
    const { document: saved } = await service.submit(request);
    expect(saved.instances.map((item) => item.id)).not.toContain(instanceId);
    expect(saved.annotations).toEqual({});
    expect(saved.annotationSummaries).toEqual({});
  });

  it("keeps an instance to delete on the saved frames until it is deleted", async () => {
    const { server, service, document } = await setupFrames(4);
    const theirs = document.frames.map((frame) =>
      wireFrame({
        instance: `${R}/instances/${OTHER_ID}`,
        frameTime: frameTimeOf(BigInt(frame.logTimeNs)),
        occluded: true,
        geometry: { case: "mask", value: { counts: SMALL_COUNTS } },
      }),
    );
    server.frames = [...theirs];
    const store = createSegmentationStore(service);
    await store.getState().initialize();
    const instanceId = uuidv4();
    const operations: StagedOperation[] = [
      createInstances([instanceId]),
      {
        id: uuidv4(),
        labelKey: "opLabelDeleteInstance",
        patch: { instances: { [OTHER_ID]: undefined } },
      },
      ...document.frames.map((frame) => maskOperation(frame.id, instanceId, LARGE_COUNTS)),
    ];
    const ofOther = () => server.frames.filter((frame) => frame.instance.endsWith(OTHER_ID));
    const shown = (id: string) =>
      document.frames.map(
        (frame) => frameInstanceKey(frame.id, id) in store.getState().document!.annotations,
      );

    store.setState({ stagedOperations: operations });
    server.failSaveAfter = { saves: 1, error: new ConnectError("busy", Code.Unavailable) };
    const failed = store.getState().submit()!;
    await store.getState().waitForSubmissions();
    expect(server.saves).toHaveLength(1);
    expect(ofOther()).toHaveLength(4);
    expect(ofOther()).toEqual(expect.arrayContaining(theirs));
    // The editor still shows it deleted while the batch waits.
    expect(shown(OTHER_ID)).toEqual([false, false, false, false]);

    store.getState().discardSubmission(failed);
    await store.getState().waitForSubmissions();
    expect(shown(OTHER_ID)).toEqual([true, true, true, true]);
    expect(shown(instanceId)).toEqual([true, true, true, false]);

    // Run to the end, the same edit does delete it, here and on the server.
    store.setState({ stagedOperations: operations });
    store.getState().submit();
    await store.getState().waitForSubmissions();
    expect(store.getState().submissionQueue.at(-1)?.status).toBe("succeeded");
    expect(ofOther()).toEqual([]);
    expect(shown(OTHER_ID)).toEqual([false, false, false, false]);
    expect(shown(instanceId)).toEqual([true, true, true, true]);
    store.getState().dispose();
  });

  it("saves edits made behind a partly saved batch after its retry", async () => {
    const { server, service, document, sentFrames } = await setupFrames(4);
    const store = createSegmentationStore(service);
    await store.getState().initialize();
    const countsOf = (frame: number) =>
      maskOf(
        store.getState().document!.annotations[
          frameInstanceKey(document.frames[frame]!.id, OTHER_ID)
        ],
      )?.counts;
    const stageMask = (frame: number, counts: string) => {
      store.setState({
        stagedOperations: [
          ...store.getState().stagedOperations,
          maskOperation(document.frames[frame]!.id, OTHER_ID, counts),
        ],
      });
    };
    for (const frame of [0, 1, 2, 3]) {
      stageMask(frame, LARGE_COUNTS);
    }
    server.failSaveAfter = { saves: 1, error: new ConnectError("busy", Code.Unavailable) };
    const failed = store.getState().submit()!;
    await store.getState().waitForSubmissions();

    // A queued edit of a frame that was saved, then one of the unsaved frame during the retry.
    stageMask(0, SMALL_COUNTS);
    store.getState().submit();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      server.beforeNextSave = async () => {
        resolve();
        await held;
      };
    });
    store.getState().retrySubmission(failed);
    await started;
    const later = encodeCounts([2000, 10, 640 * 480 - 2010]);
    stageMask(3, later);
    release();
    await store.getState().waitForSubmissions();

    expect(store.getState().submissionQueue.map((batch) => batch.status)).toEqual([
      "succeeded",
      "succeeded",
    ]);
    expect(sentFrames()).toEqual([[0, 1, 2], [3], [0]]);
    expect(countsOf(0)).toBe(SMALL_COUNTS);
    expect(countsOf(1)).toBe(LARGE_COUNTS);
    expect(store.getState().stagedOperations).toHaveLength(1);
    store.getState().submit();
    await store.getState().waitForSubmissions();
    expect(sentFrames().at(-1)).toEqual([3]);
    expect(countsOf(3)).toBe(later);
    store.getState().dispose();
  });

  it("recognizes a bare HTTP 413 from the gRPC-Web transport", async () => {
    const client = createClient(
      AnnotationService,
      createGrpcWebTransport({
        baseUrl: "http://localhost",
        fetch: async () => await Promise.resolve(new Response(undefined, { status: 413 })),
      }),
    );
    const service = createSegmentationServiceForClient({
      client,
      recordName: R,
      startNs: START_NS,
      document: sourceDocument(),
    });
    await expect(service.loadDocument()).rejects.toMatchObject({ rpcCode: "PAYLOAD_TOO_LARGE" });
  });

  it("shows the saved frames on the failed batch, and discarding keeps them", async () => {
    const { server, service, document } = await setupFrames(4);
    const store = createSegmentationStore(service);
    await store.getState().initialize();
    const draft = (frame: number) => frameInstanceKey(document.frames[frame]!.id, OTHER_ID);
    store.setState({
      stagedOperations: document.frames.map((frame) =>
        maskOperation(frame.id, OTHER_ID, LARGE_COUNTS),
      ),
    });
    server.failSaveAfter = { saves: 1, error: new ConnectError("HTTP 413", Code.Unknown) };
    const id = store.getState().submit()!;
    await store.getState().waitForSubmissions();
    expect(store.getState().submissionQueue).toMatchObject([
      { id, status: "failed", frameProgress: { saved: 3, total: 4 } },
    ]);
    expect(store.getState().error).toContain("too large");

    store.getState().discardSubmission(id);
    await store.getState().waitForSubmissions();
    const { annotations } = store.getState().document!;
    expect([0, 1, 2, 3].map((frame) => draft(frame) in annotations)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    store.getState().dispose();
  });
});

describe("live annotation service edge cases", () => {
  it("immediately invalidates old-sized masks and classifies them on the next read", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    const frame = document.frames[0]!;
    server.frames.push(
      wireFrame({
        instance: `${R}/instances/${OTHER_ID}`,
        frameTime: frameTimeOf(LOG_TIMES[0]!),
        geometry: { case: "mask", value: { counts: encodeCounts([0, 10, 640 * 480 - 10]) } },
      }),
    );
    const runtime = createSegmentationRuntime(service, document);
    await runtime.initialize();
    const key = frameInstanceKey(frame.id, OTHER_ID);
    expect(maskOf(runtime.store.getState().document!.annotations[key])?.width).toBe(640);
    const read = jest.spyOn(service, "loadFrameWindow");
    const retry = jest.spyOn(runtime.store.getState(), "retryCurrentFrameWindow");
    const video = document.videos[0]!;
    runtime.registerSource({ videos: [video], frames: [] });
    expect(read).not.toHaveBeenCalled();

    let release!: () => void;
    server.holdNextListFrames = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.registerSource({ videos: [{ ...video, width: 1280, height: 960 }], frames: [] });
    try {
      expect(runtime.store.getState().currentFrameId).toBe(frame.id);
      expect(runtime.store.getState().isFrameReady(frame.id)).toBe(false);
      expect(runtime.store.getState().document!.annotations[key]).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
    await retry.mock.results[0]!.value;
    expect(runtime.store.getState().isFrameReady(frame.id)).toBe(true);
    expect(runtime.store.getState().document!.unreadableObservations?.[key]).toBeDefined();
    runtime.dispose();
  });

  it("reads only frames registered after their win, and keeps what it already loaded", async () => {
    const full = sourceDocument();
    // The camera has listed its first two frames; the others register as they decode.
    const { server, service } = setup({ ...full, frames: full.frames.slice(0, 2) });
    seedServer(server);
    for (const ns of LOG_TIMES) {
      server.frames.push(
        wireFrame({
          instance: `${R}/instances/${OTHER_ID}`,
          frameTime: frameTimeOf(ns),
          geometry: { case: "mask", value: { counts: encodeCounts([1000, 10, 640 * 480 - 1010]) } },
        }),
      );
    }
    server.frames = server.frames.filter((frame) => frame.geometry.case === "mask");
    const runtime = createSegmentationRuntime(service, {
      ...full,
      frames: full.frames.slice(0, 2),
    });
    await runtime.initialize();
    const store = runtime.store;
    const keyOf = (index: number) => frameInstanceKey(full.frames[index]!.id, OTHER_ID);
    const initialReads = server.listFrames.length;
    const loaded = store.getState().document!.annotations[keyOf(0)];
    expect(loaded).toBeDefined();

    for (const index of [2, 3]) {
      const frame = full.frames[index]!;
      runtime.registerSource({ videos: [], frames: [frame] });
      store.getState().setCurrentFrame(frame.id);
      await store.getState().waitForSubmissions();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(store.getState().isFrameReady(frame.id)).toBe(true);
      // One read of just the new frame, not the whole ten-second window again.
      expect(server.listFrames).toHaveLength(initialReads + index - 1);
      const request = server.listFrames.at(-1)!;
      expect(timestampToMicros(request.startTime!)).toBe(truncateToMicros(LOG_TIMES[index]!));
      expect(timestampToMicros(request.endTime!)).toBe(truncateToMicros(LOG_TIMES[index]!) + 1n);
      expect(maskOf(store.getState().document!.annotations[keyOf(index)])).toBeDefined();
    }
    // Frames read before keep what was read, by identity.
    expect(store.getState().document!.annotations[keyOf(0)]).toBe(loaded);
    expect(store.getState().isFrameReady(full.frames[1]!.id)).toBe(true);
    // A window with nothing loaded is still read whole.
    store.getState().invalidateVideoGeometry(new Set(["video"]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const [whole] = server.listFrames.slice(initialReads + 2);
    expect(timestampToMicros(whole!.endTime!) - timestampToMicros(whole!.startTime!)).toBe(
      10_000_000n,
    );
    runtime.dispose();
  });

  it("records a malformed mask as unreadable without failing the window", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    server.frames.push(
      wireFrame({
        instance: `${R}/instances/${OTHER_ID}`,
        frameTime: frameTimeOf(LOG_TIMES[2]!),
        geometry: { case: "mask", value: { counts: "not rle \u0001" } },
      }),
    );
    await service.loadDocument();
    const frameWindow = await service.loadFrameWindow("video", 0, 5);
    expect(
      frameWindow.unreadable?.[frameInstanceKey(document.frames[2]!.id, OTHER_ID)],
    ).toBeDefined();
    expect(
      frameWindow.annotations[frameInstanceKey(document.frames[1]!.id, OTHER_ID)],
    ).toBeDefined();
  });

  it("classifies an acknowledged snapshot at the newly loaded frame size", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    const frameId = document.frames[1]!.id;
    const key = frameInstanceKey(frameId, OTHER_ID);
    const video = document.videos[0]!;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const saving = new Promise<void>((resolve) => {
      server.beforeNextSave = async () => {
        resolve();
        await hold;
      };
    });
    const submission = service.submit({
      id: uuidv4(),
      message: "",
      operations: [
        {
          id: uuidv4(),
          labelKey: "opLabelEditPolygon",
          patch: {
            annotations: {
              [key]: {
                frameId,
                instanceId: OTHER_ID,
                kind: "mask",
                mask: { counts: encodeCounts([0, 10, 640 * 480 - 10]), width: 640, height: 480 },
              },
            },
          },
        },
      ],
    });
    await saving;
    try {
      service.updateSourceMetadata?.({
        videos: [{ ...video, width: 1280, height: 960 }],
        frames: [],
      });
      service.releaseFrames?.(new Set([frameId]));
      await service.loadFrameWindow("video", 0, 5);
    } finally {
      release();
    }
    const saved = (await submission).document;
    expect(saved.annotations[key]).toBeUndefined();
    expect(saved.unreadableObservations?.[key]).toBeDefined();
  });

  it("does not carry a deleted observation's occlusion to a redrawn one", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await service.loadDocument();
    await service.loadFrameWindow("video", 0, 5);
    const frameId = document.frames[1]!.id;
    const key = frameInstanceKey(frameId, OTHER_ID);
    const edit = async (annotation: StagedOperation["patch"]["annotations"]) =>
      await service.submit({
        id: uuidv4(),
        message: "",
        operations: [
          { id: uuidv4(), labelKey: "opLabelEditPolygon", patch: { annotations: annotation } },
        ],
      });
    await edit({ [key]: undefined });
    await edit({
      [key]: {
        frameId,
        instanceId: OTHER_ID,
        kind: "polygons",
        polygons: [
          {
            id: "p1",
            points: [
              { x: 0.5, y: 0.5 },
              { x: 0.75, y: 0.5 },
              { x: 0.75, y: 0.75 },
            ],
          },
        ],
      },
    });
    expect(server.saves[1]!.frames[0]!.annotations[0]!.occluded).toBe(false);
  });

  it("passes a canceled quick annotation through as a cancellation", async () => {
    const globals = ["createImageBitmap", "OffscreenCanvas", "fetch"] as const;
    const saved = globals.map((name) => Reflect.get(globalThis, name));
    Object.assign(globalThis, {
      createImageBitmap: jest.fn(async () => ({ width: 640, height: 480, close: () => undefined })),
      OffscreenCanvas: class {
        public getContext() {
          return { drawImage: () => undefined };
        }
        public async convertToBlob() {
          return { arrayBuffer: async () => new TextEncoder().encode("jpeg").buffer };
        }
      },
      fetch: jest.fn(async () => ({ blob: async () => new Blob(["frame"]) })),
    });
    try {
      const { client, server, service } = setup();
      const request = {
        topic: TOPIC,
        logTimeNs: LOG_TIMES[0]!.toString(),
        width: 640,
        height: 480,
        imageUrl: "blob:frame",
        points: [{ x: 0.5, y: 0.5, positive: true }],
      };
      const canceled = new ConnectError("replaced", Code.Canceled);
      jest.spyOn(client, "segmentFrame").mockRejectedValueOnce(canceled);
      await expect(service.segmentFrame!(request)).rejects.toBe(canceled);
      server.segmentFrameError = new ConnectError("down", Code.Unavailable);
      await expect(service.segmentFrame!(request)).rejects.toMatchObject({
        rpcCode: "UNAVAILABLE",
      });
    } finally {
      globals.forEach((name, index) => Reflect.set(globalThis, name, saved[index]));
    }
  });
});

describe("registering windows into a long recording", () => {
  const CAMERAS = 3;
  const INSTANCE = `${R}/instances/${OTHER_ID}`;
  const videos = Array.from({ length: CAMERAS }, (_, camera) => ({
    id: `cam${camera}`,
    recordId: "source-key",
    name: `/cam/${camera}`,
    topic: camera === 0 ? TOPIC : `/cam/${camera}`,
    width: 640,
    height: 480,
    durationSec: 700,
    fps: 30,
    sizeBytes: 0,
    mediaUrl: "",
  }));
  const frameOf = (camera: number, at: number) => {
    const ns = START_NS + (BigInt(at) * 1_000_000_000n) / 30n + BigInt(camera) * 1000n;
    return {
      id: `cam${camera}:${ns}`,
      videoId: `cam${camera}`,
      index: at,
      timestampSec: Number(ns - START_NS) / 1e9,
      logTimeNs: ns.toString(),
      imageUrl: "",
    };
  };
  const windowOf = (camera: number, win: number) =>
    Array.from({ length: 300 }, (_, k) => frameOf(camera, win * 300 + k));
  async function liveRuntime(frames: SegmentationDocument["frames"]) {
    const doc: SegmentationDocument = { ...sourceDocument(), videos, frames };
    const { server, service } = setup(doc);
    server.classes.set(`${R}/classes/${CLASS_ID}`, {
      name: `${R}/classes/${CLASS_ID}`,
      displayName: "class",
      color: "#ffffff",
    });
    server.instances.set(INSTANCE, {
      name: INSTANCE,
      class: `${R}/classes/${CLASS_ID}`,
      displayName: "instance",
    });
    for (const camera of videos) {
      // Presence over the first five minutes, and a short run later on.
      server.rawRanges.push(
        {
          instance: INSTANCE,
          topic: camera.topic,
          startTime: frameTimeOf(START_NS),
          endTime: frameTimeOf(START_NS + 300_000_000_000n),
        },
        {
          instance: INSTANCE,
          topic: camera.topic,
          startTime: frameTimeOf(START_NS + 400_000_000_000n),
          endTime: frameTimeOf(START_NS + 410_000_000_000n),
        },
      );
    }
    const runtime = createSegmentationRuntime(service, doc);
    await runtime.initialize();
    return runtime;
  }
  const settle = async () => {
    // Timeline presence of a burst of registrations is published together.
    await new Promise((resolve) => setTimeout(resolve, 80));
  };

  it("ends with the frames and summaries a whole-table merge gives, keeping edits and selection", async () => {
    const order: Array<[number, number]> = [];
    for (let win = 0; win < 14; win++) {
      for (let camera = 0; camera < CAMERAS; camera++) {
        order.push([camera, win]);
      }
    }
    // A seek back fills an earlier window last.
    order.push([1, 40], [0, 41], [2, 39]);
    const all = order.flatMap(([camera, win]) => windowOf(camera, win));
    const runtime = await liveRuntime([frameOf(0, 0)]);
    const store = runtime.store;
    const current = store.getState().currentFrameId;
    store.getState().addClass("staged before playback");
    const staged = store.getState().stagedOperations;
    for (const [camera, win] of order) {
      runtime.registerSource({ videos: [], frames: windowOf(camera, win) });
    }
    await settle();
    const doc = store.getState().document!;
    // The whole-table merge of the same frames.
    const merged = mergeSourceMetadata(
      { ...sourceDocument(), videos, frames: [frameOf(0, 0)] },
      { videos: [], frames: all },
    );
    expect(doc.frames).toEqual(merged.frames);
    // The adapter's whole-table rebuild, without naming what was added, gives the same summaries.
    const summaries = doc.annotationSummaries;
    runtime.service.updateSourceMetadata!({ videos: doc.videos, frames: [...doc.frames] });
    runtime.registerSource({ videos: [], frames: [frameOf(2, 20_000)] });
    await settle();
    const rebuilt = store.getState().document!.annotationSummaries;
    const newest = frameInstanceKey(frameOf(2, 20_000).id, OTHER_ID);
    expect(Object.keys(summaries).length).toBeGreaterThan(12_000);
    expect({ ...rebuilt, [newest]: undefined }).toEqual({ ...summaries, [newest]: undefined });
    // Past five minutes, only the later run (400–410 s) has presence.
    expect(summaries[frameInstanceKey(frameOf(0, 41 * 300 + 10).id, OTHER_ID)]).toBeUndefined();
    expect(summaries[frameInstanceKey(frameOf(1, 40 * 300 + 10).id, OTHER_ID)]).toBeDefined();
    expect(summaries[frameInstanceKey(frameOf(1, 13 * 300 + 10).id, OTHER_ID)]).toEqual({
      polygonCount: 0,
      pointCount: 0,
      fromTimeline: true,
    });
    expect(store.getState().currentFrameId).toBe(current);
    expect(store.getState().stagedOperations).toBe(staged);
    runtime.dispose();
  });

  it("costs one win, not the recording, to register a window after ten minutes", async () => {
    const runtime = await liveRuntime([frameOf(0, 0)]);
    for (let win = 0; win < 60; win++) {
      for (let camera = 0; camera < CAMERAS; camera++) {
        runtime.registerSource({ videos: [], frames: windowOf(camera, win) });
      }
    }
    await settle();
    expect(runtime.store.getState().document!.frames).toHaveLength(54_000);
    const compare = jest.spyOn(String.prototype, "localeCompare");
    let sorted = 0;
    const realSort = Array.prototype.sort;
    // eslint-disable-next-line no-extend-native
    Array.prototype.sort = function (
      this: unknown[],
      compareFn?: (a: unknown, b: unknown) => number,
    ) {
      sorted += this.length;
      return realSort.call(this, compareFn);
    };
    try {
      for (let camera = 0; camera < CAMERAS; camera++) {
        runtime.registerSource({ videos: [], frames: windowOf(camera, 60) });
      }
      await settle();
    } finally {
      // eslint-disable-next-line no-extend-native
      Array.prototype.sort = realSort;
      compare.mockRestore();
    }
    const doc = runtime.store.getState().document!;
    expect(doc.frames).toHaveLength(54_900);
    // Each window's 300 frames, sorted a few times; the whole table would be 54,900 per sort.
    expect(sorted).toBeLessThan(10_000);
    expect(compare.mock.calls.length).toBeLessThan(20_000);
    runtime.dispose();
  });
});

describe("first masks of a window", () => {
  async function waitUntil(condition: () => boolean): Promise<void> {
    for (let turn = 0; turn < 500 && !condition(); turn++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(condition()).toBe(true);
  }
  const annotated = (frameWindow: { annotations: Record<string, unknown> }) =>
    Object.keys(frameWindow.annotations).sort();

  it("shows a window's masks while the timeline is still being read", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    let release!: () => void;
    server.holdNextTimeline = new Promise((resolve) => {
      release = resolve;
    });
    // The catalog does not wait for the timeline.
    await service.loadDocument();
    expect(service.timelineStateFor(["video"])).toEqual({ pending: true });
    // Not known to be empty, so the window is read.
    expect(await service.previewWindowMayHaveAnnotations!("video", 0, 5)).toBe(true);
    const frameWindow = await service.loadFrameWindow("video", 0, 5);
    expect(annotated(frameWindow)).toEqual([frameInstanceKey(document.frames[1]!.id, OTHER_ID)]);
    release();
    await waitUntil(() => !service.timelineStateFor(["video"]).pending);
  });

  it("expects masks on a camera once an early listing returns one, before its frames load", async () => {
    const { server, service } = setup(sourceDocument([]));
    seedServer(server);
    server.frames.push(
      wireFrame({
        instance: `${R}/instances/${OTHER_ID}`,
        frameTime: frameTimeOf(LOG_TIMES[2]!),
        geometry: { case: "mask", value: { counts: "0" } },
      }),
    );
    await loadWithTimeline(service);
    const published = jest.fn();
    service.subscribeTimeline(published);
    expect(service.expectsMasks(TOPIC)).toBe(false);
    void service.prefetchWindowWires!("video", 0, 5);
    await waitUntil(() => service.expectsMasks(TOPIC));
    expect(published).toHaveBeenCalled();
    expect(service.expectsMasks("/other/topic")).toBe(false);
  });

  it("does not expect masks on a camera whose listing has polygons only", async () => {
    const { server, service } = setup(sourceDocument([]));
    seedServer(server);
    await loadWithTimeline(service);
    void service.prefetchWindowWires!("video", 0, 5);
    await waitUntil(() => server.listFrames.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(service.expectsMasks(TOPIC)).toBe(false);
    // Nor once the window is read.
    const registered = sourceDocument();
    service.updateSourceMetadata!({ videos: registered.videos, frames: registered.frames });
    await service.loadFrameWindow("video", 0, 5);
    expect(service.expectsMasks(TOPIC)).toBe(false);
  });

  it("matches a listing that returned before the window's frames were registered", async () => {
    const { server, service } = setup(sourceDocument([]));
    seedServer(server);
    await loadWithTimeline(service);
    void service.prefetchWindowWires!("video", 0, 5);
    await waitUntil(() => server.listFrames.length === 1);
    // Let the listing's answer land before any frame of the window is known.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const registered = sourceDocument();
    service.updateSourceMetadata!({ videos: registered.videos, frames: registered.frames });
    const frameWindow = await service.loadFrameWindow("video", 0, 5);
    // Matched now, by exact frame time: one observation, on its own frame.
    expect(annotated(frameWindow)).toEqual([frameInstanceKey(registered.frames[1]!.id, OTHER_ID)]);
    expect(server.listFrames).toHaveLength(1);
  });

  it("matches a listing that returns after the window's frames were registered", async () => {
    const { server, service } = setup(sourceDocument([]));
    seedServer(server);
    await loadWithTimeline(service);
    let release!: () => void;
    server.holdNextListFrames = new Promise((resolve) => {
      release = resolve;
    });
    void service.prefetchWindowWires!("video", 0, 5);
    await waitUntil(() => server.listFrames.length === 1);
    const registered = sourceDocument();
    service.updateSourceMetadata!({ videos: registered.videos, frames: registered.frames });
    const pending = service.loadFrameWindow("video", 0, 5);
    release();
    const frameWindow = await pending;
    expect(annotated(frameWindow)).toEqual([frameInstanceKey(registered.frames[1]!.id, OTHER_ID)]);
    expect(server.listFrames).toHaveLength(1);
  });

  it("never moves an early-listed observation to a neighbouring frame", async () => {
    const { server, service } = setup(sourceDocument([]));
    seedServer(server);
    await loadWithTimeline(service);
    void service.prefetchWindowWires!("video", 0, 5);
    await waitUntil(() => server.listFrames.length === 1);
    // Every frame but the observation's own is registered.
    const registered = sourceDocument();
    const others = registered.frames.filter((_, index) => index !== 1);
    service.updateSourceMetadata!({ videos: registered.videos, frames: others });
    const before = service.diagnostics().unregisteredObservations;
    const frameWindow = await service.loadFrameWindow("video", 0, 5);
    expect(annotated(frameWindow)).toEqual([]);
    expect(service.diagnostics().unregisteredObservations).toBe(before + 1);
  });

  it("lists again when the early listing was dropped by its caller", async () => {
    const { server, service, document } = setup();
    seedServer(server);
    await loadWithTimeline(service);
    const controller = new AbortController();
    void service.prefetchWindowWires!("video", 0, 5, controller.signal);
    controller.abort();
    const frameWindow = await service.loadFrameWindow("video", 0, 5);
    expect(annotated(frameWindow)).toEqual([frameInstanceKey(document.frames[1]!.id, OTHER_ID)]);
    expect(server.listFrames).toHaveLength(2);
  });

  it("reports whether an early window listing found observations, and drops stale prefetches on reload", async () => {
    const { server, service } = setup(sourceDocument([]));
    await loadWithTimeline(service);
    // Empty window resolves false so preview frame-time reads can stop early.
    await expect(service.prefetchWindowWires!("video", 0, 5)).resolves.toBe(false);
    // Reload drops stale unclaimed wire prefetches.
    seedServer(server);
    await loadWithTimeline(service);
    await expect(service.prefetchWindowWires!("video", 0, 5)).resolves.toBe(true);
    expect(server.listFrames).toHaveLength(2);
    service.dispose!();
  });
});
