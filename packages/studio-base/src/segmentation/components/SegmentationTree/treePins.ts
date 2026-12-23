// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { SegmentationClass, SegmentationInstance, SegmentationNodeRef } from "../../types";

export type PinnedList<T> = {
  items: readonly T[];
  ids: ReadonlySet<string>;
};

export type TreePins = {
  classes: PinnedList<SegmentationClass>;
  instances: PinnedList<SegmentationInstance>;
};

export function isPinned(pins: TreePins, node: SegmentationNodeRef): boolean {
  return node.type === "class"
    ? pins.classes.ids.has(node.id)
    : node.type === "instance" && pins.instances.ids.has(node.id);
}

/** Set insertion order is pin order, oldest first. */
export function togglePin(ids: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(ids);
  if (!next.delete(id)) {
    next.add(id);
  }
  return next;
}

/** Show newest pins first and discard ids removed by deletion or merge. */
export function pinnedFirst<T extends { id: string }>(
  items: readonly T[],
  ids: ReadonlySet<string>,
): PinnedList<T> {
  if (ids.size === 0) {
    return { items, ids };
  }
  const pinned = new Map<string, T>();
  const rest: T[] = [];
  for (const item of items) {
    if (ids.has(item.id)) {
      pinned.set(item.id, item);
    } else {
      rest.push(item);
    }
  }
  const live = pinned.size === ids.size ? ids : new Set([...ids].filter((id) => pinned.has(id)));
  return {
    items:
      live.size === 0
        ? items
        : [...live]
            .reverse()
            .map((id) => pinned.get(id)!)
            .concat(rest),
    ids: live,
  };
}
