// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  parseUserKeybindings,
  serializeUserKeybindings,
  withCommandChords,
} from "./userKeybindings";

describe("user keybindings", () => {
  it("reads the stored layer, dropping only the entries it cannot read", () => {
    const stored = JSON.stringify([
      { command: "segmentation.brush.toggle", chords: [{ code: "Numpad1" }, { key: "t" }] },
      { command: "segmentation.view.fit", chords: [] },
      { command: "", chords: [] },
      { command: "segmentation.brush.paint", chords: [{ key: "b", code: "KeyB" }] },
      { command: "segmentation.brush.erase" },
      // The desktop menu's settings key.
      { command: "segmentation.view.fit", chords: [{ key: ",", mod: true }] },
      "junk",
    ]);
    expect(parseUserKeybindings(stored)).toEqual({
      overrides: [
        { command: "segmentation.brush.toggle", chords: [{ code: "Numpad1" }, { key: "t" }] },
        { command: "segmentation.view.fit", chords: [] },
      ],
      ignored: 5,
    });
  });

  it("treats a missing setting as empty and a broken one as one ignored entry", () => {
    expect(parseUserKeybindings(undefined)).toEqual({ overrides: [], ignored: 0 });
    expect(parseUserKeybindings("")).toEqual({ overrides: [], ignored: 0 });
    expect(parseUserKeybindings("{")).toEqual({ overrides: [], ignored: 1 });
    expect(parseUserKeybindings('{"command":"x"}')).toEqual({ overrides: [], ignored: 1 });
  });

  it("keeps only real changes: the default chords remove the entry", () => {
    const defaults = [{ key: "b" }];
    let layer = withCommandChords([], "segmentation.brush.paint", [{ key: "p" }], defaults);
    expect(layer).toEqual([{ command: "segmentation.brush.paint", chords: [{ key: "p" }] }]);
    layer = withCommandChords(layer, "segmentation.brush.paint", [{ key: "B" }], defaults);
    expect(layer).toEqual([]);
    layer = withCommandChords(layer, "segmentation.brush.paint", [], defaults);
    expect(layer).toEqual([{ command: "segmentation.brush.paint", chords: [] }]);
    layer = withCommandChords(layer, "segmentation.brush.paint", undefined, defaults);
    expect(layer).toEqual([]);
    expect(
      withCommandChords([], "x", [{ key: "a" }, { key: "A" }, { key: "c" }], [])[0]?.chords,
    ).toEqual([{ key: "a" }, { key: "c" }]);
  });

  it("stores nothing for an empty layer", () => {
    expect(serializeUserKeybindings([])).toBeUndefined();
    expect(serializeUserKeybindings([{ command: "x", chords: [] }])).toBe(
      '{"version":1,"overrides":[{"command":"x","chords":[]}]}',
    );
  });

  it("upgrades arrays on write, preserves absent commands and rejects future versions", () => {
    const entry = { command: "missing.feature", chords: [{ key: "a" }] };
    const parsed = parseUserKeybindings(
      JSON.stringify([
        { ...entry, chords: [{ key: "a" }, { key: "A" }] },
        { command: "bad", chords: [{ key: "z", mod: "true" }] },
        { command: "reserved", chords: [{ code: "Comma", mod: true }] },
      ]),
    );
    expect(parsed).toEqual({ overrides: [entry], ignored: 2 });
    const saved = serializeUserKeybindings(parsed.overrides);
    expect(parseUserKeybindings(saved)).toEqual({ overrides: [entry], ignored: 0 });
    expect(parseUserKeybindings({ version: 2, overrides: [entry] })).toMatchObject({
      overrides: [],
      unsupportedVersion: true,
    });
  });
});
