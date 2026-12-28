// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { PinholeCameraModel } from "@foxglove/den/image";

import { createFallbackCameraInfo } from "./ImageViewTransform";
import {
  SharedImageCompositor,
  disposeSharedImageCompositor,
  getSharedImageCompositor,
  type CompositeRenderRequest,
} from "./SharedImageCompositor";

type MockEventListener = (event: { preventDefault?: () => void }) => void;

type MockGl2Context = {
  VERTEX_SHADER: number;
  FRAGMENT_SHADER: number;
  COMPILE_STATUS: number;
  LINK_STATUS: number;
  TEXTURE_2D: number;
  TEXTURE0: number;
  TEXTURE1: number;
  TEXTURE_WRAP_S: number;
  TEXTURE_WRAP_T: number;
  TEXTURE_MIN_FILTER: number;
  TEXTURE_MAG_FILTER: number;
  CLAMP_TO_EDGE: number;
  LINEAR: number;
  NEAREST: number;
  RGBA: number;
  R8UI: number;
  R16UI: number;
  R32UI: number;
  RED_INTEGER: number;
  UNSIGNED_BYTE: number;
  UNSIGNED_SHORT: number;
  UNSIGNED_INT: number;
  TRIANGLES: number;
  COLOR_BUFFER_BIT: number;
  SCISSOR_TEST: number;
  UNPACK_ALIGNMENT: number;
  UNPACK_FLIP_Y_WEBGL: number;
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: number;
  createShader: jest.Mock;
  shaderSource: jest.Mock;
  compileShader: jest.Mock;
  getShaderParameter: jest.Mock;
  deleteShader: jest.Mock;
  createProgram: jest.Mock;
  attachShader: jest.Mock;
  linkProgram: jest.Mock;
  getProgramParameter: jest.Mock;
  deleteProgram: jest.Mock;
  createVertexArray: jest.Mock;
  bindVertexArray: jest.Mock;
  deleteVertexArray: jest.Mock;
  getUniformLocation: jest.Mock;
  createTexture: jest.Mock;
  bindTexture: jest.Mock;
  texParameteri: jest.Mock;
  texImage2D: jest.Mock;
  texSubImage2D: jest.Mock;
  deleteTexture: jest.Mock;
  activeTexture: jest.Mock;
  pixelStorei: jest.Mock;
  enable: jest.Mock;
  scissor: jest.Mock;
  viewport: jest.Mock;
  clearColor: jest.Mock;
  clear: jest.Mock;
  useProgram: jest.Mock;
  uniform1i: jest.Mock;
  uniform1ui: jest.Mock;
  uniform1f: jest.Mock;
  uniform2f: jest.Mock;
  uniform3fv: jest.Mock;
  uniform4f: jest.Mock;
  drawArrays: jest.Mock;
  isContextLost: jest.Mock;
};

function createMockGl2(): MockGl2Context {
  let nextId = 1;
  return {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    CLAMP_TO_EDGE: 0x812f,
    LINEAR: 0x2601,
    NEAREST: 0x2600,
    RGBA: 0x1908,
    R8UI: 0x8232,
    R16UI: 0x8234,
    R32UI: 0x8236,
    RED_INTEGER: 0x8d94,
    UNSIGNED_BYTE: 0x1401,
    UNSIGNED_SHORT: 0x1403,
    UNSIGNED_INT: 0x1405,
    TRIANGLES: 0x0004,
    COLOR_BUFFER_BIT: 0x4000,
    SCISSOR_TEST: 0x0c11,
    UNPACK_ALIGNMENT: 0x0cf5,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    createShader: jest.fn(() => ({ id: nextId++ })),
    shaderSource: jest.fn(),
    compileShader: jest.fn(),
    getShaderParameter: jest.fn(() => true),
    deleteShader: jest.fn(),
    createProgram: jest.fn(() => ({ id: nextId++ })),
    attachShader: jest.fn(),
    linkProgram: jest.fn(),
    getProgramParameter: jest.fn(() => true),
    deleteProgram: jest.fn(),
    createVertexArray: jest.fn(() => ({ id: nextId++ })),
    bindVertexArray: jest.fn(),
    deleteVertexArray: jest.fn(),
    getUniformLocation: jest.fn((_prog: unknown, name: string) => ({ name })),
    createTexture: jest.fn(() => ({ id: nextId++ })),
    bindTexture: jest.fn(),
    texParameteri: jest.fn(),
    texImage2D: jest.fn(),
    texSubImage2D: jest.fn(),
    deleteTexture: jest.fn(),
    activeTexture: jest.fn(),
    pixelStorei: jest.fn(),
    enable: jest.fn(),
    scissor: jest.fn(),
    viewport: jest.fn(),
    clearColor: jest.fn(),
    clear: jest.fn(),
    useProgram: jest.fn(),
    uniform1i: jest.fn(),
    uniform1ui: jest.fn(),
    uniform1f: jest.fn(),
    uniform2f: jest.fn(),
    uniform3fv: jest.fn(),
    uniform4f: jest.fn(),
    drawArrays: jest.fn(),
    isContextLost: jest.fn(() => false),
  };
}

class MockOffscreenCanvas {
  public width: number;
  public height: number;
  public readonly listeners = new Map<string, Set<MockEventListener>>();
  public readonly getContext: jest.Mock;
  public readonly transferToImageBitmap: jest.Mock;

  public constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.getContext = jest.fn(() => MockOffscreenCanvas.nextGl2);
    this.transferToImageBitmap = jest.fn(() => ({
      width: this.width,
      height: this.height,
      close: jest.fn(),
    }));
    MockOffscreenCanvas.instances.push(this);
  }

  public addEventListener(type: string, listener: MockEventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  public removeEventListener(type: string, listener: MockEventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  public dispatch(type: string, event: { preventDefault?: () => void } = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  public static nextGl2: MockGl2Context | undefined = undefined;
  public static instances: MockOffscreenCanvas[] = [];
}

function createTargetCtx(): {
  ctx: CanvasRenderingContext2D;
  drawImage: jest.Mock;
  setTransform: jest.Mock;
  clearRect: jest.Mock;
} {
  const drawImage = jest.fn();
  const setTransform = jest.fn();
  const clearRect = jest.fn();
  const ctx = {
    drawImage,
    setTransform,
    clearRect,
  } as unknown as CanvasRenderingContext2D;
  return { ctx, drawImage, setTransform, clearRect };
}

function makeRequest(overrides: Partial<CompositeRenderRequest> = {}): CompositeRenderRequest {
  const source = { width: 640, height: 480, close: jest.fn() } as unknown as ImageBitmap;
  const model = new PinholeCameraModel(createFallbackCameraInfo(640, 480));
  return {
    source,
    sourceWidth: 640,
    sourceHeight: 480,
    targetWidth: 320,
    targetHeight: 240,
    frustum: { left: -0.64, right: 0.64, top: 0.48, bottom: -0.48 },
    rotation: 0,
    cameraModel: model,
    planeBounds: undefined,
    brightnessOffset: 0.15,
    contrastGain: 1.25,
    backgroundRgba: [0.07, 0.07, 0.09, 1],
    ...overrides,
  };
}

describe("SharedImageCompositor", () => {
  const originalOffscreenCanvas = globalThis.OffscreenCanvas;

  beforeEach(() => {
    MockOffscreenCanvas.instances = [];
    MockOffscreenCanvas.nextGl2 = createMockGl2();
    (globalThis as unknown as { OffscreenCanvas: typeof MockOffscreenCanvas }).OffscreenCanvas =
      MockOffscreenCanvas;
  });

  afterEach(() => {
    disposeSharedImageCompositor();
    (globalThis as unknown as { OffscreenCanvas: typeof OffscreenCanvas }).OffscreenCanvas =
      originalOffscreenCanvas;
  });

  it("allocates MAX 1 WebGL2 context across multiple panels, draws 1 fullscreen triangle (3 verts), pools textures, and blits directly without transferToImageBitmap churn", () => {
    const gl = MockOffscreenCanvas.nextGl2!;
    const compositor = new SharedImageCompositor();
    const target1 = createTargetCtx();
    const target2 = createTargetCtx();

    const ok1 = compositor.renderToCanvas2D(makeRequest(), target1.ctx);
    const ok2 = compositor.renderToCanvas2D(makeRequest(), target2.ctx);

    expect(ok1).toBe(true);
    expect(ok2).toBe(true);

    // Strictly ONE OffscreenCanvas & ONE WebGL2 context created across multiple panels!
    expect(MockOffscreenCanvas.instances).toHaveLength(1);
    const offscreen = MockOffscreenCanvas.instances[0]!;
    expect(offscreen.getContext).toHaveBeenCalledTimes(1);
    expect(offscreen.getContext).toHaveBeenCalledWith(
      "webgl2",
      expect.objectContaining({
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
      }),
    );

    // 1 fullscreen triangle = 3 vertices per draw (NOT 20,000 tris!)
    expect(gl.drawArrays).toHaveBeenCalledTimes(2);
    expect(gl.drawArrays).toHaveBeenNthCalledWith(1, gl.TRIANGLES, 0, 3);
    expect(gl.drawArrays).toHaveBeenNthCalledWith(2, gl.TRIANGLES, 0, 3);

    // First upload allocates with texImage2D; second upload at identical 640x480 reuses pooled texture via texSubImage2D!
    expect(gl.createTexture).toHaveBeenCalledTimes(1);
    expect(gl.texImage2D).toHaveBeenCalledTimes(1);
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);

    // Direct sub-rect drawImage avoids transferToImageBitmap() allocation/detachment churn.
    expect(offscreen.transferToImageBitmap).not.toHaveBeenCalled();
    expect(target1.drawImage).toHaveBeenCalledWith(offscreen, 0, 0, 320, 240, 0, 0, 320, 240);
    expect(target2.drawImage).toHaveBeenCalledWith(offscreen, 0, 0, 320, 240, 0, 0, 320, 240);

    compositor.dispose();
  });

  it("uses a high-water-mark OffscreenCanvas with viewport/scissor sub-rects so heterogeneous panels never thrash framebuffer size", () => {
    const gl = MockOffscreenCanvas.nextGl2!;
    const compositor = new SharedImageCompositor();
    const targetLarge = createTargetCtx();
    const targetSmall = createTargetCtx();

    // Render 800x450 first, then 320x180, then 640x360 inside the same frame loop.
    expect(
      compositor.renderToCanvas2D(
        makeRequest({ targetWidth: 800, targetHeight: 450 }),
        targetLarge.ctx,
      ),
    ).toBe(true);
    const offscreen = MockOffscreenCanvas.instances[0]!;
    expect(offscreen.width).toBe(800);
    expect(offscreen.height).toBe(450);

    expect(
      compositor.renderToCanvas2D(
        makeRequest({ targetWidth: 320, targetHeight: 180 }),
        targetSmall.ctx,
      ),
    ).toBe(true);
    // High-water-mark stays 800x450 (NO shrink / framebuffer reallocation!).
    expect(offscreen.width).toBe(800);
    expect(offscreen.height).toBe(450);
    // WebGL Y origin is bottom-left: top-left 320x180 sits at glY = 450 - 180 = 270.
    expect(gl.viewport).toHaveBeenLastCalledWith(0, 270, 320, 180);
    expect(gl.scissor).toHaveBeenLastCalledWith(0, 270, 320, 180);
    expect(targetSmall.drawImage).toHaveBeenLastCalledWith(
      offscreen,
      0,
      0,
      320,
      180,
      0,
      0,
      320,
      180,
    );

    compositor.dispose();
  });

  it("pools textures for 8+ heterogeneous cameras without eviction thrashing", () => {
    const gl = MockOffscreenCanvas.nextGl2!;
    const compositor = new SharedImageCompositor();
    const target = createTargetCtx();

    // 8 distinct cameras with different resolutions / panel texture keys.
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 8; i++) {
        const w = 640 + i * 16;
        const h = 360 + i * 8;
        expect(
          compositor.renderToCanvas2D(
            makeRequest({
              sourceWidth: w,
              sourceHeight: h,
              textureKey: `panel-${i}`,
              activePanelCount: 8,
            }),
            target.ctx,
          ),
        ).toBe(true);
      }
    }

    // Strictly 8 textures created (never evicted!) -> 8 texImage2D + 16 texSubImage2D!
    expect(gl.createTexture).toHaveBeenCalledTimes(8);
    expect(gl.deleteTexture).not.toHaveBeenCalled();
    expect(gl.texImage2D).toHaveBeenCalledTimes(8);
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(16);

    compositor.dispose();
  });

  it("renders distorted segmentation mask bitplanes on a lazy alpha WebGL2 context without altering the video context", () => {
    const compositor = new SharedImageCompositor();
    const target = createTargetCtx();
    const model = new PinholeCameraModel(createFallbackCameraInfo(8, 8));

    const ok = compositor.renderMaskToCanvas2D(
      {
        geometryId: 1,
        planes: {
          width: 8,
          height: 8,
          slots: 1,
          format: "R8UI",
          planes: [new Uint8Array(64).fill(1)],
          areas: [64],
          buildMs: 0.1,
        },
        style: {
          colors: [[0, 1, 0]],
          visible: [true],
          selected: [false],
          opacity: 0.4,
        },
        sourceWidth: 8,
        sourceHeight: 8,
        targetWidth: 160,
        targetHeight: 120,
        frustum: { left: -0.5, right: 0.5, top: 0.5, bottom: -0.5 },
        rotation: 0,
        cameraModel: model,
        planeBounds: undefined,
      },
      target.ctx,
    );

    expect(ok).toBe(true);
    expect(MockOffscreenCanvas.instances).toHaveLength(1);
    expect(MockOffscreenCanvas.instances[0]!.getContext).toHaveBeenCalledWith(
      "webgl2",
      expect.objectContaining({ alpha: true }),
    );
    expect(target.clearRect).toHaveBeenCalledWith(0, 0, 160, 120);
    expect(target.drawImage).toHaveBeenCalledTimes(1);

    compositor.dispose();
  });

  it("handles webglcontextlost gracefully and recovers on webglcontextrestored", () => {
    const gl = MockOffscreenCanvas.nextGl2!;
    const compositor = new SharedImageCompositor();
    const target = createTargetCtx();

    expect(compositor.renderToCanvas2D(makeRequest(), target.ctx)).toBe(true);
    const offscreen = MockOffscreenCanvas.instances[0]!;

    // Simulate WebGL context loss
    const preventDefault = jest.fn();
    gl.isContextLost.mockReturnValue(true);
    offscreen.dispatch("webglcontextlost", { preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);

    // While lost, renderToCanvas2D returns false so caller can fall back to Canvas2D cleanly
    expect(compositor.renderToCanvas2D(makeRequest(), target.ctx)).toBe(false);

    // Simulate context restore
    gl.isContextLost.mockReturnValue(false);
    offscreen.dispatch("webglcontextrestored");
    expect(compositor.renderToCanvas2D(makeRequest(), target.ctx)).toBe(true);

    compositor.dispose();
  });

  it("returns false cleanly when WebGL2 is unavailable", () => {
    MockOffscreenCanvas.nextGl2 = undefined;
    const compositor = new SharedImageCompositor();
    const target = createTargetCtx();

    expect(compositor.renderToCanvas2D(makeRequest(), target.ctx)).toBe(false);
    compositor.dispose();
  });

  it("exposes a singleton via getSharedImageCompositor / disposeSharedImageCompositor", () => {
    const a = getSharedImageCompositor();
    const b = getSharedImageCompositor();
    expect(a).toBe(b);
    disposeSharedImageCompositor();
    const c = getSharedImageCompositor();
    expect(c).not.toBe(a);
  });

  it("retries texImage2D instead of calling texSubImage2D when the initial texture upload throws", () => {
    const gl = MockOffscreenCanvas.nextGl2!;
    const compositor = new SharedImageCompositor();
    const target = createTargetCtx();

    // First upload throws during texImage2D
    gl.texImage2D.mockImplementationOnce(() => {
      throw new Error("Transient upload failure");
    });
    expect(compositor.renderToCanvas2D(makeRequest(), target.ctx)).toBe(false);
    expect(gl.texImage2D).toHaveBeenCalledTimes(1);
    expect(gl.texSubImage2D).not.toHaveBeenCalled();

    // Second frame MUST retry texImage2D (texture was not yet allocated), NOT call texSubImage2D!
    expect(compositor.renderToCanvas2D(makeRequest(), target.ctx)).toBe(true);
    expect(gl.texImage2D).toHaveBeenCalledTimes(2);
    expect(gl.texSubImage2D).not.toHaveBeenCalled();

    // Third frame after successful allocation uses fast texSubImage2D
    expect(compositor.renderToCanvas2D(makeRequest(), target.ctx)).toBe(true);
    expect(gl.texImage2D).toHaveBeenCalledTimes(2);
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);

    compositor.dispose();
  });
});
