/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { MessageEvent } from "@foxglove/studio";
import {
  createSegmentationMaskOverlay,
  type SegmentationPanelBridge,
} from "@foxglove/studio-base/segmentation/imageSource";
import { encodeCounts } from "@foxglove/studio-base/segmentation/maskCodec";
import { MaskPlaneCache } from "@foxglove/studio-base/segmentation/maskOverlay/maskPlaneCache";

import { FastImageViewport } from "./FastImageViewport";
import { disposeSharedImageCompositor } from "./SharedImageCompositor";
import type {
  FastImageFrameMeta,
  FastImageViewSettings,
  NormalizedAnnotations,
  ParticipantViewportState,
} from "./types";
import type { AnyImage } from "../renderables/Images/ImageTypes";
import { DecodedImageBitmapCache } from "../renderables/Images/decodeImage";

class MockVideoFrame {
  public readonly displayWidth: number;
  public readonly displayHeight: number;
  public readonly codedWidth: number;
  public readonly codedHeight: number;
  public readonly close = jest.fn();
  public clone(): MockVideoFrame {
    return new MockVideoFrame(this.displayWidth, this.displayHeight);
  }

  public constructor(width: number, height: number) {
    this.displayWidth = width;
    this.displayHeight = height;
    this.codedWidth = width;
    this.codedHeight = height;
  }
}

type Mock2DContext = {
  setTransform: jest.Mock;
  fillRect: jest.Mock;
  clearRect: jest.Mock;
  drawImage: jest.Mock;
  putImageData: jest.Mock;
  translate: jest.Mock;
  scale: jest.Mock;
  rotate: jest.Mock;
  beginPath: jest.Mock;
  closePath: jest.Mock;
  moveTo: jest.Mock;
  lineTo: jest.Mock;
  arc: jest.Mock;
  fill: jest.Mock;
  stroke: jest.Mock;
  fillText: jest.Mock;
  measureText: jest.Mock;
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  filter: string;
};

function createMock2DContext(): Mock2DContext {
  return {
    setTransform: jest.fn(),
    fillRect: jest.fn(),
    clearRect: jest.fn(),
    drawImage: jest.fn(),
    putImageData: jest.fn(),
    translate: jest.fn(),
    scale: jest.fn(),
    rotate: jest.fn(),
    beginPath: jest.fn(),
    closePath: jest.fn(),
    moveTo: jest.fn(),
    lineTo: jest.fn(),
    arc: jest.fn(),
    fill: jest.fn(),
    stroke: jest.fn(),
    fillText: jest.fn(),
    measureText: jest.fn(() => ({ width: 24 })),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    filter: "none",
  };
}

class MockIntersectionObserver {
  public static instances: MockIntersectionObserver[] = [];
  public readonly callback: IntersectionObserverCallback;
  public readonly observed = new Set<Element>();

  public constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    MockIntersectionObserver.instances.push(this);
  }

  public observe(target: Element): void {
    this.observed.add(target);
  }

  public unobserve(target: Element): void {
    this.observed.delete(target);
  }

  public disconnect(): void {
    this.observed.clear();
  }

  public emit(target: Element, state: "intersecting" | "hidden"): void {
    this.callback(
      [
        {
          target,
          isIntersecting: state === "intersecting",
        } as unknown as IntersectionObserverEntry,
      ],
      this as unknown as IntersectionObserver,
    );
  }
}

class MockResizeObserver {
  public static instances: MockResizeObserver[] = [];
  public readonly callback: ResizeObserverCallback;
  public readonly observed = new Set<Element>();

  public constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.instances.push(this);
  }

  public observe(target: Element): void {
    this.observed.add(target);
  }

  public unobserve(target: Element): void {
    this.observed.delete(target);
  }

  public disconnect(): void {
    this.observed.clear();
  }

  public emit(target: Element, width: number, height: number): void {
    this.callback(
      [
        {
          target,
          contentRect: { width, height },
        } as unknown as ResizeObserverEntry,
      ],
      this,
    );
  }
}

function makeMeta(topic = "/cam/front", sec = 100): FastImageFrameMeta {
  const event: MessageEvent<AnyImage> = {
    topic,
    schemaName: "foxglove.CompressedVideo",
    receiveTime: { sec, nsec: 500 },
    sizeInBytes: 1024,
    message: {
      timestamp: { sec, nsec: 0 },
      frame_id: "cam_front",
      data: new Uint8Array([0, 0, 0, 1]),
      format: "h264",
    },
  };
  return {
    topic,
    receiveTime: event.receiveTime,
    timestamp: { sec, nsec: 0 },
    event,
  };
}

function makeSettings(overrides: Partial<FastImageViewSettings> = {}): FastImageViewSettings {
  return {
    rotation: 0,
    flipHorizontal: false,
    flipVertical: false,
    brightness: 50,
    contrast: 50,
    backgroundColor: undefined,
    colorScheme: "dark",
    synchronize: false,
    ...overrides,
  };
}

describe("FastImageViewport", () => {
  const originalVideoFrame = (globalThis as { VideoFrame?: unknown }).VideoFrame;
  const originalIntersectionObserver = globalThis.IntersectionObserver;
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalDevicePixelRatio = window.devicePixelRatio;

  let contextsByCanvas: WeakMap<HTMLCanvasElement, Mock2DContext>;
  let getContextSpy: jest.SpyInstance;
  let toBlobSpy: jest.SpyInstance;
  let toDataUrlSpy: jest.SpyInstance;

  beforeEach(() => {
    MockIntersectionObserver.instances = [];
    MockResizeObserver.instances = [];
    contextsByCanvas = new WeakMap();

    (globalThis as unknown as { VideoFrame: typeof MockVideoFrame }).VideoFrame = MockVideoFrame;
    (
      globalThis as unknown as { IntersectionObserver: typeof MockIntersectionObserver }
    ).IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { ResizeObserver: typeof MockResizeObserver }).ResizeObserver =
      MockResizeObserver;
    Object.defineProperty(window, "devicePixelRatio", {
      value: 2,
      configurable: true,
    });

    getContextSpy = jest
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(function (this: HTMLCanvasElement, contextId: string) {
        if (contextId !== "2d") {
          return ReactNull;
        }
        let ctx = contextsByCanvas.get(this);
        if (!ctx) {
          ctx = createMock2DContext();
          contextsByCanvas.set(this, ctx);
        }
        return ctx as unknown as CanvasRenderingContext2D;
      });

    toBlobSpy = jest.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
      this: HTMLCanvasElement,
      cb: BlobCallback,
    ) {
      cb(new Blob([`${this.width}x${this.height}`], { type: "image/png" }));
    });

    toDataUrlSpy = jest
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockImplementation(function (this: HTMLCanvasElement) {
        return `data:image/png;base64,${this.width}x${this.height}`;
      });
  });

  afterEach(() => {
    disposeSharedImageCompositor();
    getContextSpy.mockRestore();
    toBlobSpy.mockRestore();
    toDataUrlSpy.mockRestore();
    (globalThis as { VideoFrame?: unknown }).VideoFrame = originalVideoFrame;
    globalThis.IntersectionObserver = originalIntersectionObserver;
    globalThis.ResizeObserver = originalResizeObserver;
    Object.defineProperty(window, "devicePixelRatio", {
      value: originalDevicePixelRatio,
      configurable: true,
    });
  });

  it("renders on Tier-1 zero-WebGL Canvas2D and NEVER closes borrowed VideoFrames", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(360);

    const onFramePresented = jest.fn();
    const viewport = new FastImageViewport({ onFramePresented });
    viewport.mount(container);

    const canvas = viewport.getCanvasElement()!;
    expect(canvas).toBeDefined();
    // Requested ONLY 2d contexts — zero WebGL contexts across Layer 0 and Layer 1
    expect(getContextSpy).not.toHaveBeenCalledWith("webgl", expect.anything());
    expect(getContextSpy).not.toHaveBeenCalledWith("webgl2", expect.anything());

    const ctx = contextsByCanvas.get(canvas)!;
    const borrowedFrame = new MockVideoFrame(1920, 1080);

    viewport.setPlaybackActive(true, 1, 1);
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: borrowedFrame as unknown as VideoFrame,
        borrowed: true,
        width: 1920,
        height: 1080,
      },
      makeMeta(),
    );

    expect(ctx.drawImage).toHaveBeenCalledWith(borrowedFrame, 0, 0);
    // Borrowed frame MUST NEVER be closed by the viewport
    expect(borrowedFrame.close).not.toHaveBeenCalled();
    expect(onFramePresented).toHaveBeenCalledTimes(1);

    // Disposing viewport still MUST NOT close the borrowed frame
    viewport.dispose();
    expect(borrowedFrame.close).not.toHaveBeenCalled();
  });

  it("keeps one owned source frame for native-size export across pause and resume", async () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(360);

    const viewport = new FastImageViewport();
    viewport.mount(container);

    // At high speed the panel has fewer pixels than the source.
    viewport.setPlaybackActive(true, 1, 4);
    const playingFrame = new MockVideoFrame(1280, 720);
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: playingFrame as unknown as VideoFrame,
        borrowed: false,
        width: 1280,
        height: 720,
      },
      makeMeta("/cam/front", 1),
    );
    expect(playingFrame.close).not.toHaveBeenCalled();
    expect(viewport.getCanvasElement()?.width).toBe(640);
    await viewport.exportPngBlob();
    expect(toBlobSpy.mock.instances[0]).toMatchObject({ width: 1280, height: 720 });

    // Paused: retains latest owned VideoFrame so pan/zoom/export work, closing previous on replace
    viewport.setPlaybackActive(false, 1, 1);
    const pausedFrame1 = new MockVideoFrame(1280, 720);
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: pausedFrame1 as unknown as VideoFrame,
        borrowed: false,
        width: 1280,
        height: 720,
      },
      makeMeta("/cam/front", 2),
    );
    expect(playingFrame.close).toHaveBeenCalledTimes(1);
    expect(pausedFrame1.close).not.toHaveBeenCalled();

    const pausedFrame2 = new MockVideoFrame(1280, 720);
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: pausedFrame2 as unknown as VideoFrame,
        borrowed: false,
        width: 1280,
        height: 720,
      },
      makeMeta("/cam/front", 3),
    );
    expect(pausedFrame1.close).toHaveBeenCalledTimes(1);
    expect(pausedFrame2.close).not.toHaveBeenCalled();

    // Resuming without a replacement must keep the frame available.
    viewport.setPlaybackActive(true, 1, 4);
    expect(pausedFrame2.close).not.toHaveBeenCalled();
    viewport.dispose();
    expect(pausedFrame2.close).toHaveBeenCalledTimes(1);
  });

  it("caps backing store to display size with adaptive DPR=1.0 during multi-camera/high-speed playback and snaps to full DPR on pause or zoom >1.5x", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(320);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(180);

    const viewport = new FastImageViewport();
    viewport.mount(container);
    const canvas = viewport.getCanvasElement()!;

    // Multi-camera playback (>4 panels) on 2x Retina caps effectiveDpr to 1.0 -> 320x180 (not 4K!)
    viewport.setPlaybackActive(true, 8, 1);
    expect(viewport.getEffectiveDpr()).toBe(1);

    const frame4k = new MockVideoFrame(3840, 2160);
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: frame4k as unknown as VideoFrame,
        borrowed: true,
        width: 3840,
        height: 2160,
      },
      makeMeta(),
    );
    expect(canvas.width).toBe(320);
    expect(canvas.height).toBe(180);

    // High-speed playback (>1.05x) with 1 panel also caps effectiveDpr to 1.0
    viewport.setPlaybackActive(true, 1, 4);
    expect(viewport.getEffectiveDpr()).toBe(1);

    // Zoom > 1.5x snaps immediately to full Retina DPR (2.0)
    viewport.zoomAt(2.0, 160, 90);
    expect(viewport.getEffectiveDpr()).toBe(2);

    // Reset zoom & pause snaps immediately to full Retina DPR (2.0) -> 640x360
    viewport.resetView();
    viewport.setPlaybackActive(false, 8, 1);
    expect(viewport.getEffectiveDpr()).toBe(2);

    const pausedBitmap = { width: 3840, height: 2160, close: jest.fn() } as unknown as ImageBitmap;
    viewport.presentFrame(
      { kind: "bitmap", bitmap: pausedBitmap, width: 3840, height: 2160 },
      makeMeta(),
    );
    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(360);

    viewport.dispose();
  });

  it("reports combined IntersectionObserver, ResizeObserver, and setTabVisible state via onViewportStateChange", () => {
    const states: ParticipantViewportState[] = [];
    const container = document.createElement("div");
    const viewport = new FastImageViewport({
      onViewportStateChange: (s) => states.push(s),
    });
    viewport.mount(container);

    // Initially 0x0 -> visible=false
    expect(states[states.length - 1]).toEqual(
      expect.objectContaining({ visible: false, cssWidth: 0, cssHeight: 0 }),
    );

    const wrapper = container.firstElementChild!;
    // Resize to 800x600 -> visible=true, isHero=true
    MockResizeObserver.instances[0]!.emit(wrapper, 800, 600);
    expect(states[states.length - 1]).toEqual({
      visible: true,
      cssWidth: 800,
      cssHeight: 600,
      dpr: 2,
      isHero: true,
    });

    // Scrolled offscreen -> visible=false
    MockIntersectionObserver.instances[0]!.emit(wrapper, "hidden");
    expect(states[states.length - 1]?.visible).toBe(false);

    // Back onscreen -> visible=true
    MockIntersectionObserver.instances[0]!.emit(wrapper, "intersecting");
    expect(states[states.length - 1]?.visible).toBe(true);

    // Inactive layout tab -> visible=false
    viewport.setTabVisible(false);
    expect(states[states.length - 1]?.visible).toBe(false);

    // Active tab again -> visible=true
    viewport.setTabVisible(true);
    expect(states[states.length - 1]?.visible).toBe(true);

    viewport.dispose();
  });

  it("blocks stale pre-seek capture metadata on invalidateForSeek and issues fresh decodedIdentity per frame", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(480);

    const viewport = new FastImageViewport();
    viewport.mount(container);

    const frame1 = new MockVideoFrame(640, 480);
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: frame1 as unknown as VideoFrame,
        borrowed: false,
        width: 640,
        height: 480,
      },
      makeMeta("/cam/front", 10),
    );

    const meta1 = viewport.getDisplayedMetadata();
    expect(meta1).toBeDefined();
    expect(meta1?.topic).toBe("/cam/front");
    expect(meta1?.imageWidth).toBe(640);
    expect(meta1?.imageHeight).toBe(480);
    expect(meta1?.nativeView).toBeDefined();

    // Seek invalidation blocks stale capture AND closes retained paused VideoFrame
    viewport.invalidateForSeek();
    expect(frame1.close).toHaveBeenCalledTimes(1);
    expect(viewport.getDisplayedMetadata()).toBeUndefined();

    // Next presented frame restores metadata with a distinct decodedIdentity
    const frame2 = new MockVideoFrame(640, 480);
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: frame2 as unknown as VideoFrame,
        borrowed: false,
        width: 640,
        height: 480,
      },
      makeMeta("/cam/front", 20),
    );
    const meta2 = viewport.getDisplayedMetadata();
    expect(meta2).toBeDefined();
    expect(meta2?.decodedIdentity).not.toBe(meta1?.decodedIdentity);
    expect(meta2?.timestamp).toEqual({ sec: 20, nsec: 0 });

    viewport.dispose();
  });

  it("handles wheel zoom, drag pan, resetView, and onViewModifiedChange callbacks", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(600);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(400);

    const onViewModifiedChange = jest.fn();
    const viewport = new FastImageViewport({ onViewModifiedChange });
    viewport.mount(container);

    const canvas = viewport.getCanvasElement()!;
    expect(viewport.hasModifiedView()).toBe(false);

    // Wheel zoom on canvas element (supports Segmentation viewControls.wheel dispatch)
    canvas.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -20, clientX: 300, clientY: 200, cancelable: true }),
    );
    expect(viewport.hasModifiedView()).toBe(true);
    expect(onViewModifiedChange).toHaveBeenLastCalledWith(true);

    // Reset restores unmodified state
    viewport.resetView();
    expect(viewport.hasModifiedView()).toBe(false);
    expect(onViewModifiedChange).toHaveBeenLastCalledWith(false);

    // Mousedown + window mousemove drag pans view (supports Segmentation viewControls.mouseDown)
    canvas.dispatchEvent(new MouseEvent("mousedown", { button: 0, clientX: 100, clientY: 100 }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 150, clientY: 120 }));
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 150, clientY: 120 }));
    expect(viewport.hasModifiedView()).toBe(true);

    viewport.dispose();
  });

  it("exports PNG blobs with 90/270-degree dimension swap + flip and synchronously encodes native data URLs", async () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(400);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(300);

    const viewport = new FastImageViewport();
    viewport.mount(container);
    viewport.setSettings(makeSettings({ rotation: 90, flipHorizontal: true, flipVertical: false }));

    const sourceFrame = new MockVideoFrame(1920, 1080) as unknown as VideoFrame;
    const blob = await viewport.exportPngBlob(sourceFrame);
    // 90-degree rotation swaps 1920x1080 -> 1080x1920 in exported PNG!
    expect(blob.type).toBe("image/png");
    expect(toBlobSpy).toHaveBeenCalled();
    const exportedCanvas = toBlobSpy.mock.instances[0] as HTMLCanvasElement;
    expect(exportedCanvas.width).toBe(1080);
    expect(exportedCanvas.height).toBe(1920);
    const exportedCtx = contextsByCanvas.get(exportedCanvas)!;
    expect(exportedCtx.scale).toHaveBeenCalledWith(-1, 1);
    expect(exportedCtx.rotate).toHaveBeenCalledWith(Math.PI / 2);

    // encodeDataUrlSync encodes native unrotated source dimensions (1920x1080) for Segmentation
    const dataUrl = viewport.encodeDataUrlSync(sourceFrame);
    expect(dataUrl).toBe("data:image/png;base64,1920x1080");

    viewport.dispose();
  });

  it("routes brightness/contrast adjustments to Tier-2 SharedImageCompositor with graceful Canvas2D fallback when WebGL2 is unavailable", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(360);

    const viewport = new FastImageViewport();
    viewport.mount(container);
    viewport.setSettings(makeSettings({ brightness: 75, contrast: 65 }));

    const canvas = viewport.getCanvasElement()!;
    const ctx = contextsByCanvas.get(canvas)!;
    const frame = new MockVideoFrame(1280, 720);

    // Without WebGL2 in jsdom, SharedImageCompositor returns false and FastImageViewport falls back cleanly to Canvas2D
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: frame as unknown as VideoFrame,
        borrowed: true,
        width: 1280,
        height: 720,
      },
      makeMeta(),
    );

    expect(ctx.drawImage).toHaveBeenCalledWith(frame, 0, 0);
    expect(frame.close).not.toHaveBeenCalled();

    viewport.dispose();
  });

  it("waits for native pixels on pause before exporting a zoomed segmentation image", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(320);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(180);
    const onFramePresented = jest.fn();
    const viewport = new FastImageViewport({ onFramePresented });
    viewport.mount(container);
    viewport.setPlaybackActive(true, 5, 3);
    viewport.presentFrame(
      {
        kind: "video-frame",
        borrowed: true,
        frame: new MockVideoFrame(1280, 720) as unknown as VideoFrame,
        width: 1280,
        height: 720,
      },
      makeMeta(),
    );
    viewport.setPlaybackActive(false, 5, 3);
    viewport.zoomAt(2, 100, 100);
    expect(viewport.encodeDataUrlSync()).toBe("");
    onFramePresented.mockClear();
    viewport.setPausedFrameProvider(() => ({
      frame: new MockVideoFrame(1280, 720) as unknown as VideoFrame,
    }));
    viewport.refreshPausedFrame();
    expect(onFramePresented).toHaveBeenCalledTimes(1);
    expect(viewport.encodeDataUrlSync()).toBe("data:image/png;base64,1280x720");
    viewport.dispose();
  });

  it("performs zero VideoFrame.clone() calls during active playback and lazily acquires a paused frame on demand", async () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(360);
    const viewport = new FastImageViewport();
    viewport.mount(container);
    const ctx = contextsByCanvas.get(viewport.getCanvasElement()!)!;

    const pausedOwned = new MockVideoFrame(1280, 720);
    const onPausedClosed = jest.fn();
    const pausedProvider = jest.fn(() => ({
      frame: pausedOwned as unknown as VideoFrame,
      onFrameClosed: onPausedClosed,
    }));
    viewport.setPausedFrameProvider(pausedProvider);

    // Active playback: borrowed VideoFrames MUST NEVER call frame.clone()!
    viewport.setPlaybackActive(true, 8, 4);
    const incoming1 = new MockVideoFrame(1280, 720);
    const cloneSpy1 = jest.spyOn(incoming1, "clone");
    viewport.presentFrame(
      {
        kind: "video-frame",
        borrowed: true,
        frame: incoming1 as unknown as VideoFrame,
        width: 1280,
        height: 720,
      },
      makeMeta("/cam/front", 1),
    );
    expect(cloneSpy1).not.toHaveBeenCalled();
    expect(incoming1.close).not.toHaveBeenCalled();
    expect(viewport.hasRetainedFrame()).toBe(false);

    const incoming2 = new MockVideoFrame(1280, 720);
    const cloneSpy2 = jest.spyOn(incoming2, "clone");
    viewport.presentFrame(
      {
        kind: "video-frame",
        borrowed: true,
        frame: incoming2 as unknown as VideoFrame,
        width: 1280,
        height: 720,
      },
      makeMeta("/cam/front", 2),
    );
    expect(cloneSpy2).not.toHaveBeenCalled();
    expect(viewport.hasRetainedFrame()).toBe(false);

    // Transition to pause -> DPR snaps from 1 to 2, triggering lazy pausedFrameProvider once!
    viewport.setPlaybackActive(false, 8, 4);
    expect(pausedProvider).toHaveBeenCalledTimes(1);
    expect(viewport.hasRetainedFrame()).toBe(true);
    expect(ctx.drawImage).toHaveBeenLastCalledWith(pausedOwned, 0, 0);

    // Pan/zoom/settings redraw using the retained paused frame without re-calling provider
    viewport.zoomAt(2, 320, 180);
    viewport.panBy(20, -15);
    viewport.setSettings(makeSettings({ rotation: 90, flipHorizontal: true }));
    expect(pausedProvider).toHaveBeenCalledTimes(1);
    expect(ctx.drawImage).toHaveBeenLastCalledWith(pausedOwned, 0, 0);

    await viewport.exportPngBlob();
    expect(toBlobSpy.mock.instances[0]).toMatchObject({ width: 720, height: 1280 });

    // Resuming playback immediately releases the borrowed-cloned paused surface (0 pinned surfaces!)
    viewport.setPlaybackActive(true, 8, 4);
    expect(pausedOwned.close).toHaveBeenCalledTimes(1);
    expect(onPausedClosed).toHaveBeenCalledTimes(1);
    expect(viewport.hasRetainedFrame()).toBe(false);

    // Seek invalidation blocks capture and rejects export until next frame paints
    viewport.invalidateForSeek();
    await expect(viewport.exportPngBlob()).rejects.toThrow();
    viewport.dispose();
    expect(pausedOwned.close).toHaveBeenCalledTimes(1);
  });

  it("never closes ImageBitmaps owned by DecodedImageBitmapCache on frame replacement or dispose", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(360);

    const cache = new DecodedImageBitmapCache({ maxBytes: 10 * 1024 * 1024 });
    const close1 = jest.fn();
    const close2 = jest.fn();
    const bmp1 = { width: 320, height: 240, close: close1 } as unknown as ImageBitmap;
    const bmp2 = { width: 320, height: 240, close: close2 } as unknown as ImageBitmap;
    const key1 = DecodedImageBitmapCache.makeKey("/cam/jpeg", 1n);
    const key2 = DecodedImageBitmapCache.makeKey("/cam/jpeg", 2n);
    cache.set(key1, "/cam/jpeg", bmp1);
    cache.set(key2, "/cam/jpeg", bmp2);

    const viewport = new FastImageViewport();
    viewport.mount(container);
    viewport.presentFrame(
      { kind: "bitmap", bitmap: bmp1, width: 320, height: 240 },
      makeMeta("/cam/jpeg", 1),
    );
    viewport.presentFrame(
      { kind: "bitmap", bitmap: bmp2, width: 320, height: 240 },
      makeMeta("/cam/jpeg", 2),
    );
    viewport.dispose();

    // Neither cached bitmap may be closed by viewport replacement/dispose!
    expect(close1).not.toHaveBeenCalled();
    expect(close2).not.toHaveBeenCalled();

    // Cache disposal closes them cleanly.
    cache.dispose();
    expect(close1).toHaveBeenCalledTimes(1);
    expect(close2).toHaveBeenCalledTimes(1);
  });

  it("stages annotations atomically and flushes them synchronously with presentFrame or flushStagedAnnotations", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(360);

    const viewport = new FastImageViewport();
    viewport.mount(container);

    const canvases = container.querySelectorAll("canvas");
    expect(canvases).toHaveLength(2);
    const annCtx = contextsByCanvas.get(canvases[1]!)!;
    annCtx.clearRect.mockClear();

    const annotations = new Map<string, NormalizedAnnotations>([
      [
        "/cam/ann",
        {
          annotations: [
            {
              type: "circle",
              stamp: { sec: 1, nsec: 0 },
              messagePath: ["circles", 0],
              position: { x: 100, y: 100 },
              radius: 10,
              thickness: 2,
              outlineColor: { r: 1, g: 0, b: 0, a: 1 },
              fillColor: undefined,
            },
          ],
          originalMessage: makeMeta().event as unknown as NormalizedAnnotations["originalMessage"],
        },
      ],
    ]);

    // Staging does NOT paint immediately.
    viewport.stageAnnotations(annotations);
    expect(annCtx.clearRect).not.toHaveBeenCalled();

    // Painting the video frame flushes staged annotations synchronously in the same call!
    const frame = new MockVideoFrame(640, 360);
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: frame as unknown as VideoFrame,
        borrowed: true,
        width: 640,
        height: 360,
      },
      makeMeta("/cam/front", 1),
    );
    expect(annCtx.clearRect).toHaveBeenCalledTimes(1);
    expect(annCtx.arc).toHaveBeenCalledTimes(1);

    // Clearing via stageAnnotations + flushStagedAnnotations works for unchanged video commits.
    annCtx.clearRect.mockClear();
    viewport.stageAnnotations(new Map());
    expect(annCtx.clearRect).not.toHaveBeenCalled();
    viewport.flushStagedAnnotations();
    expect(annCtx.clearRect).toHaveBeenCalledTimes(1);

    viewport.dispose();
  });

  it("renders 2D segmentation mask bitplanes natively on canvas[2] (zIndex 1) without altering canvas[0] or canvas[1]", async () => {
    const originalImageData = (globalThis as { ImageData?: unknown }).ImageData;
    if (typeof globalThis.ImageData === "undefined") {
      class PolyfillImageData {
        public readonly width: number;
        public readonly height: number;
        public readonly data: Uint8ClampedArray;
        public constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
          this.data = new Uint8ClampedArray(w * h * 4);
        }
      }
      (globalThis as unknown as { ImageData: typeof PolyfillImageData }).ImageData =
        PolyfillImageData;
    }

    const maskCache = new MaskPlaneCache(undefined);
    const maskOverlay = createSegmentationMaskOverlay();
    const bridge = {
      maskOverlay,
      maskPlanes: {
        get: () => maskCache,
        dispose: () => {
          maskCache.dispose();
        },
      },
    } as unknown as SegmentationPanelBridge;

    try {
      const container = document.createElement("div");
      jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
      jest.spyOn(container, "clientHeight", "get").mockReturnValue(360);

      const viewport = new FastImageViewport();
      viewport.mount(container);
      viewport.setSegmentationMaskBridge(bridge);

      const meta = makeMeta("/cam/front", 10);
      const logTimeNs = (10n * 1_000_000_000n + 500n).toString();
      const counts = encodeCounts([0, 4 * 4]);
      const ready = new Promise<void>((resolve) => maskCache.onReady(resolve));

      maskOverlay.set({
        frame: (topic, timeNs) =>
          topic === "/cam/front" && timeNs === logTimeNs
            ? {
                geometry: {
                  id: 7,
                  topic: "/cam/front",
                  logTimeNs,
                  width: 4,
                  height: 4,
                  instanceIds: ["inst-1"],
                  counts: [counts],
                },
                style: {
                  colors: [[1, 0, 0]],
                  visible: [true],
                  selected: [false],
                  opacity: 0.5,
                },
              }
            : undefined,
        upcoming: () => [],
      });

      const frame = new MockVideoFrame(4, 4);
      viewport.presentFrame(
        {
          kind: "video-frame",
          frame: frame as unknown as VideoFrame,
          borrowed: true,
          width: 4,
          height: 4,
        },
        meta,
      );

      // Wait for async mask plane build -> triggers onReady -> mounts canvas[2] and draws mask!
      await ready;
      const canvases = container.querySelectorAll("canvas");
      expect(canvases).toHaveLength(3);
      expect(canvases[0]!.style.zIndex).toBe("0");
      expect(canvases[1]!.style.zIndex).toBe("2");
      expect(canvases[2]!.dataset.testid).toBe("fast-image-mask-canvas");
      expect(canvases[2]!.style.zIndex).toBe("1");

      const maskCtx = contextsByCanvas.get(canvases[2]!)!;
      expect(maskCtx.drawImage).toHaveBeenCalledTimes(1);

      viewport.dispose();
    } finally {
      maskCache.dispose();
      (globalThis as { ImageData?: unknown }).ImageData = originalImageData;
    }
  });

  it("scales playback-downscaled ImageBitmaps into full logical source coordinates while preserving native metadata", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(360);

    const viewport = new FastImageViewport();
    viewport.mount(container);
    const ctx = contextsByCanvas.get(viewport.getCanvasElement()!)!;

    const scaledBitmap = { width: 640, height: 360, close: jest.fn() } as unknown as ImageBitmap;
    viewport.presentFrame(
      { kind: "bitmap", bitmap: scaledBitmap, width: 1920, height: 1080 },
      makeMeta("/cam4/image", 1),
    );

    // Draws 640x360 bitmap stretched into logical 1920x1080 space (so annotations & CameraInfo stay exact!).
    expect(ctx.drawImage).toHaveBeenLastCalledWith(scaledBitmap, 0, 0, 1920, 1080);
    expect(viewport.getDisplayedMetadata()).toEqual(
      expect.objectContaining({ imageWidth: 1920, imageHeight: 1080, topic: "/cam4/image" }),
    );

    viewport.dispose();
  });

  it("preserves full native resolution for pillarboxed 4:3 images and uses full Retina backing store when zoomed >1.5x", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(1280);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(720);

    const viewport = new FastImageViewport();
    viewport.mount(container);
    const canvas = viewport.getCanvasElement()!;

    // 640x480 (4:3) source inside 1280x720 (16:9, dpr=2) panel -> backing scale = 480/720 -> 854x480
    // (preserves exact 640x480 native pixels inside the pillarboxed image instead of clamping to 640x360!)
    const frame43 = new MockVideoFrame(640, 480);
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: frame43 as unknown as VideoFrame,
        borrowed: false,
        width: 640,
        height: 480,
      },
      makeMeta(),
    );
    expect(canvas.width).toBe(854);
    expect(canvas.height).toBe(480);

    // Zooming past 1.5x unlocks full display*dpr backing store (2560x1440) for sharp zoomed edges
    viewport.zoomAt(2.0, 640, 360);
    expect(canvas.width).toBe(2560);
    expect(canvas.height).toBe(1440);

    viewport.dispose();
  });

  it("skips fillRect background clear on steady-state full-bleed Tier-1 VideoFrame blits and keeps fillRect when letterboxed", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(360);

    const viewport = new FastImageViewport();
    viewport.mount(container);
    const canvas = viewport.getCanvasElement()!;
    const ctx = contextsByCanvas.get(canvas)!;

    // Full-bleed 16:9 (1920x1080) in 16:9 (640x360) -> image covers 100% of backing store!
    viewport.setPlaybackActive(true, 1, 1);
    const frame1 = new MockVideoFrame(1920, 1080);
    const frame2 = new MockVideoFrame(1920, 1080);
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: frame1 as unknown as VideoFrame,
        borrowed: true,
        width: 1920,
        height: 1080,
      },
      makeMeta("/cam/front", 1),
    );
    ctx.fillRect.mockClear();
    ctx.setTransform.mockClear();
    ctx.drawImage.mockClear();

    // Steady-state frame 2 executes ONLY setTransform + drawImage (zero fillRect!)
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: frame2 as unknown as VideoFrame,
        borrowed: true,
        width: 1920,
        height: 1080,
      },
      makeMeta("/cam/front", 2),
    );
    expect(ctx.fillRect).not.toHaveBeenCalled();
    expect(ctx.setTransform).toHaveBeenCalledTimes(1);
    expect(ctx.drawImage).toHaveBeenCalledTimes(1);
    expect(ctx.drawImage).toHaveBeenCalledWith(frame2, 0, 0);

    // Letterboxed/pillarboxed 4:3 (640x480) in 16:9 (640x360) MUST still clear bars via fillRect!
    const frame43 = new MockVideoFrame(640, 480);
    ctx.fillRect.mockClear();
    viewport.presentFrame(
      {
        kind: "video-frame",
        frame: frame43 as unknown as VideoFrame,
        borrowed: true,
        width: 640,
        height: 480,
      },
      makeMeta("/cam/front", 3),
    );
    expect(ctx.fillRect).toHaveBeenCalledTimes(1);

    viewport.dispose();
  });

  it("caps effectiveDpr at >= 2 panels during playback on 150% DPI displays, requests 2d without desynchronized, and snaps back on pause or zoom >1.5x", () => {
    Object.defineProperty(window, "devicePixelRatio", {
      value: 1.5,
      configurable: true,
    });
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(360);

    const viewport = new FastImageViewport();
    viewport.mount(container);

    // Must request { alpha: false } WITHOUT desynchronized: true (avoids multi-swapchain overhead on Windows D3D11).
    expect(getContextSpy).toHaveBeenCalledWith("2d", { alpha: false });
    expect(getContextSpy).not.toHaveBeenCalledWith(
      "2d",
      expect.objectContaining({ desynchronized: true }),
    );

    // Single panel at 1x speed preserves full 1.5x DPI.
    viewport.setPlaybackActive(true, 1, 1);
    expect(viewport.getEffectiveDpr()).toBe(1.5);

    // >= 2 panels at 1x speed caps effectiveDpr to 1.0 (55% fewer rasterized pixels on 150% DPI Windows laptops!).
    viewport.setPlaybackActive(true, 2, 1);
    expect(viewport.getEffectiveDpr()).toBe(1);
    viewport.setPlaybackActive(true, 4, 1);
    expect(viewport.getEffectiveDpr()).toBe(1);

    // Zooming > 1.5x immediately snaps back to full 1.5x DPI.
    viewport.zoomAt(2.0, 320, 180);
    expect(viewport.getEffectiveDpr()).toBe(1.5);

    // Resetting zoom & pausing immediately snaps back to full 1.5x DPI.
    viewport.resetView();
    viewport.setPlaybackActive(false, 2, 1);
    expect(viewport.getEffectiveDpr()).toBe(1.5);

    viewport.dispose();
  });

  it("rasterizes undistorted 2D masks at viewport backing size during playback, full-res on pause, and releases raster resources after 2s idle or document.hidden", async () => {
    const originalImageData = (globalThis as { ImageData?: unknown }).ImageData;
    const allocatedImageDataSizes: Array<{ width: number; height: number }> = [];
    class TrackedImageData {
      public readonly width: number;
      public readonly height: number;
      public readonly data: Uint8ClampedArray;
      public constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
        this.data = new Uint8ClampedArray(w * h * 4);
        allocatedImageDataSizes.push({ width: w, height: h });
      }
    }
    (globalThis as unknown as { ImageData: typeof TrackedImageData }).ImageData = TrackedImageData;

    const maskCache = new MaskPlaneCache(undefined);
    const maskOverlay = createSegmentationMaskOverlay();
    const bridge = {
      maskOverlay,
      maskPlanes: {
        get: () => maskCache,
        dispose: () => {
          maskCache.dispose();
        },
      },
    } as unknown as SegmentationPanelBridge;

    try {
      const container = document.createElement("div");
      jest.spyOn(container, "clientWidth", "get").mockReturnValue(320);
      jest.spyOn(container, "clientHeight", "get").mockReturnValue(180);

      const viewport = new FastImageViewport();
      viewport.mount(container);
      viewport.setSegmentationMaskBridge(bridge);
      viewport.setPlaybackActive(true, 4, 1); // effectiveDpr = 1 -> backing 320x180

      const meta = makeMeta("/cam/front", 10);
      const logTimeNs = (10n * 1_000_000_000n + 500n).toString();
      const counts = encodeCounts([0, 640 * 360]);
      let showMask = true;
      const ready = new Promise<void>((resolve) => maskCache.onReady(resolve));

      maskOverlay.set({
        frame: (topic, timeNs) =>
          showMask && topic === "/cam/front" && timeNs === logTimeNs
            ? {
                geometry: {
                  id: 11,
                  topic: "/cam/front",
                  logTimeNs,
                  width: 640,
                  height: 360,
                  instanceIds: ["inst-1"],
                  counts: [counts],
                },
                style: {
                  colors: [[0, 1, 0]],
                  visible: [true],
                  selected: [false],
                  opacity: 0.5,
                },
              }
            : undefined,
        upcoming: () => [],
      });

      const frame = new MockVideoFrame(640, 360);
      viewport.presentFrame(
        {
          kind: "video-frame",
          frame: frame as unknown as VideoFrame,
          borrowed: true,
          width: 640,
          height: 360,
        },
        meta,
      );
      await ready;

      // During playback on 320x180 backing store, mask rasterizes at 320x180 (NOT full 640x360!).
      expect(allocatedImageDataSizes).toEqual([{ width: 320, height: 180 }]);

      // Pausing immediately upgrades mask raster to full native 640x360!
      viewport.setPlaybackActive(false, 4, 1);
      expect(allocatedImageDataSizes.at(-1)).toEqual({ width: 640, height: 360 });

      // Clear mask and verify 2s idle timer releases maskRasterCanvas/ImageData cleanly.
      jest.useFakeTimers();
      try {
        showMask = false;
        maskOverlay.invalidate();
        const allocCountBeforeIdle = allocatedImageDataSizes.length;
        jest.advanceTimersByTime(2_000);

        // Showing the exact same mask again MUST re-allocate ImageData (proving idle release freed it!).
        showMask = true;
        maskOverlay.invalidate();
        expect(allocatedImageDataSizes.length).toBe(allocCountBeforeIdle + 1);

        // Switching document.hidden immediately releases maskRasterCanvas/ImageData too!
        const allocCountBeforeHidden = allocatedImageDataSizes.length;
        Object.defineProperty(document, "hidden", { value: true, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
        Object.defineProperty(document, "hidden", { value: false, configurable: true });

        maskOverlay.invalidate();
        expect(allocatedImageDataSizes.length).toBe(allocCountBeforeHidden + 1);
      } finally {
        jest.useRealTimers();
      }

      viewport.dispose();
    } finally {
      maskCache.dispose();
      (globalThis as { ImageData?: unknown }).ImageData = originalImageData;
    }
  });

  it("supports borrowed downscaled ImageBitmaps with logical dimensions without closing them and falls back to pausedFrameProvider if evicted", () => {
    const container = document.createElement("div");
    jest.spyOn(container, "clientWidth", "get").mockReturnValue(640);
    jest.spyOn(container, "clientHeight", "get").mockReturnValue(360);

    const viewport = new FastImageViewport();
    viewport.mount(container);
    const ctx = contextsByCanvas.get(viewport.getCanvasElement()!)!;

    const pausedFullRes = new MockVideoFrame(1920, 1080);
    const pausedProvider = jest.fn(() => ({
      frame: pausedFullRes as unknown as VideoFrame,
    }));
    viewport.setPausedFrameProvider(pausedProvider);
    viewport.setPlaybackActive(false, 2, 1);

    const borrowedClose = jest.fn();
    const borrowedPreview = {
      width: 640,
      height: 360,
      close: borrowedClose,
    } as unknown as ImageBitmap;

    viewport.presentFrame(
      {
        kind: "bitmap",
        bitmap: borrowedPreview,
        borrowed: true,
        width: 1920,
        height: 1080,
      },
      makeMeta("/cam/front", 5),
    );
    expect(ctx.drawImage).toHaveBeenLastCalledWith(borrowedPreview, 0, 0, 1920, 1080);
    expect(viewport.getDisplayedMetadata()).toEqual(
      expect.objectContaining({ imageWidth: 1920, imageHeight: 1080 }),
    );
    expect(borrowedClose).not.toHaveBeenCalled();

    // If coordinator later closes/purges the borrowed preview bitmap (width becomes 0),
    // paused zoom transparently upgrades via pausedFrameProvider instead of throwing!
    (borrowedPreview as { width: number }).width = 0;
    (borrowedPreview as { height: number }).height = 0;
    viewport.zoomAt(2.0, 320, 180);
    expect(pausedProvider).toHaveBeenCalledTimes(1);
    expect(ctx.drawImage).toHaveBeenLastCalledWith(pausedFullRes, 0, 0);
    expect(borrowedClose).not.toHaveBeenCalled();

    // Resuming playback or disposing viewport NEVER closes a borrowed bitmap.
    viewport.setPlaybackActive(true, 2, 1);
    viewport.dispose();
    expect(borrowedClose).not.toHaveBeenCalled();
  });
});
