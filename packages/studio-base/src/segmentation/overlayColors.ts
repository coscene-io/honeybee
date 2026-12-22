// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { SegmentationDocument } from "./types";

/**
 * Colours drawn over camera images. They do not follow the app theme: they have to read on any
 * picture, in either theme.
 */
export const OVERLAY_COLORS = {
  /** Insertion indicator, paint brush and selection rectangle. */
  accent: "#4c8dff",
  accentStrong: "#2b6bd4",
  accentFill: "rgba(76, 141, 255, 0.15)",
  focusRing: "#82b4ff",
  erase: "#ff5252",
  positivePoint: "#00c853",
  negativePoint: "#ff1744",
  draftVertex: "#00bfa5",
  /** A mask or polygon whose class has no colour. */
  unclassified: "#00897b",
  previewStroke: "#55b8de",
} as const;

type InstanceStyle = { classId: string; color: string; sharedClass: boolean };
type Catalog = Pick<SegmentationDocument, "classes" | "instances">;
const stylesByInstances = new WeakMap<
  Catalog["instances"],
  {
    classes: Catalog["classes"];
    styles: ReadonlyMap<string, InstanceStyle>;
  }
>();

// Keep the first instance unchanged. Alternate shades and tints, starting in the
// direction with more contrast. Mixing with black or white preserves the hue.
const STEPS = [0, 0.45, -0.32, 0.25, -0.52, 0.6] as const;
function shade(color: string, index: number): string {
  const step = STEPS[index % STEPS.length]!;
  if (step === 0 || !/^#?[0-9a-f]{6}$/i.test(color)) {
    return color;
  }
  const rgb = parseInt(color.replace(/^#/, ""), 16);
  const r = rgb >> 16;
  const g = (rgb >> 8) & 255;
  const b = rgb & 255;
  const bright = 0.299 * r + 0.587 * g + 0.114 * b >= 128;
  const darken = step > 0 ? bright : !bright;
  const target = darken ? 0 : 255;
  return (
    "#" +
    [r, g, b]
      .map((value) =>
        Math.round(value + (target - value) * Math.abs(step))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}

/** Use catalog order, never the subset visible on a frame or camera. */
export function instanceStyles({
  classes,
  instances,
}: Catalog): ReadonlyMap<string, InstanceStyle> {
  const cached = stylesByInstances.get(instances);
  if (cached?.classes === classes) {
    return cached.styles;
  }
  const colors = new Map(classes.map((item) => [item.id, item.color]));
  const totals = new Map<string, number>();
  for (const { classId } of instances) {
    totals.set(classId, (totals.get(classId) ?? 0) + 1);
  }
  const positions = new Map<string, number>();
  const styles = new Map<string, InstanceStyle>();
  for (const { id, classId } of instances) {
    const index = positions.get(classId) ?? 0;
    positions.set(classId, index + 1);
    styles.set(id, {
      classId,
      color: shade(colors.get(classId) ?? OVERLAY_COLORS.unclassified, index),
      sharedClass: totals.get(classId)! > 1,
    });
  }
  stylesByInstances.set(instances, { classes, styles });
  return styles;
}
