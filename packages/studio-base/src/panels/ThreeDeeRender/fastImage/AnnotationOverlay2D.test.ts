/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { ImageAnnotations as FoxgloveImageAnnotations } from "@foxglove/schemas";
import type { MessageEvent } from "@foxglove/studio";

import { AnnotationOverlay2D } from "./AnnotationOverlay2D";
import { ImageViewTransform } from "./ImageViewTransform";
import type { NormalizedAnnotations } from "./types";
import type { Annotation } from "../renderables/ImageMode/annotations/types";

type Mock2DContext = {
  setTransform: jest.Mock;
  clearRect: jest.Mock;
  beginPath: jest.Mock;
  closePath: jest.Mock;
  moveTo: jest.Mock;
  lineTo: jest.Mock;
  arc: jest.Mock;
  fill: jest.Mock;
  stroke: jest.Mock;
  fillRect: jest.Mock;
  fillText: jest.Mock;
  measureText: jest.Mock;
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineJoin: string;
  lineCap: string;
  font: string;
  textAlign: string;
  textBaseline: string;
};

function createMock2DContext(): Mock2DContext {
  return {
    setTransform: jest.fn(),
    clearRect: jest.fn(),
    beginPath: jest.fn(),
    closePath: jest.fn(),
    moveTo: jest.fn(),
    lineTo: jest.fn(),
    arc: jest.fn(),
    fill: jest.fn(),
    stroke: jest.fn(),
    fillRect: jest.fn(),
    fillText: jest.fn(),
    measureText: jest.fn((text: string) => ({ width: text.length * 8 })),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineJoin: "miter",
    lineCap: "butt",
    font: "",
    textAlign: "left",
    textBaseline: "top",
  };
}

function makeMessageEvent(
  topic: string,
  message: Partial<FoxgloveImageAnnotations>,
): MessageEvent<FoxgloveImageAnnotations> {
  return {
    topic,
    schemaName: "foxglove.ImageAnnotations",
    receiveTime: { sec: 10, nsec: 0 },
    sizeInBytes: 128,
    message: {
      circles: [],
      points: [],
      texts: [],
      ...message,
    },
  };
}

function makeAllAnnotations(): ReadonlyMap<string, NormalizedAnnotations> {
  const originalMessage = makeMessageEvent("/cam/annotations", {
    circles: [
      {
        timestamp: { sec: 10, nsec: 0 },
        position: { x: 100, y: 100 },
        diameter: 40,
        thickness: 2,
        fill_color: { r: 1, g: 0, b: 0, a: 0.5 },
        outline_color: { r: 1, g: 1, b: 1, a: 1 },
      },
    ],
    points: [
      {
        timestamp: { sec: 10, nsec: 0 },
        type: 1,
        points: [
          { x: 300, y: 120 },
          { x: 320, y: 120 },
        ],
        outline_color: { r: 0, g: 1, b: 0, a: 1 },
        outline_colors: [
          { r: 1, g: 0, b: 0, a: 1 },
          { r: 0, g: 0, b: 1, a: 1 },
        ],
        fill_color: { r: 0, g: 0, b: 0, a: 0 },
        thickness: 6,
      },
      {
        timestamp: { sec: 10, nsec: 0 },
        type: 2,
        points: [
          { x: 200, y: 200 },
          { x: 260, y: 200 },
          { x: 260, y: 260 },
          { x: 200, y: 260 },
        ],
        outline_color: { r: 0, g: 1, b: 1, a: 1 },
        outline_colors: [],
        fill_color: { r: 0, g: 1, b: 1, a: 0.3 },
        thickness: 2,
      },
      {
        timestamp: { sec: 10, nsec: 0 },
        type: 3,
        points: [
          { x: 40, y: 300 },
          { x: 140, y: 300 },
          { x: 140, y: 360 },
        ],
        outline_color: { r: 1, g: 1, b: 0, a: 1 },
        outline_colors: [],
        fill_color: { r: 0, g: 0, b: 0, a: 0 },
        thickness: 3,
      },
      {
        timestamp: { sec: 10, nsec: 0 },
        type: 4,
        points: [
          { x: 400, y: 300 },
          { x: 500, y: 300 },
        ],
        outline_color: { r: 1, g: 0, b: 1, a: 1 },
        outline_colors: [],
        fill_color: { r: 0, g: 0, b: 0, a: 0 },
        thickness: 2,
      },
    ],
    texts: [
      {
        timestamp: { sec: 10, nsec: 0 },
        position: { x: 450, y: 60 },
        text: "pedestrian",
        font_size: 16,
        text_color: { r: 1, g: 1, b: 1, a: 1 },
        background_color: { r: 0, g: 0, b: 0, a: 0.8 },
      },
    ],
  });

  const annotations: Annotation[] = [
    {
      type: "circle",
      stamp: { sec: 10, nsec: 0 },
      position: { x: 100, y: 100 },
      radius: 20,
      thickness: 2,
      fillColor: { r: 1, g: 0, b: 0, a: 0.5 },
      outlineColor: { r: 1, g: 1, b: 1, a: 1 },
      messagePath: ["circles", 0],
    },
    {
      type: "points",
      stamp: { sec: 10, nsec: 0 },
      style: "points",
      points: [
        { x: 300, y: 120 },
        { x: 320, y: 120 },
      ],
      outlineColor: { r: 0, g: 1, b: 0, a: 1 },
      outlineColors: [
        { r: 1, g: 0, b: 0, a: 1 },
        { r: 0, g: 0, b: 1, a: 1 },
      ],
      fillColor: undefined,
      thickness: 6,
      messagePath: ["points", 0],
    },
    {
      type: "points",
      stamp: { sec: 10, nsec: 0 },
      style: "polygon",
      points: [
        { x: 200, y: 200 },
        { x: 260, y: 200 },
        { x: 260, y: 260 },
        { x: 200, y: 260 },
      ],
      outlineColor: { r: 0, g: 1, b: 1, a: 1 },
      outlineColors: [],
      fillColor: { r: 0, g: 1, b: 1, a: 0.3 },
      thickness: 2,
      messagePath: ["points", 1],
    },
    {
      type: "points",
      stamp: { sec: 10, nsec: 0 },
      style: "line_strip",
      points: [
        { x: 40, y: 300 },
        { x: 140, y: 300 },
        { x: 140, y: 360 },
      ],
      outlineColor: { r: 1, g: 1, b: 0, a: 1 },
      outlineColors: [],
      fillColor: undefined,
      thickness: 3,
      messagePath: ["points", 2],
    },
    {
      type: "points",
      stamp: { sec: 10, nsec: 0 },
      style: "line_list",
      points: [
        { x: 400, y: 300 },
        { x: 500, y: 300 },
      ],
      outlineColor: { r: 1, g: 0, b: 1, a: 1 },
      outlineColors: [],
      fillColor: undefined,
      thickness: 2,
      messagePath: ["points", 3],
    },
    {
      type: "text",
      stamp: { sec: 10, nsec: 0 },
      position: { x: 450, y: 60 },
      text: "pedestrian",
      fontSize: 16,
      padding: 4,
      textColor: { r: 1, g: 1, b: 1, a: 1 },
      backgroundColor: { r: 0, g: 0, b: 0, a: 0.8 },
      messagePath: ["texts", 0],
    },
  ];

  return new Map([["/cam/annotations", { originalMessage, annotations }]]);
}

describe("AnnotationOverlay2D", () => {
  let mockCtx: Mock2DContext;
  let getContextSpy: jest.SpyInstance;

  beforeEach(() => {
    mockCtx = createMock2DContext();
    getContextSpy = jest
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(mockCtx as unknown as CanvasRenderingContext2D);
  });

  afterEach(() => {
    getContextSpy.mockRestore();
  });

  it("renders all 2D annotation types and skips redraw on subsequent video-only frames when clean", () => {
    const container = document.createElement("div");
    const overlay = new AnnotationOverlay2D();
    const canvas = overlay.mount(container);
    expect(canvas.style.pointerEvents).toBe("none");

    const transform = new ImageViewTransform();
    transform.setCanvasSize(600, 400);
    transform.setImageDimensions(600, 400);

    const annotations = makeAllAnnotations();
    expect(overlay.setAnnotations(annotations)).toBe(true);

    // First draw paints all annotation types
    expect(overlay.renderIfDirty(transform, 600, 400, 2)).toBe(true);
    expect(mockCtx.clearRect).toHaveBeenCalledTimes(1);
    expect(mockCtx.arc).toHaveBeenCalledTimes(2); // circle fill + outline
    expect(mockCtx.fillText).toHaveBeenCalledWith(
      "pedestrian",
      expect.any(Number),
      expect.any(Number),
    );
    expect(mockCtx.stroke).toHaveBeenCalled();
    expect(mockCtx.fillRect).toHaveBeenCalled();

    const clearCallsAfterFirst = mockCtx.clearRect.mock.calls.length;

    // Video-only frame ticks: identical transform, dimensions, DPR, annotations -> NO redraw!
    expect(overlay.renderIfDirty(transform, 600, 400, 2)).toBe(false);
    expect(overlay.renderIfDirty(transform, 600, 400, 2)).toBe(false);
    // Re-passing a shallowly identical Map also does not dirty the overlay
    expect(overlay.setAnnotations(new Map(annotations))).toBe(false);
    expect(overlay.renderIfDirty(transform, 600, 400, 2)).toBe(false);
    expect(mockCtx.clearRect).toHaveBeenCalledTimes(clearCallsAfterFirst);

    // Pan/zoom bumps transform.version -> triggers exactly one redraw
    transform.zoomAt(2, 300, 200);
    expect(overlay.renderIfDirty(transform, 600, 400, 2)).toBe(true);
    expect(mockCtx.clearRect).toHaveBeenCalledTimes(clearCallsAfterFirst + 1);

    overlay.dispose();
  });

  it("redraws replacements and clears removed topics when the same annotation map is reused", () => {
    const overlay = new AnnotationOverlay2D();
    overlay.mount(document.createElement("div"));
    const transform = new ImageViewTransform();
    transform.setCanvasSize(600, 400);
    transform.setImageDimensions(600, 400);
    const render = () => overlay.renderIfDirty(transform, 600, 400, 1);

    const topic = "/cam/annotations";
    const entries = new Map(makeAllAnnotations());
    const initial = entries.get(topic)!;
    overlay.setAnnotations(entries);
    expect(render()).toBe(true);
    expect(mockCtx.fillText).toHaveBeenCalledTimes(1);

    // A new message on the same topic can replace all previous shapes.
    entries.set(topic, { originalMessage: makeMessageEvent(topic, {}), annotations: [] });
    expect(overlay.setAnnotations(entries)).toBe(true);
    expect(render()).toBe(true);
    expect(mockCtx.fillText).toHaveBeenCalledTimes(1);
    expect(overlay.hitTest(105, 100, transform)).toHaveLength(0);

    entries.set(topic, initial);
    expect(overlay.setAnnotations(entries)).toBe(true);
    expect(render()).toBe(true);
    expect(mockCtx.fillText).toHaveBeenCalledTimes(2);
    expect(overlay.setAnnotations(entries)).toBe(false);
    expect(render()).toBe(false);

    // Disabling the last topic must erase the canvas exactly once.
    entries.delete(topic);
    expect(overlay.setAnnotations(entries)).toBe(true);
    expect(render()).toBe(true);
    expect(mockCtx.clearRect).toHaveBeenCalledTimes(4);
    expect(mockCtx.fillText).toHaveBeenCalledTimes(2);
    expect(render()).toBe(false);
    overlay.dispose();
  });

  it("performs analytical 2D hit-testing for circle, points, polygon, line_strip, line_list, and text with exact details", () => {
    const container = document.createElement("div");
    const overlay = new AnnotationOverlay2D();
    overlay.mount(container);

    const transform = new ImageViewTransform();
    transform.setCanvasSize(600, 400);
    transform.setImageDimensions(600, 400);

    overlay.setAnnotations(makeAllAnnotations());
    overlay.renderIfDirty(transform, 600, 400, 1);

    // Hit filled circle interior (100, 100)
    const circleHits = overlay.hitTest(105, 100, transform);
    expect(circleHits).toHaveLength(1);
    expect(circleHits[0]!.annotation.type).toBe("circle");
    expect(circleHits[0]!.topic).toBe("/cam/annotations");
    expect(circleHits[0]!.details.annotation).toMatchObject({ diameter: 40 });

    // Hit point dot at (300, 120)
    const pointHits = overlay.hitTest(301, 121, transform);
    expect(pointHits).toHaveLength(1);
    expect(pointHits[0]!.annotation.type).toBe("points");
    expect((pointHits[0]!.annotation as { style: string }).style).toBe("points");

    // Hit filled polygon interior at (230, 230)
    const polyHits = overlay.hitTest(230, 230, transform);
    expect(polyHits).toHaveLength(1);
    expect((polyHits[0]!.annotation as { style: string }).style).toBe("polygon");

    // Hit line_strip edge at (90, 300)
    const stripHits = overlay.hitTest(90, 300, transform);
    expect(stripHits).toHaveLength(1);
    expect((stripHits[0]!.annotation as { style: string }).style).toBe("line_strip");

    // Hit line_list segment at (450, 300)
    const listHits = overlay.hitTest(450, 300, transform);
    expect(listHits).toHaveLength(1);
    expect((listHits[0]!.annotation as { style: string }).style).toBe("line_list");

    // Hit text label box near (460, 68)
    const textHits = overlay.hitTest(460, 68, transform);
    expect(textHits).toHaveLength(1);
    expect(textHits[0]!.annotation.type).toBe("text");
    expect(textHits[0]!.details.annotation).toMatchObject({ text: "pedestrian" });

    // Miss empty background at (10, 10)
    expect(overlay.hitTest(10, 10, transform)).toHaveLength(0);

    overlay.dispose();
  });
});
