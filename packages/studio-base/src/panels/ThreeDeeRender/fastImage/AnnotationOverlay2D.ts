// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers JS #private to WeakMap lookups; TS private compiles to direct V8 hidden-class slots on hot render paths. */

import type { ImageViewTransform } from "./ImageViewTransform";
import type { NormalizedAnnotations, PickedAnnotation2D } from "./types";
import { getLuminance } from "../color";
import { getAnnotationAtPath } from "../renderables/ImageMode/annotations/normalizeAnnotations";
import type {
  Annotation,
  CircleAnnotation,
  PointsAnnotation,
  TextAnnotation,
} from "../renderables/ImageMode/annotations/types";
import type { ColorRGBA } from "../ros";

const FALLBACK_COLOR: ColorRGBA = { r: 1, g: 1, b: 1, a: 1 };
const CIRCLE_SEGMENTS = 32;
const PICK_TOLERANCE_PX = 4;
const TEXT_PICK_PADDING_PX = 2;
const FONT_FAMILY = "sans-serif";

type Point2D = { x: number; y: number };

type CachedTextBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

function clamp01(v: number): number {
  if (v <= 0) {
    return 0;
  }
  if (v >= 1) {
    return 1;
  }
  return v;
}

function rgbaToCss(color: ColorRGBA): string {
  const r = Math.round(clamp01(color.r) * 255);
  const g = Math.round(clamp01(color.g) * 255);
  const b = Math.round(clamp01(color.b) * 255);
  const a = clamp01(color.a);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function resolveTextBackground(
  textColor: ColorRGBA,
  backgroundColor: ColorRGBA | undefined,
): ColorRGBA {
  if (backgroundColor != undefined) {
    return backgroundColor;
  }
  const foregroundIsDark = getLuminance(textColor.r, textColor.g, textColor.b) < 0.5;
  return foregroundIsDark ? { r: 1, g: 1, b: 1, a: 1 } : { r: 0, g: 0, b: 0, a: 1 };
}

function mapsShallowEqual(
  a: ReadonlyMap<string, NormalizedAnnotations>,
  b: ReadonlyMap<string, NormalizedAnnotations>,
): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const [key, valA] of a.entries()) {
    const valB = b.get(key);
    if (valB == undefined) {
      return false;
    }
    if (
      valA !== valB &&
      (valA.originalMessage !== valB.originalMessage || valA.annotations !== valB.annotations)
    ) {
      return false;
    }
  }
  return true;
}

function pointToSegmentDistanceSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) {
    t = 0;
  } else if (t > 1) {
    t = 1;
  }
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  const ex = px - projX;
  const ey = py - projY;
  return ex * ex + ey * ey;
}

function isPointInPolygon(px: number, py: number, pts: readonly Point2D[]): boolean {
  let inside = false;
  const n = pts.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = pts[i]!.x;
    const yi = pts[i]!.y;
    const xj = pts[j]!.x;
    const yj = pts[j]!.y;
    const intersects = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Layer 1 dirty-flagged transparent 2D `<canvas>` overlay for image annotations, paired with
 * analytical `<0.05ms` 2D hit-testing (zero WebGL `Picker` or `readRenderTargetPixels` stalls).
 *
 * Video-only frames never mark this overlay dirty, so `renderIfDirty()` is an O(1) no-op during
 * playback whenever annotations and the view transform remain unchanged.
 */
export class AnnotationOverlay2D {
  private canvas: HTMLCanvasElement | undefined;
  private ctx: CanvasRenderingContext2D | undefined;
  private annotationsByTopic: ReadonlyMap<string, NormalizedAnnotations> = new Map();
  private textBoxes = new WeakMap<TextAnnotation, CachedTextBox>();

  private dirty = false;
  private hasDrawnContent = false;
  private lastTransformVersion = -1;
  private lastCssWidth = -1;
  private lastCssHeight = -1;
  private lastDpr = -1;

  private projectedBuffer: Point2D[] = [];

  public getCanvasElement(): HTMLCanvasElement | undefined {
    return this.canvas;
  }

  public mount(container: HTMLElement): HTMLCanvasElement {
    if (this.canvas) {
      if (this.canvas.parentElement !== container) {
        container.appendChild(this.canvas);
      }
      return this.canvas;
    }
    const canvas = document.createElement("canvas");
    canvas.style.position = "absolute";
    canvas.style.inset = "0";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.pointerEvents = "none";
    canvas.style.display = "block";
    canvas.style.zIndex = "2";
    container.appendChild(canvas);

    this.canvas = canvas;
    this.ctx = canvas.getContext("2d") ?? undefined;
    this.dirty = this.hasAnyAnnotations();
    return canvas;
  }

  public dispose(): void {
    if (this.canvas) {
      this.canvas.remove();
      this.canvas.width = 0;
      this.canvas.height = 0;
    }
    this.canvas = undefined;
    this.ctx = undefined;
    this.annotationsByTopic = new Map();
    this.dirty = false;
    this.hasDrawnContent = false;
    this.lastTransformVersion = -1;
    this.lastCssWidth = -1;
    this.lastCssHeight = -1;
    this.lastDpr = -1;
  }

  public setAnnotations(annotationsByTopic: ReadonlyMap<string, NormalizedAnnotations>): boolean {
    if (mapsShallowEqual(this.annotationsByTopic, annotationsByTopic)) {
      return false;
    }
    // MessageHandler reuses its map and replaces entries in place when sync is off.
    this.annotationsByTopic = new Map(annotationsByTopic);
    if (this.hasAnyAnnotations() || this.hasDrawnContent) {
      this.dirty = true;
    }
    return true;
  }

  public markDirty(): void {
    if (this.hasAnyAnnotations() || this.hasDrawnContent) {
      this.dirty = true;
    }
  }

  /** Fast O(1) check used on steady-state video frames to skip overlay checks when empty. */
  public hasActiveContent(): boolean {
    return this.dirty || this.hasDrawnContent || this.annotationsByTopic.size > 0;
  }

  public isDirty(
    transform: ImageViewTransform,
    cssWidth: number,
    cssHeight: number,
    dpr: number,
  ): boolean {
    if (!this.hasAnyAnnotations() && !this.hasDrawnContent) {
      return false;
    }
    return (
      this.dirty ||
      transform.getVersion() !== this.lastTransformVersion ||
      cssWidth !== this.lastCssWidth ||
      cssHeight !== this.lastCssHeight ||
      dpr !== this.lastDpr
    );
  }

  /**
   * Redraws Layer 1 ONLY when annotations, view transform, or canvas dimensions/DPR changed.
   * Returns `true` if a redraw occurred, `false` when skipped (clean).
   */
  public renderIfDirty(
    transform: ImageViewTransform,
    cssWidth: number,
    cssHeight: number,
    dpr: number,
  ): boolean {
    if (!this.canvas || !this.ctx) {
      return false;
    }
    if (cssWidth <= 0 || cssHeight <= 0 || dpr <= 0) {
      return false;
    }
    if (!this.isDirty(transform, cssWidth, cssHeight, dpr)) {
      return false;
    }

    const backingWidth = Math.max(1, Math.round(cssWidth * dpr));
    const backingHeight = Math.max(1, Math.round(cssHeight * dpr));
    if (this.canvas.width !== backingWidth || this.canvas.height !== backingHeight) {
      this.canvas.width = backingWidth;
      this.canvas.height = backingHeight;
    }

    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, backingWidth, backingHeight);

    this.dirty = false;
    this.lastTransformVersion = transform.getVersion();
    this.lastCssWidth = cssWidth;
    this.lastCssHeight = cssHeight;
    this.lastDpr = dpr;

    if (!this.hasAnyAnnotations()) {
      this.hasDrawnContent = false;
      return true;
    }

    const scaleX = backingWidth / cssWidth;
    const scaleY = backingHeight / cssHeight;
    ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);

    const effectiveScale = transform.getEffectiveScale();
    const circleMode = this.needsPolygonalCircles(transform) ? "polygon" : "arc";

    // Pass 1: Fills (circles, polygons, line_strips)
    for (const entry of this.annotationsByTopic.values()) {
      for (const annotation of entry.annotations) {
        if (annotation.type === "circle") {
          this.drawCircleFill(ctx, annotation, transform, effectiveScale, circleMode);
        } else if (
          annotation.type === "points" &&
          (annotation.style === "polygon" || annotation.style === "line_strip")
        ) {
          this.drawPolyFill(ctx, annotation, transform);
        }
      }
    }

    // Pass 2: Outlines & lines
    for (const entry of this.annotationsByTopic.values()) {
      for (const annotation of entry.annotations) {
        if (annotation.type === "circle") {
          this.drawCircleOutline(ctx, annotation, transform, effectiveScale, circleMode);
        } else if (annotation.type === "points" && annotation.style !== "points") {
          this.drawLines(ctx, annotation, transform, effectiveScale);
        }
      }
    }

    // Pass 3: Point dots
    for (const entry of this.annotationsByTopic.values()) {
      for (const annotation of entry.annotations) {
        if (annotation.type === "points" && annotation.style === "points") {
          this.drawPoints(ctx, annotation, transform, effectiveScale);
        }
      }
    }

    // Pass 4: Text labels (topmost)
    for (const entry of this.annotationsByTopic.values()) {
      for (const annotation of entry.annotations) {
        if (annotation.type === "text") {
          this.drawText(ctx, annotation, transform, effectiveScale);
        }
      }
    }

    this.hasDrawnContent = true;
    return true;
  }

  /**
   * Analytical `<0.05ms` 2D hit-testing at canvas CSS coordinates `(canvasX, canvasY)`.
   * Returns all matching annotations ordered from topmost layer (text) to bottommost (fills).
   */
  public hitTest(
    canvasX: number,
    canvasY: number,
    transform: ImageViewTransform,
  ): PickedAnnotation2D[] {
    if (!this.hasAnyAnnotations()) {
      return [];
    }

    const effectiveScale = transform.getEffectiveScale();
    const circleMode = this.needsPolygonalCircles(transform) ? "polygon" : "arc";
    const hits: PickedAnnotation2D[] = [];

    // Check in reverse render order so topmost clickable items appear first.
    const textHits: PickedAnnotation2D[] = [];
    const pointHits: PickedAnnotation2D[] = [];
    const shapeHits: PickedAnnotation2D[] = [];

    for (const [topic, entry] of this.annotationsByTopic.entries()) {
      for (const annotation of entry.annotations) {
        if (annotation.type === "text") {
          if (this.hitTestText(canvasX, canvasY, annotation, transform, effectiveScale)) {
            textHits.push(this.buildHit(topic, annotation, entry));
          }
        } else if (annotation.type === "points" && annotation.style === "points") {
          if (this.hitTestPoints(canvasX, canvasY, annotation, transform, effectiveScale)) {
            pointHits.push(this.buildHit(topic, annotation, entry));
          }
        } else if (annotation.type === "circle") {
          if (
            this.hitTestCircle(canvasX, canvasY, annotation, transform, effectiveScale, circleMode)
          ) {
            shapeHits.push(this.buildHit(topic, annotation, entry));
          }
        } else {
          if (this.hitTestLines(canvasX, canvasY, annotation, transform, effectiveScale)) {
            shapeHits.push(this.buildHit(topic, annotation, entry));
          }
        }
      }
    }

    hits.push(...textHits, ...pointHits, ...shapeHits);
    return hits;
  }

  private hasAnyAnnotations(): boolean {
    for (const entry of this.annotationsByTopic.values()) {
      if (entry.annotations.length > 0) {
        return true;
      }
    }
    return false;
  }

  private needsPolygonalCircles(transform: ImageViewTransform): boolean {
    if (transform.hasDistortion()) {
      return true;
    }
    const model = transform.getCameraModel();
    if (!model) {
      return false;
    }
    return Math.abs(model.K[0] - model.K[4]) > 1e-4;
  }

  private ensureProjectedBuffer(count: number): Point2D[] {
    while (this.projectedBuffer.length < count) {
      this.projectedBuffer.push({ x: 0, y: 0 });
    }
    return this.projectedBuffer;
  }

  private projectCirclePolygon(
    annotation: CircleAnnotation,
    transform: ImageViewTransform,
  ): readonly Point2D[] {
    const buf = this.ensureProjectedBuffer(CIRCLE_SEGMENTS);
    const { position, radius } = annotation;
    for (let i = 0; i < CIRCLE_SEGMENTS; i++) {
      const angle = (2 * Math.PI * i) / CIRCLE_SEGMENTS;
      const px = position.x + radius * Math.cos(angle);
      const py = position.y + radius * Math.sin(angle);
      transform.imagePixelToCanvas(buf[i]!, px, py);
    }
    return buf;
  }

  private drawCircleFill(
    ctx: CanvasRenderingContext2D,
    annotation: CircleAnnotation,
    transform: ImageViewTransform,
    effectiveScale: number,
    circleMode: "polygon" | "arc",
  ): void {
    const { fillColor, radius } = annotation;
    if (!fillColor || fillColor.a <= 0 || radius <= 0) {
      return;
    }
    ctx.fillStyle = rgbaToCss(fillColor);
    ctx.beginPath();
    if (circleMode === "polygon") {
      const pts = this.projectCirclePolygon(annotation, transform);
      ctx.moveTo(pts[0]!.x, pts[0]!.y);
      for (let i = 1; i < CIRCLE_SEGMENTS; i++) {
        ctx.lineTo(pts[i]!.x, pts[i]!.y);
      }
      ctx.closePath();
    } else {
      const center = this.ensureProjectedBuffer(1)[0]!;
      transform.imagePixelToCanvas(center, annotation.position.x, annotation.position.y);
      ctx.arc(center.x, center.y, Math.max(0, radius * effectiveScale), 0, Math.PI * 2);
    }
    ctx.fill();
  }

  private drawCircleOutline(
    ctx: CanvasRenderingContext2D,
    annotation: CircleAnnotation,
    transform: ImageViewTransform,
    effectiveScale: number,
    circleMode: "polygon" | "arc",
  ): void {
    const { outlineColor, radius, thickness } = annotation;
    if (!outlineColor || outlineColor.a <= 0 || radius <= 0 || thickness <= 0) {
      return;
    }
    ctx.strokeStyle = rgbaToCss(outlineColor);
    ctx.lineWidth = Math.max(0.5, thickness * effectiveScale);
    ctx.lineJoin = "round";
    ctx.beginPath();
    if (circleMode === "polygon") {
      const pts = this.projectCirclePolygon(annotation, transform);
      ctx.moveTo(pts[0]!.x, pts[0]!.y);
      for (let i = 1; i < CIRCLE_SEGMENTS; i++) {
        ctx.lineTo(pts[i]!.x, pts[i]!.y);
      }
      ctx.closePath();
    } else {
      const center = this.ensureProjectedBuffer(1)[0]!;
      transform.imagePixelToCanvas(center, annotation.position.x, annotation.position.y);
      ctx.arc(center.x, center.y, Math.max(0, radius * effectiveScale), 0, Math.PI * 2);
    }
    ctx.stroke();
  }

  private drawPolyFill(
    ctx: CanvasRenderingContext2D,
    annotation: PointsAnnotation,
    transform: ImageViewTransform,
  ): void {
    const { fillColor, points } = annotation;
    if (!fillColor || fillColor.a <= 0 || points.length < 3) {
      return;
    }
    const buf = this.ensureProjectedBuffer(points.length);
    for (let i = 0; i < points.length; i++) {
      const pt = points[i]!;
      transform.imagePixelToCanvas(buf[i]!, pt.x, pt.y);
    }
    ctx.fillStyle = rgbaToCss(fillColor);
    ctx.beginPath();
    ctx.moveTo(buf[0]!.x, buf[0]!.y);
    for (let i = 1; i < points.length; i++) {
      ctx.lineTo(buf[i]!.x, buf[i]!.y);
    }
    ctx.closePath();
    ctx.fill();
  }

  private drawLines(
    ctx: CanvasRenderingContext2D,
    annotation: PointsAnnotation,
    transform: ImageViewTransform,
    effectiveScale: number,
  ): void {
    const { points, outlineColor, outlineColors, thickness, style } = annotation;
    const isLineList = style === "line_list";
    const isPolygon = style === "polygon";
    const count = isLineList ? points.length - (points.length % 2) : points.length;
    if (count < 2 || thickness <= 0) {
      return;
    }

    const buf = this.ensureProjectedBuffer(count);
    for (let i = 0; i < count; i++) {
      const pt = points[i]!;
      transform.imagePixelToCanvas(buf[i]!, pt.x, pt.y);
    }

    ctx.lineWidth = Math.max(0.5, thickness * effectiveScale);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    const useVertexColors = outlineColors.length > 0;
    if (!useVertexColors) {
      const color = outlineColor ?? FALLBACK_COLOR;
      if (color.a <= 0) {
        return;
      }
      ctx.strokeStyle = rgbaToCss(color);
      ctx.beginPath();
      if (isLineList) {
        for (let i = 0; i < count; i += 2) {
          ctx.moveTo(buf[i]!.x, buf[i]!.y);
          ctx.lineTo(buf[i + 1]!.x, buf[i + 1]!.y);
        }
      } else {
        ctx.moveTo(buf[0]!.x, buf[0]!.y);
        for (let i = 1; i < count; i++) {
          ctx.lineTo(buf[i]!.x, buf[i]!.y);
        }
        if (isPolygon) {
          ctx.closePath();
        }
      }
      ctx.stroke();
      return;
    }

    if (isLineList) {
      const hasExactColors = outlineColors.length === count / 2;
      for (let i = 0; i < count; i += 2) {
        const c = hasExactColors
          ? outlineColors[i >>> 1]!
          : (outlineColors[i] ?? outlineColor ?? FALLBACK_COLOR);
        if (c.a <= 0) {
          continue;
        }
        ctx.strokeStyle = rgbaToCss(c);
        ctx.beginPath();
        ctx.moveTo(buf[i]!.x, buf[i]!.y);
        ctx.lineTo(buf[i + 1]!.x, buf[i + 1]!.y);
        ctx.stroke();
      }
      return;
    }

    const segCount = isPolygon ? count : count - 1;
    for (let i = 0; i < segCount; i++) {
      const next = (i + 1) % count;
      const c = outlineColors[i] ?? outlineColor ?? FALLBACK_COLOR;
      if (c.a <= 0) {
        continue;
      }
      ctx.strokeStyle = rgbaToCss(c);
      ctx.beginPath();
      ctx.moveTo(buf[i]!.x, buf[i]!.y);
      ctx.lineTo(buf[next]!.x, buf[next]!.y);
      ctx.stroke();
    }
  }

  private drawPoints(
    ctx: CanvasRenderingContext2D,
    annotation: PointsAnnotation,
    transform: ImageViewTransform,
    effectiveScale: number,
  ): void {
    const { points, outlineColors, outlineColor, fillColor, thickness } = annotation;
    if (points.length === 0) {
      return;
    }
    const size = Math.max(1, thickness * effectiveScale);
    const half = size / 2;
    const defaultColor = outlineColor ?? fillColor ?? FALLBACK_COLOR;
    const ptOut = this.ensureProjectedBuffer(1)[0]!;

    if (outlineColors.length === 0) {
      if (defaultColor.a <= 0) {
        return;
      }
      ctx.fillStyle = rgbaToCss(defaultColor);
      for (const pt of points) {
        transform.imagePixelToCanvas(ptOut, pt.x, pt.y);
        ctx.fillRect(ptOut.x - half, ptOut.y - half, size, size);
      }
      return;
    }

    let lastCss = "";
    for (let i = 0; i < points.length; i++) {
      const c = outlineColors[i] ?? defaultColor;
      if (c.a <= 0) {
        continue;
      }
      const css = rgbaToCss(c);
      if (css !== lastCss) {
        ctx.fillStyle = css;
        lastCss = css;
      }
      const pt = points[i]!;
      transform.imagePixelToCanvas(ptOut, pt.x, pt.y);
      ctx.fillRect(ptOut.x - half, ptOut.y - half, size, size);
    }
  }

  private drawText(
    ctx: CanvasRenderingContext2D,
    annotation: TextAnnotation,
    transform: ImageViewTransform,
    effectiveScale: number,
  ): void {
    const { position, text, textColor, backgroundColor, fontSize, padding } = annotation;
    if (text.length === 0) {
      return;
    }
    const anchor = this.ensureProjectedBuffer(1)[0]!;
    transform.imagePixelToCanvas(anchor, position.x, position.y);

    const fontSizePx = Math.max(1, fontSize * effectiveScale);
    const paddingPx = Math.max(0, padding * effectiveScale);
    const lines = text.split("\n");
    const lineHeight = fontSizePx * 1.15;

    ctx.font = `${fontSizePx}px ${FONT_FAMILY}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";

    let maxLineWidth = 0;
    for (const line of lines) {
      const measured = ctx.measureText(line);
      if (measured.width > maxLineWidth) {
        maxLineWidth = measured.width;
      }
    }

    const boxWidth = maxLineWidth + paddingPx * 2;
    const boxHeight = lines.length * lineHeight + paddingPx * 2;
    const boxX = anchor.x;
    const boxY = anchor.y;

    this.textBoxes.set(annotation, {
      x: boxX,
      y: boxY,
      width: boxWidth,
      height: boxHeight,
    });

    const bg = resolveTextBackground(textColor, backgroundColor);
    if (bg.a > 0) {
      ctx.fillStyle = rgbaToCss(bg);
      ctx.fillRect(boxX, boxY, boxWidth, boxHeight);
    }

    if (textColor.a > 0) {
      ctx.fillStyle = rgbaToCss(textColor);
      for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i]!, boxX + paddingPx, boxY + paddingPx + i * lineHeight);
      }
    }
  }

  private hitTestCircle(
    canvasX: number,
    canvasY: number,
    annotation: CircleAnnotation,
    transform: ImageViewTransform,
    effectiveScale: number,
    circleMode: "polygon" | "arc",
  ): boolean {
    const { fillColor, outlineColor, radius, thickness } = annotation;
    if (radius <= 0) {
      return false;
    }
    const hasFill = fillColor != undefined && fillColor.a > 0;
    const hasOutline = outlineColor != undefined && outlineColor.a > 0 && thickness > 0;
    if (!hasFill && !hasOutline) {
      return false;
    }
    const halfStroke = Math.max(0.5, thickness * effectiveScale) / 2;

    if (circleMode === "polygon") {
      const pts = this.projectCirclePolygon(annotation, transform);
      const poly = pts.slice(0, CIRCLE_SEGMENTS);
      if (hasFill && isPointInPolygon(canvasX, canvasY, poly)) {
        return true;
      }
      if (hasOutline) {
        const thresholdSq = (halfStroke + PICK_TOLERANCE_PX) ** 2;
        for (let i = 0; i < CIRCLE_SEGMENTS; i++) {
          const next = (i + 1) % CIRCLE_SEGMENTS;
          const distSq = pointToSegmentDistanceSq(
            canvasX,
            canvasY,
            poly[i]!.x,
            poly[i]!.y,
            poly[next]!.x,
            poly[next]!.y,
          );
          if (distSq <= thresholdSq) {
            return true;
          }
        }
      }
      return false;
    }

    const center = this.ensureProjectedBuffer(1)[0]!;
    transform.imagePixelToCanvas(center, annotation.position.x, annotation.position.y);
    const radiusPx = radius * effectiveScale;
    const dist = Math.hypot(canvasX - center.x, canvasY - center.y);
    if (hasFill && dist <= radiusPx + PICK_TOLERANCE_PX) {
      return true;
    }
    if (hasOutline && Math.abs(dist - radiusPx) <= halfStroke + PICK_TOLERANCE_PX) {
      return true;
    }
    return false;
  }

  private hitTestPoints(
    canvasX: number,
    canvasY: number,
    annotation: PointsAnnotation,
    transform: ImageViewTransform,
    effectiveScale: number,
  ): boolean {
    const { points, thickness } = annotation;
    if (points.length === 0) {
      return false;
    }
    const halfSize = Math.max(1, thickness * effectiveScale) / 2;
    const threshold = Math.max(halfSize, PICK_TOLERANCE_PX) + 1;
    const thresholdSq = threshold * threshold;
    const ptOut = this.ensureProjectedBuffer(1)[0]!;
    for (const pt of points) {
      transform.imagePixelToCanvas(ptOut, pt.x, pt.y);
      const dx = canvasX - ptOut.x;
      const dy = canvasY - ptOut.y;
      if (dx * dx + dy * dy <= thresholdSq) {
        return true;
      }
    }
    return false;
  }

  private hitTestLines(
    canvasX: number,
    canvasY: number,
    annotation: PointsAnnotation,
    transform: ImageViewTransform,
    effectiveScale: number,
  ): boolean {
    const { points, style, thickness, fillColor } = annotation;
    const isLineList = style === "line_list";
    const isPolygon = style === "polygon";
    const count = isLineList ? points.length - (points.length % 2) : points.length;
    if (count < 2) {
      return false;
    }

    const buf = this.ensureProjectedBuffer(count);
    for (let i = 0; i < count; i++) {
      const pt = points[i]!;
      transform.imagePixelToCanvas(buf[i]!, pt.x, pt.y);
    }

    const halfStroke = Math.max(0.5, thickness * effectiveScale) / 2;
    const thresholdSq = (halfStroke + PICK_TOLERANCE_PX) ** 2;

    if (isLineList) {
      for (let i = 0; i < count; i += 2) {
        if (
          pointToSegmentDistanceSq(
            canvasX,
            canvasY,
            buf[i]!.x,
            buf[i]!.y,
            buf[i + 1]!.x,
            buf[i + 1]!.y,
          ) <= thresholdSq
        ) {
          return true;
        }
      }
      return false;
    }

    const segCount = isPolygon ? count : count - 1;
    for (let i = 0; i < segCount; i++) {
      const next = (i + 1) % count;
      if (
        pointToSegmentDistanceSq(
          canvasX,
          canvasY,
          buf[i]!.x,
          buf[i]!.y,
          buf[next]!.x,
          buf[next]!.y,
        ) <= thresholdSq
      ) {
        return true;
      }
    }

    if (fillColor != undefined && fillColor.a > 0 && count >= 3) {
      const poly = buf.slice(0, count);
      if (isPointInPolygon(canvasX, canvasY, poly)) {
        return true;
      }
    }
    return false;
  }

  private hitTestText(
    canvasX: number,
    canvasY: number,
    annotation: TextAnnotation,
    transform: ImageViewTransform,
    effectiveScale: number,
  ): boolean {
    if (annotation.text.length === 0) {
      return false;
    }
    let box = this.textBoxes.get(annotation);
    if (!box) {
      // Fallback estimate if hitTest runs before a paint pass (e.g. headless tests)
      const anchor = this.ensureProjectedBuffer(1)[0]!;
      transform.imagePixelToCanvas(anchor, annotation.position.x, annotation.position.y);
      const fontSizePx = Math.max(1, annotation.fontSize * effectiveScale);
      const paddingPx = Math.max(0, annotation.padding * effectiveScale);
      const lines = annotation.text.split("\n");
      let maxChars = 0;
      for (const line of lines) {
        if (line.length > maxChars) {
          maxChars = line.length;
        }
      }
      box = {
        x: anchor.x,
        y: anchor.y,
        width: maxChars * fontSizePx * 0.6 + paddingPx * 2,
        height: lines.length * fontSizePx * 1.15 + paddingPx * 2,
      };
    }

    return (
      canvasX >= box.x - TEXT_PICK_PADDING_PX &&
      canvasX <= box.x + box.width + TEXT_PICK_PADDING_PX &&
      canvasY >= box.y - TEXT_PICK_PADDING_PX &&
      canvasY <= box.y + box.height + TEXT_PICK_PADDING_PX
    );
  }

  private buildHit(
    topic: string,
    annotation: Annotation,
    entry: NormalizedAnnotations,
  ): PickedAnnotation2D {
    return {
      topic,
      annotation,
      originalMessage: entry.originalMessage,
      details: {
        annotation: getAnnotationAtPath(entry.originalMessage.message, annotation.messagePath),
        originalMessage: entry.originalMessage.message,
      },
    };
  }
}
