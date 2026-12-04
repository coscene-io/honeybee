// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

export { AnnotationOverlay2D } from "./AnnotationOverlay2D";
export { FastImageViewport } from "./FastImageViewport";
export {
  ImageViewTransform,
  createFallbackCameraInfo,
  hasNonZeroDistortion,
  type Affine2DMatrix,
  type ImageRotation,
  type NormalizedFrustum,
  type UndistortedPlaneBounds,
} from "./ImageViewTransform";
export {
  SharedImageCompositor,
  disposeSharedImageCompositor,
  getSharedImageCompositor,
  type CompositeRenderRequest,
  type CompositeSource,
} from "./SharedImageCompositor";
export type {
  FastImageFrameMeta,
  FastImageInputFrame,
  FastImageViewSettings,
  FastImageViewportCallbacks,
  IFastImageViewport,
  NormalizedAnnotations,
  ParticipantViewportState,
  PickedAnnotation2D,
} from "./types";
