// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { SegmentationClass, SegmentationDocument, SegmentationInstance } from "../../types";

/**
 * Temporary pins of the tree. They only reorder what the sidebar shows: they live in memory, are
 * never saved, and belong to one record. Ids are listed most recently pinned first.
 */
export type TreePins = {
  recordId: string | undefined;
  classIds: readonly string[];
  instanceIds: readonly string[];
};

export const noPins: TreePins = { recordId: undefined, classIds: [], instanceIds: [] };

/** The pins that apply to the record; pins made on another record are dropped. */
export function pinsForRecord(pins: TreePins, recordId: string | undefined): TreePins {
  return pins.recordId === recordId ? pins : { ...noPins, recordId };
}

export function isPinned(pins: TreePins, type: "class" | "instance", id: string): boolean {
  return (type === "class" ? pins.classIds : pins.instanceIds).includes(id);
}

/** Pins an unpinned node (to the top of the pinned ones) or unpins a pinned one. */
export function togglePin(
  pins: TreePins,
  recordId: string | undefined,
  type: "class" | "instance",
  id: string,
): TreePins {
  const current = pinsForRecord(pins, recordId);
  const key = type === "class" ? "classIds" : "instanceIds";
  const ids = current[key];
  return {
    ...current,
    [key]: ids.includes(id) ? ids.filter((item) => item !== id) : [id, ...ids],
  };
}

/**
 * Pinned items first, the most recently pinned on top, then the rest in their original order.
 * Pinned ids that are no longer in the list (deleted, merged away) are ignored.
 */
export function pinnedFirst<T extends { id: string }>(
  items: readonly T[],
  pinnedIds: readonly string[],
): readonly T[] {
  if (pinnedIds.length === 0) {
    return items;
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  const pinned = pinnedIds.flatMap((id) => {
    const item = byId.get(id);
    return item ? [item] : [];
  });
  if (pinned.length === 0) {
    return items;
  }
  const pinnedSet = new Set(pinned.map((item) => item.id));
  return [...pinned, ...items.filter((item) => !pinnedSet.has(item.id))];
}

/**
 * The classes and the instances of each class in display order. An instance keeps its pin when
 * it moves to another class; only its position in the new class changes.
 */
export function orderedByPins(
  document: Pick<SegmentationDocument, "classes" | "instances">,
  pins: TreePins,
): { classes: readonly SegmentationClass[]; instances: readonly SegmentationInstance[] } {
  return {
    classes: pinnedFirst(document.classes, pins.classIds),
    instances: pinnedFirst(document.instances, pins.instanceIds),
  };
}
