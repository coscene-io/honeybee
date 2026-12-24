/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import EventEmitter from "eventemitter3";
import i18n from "i18next";

import { H264 } from "@foxglove/den/video";
import { Time, toNanoSec } from "@foxglove/rostime";
import { Immutable, MessageEvent } from "@foxglove/studio";
import { HUDItemManager } from "@foxglove/studio-base/panels/ThreeDeeRender/HUDItemManager";
import {
  IRenderer,
  type RendererSubscriptionContext,
} from "@foxglove/studio-base/panels/ThreeDeeRender/IRenderer";
import {
  type CompressedVideoFrameEvent,
  ImageRenderable,
  ImageSetImageResult,
  ImageUserData,
  type SetCompressedVideoFramesOptions,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageRenderable";
import { SubscribeMessageRange } from "@foxglove/studio-base/players/types";
import { createPlaybackInteractionStateStore } from "@foxglove/studio-base/providers/PlaybackInteractionStateProvider";
import { createSegmentationMaskOverlay } from "@foxglove/studio-base/segmentation/imageSource";
import { MaskPlaneCache } from "@foxglove/studio-base/segmentation/maskOverlay/maskPlaneCache";
import { createSegmentationPanelBridge } from "@foxglove/studio-base/segmentation/panelBridge";
import type { ParticipantRegistrationOptions } from "@foxglove/studio-base/services/videoSync/SyncPresentationCoordinator";

import { ImageMode } from "./ImageMode";
import {
  IMessageHandler,
  MessageRenderState,
  WAITING_FOR_IMAGE_EMPTY_HUD_ITEM,
  WAITING_FOR_IMAGE_NOTICE_HUD_ITEM,
} from "./MessageHandler";
import { ConfigWithDefaults } from "./types";
import { AnyImage, CompressedVideo } from "../Images/ImageTypes";

function timeFromNanoseconds(timestamp: bigint): Time {
  return {
    sec: Number(timestamp / 1_000_000_000n),
    nsec: Number(timestamp % 1_000_000_000n),
  };
}

function makeVideoMessage(timestamp: bigint, type: "key" | "delta"): MessageEvent<CompressedVideo> {
  return {
    topic: "/camera",
    schemaName: "foxglove.CompressedVideo",
    receiveTime: timeFromNanoseconds(timestamp),
    message: {
      timestamp: timeFromNanoseconds(timestamp),
      frame_id: "camera",
      format: "h264",
      data: new Uint8Array([type === "key" ? 0x65 : 0x41]),
    },
    sizeInBytes: 1,
  };
}

function makeRawImageMessage(timestamp: bigint): MessageEvent<AnyImage> {
  const time = timeFromNanoseconds(timestamp);
  return {
    topic: "/camera",
    schemaName: "foxglove.RawImage",
    receiveTime: time,
    message: {
      timestamp: time,
      frame_id: "camera",
      width: 1,
      height: 1,
      encoding: "mono8",
      step: 1,
      data: new Uint8Array([0]),
    },
    sizeInBytes: 1,
  };
}

function timestampFromImage(image: AnyImage): Time {
  return "header" in image ? image.header.stamp : image.timestamp;
}

async function flushAsyncWork(): Promise<void> {
  for (let i = 0; i < 24; i++) {
    await Promise.resolve();
  }
}

const PLAYBACK_CONTEXT: RendererSubscriptionContext = {
  didSeek: false,
};

const SEEK_CONTEXT: RendererSubscriptionContext = {
  ...PLAYBACK_CONTEXT,
  didSeek: true,
};

class FakeMessageHandler implements IMessageHandler {
  public readonly canDisplayImage: IMessageHandler["canDisplayImage"] = jest.fn(() => true);
  public readonly handleRosRawImage: IMessageHandler["handleRosRawImage"] = jest.fn();
  public readonly handleRosCompressedImage: IMessageHandler["handleRosCompressedImage"] = jest.fn();
  public readonly handleRawImage: IMessageHandler["handleRawImage"] = jest.fn();
  public readonly handleCompressedImage: IMessageHandler["handleCompressedImage"] = jest.fn();
  public readonly handleCompressedVideo: IMessageHandler["handleCompressedVideo"] = jest.fn();
  public readonly recordCompressedVideo: IMessageHandler["recordCompressedVideo"] = jest.fn();
  public readonly recordCompressedVideoFrames: IMessageHandler["recordCompressedVideoFrames"] =
    jest.fn((messageEvents) => {
      for (const messageEvent of messageEvents) {
        this.recordCompressedVideo(messageEvent);
      }
    });
  public readonly handleRemoteVideoFrameReference: IMessageHandler["handleRemoteVideoFrameReference"] =
    jest.fn();
  public readonly updateImageState: IMessageHandler["updateImageState"] = jest.fn();
  public readonly handleCameraInfo: IMessageHandler["handleCameraInfo"] = jest.fn();
  public readonly handleAnnotations: IMessageHandler["handleAnnotations"] = jest.fn();
  public readonly setConfig: IMessageHandler["setConfig"] = jest.fn();
  public readonly clear: IMessageHandler["clear"] = jest.fn();
  public readonly getRenderStateAndUpdateHUD: IMessageHandler["getRenderStateAndUpdateHUD"] =
    jest.fn((): MessageRenderState => ({ annotationsByTopic: new Map() }));
  public readonly refreshHUD: IMessageHandler["refreshHUD"] = jest.fn();
  public readonly setAvailableAnnotationTopics: IMessageHandler["setAvailableAnnotationTopics"] =
    jest.fn();

  #listeners: Parameters<IMessageHandler["addListener"]>[0][] = [];

  public addListener(listener: Parameters<IMessageHandler["addListener"]>[0]): void {
    this.#listeners.push(listener);
  }

  public removeListener(listener: Parameters<IMessageHandler["addListener"]>[0]): void {
    this.#listeners = this.#listeners.filter((existing) => existing !== listener);
  }

  public emitState(newState: MessageRenderState, oldState: MessageRenderState | undefined): void {
    for (const listener of this.#listeners) {
      listener(newState, oldState);
    }
  }
}

class EmittingUpdateImageStateMessageHandler extends FakeMessageHandler {
  public override readonly updateImageState: IMessageHandler["updateImageState"] = jest.fn(
    (messageEvent, image) => {
      this.emitState({ image: { ...messageEvent, message: image } }, undefined);
    },
  );
}

class SynchronizingCompressedVideoMessageHandler extends FakeMessageHandler {
  public override readonly canDisplayImage: IMessageHandler["canDisplayImage"] = jest.fn(
    (event) => this.target?.message.data === (event.message as CompressedVideo).data,
  );
  public target: MessageEvent<CompressedVideo> | undefined;
  #matchedTarget: MessageEvent<CompressedVideo> | undefined;

  public completeTarget(target: MessageEvent<CompressedVideo>): void {
    this.target = target;
    this.#matchedTarget = target;
  }

  public override readonly recordCompressedVideo: IMessageHandler["recordCompressedVideo"] =
    jest.fn((messageEvent) => {
      const timestamp = messageEvent.message.timestamp;
      if (
        this.target != undefined &&
        timestamp?.sec != undefined &&
        timestamp.nsec != undefined &&
        toNanoSec(this.target.message.timestamp) === toNanoSec(timestamp as Time)
      ) {
        this.#matchedTarget = this.target;
      }
    });

  public override readonly getRenderStateAndUpdateHUD: IMessageHandler["getRenderStateAndUpdateHUD"] =
    jest.fn((): MessageRenderState => ({
      image: this.#matchedTarget,
      annotationsByTopic: new Map(),
    }));
}

class PlaybackCompressedVideoMessageHandler extends FakeMessageHandler {
  public override readonly handleCompressedVideo: IMessageHandler["handleCompressedVideo"] =
    jest.fn((messageEvent) => {
      this.emitState({ image: messageEvent as MessageEvent<AnyImage> }, undefined);
    });
}

class TestImageRenderable extends ImageRenderable {
  public readonly setImageCalls: AnyImage[] = [];
  public readonly setCompressedVideoFrameBatches: AnyImage[][] = [];
  public readonly setCompressedVideoFrameOptions: (SetCompressedVideoFramesOptions | undefined)[] =
    [];
  public resetForSeekCalls = 0;
  public disposed = false;

  public constructor(
    topicName: string,
    renderer: IRenderer,
    userData: ImageUserData,
    private readonly nextDisplayResult?: () => ImageSetImageResult | undefined,
  ) {
    super(topicName, renderer, userData);
  }

  public override async setImage(
    image: AnyImage,
    _resizeWidth?: number,
    _onDecoded?: () => void,
  ): Promise<ImageSetImageResult> {
    this.userData.image = image;
    this.setImageCalls.push(image);
    return { ok: true };
  }

  public override async setCompressedVideoFrames(
    frames: readonly CompressedVideoFrameEvent[],
    options?: SetCompressedVideoFramesOptions,
  ): Promise<ImageSetImageResult> {
    const targetFrame = frames[frames.length - 1];
    if (targetFrame == undefined) {
      return { ok: false, reason: "failed" };
    }

    this.userData.image = targetFrame.message;
    this.setCompressedVideoFrameBatches.push(frames.map((frame) => frame.message));
    this.setCompressedVideoFrameOptions.push(options);
    const configuredResult = this.nextDisplayResult?.();
    if (configuredResult != undefined) {
      return configuredResult;
    }
    options?.onDecoded?.();
    options?.updateImageState?.(targetFrame);
    return { ok: true };
  }

  public override resetForSeek(): void {
    this.resetForSeekCalls++;
  }

  public override dispose(): void {
    this.disposed = true;
    super.dispose();
  }
}

let nextMessageHandler: IMessageHandler | undefined;

class TestImageMode extends ImageMode {
  public readonly createdRenderables: TestImageRenderable[] = [];
  public readonly displayResults: ImageSetImageResult[] = [];

  protected override initMessageHandler(config: Immutable<ConfigWithDefaults>): IMessageHandler {
    if (nextMessageHandler != undefined) {
      return nextMessageHandler;
    }
    return super.initMessageHandler(config);
  }

  protected override initRenderable(topicName: string, userData: ImageUserData): ImageRenderable {
    const renderable = new TestImageRenderable(topicName, this.renderer, userData, () =>
      this.displayResults.shift(),
    );
    this.createdRenderables.push(renderable);
    return renderable;
  }

  public currentImageRenderable(): TestImageRenderable | undefined {
    return this.imageRenderable as TestImageRenderable | undefined;
  }
}

function makeRenderer(
  options: {
    topics?: { name: string; schemaName: string }[];
    imageTopic?: string;
    synchronize?: boolean;
  } = {},
): IRenderer {
  const emitter = new EventEmitter();
  const topics = options.topics ?? [{ name: "/camera", schemaName: "foxglove.CompressedVideo" }];
  const config = {
    cameraState: {},
    followTf: undefined,
    followMode: "follow-none",
    scene: {},
    publish: {},
    transforms: {},
    topics: {},
    layers: {},
    imageMode: {
      imageTopic: options.imageTopic ?? "/camera",
      synchronize: options.synchronize ?? false,
    },
  };

  return Object.assign(emitter, {
    config,
    topics,
    topicsByName: new Map(topics.map((topic) => [topic.name, topic])),
    currentTime: 100_000_000n,
    startTime: 0n,
    isPlaybackStopped: () => false,
    getPlaybackIsPlaying: () => true,
    subscribeMessageRange: undefined,
    input: {
      canvasSize: { width: 640, height: 480 },
      on: jest.fn(),
      trackDrag: jest.fn(),
    },
    settings: {
      errors: {
        add: jest.fn(),
        addToTopic: jest.fn(),
        clear: jest.fn(),
        clearPath: jest.fn(),
        errorIfFalse: jest.fn(),
        errors: {
          errorAtPath: jest.fn(),
        },
        off: jest.fn(),
        on: jest.fn(),
        remove: jest.fn(),
        removeFromTopic: jest.fn(),
      },
      setNodesForKey: jest.fn(),
    },
    hud: new HUDItemManager(jest.fn()),
    labelPool: {},
    getPixelRatio: jest.fn(() => 1),
    normalizeFrameId: jest.fn((frameId: string) => frameId),
    queueAnimationFrame: jest.fn(),
    setFollowFrameId: jest.fn(),
    updateConfig: jest.fn((updateHandler: (draft: typeof config) => void) => {
      updateHandler(config);
    }),
    enableImageOnlySubscriptionMode: jest.fn(),
    disableImageOnlySubscriptionMode: jest.fn(),
  }) as unknown as IRenderer;
}

function schemaSubscription(imageMode: ImageMode, schemaName: string) {
  const subscription = imageMode
    .getSubscriptions()
    .find((entry) => entry.type === "schema" && entry.schemaNames.has(schemaName))?.subscription;
  if (subscription == undefined) {
    throw new Error(`Missing ${schemaName} subscription`);
  }
  return subscription;
}

function compressedVideoSubscription(imageMode: ImageMode) {
  return schemaSubscription(imageMode, "foxglove.CompressedVideo");
}

function synchronizeSettingsField(imageMode: ImageMode) {
  const field = imageMode.settingsNodes()[0]?.node.fields?.synchronize;
  if (field?.input !== "boolean") {
    throw new Error("Missing synchronize settings field");
  }
  return field;
}

describe("ImageMode settings language", () => {
  it("refreshes settings on language changes and unsubscribes on disposal", () => {
    const imageMode = new TestImageMode(makeRenderer({ synchronize: true }));
    const update = jest.spyOn(imageMode, "updateSettingsTree");
    i18n.emit("languageChanged", "zh");
    expect(update).toHaveBeenCalledTimes(1);
    imageMode.dispose();
    update.mockClear();
    i18n.emit("languageChanged", "en");
    expect(update).not.toHaveBeenCalled();
  });
});

describe("ImageMode compressed video seek replay", () => {
  beforeEach(() => {
    jest.spyOn(H264, "IsAnnexB").mockReturnValue(true);
    jest.spyOn(H264, "IsKeyframe").mockImplementation((data) => data[0] === 0x65);
    jest.spyOn(H264, "GetFrameInfo").mockImplementation((data) => ({
      isKeyFrame: data[0] === 0x65,
      mayNeedRewrite: false,
    }));
  });

  afterEach(() => {
    nextMessageHandler = undefined;
    jest.restoreAllMocks();
  });

  it("keeps a static-image tick pending until its image decode settles", async () => {
    const handler = new FakeMessageHandler();
    nextMessageHandler = handler;
    let release!: (result: ImageSetImageResult) => void;
    const decode = new Promise<ImageSetImageResult>((resolve) => {
      release = resolve;
    });
    const spy = jest.spyOn(TestImageRenderable.prototype, "setImage").mockReturnValueOnce(decode);
    const imageMode = new TestImageMode(
      makeRenderer({ topics: [{ name: "/camera", schemaName: "foxglove.RawImage" }] }),
    );
    handler.emitState({ image: makeRawImageMessage(1n) }, undefined);
    let completed = false;
    const work = Promise.resolve(
      compressedVideoSubscription(imageMode).processQueue?.([], PLAYBACK_CONTEXT),
    ).then(() => {
      completed = true;
    });
    await flushAsyncWork();
    expect(completed).toBe(false);
    release({ ok: true });
    await work;
    expect(completed).toBe(true);
    spy.mockRestore();
    imageMode.dispose();
  });

  it("restores legacy synchronize=true for compressed video topics", () => {
    const imageMode = new TestImageMode(makeRenderer({ synchronize: true }));

    expect(synchronizeSettingsField(imageMode)).toMatchObject({
      value: true,
    });
  });

  it("applies externally supplied synchronization config to the message handler", () => {
    const messageHandler = new FakeMessageHandler();
    nextMessageHandler = messageHandler;
    const renderer = makeRenderer();
    new TestImageMode(renderer);

    renderer.config = {
      ...renderer.config,
      imageMode: { ...renderer.config.imageMode, synchronize: true },
    };
    renderer.emit("configApplied", renderer);

    expect(messageHandler.setConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({ synchronize: true }),
    );
  });

  it("captures original decoded frame pixels for segmentation independently of viewport transforms", async () => {
    const imageMode = new TestImageMode(makeRenderer());
    expect(imageMode.captureSegmentationImage()).toBeUndefined();
    void compressedVideoSubscription(imageMode).processQueue?.(
      [makeVideoMessage(0n, "key")],
      PLAYBACK_CONTEXT,
    );
    await flushAsyncWork();
    const renderable = imageMode.currentImageRenderable()!;
    const pixels = new ImageData(8, 4);
    const decoded = jest.spyOn(renderable, "getDecodedImage").mockReturnValue(pixels);
    renderable.userData.displayedFrameState = {
      image: makeVideoMessage(0n, "key").message,
      receiveTime: 0n,
    };
    const encode = jest
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockImplementation(function (this: HTMLCanvasElement) {
        expect(this.width).toBe(8);
        expect(this.height).toBe(4);
        return "data:image/png;base64,original-decoded-frame";
      });
    expect(imageMode.captureSegmentationImageMetadata()).toMatchObject({
      timestamp: { sec: 0, nsec: 0 },
      receiveTime: { sec: 0, nsec: 0 },
      topic: "/camera",
      decodedIdentity: renderable.userData.displayedFrameState,
    });
    expect(encode).not.toHaveBeenCalled();
    expect(imageMode.captureSegmentationImage()).toMatchObject({
      timestamp: { sec: 0, nsec: 0 },
      receiveTime: { sec: 0, nsec: 0 },
      topic: "/camera",
      decodedIdentity: renderable.userData.displayedFrameState,
    });
    expect(imageMode.captureSegmentationImage()!.encodeImageUrl()).toBe(
      "data:image/png;base64,original-decoded-frame",
    );
    // A newer requested message must not relabel the old displayed pixels.
    renderable.userData.image = makeVideoMessage(900n, "delta").message;
    expect(imageMode.captureSegmentationImage()?.timestamp).toEqual({ sec: 0, nsec: 0 });
    imageMode.handleSeek();
    expect(imageMode.captureSegmentationImageMetadata()).toBeUndefined();
    expect(imageMode.captureSegmentationImage()).toBeUndefined();
    decoded.mockReturnValue(new ImageData(8, 4));
    renderable.userData.displayedFrameState = {
      image: makeVideoMessage(900n, "key").message,
      receiveTime: 900n,
    };
    const next = imageMode.captureSegmentationImage()!;
    expect(next.timestamp).toEqual({ sec: 0, nsec: 900 });
    next.encodeImageUrl();
    expect(encode).toHaveBeenLastCalledWith("image/png");
    expect(encode).toHaveBeenCalledTimes(2);
    imageMode.dispose();
  });

  it("blocks the pre-seek image before the connected editor's first capture", async () => {
    const imageMode = new TestImageMode(makeRenderer());
    const bridge = createSegmentationPanelBridge({
      maskOverlay: createSegmentationMaskOverlay(),
      maskPlanes: { get: () => new MaskPlaneCache(undefined), dispose: () => {} },
    });
    imageMode.setSegmentationBridge(bridge);
    const initial = makeVideoMessage(0n, "key");
    await compressedVideoSubscription(imageMode).processQueue?.([initial], PLAYBACK_CONTEXT);
    const renderable = imageMode.currentImageRenderable()!;
    const decoded = jest.spyOn(renderable, "getDecodedImage").mockReturnValue(new ImageData(8, 4));
    // Keep the old frame available in the test double so the capture guard must reject it.
    jest.spyOn(renderable, "invalidateImage").mockImplementation(() => {});
    renderable.userData.displayedFrameState = { image: initial.message, receiveTime: 0n };

    imageMode.handleSeek();
    expect(imageMode.captureSegmentationImageMetadata()).toBeUndefined();

    const sought = makeVideoMessage(900n, "key");
    decoded.mockReturnValue(new ImageData(8, 4));
    renderable.userData.displayedFrameState = { image: sought.message, receiveTime: 900n };
    expect(imageMode.captureSegmentationImageMetadata()?.receiveTime).toEqual(sought.receiveTime);
    imageMode.dispose();
  });

  it("clears capture blocking on disconnect and does not block on the next seek", async () => {
    const imageMode = new TestImageMode(makeRenderer());
    const bridge = createSegmentationPanelBridge({
      maskOverlay: createSegmentationMaskOverlay(),
      maskPlanes: { get: () => new MaskPlaneCache(undefined), dispose: () => {} },
    });
    imageMode.setSegmentationBridge(bridge);
    const frame = makeVideoMessage(0n, "key");
    await compressedVideoSubscription(imageMode).processQueue?.([frame], PLAYBACK_CONTEXT);
    const renderable = imageMode.currentImageRenderable()!;
    const pixels = new ImageData(8, 4);
    const decoded = jest.spyOn(renderable, "getDecodedImage").mockReturnValue(pixels);
    // Keep the old frame available in the test double to observe capture blocking directly.
    jest.spyOn(renderable, "invalidateImage").mockImplementation(() => {});
    renderable.userData.displayedFrameState = { image: frame.message, receiveTime: 0n };
    expect(imageMode.captureSegmentationImageMetadata()?.decodedIdentity).toBe(
      renderable.userData.displayedFrameState,
    );

    imageMode.handleSeek();
    expect(imageMode.captureSegmentationImageMetadata()).toBeUndefined();
    imageMode.setSegmentationBridge(undefined);
    decoded.mockClear();
    imageMode.handleSeek();
    expect(decoded).not.toHaveBeenCalled();
    expect(imageMode.captureSegmentationImageMetadata()?.decodedIdentity).toBe(
      renderable.userData.displayedFrameState,
    );
    imageMode.dispose();
  });

  it("encodes the PNG only when the editor asks for it, once per decoded frame", async () => {
    const imageMode = new TestImageMode(makeRenderer());
    void compressedVideoSubscription(imageMode).processQueue?.(
      [makeVideoMessage(0n, "key")],
      PLAYBACK_CONTEXT,
    );
    await flushAsyncWork();
    const renderable = imageMode.currentImageRenderable()!;
    jest.spyOn(renderable, "getDecodedImage").mockReturnValue(new ImageData(8, 4));
    renderable.userData.displayedFrameState = {
      image: makeVideoMessage(0n, "key").message,
      receiveTime: 0n,
    };
    const encode = jest
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockReturnValue("data:image/png;base64,frame");
    encode.mockClear();
    const context = jest
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ putImageData: jest.fn() } as unknown as CanvasRenderingContext2D);

    const first = imageMode.captureSegmentationImage()!;
    const again = imageMode.captureSegmentationImage()!;
    expect(again).toBe(first);
    expect(encode).not.toHaveBeenCalled();
    expect(first.encodeImageUrl()).toBe("data:image/png;base64,frame");
    expect(again.encodeImageUrl()).toBe("data:image/png;base64,frame");
    expect(encode).toHaveBeenCalledTimes(1);
    imageMode.dispose();
    encode.mockRestore();
    context.mockRestore();
  });

  it("captures the paused frame although playback closed its pixels, and fetches them back", async () => {
    const event = makeVideoMessage(50n, "key");
    const frame = { close: jest.fn() } as unknown as VideoFrame;
    const requestFullResSnapshot = jest.fn(async () => ({ frame, event }));
    const renderer = makeRenderer();
    let stopped = false;
    renderer.isPlaybackStopped = () => stopped;
    const imageMode = new TestImageMode(renderer);
    void compressedVideoSubscription(imageMode).processQueue?.([event], PLAYBACK_CONTEXT);
    await flushAsyncWork();
    renderer.syncPanelId = "panel";
    renderer.syncCoordinator = {
      isTopicManaged: () => true,
      unregisterParticipant: jest.fn(),
      requestFullResSnapshot,
    } as unknown as IRenderer["syncCoordinator"];
    const renderable = imageMode.currentImageRenderable()!;
    // What playback leaves behind: a texture on screen, no pixels.
    const pixels = jest.spyOn(renderable, "getDecodedImage").mockReturnValue(undefined);
    jest.spyOn(renderable, "getDisplayedImageSize").mockReturnValue({ width: 8, height: 4 });
    const restore = jest
      .spyOn(renderable, "restoreDisplayedVideoFrame")
      .mockImplementation(() => pixels.mockReturnValue(new ImageData(8, 4)));
    renderable.userData.displayedFrameState = { image: event.message, receiveTime: 50n };

    expect(imageMode.captureSegmentationImageMetadata()).toMatchObject({
      receiveTime: { sec: 0, nsec: 50 },
      imageWidth: 8,
      imageHeight: 4,
    });
    imageMode.captureSegmentationImage();
    expect(requestFullResSnapshot).not.toHaveBeenCalled();

    stopped = true;
    const captured = imageMode.captureSegmentationImage()!;
    expect(captured.encodeImageUrl()).toBe("");
    imageMode.captureSegmentationImage();
    await flushAsyncWork();
    expect(requestFullResSnapshot).toHaveBeenCalledTimes(1);
    expect(requestFullResSnapshot).toHaveBeenCalledWith("/camera", 50n);
    expect(restore).toHaveBeenCalledWith(frame, undefined);
    const encode = jest
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockReturnValue("data:image/png;base64,paused");
    const context = jest
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ putImageData: jest.fn() } as unknown as CanvasRenderingContext2D);
    const again = imageMode.captureSegmentationImage()!;
    expect(again.decodedIdentity).toBe(captured.decodedIdentity);
    expect(again.encodeImageUrl()).toBe("data:image/png;base64,paused");
    encode.mockRestore();
    context.mockRestore();
    imageMode.dispose();
  });

  it("builds no mask layer without a bridge, or until the bridge has a mask source", () => {
    const renderer = makeRenderer();
    const imageMode = new TestImageMode(renderer);
    const layer = jest.fn(() => ({ update: jest.fn(), dispose: jest.fn() }));
    // The bridge supplies the layer: the Image panel's own code does not import it.
    const bridge = {
      ...createSegmentationPanelBridge({
        maskOverlay: createSegmentationMaskOverlay(),
        maskPlanes: { get: () => ({}) as never, dispose: () => {} },
      }),
      createMaskLayer: layer,
    };
    // A source with no bridge to carry it: this panel is not connected to the editor.
    bridge.maskOverlay.set({ frame: () => undefined, upcoming: () => [] });
    imageMode.startFrame(0n, "", "");
    expect(layer).not.toHaveBeenCalled();
    bridge.maskOverlay.set(undefined);

    imageMode.setSegmentationBridge(bridge);
    imageMode.startFrame(0n, "", "");
    expect(layer).not.toHaveBeenCalled();

    const queued = jest.mocked(renderer.queueAnimationFrame);
    queued.mockClear();
    bridge.maskOverlay.set({ frame: () => undefined, upcoming: () => [] });
    // The redraw lets a paused panel pick the masks up on its next frame.
    expect(queued).toHaveBeenCalled();
    imageMode.startFrame(0n, "", "");
    imageMode.startFrame(0n, "", "");
    expect(layer).toHaveBeenCalledTimes(1);

    imageMode.dispose();
    const instance = layer.mock.results[0]!.value as { dispose: jest.Mock };
    expect(instance.dispose).toHaveBeenCalled();
  });

  it("retains the displayed video when synchronization changes while paused", async () => {
    const renderer = makeRenderer();
    const imageMode = new TestImageMode(renderer);
    const subscription = compressedVideoSubscription(imageMode);
    const keyframe = makeVideoMessage(0n, "key");
    void subscription.processQueue?.([keyframe], PLAYBACK_CONTEXT);
    await flushAsyncWork();
    const displayedRenderable = imageMode.currentImageRenderable();

    renderer.config = {
      ...renderer.config,
      imageMode: { ...renderer.config.imageMode, synchronize: true },
    };
    renderer.emit("configApplied", renderer);

    expect(imageMode.currentImageRenderable()).toBe(displayedRenderable);
    expect(displayedRenderable?.disposed).toBe(false);
  });

  it("keeps the image free of warnings when the selected video stream declares B-frames", async () => {
    jest.spyOn(H264, "HasBFrames").mockReturnValue(true);
    const renderer = makeRenderer();
    const imageMode = new TestImageMode(renderer);

    void compressedVideoSubscription(imageMode).processQueue?.(
      [makeVideoMessage(0n, "key")],
      PLAYBACK_CONTEXT,
    );

    expect(renderer.hud.getHUDItems()).not.toContainEqual(
      expect.objectContaining({ id: "VIDEO_B_FRAMES:/camera", displayType: "notice" }),
    );
  });

  it("switches compressed video state when the configured topic changes externally", async () => {
    const renderer = makeRenderer({
      topics: [
        { name: "/camera", schemaName: "foxglove.CompressedVideo" },
        { name: "/camera2", schemaName: "foxglove.CompressedVideo" },
      ],
    });
    const imageMode = new TestImageMode(renderer);
    const subscription = compressedVideoSubscription(imageMode);
    const firstFrame = makeVideoMessage(0n, "key");
    void subscription.processQueue?.([firstFrame], PLAYBACK_CONTEXT);
    await flushAsyncWork();
    const previousRenderable = imageMode.currentImageRenderable();

    renderer.config = {
      ...renderer.config,
      imageMode: { ...renderer.config.imageMode, imageTopic: "/camera2" },
    };
    renderer.emit("configApplied", renderer);

    expect(previousRenderable?.disposed).toBe(true);
    expect(imageMode.currentImageRenderable()).toBeUndefined();

    const nextFrame = { ...makeVideoMessage(10_000_000n, "key"), topic: "/camera2" };
    void subscription.processQueue?.([nextFrame], PLAYBACK_CONTEXT);
    await flushAsyncWork();
    expect(imageMode.currentImageRenderable()).not.toBe(previousRenderable);
    expect(imageMode.createdRenderables.at(-1)?.setCompressedVideoFrameBatches).toEqual([
      [nextFrame.message],
    ]);
  });

  it("disposes the old raw image on applied topic changes without waiting for backfill", async () => {
    const renderer = makeRenderer({
      topics: [
        { name: "/camera", schemaName: "foxglove.RawImage" },
        { name: "/camera2", schemaName: "foxglove.RawImage" },
      ],
    });
    const imageMode = new TestImageMode(renderer);
    const subscription = schemaSubscription(imageMode, "foxglove.RawImage");
    await subscription.handler?.(makeRawImageMessage(0n));
    await flushAsyncWork();
    const previous = imageMode.currentImageRenderable();
    expect(previous).toBeDefined();
    expect(previous?.userData.settings.visible).toBe(true);
    renderer.config = {
      ...renderer.config,
      imageMode: { ...renderer.config.imageMode, imageTopic: "/camera2" },
    };
    renderer.emit("configApplied", renderer);
    expect(previous?.disposed).toBe(true);
    expect(imageMode.currentImageRenderable()).toBeUndefined();
    await subscription.handler?.({ ...makeRawImageMessage(10_000_000n), topic: "/camera2" });
    await flushAsyncWork();
    expect(imageMode.currentImageRenderable()?.userData.topic).toBe("/camera2");
  });

  it("keeps sync annotations available for non-video image topics", () => {
    const renderer = makeRenderer({
      topics: [{ name: "/camera", schemaName: "foxglove.RawImage" }],
      synchronize: true,
    });
    const imageMode = new TestImageMode(renderer);
    const subscription = schemaSubscription(imageMode, "foxglove.RawImage");
    const first = makeRawImageMessage(0n);
    const second = makeRawImageMessage(10_000_000n);

    expect(synchronizeSettingsField(imageMode)).toMatchObject({
      value: true,
    });
    expect(subscription.filterQueue?.([first, second])).toEqual([first, second]);
  });

  it("routes the full compressed video tick through processQueue", async () => {
    const imageMode = new TestImageMode(makeRenderer({ synchronize: true }));
    const subscription = compressedVideoSubscription(imageMode);
    const keyframe = makeVideoMessage(0n, "key");
    const middle = makeVideoMessage(10_000_000n, "delta");
    const target = makeVideoMessage(20_000_000n, "delta");

    expect(subscription.filterQueue).toBeUndefined();
    void subscription.processQueue?.([keyframe, middle, target], PLAYBACK_CONTEXT);
    await flushAsyncWork();
    expect(imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches).toEqual([
      [keyframe.message, middle.message, target.message],
    ]);
  });

  it.each(["missing", "prefix-only"])(
    "preserves tick decoding and later delta continuity with %s annotation matches",
    async (match) => {
      const messageHandler = new SynchronizingCompressedVideoMessageHandler();
      nextMessageHandler = messageHandler;
      const imageMode = new TestImageMode(makeRenderer({ synchronize: true }));
      const subscription = compressedVideoSubscription(imageMode);
      const keyframe = makeVideoMessage(0n, "key");
      const middle = makeVideoMessage(10_000_000n, "delta");
      const tail = makeVideoMessage(20_000_000n, "delta");
      if (match === "prefix-only") {
        messageHandler.completeTarget(middle);
      }

      void subscription.processQueue?.([keyframe, middle, tail], PLAYBACK_CONTEXT);
      expect(imageMode.createdRenderables).toHaveLength(0);
      await flushAsyncWork();
      const renderable = imageMode.createdRenderables[0];
      expect(renderable?.setCompressedVideoFrameBatches).toEqual([
        [keyframe.message, middle.message, tail.message],
      ]);
      const canDisplay = renderable!.setCompressedVideoFrameOptions[0]!.canDisplayFrame!;
      expect(canDisplay(tail)).toBe(false);
      expect(canDisplay(middle)).toBe(match === "prefix-only");

      const next = makeVideoMessage(30_000_000n, "delta");
      messageHandler.completeTarget(next);
      void subscription.processQueue?.([next], PLAYBACK_CONTEXT);
      await flushAsyncWork();
      expect(renderable?.setCompressedVideoFrameBatches).toEqual([
        [keyframe.message, middle.message, tail.message],
        [next.message],
      ]);
      expect(renderable?.resetForSeekCalls).toBe(0);
      expect(renderable!.setCompressedVideoFrameOptions[1]!.canDisplayFrame!(next)).toBe(true);
    },
  );

  it("renders seek GOP frames directly when the message handler does not emit an image", async () => {
    const messageHandler = new FakeMessageHandler();
    nextMessageHandler = messageHandler;
    const renderer = makeRenderer();
    const imageMode = new TestImageMode(renderer);
    const subscription = compressedVideoSubscription(imageMode);
    const keyframe = makeVideoMessage(0n, "key");
    const delta = makeVideoMessage(10_000_000n, "delta");

    void subscription.processQueue?.([keyframe, delta], PLAYBACK_CONTEXT);
    await flushAsyncWork();

    expect(messageHandler.handleCompressedVideo).not.toHaveBeenCalled();
    expect(imageMode.createdRenderables).toHaveLength(1);
    expect(
      imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches.map((batch) =>
        batch.map(timestampFromImage),
      ),
    ).toEqual([[keyframe.message.timestamp, delta.message.timestamp]]);

    renderer.currentTime = 10_000_000n;
    imageMode.handleSeek();
    void subscription.processQueue?.([], SEEK_CONTEXT);
    await flushAsyncWork();

    expect(messageHandler.handleCompressedVideo).not.toHaveBeenCalled();
    expect(imageMode.createdRenderables).toHaveLength(1);
    expect(
      imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches.map((batch) =>
        batch.map(timestampFromImage),
      ),
    ).toEqual([
      [keyframe.message.timestamp, delta.message.timestamp],
      [keyframe.message.timestamp, delta.message.timestamp],
    ]);
    expect(
      imageMode.createdRenderables[0]!.setCompressedVideoFrameOptions.map(
        (options) => options?.retainLateTarget,
      ),
    ).toEqual([true, true]);
    expect(imageMode.createdRenderables[0]!.setImageCalls).toEqual([]);
  });

  it("replays a warm between-frame seek and resumes with the synchronization guard", async () => {
    const messageHandler = new SynchronizingCompressedVideoMessageHandler();
    nextMessageHandler = messageHandler;
    const renderer = makeRenderer({ synchronize: true });
    const imageMode = new TestImageMode(renderer);
    const subscription = compressedVideoSubscription(imageMode);
    const keyframe = makeVideoMessage(0n, "key");
    const target = makeVideoMessage(100_000_000n, "delta");
    const future = makeVideoMessage(200_000_000n, "delta");
    renderer.currentTime = 200_000_000n;
    messageHandler.completeTarget(future);
    await subscription.processQueue?.([keyframe, target, future], PLAYBACK_CONTEXT);
    const renderable = imageMode.createdRenderables[0]!;
    const request = jest.fn<ReturnType<SubscribeMessageRange>, Parameters<SubscribeMessageRange>>(
      (args) => {
        void args.onNewRangeIterator(
          (async function* () {
            yield [keyframe, target];
          })(),
        );
        return jest.fn();
      },
    );
    renderer.subscribeMessageRange = request;
    renderer.isPlaybackStopped = () => true;
    renderer.getPlaybackIsPlaying = () => false;
    renderer.currentTime = 150_000_000n;
    messageHandler.completeTarget(target);
    imageMode.handleSeek();
    await subscription.processQueue?.([makeVideoMessage(100_000_000n, "delta")], SEEK_CONTEXT);

    expect(request).not.toHaveBeenCalled();
    expect(renderable.setCompressedVideoFrameBatches.at(-1)).toEqual([
      keyframe.message,
      target.message,
    ]);
    expect(renderable.userData.image).toEqual(target.message);
    expect(messageHandler.updateImageState).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: target.message }),
      target.message,
    );
    const canDisplay = renderable.setCompressedVideoFrameOptions.at(-1)!.canDisplayFrame!;
    expect(canDisplay(target)).toBe(true);
    expect(canDisplay(future)).toBe(false);
    expect(renderer.hud.getHUDItems().map((item) => item.id)).not.toContain("SEEK_KEYFRAME_SEARCH");

    renderer.isPlaybackStopped = () => false;
    renderer.getPlaybackIsPlaying = () => true;
    renderer.currentTime = 200_000_000n;
    messageHandler.completeTarget(future);
    await subscription.processQueue?.([future], PLAYBACK_CONTEXT);
    expect(renderable.setCompressedVideoFrameBatches.at(-1)).toEqual([future.message]);
    expect(renderable.userData.image).toEqual(future.message);
    expect(renderable.resetForSeekCalls).toBe(1);
    expect(request).not.toHaveBeenCalled();
    imageMode.dispose();
  });

  it("submits one ordered playback batch and records the displayed target state", async () => {
    const messageHandler = new FakeMessageHandler();
    nextMessageHandler = messageHandler;
    const renderer = makeRenderer();
    const imageMode = new TestImageMode(renderer);
    const subscription = compressedVideoSubscription(imageMode);
    const keyframe = makeVideoMessage(0n, "key");
    const middle = makeVideoMessage(10_000_000n, "delta");
    const target = makeVideoMessage(20_000_000n, "delta");

    void subscription.processQueue?.([keyframe, middle, target], PLAYBACK_CONTEXT);
    await flushAsyncWork();

    expect(imageMode.createdRenderables).toHaveLength(1);
    expect(
      imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches.map((batch) =>
        batch.map(timestampFromImage),
      ),
    ).toEqual([[keyframe.message.timestamp, middle.message.timestamp, target.message.timestamp]]);
    expect(imageMode.createdRenderables[0]!.setImageCalls).toEqual([]);
    expect(messageHandler.handleCompressedVideo).not.toHaveBeenCalled();
    expect(messageHandler.updateImageState).toHaveBeenCalledTimes(1);
    expect(messageHandler.updateImageState).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: target.message }),
      target.message,
    );
  });

  it("does not render the seek GOP frame twice when updateImageState emits", async () => {
    const messageHandler = new EmittingUpdateImageStateMessageHandler();
    nextMessageHandler = messageHandler;
    const renderer = makeRenderer();
    const imageMode = new TestImageMode(renderer);
    const subscription = compressedVideoSubscription(imageMode);
    const keyframe = makeVideoMessage(0n, "key");
    const delta = makeVideoMessage(10_000_000n, "delta");

    void subscription.processQueue?.([keyframe, delta], PLAYBACK_CONTEXT);
    await flushAsyncWork();

    renderer.currentTime = 10_000_000n;
    imageMode.handleSeek();
    void subscription.processQueue?.([], SEEK_CONTEXT);
    await flushAsyncWork();

    expect(imageMode.createdRenderables).toHaveLength(1);
    expect(
      imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches.map((batch) =>
        batch.map(timestampFromImage),
      ),
    ).toEqual([
      [keyframe.message.timestamp, delta.message.timestamp],
      [keyframe.message.timestamp, delta.message.timestamp],
    ]);
  });

  it("uses legacy synchronize=true with a complete current tick GOP", async () => {
    const messageHandler = new SynchronizingCompressedVideoMessageHandler();
    nextMessageHandler = messageHandler;
    const renderer = makeRenderer({ synchronize: true });
    const imageMode = new TestImageMode(renderer);
    const subscription = compressedVideoSubscription(imageMode);
    const keyframe = makeVideoMessage(0n, "key");
    const middle = makeVideoMessage(10_000_000n, "delta");
    const delta = makeVideoMessage(20_000_000n, "delta");
    renderer.currentTime = 20_000_000n;
    messageHandler.target = delta;

    void subscription.processQueue?.([keyframe, middle, delta], PLAYBACK_CONTEXT);
    await flushAsyncWork();

    expect(imageMode.createdRenderables).toHaveLength(1);
    expect(
      imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches.map((batch) =>
        batch.map(timestampFromImage),
      ),
    ).toEqual([[keyframe.message.timestamp, middle.message.timestamp, delta.message.timestamp]]);
    expect(
      imageMode.createdRenderables[0]!.setCompressedVideoFrameOptions.map(
        (options) => options?.retainLateTarget,
      ),
    ).toEqual([true]);
    expect(messageHandler.handleCompressedVideo).not.toHaveBeenCalled();
    expect(messageHandler.recordCompressedVideo).toHaveBeenCalledTimes(3);
    expect(messageHandler.updateImageState).toHaveBeenCalledTimes(1);
  });

  it("invalidates the synchronized decoder when recorded timestamps regress", async () => {
    const messageHandler = new SynchronizingCompressedVideoMessageHandler();
    nextMessageHandler = messageHandler;
    const imageMode = new TestImageMode(makeRenderer({ synchronize: true }));
    const subscription = compressedVideoSubscription(imageMode);
    const first = makeVideoMessage(20_000_000n, "key");
    const next = makeVideoMessage(10_000_000n, "key");
    messageHandler.target = first;
    void subscription.processQueue?.([first], PLAYBACK_CONTEXT);
    await flushAsyncWork();

    messageHandler.target = next;
    void subscription.processQueue?.([next], PLAYBACK_CONTEXT);
    await flushAsyncWork();

    expect(imageMode.createdRenderables[0]!.resetForSeekCalls).toBe(1);
    expect(imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches).toEqual([
      [first.message],
      [next.message],
    ]);
  });

  it("decodes a replacement synchronized video target with the same publish timestamp", async () => {
    const messageHandler = new SynchronizingCompressedVideoMessageHandler();
    nextMessageHandler = messageHandler;
    const imageMode = new TestImageMode(makeRenderer({ synchronize: true }));
    const subscription = compressedVideoSubscription(imageMode);
    const first = makeVideoMessage(10_000_000n, "key");
    const replacement = {
      ...makeVideoMessage(10_000_000n, "delta"),
      receiveTime: { sec: 0, nsec: 20_000_000 },
    };

    messageHandler.target = first;
    void subscription.processQueue?.([first], PLAYBACK_CONTEXT);
    await flushAsyncWork();
    messageHandler.target = replacement;
    void subscription.processQueue?.([replacement], PLAYBACK_CONTEXT);
    await flushAsyncWork();

    expect(imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches).toEqual([
      [first.message],
      [replacement.message],
    ]);
  });

  it("clears the waiting-for-image HUD after direct seek replay", async () => {
    const renderer = makeRenderer();
    const imageMode = new TestImageMode(renderer);
    const subscription = compressedVideoSubscription(imageMode);
    const keyframe = makeVideoMessage(0n, "key");
    const delta = makeVideoMessage(10_000_000n, "delta");

    void subscription.processQueue?.([keyframe, delta], PLAYBACK_CONTEXT);
    await flushAsyncWork();

    expect(renderer.hud.getHUDItems()).not.toContainEqual(WAITING_FOR_IMAGE_EMPTY_HUD_ITEM);

    renderer.currentTime = 10_000_000n;
    imageMode.removeAllRenderables();
    // The previous image is retained on the canvas during the seek, so we show the non-blocking
    // notice rather than the full-panel empty state that would paint over it.
    expect(renderer.hud.getHUDItems()).toContainEqual(WAITING_FOR_IMAGE_NOTICE_HUD_ITEM);
    expect(renderer.hud.getHUDItems()).not.toContainEqual(WAITING_FOR_IMAGE_EMPTY_HUD_ITEM);

    imageMode.handleSeek();
    void subscription.processQueue?.([], SEEK_CONTEXT);
    await flushAsyncWork();

    expect(imageMode.createdRenderables[0]!.setImageCalls).toEqual([]);
    expect(
      imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches.map((batch) =>
        batch.map(timestampFromImage),
      ),
    ).toEqual([
      [keyframe.message.timestamp, delta.message.timestamp],
      [keyframe.message.timestamp, delta.message.timestamp],
    ]);
    expect(renderer.hud.getHUDItems()).not.toContainEqual(WAITING_FOR_IMAGE_EMPTY_HUD_ITEM);
  });

  it("looks back for the selected compressed video topic when seek backfill has no current frame", async () => {
    const renderer = makeRenderer();
    const keyframe = makeVideoMessage(0n, "key");
    const delta = makeVideoMessage(10_000_000n, "delta");
    const subscribeMessageRange = jest.fn<
      ReturnType<SubscribeMessageRange>,
      Parameters<SubscribeMessageRange>
    >(({ onNewRangeIterator }) => {
      void onNewRangeIterator(
        (async function* () {
          yield [keyframe, delta];
        })(),
      );
      return jest.fn();
    });
    renderer.subscribeMessageRange = subscribeMessageRange;
    renderer.currentTime = 10_000_000n;
    const imageMode = new TestImageMode(renderer);
    const subscription = compressedVideoSubscription(imageMode);

    imageMode.handleSeek();
    void subscription.processQueue?.([], SEEK_CONTEXT);
    await flushAsyncWork();

    expect(subscribeMessageRange).toHaveBeenCalledWith(
      expect.objectContaining({
        topic: "/camera",
        timeRange: {
          start: { sec: 0, nsec: 0 },
          end: { sec: 0, nsec: 10_000_000 },
        },
      }),
    );
    expect(imageMode.createdRenderables).toHaveLength(1);
    expect(
      imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches.map((batch) =>
        batch.map(timestampFromImage),
      ),
    ).toEqual([[keyframe.message.timestamp, delta.message.timestamp]]);
    expect(renderer.hud.getHUDItems()).not.toContainEqual(WAITING_FOR_IMAGE_EMPTY_HUD_ITEM);
  });

  it("keeps an in-flight seek lookback after delayed renderable cleanup", async () => {
    jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
    try {
      const renderer = makeRenderer();
      const keyframe = makeVideoMessage(0n, "key");
      const delta = makeVideoMessage(10_000_000n, "delta");
      let onNewRangeIterator:
        Parameters<SubscribeMessageRange>[0]["onNewRangeIterator"] | undefined;
      const subscribeMessageRange = jest.fn<
        ReturnType<SubscribeMessageRange>,
        Parameters<SubscribeMessageRange>
      >((args) => {
        onNewRangeIterator = args.onNewRangeIterator;
        return jest.fn();
      });
      renderer.subscribeMessageRange = subscribeMessageRange;
      renderer.currentTime = 10_000_000n;
      const imageMode = new TestImageMode(renderer);
      const subscription = compressedVideoSubscription(imageMode);

      imageMode.removeAllRenderables();
      imageMode.handleSeek();
      void subscription.processQueue?.([], SEEK_CONTEXT);
      await flushAsyncWork();

      expect(subscribeMessageRange).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(51);

      await onNewRangeIterator?.(
        (async function* () {
          yield [keyframe, delta];
        })(),
      );
      await flushAsyncWork();

      const displayedBatches = imageMode.createdRenderables.flatMap((renderable) =>
        renderable.setCompressedVideoFrameBatches.map((batch) => batch.map(timestampFromImage)),
      );
      expect(displayedBatches).toEqual([[keyframe.message.timestamp, delta.message.timestamp]]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps the playback lock across the renderer's seek-clear lifecycle", async () => {
    const store = createPlaybackInteractionStateStore();
    const renderer = makeRenderer();
    renderer.acquireKeyframeSearchLock = () => store.getState().acquireKeyframeSearchLock();
    renderer.subscribeMessageRange = jest.fn(() => jest.fn());
    const imageMode = new TestImageMode(renderer);
    const counts: number[] = [];
    const unsubscribe = store.subscribe((state) => {
      counts.push(state.keyframeSearchLockCount);
    });
    try {
      imageMode.handleSeek();
      await flushAsyncWork();
      expect(store.getState().keyframeSearchLockCount).toBe(1);

      // Renderer.handleSeek clears extensions with this reason before starting the new seek.
      imageMode.removeAllRenderables({ reason: "seek" });
      imageMode.handleSeek();
      await flushAsyncWork();
      expect(counts).not.toContain(0);

      imageMode.removeAllRenderables();
      expect(store.getState().keyframeSearchLockCount).toBe(0);
    } finally {
      unsubscribe();
      imageMode.dispose();
    }
  });

  it("keeps the previous image and keeps the image free of notices during delayed seek lookback", async () => {
    const messageHandler = new PlaybackCompressedVideoMessageHandler();
    nextMessageHandler = messageHandler;
    const renderer = makeRenderer();
    const imageMode = new TestImageMode(renderer);
    const subscription = compressedVideoSubscription(imageMode);
    const keyframe = makeVideoMessage(0n, "key");
    const delta = makeVideoMessage(10_000_000n, "delta");
    const targetDelta = makeVideoMessage(20_000_000n, "delta");
    let onNewRangeIterator: Parameters<SubscribeMessageRange>[0]["onNewRangeIterator"] | undefined;
    const subscribeMessageRange = jest.fn<
      ReturnType<SubscribeMessageRange>,
      Parameters<SubscribeMessageRange>
    >((args) => {
      onNewRangeIterator = args.onNewRangeIterator;
      return jest.fn();
    });

    void subscription.processQueue?.([keyframe, delta], PLAYBACK_CONTEXT);
    await flushAsyncWork();
    const previousRenderable = imageMode.currentImageRenderable();
    expect(previousRenderable).toBeDefined();

    renderer.subscribeMessageRange = subscribeMessageRange;
    renderer.currentTime = 20_000_000n;

    jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
    try {
      imageMode.removeAllRenderables();
      imageMode.handleSeek();
      void subscription.processQueue?.([], SEEK_CONTEXT);
      await flushAsyncWork();

      jest.advanceTimersByTime(51);
      expect(imageMode.currentImageRenderable()).toBe(previousRenderable);
      expect(previousRenderable?.disposed).toBe(false);
      expect(renderer.hud.getHUDItems().map((item) => item.id)).not.toContain(
        "SEEK_KEYFRAME_SEARCH",
      );
      expect(renderer.hud.getHUDItems()).not.toContainEqual(WAITING_FOR_IMAGE_EMPTY_HUD_ITEM);
    } finally {
      jest.useRealTimers();
    }

    await onNewRangeIterator?.(
      (async function* () {
        yield [keyframe, delta, targetDelta];
      })(),
    );
    // Recovery completes independently of the synchronous ingestion call.
    await flushAsyncWork();

    expect(
      imageMode
        .currentImageRenderable()
        ?.setCompressedVideoFrameBatches.map((batch) => batch.map(timestampFromImage)),
    ).toEqual([
      [keyframe.message.timestamp, delta.message.timestamp],
      [keyframe.message.timestamp, delta.message.timestamp, targetDelta.message.timestamp],
    ]);
    expect(renderer.hud.getHUDItems().map((item) => item.id)).not.toContain("SEEK_KEYFRAME_SEARCH");
  });

  it("does not look back for a selected non-video image topic", async () => {
    const renderer = makeRenderer({
      topics: [{ name: "/camera", schemaName: "foxglove.RawImage" }],
    });
    const subscribeMessageRange = jest.fn<
      ReturnType<SubscribeMessageRange>,
      Parameters<SubscribeMessageRange>
    >(() => jest.fn());
    renderer.subscribeMessageRange = subscribeMessageRange;
    renderer.currentTime = 10_000_000n;
    const imageMode = new TestImageMode(renderer);

    imageMode.handleSeek();

    expect(subscribeMessageRange).not.toHaveBeenCalled();
  });

  it("keeps an in-flight seek lookback when topics change without changing the selected image topic", async () => {
    const renderer = makeRenderer();
    const keyframe = makeVideoMessage(0n, "key");
    const delta = makeVideoMessage(10_000_000n, "delta");
    const unsubscribe = jest.fn();
    let onNewRangeIterator: Parameters<SubscribeMessageRange>[0]["onNewRangeIterator"] | undefined;
    const subscribeMessageRange = jest.fn<
      ReturnType<SubscribeMessageRange>,
      Parameters<SubscribeMessageRange>
    >((args) => {
      onNewRangeIterator = args.onNewRangeIterator;
      return unsubscribe;
    });
    renderer.subscribeMessageRange = subscribeMessageRange;
    renderer.currentTime = 10_000_000n;
    const imageMode = new TestImageMode(renderer);
    const subscription = compressedVideoSubscription(imageMode);

    imageMode.handleSeek();
    void subscription.processQueue?.([], SEEK_CONTEXT);
    await Promise.resolve();

    (renderer as unknown as EventEmitter).emit("topicsChanged");
    await flushAsyncWork();

    expect(unsubscribe).not.toHaveBeenCalled();
    await onNewRangeIterator?.(
      (async function* () {
        yield [keyframe, delta];
      })(),
    );
    // Recovery completes independently of the synchronous ingestion call.
    await flushAsyncWork();

    expect(imageMode.createdRenderables).toHaveLength(1);
    expect(
      imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches.map((batch) =>
        batch.map(timestampFromImage),
      ),
    ).toEqual([[keyframe.message.timestamp, delta.message.timestamp]]);
  });

  it("bypasses legacy CompressedVideoController when managed by SyncPresentationCoordinator and displays stale HUD badge", async () => {
    const renderer = makeRenderer();
    const registerParticipant = jest.fn();
    const unregisterParticipant = jest.fn();
    const mockFrame = {
      displayWidth: 320,
      displayHeight: 240,
      close: jest.fn(),
    } as unknown as VideoFrame;
    const onFrameClosed = jest.fn();
    const keyframe = makeVideoMessage(0n, "key");
    const cachedFrames = jest.fn(() => [keyframe]);
    const claimCommitSlot = jest.fn(() => ({
      status: "stale_source" as const,
      frame: mockFrame,
      frameSeq: 1,
      event: keyframe,
      receiveTimeNs: 0n,
      mediaTimeNs: 0n,
      skewMs: 152,
      reason: "source_gap" as const,
      streamEnded: false,
      clearDisplay: false,
      onFrameClosed,
    }));

    renderer.syncPanelId = "panel-sync-1";
    renderer.activePresentationCommitId = 7;
    renderer.syncCoordinator = {
      getEpoch: () => 1,
      isTopicManaged: jest.fn((topic: string) => topic === "/camera"),
      registerParticipant,
      unregisterParticipant,
      claimCommitSlot,
      isCommitActive: jest.fn(() => false),
      isCommitCancelled: jest.fn(() => false),
      cachedFrames,
    } as unknown as IRenderer["syncCoordinator"];

    const imageMode = new TestImageMode(renderer);
    expect(registerParticipant).toHaveBeenCalledWith(
      "panel-sync-1",
      "/camera",
      expect.objectContaining({ onDirectCommit: expect.any(Function) }),
    );

    const subscription = compressedVideoSubscription(imageMode);
    await subscription.processQueue?.([], PLAYBACK_CONTEXT);

    expect(claimCommitSlot).toHaveBeenCalledWith(7, "panel-sync-1", "/camera");
    // Legacy setCompressedVideoFrames was NOT called — single ownership via TopicVideoTrack!
    expect(imageMode.createdRenderables[0]!.setCompressedVideoFrameBatches).toHaveLength(0);
    // Explicit non-blocking stale HUD badge was emitted with interpolated lagMs (Bug 8)!
    const staleHud = renderer.hud
      .getHUDItems()
      .find((item) => item.id === "SYNC_STALE_SOURCE_NOTICE");
    expect(staleHud).toBeDefined();
    expect(staleHud!.getMessage()).toContain("152");
    expect(staleHud!.getMessage()).not.toContain("{{lagMs}}");
    // Segmentation frames are delegated to SyncPresentationCoordinator's single VideoGopCache!
    expect(imageMode.cachedSegmentationFrames()).toEqual([keyframe]);

    // Also verify decoder_stalled HUD badge interpolates stallDurationMs into {{lagMs}} (Bug 8).
    renderer.activePresentationCommitId = 8;
    claimCommitSlot.mockReturnValueOnce({
      status: "decoder_stalled",
      stallDurationMs: 840,
    } as unknown as ReturnType<typeof claimCommitSlot>);
    await subscription.processQueue?.([], PLAYBACK_CONTEXT);
    const stalledHud = renderer.hud.getHUDItems().find((item) => item.id === "SYNC_STALLED_NOTICE");
    expect(stalledHud).toBeDefined();
    expect(stalledHud!.getMessage()).toContain("840");
    expect(stalledHud!.getMessage()).not.toContain("{{lagMs}}");

    imageMode.dispose();
    expect(unregisterParticipant).toHaveBeenCalledWith("panel-sync-1", "/camera");
  });

  it("defers paused forward-seek direct commit until after didSeek updates currentTime and clears messageHandler (Bug 5)", async () => {
    const originalVideoFrame = (globalThis as unknown as { VideoFrame?: unknown }).VideoFrame;
    class LocalMockVideoFrame {
      public readonly displayWidth = 320;
      public readonly displayHeight = 240;
      public readonly close = jest.fn();
    }
    (globalThis as unknown as { VideoFrame?: unknown }).VideoFrame = LocalMockVideoFrame;

    try {
      const messageHandler = new FakeMessageHandler();
      nextMessageHandler = messageHandler;
      const renderer = makeRenderer();
      renderer.currentTime = 5_000_000_000n;
      const animationFrame = jest.fn(() => {
        (renderer as unknown as EventEmitter).emit("startFrame", renderer.currentTime, renderer);
      });
      (renderer as unknown as { animationFrame: () => void }).animationFrame = animationFrame;

      const seekFrame = new LocalMockVideoFrame() as unknown as VideoFrame;
      const seekEvent = makeVideoMessage(10_000_000_000n, "key");
      const onFrameClosed = jest.fn();

      let currentEpoch = 1;
      let commitActive = true;
      let capturedDirectCommit:
        | ((meta: { commitId: number; targetTimeNs: bigint; requiresDidSeek: boolean }) => void)
        | undefined;
      const claimCommitSlot = jest.fn(() => ({
        status: "ready" as const,
        frame: seekFrame,
        frameSeq: 42,
        event: seekEvent,
        receiveTimeNs: 10_000_000_000n,
        mediaTimeNs: 10_000_000_000n,
        skewMs: 0,
        onFrameClosed,
      }));
      const awaitCommitRender = jest.fn(
        async (_commitId: number, _panelId: string, renderFn: () => void) => {
          commitActive = false;
          renderFn();
        },
      );

      renderer.syncPanelId = "panel-seek-1";
      renderer.activePresentationCommitId = undefined;
      renderer.syncCoordinator = {
        getEpoch: () => currentEpoch,
        isTopicManaged: jest.fn((topic: string) => topic === "/camera"),
        registerParticipant: jest.fn(
          (
            _panelId: string,
            _topic: string,
            opts?: {
              onDirectCommit?: (meta: {
                commitId: number;
                targetTimeNs: bigint;
                requiresDidSeek: boolean;
              }) => void;
            },
          ) => {
            capturedDirectCommit = opts?.onDirectCommit;
          },
        ),
        unregisterParticipant: jest.fn(),
        claimCommitSlot,
        awaitCommitRender,
        isCommitActive: jest.fn(() => commitActive),
        isCommitCancelled: jest.fn(() => false),
        cachedFrames: jest.fn(() => []),
      } as unknown as IRenderer["syncCoordinator"];

      const imageMode = new TestImageMode(renderer);
      const subscription = compressedVideoSubscription(imageMode);

      // Step 1: Forward paused seek (5s -> 10s). Coordinator bumps epoch to 2 and warm GOP decodes
      // BEFORE React delivers didSeek + updated renderer.currentTime (still 5s!).
      currentEpoch = 2;
      capturedDirectCommit?.({
        commitId: 99,
        targetTimeNs: 10_000_000_000n,
        requiresDidSeek: true,
      });

      // Slot MUST NOT be claimed prematurely while renderer.currentTime is still 5s!
      expect(claimCommitSlot).not.toHaveBeenCalled();
      expect((seekFrame as unknown as LocalMockVideoFrame).close).not.toHaveBeenCalled();

      // Step 2: React delivers didSeek at 10s in Renderer.processMessageEvents order:
      // setCurrentTime(10s) -> removeAllRenderables({ reason: "seek" }) -> handleSeek() -> processQueue()
      renderer.currentTime = 10_000_000_000n;
      imageMode.removeAllRenderables({ reason: "seek" });
      imageMode.handleSeek();
      await subscription.processQueue?.([], SEEK_CONTEXT);

      expect(claimCommitSlot).toHaveBeenCalledTimes(1);
      expect(claimCommitSlot).toHaveBeenCalledWith(99, "panel-seek-1", "/camera");
      expect(awaitCommitRender).toHaveBeenCalledWith(99, "panel-seek-1", expect.any(Function));
      // Frame survived didSeek & committed cleanly onto the renderable at 10s!
      const renderable = imageMode.currentImageRenderable()!;
      expect(renderable.getDecodedImage()).toBe(seekFrame);
      expect((seekFrame as unknown as LocalMockVideoFrame).close).not.toHaveBeenCalled();
      // messageHandler.updateImageState ran AFTER messageHandler.clear() so state is not wiped!
      expect(messageHandler.clear).toHaveBeenCalledTimes(1);
      expect(messageHandler.updateImageState).toHaveBeenCalledTimes(1);
      const clearOrder = (messageHandler.clear as jest.Mock).mock.invocationCallOrder[0]!;
      const updateOrder = (messageHandler.updateImageState as jest.Mock).mock
        .invocationCallOrder[0]!;
      expect(updateOrder).toBeGreaterThan(clearOrder);

      imageMode.dispose();
    } finally {
      (globalThis as unknown as { VideoFrame?: unknown }).VideoFrame = originalVideoFrame;
    }
  });

  it("skips redundant fallback camera projection recomputation on subsequent video frames with identical dimensions and frame_id", () => {
    class LocalMockVideoFrame {
      public readonly displayWidth: number;
      public readonly displayHeight: number;
      public readonly close = jest.fn();
      public constructor(width: number, height: number) {
        this.displayWidth = width;
        this.displayHeight = height;
      }
    }
    const originalVideoFrame = (globalThis as unknown as { VideoFrame?: unknown }).VideoFrame;
    (globalThis as unknown as { VideoFrame: typeof LocalMockVideoFrame }).VideoFrame =
      LocalMockVideoFrame;

    try {
      const renderer = makeRenderer();
      const animationFrame = jest.fn(() => {
        (renderer as unknown as EventEmitter).emit("startFrame", renderer.currentTime, renderer);
      });
      (renderer as unknown as { animationFrame: () => void }).animationFrame = animationFrame;
      let capturedDirectCommit:
        | ((meta: { commitId: number; targetTimeNs: bigint; requiresDidSeek: boolean }) => void)
        | undefined;
      let commitActive = true;
      const framesByCommit = new Map<number, LocalMockVideoFrame>([
        [1, new LocalMockVideoFrame(1280, 720)],
        [2, new LocalMockVideoFrame(1280, 720)],
        [3, new LocalMockVideoFrame(1920, 1080)],
      ]);

      renderer.syncPanelId = "panel-fallback-cache";
      renderer.syncCoordinator = {
        getEpoch: () => 1,
        isTopicManaged: jest.fn((topic: string) => topic === "/camera"),
        registerParticipant: jest.fn(
          (
            _panelId: string,
            _topic: string,
            opts?: {
              onDirectCommit?: (meta: {
                commitId: number;
                targetTimeNs: bigint;
                requiresDidSeek: boolean;
              }) => void;
            },
          ) => {
            capturedDirectCommit = opts?.onDirectCommit;
          },
        ),
        unregisterParticipant: jest.fn(),
        claimCommitSlot: jest.fn((commitId: number) => ({
          status: "ready" as const,
          frame: framesByCommit.get(commitId) as unknown as VideoFrame,
          event: makeVideoMessage(BigInt(commitId) * 1_000_000_000n, "key"),
        })),
        awaitCommitRender: jest.fn(
          async (_commitId: number, _panelId: string, renderFn: () => void) => {
            commitActive = false;
            renderFn();
          },
        ),
        isCommitActive: jest.fn(() => commitActive),
        isCommitCancelled: jest.fn(() => false),
        cachedFrames: jest.fn(() => []),
      } as unknown as IRenderer["syncCoordinator"];

      const imageMode = new TestImageMode(renderer);
      const camera = imageMode.getActiveCamera() as unknown as { updateCamera: jest.Mock };
      const updateCameraSpy = jest.spyOn(camera, "updateCamera");

      // Commit 1 (1280x720): builds initial fallback camera model -> calls camera.updateCamera once
      renderer.currentTime = 1_000_000_000n;
      commitActive = true;
      capturedDirectCommit?.({ commitId: 1, targetTimeNs: 1_000_000_000n, requiresDidSeek: false });
      expect(updateCameraSpy).toHaveBeenCalledTimes(1);

      // Commit 2 (identical 1280x720 & frame_id="camera"): skips fallback model rebuild & matrix inverse!
      renderer.currentTime = 2_000_000_000n;
      commitActive = true;
      capturedDirectCommit?.({ commitId: 2, targetTimeNs: 2_000_000_000n, requiresDidSeek: false });
      expect(updateCameraSpy).toHaveBeenCalledTimes(1);

      // Commit 3 (resolution changes to 1920x1080): rebuilds fallback camera model cleanly!
      renderer.currentTime = 3_000_000_000n;
      commitActive = true;
      capturedDirectCommit?.({ commitId: 3, targetTimeNs: 3_000_000_000n, requiresDidSeek: false });
      expect(updateCameraSpy).toHaveBeenCalledTimes(2);

      imageMode.dispose();
    } finally {
      (globalThis as unknown as { VideoFrame?: unknown }).VideoFrame = originalVideoFrame;
    }
  });

  it.each([false, true])(
    "clears on first seek and only defers a staged renderer (staged=%s)",
    async (staged) => {
      class LocalMockVideoFrame {
        public readonly displayWidth = 640;
        public readonly displayHeight = 360;
        public readonly close = jest.fn();
      }
      const originalVideoFrame = globalThis.VideoFrame;
      (globalThis as unknown as { VideoFrame: typeof LocalMockVideoFrame }).VideoFrame =
        LocalMockVideoFrame;
      try {
        const renderer = makeRenderer({ topics: [] });
        renderer.getPlaybackIsPlaying = () => false;
        renderer.animationFrame = () => {
          renderer.emit("startFrame", renderer.currentTime, renderer);
        };
        const frame = new LocalMockVideoFrame();
        const onFrameClosed = jest.fn();
        let epoch = 1;
        let pendingRender: (() => void) | undefined;
        let commitActive = true;
        renderer.syncPanelId = "panel-initial-sync-mount";
        renderer.syncCoordinator = {
          getEpoch: () => epoch,
          isTopicManaged: (topic: string) => topic === "/camera",
          registerParticipant: (
            _panelId: string,
            _topic: string,
            opts: ParticipantRegistrationOptions,
          ) => {
            const deliver = () => {
              opts.onDirectCommit?.({
                commitId: 1,
                targetTimeNs: 1_000_000_000n,
                requiresDidSeek: false,
              });
            };
            if (opts.handoff != undefined) {
              queueMicrotask(deliver);
            } else {
              deliver();
            }
          },
          unregisterParticipant: jest.fn(),
          claimCommitSlot: () => ({
            status: "ready",
            frame,
            onFrameClosed,
            event: makeVideoMessage(1_000_000_000n, "key"),
          }),
          awaitCommitRender: async (_commitId: number, _panelId: string, renderFn: () => void) => {
            pendingRender = renderFn;
          },
          isCommitActive: () => commitActive,
          isCommitCancelled: () => false,
          cachedFrames: () => [],
        } as unknown as IRenderer["syncCoordinator"];

        const imageMode = new TestImageMode(renderer);
        if (staged) {
          imageMode.setSegmentationBridge({
            ...createSegmentationPanelBridge({
              maskOverlay: createSegmentationMaskOverlay(),
              maskPlanes: { get: () => new MaskPlaneCache(undefined), dispose: () => {} },
            }),
            ready: () => false,
          });
        }
        const videoTopic = {
          name: "/camera",
          schemaName: "foxglove.CompressedVideo",
          messageCount: 1,
          messageFrequency: 30,
        };
        renderer.topics = [videoTopic];
        renderer.topicsByName = new Map([[videoTopic.name, videoTopic]]);
        renderer.emit("topicsChanged", renderer);
        expect(imageMode.currentImageRenderable() == undefined).toBe(staged);
        renderer.currentTime = 1_000_000_000n;
        imageMode.removeAllRenderables({ reason: "seek" });
        imageMode.handleSeek();
        await flushAsyncWork();
        commitActive = false;
        pendingRender?.();
        expect(frame.close).toHaveBeenCalledTimes(staged ? 0 : 1);
        expect(imageMode.currentImageRenderable()?.getDecodedImage()).toBe(
          staged ? frame : undefined,
        );

        epoch++;
        renderer.currentTime = 0n;
        imageMode.removeAllRenderables({ reason: "seek" });
        imageMode.handleSeek();
        expect(imageMode.captureSegmentationImageMetadata()).toBeUndefined();
        imageMode.dispose();
        expect(frame.close).toHaveBeenCalledTimes(1);
        expect(onFrameClosed).toHaveBeenCalledTimes(1);
      } finally {
        globalThis.VideoFrame = originalVideoFrame;
      }
    },
  );
});
