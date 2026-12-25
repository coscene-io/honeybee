// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/**
 * One key press, as a binding names it. Exactly one of `key` and `code` is set:
 *
 * - `key` matches `KeyboardEvent.key`. Letters match case-insensitively, and on a non-Latin layout
 *   (Russian, Greek…) fall back to the physical `Key*` code. Digits and symbols such as `?`, `+` and
 *   `[` ignore Shift, which the symbol itself already implies. Named keys (`ArrowLeft`, `Enter`,
 *   `Escape`, `Delete`, `Home`, `F10`…) and `" "` (Space) match as written.
 * - `code` matches the physical `KeyboardEvent.code`. Use it where the produced character is not
 *   stable: the numpad (NumLock off reports `End`), Option/Alt chords on macOS (Option+1 is `¡`),
 *   and keys bound by position such as `Equal` / `Minus` / `Backquote`.
 *
 * `mod` reads as ⌘ on macOS and Ctrl elsewhere, and matches either key on every platform (as the
 * annotation canvas always has: Ctrl+Z also undoes on a Mac). Modifiers not named must not be
 * held, except Shift for single symbols (above).
 */
export type Chord = {
  key?: string;
  code?: string;
  mod?: boolean;
  alt?: boolean;
  shift?: boolean;
};

export type Platform = "mac" | "other";

export function platformOf(userAgent: string): Platform {
  return /Mac|iPhone|iPad/.test(userAgent) ? "mac" : "other";
}

/** The platform the page runs on, read from the user agent. */
export function currentPlatform(): Platform {
  return platformOf(typeof navigator !== "undefined" ? navigator.userAgent : "");
}

type ChordEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey"
> &
  Partial<Pick<KeyboardEvent, "getModifierState">>;

function isAltGraph(event: ChordEvent): boolean {
  // Windows exposes AltGr as Ctrl+Alt, including on keys used to type punctuation.
  return event.ctrlKey && event.altKey && event.getModifierState?.("AltGraph") === true;
}

const isLetter = (value: string) => /^[a-z]$/i.test(value);
/** A printed symbol or digit, including digits typed with Shift on AZERTY. */
const isSymbol = (value: string) => value.length === 1 && !/^[a-z ]$/i.test(value);

const isLayoutLetter = (key: string) => /^\p{Letter}$/u.test(key) && !isLetter(key);

function keyMatches(chordKey: string, event: ChordEvent): boolean {
  if (isLetter(chordKey)) {
    if (event.key.toLowerCase() === chordKey.toLowerCase()) {
      return true;
    }
    // A non-Latin layout types another letter on the same physical key.
    return isLayoutLetter(event.key) && event.code === `Key${chordKey.toUpperCase()}`;
  }
  return event.key === chordKey;
}

export function chordMatches(chord: Chord, event: ChordEvent): boolean {
  const mod = event.ctrlKey || event.metaKey;
  if (mod !== (chord.mod === true) || event.altKey !== (chord.alt === true) || isAltGraph(event)) {
    return false;
  }
  if (chord.code != undefined) {
    return event.code === chord.code && event.shiftKey === (chord.shift === true);
  }
  if (chord.key == undefined || !keyMatches(chord.key, event)) {
    return false;
  }
  return isSymbol(chord.key) || event.shiftKey === (chord.shift === true);
}

/**
 * Whether a key press belongs to an IME composition (Chinese input), which is never a shortcut.
 * Safari reports the composition's first key with keyCode 229 but without `isComposing`.
 */
export function isImeComposition(event: Pick<KeyboardEvent, "isComposing" | "keyCode">): boolean {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only signal Safari gives.
  return event.isComposing || event.keyCode === 229;
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "Fn"]);

/**
 * The chord a key press records as, for the shortcut editor. Undefined for a lone modifier, an
 * IME composition and dead keys. Numpad keys and Alt chords keep their physical code; letters
 * keep the letter, so the user's layout decides which key that is.
 */
export function chordFromEvent(
  event: ChordEvent & Pick<KeyboardEvent, "isComposing" | "keyCode">,
): Chord | undefined {
  if (
    isImeComposition(event) ||
    isAltGraph(event) ||
    event.key === "" ||
    event.key === "Process" ||
    MODIFIER_KEYS.has(event.key) ||
    event.key === "Dead" ||
    event.key === "Unidentified"
  ) {
    return undefined;
  }
  const mod = event.ctrlKey || event.metaKey;
  const chord: Chord = {
    ...(mod && { mod: true }),
    ...(event.altKey && { alt: true }),
  };
  // A digit recorded on the top row must not steal the corresponding numpad command.
  const topRow = /^Digit[0-9]$/.test(event.code) && event.key === event.code.slice(5);
  if (topRow || event.code.startsWith("Numpad") || event.altKey || event.code === "Backquote") {
    return event.code === ""
      ? undefined
      : { ...chord, code: event.code, ...(event.shiftKey && { shift: true }) };
  }
  // Use the same fallback as keyMatches: a Cyrillic letter on KeyB must conflict with B.
  if (isLayoutLetter(event.key) && /^Key[A-Z]$/.test(event.code)) {
    return {
      ...chord,
      key: event.code.slice(3).toLowerCase(),
      ...(event.shiftKey && { shift: true }),
    };
  }
  if (isLetter(event.key)) {
    return { ...chord, key: event.key.toLowerCase(), ...(event.shiftKey && { shift: true }) };
  }
  if (event.key.length === 1 && event.key !== " ") {
    return { ...chord, key: event.key };
  }
  return { ...chord, key: event.key, ...(event.shiftKey && { shift: true }) };
}

/** No Shift or Alt: the plain form of a key, e.g. ← of ← / Shift + ← / Alt + ←. */
export function isPlainChord(chord: Chord): boolean {
  return chord.shift !== true && chord.alt !== true;
}

/** The label of the platform's primary modifier: ⌘ on macOS, Ctrl elsewhere. */
export function modLabel(platform: Platform = currentPlatform()): string {
  return platform === "mac" ? "⌘" : "Ctrl";
}

/** A canonical string for a chord, equal for chords that match the same key presses. */
export function chordId(chord: Chord): string {
  const target =
    chord.code != undefined
      ? `code:${chord.code}`
      : `key:${isLetter(chord.key ?? "") ? chord.key!.toLowerCase() : (chord.key ?? "")}`;
  const shift = chord.shift === true && !(chord.key != undefined && isSymbol(chord.key));
  return [chord.mod === true && "mod", chord.alt === true && "alt", shift && "shift", target]
    .filter(Boolean)
    .join("+");
}

export function isChord(value: unknown): value is Chord {
  if (typeof value !== "object" || value == undefined) {
    return false;
  }
  const { key, code, mod, alt, shift } = value as Record<string, unknown>;
  const flags = [mod, alt, shift].every(
    (flag) => typeof flag === "undefined" || typeof flag === "boolean",
  );
  return (
    flags &&
    ((typeof key === "string" &&
      key.length > 0 &&
      !MODIFIER_KEYS.has(key) &&
      !["Dead", "Process", "Unidentified"].includes(key) &&
      typeof code === "undefined") ||
      (typeof code === "string" && code.trim().length > 0 && typeof key === "undefined"))
  );
}

const KEY_LABELS: Record<string, string> = {
  " ": "Space",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Escape: "Esc",
  "-": "−",
};

const CODE_LABELS: Record<string, string> = {
  Equal: "=",
  Minus: "−",
  Backquote: "`",
  BracketLeft: "[",
  BracketRight: "]",
  Slash: "/",
  Space: "Space",
};

/** Words of a chord label that depend on the language. */
export type ChordWords = { numpad: (digit: string) => string };

const DEFAULT_WORDS: ChordWords = { numpad: (digit) => `Numpad ${digit}` };

function targetLabel(chord: Chord, words: ChordWords): string {
  if (chord.code != undefined) {
    const { code } = chord;
    const numpad = /^Numpad(\d)$/.exec(code);
    if (numpad) {
      return words.numpad(numpad[1]!);
    }
    return CODE_LABELS[code] ?? code.replace(/^Key(?=[A-Z]$)/, "").replace(/^Digit(?=\d$)/, "");
  }
  const key = chord.key ?? "";
  return KEY_LABELS[key] ?? (isLetter(key) ? key.toUpperCase() : key);
}

/** How a chord reads on this platform: "⌘ + Shift + Z", "Option + 1", "Numpad 1". */
export function formatChord(
  chord: Chord,
  platform: Platform = currentPlatform(),
  words: ChordWords = DEFAULT_WORDS,
): string {
  // Shift+= is how "+" is typed; it reads as "+".
  const plus = chord.code === "Equal" && chord.shift === true;
  const parts = [
    chord.mod === true && modLabel(platform),
    chord.alt === true && (platform === "mac" ? "Option" : "Alt"),
    chord.shift === true && !plus && !(chord.key != undefined && isSymbol(chord.key)) && "Shift",
    plus ? "+" : targetLabel(chord, words),
  ];
  return parts.filter(Boolean).join(" + ");
}
