// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers JS #private to WeakMap lookups; TS private compiles to direct V8 hidden-class slots on hot render paths. */

import type { PinholeCameraModel } from "@foxglove/den/image";

import {
  type ImageRotation,
  type NormalizedFrustum,
  type UndistortedPlaneBounds,
  hasNonZeroDistortion,
} from "./ImageViewTransform";
import { type CompositeMaskDraw, MaskGlOverlay } from "./compositeMask";

export type CompositeSource = VideoFrame | ImageBitmap | ImageData;

export type CompositeRenderRequest = Readonly<{
  source: CompositeSource;
  sourceWidth: number;
  sourceHeight: number;
  targetWidth: number;
  targetHeight: number;
  frustum: NormalizedFrustum;
  rotation: ImageRotation;
  cameraModel: PinholeCameraModel | undefined;
  planeBounds: UndistortedPlaneBounds | undefined;
  /** Offset in [-0.6, 0.6] matching ImageMode fragment shader (0 = neutral). */
  brightnessOffset: number;
  /** Gain in [0.1, 1.9] matching ImageMode fragment shader (1 = neutral). */
  contrastGain: number;
  /** Clear / out-of-bounds color in sRGB [0..1]. */
  backgroundRgba: readonly [number, number, number, number];
  /**
   * Skip the WebGPU zero-copy path. Set when this panel is drawing masks: the WGSL shader has no
   * integer textures, so a mask must not silently disappear on that path.
   */
  forceWebGl2?: boolean;
  /** Mask for this exact frame. Absent: draw the image only, even if forceWebGl2 is set. */
  mask?: CompositeMaskDraw;
}>;

const VERTEX_SHADER_GL2 = `#version 300 es
out vec2 vScreenUv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
  vScreenUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
}
`;

const FRAGMENT_SHADER_GL2 = `#version 300 es
precision highp float;

uniform sampler2D uMap;
uniform vec4 uFrustum;
uniform int uRotation;
uniform vec4 uIntrinsics;
uniform vec2 uModelSize;
uniform vec4 uDist0;
uniform vec4 uDist1;
uniform int uHasDistortion;
uniform vec4 uPlaneBounds;
uniform float uBrightness;
uniform float uContrast;
uniform vec4 uBackground;

in vec2 vScreenUv;
out vec4 fragColor;

void main() {
  float vx = mix(uFrustum.x, uFrustum.y, vScreenUv.x);
  float vy = mix(uFrustum.z, uFrustum.w, vScreenUv.y);
  vec2 p;
  if (uRotation == 0) {
    p = vec2(vx, -vy);
  } else if (uRotation == 1) {
    p = vec2(-vy, -vx);
  } else if (uRotation == 2) {
    p = vec2(-vx, vy);
  } else {
    p = vec2(vy, vx);
  }

  if (uHasDistortion != 0) {
    if (p.x < uPlaneBounds.x || p.x > uPlaneBounds.y || p.y < uPlaneBounds.z || p.y > uPlaneBounds.w) {
      fragColor = uBackground;
      return;
    }
    float xx = p.x * p.x;
    float yy = p.y * p.y;
    float xy = p.x * p.y;
    float r2 = xx + yy;
    float r4 = r2 * r2;
    float r6 = r4 * r2;
    float denom = 1.0 + uDist1.y * r2 + uDist1.z * r4 + uDist1.w * r6;
    if (abs(denom) < 1e-6) {
      fragColor = uBackground;
      return;
    }
    float cdist = (1.0 + uDist0.x * r2 + uDist0.y * r4 + uDist1.x * r6) / denom;
    float dx = 2.0 * uDist0.z * xy + uDist0.w * (r2 + 2.0 * xx);
    float dy = uDist0.z * (r2 + 2.0 * yy) + 2.0 * uDist0.w * xy;
    p = p * cdist + vec2(dx, dy);
  }

  vec2 rawUv = (p * uIntrinsics.xy + uIntrinsics.zw) / uModelSize;
  if (rawUv.x < 0.0 || rawUv.x > 1.0 || rawUv.y < 0.0 || rawUv.y > 1.0) {
    fragColor = uBackground;
    return;
  }

  vec4 texColor = texture(uMap, rawUv);
  texColor.rgb += uBrightness;
  texColor.rgb = ((texColor.rgb - 0.5) * uContrast) + 0.5;
  fragColor = vec4(clamp(texColor.rgb, 0.0, 1.0), 1.0);
}
`;

const WGSL_EXTERNAL_SHADER = /* wgsl */ `
struct Params {
  frustum: vec4<f32>,
  intrinsics: vec4<f32>,
  dist0: vec4<f32>,
  dist1: vec4<f32>,
  planeBounds: vec4<f32>,
  background: vec4<f32>,
  modelSize: vec2<f32>,
  brightness: f32,
  contrast: f32,
  rotation: u32,
  hasDistortion: u32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var uSampler: sampler;
@group(0) @binding(2) var uExternalTex: texture_external;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) screenUv: vec2<f32>,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VsOut {
  var pos = vec2<f32>(-1.0, -1.0);
  if (vid == 1u) {
    pos = vec2<f32>(3.0, -1.0);
  } else if (vid == 2u) {
    pos = vec2<f32>(-1.0, 3.0);
  }
  var out: VsOut;
  out.pos = vec4<f32>(pos, 0.0, 1.0);
  out.screenUv = vec2<f32>(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
  return out;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4<f32> {
  let vx = mix(params.frustum.x, params.frustum.y, in.screenUv.x);
  let vy = mix(params.frustum.z, params.frustum.w, in.screenUv.y);
  var p: vec2<f32>;
  if (params.rotation == 0u) {
    p = vec2<f32>(vx, -vy);
  } else if (params.rotation == 1u) {
    p = vec2<f32>(-vy, -vx);
  } else if (params.rotation == 2u) {
    p = vec2<f32>(-vx, vy);
  } else {
    p = vec2<f32>(vy, vx);
  }

  if (params.hasDistortion != 0u) {
    if (
      p.x < params.planeBounds.x ||
      p.x > params.planeBounds.y ||
      p.y < params.planeBounds.z ||
      p.y > params.planeBounds.w
    ) {
      return params.background;
    }
    let xx = p.x * p.x;
    let yy = p.y * p.y;
    let xy = p.x * p.y;
    let r2 = xx + yy;
    let r4 = r2 * r2;
    let r6 = r4 * r2;
    let denom = 1.0 + params.dist1.y * r2 + params.dist1.z * r4 + params.dist1.w * r6;
    if (abs(denom) < 1e-6) {
      return params.background;
    }
    let cdist = (1.0 + params.dist0.x * r2 + params.dist0.y * r4 + params.dist1.x * r6) / denom;
    let dx = 2.0 * params.dist0.z * xy + params.dist0.w * (r2 + 2.0 * xx);
    let dy = params.dist0.z * (r2 + 2.0 * yy) + 2.0 * params.dist0.w * xy;
    p = p * cdist + vec2<f32>(dx, dy);
  }

  let rawUv = (p * params.intrinsics.xy + params.intrinsics.zw) / params.modelSize;
  if (rawUv.x < 0.0 || rawUv.x > 1.0 || rawUv.y < 0.0 || rawUv.y > 1.0) {
    return params.background;
  }

  var texColor = textureSampleBaseClampToEdge(uExternalTex, uSampler, rawUv);
  let rgb = clamp(((texColor.rgb + vec3<f32>(params.brightness)) - vec3<f32>(0.5)) * params.contrast + vec3<f32>(0.5), vec3<f32>(0.0), vec3<f32>(1.0));
  return vec4<f32>(rgb, 1.0);
}
`;

// Minimal structural WebGPU types so tsconfig without @webgpu/types compiles cleanly.
type GpuBindGroupLike = object;
type GpuTextureViewLike = object;
type GpuBufferLike = { destroy(): void };
type GpuRenderPipelineLike = { getBindGroupLayout(index: number): object };
type GpuCanvasContextLike = {
  configure(config: {
    device: GpuDeviceLike;
    format: string;
    usage?: number;
    alphaMode?: "opaque" | "premultiplied";
  }): void;
  getCurrentTexture(): { createView(): GpuTextureViewLike };
};
type GpuRenderPassLike = {
  setPipeline(pipeline: GpuRenderPipelineLike): void;
  setBindGroup(index: number, bindGroup: GpuBindGroupLike): void;
  draw(vertexCount: number): void;
  end(): void;
};
type GpuCommandEncoderLike = {
  beginRenderPass(desc: {
    colorAttachments: Array<{
      view: GpuTextureViewLike;
      loadOp: "clear" | "load";
      storeOp: "store";
      clearValue: { r: number; g: number; b: number; a: number };
    }>;
  }): GpuRenderPassLike;
  finish(): object;
};
type GpuDeviceLike = {
  lost?: Promise<unknown>;
  queue: {
    writeBuffer(buffer: GpuBufferLike, offset: number, data: ArrayBufferView): void;
    submit(commands: object[]): void;
  };
  createShaderModule(desc: { code: string }): object;
  createRenderPipeline(desc: unknown): GpuRenderPipelineLike;
  createBuffer(desc: { size: number; usage: number }): GpuBufferLike;
  createSampler(desc: { magFilter: string; minFilter: string }): object;
  createBindGroup(desc: {
    layout: object;
    entries: Array<{ binding: number; resource: unknown }>;
  }): GpuBindGroupLike;
  importExternalTexture(desc: { source: VideoFrame }): object;
  createCommandEncoder(): GpuCommandEncoderLike;
  destroy(): void;
};
type GpuNavigatorLike = {
  requestAdapter(opts?: { powerPreference?: string }): Promise<
    | {
        requestDevice(): Promise<GpuDeviceLike>;
      }
    | ReactNull
  >;
  getPreferredCanvasFormat(): string;
};

type CachedGlTexture = {
  key: string;
  texture: WebGLTexture;
  width: number;
  height: number;
  allocated: boolean;
};

const MAX_POOLED_TEXTURES = 4;
const WEBGPU_UNIFORM_BYTES = 128; // 8 * 16 bytes (6 vec4 + 1 vec4-packed + 1 u32x4)
const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x0010;
const GPU_TEXTURE_USAGE_COPY_SRC = 0x0001;

type GlLocations = {
  uMap: WebGLUniformLocation | ReactNull;
  uFrustum: WebGLUniformLocation | ReactNull;
  uRotation: WebGLUniformLocation | ReactNull;
  uIntrinsics: WebGLUniformLocation | ReactNull;
  uModelSize: WebGLUniformLocation | ReactNull;
  uDist0: WebGLUniformLocation | ReactNull;
  uDist1: WebGLUniformLocation | ReactNull;
  uHasDistortion: WebGLUniformLocation | ReactNull;
  uPlaneBounds: WebGLUniformLocation | ReactNull;
  uBrightness: WebGLUniformLocation | ReactNull;
  uContrast: WebGLUniformLocation | ReactNull;
  uBackground: WebGLUniformLocation | ReactNull;
};

function rotationToIndex(rotation: ImageRotation): number {
  switch (rotation) {
    case 0:
      return 0;
    case 90:
      return 1;
    case 180:
      return 2;
    case 270:
      return 3;
  }
}

function isVideoFrame(source: CompositeSource): source is VideoFrame {
  return typeof VideoFrame !== "undefined" && source instanceof VideoFrame;
}

/**
 * Single app-wide GPU compositor (MAX 1 WebGL2 or WebGPU context across all Image panels).
 * Used ONLY by Tier-2 panels (lens distortion `D != 0` or non-default brightness/contrast),
 * rendering a 3-vertex fullscreen triangle with exact PinholeCameraModel GLSL/WGSL distortion.
 */
export class SharedImageCompositor {
  private glCanvas: OffscreenCanvas | HTMLCanvasElement | undefined;
  private gl: WebGL2RenderingContext | undefined;
  private glProgram: WebGLProgram | undefined;
  private glVao: WebGLVertexArrayObject | undefined;
  private glLocs: GlLocations | undefined;
  private glLost = false;
  private glTextures: CachedGlTexture[] = [];

  private gpuCanvas: OffscreenCanvas | HTMLCanvasElement | undefined;
  private gpuCtx: GpuCanvasContextLike | undefined;
  private gpuDevice: GpuDeviceLike | undefined;
  private gpuPipeline: GpuRenderPipelineLike | undefined;
  private gpuUniformBuffer: GpuBufferLike | undefined;
  private gpuSampler: object | undefined;
  private gpuInitStarted = false;
  private gpuReady = false;
  private gpuUniformF32 = new Float32Array(WEBGPU_UNIFORM_BYTES / 4);
  private gpuUniformU32 = new Uint32Array(this.gpuUniformF32.buffer);

  private disposed = false;
  private enableWebGpu: boolean;
  private maskGl: MaskGlOverlay | undefined;
  private videoBytesUploaded = 0;
  private videoUploads = 0;
  private cachedMaxTextureSize: number | undefined;
  private gpuTiming = false;
  private gpuTimerExt: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | undefined;
  private gpuTimerProbed = false;
  private pendingGpuQueries: WebGLQuery[] = [];
  private gpuTimeNs = 0;
  private gpuTimeSamples = 0;

  public constructor(options: { enableWebGpu?: boolean } = {}) {
    this.enableWebGpu = options.enableWebGpu ?? true;
  }

  public getBackend(): "webgpu" | "webgl2" | "none" {
    if (this.gpuReady) {
      return "webgpu";
    }
    if (this.gl != undefined && !this.glLost) {
      return "webgl2";
    }
    return "none";
  }

  public isContextLost(): boolean {
    return this.glLost;
  }

  /** GL limit, or Infinity when the context does not exist yet (the upload checks again). */
  public maxTextureSize(): number {
    if (this.cachedMaxTextureSize != undefined) {
      return this.cachedMaxTextureSize;
    }
    const gl = this.gl;
    if (!gl || this.glLost || gl.isContextLost()) {
      return Number.POSITIVE_INFINITY;
    }
    const size = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (typeof size !== "number" || !(size > 0)) {
      return Number.POSITIVE_INFINITY;
    }
    this.cachedMaxTextureSize = size;
    return size;
  }

  public releaseMaskOwner(owner: object): void {
    this.maskGl?.release(owner);
  }

  /** `on` arms EXT_disjoint_timer_query_webgl2 around WebGL draws. Default off. */
  public setGpuTiming(mode: "on" | "off"): void {
    this.gpuTiming = mode === "on";
  }

  public copyUploadStats(): {
    videoBytes: number;
    videoUploads: number;
    maskBytes: number;
    maskUploads: number;
    maskResidentBytes: number;
    maskTextureCount: number;
    gpuTimeMs: number;
    gpuTimeSamples: number;
    gpuTimingAvailable: boolean;
  } {
    return {
      videoBytes: this.videoBytesUploaded,
      videoUploads: this.videoUploads,
      maskBytes: this.maskGl?.uploadedBytes() ?? 0,
      maskUploads: this.maskGl?.uploadCount() ?? 0,
      maskResidentBytes: this.maskGl?.residentBytes() ?? 0,
      maskTextureCount: this.maskGl?.textureCount() ?? 0,
      gpuTimeMs: this.gpuTimeNs / 1e6,
      gpuTimeSamples: this.gpuTimeSamples,
      gpuTimingAvailable: this.gpuTimerExt != undefined,
    };
  }

  public resetUploadStats(): void {
    this.videoBytesUploaded = 0;
    this.videoUploads = 0;
    this.gpuTimeNs = 0;
    this.gpuTimeSamples = 0;
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Renders `req` onto our single shared GPU canvas and blits the result to `targetCtx`.
   * Returns `true` if GPU compositing succeeded, `false` if no GPU backend is available
   * (caller should fall back to Canvas2D).
   */
  public renderToCanvas2D(
    req: CompositeRenderRequest,
    targetCtx: CanvasRenderingContext2D,
  ): boolean {
    if (
      this.disposed ||
      req.targetWidth <= 0 ||
      req.targetHeight <= 0 ||
      req.sourceWidth <= 0 ||
      req.sourceHeight <= 0
    ) {
      return false;
    }

    // A mask has no WebGPU shader (no integer textures). Don't start that device just for a masked
    // panel, and never take the zero-copy path for a frame that must show a mask.
    const webGlOnly = req.mask != undefined || req.forceWebGl2 === true;
    if (this.enableWebGpu && !this.gpuInitStarted && isVideoFrame(req.source) && !webGlOnly) {
      this.tryInitWebGpu();
    }

    // Prefer zero-copy WebGPU `importExternalTexture` when ready for VideoFrame sources.
    if (!webGlOnly && this.gpuReady && isVideoFrame(req.source)) {
      if (this.renderWebGpu(req, targetCtx)) {
        return true;
      }
    }

    // Fallback to single shared WebGL2 context (1 context app-wide).
    return this.renderWebGl2(req, targetCtx);
  }

  public dispose(): void {
    this.disposed = true;
    this.disposeGlResources();
    if (this.glCanvas != undefined) {
      this.glCanvas.removeEventListener("webglcontextlost", this.onGlContextLost);
      this.glCanvas.removeEventListener("webglcontextrestored", this.onGlContextRestored);
      this.glCanvas = undefined;
    }
    this.gl = undefined;

    this.maskGl?.dispose();
    this.maskGl = undefined;
    this.gpuUniformBuffer?.destroy();
    this.gpuUniformBuffer = undefined;
    this.gpuDevice?.destroy();
    this.gpuDevice = undefined;
    this.gpuCtx = undefined;
    this.gpuPipeline = undefined;
    this.gpuSampler = undefined;
    this.gpuCanvas = undefined;
    this.gpuReady = false;
  }

  private onGlContextLost = (event: Event): void => {
    event.preventDefault();
    this.glLost = true;
    this.glProgram = undefined;
    this.glVao = undefined;
    this.glLocs = undefined;
    this.glTextures.length = 0;
    this.cachedMaxTextureSize = undefined;
    this.maskGl?.onContextLost();
    this.maskGl = undefined;
    this.pendingGpuQueries = [];
    this.gpuTimerExt = undefined;
    this.gpuTimerProbed = false;
  };

  private onGlContextRestored = (): void => {
    this.glLost = false;
  };

  private disposeGlResources(): void {
    const gl = this.gl;
    if (gl && !this.glLost) {
      for (const entry of this.glTextures) {
        gl.deleteTexture(entry.texture);
      }
      if (this.glProgram) {
        gl.deleteProgram(this.glProgram);
      }
      if (this.glVao) {
        gl.deleteVertexArray(this.glVao);
      }
    }
    this.glTextures.length = 0;
    this.glProgram = undefined;
    this.glVao = undefined;
    this.glLocs = undefined;
  }

  private ensureGl2(width: number, height: number): WebGL2RenderingContext | undefined {
    if (this.glLost) {
      return undefined;
    }
    if (this.glCanvas == undefined) {
      this.glCanvas = createBackingCanvas(width, height);
      this.glCanvas.addEventListener("webglcontextlost", this.onGlContextLost);
      this.glCanvas.addEventListener("webglcontextrestored", this.onGlContextRestored);
    }
    if (this.gl == undefined) {
      const ctx = this.glCanvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: "high-performance",
      });
      if (!ctx) {
        return undefined;
      }
      this.gl = ctx;
    }
    const gl = this.gl;
    if (gl.isContextLost()) {
      this.glLost = true;
      return undefined;
    }
    if (this.glCanvas.width !== width || this.glCanvas.height !== height) {
      this.glCanvas.width = width;
      this.glCanvas.height = height;
    }
    if (this.glProgram == undefined) {
      if (!this.initGlPipeline(gl)) {
        return undefined;
      }
    }
    return gl;
  }

  private initGlPipeline(gl: WebGL2RenderingContext): boolean {
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_GL2);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_GL2);
    if (!vs || !fs) {
      if (vs) {
        gl.deleteShader(vs);
      }
      if (fs) {
        gl.deleteShader(fs);
      }
      return false;
    }
    const program = gl.createProgram() as WebGLProgram | undefined;
    if (program == undefined) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return false;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
      gl.deleteProgram(program);
      return false;
    }

    this.glProgram = program;
    this.glVao = gl.createVertexArray();
    this.glLocs = {
      uMap: gl.getUniformLocation(program, "uMap"),
      uFrustum: gl.getUniformLocation(program, "uFrustum"),
      uRotation: gl.getUniformLocation(program, "uRotation"),
      uIntrinsics: gl.getUniformLocation(program, "uIntrinsics"),
      uModelSize: gl.getUniformLocation(program, "uModelSize"),
      uDist0: gl.getUniformLocation(program, "uDist0"),
      uDist1: gl.getUniformLocation(program, "uDist1"),
      uHasDistortion: gl.getUniformLocation(program, "uHasDistortion"),
      uPlaneBounds: gl.getUniformLocation(program, "uPlaneBounds"),
      uBrightness: gl.getUniformLocation(program, "uBrightness"),
      uContrast: gl.getUniformLocation(program, "uContrast"),
      uBackground: gl.getUniformLocation(program, "uBackground"),
    };
    return true;
  }

  private acquireTexture(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
  ): CachedGlTexture | undefined {
    const key = `${width}x${height}`;
    for (let i = 0; i < this.glTextures.length; i++) {
      const entry = this.glTextures[i]!;
      if (entry.key === key) {
        // Move to MRU end.
        if (i !== this.glTextures.length - 1) {
          this.glTextures.splice(i, 1);
          this.glTextures.push(entry);
        }
        return entry;
      }
    }
    if (this.glTextures.length >= MAX_POOLED_TEXTURES) {
      const evicted = this.glTextures.shift()!;
      gl.deleteTexture(evicted.texture);
    }
    const texture = gl.createTexture() as WebGLTexture | undefined;
    if (texture == undefined) {
      return undefined;
    }
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const entry: CachedGlTexture = { key, texture, width, height, allocated: false };
    this.glTextures.push(entry);
    return entry;
  }

  private renderWebGl2(req: CompositeRenderRequest, targetCtx: CanvasRenderingContext2D): boolean {
    const gl = this.ensureGl2(req.targetWidth, req.targetHeight);
    if (!gl || !this.glProgram || !this.glLocs || !this.glCanvas) {
      return false;
    }

    const texEntry = this.acquireTexture(gl, req.sourceWidth, req.sourceHeight);
    if (!texEntry) {
      return false;
    }

    gl.viewport(0, 0, req.targetWidth, req.targetHeight);
    gl.useProgram(this.glProgram);
    if (this.glVao) {
      gl.bindVertexArray(this.glVao);
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texEntry.texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);

    try {
      if (texEntry.allocated) {
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          req.source as TexImageSource,
        );
      } else {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA8,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          req.source as TexImageSource,
        );
        texEntry.allocated = true;
      }
      this.videoUploads += 1;
      this.videoBytesUploaded += req.sourceWidth * req.sourceHeight * 4;
    } catch {
      return false;
    }

    if (req.mask) {
      this.maskGl ??= new MaskGlOverlay(gl);
      const query = this.beginGpuTimer(gl);
      let drew = false;
      try {
        drew = this.maskGl.render({
          mask: req.mask,
          videoTexture: texEntry.texture,
          vao: this.glVao,
          targetWidth: req.targetWidth,
          targetHeight: req.targetHeight,
          frustum: req.frustum,
          rotation: req.rotation,
          cameraModel: req.cameraModel,
          planeBounds: req.planeBounds,
          sourceWidth: req.sourceWidth,
          sourceHeight: req.sourceHeight,
          brightnessOffset: req.brightnessOffset,
          contrastGain: req.contrastGain,
          backgroundRgba: req.backgroundRgba,
        });
      } finally {
        this.endGpuTimer(gl, query);
      }
      if (drew) {
        this.blitToTarget(targetCtx, req);
        return true;
      }
      gl.useProgram(this.glProgram);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texEntry.texture);
    }

    const locs = this.glLocs;
    const model = req.cameraModel;
    const hasDist = hasNonZeroDistortion(model);
    const fx = model ? model.K[0] : 500;
    const fy = model ? model.K[4] : 500;
    const cx = model ? model.K[2] : req.sourceWidth / 2;
    const cy = model ? model.K[5] : req.sourceHeight / 2;
    const modelW = model ? model.width : req.sourceWidth;
    const modelH = model ? model.height : req.sourceHeight;
    const D = model?.D;
    const bounds = req.planeBounds;

    gl.uniform1i(locs.uMap, 0);
    gl.uniform4f(
      locs.uFrustum,
      req.frustum.left,
      req.frustum.right,
      req.frustum.top,
      req.frustum.bottom,
    );
    gl.uniform1i(locs.uRotation, rotationToIndex(req.rotation));
    gl.uniform4f(locs.uIntrinsics, fx, fy, cx, cy);
    gl.uniform2f(locs.uModelSize, modelW, modelH);
    gl.uniform4f(locs.uDist0, D?.[0] ?? 0, D?.[1] ?? 0, D?.[2] ?? 0, D?.[3] ?? 0);
    gl.uniform4f(locs.uDist1, D?.[4] ?? 0, D?.[5] ?? 0, D?.[6] ?? 0, D?.[7] ?? 0);
    gl.uniform1i(locs.uHasDistortion, hasDist ? 1 : 0);
    gl.uniform4f(
      locs.uPlaneBounds,
      bounds?.minX ?? -1e6,
      bounds?.maxX ?? 1e6,
      bounds?.minY ?? -1e6,
      bounds?.maxY ?? 1e6,
    );
    gl.uniform1f(locs.uBrightness, req.brightnessOffset);
    gl.uniform1f(locs.uContrast, req.contrastGain);
    gl.uniform4f(
      locs.uBackground,
      req.backgroundRgba[0],
      req.backgroundRgba[1],
      req.backgroundRgba[2],
      req.backgroundRgba[3],
    );

    const query = this.beginGpuTimer(gl);
    try {
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } finally {
      this.endGpuTimer(gl, query);
    }
    this.blitToTarget(targetCtx, req);
    return true;
  }

  private blitToTarget(targetCtx: CanvasRenderingContext2D, req: CompositeRenderRequest): void {
    const canvas = this.glCanvas;
    if (!canvas) {
      return;
    }
    // Blit out of our shared WebGL2 canvas onto the target 2D canvas without allocating
    // another WebGL context on the panel canvas.
    targetCtx.setTransform(1, 0, 0, 1, 0, 0);
    if (
      typeof OffscreenCanvas !== "undefined" &&
      canvas instanceof OffscreenCanvas &&
      typeof canvas.transferToImageBitmap === "function"
    ) {
      const bitmap = canvas.transferToImageBitmap();
      try {
        targetCtx.drawImage(bitmap, 0, 0, req.targetWidth, req.targetHeight);
      } finally {
        bitmap.close();
      }
    } else {
      targetCtx.drawImage(
        canvas,
        0,
        0,
        req.targetWidth,
        req.targetHeight,
        0,
        0,
        req.targetWidth,
        req.targetHeight,
      );
    }
  }

  private beginGpuTimer(gl: WebGL2RenderingContext): WebGLQuery | undefined {
    if (!this.gpuTiming) {
      return undefined;
    }
    if (!this.gpuTimerProbed) {
      this.gpuTimerProbed = true;
      this.gpuTimerExt = gl.getExtension("EXT_disjoint_timer_query_webgl2") as
        { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | undefined;
    }
    const ext = this.gpuTimerExt;
    if (!ext || this.pendingGpuQueries.length >= 4) {
      return undefined;
    }
    this.pollGpuTimers(gl);
    const query = gl.createQuery();
    gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    return query;
  }

  private endGpuTimer(gl: WebGL2RenderingContext, query: WebGLQuery | undefined): void {
    const ext = this.gpuTimerExt;
    if (!query || !ext) {
      return;
    }
    gl.endQuery(ext.TIME_ELAPSED_EXT);
    this.pendingGpuQueries.push(query);
  }

  private pollGpuTimers(gl: WebGL2RenderingContext): void {
    const ext = this.gpuTimerExt;
    if (!ext || this.pendingGpuQueries.length === 0) {
      return;
    }
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT) === true;
    const still: WebGLQuery[] = [];
    for (const query of this.pendingGpuQueries) {
      if (disjoint || gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE) === true) {
        if (!disjoint) {
          this.gpuTimeNs += gl.getQueryParameter(query, gl.QUERY_RESULT) as number;
          this.gpuTimeSamples += 1;
        }
        gl.deleteQuery(query);
      } else {
        still.push(query);
      }
    }
    this.pendingGpuQueries = still;
  }

  private tryInitWebGpu(): void {
    this.gpuInitStarted = true;
    const nav =
      typeof navigator !== "undefined"
        ? (navigator as unknown as { gpu?: GpuNavigatorLike })
        : undefined;
    const gpu = nav?.gpu;
    if (!gpu || typeof gpu.requestAdapter !== "function") {
      return;
    }
    void gpu
      .requestAdapter({ powerPreference: "high-performance" })
      .then(async (adapter) => {
        if (!adapter || this.isDisposed()) {
          return;
        }
        const device = await adapter.requestDevice();
        if (this.isDisposed()) {
          device.destroy();
          return;
        }
        const canvas = createBackingCanvas(1, 1);
        const ctx = canvas.getContext("webgpu") as GpuCanvasContextLike | ReactNull;
        if (!ctx) {
          device.destroy();
          return;
        }
        const format = gpu.getPreferredCanvasFormat();
        ctx.configure({
          device,
          format,
          usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_COPY_SRC,
          alphaMode: "opaque",
        });
        const shaderModule = device.createShaderModule({ code: WGSL_EXTERNAL_SHADER });
        const pipeline = device.createRenderPipeline({
          layout: "auto",
          vertex: { module: shaderModule, entryPoint: "vsMain" },
          fragment: {
            module: shaderModule,
            entryPoint: "fsMain",
            targets: [{ format }],
          },
          primitive: { topology: "triangle-list" },
        });
        const uniformBuffer = device.createBuffer({
          size: WEBGPU_UNIFORM_BYTES,
          usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
        });
        const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });

        this.gpuCanvas = canvas;
        this.gpuCtx = ctx;
        this.gpuDevice = device;
        this.gpuPipeline = pipeline;
        this.gpuUniformBuffer = uniformBuffer;
        this.gpuSampler = sampler;
        this.gpuReady = true;

        void device.lost?.then(() => {
          this.gpuReady = false;
        });
      })
      .catch(() => {
        this.gpuReady = false;
      });
  }

  private renderWebGpu(req: CompositeRenderRequest, targetCtx: CanvasRenderingContext2D): boolean {
    const device = this.gpuDevice;
    const ctx = this.gpuCtx;
    const pipeline = this.gpuPipeline;
    const uniformBuffer = this.gpuUniformBuffer;
    const sampler = this.gpuSampler;
    const canvas = this.gpuCanvas;
    if (
      !device ||
      !ctx ||
      !pipeline ||
      !uniformBuffer ||
      !sampler ||
      !canvas ||
      !isVideoFrame(req.source)
    ) {
      return false;
    }

    try {
      if (canvas.width !== req.targetWidth || canvas.height !== req.targetHeight) {
        canvas.width = req.targetWidth;
        canvas.height = req.targetHeight;
      }

      const model = req.cameraModel;
      const hasDist = hasNonZeroDistortion(model);
      const D = model?.D;
      const bounds = req.planeBounds;
      const f = this.gpuUniformF32;
      const u = this.gpuUniformU32;
      // frustum
      f[0] = req.frustum.left;
      f[1] = req.frustum.right;
      f[2] = req.frustum.top;
      f[3] = req.frustum.bottom;
      // intrinsics
      f[4] = model ? model.K[0] : 500;
      f[5] = model ? model.K[4] : 500;
      f[6] = model ? model.K[2] : req.sourceWidth / 2;
      f[7] = model ? model.K[5] : req.sourceHeight / 2;
      // dist0
      f[8] = D?.[0] ?? 0;
      f[9] = D?.[1] ?? 0;
      f[10] = D?.[2] ?? 0;
      f[11] = D?.[3] ?? 0;
      // dist1
      f[12] = D?.[4] ?? 0;
      f[13] = D?.[5] ?? 0;
      f[14] = D?.[6] ?? 0;
      f[15] = D?.[7] ?? 0;
      // planeBounds
      f[16] = bounds?.minX ?? -1e6;
      f[17] = bounds?.maxX ?? 1e6;
      f[18] = bounds?.minY ?? -1e6;
      f[19] = bounds?.maxY ?? 1e6;
      // background
      f[20] = req.backgroundRgba[0];
      f[21] = req.backgroundRgba[1];
      f[22] = req.backgroundRgba[2];
      f[23] = req.backgroundRgba[3];
      // modelSize, brightness, contrast
      f[24] = model ? model.width : req.sourceWidth;
      f[25] = model ? model.height : req.sourceHeight;
      f[26] = req.brightnessOffset;
      f[27] = req.contrastGain;
      // rotation, hasDistortion, pad
      u[28] = rotationToIndex(req.rotation);
      u[29] = hasDist ? 1 : 0;
      u[30] = 0;
      u[31] = 0;

      device.queue.writeBuffer(uniformBuffer, 0, f);
      const externalTex = device.importExternalTexture({ source: req.source });
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: sampler },
          { binding: 2, resource: externalTex },
        ],
      });

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: ctx.getCurrentTexture().createView(),
            loadOp: "clear",
            storeOp: "store",
            clearValue: {
              r: req.backgroundRgba[0],
              g: req.backgroundRgba[1],
              b: req.backgroundRgba[2],
              a: req.backgroundRgba[3],
            },
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);

      targetCtx.setTransform(1, 0, 0, 1, 0, 0);
      targetCtx.drawImage(
        canvas,
        0,
        0,
        req.targetWidth,
        req.targetHeight,
        0,
        0,
        req.targetWidth,
        req.targetHeight,
      );
      return true;
    } catch {
      this.gpuReady = false;
      return false;
    }
  }
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | undefined {
  const shader = gl.createShader(type);
  if (!shader) {
    return undefined;
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS) !== true) {
    gl.deleteShader(shader);
    return undefined;
  }
  return shader;
}

function createBackingCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(width, height);
  }
  const el = document.createElement("canvas");
  el.width = width;
  el.height = height;
  return el;
}

let sharedCompositor: SharedImageCompositor | undefined;

export function getSharedImageCompositor(): SharedImageCompositor {
  sharedCompositor ??= new SharedImageCompositor();
  return sharedCompositor;
}

/** The live compositor, if a panel has already created it. Does not create one. */
export function peekSharedImageCompositor(): SharedImageCompositor | undefined {
  return sharedCompositor;
}

export function disposeSharedImageCompositor(): void {
  sharedCompositor?.dispose();
  sharedCompositor = undefined;
}

if (typeof window !== "undefined") {
  // Page bench API. String keys, so the names are not private identifiers.
  const page = window as unknown as Record<string, unknown>;
  page["__fastImageCompositorStats"] = () => getSharedImageCompositor().copyUploadStats();
  page["__setFastImageGpuTiming"] = (mode: "on" | "off") => {
    getSharedImageCompositor().setGpuTiming(mode);
  };
}
