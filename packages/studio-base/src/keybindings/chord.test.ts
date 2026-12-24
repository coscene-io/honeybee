// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { chordFromEvent, chordId, chordMatches, formatChord, isChord, type Chord } from "./chord";

type Press = Partial<
  Pick<KeyboardEvent, "key" | "code" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">
>;

const press = (init: Press) => ({
  key: "",
  code: "",
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...init,
});

describe("chordMatches", () => {
  it("matches letters case-insensitively and needs Shift to match exactly", () => {
    const b: Chord = { key: "b" };
    expect(chordMatches(b, press({ key: "b", code: "KeyB" }))).toBe(true);
    // Caps Lock.
    expect(chordMatches(b, press({ key: "B", code: "KeyB" }))).toBe(true);
    expect(chordMatches(b, press({ key: "B", code: "KeyB", shiftKey: true }))).toBe(false);
    expect(chordMatches({ key: "f", shift: true }, press({ key: "F", shiftKey: true }))).toBe(true);
  });

  it("falls back to the physical key on a non-Latin layout", () => {
    expect(
      chordMatches({ key: "z", mod: true }, press({ key: "я", code: "KeyZ", ctrlKey: true })),
    ).toBe(true);
    expect(chordMatches({ key: "z" }, press({ key: "x", code: "KeyZ" }))).toBe(false);
  });

  it("ignores Shift for symbols, which Shift produces", () => {
    expect(chordMatches({ key: "?" }, press({ key: "?", code: "Slash", shiftKey: true }))).toBe(
      true,
    );
    expect(chordMatches({ key: "+" }, press({ key: "+", code: "Equal", shiftKey: true }))).toBe(
      true,
    );
    expect(chordMatches({ key: "[" }, press({ key: "[", code: "BracketLeft" }))).toBe(true);
  });

  it("matches the numpad by code, with NumLock on or off, and never the top row", () => {
    const numpad: Chord = { code: "Numpad1" };
    expect(chordMatches(numpad, press({ key: "1", code: "Numpad1" }))).toBe(true);
    expect(chordMatches(numpad, press({ key: "End", code: "Numpad1" }))).toBe(true);
    expect(chordMatches(numpad, press({ key: "1", code: "Digit1" }))).toBe(false);
  });

  it("matches Option+1 on macOS by code although the key is ¡", () => {
    const mark: Chord = { code: "Digit1", alt: true };
    expect(chordMatches(mark, press({ key: "¡", code: "Digit1", altKey: true }))).toBe(true);
    expect(chordMatches(mark, press({ key: "1", code: "Digit1" }))).toBe(false);
    expect(
      chordMatches(mark, press({ key: "!", code: "Digit1", altKey: true, shiftKey: true })),
    ).toBe(false);
  });

  it("matches Mod with ⌘ or Ctrl, and a chord without Mod with neither", () => {
    const undo: Chord = { key: "z", mod: true };
    expect(chordMatches(undo, press({ key: "z", metaKey: true }))).toBe(true);
    expect(chordMatches(undo, press({ key: "z", ctrlKey: true }))).toBe(true);
    expect(chordMatches(undo, press({ key: "z" }))).toBe(false);
    expect(chordMatches({ key: "z" }, press({ key: "z", ctrlKey: true }))).toBe(false);
    expect(chordMatches({ key: "z" }, press({ key: "z", metaKey: true }))).toBe(false);
  });
});

describe("chordFromEvent", () => {
  const record = (init: Press & { isComposing?: boolean; keyCode?: number }) =>
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- Safari's IME signal is keyCode 229.
    chordFromEvent({ isComposing: false, keyCode: 0, ...press(init), ...init });

  it("records letters, symbols, numpad and Option chords the way they match", () => {
    expect(record({ key: "B", code: "KeyB", shiftKey: true })).toEqual({ key: "b", shift: true });
    expect(record({ key: "?", code: "Slash", shiftKey: true })).toEqual({ key: "?" });
    expect(record({ key: "End", code: "Numpad1" })).toEqual({ code: "Numpad1" });
    expect(record({ key: "¡", code: "Digit1", altKey: true })).toEqual({
      code: "Digit1",
      alt: true,
    });
    expect(record({ key: "z", code: "KeyZ", metaKey: true })).toEqual({ key: "z", mod: true });
    expect(record({ key: "ArrowUp", code: "ArrowUp", shiftKey: true })).toEqual({
      key: "ArrowUp",
      shift: true,
    });
  });

  it("records nothing for a lone modifier or an IME composition", () => {
    expect(record({ key: "Shift", code: "ShiftLeft", shiftKey: true })).toBeUndefined();
    expect(record({ key: "b", code: "KeyB", isComposing: true })).toBeUndefined();
    expect(record({ key: "Process", code: "KeyB", keyCode: 229 })).toBeUndefined();
  });
});

describe("chord labels and identity", () => {
  it("labels chords for the platform", () => {
    expect(formatChord({ key: "z", mod: true, shift: true }, "mac")).toBe("⌘ + Shift + Z");
    expect(formatChord({ key: "z", mod: true }, "other")).toBe("Ctrl + Z");
    expect(formatChord({ code: "Digit1", alt: true }, "mac")).toBe("Option + 1");
    expect(formatChord({ code: "Numpad1" }, "other", { numpad: (d) => `小键盘 ${d}` })).toBe(
      "小键盘 1",
    );
    expect(formatChord({ key: " " })).toBe("Space");
    expect(formatChord({ key: "ArrowLeft", shift: true })).toBe("Shift + ←");
    expect(formatChord({ code: "Equal", shift: true })).toBe("+");
    expect(formatChord({ key: "?" })).toBe("?");
  });

  it("gives chords that match the same presses the same id", () => {
    expect(chordId({ key: "B" })).toBe(chordId({ key: "b" }));
    expect(chordId({ key: "?", shift: true })).toBe(chordId({ key: "?" }));
    expect(chordId({ key: "b", shift: true })).not.toBe(chordId({ key: "b" }));
    expect(chordId({ code: "Numpad1" })).not.toBe(chordId({ key: "1" }));
  });

  it("validates stored chords", () => {
    expect(isChord({ key: "b" })).toBe(true);
    expect(isChord({ code: "Numpad1", alt: true })).toBe(true);
    expect(isChord({ key: "b", code: "KeyB" })).toBe(false);
    expect(isChord({ key: "" })).toBe(false);
    expect(isChord({ key: "b", shift: "yes" })).toBe(false);
    expect(isChord("b")).toBe(false);
  });

  it("round trips Cyrillic letters, shifted digits and top-row digits without taking the numpad", () => {
    for (const init of [
      { key: "и", code: "KeyB" },
      { key: "И", code: "KeyB", shiftKey: true },
      { key: "0", code: "Digit0", shiftKey: true },
      { key: "1", code: "Digit1" },
    ]) {
      const event = { ...press(init), isComposing: false, keyCode: 0 };
      const chord = chordFromEvent(event)!;
      expect(chordMatches(chord, event)).toBe(true);
      expect(chordMatches(chord, press({ key: "1", code: "Numpad1" }))).toBe(false);
    }
    expect(chordMatches({ key: "0" }, press({ key: "0", shiftKey: true }))).toBe(true);
    expect(chordMatches({ key: "b" }, press({ key: "Dead", code: "KeyB" }))).toBe(false);
    const altGraph = {
      ...press({ key: "ø", code: "KeyO", ctrlKey: true, altKey: true }),
      getModifierState: () => true,
    };
    expect(chordMatches({ mod: true, alt: true, code: "KeyO" }, altGraph)).toBe(false);
    const altGraphPress = { ...altGraph, isComposing: false, keyCode: 0 };
    expect(chordFromEvent(altGraphPress)).toBeUndefined();
  });
});
