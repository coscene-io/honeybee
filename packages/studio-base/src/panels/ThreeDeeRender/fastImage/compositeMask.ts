// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { PinholeCameraModel } from "@foxglove/den/image";
import Logger from "@foxglove/log";
import type {
  MaskPlaneFormat,
  MaskPlanes,
} from "@foxglove/studio-base/segmentation/maskOverlay/maskPlanes";

import {
  type ImageRotation,
  type NormalizedFrustum,
  type UndistortedPlaneBounds,
  hasNonZeroDistortion,
} from "./ImageViewTransform";

const log = Logger.getLogger(__filename);
const reportedErrors = new Set<string>();

/** Same limit as maskPlanes. A value import would load the mask codec into this chunk. */
export const MAX_MASK_SLOTS = 64;

/** Byte size of the planes for one frame. Same formula as maskPlanes.planeBytes. */
export function maskPlaneBytes(width: number, height: number, slots: number): number {
  const bytesPerTexel = slots <= 8 ? 1 : slots <= 16 ? 2 : 4;
  return width * height * bytesPerTexel * (slots > 32 ? 2 : 1);
}

/** Outline width in screen pixels. Same constant as SegmentationMaskLayer. */
export const MASK_OUTLINE_SCREEN_PX = 1.5;
/** Selected fill is this much more opaque, capped at 1. Same constant as SegmentationMaskLayer. */
export const MASK_SELECTED_FILL_GAIN = 1.5;

/**
 * One panel's mask for the frame on screen. `owner` is the panel's sampler: its textures are
 * released with it, and a new geometry of the same size reuses them via texSubImage2D.
 * Planes stay transposed (texture width = image height), matching SegmentationMaskLayer.
 */
export type CompositeMaskDraw = {
  owner: object;
  geometryId: number;
  width: number;
  height: number;
  format: MaskPlaneFormat;
  planes: MaskPlanes["planes"];
  /** sRGB 0-1, MAX_MASK_SLOTS triples. The shader reads uColors[slot]. */
  colors: Float32Array;
  visLo: number;
  visHi: number;
  selLo: number;
  selHi: number;
  opacity: number;
};

export type MaskPass = {
  mask: CompositeMaskDraw;
  videoTexture: WebGLTexture;
  vao: WebGLVertexArrayObject | undefined;
  targetWidth: number;
  targetHeight: number;
  frustum: NormalizedFrustum;
  rotation: ImageRotation;
  cameraModel: PinholeCameraModel | undefined;
  planeBounds: UndistortedPlaneBounds | undefined;
  sourceWidth: number;
  sourceHeight: number;
  brightnessOffset: number;
  contrastGain: number;
  backgroundRgba: readonly [number, number, number, number];
};

const VERTEX_SHADER = `#version 300 es
out vec2 vScreenUv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
  vScreenUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
}
`;

/**
 * Image projection is the Tier-2 shader (`FRAGMENT_SHADER_GL2`); the mask block is
 * SegmentationMaskLayer's fragment shader. Both sample `rawUv`, so the mask sits on the pixel the
 * user sees. Keep the projection branches in sync with `compositorImagePixel`.
 */
export const FAST_IMAGE_MASK_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;

uniform sampler2D uMap;
uniform usampler2D uPlane0;
uniform usampler2D uPlane1;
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
uniform int uTwoPlanes;
uniform vec2 uMaskSize;
uniform vec3 uColors[${MAX_MASK_SLOTS}];
uniform uint uVisLo;
uniform uint uVisHi;
uniform uint uSelLo;
uniform uint uSelHi;
uniform float uMaskOpacity;

in vec2 vScreenUv;
out vec4 fragColor;

uvec2 bitsAt(vec2 pixel) {
  ivec2 p = ivec2(clamp(floor(pixel), vec2(0.0), uMaskSize - 1.0));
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

  vec4 image = texture(uMap, rawUv);
  image.rgb += uBrightness;
  image.rgb = ((image.rgb - 0.5) * uContrast) + 0.5;
  image = vec4(clamp(image.rgb, 0.0, 1.0), 1.0);

  vec2 pixel = rawUv * uMaskSize;
  uvec2 here = bitsAt(pixel);
  if (here == uvec2(0u)) {
    fragColor = image;
    return;
  }
  vec2 step = max(fwidth(pixel) * ${MASK_OUTLINE_SCREEN_PX.toFixed(2)}, vec2(1.0));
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
    alpha = (here & sel) != uvec2(0u) ? min(1.0, uMaskOpacity * ${MASK_SELECTED_FILL_GAIN.toFixed(2)}) : uMaskOpacity;
  }
  fragColor = vec4(mix(image.rgb, uColors[slot], alpha), 1.0);
}
`;

type MaskLocs = {
  uMap: WebGLUniformLocation | ReactNull;
  uPlane0: WebGLUniformLocation | ReactNull;
  uPlane1: WebGLUniformLocation | ReactNull;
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
  uTwoPlanes: WebGLUniformLocation | ReactNull;
  uMaskSize: WebGLUniformLocation | ReactNull;
  uColors: WebGLUniformLocation | ReactNull;
  uVisLo: WebGLUniformLocation | ReactNull;
  uVisHi: WebGLUniformLocation | ReactNull;
  uSelLo: WebGLUniformLocation | ReactNull;
  uSelHi: WebGLUniformLocation | ReactNull;
  uMaskOpacity: WebGLUniformLocation | ReactNull;
};

type Slot = {
  geometryId: number | undefined;
  format: MaskPlaneFormat | undefined;
  imageWidth: number;
  imageHeight: number;
  textures: WebGLTexture[];
};

function rotationIndex(rotation: ImageRotation): number {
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

function reportOnce(message: string): void {
  if (reportedErrors.has(message)) {
    return;
  }
  reportedErrors.add(message);
  log.warn(message);
}

function integerFormat(
  gl: WebGL2RenderingContext,
  format: MaskPlaneFormat,
): { internal: number; type: number } {
  if (format === "R8UI") {
    return { internal: gl.R8UI, type: gl.UNSIGNED_BYTE };
  }
  if (format === "R16UI") {
    return { internal: gl.R16UI, type: gl.UNSIGNED_SHORT };
  }
  return { internal: gl.R32UI, type: gl.UNSIGNED_INT };
}

function compile(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | undefined {
  const shader = gl.createShader(type);
  if (shader == undefined) {
    return undefined;
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS) !== true) {
    reportOnce(gl.getShaderInfoLog(shader) ?? "Mask shader failed to compile");
    gl.deleteShader(shader);
    return undefined;
  }
  return shader;
}

/**
 * Integer mask textures for the one shared WebGL2 context. One slot per panel. The CPU plane is
 * not retained after upload; a context loss drops every slot so the next frame re-uploads from
 * the CPU cache.
 */
export class MaskGlOverlay {
  #program: WebGLProgram | undefined;
  #locs: MaskLocs | undefined;
  #dummy: WebGLTexture | undefined;
  #slots = new Map<object, Slot>();
  #lost = false;
  #uploadedBytes = 0;
  #uploads = 0;
  #maxTextureSize: number | undefined;

  public constructor(private readonly gl: WebGL2RenderingContext) {}

  public uploadedBytes(): number {
    return this.#uploadedBytes;
  }

  public uploadCount(): number {
    return this.#uploads;
  }

  public textureCount(): number {
    let count = this.#dummy ? 1 : 0;
    for (const slot of this.#slots.values()) {
      count += slot.textures.length;
    }
    return count;
  }

  public residentBytes(): number {
    let bytes = 0;
    for (const slot of this.#slots.values()) {
      if (slot.format == undefined) {
        continue;
      }
      const bpp = slot.format === "R8UI" ? 1 : slot.format === "R16UI" ? 2 : 4;
      bytes += slot.imageWidth * slot.imageHeight * bpp * slot.textures.length;
    }
    return bytes;
  }

  /** Draws the image with the mask composited. False: caller draws the image without a mask. */
  public render(pass: MaskPass): boolean {
    if (this.#lost) {
      return false;
    }
    const gl = this.gl;
    const mask = pass.mask;
    if (this.#maxTextureSize == undefined) {
      const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
      if (typeof limit === "number" && limit > 0) {
        this.#maxTextureSize = limit;
      }
    }
    const limit = this.#maxTextureSize;
    if (limit != undefined && Math.max(mask.width, mask.height) > limit) {
      reportOnce(`Mask ${mask.width}×${mask.height} exceeds MAX_TEXTURE_SIZE ${limit}`);
      return false;
    }
    if (!this.#ensureProgram(gl)) {
      return false;
    }
    const uploaded = this.#upload(gl, mask);
    const locs = this.#locs;
    const program = this.#program;
    if (!uploaded || !locs || !program) {
      return false;
    }
    gl.useProgram(program);
    if (pass.vao) {
      gl.bindVertexArray(pass.vao);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, pass.videoTexture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, uploaded.textures[0]!);
    const plane1 = uploaded.textures[1] ?? this.#ensureDummy(gl);
    if (!plane1) {
      return false;
    }
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, plane1);
    gl.activeTexture(gl.TEXTURE0);

    const model = pass.cameraModel;
    const hasDist = hasNonZeroDistortion(model);
    const D = model?.D;
    const bounds = pass.planeBounds;
    gl.uniform1i(locs.uMap, 0);
    gl.uniform1i(locs.uPlane0, 1);
    gl.uniform1i(locs.uPlane1, 2);
    gl.uniform4f(
      locs.uFrustum,
      pass.frustum.left,
      pass.frustum.right,
      pass.frustum.top,
      pass.frustum.bottom,
    );
    gl.uniform1i(locs.uRotation, rotationIndex(pass.rotation));
    gl.uniform4f(
      locs.uIntrinsics,
      model ? model.K[0] : 500,
      model ? model.K[4] : 500,
      model ? model.K[2] : pass.sourceWidth / 2,
      model ? model.K[5] : pass.sourceHeight / 2,
    );
    gl.uniform2f(
      locs.uModelSize,
      model ? model.width : pass.sourceWidth,
      model ? model.height : pass.sourceHeight,
    );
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
    gl.uniform1f(locs.uBrightness, pass.brightnessOffset);
    gl.uniform1f(locs.uContrast, pass.contrastGain);
    gl.uniform4f(
      locs.uBackground,
      pass.backgroundRgba[0],
      pass.backgroundRgba[1],
      pass.backgroundRgba[2],
      pass.backgroundRgba[3],
    );
    gl.uniform1i(locs.uTwoPlanes, mask.planes.length > 1 ? 1 : 0);
    gl.uniform2f(locs.uMaskSize, mask.width, mask.height);
    gl.uniform3fv(locs.uColors, mask.colors);
    gl.uniform1ui(locs.uVisLo, mask.visLo);
    gl.uniform1ui(locs.uVisHi, mask.visHi);
    gl.uniform1ui(locs.uSelLo, mask.selLo);
    gl.uniform1ui(locs.uSelHi, mask.selHi);
    gl.uniform1f(locs.uMaskOpacity, mask.opacity);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return true;
  }

  public release(owner: object): void {
    const slot = this.#slots.get(owner);
    if (!slot) {
      return;
    }
    this.#slots.delete(owner);
    if (!this.#lost) {
      this.#deleteTextures(slot.textures);
    }
  }

  public onContextLost(): void {
    this.#lost = true;
    this.#program = undefined;
    this.#locs = undefined;
    this.#dummy = undefined;
    this.#slots.clear();
  }

  public dispose(): void {
    if (!this.#lost) {
      for (const slot of this.#slots.values()) {
        this.#deleteTextures(slot.textures);
      }
      if (this.#dummy) {
        this.gl.deleteTexture(this.#dummy);
      }
      if (this.#program) {
        this.gl.deleteProgram(this.#program);
      }
    }
    this.#slots.clear();
    this.#dummy = undefined;
    this.#program = undefined;
    this.#locs = undefined;
  }

  #ensureProgram(gl: WebGL2RenderingContext): boolean {
    if (this.#program && this.#locs) {
      return true;
    }
    const vs = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FAST_IMAGE_MASK_FRAGMENT_SHADER);
    if (!vs || !fs) {
      if (vs) {
        gl.deleteShader(vs);
      }
      if (fs) {
        gl.deleteShader(fs);
      }
      return false;
    }
    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
      reportOnce(gl.getProgramInfoLog(program) ?? "Mask program failed to link");
      gl.deleteProgram(program);
      return false;
    }
    const loc = (name: string) => gl.getUniformLocation(program, name);
    this.#program = program;
    this.#locs = {
      uMap: loc("uMap"),
      uPlane0: loc("uPlane0"),
      uPlane1: loc("uPlane1"),
      uFrustum: loc("uFrustum"),
      uRotation: loc("uRotation"),
      uIntrinsics: loc("uIntrinsics"),
      uModelSize: loc("uModelSize"),
      uDist0: loc("uDist0"),
      uDist1: loc("uDist1"),
      uHasDistortion: loc("uHasDistortion"),
      uPlaneBounds: loc("uPlaneBounds"),
      uBrightness: loc("uBrightness"),
      uContrast: loc("uContrast"),
      uBackground: loc("uBackground"),
      uTwoPlanes: loc("uTwoPlanes"),
      uMaskSize: loc("uMaskSize"),
      uColors: loc("uColors[0]") ?? loc("uColors"),
      uVisLo: loc("uVisLo"),
      uVisHi: loc("uVisHi"),
      uSelLo: loc("uSelLo"),
      uSelHi: loc("uSelHi"),
      uMaskOpacity: loc("uMaskOpacity"),
    };
    return true;
  }

  #ensureDummy(gl: WebGL2RenderingContext): WebGLTexture | undefined {
    if (this.#dummy) {
      return this.#dummy;
    }
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    this.#nearest(gl);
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
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    this.#dummy = texture;
    return texture;
  }

  #nearest(gl: WebGL2RenderingContext): void {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  }

  #upload(gl: WebGL2RenderingContext, mask: CompositeMaskDraw): Slot | undefined {
    let slot = this.#slots.get(mask.owner);
    if (!slot) {
      slot = {
        geometryId: undefined,
        format: undefined,
        imageWidth: 0,
        imageHeight: 0,
        textures: [],
      };
      this.#slots.set(mask.owner, slot);
    }
    if (
      slot.geometryId === mask.geometryId &&
      slot.textures.length === mask.planes.length &&
      slot.format === mask.format &&
      slot.imageWidth === mask.width &&
      slot.imageHeight === mask.height
    ) {
      return slot;
    }
    const reuse =
      slot.textures.length === mask.planes.length &&
      slot.format === mask.format &&
      slot.imageWidth === mask.width &&
      slot.imageHeight === mask.height;
    const { internal, type } = integerFormat(gl, mask.format);
    // Transposed: texture width is the image height, matching SegmentationMaskLayer's DataTexture.
    const texW = mask.height;
    const texH = mask.width;
    try {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      if (!reuse) {
        this.#deleteTextures(slot.textures);
        slot.textures = [];
        for (const plane of mask.planes) {
          const texture = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, texture);
          this.#nearest(gl);
          gl.texImage2D(gl.TEXTURE_2D, 0, internal, texW, texH, 0, gl.RED_INTEGER, type, plane);
          slot.textures.push(texture);
          this.#uploadedBytes += plane.byteLength;
          this.#uploads += 1;
        }
      } else {
        for (let index = 0; index < mask.planes.length; index++) {
          const plane = mask.planes[index]!;
          gl.bindTexture(gl.TEXTURE_2D, slot.textures[index]!);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, texW, texH, gl.RED_INTEGER, type, plane);
          this.#uploadedBytes += plane.byteLength;
          this.#uploads += 1;
        }
      }
    } catch (error) {
      reportOnce(error instanceof Error ? error.message : String(error));
      this.#deleteTextures(slot.textures);
      slot.textures = [];
      slot.geometryId = undefined;
      return undefined;
    } finally {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    }
    slot.geometryId = mask.geometryId;
    slot.format = mask.format;
    slot.imageWidth = mask.width;
    slot.imageHeight = mask.height;
    return slot;
  }

  #deleteTextures(textures: readonly WebGLTexture[]): void {
    for (const texture of textures) {
      this.gl.deleteTexture(texture);
    }
  }
}
