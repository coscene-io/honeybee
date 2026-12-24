/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { attachKeybindingDispatcher } from "./dispatcher";
import { createKeybindingRegistry } from "./registry";
import { markHandledByLegacy, reportLegacyCommand } from "./shadow";
import { KeybindingPriority, type KeybindingContribution } from "./types";

const title = { ns: "test", key: "title" };

const CONTRIBUTION: KeybindingContribution = {
  commands: [
    {
      id: "canvas.brush",
      title,
      category: "test",
      when: "!editableFocus",
      priority: KeybindingPriority.tool,
    },
    {
      id: "app.sidebar",
      title,
      category: "test",
      when: "!editableFocus",
      priority: KeybindingPriority.global,
    },
    {
      id: "app.legacy",
      title,
      category: "test",
      when: "!editableFocus",
      priority: KeybindingPriority.global,
      legacy: true,
    },
    { id: "canvas.pan", title, category: "test", priority: KeybindingPriority.tool },
  ],
  bindings: [
    { command: "canvas.brush", chord: { key: "[" } },
    { command: "app.sidebar", chord: { key: "[" } },
    { command: "app.legacy", chord: { key: "l" } },
    { command: "canvas.pan", chord: { key: " " } },
  ],
};

function press(
  init: KeyboardEventInit,
  target: EventTarget = document.body,
  type = "keydown",
): KeyboardEvent {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

describe("keybinding dispatcher", () => {
  let detach: () => void;
  const registry = createKeybindingRegistry();
  let shadowLog = false;
  beforeAll(() => {
    registry.contribute("test", CONTRIBUTION);
    detach = attachKeybindingDispatcher(registry, { shadowLog: () => shadowLog });
  });
  afterAll(() => {
    detach();
  });

  it("runs the best candidate once and prevents the default", () => {
    const brush = jest.fn();
    const sidebar = jest.fn();
    const removeBrush = registry.registerHandler("canvas.brush", { run: brush });
    const removeSidebar = registry.registerHandler("canvas.brush", { run: () => false });
    const removeApp = registry.registerHandler("app.sidebar", { run: sidebar });
    press({ key: "[", code: "BracketLeft" });
    expect(brush).not.toHaveBeenCalled();
    // The most recent unscoped handler of canvas.brush passed the key on, so the sidebar ran.
    expect(sidebar).toHaveBeenCalledTimes(1);
    removeSidebar();
    const event = press({ key: "[", code: "BracketLeft" });
    expect(brush).toHaveBeenCalledTimes(1);
    expect(sidebar).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    removeBrush();
    removeApp();
  });

  it("leaves a key to an element that handled it and stopped it, or to a legacy KeyListener", () => {
    const brush = jest.fn();
    const remove = registry.registerHandler("canvas.brush", { run: brush });
    const control = document.createElement("div");
    document.body.appendChild(control);
    control.addEventListener("keydown", (event) => {
      event.stopPropagation();
    });
    press({ key: "[", code: "BracketLeft" }, control);
    expect(brush).not.toHaveBeenCalled();
    control.remove();
    const legacy = (event: KeyboardEvent) => {
      markHandledByLegacy(event);
    };
    document.addEventListener("keydown", legacy);
    press({ key: "[", code: "BracketLeft" });
    document.removeEventListener("keydown", legacy);
    expect(brush).not.toHaveBeenCalled();
    remove();
  });

  it("never runs a shortcut during an IME composition", () => {
    const brush = jest.fn();
    const remove = registry.registerHandler("canvas.brush", { run: brush });
    press({ key: "[", code: "BracketLeft", isComposing: true });
    const composing = new KeyboardEvent("keydown", {
      key: "[",
      code: "BracketLeft",
      bubbles: true,
    });
    Object.defineProperty(composing, "keyCode", { value: 229 });
    document.body.dispatchEvent(composing);
    expect(brush).not.toHaveBeenCalled();
    remove();
  });

  it("calls a hold command's release with the key that started it", () => {
    const up = jest.fn();
    const remove = registry.registerHandler("canvas.pan", { run: () => {}, up });
    press({ key: " ", code: "Space" });
    expect(registry.held.getState().commands).toEqual(["canvas.pan"]);
    press({ key: " ", code: "Space" }, document.body, "keyup");
    press({ key: " ", code: "Space" }, document.body, "keyup");
    expect(up).toHaveBeenCalledTimes(1);
    expect(registry.held.getState().commands).toEqual([]);
    remove();
  });

  it("ends a remapped Command hold when only Meta sends a keyup", () => {
    const up = jest.fn();
    const remove = registry.registerHandler("canvas.pan", { run: () => {}, up });
    const removeAlias = registry.contribute("command-key", {
      commands: [],
      bindings: [{ command: "canvas.pan", chord: { key: "g", mod: true } }],
    });
    press({ key: "g", code: "KeyG", metaKey: true });
    press({ key: "Meta", code: "MetaLeft" }, document.body, "keyup");
    press({ key: "g", code: "KeyG" }, document.body, "keyup");
    expect(up).toHaveBeenCalledTimes(1);
    expect(registry.held.getState().commands).toEqual([]);
    removeAlias();
    remove();
  });

  it("ends every hold when the window loses focus, which sends no key release", () => {
    const up = jest.fn();
    const remove = registry.registerHandler("canvas.pan", { run: () => {}, up });
    press({ key: " ", code: "Space" });
    window.dispatchEvent(new Event("blur"));
    expect(up).toHaveBeenCalledTimes(1);
    expect(registry.held.getState().commands).toEqual([]);
    remove();
  });

  it("leaves legacy commands to their listener and logs a disagreement in shadow mode", () => {
    jest.useFakeTimers();
    shadowLog = true;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const legacy = jest.fn((event: KeyboardEvent) => {
      reportLegacyCommand(event, "app.other");
    });
    document.addEventListener("keydown", legacy);
    const event = press({ key: "l", code: "KeyL" });
    expect(event.defaultPrevented).toBe(false);
    expect(legacy).toHaveBeenCalled();
    jest.runAllTimers();
    expect(warn.mock.calls.flat().join(" ")).toMatch(/registry app\.legacy, legacy app\.other/);
    warn.mockClear();
    document.removeEventListener("keydown", legacy);
    const agreeing = (e: KeyboardEvent) => {
      reportLegacyCommand(e, "app.legacy");
    };
    document.addEventListener("keydown", agreeing);
    press({ key: "l", code: "KeyL" });
    jest.runAllTimers();
    expect(warn).not.toHaveBeenCalled();
    document.removeEventListener("keydown", agreeing);
    shadowLog = false;
    warn.mockRestore();
    jest.useRealTimers();
  });

  it("hands every key to the shortcut recorder while it records", () => {
    const brush = jest.fn();
    const remove = registry.registerHandler("canvas.brush", { run: brush });
    const recorded: string[] = [];
    registry.capture.current = (event) => {
      recorded.push(event.key);
    };
    const event = press({ key: "[", code: "BracketLeft" });
    registry.capture.current = undefined;
    expect(recorded).toEqual(["["]);
    expect(brush).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    remove();
  });

  it("keeps an action held until its last key is released, even inside a stopping control", () => {
    const up = jest.fn();
    const run = jest.fn();
    const remove = registry.registerHandler("canvas.pan", { run, up });
    const removeAlias = registry.contribute("extra-key", {
      commands: [],
      bindings: [{ command: "canvas.pan", chord: { key: "g" } }],
    });
    const control = document.createElement("input");
    document.body.appendChild(control);
    control.addEventListener("keyup", (event) => {
      event.stopPropagation();
    });
    press({ key: " ", code: "Space" });
    press({ key: "g", code: "KeyG" });
    press({ key: "G", code: "KeyG", shiftKey: true, repeat: true }, control);
    expect(run).toHaveBeenCalledTimes(2);
    press({ key: " ", code: "Space" }, control, "keyup");
    expect(up).not.toHaveBeenCalled();
    press({ key: "G", code: "KeyG", shiftKey: true }, control, "keyup");
    expect(up).toHaveBeenCalledTimes(1);
    expect(registry.held.getState().commands).toEqual([]);
    control.remove();
    removeAlias();
    remove();
  });
});
