// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { StoreApi } from "zustand/vanilla";

import { toNanoSec, type Time } from "@foxglove/rostime";
import type { MessageEvent, Subscription } from "@foxglove/studio";
import type { ImageRenderable } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageRenderable";
import type { PlayerURLState, SubscribePayload } from "@foxglove/studio-base/players/types";

import type { SharedMaskPlanes } from "./maskOverlay/sharedMaskPlanes";
import type { NativeImageView, cachedNativeImageView } from "./nativeImageTransform";

/** Frame identity and projection of a displayed image. */
export type SegmentationImageMetadata = Readonly<{
  nativeView?: NativeImageView;
  /** Decoded size of the displayed source frame; masks of this topic decode at this size. */
  imageWidth?: number;
  imageHeight?: number;
  topic: string;
  /** Both stamps belong to the message whose pixels have actually been displayed. */
  timestamp: Time;
  receiveTime: Time;
  decodedIdentity: object;
}>;

export type SegmentationImage = SegmentationImageMetadata &
  Readonly<{
    /**
     * A PNG data URL of the displayed pixels. Encoding is synchronous and costly: it happens on the
     * first call for a decoded frame and the result is kept for that frame.
     */
    encodeImageUrl: () => string;
  }>;

export type SegmentationImageSource = () => SegmentationImage | undefined;

/**
 * The Image panel's own camera, for an annotation canvas laid over it. Points are client (CSS)
 * pixels; zoom ratios multiply the current zoom around that point; pan moves by screen pixels.
 */
export type SegmentationViewControls = {
  reset: () => void;
  /** True once the user zoomed or panned away from the fitted view. */
  hasModifiedView: () => boolean;
  zoom: (ratio: number, clientX: number, clientY: number) => void;
  panBy: (dx: number, dy: number) => void;
  /** Hands the renderer a wheel gesture made on the canvas laid over it. */
  wheel: (event: WheelEvent) => void;
  /** Hands the renderer a mouse press made on the canvas laid over it, so it can pan with it. */
  mouseDown: (event: MouseEvent) => void;
};

/** What the Image renderer, which lives in its own React root, shares with the editor. */
export type SegmentationRendererSources = {
  /** Frame identity and projection of the displayed image, without a PNG copy of its pixels. */
  imageMetadata: () => SegmentationImageMetadata | undefined;
  /** The displayed image; its PNG is encoded only when asked for. */
  image: SegmentationImageSource;
  viewControls: SegmentationViewControls;
  /** Where the renderer draws, in client coordinates. */
  bounds: () => DOMRectReadOnly;
  /**
   * A copy of the canvas as it is on screen now (covering `bounds`), or undefined. Laid over the
   * renderer that replaces this one until that one has drawn its first picture.
   */
  snapshot?: () => HTMLCanvasElement | undefined;
  /**
   * The player subscriptions this renderer holds now. The renderer that replaces it holds the
   * same ones in its place until it subscribes, so the player's topics do not change.
   */
  subscriptions?: () => SubscribePayload[];
  /** Frames the panel's decoder cache still holds. */
  cachedFrames: () => MessageEvent[];
};

export function imageFrameIdentity(
  image: Pick<SegmentationImage, "timestamp" | "receiveTime">,
): string {
  return `${toNanoSec(image.timestamp)}:${toNanoSec(image.receiveTime)}`;
}

/** Player IDs fence live bindings, while persisted annotations use reproducible source identity. */
export function segmentationSourceKey({
  dataAssetName,
  filename,
  sizeBytes,
  urlState,
  playerId,
}: {
  dataAssetName?: string;
  filename?: string;
  sizeBytes?: string;
  urlState?: PlayerURLState;
  playerId: string;
}): string {
  if (dataAssetName) {
    return dataAssetName;
  }
  const parameters = Object.entries(urlState?.parameters ?? {})
    .filter(([key]) => key !== "topic")
    .sort(([a], [b]) => a.localeCompare(b));
  // URL parameters identify the source; without any, a file name does, then the bare source.
  if (urlState && (parameters.length > 0 || !filename)) {
    return JSON.stringify([urlState.sourceId, parameters])!;
  }
  if (filename) {
    return JSON.stringify(["file", urlState?.sourceId, filename, sizeBytes])!;
  }
  return `transient:${playerId}`;
}

/**
 * Geometry of every mask observation on one source frame, in slot order. `id` changes only when
 * the geometry does (never for style), so decoded bit planes stay cached across unrelated edits.
 */
export type SegmentationMaskGeometry = Readonly<{
  id: number;
  topic: string;
  logTimeNs: string;
  width: number;
  height: number;
  instanceIds: readonly string[];
  counts: readonly string[];
}>;

/** Per-slot presentation. Hidden instances keep their bits; only the shader skips them. */
export type SegmentationMaskStyle = Readonly<{
  /** sRGB 0-1, one triple per slot. */
  colors: readonly (readonly [number, number, number])[];
  visible: readonly boolean[];
  selected: readonly boolean[];
  opacity: number;
}>;

export type SegmentationMaskOverlaySource = {
  /**
   * Whether masks are expected on this topic before any is loaded (a listing returned masks
   * there), so a renderer that draws them can get ready while they load.
   */
  expects?: (topic: string) => boolean;
  /** Masks of exactly this topic + MCAP log time (decimal ns); undefined when there are none. */
  frame: (
    topic: string,
    logTimeNs: string,
    controls?: MaskOverlayDisplay,
  ) => { geometry: SegmentationMaskGeometry; style: SegmentationMaskStyle } | undefined;
  /**
   * Geometry of the source frames after logTimeNs, for off-thread prefetch: at least minFrames,
   * then every frame up to horizonNs ahead, never more than maxFrames.
   */
  upcoming: (
    topic: string,
    logTimeNs: string,
    range: { minFrames: number; maxFrames: number; horizonNs: bigint },
  ) => SegmentationMaskGeometry[];
};

/** Display settings of a single Image panel. */
export type MaskOverlayDisplay = { opacity: number; peekOriginal: boolean };

/** Canvas-local display controls mirrored for the GPU layer. */
export type MaskOverlayControls = StoreApi<MaskOverlayDisplay>;

/** The masks the editor publishes for every Image panel to draw. */
export type SegmentationMaskOverlay = {
  get: () => SegmentationMaskOverlaySource | undefined;
  set: (source: SegmentationMaskOverlaySource | undefined) => void;
  /** Content or style changed: renderers re-query on their next frame. */
  invalidate: () => void;
  subscribe: (listener: () => void) => () => void;
};

/** A new, empty overlay channel. One per `SegmentationHost`. */
export function createSegmentationMaskOverlay(): SegmentationMaskOverlay {
  let source: SegmentationMaskOverlaySource | undefined;
  const listeners = new Set<() => void>();
  const overlay: SegmentationMaskOverlay = {
    get: () => source,
    set(next) {
      source = next;
      overlay.invalidate();
    },
    invalidate() {
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return overlay;
}

/** The GPU layer that draws one Image panel's masks over its image. */
export type SegmentationMaskLayerHandle = {
  /** Call after the image renderable committed this frame's image. */
  update: (renderable: ImageRenderable | undefined) => void;
  dispose: () => void;
};

export type SegmentationMaskLayerOptions = {
  /** Read lazily: test renderers have no GL context. */
  maxTextureSize: () => number;
  /** Masks or style changed: redraw. */
  onChange: () => void;
  /** Subscribes to GL context restoration, after which textures are uploaded again. */
  subscribeContextRestored?: (listener: () => void) => () => void;
};

/**
 * What one Image panel's renderer and the segmentation editor exchange. The renderer lives in its
 * own React root (a panel extension), so context cannot reach it: the panel's adapter creates this
 * object (`createSegmentationPanelBridge`) and hands it to the renderer explicitly. The overlay and
 * plane cache are the host's, shared by all panels; the sources are this panel's own.
 *
 * The renderer imports only this module's types. Code it runs for the editor (the mask layer, the
 * image projection) comes through the bridge, so it is downloaded with the editor, not with the
 * 3D and Image panels.
 */
export type SegmentationPanelBridge = {
  /** Only a staged renderer reports whether it has drawn its first picture. */
  ready?: () => boolean;
  /** A replacing renderer reports the topics it has actually subscribed to, even before it draws. */
  onSubscriptions?: (subscriptions: readonly Subscription[]) => void;
  /** Masks to draw, from the host. */
  maskOverlay: SegmentationMaskOverlay;
  /** Local canvas settings mirrored to this panel's GPU layer. */
  maskOverlayControls?: MaskOverlayControls;
  /** The CPU mask-plane cache shared by every panel of the host. */
  maskPlanes: SharedMaskPlanes;
  /** Renderer side: builds this panel's mask layer once the host has masks to show. */
  createMaskLayer: (options: SegmentationMaskLayerOptions) => SegmentationMaskLayerHandle;
  /** Renderer side: how the displayed image maps to the canvas (`cachedNativeImageView`). */
  nativeImageView: typeof cachedNativeImageView;
  /** Renderer side: offer this panel's image and camera; the returned function withdraws them. */
  publish: (sources: SegmentationRendererSources) => () => void;
  /** Editor side: what the renderer currently offers. */
  sources: () => SegmentationRendererSources | undefined;
  /** Editor side: calls `listener` after each frame the renderer draws. */
  subscribeFrames: (listener: () => void) => () => void;
  /** Renderer side: a frame was drawn. */
  notifyFrame: () => void;
  /**
   * Editor side: the annotation overlay now covers this panel; call the returned function when it
   * stops. While it covers, the panel's own floating view buttons sit under it and cannot be
   * clicked, so the overlay draws them itself.
   */
  coverPanel: () => () => void;
  /** Renderer side: whether the annotation overlay covers this panel now. */
  overlayCovers: () => boolean;
  /** Renderer side: calls `listener` when `overlayCovers()` changes. */
  subscribeOverlayCovers: (listener: () => void) => () => void;
};
