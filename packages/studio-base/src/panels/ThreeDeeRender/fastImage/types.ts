// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { Time } from "@foxglove/rostime";
import type { ImageAnnotations as FoxgloveImageAnnotations } from "@foxglove/schemas";
import type { MessageEvent } from "@foxglove/studio";
import type { RosValue } from "@foxglove/studio-base/players/types";
import type { SegmentationImageMetadata } from "@foxglove/studio-base/segmentation/imageSource";
import type { NativeImageView } from "@foxglove/studio-base/segmentation/nativeImageTransform";
import type { ParticipantViewportState } from "@foxglove/studio-base/services/videoSync/types";
import type {
  ImageMarker as RosImageMarker,
  ImageMarkerArray as RosImageMarkerArray,
} from "@foxglove/studio-base/types/Messages";

import type { Annotation } from "../renderables/ImageMode/annotations/types";
import type { AnyImage } from "../renderables/Images/ImageTypes";
import type { CameraInfo } from "../ros";

export type { ParticipantViewportState };

export type NormalizedAnnotations = {
  originalMessage: MessageEvent<RosImageMarkerArray | RosImageMarker | FoxgloveImageAnnotations>;
  annotations: readonly Annotation[];
};

export type FastImageInputFrame =
  | { kind: "video-frame"; frame: VideoFrame; borrowed: boolean; width: number; height: number }
  | { kind: "bitmap"; bitmap: ImageBitmap; width: number; height: number }
  | { kind: "image-data"; imageData: ImageData; width: number; height: number };

export type FastImageFrameMeta = Readonly<{
  topic: string;
  receiveTime: Time;
  timestamp: Time;
  event: MessageEvent<AnyImage>;
}>;

export type FastImageViewSettings = Readonly<{
  rotation: 0 | 90 | 180 | 270;
  flipHorizontal: boolean;
  flipVertical: boolean;
  /** 0..100 slider value (50 = neutral 0.0 offset). */
  brightness: number;
  /** 0..100 slider value (50 = neutral 1.0 gain). */
  contrast: number;
  backgroundColor?: string;
  colorScheme: "dark" | "light";
  synchronize: boolean;
}>;

export type PickedAnnotation2D = Readonly<{
  topic: string;
  annotation: Annotation;
  originalMessage: MessageEvent<RosImageMarkerArray | RosImageMarker | FoxgloveImageAnnotations>;
  details: Record<string, RosValue>;
}>;

export type FastImageViewportCallbacks = {
  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  onViewModifiedChange?: (modified: boolean) => void;
  onViewportStateChange?: (state: ParticipantViewportState) => void;
  onFramePresented?: () => void;
  onPickAnnotation?: (
    hits: readonly PickedAnnotation2D[],
    clientPos: { clientX: number; clientY: number },
  ) => void;
  /**
   * Synchronously borrows the currently paused frame for managed (`borrowed: true`) video topics
   * so pan/zoom/reset/rotate/flip/brightness/contrast/resize/DPR-snap redraws Layer 0 cleanly
   * without pinning any VideoFrame inside FastImageViewport. `release()` is guaranteed in `finally`.
   */
  borrowPausedFrame?: () => { frame: VideoFrame; release: () => void } | undefined;
};

export interface IFastImageViewport {
  mount(container: HTMLElement): void;
  dispose(): void;
  setTabVisible(visible: boolean): void;
  setSettings(settings: FastImageViewSettings): void;
  setCameraInfo(info: CameraInfo | undefined): void;
  setPlaybackActive(isPlaying: boolean, activePanelCount: number, speed: number): void;
  presentFrame(input: FastImageInputFrame, meta: FastImageFrameMeta): void;
  clearDisplay(): void;
  /** Block stale pre-seek capture metadata and drop paused frame retention until next paint. */
  invalidateForSeek(): void;
  setAnnotations(annotationsByTopic: ReadonlyMap<string, NormalizedAnnotations>): void;
  setPickingEnabled(enabled: boolean): void;
  resetView(): void;
  zoomAt(ratio: number, canvasX: number, canvasY: number): void;
  panBy(dx: number, dy: number): void;
  hasModifiedView(): boolean;
  getCanvasElement(): HTMLCanvasElement | undefined;
  getNativeImageView(): NativeImageView | undefined;
  getDisplayedMetadata(): SegmentationImageMetadata | undefined;
  exportPngBlob(frameOverride?: VideoFrame | ImageBitmap | ImageData): Promise<Blob>;
  encodeDataUrlSync(frameOverride?: VideoFrame | ImageBitmap | ImageData): string;
}
