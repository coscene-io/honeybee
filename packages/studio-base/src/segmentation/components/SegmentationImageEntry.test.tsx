/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";

import { fromNanoSec, toNanoSec } from "@foxglove/rostime";
import type { Progress, SubscribeMessageRange } from "@foxglove/studio-base/players/types";

import { reloadWithSearch } from "../reloadWithSearch";
import type { SegmentationService } from "../service";
import { SegmentationImageEntry } from "./SegmentationImageEntry";
import { enterSegmentation, recordEntryActions } from "../testing/entryActions";
import {
  render,
  testHost,
  createTestBridge,
  installSegmentationTestHost,
  testSources,
  type TestImage,
} from "../testing/host";
import { createMockSegmentationService, setMockControls } from "../testing/mockService";
import { focusedImageUrl, focusedSurface } from "../testing/session";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

jest.mock("../reloadWithSearch", () => ({ reloadWithSearch: jest.fn() }));

installSegmentationTestHost();

const selectItem = jest.fn();
const maximize = jest.fn();
let mockUserId = "fixture-user";
let mockFile:
  { dataAssetName: string; name: string; filename: string; sizeBytes: bigint } | undefined;
const pipeline = {
  playerState: {
    playerId: "image-player",
    name: "Remote camera",
    urlState: { sourceId: "remote-mp4", parameters: { url: "fixture.mp4" } },
    progress: { messageCache: { blocks: [], startTime: { sec: 0, nsec: 0 } } } as Progress,
    activeData: {
      startTime: fromNanoSec(0n),
      endTime: fromNanoSec(1_000_000_000n),
      currentTime: fromNanoSec(99_999_999n),
      lastSeekTime: 0,
      isPlaying: false,
      messages: [],
    },
  },
  pausePlayback: jest.fn(),
  seekPlayback: jest.fn(),
  subscribeMessageRange: undefined as SubscribeMessageRange | undefined,
};
const getPipeline = () => pipeline;
const mockSubscribePipeline = () => () => {};
jest.mock("@foxglove/studio-base/components/MessagePipeline", () => ({
  useMessagePipeline: (selector: (state: typeof pipeline) => unknown) => selector(pipeline),
  useMessagePipelineGetter: () => getPipeline,
  useMessagePipelineSubscribe: () => mockSubscribePipeline,
}));
jest.mock("@foxglove/studio-base/context/CoSceneCurrentUserContext", () => ({
  useCurrentUser: (selector: (store: { user?: { userId: string } }) => unknown) =>
    selector({ user: mockUserId ? { userId: mockUserId } : undefined }),
}));
// Every fixture source counts as a cloud record; sessions use the in-memory mock service in place of the live one.
jest.mock("@foxglove/studio-base/segmentation/recordName", () => ({
  isSegmentationRecordName: () => true,
}));
jest.mock("@foxglove/studio-base/segmentation/liveService", () => ({
  createLiveSegmentationService: ({ document }: { document: unknown }) =>
    jest
      .requireActual<typeof import("@foxglove/studio-base/segmentation/testing/mockService")>(
        "@foxglove/studio-base/segmentation/testing/mockService",
      )
      .createMockSegmentationService({
        document: document as never,
        controls: { delayMs: 500, streamDelayMs: 350 },
      }),
}));
jest.mock("@foxglove/studio-base/context/CoreDataContext", () => ({
  useCoreData: (
    selector: (store: { record: { value?: { name: string; title: string } } }) => unknown,
  ) =>
    selector({
      record: {
        value: mockFile ? { name: mockFile.dataAssetName, title: mockFile.filename } : undefined,
      },
    }),
}));
jest.mock("@foxglove/studio-base/context/Workspace/useWorkspaceActions", () => ({
  useWorkspaceActions: () => ({
    dialogActions: { keyboardShortcuts: { open: jest.fn() } },
    sidebarActions: { left: { selectItem } },
  }),
}));

let sequence = 0;
function fixture(frames: "recorded" | "none" = "recorded", service?: SegmentationService) {
  const containerRef = createRef<HTMLDivElement>();
  pipeline.playerState.urlState.parameters.url = `fixture-${++sequence}.mp4`;
  // Three recorded frames with uneven gaps; message times identify each frame.
  const recordedTimes = frames === "recorded" ? [0n, 300_000_000n, 900_000_000n] : [];
  pipeline.playerState.activeData.messages = recordedTimes.map((ns) => {
    const time = fromNanoSec(ns);
    return { topic: "/camera", receiveTime: time, message: { timestamp: time } };
  }) as never;
  let image: TestImage = {
    imageUrl: "data:image/png;base64,first",
    topic: "/camera",
    timestamp: fromNanoSec(0n),
    receiveTime: fromNanoSec(0n),
    decodedIdentity: {},
  };
  const bridge = createTestBridge();
  const view = (topic = "/camera") => (
    <div ref={containerRef}>
      <canvas width={8} height={4} />
      <SegmentationImageEntry
        service={service}
        onActionsChange={recordEntryActions}
        containerRef={containerRef}
        bridge={bridge}
        topic={topic}
        panelId="panel-1"
        onMaximize={maximize}
      />
    </div>
  );
  const result = render(view());
  const canvas = containerRef.current!.querySelector("canvas")!;
  const capture = jest.fn(() => image);
  bridge.publish(testSources({ image: capture }));
  return {
    ...result,
    view,
    canvas,
    capture,
    bridge,
    setImage: (time: bigint, changes?: Partial<TestImage>) => {
      image = {
        ...image,
        imageUrl: `data:image/png;base64,${time}`,
        timestamp: fromNanoSec(time),
        receiveTime: fromNanoSec(time),
        decodedIdentity: {},
        ...changes,
      };
    },
    event: () => {
      act(() => {
        bridge.notifyFrame();
      });
    },
  };
}
async function open(mode: "inline" | "maximize" = "inline") {
  act(() => {
    enterSegmentation(mode);
  });
  await waitFor(() => {
    expect(testHost().session.getState().open).toBe(true);
  });
  return testHost().session.getState().runtime!;
}
beforeEach(() => {
  mockUserId = "fixture-user";
  mockFile = undefined;
  pipeline.playerState.playerId = "image-player";
  pipeline.playerState.activeData.endTime = fromNanoSec(1_000_000_000n);
  pipeline.playerState.activeData.currentTime = fromNanoSec(99_999_999n);
  pipeline.playerState.activeData.lastSeekTime = 0;
  pipeline.playerState.activeData.isPlaying = false;
  pipeline.playerState.progress = { messageCache: { blocks: [], startTime: { sec: 0, nsec: 0 } } };
  pipeline.subscribeMessageRange = undefined;
  testHost().session.setState({
    runtime: undefined,
    open: false,
    panelId: undefined,
    sourceReady: true,
  });
  jest.clearAllMocks();
});

it("skips frame enumeration and geometry in empty preview windows and still opens the editor", async () => {
  mockFile = { dataAssetName: "source", name: "fixture", filename: "fixture", sizeBytes: 0n };
  const service = createMockSegmentationService({
    document: {
      record: { id: "source", name: "test" },
      videos: [],
      frames: [],
      classes: [],
      instances: [],
      annotations: {},
      annotationSummaries: {},
    },
    controls: { delayMs: 0 },
  });
  const check = jest.fn(async () => false);
  service.previewWindowMayHaveAnnotations = check;
  const geometry = jest.spyOn(service, "loadFrameWindow");
  const list = jest.fn<ReturnType<SubscribeMessageRange>, Parameters<SubscribeMessageRange>>(
    ({ onNewRangeIterator }) => {
      void onNewRangeIterator(
        (async function* () {
          yield [];
        })(),
      );
      return () => {};
    },
  );
  pipeline.subscribeMessageRange = list;
  pipeline.playerState.activeData.endTime = fromNanoSec(30_000_000_000n);
  const f = fixture("recorded", service);
  await waitFor(() => {
    expect(testHost().session.getState().previewRuntime).toBeDefined();
  });

  pipeline.playerState.activeData.currentTime = fromNanoSec(15_000_000_000n);
  f.rerender(f.view());
  await waitFor(() => {
    expect(check).toHaveBeenCalledWith(expect.any(String), 10, 20);
  });
  expect(list).not.toHaveBeenCalled();
  expect(geometry).not.toHaveBeenCalled();

  pipeline.playerState.activeData.currentTime = fromNanoSec(99_999_999n);
  f.rerender(f.view());
  const runtime = await open();
  await waitFor(() => {
    expect(runtime.store.getState().currentFrameId).toBeDefined();
  });
  expect(geometry).toHaveBeenCalled();
});

it("prefetches the next 10s preview window before playback crosses its boundary", async () => {
  mockFile = { dataAssetName: "source", name: "fixture", filename: "fixture", sizeBytes: 0n };
  const service = createMockSegmentationService({
    document: {
      record: { id: "source", name: "test" },
      videos: [],
      frames: [],
      classes: [],
      instances: [],
      annotations: {},
      annotationSummaries: {},
    },
    controls: { delayMs: 0, streamDelayMs: 0 },
  });
  const geometry = jest.spyOn(service, "loadFrameWindow");
  pipeline.subscribeMessageRange = ({ timeRange, onNewRangeIterator }) => {
    const startNs = timeRange?.start ? toNanoSec(timeRange.start) : 0n;
    const sampleNs = startNs + 500_000_000n;
    void onNewRangeIterator(
      (async function* () {
        yield [
          {
            topic: "/camera",
            schemaName: "sensor_msgs/CompressedImage",
            receiveTime: fromNanoSec(sampleNs),
            message: { timestamp: fromNanoSec(sampleNs) },
            sizeInBytes: 1,
          },
        ];
      })(),
    );
    return () => {};
  };
  pipeline.playerState.activeData.endTime = fromNanoSec(30_000_000_000n);
  pipeline.playerState.activeData.currentTime = fromNanoSec(2_000_000_000n);
  pipeline.playerState.activeData.isPlaying = true;
  const f = fixture("recorded", service);
  await waitFor(() => {
    expect(geometry).toHaveBeenCalledWith(expect.any(String), 0, 10, expect.anything());
  });
  geometry.mockClear();

  // At t=6s (within 5s of the 10s boundary) while playing, prefetch [10, 20] ahead of time.
  pipeline.playerState.activeData.currentTime = fromNanoSec(6_000_000_000n);
  f.rerender(f.view());
  await waitFor(() => {
    expect(geometry).toHaveBeenCalledWith(expect.any(String), 10, 20, expect.anything());
  });
});

function emptyPreviewService() {
  return createMockSegmentationService({
    document: {
      record: { id: "source", name: "test" },
      videos: [],
      frames: [],
      classes: [],
      instances: [],
      annotations: {},
      annotationSummaries: {},
    },
    controls: { delayMs: 0, streamDelayMs: 0 },
  });
}

/** A source whose frame-time reads wait until released, one sample per window. */
function heldFrameTimeReads() {
  const reads: { startSec: number; release: () => void }[] = [];
  const subscribe: SubscribeMessageRange = ({ timeRange, onNewRangeIterator }) => {
    const startNs = timeRange?.start ? toNanoSec(timeRange.start) : 0n;
    const sampleNs = startNs + 500_000_000n;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    reads.push({ startSec: Number(startNs) / 1e9, release });
    void onNewRangeIterator(
      (async function* () {
        await released;
        yield [
          {
            topic: "/camera",
            schemaName: "sensor_msgs/CompressedImage",
            receiveTime: fromNanoSec(sampleNs),
            message: { timestamp: fromNanoSec(sampleNs) },
            sizeInBytes: 1,
          },
        ];
      })(),
    );
    return () => {};
  };
  return { reads, subscribe };
}

it.each(["advance", "pause", "seek"])(
  "yields unfinished preview reads to playback until %s",
  async (resume) => {
    mockFile = { dataAssetName: "source", name: "fixture", filename: "fixture", sizeBytes: 0n };
    const service = emptyPreviewService();
    const signals: (AbortSignal | undefined)[] = [];
    service.prefetchWindowWires = (_videoId, _start, _end, signal) => {
      signals.push(signal);
    };
    const { reads, subscribe } = heldFrameTimeReads();
    pipeline.subscribeMessageRange = subscribe;
    const data = pipeline.playerState.activeData;
    data.endTime = fromNanoSec(30_000_000_000n);
    data.currentTime = fromNanoSec(6_000_000_000n);
    const f = fixture("recorded", service);
    await waitFor(() => {
      expect(reads.map((read) => read.startSec)).toEqual([0]);
    });

    const started = signals.length;
    expect(signals.at(-1)?.aborted).toBe(false);
    data.isPlaying = true;
    f.rerender(f.view());
    await act(async () => {
      reads[0]!.release();
    });
    expect(signals.at(-1)?.aborted).toBe(true);
    // Neither the shown window nor its lookahead may compete for the first frame.
    expect(reads).toHaveLength(1);
    expect(signals).toHaveLength(started);
    if (resume === "advance") {
      data.currentTime = fromNanoSec(6_033_333_333n);
    } else if (resume === "pause") {
      data.isPlaying = false;
    } else {
      data.lastSeekTime++;
    }
    f.rerender(f.view());
    await waitFor(() => {
      expect(reads.map((read) => read.startSec)).toEqual([0, 0]);
    });
    expect(signals.at(-1)?.aborted).toBe(false);
    f.unmount();
  },
);

it("does not restart a completed empty preview on play", async () => {
  mockFile = { dataAssetName: "source", name: "fixture", filename: "fixture", sizeBytes: 0n };
  const service = emptyPreviewService();
  const check = jest.fn(async () => false);
  service.previewWindowMayHaveAnnotations = check;
  const f = fixture("recorded", service);
  await waitFor(() => {
    expect(check).toHaveBeenCalled();
  });
  const initial = check.mock.calls.length;
  const data = pipeline.playerState.activeData;
  data.isPlaying = true;
  f.rerender(f.view());
  data.currentTime = fromNanoSec(150_000_000n);
  f.rerender(f.view());
  await act(async () => {});
  expect(check).toHaveBeenCalledTimes(initial);
});

it("lists a window's observations while its frame times are still being read", async () => {
  mockFile = { dataAssetName: "source", name: "fixture", filename: "fixture", sizeBytes: 0n };
  const service = emptyPreviewService();
  const early = jest.fn();
  service.prefetchWindowWires = early;
  const geometry = jest.spyOn(service, "loadFrameWindow");
  const { reads, subscribe } = heldFrameTimeReads();
  pipeline.subscribeMessageRange = subscribe;
  pipeline.playerState.activeData.endTime = fromNanoSec(30_000_000_000n);
  pipeline.playerState.activeData.currentTime = fromNanoSec(2_000_000_000n);
  fixture("recorded", service);
  await waitFor(() => {
    expect(reads.map((read) => read.startSec)).toEqual([0]);
  });
  // ListFrames starts now, not after the frame times are read.
  await waitFor(() => {
    expect(early).toHaveBeenCalledWith(expect.any(String), 0, 10, expect.any(AbortSignal));
  });
  expect(geometry).not.toHaveBeenCalled();
  reads[0]!.release();
  // The window's own read then claims that listing.
  await waitFor(() => {
    expect(geometry).toHaveBeenCalledWith(expect.any(String), 0, 10, expect.anything());
  });
});

it("stops reading an empty camera's frame times once its early listing returns no observations", async () => {
  mockFile = { dataAssetName: "source", name: "fixture", filename: "fixture", sizeBytes: 0n };
  const service = emptyPreviewService();
  const resolveEmptyCallbacks: Array<() => void> = [];
  service.prefetchWindowWires = jest.fn(
    async () =>
      await new Promise<boolean>((resolve) => {
        resolveEmptyCallbacks.push(() => {
          resolve(false);
        });
      }),
  );
  const geometry = jest.spyOn(service, "loadFrameWindow");
  let activeSubscriptions = 0;
  let totalSubscriptions = 0;
  pipeline.subscribeMessageRange = ({ onNewRangeIterator }) => {
    totalSubscriptions++;
    activeSubscriptions++;
    let closed = false;
    void onNewRangeIterator(
      (async function* () {
        await new Promise(() => {});
        yield [];
      })(),
    );
    return () => {
      if (!closed) {
        closed = true;
        activeSubscriptions--;
      }
    };
  };
  pipeline.playerState.activeData.endTime = fromNanoSec(30_000_000_000n);
  pipeline.playerState.activeData.currentTime = fromNanoSec(2_000_000_000n);
  const f = fixture("recorded", service);
  await waitFor(() => {
    expect(totalSubscriptions).toBeGreaterThan(0);
    expect(resolveEmptyCallbacks.length).toBeGreaterThan(0);
  });
  expect(activeSubscriptions).toBeGreaterThan(0);
  for (const finishEmpty of resolveEmptyCallbacks) {
    finishEmpty();
  }
  await waitFor(() => {
    expect(activeSubscriptions).toBe(0);
  });
  expect(geometry).not.toHaveBeenCalled();
  f.unmount();
});

it("reads the window on screen before the next one at the start of playback", async () => {
  mockFile = { dataAssetName: "source", name: "fixture", filename: "fixture", sizeBytes: 0n };
  const service = emptyPreviewService();
  const geometry = jest.spyOn(service, "loadFrameWindow");
  const { reads, subscribe } = heldFrameTimeReads();
  pipeline.subscribeMessageRange = subscribe;
  pipeline.playerState.activeData.endTime = fromNanoSec(30_000_000_000n);
  // Playing from 6 s: inside the last 5 s of [0, 10), so the next window is due at once.
  pipeline.playerState.activeData.currentTime = fromNanoSec(6_000_000_000n);
  pipeline.playerState.activeData.isPlaying = true;
  fixture("recorded", service);
  await waitFor(() => {
    expect(reads.map((read) => read.startSec)).toEqual([0]);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The next window waits for the one on screen.
  expect(reads.map((read) => read.startSec)).toEqual([0]);
  reads[0]!.release();
  await waitFor(() => {
    expect(geometry).toHaveBeenCalledWith(expect.any(String), 0, 10, expect.anything());
  });
  await waitFor(() => {
    expect(reads.map((read) => read.startSec)).toEqual([0, 10]);
  });
  reads[1]!.release();
  await waitFor(() => {
    expect(geometry).toHaveBeenCalledWith(expect.any(String), 10, 20, expect.anything());
  });
  const order = geometry.mock.calls.map((call) => call[1]);
  expect(order.indexOf(0)).toBeLessThan(order.indexOf(10));
});

it("binds a preview frame lister, so the tree's strips know the listed window's frames", async () => {
  mockFile = { dataAssetName: "source", name: "fixture", filename: "fixture", sizeBytes: 0n };
  const service = createMockSegmentationService({
    document: {
      record: { id: "source", name: "test" },
      videos: [],
      frames: [],
      classes: [],
      instances: [],
      annotations: {},
      annotationSummaries: {},
    },
    controls: { delayMs: 0, streamDelayMs: 0 },
  });
  pipeline.subscribeMessageRange = ({ timeRange, onNewRangeIterator }) => {
    const startNs = timeRange?.start ? toNanoSec(timeRange.start) : 0n;
    const sampleNs = startNs + 500_000_000n;
    void onNewRangeIterator(
      (async function* () {
        yield [
          {
            topic: "/camera",
            schemaName: "sensor_msgs/CompressedImage",
            receiveTime: fromNanoSec(sampleNs),
            message: { timestamp: fromNanoSec(sampleNs) },
            sizeInBytes: 1,
          },
        ];
      })(),
    );
    return () => {};
  };
  pipeline.playerState.activeData.endTime = fromNanoSec(30_000_000_000n);
  pipeline.playerState.activeData.currentTime = fromNanoSec(2_000_000_000n);
  const f = fixture("recorded", service);
  const host = testHost();
  const videoId = () =>
    host.session.getState().previewRuntime?.store.getState().document?.videos[0]?.id;
  await waitFor(() => {
    expect(videoId()).toBeDefined();
  });
  // Without a bound lister the strip would draw every neighbour of the shown frame as unknown.
  await waitFor(() => {
    expect(host.sourceFrames.get(videoId()!)?.isLoaded(1_000_000_000n, 9_000_000_000n)).toBe(true);
  });
  expect(host.sourceFrames.get(videoId()!)?.isLoaded(11_000_000_000n, 12_000_000_000n)).toBe(false);
  f.unmount();
  expect(host.sourceFrames.get(videoId()!)).toBeUndefined();
});

it("cancels the frame listing of each window the preview leaves, and all of it on unmount", async () => {
  mockFile = { dataAssetName: "source", name: "fixture", filename: "fixture", sizeBytes: 0n };
  const service = createMockSegmentationService({
    document: {
      record: { id: "source", name: "test" },
      videos: [],
      frames: [],
      classes: [],
      instances: [],
      annotations: {},
      annotationSummaries: {},
    },
    controls: { delayMs: 0, streamDelayMs: 0 },
  });
  // Listings never finish, as with a slow remote source.
  const reads: { startSec: number; open: boolean }[] = [];
  pipeline.subscribeMessageRange = ({ timeRange }) => {
    const read = { startSec: Number(toNanoSec(timeRange!.start)) / 1e9, open: true };
    reads.push(read);
    return () => {
      read.open = false;
    };
  };
  pipeline.playerState.activeData.endTime = fromNanoSec(300_000_000_000n);
  pipeline.playerState.activeData.currentTime = fromNanoSec(2_000_000_000n);
  const f = fixture("recorded", service);
  for (let sec = 0; sec <= 200; sec += 20) {
    pipeline.playerState.activeData.currentTime = fromNanoSec(BigInt(sec + 2) * 1_000_000_000n);
    f.rerender(f.view());
    await waitFor(() => {
      expect(reads.some((read) => read.startSec === sec)).toBe(true);
    });
  }
  expect(new Set(reads.map((read) => read.startSec)).size).toBe(11);
  await waitFor(() => {
    expect(reads.filter((read) => read.open).map((read) => read.startSec)).toEqual([200]);
  });
  f.unmount();
  expect(reads.filter((read) => read.open)).toEqual([]);
});

it("uses the sparse presentation index and actual decoded first/last frame, without a duration+1 phantom", async () => {
  const f = fixture();
  const runtime = await open("maximize");
  expect(selectItem).toHaveBeenCalledWith("space");
  expect(maximize).toHaveBeenCalledTimes(1);
  expect(runtime.store.getState().document?.frames.map((frame) => frame.timestampSec)).toEqual([
    0, 0.3, 0.9,
  ]);
  expect(runtime.store.getState().currentFrameId).toBe(
    runtime.store.getState().document?.frames[0]?.id,
  );
  expect(focusedImageUrl(testHost().session)).toContain("first");
  pipeline.playerState.activeData.currentTime = fromNanoSec(1_000_000_000n);
  f.setImage(900_000_000n);
  f.event();
  expect(runtime.store.getState().currentFrameId).toBe(
    runtime.store.getState().document?.frames[2]?.id,
  );
  expect(testHost().session.getState().sourceReady).toBe(true);
});

it("edits a reordered video frame only for its confirmed paused target", async () => {
  const f = fixture();
  pipeline.playerState.activeData.messages = [
    [0n, 0n],
    [300_000_000n, 800_000_000n],
    [900_000_000n, 1_100_000_000n],
  ].map(([receiveNs, ptsNs]) => ({
    topic: "/camera",
    receiveTime: fromNanoSec(receiveNs!),
    message: { timestamp: fromNanoSec(ptsNs!) },
  })) as never;
  const runtime = await open();
  pipeline.playerState.activeData.currentTime = fromNanoSec(950_000_000n);
  // The 900 ms reference packet is in the backfill, but its PTS is in the future.
  f.setImage(300_000_000n, { timestamp: fromNanoSec(800_000_000n) });
  f.bridge.publish(
    testSources({
      image: f.capture,
      isReorderedFrame: (recv, target) => recv === 300_000_000n && target === 950_000_000n,
    }),
  );
  f.event();
  expect(testHost().session.getState().sourceReady).toBe(true);
  expect(runtime.store.getState().currentFrameId).toBe(
    runtime.store.getState().document?.frames[1]?.id,
  );
  pipeline.playerState.activeData.currentTime = fromNanoSec(980_000_000n);
  f.event();
  expect(testHost().session.getState().sourceReady).toBe(false);
});

it("gates delayed decoding and never relabels old pixels as the requested frame", async () => {
  const f = fixture();
  const runtime = await open();
  const first = runtime.store.getState().currentFrameId;
  pipeline.playerState.activeData.currentTime = fromNanoSec(950_000_000n);
  f.rerender(f.view());
  expect(testHost().session.getState().sourceReady).toBe(false);
  expect(runtime.store.getState().currentFrameId).toBe(first);
  f.setImage(900_000_000n);
  f.event();
  expect(testHost().session.getState().sourceReady).toBe(true);
  expect(runtime.store.getState().currentFrameId).not.toBe(first);
  f.setImage(300_000_000n); // A late decode from the previous seek must not overwrite the newer target.
  f.event();
  expect(testHost().session.getState().sourceReady).toBe(false);
  expect(focusedImageUrl(testHost().session)).toContain("900000000");
});

it.each(["topic", "player"])(
  "closes the binding on a %s switch and keeps its draft isolated",
  async (kind) => {
    const f = fixture();
    const runtime = await open();
    const id = runtime.store.getState().addClass("retained draft");
    if (kind === "player") {
      pipeline.playerState.playerId = "new-player";
    }
    f.rerender(f.view(kind === "topic" ? "/rear" : "/camera"));
    expect(testHost().session.getState().open).toBe(false);
    f.setImage(900_000_000n, { topic: "/rear" });
    f.event();
    expect(focusedImageUrl(testHost().session)).toBeUndefined();
    expect(runtime.store.getState().document?.classes).toEqual([
      { id, name: "retained draft", color: expect.any(String) },
    ]);
    // The frame event retries the read-only preview for the new source; let that load settle.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  },
);

it("ignores initialization completing after a source switch", async () => {
  const f = fixture();
  act(() => {
    enterSegmentation();
  });
  f.rerender(f.view("/rear"));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1100));
  });
  expect(testHost().session.getState().open).toBe(false);
});

describe("annotation quality", () => {
  const parameters = () => pipeline.playerState.urlState.parameters as Record<string, string>;
  const reload = jest.mocked(reloadWithSearch);
  const originalFetch = globalThis.fetch;
  let manifests = 0;

  beforeEach(() => {
    reload.mockClear();
    globalThis.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        profiles: [
          { id: "480p15", modality: "video", params: { h: 480 } },
          { id: "720p15", modality: "video", params: { h: 720 } },
        ],
      }),
    })) as unknown as typeof fetch;
    parameters().shardMode = "manifest";
    parameters().manifestUrl = `https://manifest.example/${++manifests}.json`;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete parameters().shardMode;
    delete parameters().manifestUrl;
    delete parameters().profile;
  });

  it("switches the page to 720p instead of starting on another transcode quality", async () => {
    parameters().profile = "";
    fixture();
    act(() => {
      enterSegmentation();
    });
    await waitFor(() => {
      expect(reload.mock.lastCall?.[0].toString()).toBe("ds.profile=720p15");
    });
    expect(testHost().session.getState().open).toBe(false);
  });

  it("starts on 720p, and on raw (another topic) without switching", async () => {
    parameters().profile = "raw";
    fixture();
    const runtime = await open();
    expect(runtime).toBeDefined();
    expect(reload).not.toHaveBeenCalled();
  });
});

it("detaches the frame listener and clears captured image resources on panel removal", async () => {
  const f = fixture();
  await open();
  f.unmount();
  const calls = f.capture.mock.calls.length;
  f.event();
  expect(f.capture).toHaveBeenCalledTimes(calls);
  expect(testHost().session.getState()).toMatchObject({
    open: false,
    panelId: undefined,
    sourceReady: false,
  });
});

it("uses real raw/compressed message stamps instead of inventing frame zero under displayed pixels", async () => {
  // Only the cache and decoder below list frames.
  const f = fixture("none");
  pipeline.playerState.activeData.currentTime = fromNanoSec(700_000_000n);
  f.setImage(650_000_000n, {
    timestamp: fromNanoSec(123_000_000n),
  });
  const runtime = await open();
  expect(runtime.store.getState().document?.frames).toHaveLength(1);
  expect(runtime.store.getState().document?.frames[0]).toMatchObject({ timestampSec: 0.65 });
  expect(runtime.store.getState().currentFrameId).toContain("123000000:650000000");
});

it("registers every cached frame of the canvas, not just the decoded one", async () => {
  // Only the cache and decoder below list frames.
  const f = fixture("none");
  pipeline.playerState.progress = {
    messageCache: {
      startTime: { sec: 0, nsec: 0 },
      blocks: [
        {
          sizeInBytes: 3,
          messagesByTopic: {
            "/camera": [0.1, 0.4, 0.7].map((seconds) => ({
              topic: "/camera",
              schemaName: "sensor_msgs/CompressedImage",
              receiveTime: fromNanoSec(BigInt(seconds * 1e9)),
              message: { timestamp: fromNanoSec(BigInt(seconds * 1e9)) },
              sizeInBytes: 1,
            })),
            "/other": [
              {
                topic: "/other",
                schemaName: "sensor_msgs/CompressedImage",
                receiveTime: fromNanoSec(200_000_000n),
                message: { timestamp: fromNanoSec(200_000_000n) },
                sizeInBytes: 1,
              },
            ],
          },
        },
      ],
    },
  };
  pipeline.playerState.activeData.currentTime = fromNanoSec(700_000_000n);
  f.setImage(650_000_000n);
  const runtime = await open();
  expect(runtime.store.getState().document?.frames.map((frame) => frame.timestampSec)).toEqual([
    0.1, 0.4, 0.65, 0.7,
  ]);
  pipeline.playerState.progress.messageCache!.blocks = [
    ...pipeline.playerState.progress.messageCache!.blocks,
    {
      sizeInBytes: 1,
      messagesByTopic: {
        "/camera": [
          {
            topic: "/camera",
            schemaName: "sensor_msgs/CompressedImage",
            receiveTime: fromNanoSec(950_000_000n),
            message: { timestamp: fromNanoSec(950_000_000n) },
            sizeInBytes: 1,
          },
        ],
      },
    },
  ];
  f.event();
  expect(runtime.store.getState().document?.frames.map((frame) => frame.timestampSec)).toEqual([
    0.1, 0.4, 0.65, 0.7, 0.95,
  ]);
  expect(runtime.store.getState().currentFrameId).toContain("650000000:650000000");
});

it("registers frames the player can read after the current one", async () => {
  // Only the cache and decoder below list frames.
  const f = fixture("none");
  pipeline.playerState.activeData.currentTime = fromNanoSec(700_000_000n);
  f.setImage(650_000_000n);
  pipeline.subscribeMessageRange = ({ onNewRangeIterator }) => {
    void onNewRangeIterator(
      (async function* () {
        yield [0.8, 0.85, 0.9].map((seconds) => ({
          topic: seconds === 0.85 ? "/other" : "/camera",
          schemaName: "sensor_msgs/CompressedImage",
          receiveTime: fromNanoSec(BigInt(seconds * 1e9)),
          message: { timestamp: fromNanoSec(BigInt(seconds * 1e9)) },
          sizeInBytes: 1,
        }));
      })(),
    );
    return () => undefined;
  };
  const runtime = await open();
  await waitFor(() => {
    expect(runtime.store.getState().document?.frames.map((frame) => frame.timestampSec)).toEqual([
      0.65, 0.8, 0.9,
    ]);
  });
});

it("appends newly decoded feed frames and keeps frame identity across subsequent staged edits", async () => {
  // Only the cache and decoder below list frames.
  const f = fixture("none");
  pipeline.playerState.progress = { messageCache: { blocks: [], startTime: { sec: 0, nsec: 0 } } };
  pipeline.playerState.activeData.currentTime = fromNanoSec(700_000_000n);
  f.setImage(650_000_000n);
  const runtime = await open();
  const id = runtime.store.getState().addClass("feed draft");
  pipeline.playerState.activeData.currentTime = fromNanoSec(950_000_000n);
  f.setImage(900_000_000n);
  setMockControls(runtime.service, { failNext: true });
  f.event();
  expect(runtime.store.getState().document?.frames.map((frame) => frame.timestampSec)).toEqual([
    0.65, 0.9,
  ]);
  expect(runtime.store.getState().currentFrameId).toContain("900000000:900000000");
  expect(runtime.store.getState().document?.classes.some((item) => item.id === id)).toBe(true);
  expect(runtime.store.getState().stagedOperations).toHaveLength(1);
  expect(testHost().session.getState().sourceReady).toBe(false);
  await waitFor(() => {
    expect(runtime.store.getState().frameWindowError).toBeDefined();
  });
  expect(testHost().session.getState().sourceReady).toBe(false);
  await act(async () => {
    await runtime.store.getState().retryCurrentFrameWindow();
  });
  await waitFor(() => {
    expect(testHost().session.getState().sourceReady).toBe(true);
  });
  runtime.store.setState({ error: "Unrelated GPU status failure" });
  f.event();
  expect(testHost().session.getState().sourceReady).toBe(true);
  pipeline.playerState.activeData.endTime = fromNanoSec(2_000_000_000n);
  pipeline.playerState.activeData.currentTime = fromNanoSec(1_950_000_000n);
  f.setImage(1_900_000_000n);
  f.event();
  expect(runtime.store.getState().document?.frames.map((frame) => frame.timestampSec)).toEqual([
    0.65, 0.9, 1.9,
  ]);
  expect(runtime.store.getState().document?.videos[0]?.durationSec).toBe(2);
});

it("learns the source size from the first decoded feed frame after entry", async () => {
  const f = fixture();
  pipeline.playerState.activeData.currentTime = fromNanoSec(700_000_000n);
  f.setImage(650_000_000n);
  const runtime = await open();
  expect(runtime.store.getState().document?.videos[0]?.width).toBeUndefined();
  pipeline.playerState.activeData.currentTime = fromNanoSec(950_000_000n);
  f.setImage(900_000_000n, { imageWidth: 1280, imageHeight: 720 });
  f.event();
  expect(runtime.store.getState().document?.videos[0]).toMatchObject({
    width: 1280,
    height: 720,
  });
});

it("fences a different video file inside the same record and topic", async () => {
  mockFile = {
    dataAssetName: "record-with-two-files",
    name: "record/files/a",
    filename: "a.mp4",
    sizeBytes: 100n,
  };
  const f = fixture();
  const runtime = await open();
  const first = runtime.store.getState().currentFrameId;
  pipeline.playerState.urlState.parameters.url = "https://example.com/b.mp4";
  f.rerender(f.view());
  await act(async () => {
    f.setImage(900_000_000n);
    f.event();
  });
  expect(testHost().session.getState().open).toBe(false);
  expect(runtime.store.getState().currentFrameId).toBe(first);
});

it("closes and reconnects isolated cached user sessions without discarding drafts", async () => {
  const f = fixture();
  const first = await open();
  const classId = first.store.getState().addClass("first user draft");
  mockUserId = "second-fixture-user";
  f.rerender(f.view());
  f.setImage(0n);
  const second = await open();
  expect(second).not.toBe(first);
  expect(second.store.getState().document?.classes).toEqual([]);
  mockUserId = "fixture-user";
  f.rerender(f.view());
  f.setImage(0n);
  expect(await open()).toBe(first);
  expect(first.store.getState().document?.classes.some((item) => item.id === classId)).toBe(true);
  f.unmount();
});

it("withholds decoded-frame navigation and cached reentry until terminal stop acknowledgement", async () => {
  const f = fixture();
  const runtime = await open();
  const first = runtime.store.getState().currentFrameId;
  act(() => {
    runtime.store.setState({
      propagation: { status: "stopping", processedFrames: 0, cancellationPending: true },
    });
  });
  pipeline.playerState.activeData.currentTime = fromNanoSec(350_000_000n);
  f.setImage(300_000_000n);
  f.event();
  expect(runtime.store.getState().currentFrameId).toBe(first);
  expect(testHost().session.getState().sourceReady).toBe(false);
  f.rerender(f.view("/other-camera"));
  f.rerender(f.view());
  pipeline.playerState.activeData.currentTime = fromNanoSec(99_999_999n);
  f.setImage(0n);
  act(() => {
    enterSegmentation();
  });
  await screen.findByText("Wait for propagation to confirm it stopped before annotating.");
  expect(testHost().session.getState().open).toBe(false);
  act(() => {
    runtime.store.setState({
      propagation: { status: "cancelled", processedFrames: 0, cancellationPending: false },
    });
  });
  expect(await open()).toBe(runtime);
  expect(runtime.store.getState().currentFrameId).toBe(first);
  expect(testHost().session.getState().sourceReady).toBe(true);
});

it("entry leaves the native clock and playback alone and binds the displayed log time", async () => {
  fixture();
  const runtime = await open();
  expect(pipeline.pausePlayback).not.toHaveBeenCalled();
  expect(pipeline.seekPlayback).not.toHaveBeenCalled();
  expect(pipeline.playerState.activeData.currentTime).toEqual(fromNanoSec(99_999_999n));
  const state = runtime.store.getState();
  expect(state.document?.frames.find((frame) => frame.id === state.currentFrameId)?.logTimeNs).toBe(
    "0",
  );
});

it("hands the canvas whether the panel's view is zoomed, also when the projection stays the same", async () => {
  const f = fixture();
  let modified = false;
  const viewControls = {
    ...testSources({ image: f.capture }).viewControls,
    hasModifiedView: () => modified,
  };
  f.bridge.publish(testSources({ image: f.capture, viewControls }));
  await open();
  f.event();
  const fitted = focusedSurface(testHost().session)?.decodedFrame;
  expect(fitted?.viewModified).toBe(false);
  // A wheel held at the zoom limit flips the flag without moving the projection.
  modified = true;
  f.event();
  const zoomed = focusedSurface(testHost().session)?.decodedFrame;
  expect(zoomed?.viewModified).toBe(true);
  expect(zoomed?.nativeView).toBe(fitted?.nativeView);
  expect(zoomed?.decodedIdentity).toBe(fitted?.decodedIdentity);
  // Nothing changed: the canvas is not told again.
  f.event();
  expect(focusedSurface(testHost().session)?.decodedFrame).toBe(zoomed);
});

it("does not annotate a future native image before its timestamp or seek to make it valid", async () => {
  const f = fixture();
  f.setImage(300_000_000n);
  await open();
  expect(testHost().session.getState().sourceReady).toBe(false);
  expect(pipeline.seekPlayback).not.toHaveBeenCalled();
  pipeline.playerState.activeData.currentTime = fromNanoSec(300_000_000n);
  f.event();
  expect(testHost().session.getState().sourceReady).toBe(true);
  expect(focusedSurface(testHost().session)?.decodedFrame?.frameId).toContain("300000000");
});

it("becomes ready when a camera without focus finishes reading its annotations in the background", async () => {
  const f = fixture();
  const runtime = await open();
  act(() => {
    // The edit moves to another camera; this one stays on screen.
    testHost().session.setState({ panelId: "other-panel" });
  });
  const time = fromNanoSec(650_000_000n);
  pipeline.playerState.activeData.currentTime = time;
  pipeline.playerState.activeData.messages = [
    { topic: "/camera", receiveTime: time, message: { timestamp: time } },
  ] as never;
  f.setImage(650_000_000n);
  f.event();
  const surface = () => testHost().session.getState().surfaces["panel-1"];
  const frameId = surface()!.frameId!;
  expect(frameId).toContain("650000000");
  expect(surface()!.sourceReady).toBe(false);
  // No further frame is drawn while paused: the read itself must update readiness.
  await waitFor(() => {
    expect(runtime.store.getState().isFrameReady(frameId)).toBe(true);
  });
  expect(surface()!.sourceReady).toBe(true);
});

it("keeps native playback running while editing is gated", async () => {
  const f = fixture();
  pipeline.playerState.activeData.isPlaying = true;
  await open();
  expect(pipeline.pausePlayback).not.toHaveBeenCalled();
  expect(testHost().session.getState().sourceReady).toBe(false);
  pipeline.playerState.activeData.isPlaying = false;
  f.event();
  expect(testHost().session.getState().sourceReady).toBe(true);
});
