/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import EventEmitter from "eventemitter3";
import * as THREE from "three";

import { PinholeCameraModel } from "@foxglove/den/image";
import { IRenderer } from "@foxglove/studio-base/panels/ThreeDeeRender/IRenderer";
import {
  type RemoteVideoFrameReference,
  registerRemoteVideoFrameProvider,
} from "@foxglove/studio-base/players/IterablePlayer/Mp4/RemoteVideoFrameRegistry";
import { PlaybackDiagnostics } from "@foxglove/studio-base/services/playbackDiagnostics";

import {
  type CompressedVideoFrameEvent,
  ImageRenderable,
  IMAGE_RENDERABLE_DEFAULT_SETTINGS,
  ImageUserData,
} from "./ImageRenderable";
import type { AnyImage, CompressedVideo } from "./ImageTypes";
import {
  AwaitTargetFrameResult,
  DecodeVideoFramesArgs,
  DecodeVideoFramesResult,
  WorkerImageDecoder,
} from "./WorkerImageDecoder";

const mockAdd = jest.fn();
const mockAddToTopic = jest.fn();
const mockRemove = jest.fn();
const mockRemoveFromTopic = jest.fn();

class MockVideoFrame {
  public readonly displayWidth: number;
  public readonly displayHeight: number;
  public readonly close = jest.fn();

  public constructor(displayWidth = 640, displayHeight = 480) {
    this.displayWidth = displayWidth;
    this.displayHeight = displayHeight;
  }
}

// Mocked dependencies
const emitter = new EventEmitter();
const mockRenderer: IRenderer = Object.assign(emitter, {
  currentTime: 1_000_000_000_000n,
  isPlaybackStopped: jest.fn(() => false),
  queueAnimationFrame: jest.fn(),
  normalizeFrameId: jest.fn((id) => id),
  settings: {
    errors: {
      add: mockAdd,
      addToTopic: mockAddToTopic,
      remove: mockRemove,
      removeFromTopic: mockRemoveFromTopic,
    },
  },
}) as unknown as IRenderer;

const mockUserData: ImageUserData = {
  topic: "/test/image",
  settings: { ...IMAGE_RENDERABLE_DEFAULT_SETTINGS, visible: true },
  firstMessageTime: BigInt(0),
  cameraInfo: undefined,
  cameraModel: undefined,
  image: undefined,
  texture: undefined,
  material: undefined,
  geometry: undefined,
  mesh: undefined,
  frameId: "frame",
  messageTime: 0n,
  receiveTime: 0n,
  pose: { position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
  settingsPath: [],
};

// Simplest image format test case
const sampleImage = {
  format: "jpeg",
  data: new Uint8Array([1, 2, 3]), // fake data
  header: { frame_id: "camera", stamp: { sec: 0, nsec: 1 } },
};

const sampleVideo: CompressedVideo = {
  format: "h264",
  data: new Uint8Array([0, 0, 0, 1, 0x65]),
  timestamp: { sec: 0, nsec: 1 },
  frame_id: "camera",
};

function videoFrame(timestampNsec: number, kind: "key" | "delta"): CompressedVideo {
  return {
    ...sampleVideo,
    data: new Uint8Array([0, 0, 0, 1, kind === "key" ? 0x65 : 0x41]),
    timestamp: { sec: 0, nsec: timestampNsec },
  };
}

function timeFromNanoseconds(timestamp: bigint) {
  return {
    sec: Number(timestamp / 1_000_000_000n),
    nsec: Number(timestamp % 1_000_000_000n),
  };
}

function videoFrameEvent(
  receiveTimestamp: bigint,
  timestampNsec: number,
  kind: "key" | "delta",
): CompressedVideoFrameEvent {
  return {
    topic: mockUserData.topic,
    schemaName: "foxglove.CompressedVideo",
    receiveTime: timeFromNanoseconds(receiveTimestamp),
    message: videoFrame(timestampNsec, kind),
    sizeInBytes: 1,
  };
}

function abortAwaitTargetFrame(): jest.Mock<
  Promise<AwaitTargetFrameResult>,
  [{ requestId: number }]
> {
  return jest.fn(async ({ requestId }): Promise<AwaitTargetFrameResult> => ({
    type: "Aborted",
    requestId,
  }));
}

type TestDecodedImage = ImageBitmap | ImageData | VideoFrame;

function makeUserData(): ImageUserData {
  return {
    ...mockUserData,
    settings: { ...IMAGE_RENDERABLE_DEFAULT_SETTINGS, visible: true },
    texture: undefined,
    material: undefined,
    geometry: undefined,
    mesh: undefined,
    image: undefined,
  };
}

class TestImageRenderable extends ImageRenderable {
  readonly #decodedImages: (TestDecodedImage | Promise<TestDecodedImage>)[];

  public constructor(decodedImages: (TestDecodedImage | Promise<TestDecodedImage>)[]) {
    super(mockUserData.topic, mockRenderer, makeUserData());
    this.#decodedImages = decodedImages;
  }

  protected override async decodeImage(
    _image: AnyImage,
    _resizeWidth?: number,
  ): Promise<TestDecodedImage> {
    const decodedImage = this.#decodedImages.shift();
    if (!decodedImage) {
      throw new Error("No decoded image queued");
    }
    return await decodedImage;
  }

  protected override async decodeImageWithResult(
    image: AnyImage,
    resizeWidth?: number,
  ): Promise<{ image: TestDecodedImage; ok: true }> {
    return { image: await this.decodeImage(image, resizeWidth), ok: true };
  }
}

class TestVideoBatchRenderable extends ImageRenderable {
  public constructor(decoder: WorkerImageDecoder) {
    super(mockUserData.topic, mockRenderer, makeUserData());
    this.decoder = decoder;
  }
}

class TestRemoteFrameRenderable extends ImageRenderable {
  public constructor() {
    super(mockUserData.topic, mockRenderer, makeUserData());
  }

  public async decodeRemoteFrame(image: RemoteVideoFrameReference): Promise<TestDecodedImage> {
    return await this.decodeImage(image);
  }
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 16; i++) {
    await Promise.resolve();
  }
}

function makeDecodeVideoFramesMock(decodedFrames: Array<VideoFrame | undefined>) {
  return jest.fn<Promise<DecodeVideoFramesResult>, [DecodeVideoFramesArgs]>(
    async ({ frames, requestId }): Promise<DecodeVideoFramesResult> => {
      const decodedFrame = decodedFrames.shift();
      if (decodedFrame == undefined) {
        return { type: "Timeout", requestId };
      }
      const target = frames[frames.length - 1]!;
      return {
        type: "TargetFrame",
        requestId,
        frame: decodedFrame,
        originalTimestamp:
          BigInt(target.frame.timestamp.sec) * 1_000_000_000n + BigInt(target.frame.timestamp.nsec),
        receiveTime: target.receiveTime,
      };
    },
  );
}

function commit() {
  emitter.emit("startFrame", mockRenderer.currentTime, mockRenderer);
}

describe("ImageRenderable candidate scheduling", () => {
  let originalVideoFrame: unknown;
  beforeAll(() => {
    originalVideoFrame = globalThis.VideoFrame;
    (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = MockVideoFrame;
  });
  afterAll(() => {
    (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = originalVideoFrame;
  });
  beforeEach(() => {
    mockRenderer.diagnostics = undefined;
    jest.clearAllMocks();
    emitter.removeAllListeners();
    mockRenderer.currentTime = 1_000_000_000_000n;
    (mockRenderer.isPlaybackStopped as jest.Mock).mockReturnValue(false);
  });

  it("stages decoded pixels and metadata until the same rAF commit", async () => {
    const decoded = new MockVideoFrame() as unknown as VideoFrame;
    const renderable = new TestImageRenderable([decoded]);
    const pending = renderable.setImage(sampleImage, undefined, undefined, {
      receiveTime: { sec: 0, nsec: 1 },
    });
    expect(renderable.getDecodedImage()).toBeUndefined();
    await pending;
    expect(renderable.userData.image).toBeUndefined();
    expect(renderable.getDecodedImage()).toBeUndefined();
    commit();
    expect(renderable.getDecodedImage()).toBe(decoded);
    expect(renderable.userData.image).toBe(sampleImage);
    expect(renderable.userData.receiveTime).toBe(1n);
    expect(renderable.userData.messageTime).toBe(1n);
    renderable.dispose();
  });

  it("lets a legal older active image display and decodes only the latest pending target", async () => {
    let resolve!: (frame: VideoFrame) => void;
    const firstFrame = new MockVideoFrame() as unknown as VideoFrame;
    const lastFrame = new MockVideoFrame() as unknown as VideoFrame;
    const active = new Promise<VideoFrame>((done) => {
      resolve = done;
    });
    const renderable = new TestImageRenderable([active, lastFrame]);
    const first = renderable.setImage(sampleImage, undefined, undefined, {
      receiveTime: { sec: 0, nsec: 1 },
    });
    await flushPromises();
    const skipped = renderable.setImage({ ...sampleImage }, undefined, undefined, {
      receiveTime: { sec: 0, nsec: 2 },
    });
    const latest = renderable.setImage({ ...sampleImage }, undefined, undefined, {
      receiveTime: { sec: 0, nsec: 3 },
    });
    await expect(skipped).resolves.toMatchObject({ ok: false, reason: "stale" });
    resolve(firstFrame);
    await first;
    commit();
    expect(renderable.userData.receiveTime).toBe(1n);
    await latest;
    commit();
    expect(renderable.userData.receiveTime).toBe(3n);
    expect((firstFrame as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
    renderable.dispose();
  });

  it("closes overwritten candidates and commits only the newest", async () => {
    const first = new MockVideoFrame() as unknown as VideoFrame;
    const second = new MockVideoFrame() as unknown as VideoFrame;
    const renderable = new TestImageRenderable([first, second]);
    await renderable.setImage(sampleImage);
    await renderable.setImage({ ...sampleImage });
    expect((first as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
    commit();
    expect(renderable.getDecodedImage()).toBe(second);
    renderable.dispose();
    expect((second as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
  });

  it("commits a backfilled frame when layer settings are enabled before Object3D visibility updates", async () => {
    const frame = new MockVideoFrame() as unknown as VideoFrame;
    const renderable = new TestImageRenderable([frame]);
    renderable.visible = false;
    renderable.userData.settings.visible = true;
    await renderable.setImage(sampleImage);
    commit();
    expect(renderable.getDecodedImage()).toBe(frame);
    renderable.dispose();
    expect((frame as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
  });

  it("retains a hidden candidate for presentation after visibility returns", async () => {
    const visibility = jest.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    const frame = new MockVideoFrame() as unknown as VideoFrame;
    const renderable = new TestImageRenderable([frame]);
    await renderable.setImage(sampleImage);
    commit();
    expect(renderable.getDecodedImage()).toBeUndefined();
    expect((frame as unknown as { close: jest.Mock }).close).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    commit();
    expect(renderable.getDecodedImage()).toBe(frame);
    renderable.dispose();
    expect((frame as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
    visibility.mockRestore();
  });

  it("closes future candidates instead of displaying ahead of the head", async () => {
    const frame = new MockVideoFrame() as unknown as VideoFrame;
    const renderable = new TestImageRenderable([frame]);
    mockRenderer.currentTime = 0n;
    await renderable.setImage(sampleImage, undefined, undefined, {
      receiveTime: { sec: 0, nsec: 1 },
    });
    commit();
    expect(renderable.getDecodedImage()).toBeUndefined();
    expect((frame as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
  });

  it("does not display backwards within a generation but permits a backwards seek", async () => {
    const renderable = new TestImageRenderable(
      Array.from({ length: 3 }, () => new MockVideoFrame() as unknown as VideoFrame),
    );
    await renderable.setImage(sampleImage, undefined, undefined, {
      receiveTime: { sec: 0, nsec: 2 },
    });
    commit();
    await renderable.setImage(sampleImage, undefined, undefined, {
      receiveTime: { sec: 0, nsec: 1 },
    });
    commit();
    expect(renderable.userData.receiveTime).toBe(2n);
    renderable.resetForSeek();
    await renderable.setImage(sampleImage, undefined, undefined, {
      receiveTime: { sec: 0, nsec: 1 },
    });
    commit();
    expect(renderable.userData.receiveTime).toBe(1n);
    renderable.dispose();
  });

  it("keeps separate still-image coverage ranges across seek invalidation", async () => {
    const session = new PlaybackDiagnostics();
    mockRenderer.diagnostics = { session, panelId: "image" };
    const renderable = new TestImageRenderable(
      Array.from({ length: 3 }, () => new MockVideoFrame() as unknown as VideoFrame),
    );
    for (const sec of [10, 11, 60]) {
      if (sec === 60) {
        renderable.invalidateImage();
      }
      await renderable.setImage(sampleImage, undefined, undefined, {
        receiveTime: { sec, nsec: 0 },
      });
      commit();
    }
    expect(session.topic(mockUserData.topic).coverage).toEqual([
      { start: 10000000000n, end: 11000000000n },
      { start: 60000000000n, end: 60000000000n },
    ]);
    renderable.dispose();
  });

  it("displays a still image with an invalid media stamp and measures its seek by receive time", async () => {
    const session = new PlaybackDiagnostics();
    mockRenderer.diagnostics = { session, panelId: "image" };
    const renderable = new TestImageRenderable([new MockVideoFrame() as unknown as VideoFrame]);
    const panel = session.panel("image", mockUserData.topic);
    const target = { sec: 2, nsec: 0 };
    panel.pending = { seek: { sequence: 1, started: performance.now(), target } };
    mockRenderer.currentTime = 2000000000n;
    const image = {
      ...sampleImage,
      header: { ...sampleImage.header, stamp: { sec: 1, nsec: 0.5 } },
    };
    await renderable.setImage(image, undefined, undefined, { receiveTime: target });
    commit();
    expect(renderable.userData.displayedFrameState?.image).toBe(image);
    expect(panel.successes).toBe(1);
    renderable.dispose();
  });

  it("does not use a settings-only redecode as the expected seek frame", async () => {
    const session = new PlaybackDiagnostics();
    mockRenderer.diagnostics = { session, panelId: "image" };
    const renderable = new TestImageRenderable(
      Array.from({ length: 3 }, () => new MockVideoFrame() as unknown as VideoFrame),
    );
    const panel = session.panel("image", mockUserData.topic);
    const event = { receiveTime: { sec: 1, nsec: 0 } };
    await renderable.setImage(sampleImage, undefined, undefined, event);
    commit();
    panel.pending = {
      seek: { sequence: 1, started: performance.now(), target: { sec: 2, nsec: 0 } },
    };
    mockRenderer.currentTime = 2000000000n;
    renderable.setSettings({ ...renderable.userData.settings, flatColor: "#ff0000" });
    await flushPromises();
    commit();
    expect(panel.pending).toEqual({ seek: expect.anything() });
    expect(panel.successes).toBe(0);
    await renderable.setImage(sampleImage, undefined, undefined, event);
    commit();
    expect(panel.successes).toBe(1);
    renderable.dispose();
  });

  it("clears the displayed frame only when its owning renderable is removed", async () => {
    const session = new PlaybackDiagnostics();
    mockRenderer.diagnostics = { session, panelId: "image" };
    const make = () => new TestImageRenderable([new MockVideoFrame() as unknown as VideoFrame]);
    const old = make();
    const current = make();
    await old.setImage(sampleImage);
    commit();
    await current.setImage(sampleImage);
    commit();
    const panel = session.panel("image", mockUserData.topic);
    old.dispose();
    expect(panel.displayedFrame).toBeDefined();
    current.dispose();
    expect(panel.displayedFrame).toBeUndefined();
  });

  it("deduplicates failed JPEG backfills by their original receive time", async () => {
    const session = new PlaybackDiagnostics();
    mockRenderer.diagnostics = { session, panelId: "image" };
    const renderable = new TestImageRenderable([]);
    for (const sec of [20n, 60n]) {
      mockRenderer.currentTime = sec * 1000000000n;
      renderable.invalidateImage();
      await renderable.setImage(sampleImage, undefined, undefined, {
        receiveTime: { sec: 10, nsec: 0 },
      });
    }
    expect(console.error).toHaveBeenCalledTimes(2);
    jest.mocked(console.error).mockClear();
    const failures = session.topic(mockUserData.topic).findings.get("decodeError");
    expect(Array.from(failures!.values())).toEqual([
      expect.objectContaining({ start: 10000000000n, end: 10000000000n }),
    ]);
    renderable.dispose();
  });

  it("invalidates pending and active JPEG outputs on seek", async () => {
    let resolve!: (frame: VideoFrame) => void;
    const image = new MockVideoFrame() as unknown as VideoFrame;
    const renderable = new TestImageRenderable([
      new Promise((done) => {
        resolve = done;
      }),
    ]);
    const active = renderable.setImage(sampleImage);
    await flushPromises();
    const pending = renderable.setImage(sampleImage);
    renderable.resetForSeek();
    resolve(image);
    await expect(active).resolves.toMatchObject({ ok: false, reason: "stale" });
    await expect(pending).resolves.toMatchObject({ ok: false, reason: "stale" });
    commit();
    expect((image as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
    expect(renderable.getDecodedImage()).toBeUndefined();
    renderable.dispose();
  });

  it("drops stopped JPEG pending instead of sequentially updating the tail", async () => {
    let resolve!: (frame: VideoFrame) => void;
    const image = new MockVideoFrame() as unknown as VideoFrame;
    const renderable = new TestImageRenderable([
      new Promise((done) => {
        resolve = done;
      }),
    ]);
    const active = renderable.setImage(sampleImage);
    await flushPromises();
    const pending = renderable.setImage({ ...sampleImage });
    (mockRenderer.isPlaybackStopped as jest.Mock).mockReturnValue(true);
    commit();
    await expect(pending).resolves.toMatchObject({ ok: false });
    resolve(image);
    await active;
    commit();
    expect(renderable.getDecodedImage()).toBeUndefined();
    renderable.dispose();
  });

  it("maps an intermediate to its actual event and keeps metadata unchanged until rAF", async () => {
    const frame = new MockVideoFrame() as unknown as VideoFrame;
    const first = videoFrameEvent(1n, 1, "key");
    const last = videoFrameEvent(2n, 2, "delta");
    const decodeVideoFrames = jest.fn(
      async ({ requestId }: DecodeVideoFramesArgs): Promise<DecodeVideoFramesResult> => ({
        type: "IntermediateFrame",
        requestId,
        frame,
        receiveTime: 1n,
        originalTimestamp: 1n,
        batchIndex: 0,
      }),
    );
    const awaitTargetFrame = abortAwaitTargetFrame();
    const renderable = new TestVideoBatchRenderable({
      decodeVideoFrames,
      awaitTargetFrame,
      terminate: jest.fn(),
    } as unknown as WorkerImageDecoder);
    const update = jest.fn();
    const canDisplayFrame = jest.fn((event) => event === first);
    await renderable.setCompressedVideoFrames([first, last], {
      updateImageState: update,
      retainLateTarget: false,
      canDisplayFrame,
    });
    expect(decodeVideoFrames).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(canDisplayFrame).not.toHaveBeenCalled();
    commit();
    expect(canDisplayFrame).toHaveBeenCalledWith(first);
    expect(update).toHaveBeenCalledWith(first);
    expect(renderable.userData.receiveTime).toBe(1n);
    expect(awaitTargetFrame).not.toHaveBeenCalled();
    renderable.dispose();
  });

  it("duplicate video timestamps use the actual batch position", async () => {
    const frame = new MockVideoFrame() as unknown as VideoFrame;
    const first = videoFrameEvent(1n, 1, "key");
    const last = {
      ...videoFrameEvent(1n, 1, "delta"),
      message: { ...sampleVideo, frame_id: "last" },
    };
    const decodeVideoFrames = jest.fn(
      async ({ requestId }: DecodeVideoFramesArgs): Promise<DecodeVideoFramesResult> => ({
        type: "TargetFrame",
        requestId,
        frame,
        receiveTime: 1n,
        originalTimestamp: 1n,
        batchIndex: 1,
      }),
    );
    const renderable = new TestVideoBatchRenderable({
      decodeVideoFrames,
      terminate: jest.fn(),
    } as unknown as WorkerImageDecoder);
    await renderable.setCompressedVideoFrames([first, last]);
    commit();
    expect(renderable.userData.image).toBe(last.message);
    renderable.dispose();
  });

  it("a missing annotation match retains one candidate without blocking decoder completion", async () => {
    const frame = new MockVideoFrame() as unknown as VideoFrame;
    const decodeVideoFrames = makeDecodeVideoFramesMock([frame]);
    const renderable = new TestVideoBatchRenderable({
      decodeVideoFrames,
      terminate: jest.fn(),
    } as unknown as WorkerImageDecoder);
    await expect(
      renderable.setCompressedVideoFrames([videoFrameEvent(1n, 1, "key")], {
        canDisplayFrame: () => false,
      }),
    ).resolves.toMatchObject({ ok: true });
    commit();
    expect(renderable.getDecodedImage()).toBeUndefined();
    expect((frame as unknown as { close: jest.Mock }).close).not.toHaveBeenCalled();
    renderable.dispose();
    expect((frame as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
  });

  it("holds the last matched image and resumes on a delta when annotations catch up before rAF", async () => {
    const first = new MockVideoFrame() as unknown as VideoFrame;
    const unmatched = new MockVideoFrame() as unknown as VideoFrame;
    const next = new MockVideoFrame() as unknown as VideoFrame;
    const decodeVideoFrames = makeDecodeVideoFramesMock([first, unmatched, next]);
    const renderable = new TestVideoBatchRenderable({
      decodeVideoFrames,
      terminate: jest.fn(),
    } as unknown as WorkerImageDecoder);
    await renderable.setCompressedVideoFrames([videoFrameEvent(1n, 1, "key")]);
    commit();
    const updateImageState = jest.fn();
    await expect(
      renderable.setCompressedVideoFrames([videoFrameEvent(2n, 2, "delta")], {
        canDisplayFrame: () => false,
        updateImageState,
      }),
    ).resolves.toMatchObject({ ok: true });
    commit();
    expect(renderable.getDecodedImage()).toBe(first);
    expect(renderable.userData.receiveTime).toBe(1n);
    expect(updateImageState).not.toHaveBeenCalled();
    expect((unmatched as unknown as { close: jest.Mock }).close).not.toHaveBeenCalled();

    const canDisplayFrame = jest.fn(() => false);
    const target = videoFrameEvent(3n, 3, "delta");
    await renderable.setCompressedVideoFrames([target], { canDisplayFrame, updateImageState });
    expect((unmatched as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
    expect(canDisplayFrame).not.toHaveBeenCalled();
    canDisplayFrame.mockReturnValue(true);
    commit();
    expect(decodeVideoFrames).toHaveBeenCalledTimes(3);
    expect(renderable.getDecodedImage()).toBe(next);
    expect(renderable.userData.receiveTime).toBe(3n);
    expect(updateImageState).toHaveBeenCalledTimes(1);
    expect(updateImageState).toHaveBeenCalledWith(target);
    renderable.dispose();
  });

  it("commits a retained candidate after an annotation-only tick while stopped without decoding again", async () => {
    const frame = new MockVideoFrame() as unknown as VideoFrame;
    const decodeVideoFrames = makeDecodeVideoFramesMock([frame]);
    const renderable = new TestVideoBatchRenderable({
      decodeVideoFrames,
      terminate: jest.fn(),
    } as unknown as WorkerImageDecoder);
    const canDisplayFrame = jest.fn(() => false);
    const updateImageState = jest.fn();
    const event = videoFrameEvent(1n, 1, "key");
    await renderable.setCompressedVideoFrames([event], { canDisplayFrame, updateImageState });
    const queued = (mockRenderer.queueAnimationFrame as jest.Mock).mock.calls.length;
    commit();
    expect(renderable.getDecodedImage()).toBeUndefined();
    expect((frame as unknown as { close: jest.Mock }).close).not.toHaveBeenCalled();
    expect(mockRenderer.queueAnimationFrame).toHaveBeenCalledTimes(queued);
    mockRenderer.isPlaybackStopped = jest.fn(() => true);
    canDisplayFrame.mockReturnValue(true);
    commit();
    commit();
    expect(renderable.getDecodedImage()).toBe(frame);
    expect(updateImageState).toHaveBeenCalledTimes(1);
    expect(updateImageState).toHaveBeenCalledWith(event);
    expect(decodeVideoFrames).toHaveBeenCalledTimes(1);
    renderable.dispose();
    expect((frame as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
  });

  it("closes an annotation-blocked candidate when a seek invalidates it", async () => {
    const frame = new MockVideoFrame() as unknown as VideoFrame;
    const renderable = new TestVideoBatchRenderable({
      decodeVideoFrames: makeDecodeVideoFramesMock([frame]),
      resetVideoDecoder: jest.fn(async () => {}),
      terminate: jest.fn(),
    } as unknown as WorkerImageDecoder);
    const canDisplayFrame = jest.fn(() => false);
    await renderable.setCompressedVideoFrames([videoFrameEvent(1n, 1, "key")], { canDisplayFrame });
    commit();
    renderable.resetForSeek();
    canDisplayFrame.mockReturnValue(true);
    commit();
    expect(renderable.getDecodedImage()).toBeUndefined();
    expect((frame as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
    renderable.dispose();
  });

  it("playback timeouts keep the last image and do not request a late target", async () => {
    const frame = new MockVideoFrame() as unknown as VideoFrame;
    const awaitTargetFrame = abortAwaitTargetFrame();
    const renderable = new TestVideoBatchRenderable({
      decodeVideoFrames: makeDecodeVideoFramesMock([frame, undefined]),
      awaitTargetFrame,
      terminate: jest.fn(),
    } as unknown as WorkerImageDecoder);
    await renderable.setCompressedVideoFrames([videoFrameEvent(1n, 1, "key")]);
    commit();
    await expect(
      renderable.setCompressedVideoFrames([videoFrameEvent(2n, 2, "delta")]),
    ).resolves.toMatchObject({ ok: false, reason: "timeout" });
    commit();
    expect(renderable.getDecodedImage()).toBe(frame);
    expect(awaitTargetFrame).not.toHaveBeenCalled();
    renderable.dispose();
  });

  it.each([100, 2000])(
    "keeps one late correction with a %i ms deadline without holding the current batch",
    async (anyFrameTimeoutMs) => {
      const session = new PlaybackDiagnostics();
      mockRenderer.diagnostics = { session, panelId: "image" };
      const panel = session.panel("image", mockUserData.topic);
      let resolve!: (result: AwaitTargetFrameResult) => void;
      const late = new MockVideoFrame() as unknown as VideoFrame;
      const target = videoFrameEvent(1n, 1, "key");
      const awaitTargetFrame = jest.fn(
        async () =>
          await new Promise<AwaitTargetFrameResult>((done) => {
            resolve = done;
          }),
      );
      const renderable = new TestVideoBatchRenderable({
        decodeVideoFrames: makeDecodeVideoFramesMock([undefined]),
        awaitTargetFrame,
        terminate: jest.fn(),
      } as unknown as WorkerImageDecoder);
      await expect(
        renderable.setCompressedVideoFrames([target], {
          retainLateTarget: true,
          anyFrameTimeoutMs,
        }),
      ).resolves.toMatchObject({ reason: "timeout" });
      expect(awaitTargetFrame).toHaveBeenCalledWith({ requestId: 1, timeoutMs: anyFrameTimeoutMs });
      expect(panel.decodeMs).toBeUndefined();
      resolve({
        type: "TargetFrame",
        requestId: 1,
        frame: late,
        receiveTime: 1n,
        originalTimestamp: 1n,
      });
      await flushPromises();
      expect(renderable.getDecodedImage()).toBeUndefined();
      commit();
      expect(renderable.getDecodedImage()).toBe(late);
      expect(panel.decodeMs).toBeGreaterThanOrEqual(0);
      renderable.dispose();
    },
  );

  it("closes a seek late correction after generation invalidation", async () => {
    let resolve!: (result: AwaitTargetFrameResult) => void;
    const late = new MockVideoFrame() as unknown as VideoFrame;
    const renderable = new TestVideoBatchRenderable({
      decodeVideoFrames: makeDecodeVideoFramesMock([undefined]),
      awaitTargetFrame: async () =>
        await new Promise<AwaitTargetFrameResult>((done) => {
          resolve = done;
        }),
      resetVideoDecoder: jest.fn(async () => {}),
      terminate: jest.fn(),
    } as unknown as WorkerImageDecoder);
    await renderable.setCompressedVideoFrames([videoFrameEvent(1n, 1, "key")], {
      retainLateTarget: true,
    });
    renderable.resetForSeek();
    resolve({
      type: "TargetFrame",
      requestId: 1,
      frame: late,
      receiveTime: 1n,
      originalTimestamp: 1n,
    });
    await flushPromises();
    commit();
    expect((late as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
    expect(renderable.getDecodedImage()).toBeUndefined();
    renderable.dispose();
  });
  it("cancels a seek late target and closes a reply racing that cancellation", async () => {
    let resolve!: (result: AwaitTargetFrameResult) => void;
    const late = new MockVideoFrame() as unknown as VideoFrame;
    const cancelTargetFrame = jest.fn(async () => {});
    const renderable = new TestVideoBatchRenderable({
      decodeVideoFrames: makeDecodeVideoFramesMock([undefined]),
      awaitTargetFrame: async () =>
        await new Promise<AwaitTargetFrameResult>((done) => {
          resolve = done;
        }),
      cancelTargetFrame,
      terminate: jest.fn(),
    } as unknown as WorkerImageDecoder);
    await renderable.setCompressedVideoFrames([videoFrameEvent(1n, 1, "key")], {
      retainLateTarget: true,
    });
    renderable.cancelLateTargetFrame();
    expect(cancelTargetFrame).toHaveBeenCalledWith(1);
    resolve({
      type: "TargetFrame",
      requestId: 1,
      frame: late,
      receiveTime: 1n,
      originalTimestamp: 1n,
    });
    await flushPromises();
    commit();
    expect((late as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
    expect(renderable.getDecodedImage()).toBeUndefined();
    renderable.dispose();
  });
  it("should instantiate and set settings", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    expect(renderable).toBeInstanceOf(ImageRenderable);

    const newSettings = { ...IMAGE_RENDERABLE_DEFAULT_SETTINGS, distance: 2 };
    renderable.setSettings(newSettings);
    expect(renderable.userData.settings.distance).toBe(2);
  });

  it("preserves native pixels for a calibrated projection and supplies a stable consumer id", async () => {
    const frame = new MockVideoFrame(1920, 1080) as unknown as VideoFrame;
    const reference: RemoteVideoFrameReference = {
      timestamp: { sec: 1, nsec: 0 },
      duration: { sec: 0, nsec: 1 },
      frame_id: "camera",
      provider_id: "calibrated-mp4",
      rotation: 90,
    };
    const provider = { getFrame: jest.fn(async () => frame) };
    const unregister = registerRemoteVideoFrameProvider(reference.provider_id, provider);
    try {
      const renderable = new TestRemoteFrameRenderable();
      await expect(renderable.decodeRemoteFrame(reference)).resolves.toBe(frame);
      await expect(renderable.decodeRemoteFrame(reference)).resolves.toBe(frame);
      const otherRenderable = new TestRemoteFrameRenderable();
      await expect(otherRenderable.decodeRemoteFrame(reference)).resolves.toBe(frame);
      expect(provider.getFrame.mock.calls).toEqual([
        [reference.timestamp, `image-renderable-${renderable.id}`],
        [reference.timestamp, `image-renderable-${renderable.id}`],
        [reference.timestamp, `image-renderable-${otherRenderable.id}`],
      ]);
      expect(otherRenderable.id).not.toBe(renderable.id);
    } finally {
      unregister();
    }
  });

  it("does not start a new compressed video decode when display settings change", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, makeUserData());
    renderable.userData.image = sampleVideo;
    const setImage = jest.spyOn(renderable, "setImage").mockResolvedValue({ ok: true });

    renderable.setSettings({
      ...renderable.userData.settings,
      flatColor: "#ff0000",
    });

    expect(setImage).not.toHaveBeenCalled();
  });

  it("should set a new brightness value", () => {
    const newBrightnessValue = 1;
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });

    renderable.userData.texture = new THREE.Texture();
    renderable.userData.material = new THREE.ShaderMaterial();
    renderable.setSettings({ ...renderable.userData.settings, brightness: newBrightnessValue });
    renderable.userData.geometry = new THREE.PlaneGeometry();

    expect(renderable.userData.settings.brightness).toBe(newBrightnessValue);
  });

  it("should set a new contrast value", () => {
    const newContrastValue = 1;
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });

    renderable.userData.texture = new THREE.Texture();
    renderable.userData.material = new THREE.ShaderMaterial();
    renderable.setSettings({ ...renderable.userData.settings, contrast: newContrastValue });
    renderable.userData.geometry = new THREE.PlaneGeometry();

    expect(renderable.userData.settings.contrast).toBe(newContrastValue);
  });

  it("anchors the label at the projected image center until the mesh is removed", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, makeUserData());
    const model = new PinholeCameraModel({
      width: 100,
      height: 100,
      binning_x: 0,
      binning_y: 0,
      D: [],
      distortion_model: "",
      K: [100, 0, 50, 0, 100, 50, 0, 0, 1],
      P: [100, 0, 50, 0, 0, 100, 50, 0, 0, 0, 1, 0],
      R: [],
      roi: {
        x_offset: 0,
        y_offset: 0,
        height: 0,
        width: 0,
        do_rectify: false,
      },
    });
    renderable.setCameraModel(model);
    expect(renderable.userData.cameraModel).toBe(model);
    renderable.userData.texture = new THREE.Texture();
    renderable.position.set(1, 2, 3);
    renderable.rotation.y = Math.PI / 2;
    const anchor = new THREE.Vector3();
    for (const distance of [10, 2]) {
      renderable.setSettings({ ...renderable.userData.settings, distance });
      renderable.update();
      expect(renderable.getLabelWorldPosition(anchor)).toBe(anchor);
      expect(anchor.x).toBeCloseTo(1 + distance - 0.001);
      expect(anchor.y).toBeCloseTo(2);
      expect(anchor.z).toBeCloseTo(3);
    }

    renderable.setSettings({ ...renderable.userData.settings, cameraInfoTopic: "/other" });
    expect(renderable.getLabelWorldPosition(anchor)).toBeUndefined();
    renderable.dispose();
  });
});
describe("ImageRenderable error handling", () => {
  let originalVideoFrame: unknown;

  beforeAll(() => {
    const globals = globalThis as unknown as { VideoFrame?: unknown };
    originalVideoFrame = globals.VideoFrame;
    globals.VideoFrame = MockVideoFrame;
  });

  afterAll(() => {
    const globals = globalThis as unknown as { VideoFrame?: unknown };
    globals.VideoFrame = originalVideoFrame;
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });
  it("should call renderer error methods on addError", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, {
      ...mockUserData,
    });

    const mockErrorKey = "test error key";
    const mockErrorMessage = "test error message";

    // @ts-expect-error addError is protected, but ok to use on tests
    renderable.addError(mockErrorKey, mockErrorMessage);

    expect(mockAdd).toHaveBeenCalledWith(
      ["imageMode", "imageTopic"],
      mockErrorKey,
      mockErrorMessage,
    );
    expect(mockAddToTopic).toHaveBeenCalledWith(mockUserData.topic, mockErrorKey, mockErrorMessage);
  });

  it("should not call addError in case of renderable is disposed", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, {
      ...mockUserData,
    });

    renderable.dispose();

    // @ts-expect-error addError is protected, but ok to use on tests
    renderable.addError("test error key", "test error message");

    expect(mockAdd).not.toHaveBeenCalled();
    expect(mockAddToTopic).not.toHaveBeenCalled();
  });

  it("should call renderer error methods on removeError", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });

    // @ts-expect-error removeError is protected, but ok to use on tests
    renderable.removeError("decode");
    expect(mockRemove).toHaveBeenCalledWith(["imageMode", "imageTopic"], "decode");
    expect(mockRemoveFromTopic).toHaveBeenCalledWith(mockUserData.topic, "decode");
  });

  it("reuses WebGL2 material/uniforms on video frame swaps, respects canCommitNow hold guard, and closes VideoFrames exactly once", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, {
      ...mockUserData,
    });
    const makeEvent = (sec: number): CompressedVideoFrameEvent => ({
      topic: mockUserData.topic,
      schemaName: "foxglove.CompressedVideo",
      receiveTime: { sec, nsec: 0 },
      sizeInBytes: 10,
      message: {
        timestamp: { sec, nsec: 0 },
        frame_id: "camera",
        format: "h264",
        data: new Uint8Array([0, 0, 0, 1, 0x65]),
      },
    });

    const vf1 = new MockVideoFrame(640, 480);
    const vf2 = new MockVideoFrame(640, 480);
    const closed1 = jest.fn();
    const closed2 = jest.fn();
    let allowCommit1 = false;

    renderable.stagePreDecodedVideoFrame({
      frame: vf1 as unknown as VideoFrame,
      event: makeEvent(1),
      commitId: 1,
      canCommitNow: () => allowCommit1,
      onFrameClosed: closed1,
    });

    // Unrelated startFrame while commit barrier is still active must HOLD candidate without closing it!
    emitter.emit("startFrame", 1_000_000_000n, mockRenderer);
    expect(vf1.close).not.toHaveBeenCalled();
    expect(closed1).not.toHaveBeenCalled();
    expect(renderable.getDecodedImage()).toBeUndefined();

    // Barrier releases -> frame 1 commits and stays open while displayed!
    allowCommit1 = true;
    emitter.emit("startFrame", 1_000_000_000n, mockRenderer);
    expect(renderable.getDecodedImage()).toBe(vf1);
    expect(vf1.close).not.toHaveBeenCalled();
    const firstMaterial = renderable.userData.material!;
    expect(firstMaterial).toBeDefined();
    const versionAfterFirstFrame = firstMaterial.version;

    // Stage frame 2 (same dimensions) -> reuses material & uniforms in-place without recompiling shader!
    renderable.stagePreDecodedVideoFrame({
      frame: vf2 as unknown as VideoFrame,
      event: makeEvent(2),
      commitId: 2,
      canCommitNow: () => true,
      onFrameClosed: closed2,
    });
    emitter.emit("startFrame", 2_000_000_000n, mockRenderer);
    expect(renderable.getDecodedImage()).toBe(vf2);
    expect(renderable.userData.material).toBe(firstMaterial);
    // Material.version increments only if material.needsUpdate = true is assigned (shader recompile).
    expect(firstMaterial.version).toBe(versionAfterFirstFrame);
    // Previous displayed VideoFrame was closed exactly once upon swap!
    expect(vf1.close).toHaveBeenCalledTimes(1);
    expect(closed1).toHaveBeenCalledTimes(1);
    expect(vf2.close).not.toHaveBeenCalled();

    // clearDisplayedVideoFrame closes vf2 cleanly (used by clear_on_stale / no_frame_before_t).
    renderable.clearDisplayedVideoFrame();
    expect(vf2.close).toHaveBeenCalledTimes(1);
    expect(closed2).toHaveBeenCalledTimes(1);
    expect(renderable.getDecodedImage()).toBeUndefined();

    renderable.dispose();
    // Dispose does not double-close vf2!
    expect(closed2).toHaveBeenCalledTimes(1);
  });

  it("drops and closes pre-decoded VideoFrames without painting when isRequestCurrent returns false (Bug 7)", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, {
      ...mockUserData,
    });
    const makeEvent = (sec: number): CompressedVideoFrameEvent => ({
      topic: mockUserData.topic,
      schemaName: "foxglove.CompressedVideo",
      receiveTime: { sec, nsec: 0 },
      sizeInBytes: 10,
      message: {
        timestamp: { sec, nsec: 0 },
        frame_id: "camera",
        format: "h264",
        data: new Uint8Array([0, 0, 0, 1, 0x65]),
      },
    });

    // Case 1: Already cancelled when stagePreDecodedVideoFrame is called.
    const vfAlreadyCancelled = new MockVideoFrame(640, 480);
    const closedAlready = jest.fn();
    renderable.stagePreDecodedVideoFrame({
      frame: vfAlreadyCancelled as unknown as VideoFrame,
      event: makeEvent(1),
      commitId: 10,
      canCommitNow: () => true,
      isRequestCurrent: () => false,
      onFrameClosed: closedAlready,
    });
    expect(vfAlreadyCancelled.close).toHaveBeenCalledTimes(1);
    expect(closedAlready).toHaveBeenCalledTimes(1);
    expect(renderable.getDecodedImage()).toBeUndefined();

    // Case 2: Valid when staged, then cancelled before startFrame commits!
    const vfCancelledBeforeCommit = new MockVideoFrame(640, 480);
    const closedLater = jest.fn();
    let requestCurrent = true;
    renderable.stagePreDecodedVideoFrame({
      frame: vfCancelledBeforeCommit as unknown as VideoFrame,
      event: makeEvent(2),
      commitId: 11,
      canCommitNow: () => true,
      isRequestCurrent: () => requestCurrent,
      onFrameClosed: closedLater,
    });
    expect(vfCancelledBeforeCommit.close).not.toHaveBeenCalled();

    // Cancel commit (e.g. seek/disable/dispose happened before rAF) -> startFrame MUST drop & close!
    requestCurrent = false;
    emitter.emit("startFrame", 2_000_000_000n, mockRenderer);
    expect(vfCancelledBeforeCommit.close).toHaveBeenCalledTimes(1);
    expect(closedLater).toHaveBeenCalledTimes(1);
    expect(renderable.getDecodedImage()).toBeUndefined();

    renderable.dispose();
    expect(closedLater).toHaveBeenCalledTimes(1);
  });

  it("uses 2-triangle (1x1) plane geometry for undistorted planar images and 100x100 for distorted cameras", () => {
    const undistortedModel = new PinholeCameraModel({
      width: 640,
      height: 480,
      distortion_model: "plumb_bob",
      D: [0, 0, 0, 0, 0],
      K: [500, 0, 320, 0, 500, 240, 0, 0, 1],
      R: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      P: [500, 0, 320, 0, 0, 500, 240, 0, 0, 0, 1, 0],
      binning_x: 0,
      binning_y: 0,
      roi: { x_offset: 0, y_offset: 0, height: 0, width: 0, do_rectify: false },
    });
    const distortedModel = new PinholeCameraModel({
      width: 640,
      height: 480,
      distortion_model: "plumb_bob",
      D: [-0.25, 0.05, 0, 0, 0],
      K: [500, 0, 320, 0, 500, 240, 0, 0, 1],
      R: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      P: [500, 0, 320, 0, 0, 500, 240, 0, 0, 0, 1, 0],
      binning_x: 0,
      binning_y: 0,
      roi: { x_offset: 0, y_offset: 0, height: 0, width: 0, do_rectify: false },
    });

    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, {
      ...makeUserData(),
      settings: { ...IMAGE_RENDERABLE_DEFAULT_SETTINGS, visible: true, planarProjectionFactor: 1 },
    });

    renderable.setCameraModel(undistortedModel);
    renderable.update();
    expect(renderable.userData.geometry?.getAttribute("position").count).toBe(4);

    renderable.setCameraModel(distortedModel);
    renderable.update();
    expect(renderable.userData.geometry?.getAttribute("position").count).toBe(101 * 101);

    renderable.dispose();
  });

  it("closes uploaded VideoFrames via texture.onUpdate during active playback without double-closing or reallocating texture", () => {
    const isStoppedSpy = jest.spyOn(mockRenderer, "isPlaybackStopped").mockReturnValue(false);

    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, makeUserData());
    const makeEvent = (sec: number): CompressedVideoFrameEvent => ({
      topic: mockUserData.topic,
      schemaName: "foxglove.CompressedVideo",
      receiveTime: { sec, nsec: 0 },
      sizeInBytes: 10,
      message: {
        timestamp: { sec, nsec: 0 },
        frame_id: "camera",
        format: "h264",
        data: new Uint8Array([0, 0, 0, 1, 0x65]),
      },
    });

    const vf1 = new MockVideoFrame(1280, 720);
    const closed1 = jest.fn();
    renderable.stagePreDecodedVideoFrame({
      frame: vf1 as unknown as VideoFrame,
      event: makeEvent(1),
      commitId: 1,
      canCommitNow: () => true,
      onFrameClosed: closed1,
    });
    emitter.emit("startFrame", 1_000_000_000n, mockRenderer);
    const firstTexture = renderable.userData.texture!;
    expect(firstTexture.onUpdate).toBeDefined();

    // Simulate Three.js WebGLTextures post-upload callback while playing -> releases HW frame immediately!
    firstTexture.onUpdate();
    expect(vf1.close).toHaveBeenCalledTimes(1);
    expect(closed1).toHaveBeenCalledTimes(1);
    expect(renderable.getDecodedImage()).toBeUndefined();

    // Next frame at identical 1280x720 reuses the same THREE.Texture (cached #textureWidth/#textureHeight)
    // and NEVER double-closes vf1!
    const vf2 = new MockVideoFrame(1280, 720);
    const closed2 = jest.fn();
    renderable.stagePreDecodedVideoFrame({
      frame: vf2 as unknown as VideoFrame,
      event: makeEvent(2),
      commitId: 2,
      canCommitNow: () => true,
      onFrameClosed: closed2,
    });
    emitter.emit("startFrame", 2_000_000_000n, mockRenderer);
    expect(renderable.userData.texture).toBe(firstTexture);
    expect(vf1.close).toHaveBeenCalledTimes(1);
    expect(closed1).toHaveBeenCalledTimes(1);

    // When paused (isPlaybackStopped === true), texture.onUpdate retains the VideoFrame for download/capture
    isStoppedSpy.mockReturnValue(true);
    firstTexture.onUpdate();
    expect(vf2.close).not.toHaveBeenCalled();
    expect(renderable.getDecodedImage()).toBe(vf2);

    renderable.dispose();
    expect(vf2.close).toHaveBeenCalledTimes(1);
    expect(closed2).toHaveBeenCalledTimes(1);
    isStoppedSpy.mockRestore();
  });
});
