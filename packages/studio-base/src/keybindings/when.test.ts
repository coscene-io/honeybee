// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { andWhen, compileWhen, mayOverlap } from "./when";

const lookup = (keys: string[]) => (key: string) => keys.includes(key);

describe("when conditions", () => {
  it("evaluates !, && and || with && binding tighter, and parentheses", () => {
    const when = compileWhen("a && !b || c");
    expect(when.evaluate(lookup(["a"]))).toBe(true);
    expect(when.evaluate(lookup(["a", "b"]))).toBe(false);
    expect(when.evaluate(lookup(["b", "c"]))).toBe(true);
    const grouped = compileWhen("segmentation.brush && (segmentation.canvas || focus.body)");
    expect(grouped.evaluate(lookup(["segmentation.brush", "focus.body"]))).toBe(true);
    expect(grouped.evaluate(lookup(["focus.body"]))).toBe(false);
    expect(grouped.keys).toEqual(["segmentation.brush", "segmentation.canvas", "focus.body"]);
  });

  it("treats an empty condition as always true, and unknown keys as false", () => {
    expect(compileWhen(undefined).evaluate(lookup([]))).toBe(true);
    expect(compileWhen("  ").evaluate(lookup([]))).toBe(true);
    expect(compileWhen("unknown").evaluate(lookup([]))).toBe(false);
  });

  it("rejects malformed conditions", () => {
    for (const source of ["a &&", "(a", "a b", "a & b", "!", ")"]) {
      expect(() => compileWhen(source)).toThrow();
    }
  });

  it("knows conditions that can never hold together", () => {
    const brush = compileWhen("segmentation.brush && !editableFocus");
    expect(mayOverlap(brush, compileWhen("!segmentation.brush"))).toBe(false);
    expect(mayOverlap(brush, compileWhen("timeline.scrubber"))).toBe(true);
    // Only top-level requirements count; an || inside could go either way.
    expect(mayOverlap(compileWhen("a || b"), compileWhen("!a"))).toBe(true);
  });

  it("joins conditions", () => {
    expect(andWhen("a || b", undefined, "c")).toBe("(a || b) && (c)");
    expect(andWhen(undefined, "c")).toBe("c");
    expect(andWhen()).toBe("");
  });
});
