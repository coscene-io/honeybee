// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { isPinned, noPins, orderedByPins, pinnedFirst, pinsForRecord, togglePin } from "./treePins";

const ids = (items: readonly { id: string }[]) => items.map((item) => item.id);
const item = (id: string, classId = "") => ({ id, name: id, classId });

describe("tree pins", () => {
  it("pins the most recent on top and unpins on a second toggle", () => {
    let pins = togglePin(noPins, "r1", "class", "B");
    pins = togglePin(pins, "r1", "class", "C");
    expect(pins.classIds).toEqual(["C", "B"]);
    expect(isPinned(pins, "class", "B")).toBe(true);
    pins = togglePin(pins, "r1", "class", "B");
    expect(pins.classIds).toEqual(["C"]);
    expect(isPinned(pins, "class", "B")).toBe(false);
  });

  it("keeps class and instance pins apart", () => {
    const pins = togglePin(noPins, "r1", "instance", "A");
    expect(isPinned(pins, "class", "A")).toBe(false);
    expect(isPinned(pins, "instance", "A")).toBe(true);
  });

  it("orders pinned first and leaves the others in their original order", () => {
    const list = [item("A"), item("B"), item("C"), item("D")];
    expect(ids(pinnedFirst(list, ["C", "B"]))).toEqual(["C", "B", "A", "D"]);
    expect(pinnedFirst(list, [])).toBe(list);
  });

  it("ignores pins of items that no longer exist", () => {
    const list = [item("A"), item("B")];
    expect(ids(pinnedFirst(list, ["gone", "B"]))).toEqual(["B", "A"]);
    expect(pinnedFirst(list, ["gone"])).toBe(list);
  });

  it("drops pins when the record changes", () => {
    const pins = togglePin(noPins, "r1", "class", "A");
    expect(pinsForRecord(pins, "r1")).toBe(pins);
    expect(pinsForRecord(pins, "r2").classIds).toEqual([]);
    expect(togglePin(pins, "r2", "class", "B").classIds).toEqual(["B"]);
  });

  it("makes a pinned instance follow its class when it moves, and never mutates the document", () => {
    const document = {
      classes: [
        { id: "C1", name: "C1", color: "" },
        { id: "C2", name: "C2", color: "" },
      ],
      instances: [item("a", "C1"), item("b", "C1"), item("c", "C2")],
    };
    const pins = togglePin(togglePin(noPins, "r", "class", "C2"), "r", "instance", "b");
    const ordered = orderedByPins(document, pins);
    expect(ids(ordered.classes)).toEqual(["C2", "C1"]);
    expect(ids(ordered.instances)).toEqual(["b", "a", "c"]);
    // `b` moved to C2: it is still pinned, so it leads C2's list.
    const moved = {
      ...document,
      instances: [item("a", "C1"), item("b", "C2"), item("c", "C2")],
    };
    expect(ids(orderedByPins(moved, pins).instances)).toEqual(["b", "a", "c"]);
    expect(ids(document.classes)).toEqual(["C1", "C2"]);
  });
});
