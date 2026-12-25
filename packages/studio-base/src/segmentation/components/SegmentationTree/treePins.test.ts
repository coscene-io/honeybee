// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { isPinned, pinnedFirst, togglePin } from "./treePins";

describe("tree pins", () => {
  const items = ["A", "B", "C", "D"].map((id) => ({ id }));

  it("puts the latest pin first and restores document order on unpin", () => {
    const pins = togglePin(new Set(["B"]), "C");
    expect(pinnedFirst(items, pins).items.map((item) => item.id)).toEqual(["C", "B", "A", "D"]);
    const remaining = togglePin(pins, "B");
    expect(pinnedFirst(items, remaining).items.map((item) => item.id)).toEqual([
      "C",
      "A",
      "B",
      "D",
    ]);
    expect(pinnedFirst(items, togglePin(remaining, "C")).items).toBe(items);
    expect(items.map((item) => item.id)).toEqual(["A", "B", "C", "D"]);
  });

  it("drops missing ids and reuses the source array when no pins remain", () => {
    const pins = pinnedFirst(items, new Set(["gone", "B"]));
    expect(pins.ids).toEqual(new Set(["B"]));
    expect(pins.items[0]).toBe(items[1]);
    expect(pinnedFirst(items, new Set(["gone"])).items).toBe(items);
  });

  it("distinguishes a class, instance and polygon with the same id", () => {
    const pins = {
      classes: pinnedFirst([{ id: "A", name: "A", color: "" }], new Set()),
      instances: pinnedFirst([{ id: "A", name: "A", classId: "A" }], new Set(["A"])),
    };
    expect(isPinned(pins, { type: "class", id: "A" })).toBe(false);
    expect(isPinned(pins, { type: "instance", id: "A" })).toBe(true);
    expect(isPinned(pins, { type: "polygon", id: "A" })).toBe(false);
  });
});
