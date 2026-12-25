// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/**
 * Whether a keyboard/mouse event belongs to this tree row itself (not a nested row) and was
 * raised by the row or its main button rather than by another control such as a checkbox.
 */
export function ownsRowEvent(target: EventTarget, row: Element): boolean {
  if (!(target instanceof Element) || target.closest('[role="treeitem"]') !== row) {
    return false;
  }
  const control = target.closest("button, input, textarea, select");
  return control == undefined || control.hasAttribute("data-tree-primary");
}
