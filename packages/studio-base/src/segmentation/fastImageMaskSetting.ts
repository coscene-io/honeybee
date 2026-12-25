// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { AppSetting } from "@foxglove/studio-base/AppSetting";

/**
 * Draw segmentation masks in the FastImage shared compositor instead of switching the Image panel
 * to the 3D renderer. Default off: an unset value keeps today's switch. The same build can flip it
 * without a reload via `window.__setFastImageMaskOverlay("on" | "off")`, which writes the app
 * setting `studio.app-configuration.segmentation.fastImageMaskOverlay`.
 */
export const FAST_IMAGE_MASK_STORAGE_KEY = `studio.app-configuration.${AppSetting.FASTIMAGE_MASK_OVERLAY}`;

const listeners = new Set<() => void>();

/** Same-document override. Undefined means "read storage, then the app setting". */
let memoryOverride: boolean | undefined;

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeFastImageMaskOverlay(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readStored(): boolean | undefined {
  if (typeof localStorage === "undefined") {
    return undefined;
  }
  try {
    const raw = localStorage.getItem(FAST_IMAGE_MASK_STORAGE_KEY);
    if (raw === "true") {
      return true;
    }
    if (raw === "false") {
      return false;
    }
  } catch {
    // Private mode or a denied storage partition: fall through to the app setting.
  }
  return undefined;
}

/** True only when the setting is explicitly on. Missing means off. */
export function fastImageMaskOverlayEnabled(configured: unknown): boolean {
  if (memoryOverride != undefined) {
    return memoryOverride;
  }
  const stored = readStored();
  if (stored != undefined) {
    return stored;
  }
  return configured === true;
}

export function setFastImageMaskOverlayEnabled(mode: "on" | "off"): void {
  const enabled = mode === "on";
  memoryOverride = enabled;
  try {
    localStorage.setItem(FAST_IMAGE_MASK_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // The in-memory override still applies for this document.
  }
  emit();
}

export function resetFastImageMaskOverlayForTests(): void {
  memoryOverride = undefined;
  try {
    localStorage.removeItem(FAST_IMAGE_MASK_STORAGE_KEY);
  } catch {
    // ignore
  }
  emit();
}

if (typeof window !== "undefined") {
  // Page bench API. A string key, so the name is not a private identifier.
  (window as unknown as Record<string, unknown>)["__setFastImageMaskOverlay"] =
    setFastImageMaskOverlayEnabled;
}
