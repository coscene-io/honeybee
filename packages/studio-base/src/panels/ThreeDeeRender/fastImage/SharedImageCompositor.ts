// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers JS #private to WeakMap lookups; TS private compiles to direct V8 hidden-class slots on hot render paths. */

import type { PinholeCameraModel } from "@foxglove/den/image";
import type { SegmentationMaskStyle } from "@foxglove/studio-base/segmentation/imageSource";
import type { MaskPlanes } from "@foxglove/studio-base/segmentation/maskOverlay/maskPlanes";

import {
  type ImageRotation,
  type NormalizedFrustum,
  type UndistortedPlaneBounds,
  hasNonZeroDistortion,
} from "./ImageViewTransform";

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
  /** Optional per-panel key to avoid driver texture-renaming stalls across cameras. */
  textureKey?: string;
  /** Active Image panel count so the texture pool scales to clamp(2, 6, activePanels). */
  activePanelCount?: number;
  /** Actual pixel dimensions of `source` when playback-downscaled below logical `sourceWidth`/`sourceHeight`. */
  uploadWidth?: number;
  uploadHeight?: number;
}>;

export type MaskCompositeRenderRequest = Readonly<{
  planes: MaskPlanes;
  geometryId: number;
  style: SegmentationMaskStyle;
  sourceWidth: number;
  sourceHeight: number;
  targetWidth: number;
  targetHeight: number;
  frustum: NormalizedFrustum;
  rotation: ImageRotation;
  cameraModel: PinholeCameraModel | undefined;
  planeBounds: UndistortedPlaneBounds | undefined;
}>;

const MAX_MASK_SLOTS = 64;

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

const MASK_FRAGMENT_SHADER_GL2 = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;

uniform usampler2D uPlane0;
uniform usampler2D uPlane1;
uniform int uTwoPlanes;
uniform vec2 uImageSize;
uniform vec3 uColors[${MAX_MASK_SLOTS}];
uniform uint uVisLo;
uniform uint uVisHi;
uniform uint uSelLo;
uniform uint uSelHi;
uniform float uOpacity;

uniform vec4 uFrustum;
uniform int uRotation;
uniform vec4 uIntrinsics;
uniform vec2 uModelSize;
uniform vec4 uDist0;
uniform vec4 uDist1;
uniform int uHasDistortion;
uniform vec4 uPlaneBounds;

in vec2 vScreenUv;
out vec4 fragColor;

uvec2 bitsAt(vec2 pixel) {
  ivec2 p = ivec2(clamp(floor(pixel), vec2(0.0), uImageSize - 1.0));
  ivec2 t = ivec2(p.y, p.x);
  uint lo = texelFetch(uPlane0, t, 0).r;
  uint hi = uTwoPlanes != 0 ? texelFetch(uPlane1, t, 0).r : 0u;
  return uvec2(lo & uVisLo, hi & uVisHi);
}

int highestBit(uint x) {
  int r = 0;
  if (x >= 0x10000u) { x >>= 16; r += 16; }
  if (x >= 0x100u) { x >>= 8; r += 8; }
  if (x >= 0x10u) { x >>= 4; r += 4; }
  if (x >= 0x4u) { x >>= 2; r += 2; }
  if (x >= 0x2u) { r += 1; }
  return r;
}

int topSlot(uvec2 bits) {
  return bits.y != 0u ? 32 + highestBit(bits.y) : highestBit(bits.x);
}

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
      fragColor = vec4(0.0);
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
      fragColor = vec4(0.0);
      return;
    }
    float cdist = (1.0 + uDist0.x * r2 + uDist0.y * r4 + uDist1.x * r6) / denom;
    float dx = 2.0 * uDist0.z * xy + uDist0.w * (r2 + 2.0 * xx);
    float dy = uDist0.z * (r2 + 2.0 * yy) + 2.0 * uDist0.w * xy;
    p = p * cdist + vec2(dx, dy);
  }

  vec2 rawUv = (p * uIntrinsics.xy + uIntrinsics.zw) / uModelSize;
  if (rawUv.x < 0.0 || rawUv.x > 1.0 || rawUv.y < 0.0 || rawUv.y > 1.0) {
    fragColor = vec4(0.0);
    return;
  }

  vec2 pixel = rawUv * uImageSize;
  uvec2 here = bitsAt(pixel);
  if (here == uvec2(0u)) {
    fragColor = vec4(0.0);
    return;
  }
  vec2 step = max(fwidth(pixel) * 1.50, vec2(1.0));
  uvec2 inner = bitsAt(pixel + vec2(step.x, 0.0)) & bitsAt(pixel - vec2(step.x, 0.0)) &
    bitsAt(pixel + vec2(0.0, step.y)) & bitsAt(pixel - vec2(0.0, step.y));
  uvec2 edge = here & ~inner;
  uvec2 sel = uvec2(uSelLo, uSelHi);
  float alpha;
  int slot;
  if (edge != uvec2(0u)) {
    uvec2 pick = (edge & sel) != uvec2(0u) ? edge & sel : edge;
    slot = topSlot(pick);
    alpha = 1.0;
  } else {
    uvec2 pick = (here & sel) != uvec2(0u) ? here & sel : here;
    slot = topSlot(pick);
    alpha = (here & sel) != uvec2(0u) ? min(1.0, uOpacity * 1.50) : uOpacity;
  }
  fragColor = vec4(uColors[slot] * alpha, alpha);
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
  setViewport?(
    x: number,
    y: number,
    width: number,
    height: number,
    minDepth: number,
    maxDepth: number,
  ): void;
  setScissorRect?(x: number, y: number, width: number, height: number): void;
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

const MIN_POOLED_TEXTURES = 4;
const MAX_POOLED_TEXTURES = 6;
const HWM_SHRINK_IDLE_DRAWS = 30;
const HWM_SHRINK_AREA_RATIO = 0.25;
const WEBGPU_UNIFORM_BYTES = 128; // 8 * 16 bytes (6 vec4 + 1 vec4-packed + 1 u32x4)
const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x0010;
const GPU_TEXTURE_USAGE_COPY_SRC = 0x0001;

type GlMaskLocations = {
  uPlane0: WebGLUniformLocation | ReactNull;
  uPlane1: WebGLUniformLocation | ReactNull;
  uTwoPlanes: WebGLUniformLocation | ReactNull;
  uImageSize: WebGLUniformLocation | ReactNull;
  uColors: WebGLUniformLocation | ReactNull;
  uVisLo: WebGLUniformLocation | ReactNull;
  uVisHi: WebGLUniformLocation | ReactNull;
  uSelLo: WebGLUniformLocation | ReactNull;
  uSelHi: WebGLUniformLocation | ReactNull;
  uOpacity: WebGLUniformLocation | ReactNull;
  uFrustum: WebGLUniformLocation | ReactNull;
  uRotation: WebGLUniformLocation | ReactNull;
  uIntrinsics: WebGLUniformLocation | ReactNull;
  uModelSize: WebGLUniformLocation | ReactNull;
  uDist0: WebGLUniformLocation | ReactNull;
  uDist1: WebGLUniformLocation | ReactNull;
  uHasDistortion: WebGLUniformLocation | ReactNull;
  uPlaneBounds: WebGLUniformLocation | ReactNull;
};

type CachedMaskUpload = {
  geometryId: number;
  width: number;
  height: number;
  format: MaskPlanes["format"];
  planeCount: number;
};

const MASK_FALLBACK_COLOR: readonly [number, number, number] = [0, 0.54, 0.48];

function packBitmask32(flags: readonly boolean[], from: number): number {
  let mask = 0;
  const end = Math.min(flags.length, from + 32);
  for (let slot = from; slot < end; slot++) {
    if (flags[slot] === true) {
      mask |= 1 << (slot - from);
    }
  }
  return mask >>> 0;
}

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
  private glHwmWidth = 0;
  private glHwmHeight = 0;
  private glLowAreaDraws = 0;
  private glLowAreaMaxW = 0;
  private glLowAreaMaxH = 0;
  private maxPooledTextures = MIN_POOLED_TEXTURES;

  // Lazy alpha-enabled WebGL2 context used ONLY when distorted calibrated cameras render masks.
  private maskCanvas: OffscreenCanvas | HTMLCanvasElement | undefined;
  private maskGl: WebGL2RenderingContext | undefined;
  private maskProgram: WebGLProgram | undefined;
  private maskVao: WebGLVertexArrayObject | undefined;
  private maskLocs: GlMaskLocations | undefined;
  private maskTex0: WebGLTexture | undefined;
  private maskTex1: WebGLTexture | undefined;
  private maskDummyTex: WebGLTexture | undefined;
  private maskLastUpload: CachedMaskUpload | undefined;
  private maskColorsBuf = new Float32Array(MAX_MASK_SLOTS * 3);
  private maskLost = false;
  private maskHwmWidth = 0;
  private maskHwmHeight = 0;
  private maskLowAreaDraws = 0;
  private maskLowAreaMaxW = 0;
  private maskLowAreaMaxH = 0;

  private gpuCanvas: OffscreenCanvas | HTMLCanvasElement | undefined;
  private gpuCtx: GpuCanvasContextLike | undefined;
  private gpuDevice: GpuDeviceLike | undefined;
  private gpuPipeline: GpuRenderPipelineLike | undefined;
  private gpuBindGroupLayout: object | undefined;
  private gpuUniformBuffer: GpuBufferLike | undefined;
  private gpuSampler: object | undefined;
  private gpuInitStarted = false;
  private gpuReady = false;
  private gpuHwmWidth = 0;
  private gpuHwmHeight = 0;
  private gpuLowAreaDraws = 0;
  private gpuLowAreaMaxW = 0;
  private gpuLowAreaMaxH = 0;
  private gpuDrawsWithLiveGl = 0;
  private gpuUniformF32 = new Float32Array(WEBGPU_UNIFORM_BYTES / 4);
  private gpuUniformU32 = new Uint32Array(this.gpuUniformF32.buffer);

  private disposed = false;
  private enableWebGpu: boolean;

  public constructor(options: { enableWebGpu?: boolean } = {}) {
    this.enableWebGpu = options.enableWebGpu ?? true;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onDocumentVisibilityChange);
    }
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

    // Kick off async WebGPU initialization once when VideoFrame is used.
    if (this.enableWebGpu && !this.gpuInitStarted && isVideoFrame(req.source)) {
      this.tryInitWebGpu();
    }

    // Prefer zero-copy WebGPU `importExternalTexture` when ready for VideoFrame sources.
    if (this.gpuReady && isVideoFrame(req.source)) {
      if (this.renderWebGpu(req, targetCtx)) {
        return true;
      }
    }

    // Fallback to single shared WebGL2 context (1 context app-wide).
    return this.renderWebGl2(req, targetCtx);
  }

  /**
   * Renders a distorted/calibrated segmentation mask overlay using a lazily created alpha WebGL2
   * pass (high-water-mark OffscreenCanvas + viewport/scissor) and blits onto `targetCtx`.
   */
  public renderMaskToCanvas2D(
    req: MaskCompositeRenderRequest,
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
    const gl = this.ensureMaskGl2(req.targetWidth, req.targetHeight);
    if (!gl || !this.maskProgram || !this.maskLocs || !this.maskCanvas) {
      return false;
    }

    if (!this.uploadMaskPlanes(gl, req.geometryId, req.planes)) {
      return false;
    }

    const hwmH = this.maskHwmHeight;
    const glY = Math.max(0, hwmH - req.targetHeight);
    gl.viewport(0, glY, req.targetWidth, req.targetHeight);
    if (typeof gl.scissor === "function") {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, glY, req.targetWidth, req.targetHeight);
    }
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.maskProgram);
    if (this.maskVao) {
      gl.bindVertexArray(this.maskVao);
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex0 ?? this.maskDummyTex ?? ReactNull);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(
      gl.TEXTURE_2D,
      req.planes.planes.length > 1
        ? (this.maskTex1 ?? this.maskDummyTex ?? ReactNull)
        : (this.maskDummyTex ?? ReactNull),
    );

    const colors = this.maskColorsBuf;
    for (let slot = 0; slot < req.planes.slots; slot++) {
      const c = req.style.colors[slot] ?? MASK_FALLBACK_COLOR;
      colors[slot * 3] = c[0];
      colors[slot * 3 + 1] = c[1];
      colors[slot * 3 + 2] = c[2];
    }

    const locs = this.maskLocs;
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

    gl.uniform1i(locs.uPlane0, 0);
    gl.uniform1i(locs.uPlane1, 1);
    gl.uniform1i(locs.uTwoPlanes, req.planes.planes.length > 1 ? 1 : 0);
    gl.uniform2f(locs.uImageSize, req.planes.width, req.planes.height);
    gl.uniform3fv(locs.uColors, colors);
    gl.uniform1ui(locs.uVisLo, packBitmask32(req.style.visible, 0));
    gl.uniform1ui(locs.uVisHi, packBitmask32(req.style.visible, 32));
    gl.uniform1ui(locs.uSelLo, packBitmask32(req.style.selected, 0));
    gl.uniform1ui(locs.uSelHi, packBitmask32(req.style.selected, 32));
    gl.uniform1f(locs.uOpacity, req.style.opacity);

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

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    targetCtx.setTransform(1, 0, 0, 1, 0, 0);
    targetCtx.clearRect(0, 0, req.targetWidth, req.targetHeight);
    targetCtx.drawImage(
      this.maskCanvas,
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
  }

  public dispose(): void {
    this.disposed = true;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onDocumentVisibilityChange);
    }
    this.releaseGlBackend();

    this.disposeMaskGlResources();
    if (this.maskCanvas != undefined) {
      this.maskCanvas.removeEventListener("webglcontextlost", this.onMaskGlContextLost);
      this.maskCanvas.removeEventListener("webglcontextrestored", this.onMaskGlContextRestored);
      this.maskCanvas.width = 0;
      this.maskCanvas.height = 0;
      this.maskCanvas = undefined;
    }
    this.maskGl = undefined;
    this.maskLost = false;
    this.maskHwmWidth = 0;
    this.maskHwmHeight = 0;
    this.maskLowAreaDraws = 0;
    this.maskLowAreaMaxW = 0;
    this.maskLowAreaMaxH = 0;

    this.releaseGpuBackend();
  }

  private releaseGpuBackend(): void {
    this.gpuUniformBuffer?.destroy();
    this.gpuUniformBuffer = undefined;
    this.gpuDevice?.destroy();
    this.gpuDevice = undefined;
    this.gpuCtx = undefined;
    this.gpuPipeline = undefined;
    this.gpuBindGroupLayout = undefined;
    this.gpuSampler = undefined;
    if (this.gpuCanvas != undefined) {
      this.gpuCanvas.width = 0;
      this.gpuCanvas.height = 0;
      this.gpuCanvas = undefined;
    }
    this.gpuReady = false;
    this.gpuHwmWidth = 0;
    this.gpuHwmHeight = 0;
    this.gpuLowAreaDraws = 0;
    this.gpuLowAreaMaxW = 0;
    this.gpuLowAreaMaxH = 0;
    this.gpuDrawsWithLiveGl = 0;
  }

  private onDocumentVisibilityChange = (): void => {
    if (this.disposed || typeof document === "undefined") {
      return;
    }
    if (!document.hidden && document.visibilityState !== "hidden") {
      return;
    }
    this.releaseHiddenResources();
  };

  private releaseHiddenResources(): void {
    const gl = this.gl;
    if (gl && !this.glLost) {
      for (const entry of this.glTextures) {
        gl.deleteTexture(entry.texture);
      }
    }
    this.glTextures.length = 0;

    if (this.glCanvas != undefined && (this.glHwmWidth > 1 || this.glHwmHeight > 1)) {
      this.glHwmWidth = 1;
      this.glHwmHeight = 1;
      this.glCanvas.width = 1;
      this.glCanvas.height = 1;
      this.glLowAreaDraws = 0;
      this.glLowAreaMaxW = 0;
      this.glLowAreaMaxH = 0;
    }

    const maskGl = this.maskGl;
    if (maskGl && !this.maskLost) {
      if (this.maskTex0) {
        maskGl.deleteTexture(this.maskTex0);
      }
      if (this.maskTex1) {
        maskGl.deleteTexture(this.maskTex1);
      }
    }
    this.maskTex0 = undefined;
    this.maskTex1 = undefined;
    this.maskLastUpload = undefined;

    if (this.maskCanvas != undefined && (this.maskHwmWidth > 1 || this.maskHwmHeight > 1)) {
      this.maskHwmWidth = 1;
      this.maskHwmHeight = 1;
      this.maskCanvas.width = 1;
      this.maskCanvas.height = 1;
      this.maskLowAreaDraws = 0;
      this.maskLowAreaMaxW = 0;
      this.maskLowAreaMaxH = 0;
    }

    if (this.gpuCanvas != undefined && (this.gpuHwmWidth > 1 || this.gpuHwmHeight > 1)) {
      this.gpuHwmWidth = 1;
      this.gpuHwmHeight = 1;
      this.gpuCanvas.width = 1;
      this.gpuCanvas.height = 1;
      this.gpuLowAreaDraws = 0;
      this.gpuLowAreaMaxW = 0;
      this.gpuLowAreaMaxH = 0;
    }
  }

  private releaseGlBackend(): void {
    const gl = this.gl;
    const wasLost = this.glLost;
    this.disposeGlResources();
    if (this.glCanvas != undefined) {
      this.glCanvas.removeEventListener("webglcontextlost", this.onGlContextLost);
      this.glCanvas.removeEventListener("webglcontextrestored", this.onGlContextRestored);
      this.glCanvas.width = 0;
      this.glCanvas.height = 0;
      this.glCanvas = undefined;
    }
    if (gl && !wasLost && typeof gl.getExtension === "function") {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
    this.gl = undefined;
    this.glLost = false;
    this.glHwmWidth = 0;
    this.glHwmHeight = 0;
    this.glLowAreaDraws = 0;
    this.glLowAreaMaxW = 0;
    this.glLowAreaMaxH = 0;
    this.gpuDrawsWithLiveGl = 0;
  }

  private onMaskGlContextLost = (event: Event): void => {
    event.preventDefault();
    this.maskLost = true;
    this.maskProgram = undefined;
    this.maskVao = undefined;
    this.maskLocs = undefined;
    this.maskTex0 = undefined;
    this.maskTex1 = undefined;
    this.maskDummyTex = undefined;
    this.maskLastUpload = undefined;
  };

  private onMaskGlContextRestored = (): void => {
    this.maskLost = false;
  };

  private disposeMaskGlResources(): void {
    const gl = this.maskGl;
    if (gl && !this.maskLost) {
      if (this.maskTex0) {
        gl.deleteTexture(this.maskTex0);
      }
      if (this.maskTex1) {
        gl.deleteTexture(this.maskTex1);
      }
      if (this.maskDummyTex) {
        gl.deleteTexture(this.maskDummyTex);
      }
      if (this.maskProgram) {
        gl.deleteProgram(this.maskProgram);
      }
      if (this.maskVao) {
        gl.deleteVertexArray(this.maskVao);
      }
    }
    this.maskTex0 = undefined;
    this.maskTex1 = undefined;
    this.maskDummyTex = undefined;
    this.maskLastUpload = undefined;
    this.maskProgram = undefined;
    this.maskVao = undefined;
    this.maskLocs = undefined;
  }

  private ensureMaskGl2(width: number, height: number): WebGL2RenderingContext | undefined {
    if (this.maskLost) {
      return undefined;
    }
    if (this.maskCanvas == undefined) {
      this.maskCanvas = createBackingCanvas(width, height);
      this.maskHwmWidth = width;
      this.maskHwmHeight = height;
      this.maskLowAreaDraws = 0;
      this.maskLowAreaMaxW = 0;
      this.maskLowAreaMaxH = 0;
      this.maskCanvas.addEventListener("webglcontextlost", this.onMaskGlContextLost);
      this.maskCanvas.addEventListener("webglcontextrestored", this.onMaskGlContextRestored);
    }
    if (this.maskGl == undefined) {
      const ctx = this.maskCanvas.getContext("webgl2", {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: "high-performance",
      });
      if (!ctx) {
        return undefined;
      }
      this.maskGl = ctx;
    }
    const gl = this.maskGl;
    if (gl.isContextLost()) {
      this.maskLost = true;
      return undefined;
    }
    if (width > this.maskHwmWidth || height > this.maskHwmHeight) {
      this.maskHwmWidth = Math.max(this.maskHwmWidth, width);
      this.maskHwmHeight = Math.max(this.maskHwmHeight, height);
      this.maskCanvas.width = this.maskHwmWidth;
      this.maskCanvas.height = this.maskHwmHeight;
      this.maskLowAreaDraws = 0;
      this.maskLowAreaMaxW = 0;
      this.maskLowAreaMaxH = 0;
    } else if (width * height < this.maskHwmWidth * this.maskHwmHeight * HWM_SHRINK_AREA_RATIO) {
      this.maskLowAreaDraws++;
      this.maskLowAreaMaxW = Math.max(this.maskLowAreaMaxW, width);
      this.maskLowAreaMaxH = Math.max(this.maskLowAreaMaxH, height);
      if (this.maskLowAreaDraws >= HWM_SHRINK_IDLE_DRAWS) {
        this.maskHwmWidth = Math.max(1, this.maskLowAreaMaxW);
        this.maskHwmHeight = Math.max(1, this.maskLowAreaMaxH);
        this.maskCanvas.width = this.maskHwmWidth;
        this.maskCanvas.height = this.maskHwmHeight;
        this.maskLowAreaDraws = 0;
        this.maskLowAreaMaxW = 0;
        this.maskLowAreaMaxH = 0;
      }
    } else {
      this.maskLowAreaDraws = 0;
      this.maskLowAreaMaxW = 0;
      this.maskLowAreaMaxH = 0;
    }
    if (this.maskProgram == undefined) {
      if (!this.initMaskGlPipeline(gl)) {
        return undefined;
      }
    }
    return gl;
  }

  private initMaskGlPipeline(gl: WebGL2RenderingContext): boolean {
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_GL2);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, MASK_FRAGMENT_SHADER_GL2);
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
    const dummy = gl.createTexture() as WebGLTexture | undefined;
    if (dummy == undefined) {
      gl.deleteProgram(program);
      return false;
    }
    gl.bindTexture(gl.TEXTURE_2D, dummy);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8UI,
      1,
      1,
      0,
      gl.RED_INTEGER,
      gl.UNSIGNED_BYTE,
      new Uint8Array(1),
    );
    this.maskDummyTex = dummy;
    this.maskProgram = program;
    this.maskVao = gl.createVertexArray();
    this.maskLocs = {
      uPlane0: gl.getUniformLocation(program, "uPlane0"),
      uPlane1: gl.getUniformLocation(program, "uPlane1"),
      uTwoPlanes: gl.getUniformLocation(program, "uTwoPlanes"),
      uImageSize: gl.getUniformLocation(program, "uImageSize"),
      uColors: gl.getUniformLocation(program, "uColors"),
      uVisLo: gl.getUniformLocation(program, "uVisLo"),
      uVisHi: gl.getUniformLocation(program, "uVisHi"),
      uSelLo: gl.getUniformLocation(program, "uSelLo"),
      uSelHi: gl.getUniformLocation(program, "uSelHi"),
      uOpacity: gl.getUniformLocation(program, "uOpacity"),
      uFrustum: gl.getUniformLocation(program, "uFrustum"),
      uRotation: gl.getUniformLocation(program, "uRotation"),
      uIntrinsics: gl.getUniformLocation(program, "uIntrinsics"),
      uModelSize: gl.getUniformLocation(program, "uModelSize"),
      uDist0: gl.getUniformLocation(program, "uDist0"),
      uDist1: gl.getUniformLocation(program, "uDist1"),
      uHasDistortion: gl.getUniformLocation(program, "uHasDistortion"),
      uPlaneBounds: gl.getUniformLocation(program, "uPlaneBounds"),
    };
    return true;
  }

  private uploadMaskPlanes(
    gl: WebGL2RenderingContext,
    geometryId: number,
    planes: MaskPlanes,
  ): boolean {
    const prev = this.maskLastUpload;
    if (
      prev?.geometryId === geometryId &&
      prev.width === planes.width &&
      prev.height === planes.height &&
      prev.format === planes.format &&
      prev.planeCount === planes.planes.length &&
      this.maskTex0 != undefined
    ) {
      return true;
    }

    const internalFormat =
      planes.format === "R8UI" ? gl.R8UI : planes.format === "R16UI" ? gl.R16UI : gl.R32UI;
    const glType =
      planes.format === "R8UI"
        ? gl.UNSIGNED_BYTE
        : planes.format === "R16UI"
          ? gl.UNSIGNED_SHORT
          : gl.UNSIGNED_INT;
    const canReuse =
      prev?.width === planes.width &&
      prev.height === planes.height &&
      prev.format === planes.format &&
      prev.planeCount === planes.planes.length;

    const uploadOne = (
      existing: WebGLTexture | undefined,
      data: ArrayBufferView,
    ): WebGLTexture | undefined => {
      let tex = existing;
      let allocated = canReuse && tex != undefined;
      if (tex == undefined) {
        tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        allocated = false;
      } else {
        gl.bindTexture(gl.TEXTURE_2D, tex);
      }
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      if (allocated) {
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          planes.height,
          planes.width,
          gl.RED_INTEGER,
          glType,
          data,
        );
      } else {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          internalFormat,
          planes.height,
          planes.width,
          0,
          gl.RED_INTEGER,
          glType,
          data,
        );
      }
      return tex;
    };

    try {
      const tex0 = uploadOne(this.maskTex0, planes.planes[0]!);
      if (!tex0) {
        return false;
      }
      this.maskTex0 = tex0;
      if (planes.planes.length > 1) {
        const tex1 = uploadOne(this.maskTex1, planes.planes[1]!);
        if (!tex1) {
          return false;
        }
        this.maskTex1 = tex1;
      }
    } catch {
      this.maskLastUpload = undefined;
      return false;
    }

    this.maskLastUpload = {
      geometryId,
      width: planes.width,
      height: planes.height,
      format: planes.format,
      planeCount: planes.planes.length,
    };
    return true;
  }

  private onGlContextLost = (event: Event): void => {
    event.preventDefault();
    this.glLost = true;
    this.glProgram = undefined;
    this.glVao = undefined;
    this.glLocs = undefined;
    this.glTextures.length = 0;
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
      this.glHwmWidth = width;
      this.glHwmHeight = height;
      this.glLowAreaDraws = 0;
      this.glLowAreaMaxW = 0;
      this.glLowAreaMaxH = 0;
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
    // High-water-mark sizing: grow monotonically when a larger panel renders, NEVER shrink
    // between heterogeneous panels within the same rAF (eliminates per-panel framebuffer realloc).
    if (width > this.glHwmWidth || height > this.glHwmHeight) {
      this.glHwmWidth = Math.max(this.glHwmWidth, width);
      this.glHwmHeight = Math.max(this.glHwmHeight, height);
      this.glCanvas.width = this.glHwmWidth;
      this.glCanvas.height = this.glHwmHeight;
      this.glLowAreaDraws = 0;
      this.glLowAreaMaxW = 0;
      this.glLowAreaMaxH = 0;
    } else if (width * height < this.glHwmWidth * this.glHwmHeight * HWM_SHRINK_AREA_RATIO) {
      this.glLowAreaDraws++;
      this.glLowAreaMaxW = Math.max(this.glLowAreaMaxW, width);
      this.glLowAreaMaxH = Math.max(this.glLowAreaMaxH, height);
      if (this.glLowAreaDraws >= HWM_SHRINK_IDLE_DRAWS) {
        this.glHwmWidth = Math.max(1, this.glLowAreaMaxW);
        this.glHwmHeight = Math.max(1, this.glLowAreaMaxH);
        this.glCanvas.width = this.glHwmWidth;
        this.glCanvas.height = this.glHwmHeight;
        this.glLowAreaDraws = 0;
        this.glLowAreaMaxW = 0;
        this.glLowAreaMaxH = 0;
      }
    } else {
      this.glLowAreaDraws = 0;
      this.glLowAreaMaxW = 0;
      this.glLowAreaMaxH = 0;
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
    textureKey?: string,
    activePanelCount?: number,
  ): CachedGlTexture | undefined {
    if (activePanelCount != undefined && activePanelCount > 0) {
      this.maxPooledTextures = Math.min(
        MAX_POOLED_TEXTURES,
        Math.max(2, Math.trunc(activePanelCount)),
      );
    }
    const key = textureKey != undefined ? `${textureKey}:${width}x${height}` : `${width}x${height}`;
    for (let i = 0; i < this.glTextures.length; i++) {
      const entry = this.glTextures[i]!;
      if (entry.key === key) {
        // Move to MRU end.
        if (i !== this.glTextures.length - 1) {
          this.glTextures.splice(i, 1);
          this.glTextures.push(entry);
        }
        while (this.glTextures.length > this.maxPooledTextures) {
          const evicted = this.glTextures.shift()!;
          gl.deleteTexture(evicted.texture);
        }
        return entry;
      }
    }
    while (this.glTextures.length >= this.maxPooledTextures) {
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
    this.gpuDrawsWithLiveGl = 0;
    const gl = this.ensureGl2(req.targetWidth, req.targetHeight);
    if (!gl || !this.glProgram || !this.glLocs || !this.glCanvas) {
      return false;
    }

    const texEntry = this.acquireTexture(
      gl,
      req.uploadWidth ?? req.sourceWidth,
      req.uploadHeight ?? req.sourceHeight,
      req.textureKey,
      req.activePanelCount,
    );
    if (!texEntry) {
      return false;
    }

    // Place WebGL Y-up viewport at the top-left of the high-water-mark canvas so Canvas2D
    // drawImage(glCanvas, 0, 0, targetW, targetH, ...) reads the exact rendered sub-rect.
    const glY = Math.max(0, this.glHwmHeight - req.targetHeight);
    gl.viewport(0, glY, req.targetWidth, req.targetHeight);
    if (typeof gl.scissor === "function" && typeof gl.enable === "function") {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, glY, req.targetWidth, req.targetHeight);
    }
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
    } catch {
      return false;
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

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Blit the exact rendered sub-rect directly from our shared high-water-mark WebGL2 canvas
    // onto the panel's 2D canvas without allocating an intermediate ImageBitmap or detaching the
    // backing framebuffer on every draw.
    targetCtx.setTransform(1, 0, 0, 1, 0, 0);
    targetCtx.drawImage(
      this.glCanvas,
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
        let uniformBuffer: GpuBufferLike | undefined;
        try {
          const ctx = canvas.getContext("webgpu") as GpuCanvasContextLike | ReactNull;
          if (!ctx) {
            canvas.width = 0;
            canvas.height = 0;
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
          uniformBuffer = device.createBuffer({
            size: WEBGPU_UNIFORM_BYTES,
            usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
          });
          const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });

          this.gpuCanvas = canvas;
          this.gpuCtx = ctx;
          this.gpuDevice = device;
          this.gpuPipeline = pipeline;
          this.gpuBindGroupLayout = pipeline.getBindGroupLayout(0);
          this.gpuUniformBuffer = uniformBuffer;
          this.gpuSampler = sampler;
          this.gpuHwmWidth = 1;
          this.gpuHwmHeight = 1;
          this.gpuReady = true;
          // Immediately dispose WebGL2 resources & canvas so WebGL2 and WebGPU allocations are
          // never alive simultaneously on shared-RAM iGPUs.
          this.releaseGlBackend();

          void device.lost?.then(() => {
            if (this.gpuDevice === device) {
              this.releaseGpuBackend();
            }
          });
        } catch {
          uniformBuffer?.destroy();
          canvas.width = 0;
          canvas.height = 0;
          device.destroy();
          this.gpuReady = false;
        }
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
      // High-water-mark sizing for WebGPU backing canvas (no swapchain realloc per panel).
      if (req.targetWidth > this.gpuHwmWidth || req.targetHeight > this.gpuHwmHeight) {
        this.gpuHwmWidth = Math.max(this.gpuHwmWidth, req.targetWidth);
        this.gpuHwmHeight = Math.max(this.gpuHwmHeight, req.targetHeight);
        canvas.width = this.gpuHwmWidth;
        canvas.height = this.gpuHwmHeight;
        this.gpuLowAreaDraws = 0;
        this.gpuLowAreaMaxW = 0;
        this.gpuLowAreaMaxH = 0;
      } else if (
        req.targetWidth * req.targetHeight <
        this.gpuHwmWidth * this.gpuHwmHeight * HWM_SHRINK_AREA_RATIO
      ) {
        this.gpuLowAreaDraws++;
        this.gpuLowAreaMaxW = Math.max(this.gpuLowAreaMaxW, req.targetWidth);
        this.gpuLowAreaMaxH = Math.max(this.gpuLowAreaMaxH, req.targetHeight);
        if (this.gpuLowAreaDraws >= HWM_SHRINK_IDLE_DRAWS) {
          this.gpuHwmWidth = Math.max(1, this.gpuLowAreaMaxW);
          this.gpuHwmHeight = Math.max(1, this.gpuLowAreaMaxH);
          canvas.width = this.gpuHwmWidth;
          canvas.height = this.gpuHwmHeight;
          this.gpuLowAreaDraws = 0;
          this.gpuLowAreaMaxW = 0;
          this.gpuLowAreaMaxH = 0;
        }
      } else {
        this.gpuLowAreaDraws = 0;
        this.gpuLowAreaMaxW = 0;
        this.gpuLowAreaMaxH = 0;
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
        layout: this.gpuBindGroupLayout ?? pipeline.getBindGroupLayout(0),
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
      pass.setViewport?.(0, 0, req.targetWidth, req.targetHeight, 0, 1);
      pass.setScissorRect?.(0, 0, req.targetWidth, req.targetHeight);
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
      if (this.gl != undefined || this.glCanvas != undefined) {
        this.gpuDrawsWithLiveGl++;
        if (this.gpuDrawsWithLiveGl >= HWM_SHRINK_IDLE_DRAWS) {
          this.releaseGlBackend();
        }
      }
      return true;
    } catch {
      this.releaseGpuBackend();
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

export function disposeSharedImageCompositor(): void {
  sharedCompositor?.dispose();
  sharedCompositor = undefined;
}
