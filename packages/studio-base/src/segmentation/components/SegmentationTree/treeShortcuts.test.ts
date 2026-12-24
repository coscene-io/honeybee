/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { ownsRowEvent } from "./treeShortcuts";

describe("row event ownership", () => {
  function tree(): {
    row: HTMLElement;
    nested: HTMLElement;
    primary: HTMLElement;
    box: HTMLElement;
  } {
    const row = document.createElement("div");
    row.setAttribute("role", "treeitem");
    const primary = document.createElement("button");
    primary.setAttribute("data-tree-primary", "");
    const box = document.createElement("input");
    const nested = document.createElement("div");
    nested.setAttribute("role", "treeitem");
    row.append(primary, box, nested);
    return { row, nested, primary, box };
  }

  it("accepts the row and its primary button only", () => {
    const { row, nested, primary, box } = tree();
    expect(ownsRowEvent(row, row)).toBe(true);
    expect(ownsRowEvent(primary, row)).toBe(true);
    expect(ownsRowEvent(box, row)).toBe(false);
    expect(ownsRowEvent(nested, row)).toBe(false);
    expect(ownsRowEvent(window, row)).toBe(false);
  });
});
