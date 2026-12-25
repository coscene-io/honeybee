/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { APP_KEYBINDINGS } from "./appKeybindings";
import { conflictsOf, createKeybindingRegistry, resolveKeybindings } from "./registry";
import { KeybindingPriority, type KeybindingContribution } from "./types";
import { compileWhen } from "./when";
import { SEGMENTATION_KEYBINDINGS } from "../segmentation/keybindings";

const title = { ns: "test", key: "title" };

const FEATURE: KeybindingContribution = {
  commands: [
    {
      id: "tool.paint",
      title,
      category: "test",
      when: "tool",
      priority: KeybindingPriority.tool,
      userEditable: true,
    },
    {
      id: "app.toggle",
      title,
      category: "test",
      when: "!editableFocus",
      priority: KeybindingPriority.global,
    },
    { id: "tool.locked", title, category: "test", when: "tool", priority: KeybindingPriority.tool },
  ],
  bindings: [
    { command: "tool.paint", chord: { key: "b" } },
    { command: "tool.paint", chord: { key: "ArrowUp" }, when: "!vertex" },
    { command: "app.toggle", chord: { key: "b" } },
  ],
};

function keydown(init: KeyboardEventInit, target: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, "target", { value: target });
  return event;
}

describe("keybinding registry", () => {
  it("merges default, organization and user layers; a layer replaces all chords of a command", () => {
    const registry = createKeybindingRegistry();
    registry.contribute("feature", FEATURE);
    registry.store.setState({ org: [{ command: "tool.paint", chords: [{ key: "p" }] }] });
    let bindings = resolveKeybindings(registry.store.getState()).bindings;
    expect(
      bindings.filter((b) => b.command.id === "tool.paint").map((b) => [b.chord, b.source]),
    ).toEqual([[{ key: "p" }, "org"]]);
    registry.setUserOverrides([
      { command: "tool.paint", chords: [{ code: "Numpad1" }] },
      // Not editable, and unknown: ignored.
      { command: "tool.locked", chords: [{ key: "x" }] },
      { command: "missing", chords: [{ key: "y" }] },
    ]);
    bindings = resolveKeybindings(registry.store.getState()).bindings;
    const paint = bindings.filter((b) => b.command.id === "tool.paint");
    expect(paint.map((b) => [b.chord, b.source, b.when.source])).toEqual([
      [{ code: "Numpad1" }, "user", "tool"],
    ]);
    expect(bindings.some((b) => b.command.id === "tool.locked")).toBe(false);
    registry.setUserOverrides([{ command: "tool.paint", chords: [] }]);
    expect(
      resolveKeybindings(registry.store.getState()).bindings.some(
        (b) => b.command.id === "tool.paint",
      ),
    ).toBe(false);
  });

  it("narrows a command's condition per chord, and orders candidates by band then specificity", () => {
    const registry = createKeybindingRegistry();
    registry.contribute("feature", FEATURE);
    const context = new Set(["tool"]);
    registry.registerContext("tool", (key) => context.has(key));
    registry.registerContext("vertex", (key) => context.has(key));
    expect(registry.candidates(keydown({ key: "b" })).map((b) => b.command.id)).toEqual([
      "tool.paint",
      "app.toggle",
    ]);
    expect(registry.candidates(keydown({ key: "ArrowUp" })).map((b) => b.command.id)).toEqual([
      "tool.paint",
    ]);
    context.add("vertex");
    expect(registry.candidates(keydown({ key: "ArrowUp" }))).toEqual([]);
    context.clear();
    expect(registry.candidates(keydown({ key: "b" })).map((b) => b.command.id)).toEqual([
      "app.toggle",
    ]);
    // Typing never matches the app command.
    const input = document.createElement("input");
    expect(registry.candidates(keydown({ key: "b" }, input))).toEqual([]);
  });

  it("serves a key press with the scoped handler containing it, else an unscoped or fallback one", () => {
    const registry = createKeybindingRegistry();
    const a = document.createElement("div");
    const b = document.createElement("div");
    const inA = document.createElement("span");
    a.appendChild(inA);
    const handlerA = { run: jest.fn() };
    const handlerB = { run: jest.fn() };
    registry.registerHandler("plot.zoomXY", handlerA, { scope: () => a });
    const removeB = registry.registerHandler("plot.zoomXY", handlerB, {
      scope: () => b,
      fallback: () => true,
    });
    expect(registry.handlerFor("plot.zoomXY", keydown({ key: "b" }, inA))).toMatchObject({
      run: handlerA.run,
    });
    expect(registry.handlerFor("plot.zoomXY", keydown({ key: "b" }))).toMatchObject({
      run: handlerB.run,
    });
    removeB();
    expect(registry.handlerFor("plot.zoomXY", keydown({ key: "b" }))).toBe("out-of-scope");
    expect(registry.handlerFor("missing", keydown({ key: "b" }))).toBeUndefined();
  });

  it("reports chords that two commands may both take, and whether one wins", () => {
    const { bindings } = resolveKeybindings({
      contributions: { feature: FEATURE },
      org: [],
      user: [],
    });
    const paintB = bindings.find((b) => b.command.id === "tool.paint" && b.chord.key === "b")!;
    expect(conflictsOf(bindings, paintB).map((c) => [c.other.command.id, c.kind])).toEqual([
      ["app.toggle", "wins"],
    ]);
    const sameBand = { ...paintB, command: { ...paintB.command, id: "tool.other" } };
    expect(conflictsOf(bindings, sameBand).map((c) => [c.other.command.id, c.kind])).toEqual([
      ["tool.paint", "blocking"],
      ["app.toggle", "wins"],
    ]);
    const disjoint = { ...sameBand, when: compileWhen("!tool") };
    expect(conflictsOf(bindings, disjoint).map((c) => c.other.command.id)).toEqual(["app.toggle"]);
  });

  it("ships default tables with valid conditions and no unresolved same-band conflicts", () => {
    const { bindings, commands } = resolveKeybindings({
      contributions: { app: APP_KEYBINDINGS, segmentation: SEGMENTATION_KEYBINDINGS },
      org: [],
      user: [],
    });
    const ids = new Set(commands.keys());
    for (const section of resolveKeybindings({
      contributions: { app: APP_KEYBINDINGS, segmentation: SEGMENTATION_KEYBINDINGS },
      org: [],
      user: [],
    }).help) {
      for (const row of section.rows) {
        for (const id of row.commands ?? []) {
          expect(ids).toContain(id);
        }
      }
    }
    const blocking = bindings.flatMap((binding) =>
      conflictsOf(bindings, binding)
        .filter((conflict) => conflict.kind === "blocking")
        .map((conflict) => `${binding.command.id} / ${conflict.other.command.id}`),
    );
    expect(blocking).toEqual([]);
    // The desktop menu owns Mod+, (settings); the page never binds it.
    expect(bindings.some((b) => b.chord.mod === true && b.chord.key === ",")).toBe(false);
  });

  it("preserves a retained chord's narrower when after changing a sibling key", () => {
    const registry = createKeybindingRegistry();
    registry.contribute("feature", FEATURE);
    registry.registerContext("tool", () => true);
    registry.registerContext("vertex", () => true);
    registry.setUserOverrides([
      { command: "tool.paint", chords: [{ key: "ArrowUp" }, { key: "x" }] },
    ]);
    expect(registry.candidates(keydown({ key: "ArrowUp" }))).toEqual([]);
    expect(registry.candidates(keydown({ key: "x" }))).toHaveLength(1);
  });

  it.each([{ metaKey: true }, { ctrlKey: true }])(
    "keeps file, panel and timeline shortcuts with %j",
    (mod) => {
      const registry = createKeybindingRegistry();
      registry.contribute("app", APP_KEYBINDINGS);
      const timeline = document.createElement("div");
      timeline.setAttribute("data-timeline-scrubber", "");
      const winner = (init: KeyboardEventInit) =>
        registry.candidates(keydown({ ...mod, ...init }, timeline))[0]?.command.id;
      expect(winner({ key: "o", code: "KeyO" })).toBe("file.open");
      expect(winner({ key: "O", code: "KeyO", shiftKey: true })).toBe("file.openConnection");
      expect(winner({ key: "ø", code: "KeyO", altKey: true })).toBe("file.openRemote");
      expect(winner({ key: "a", code: "KeyA" })).toBe("panels.selectAll");
      expect(winner({ key: "+", code: "Equal", shiftKey: true })).toBe("timeline.zoomIn");
      expect(winner({ key: "-", code: "Minus" })).toBe("timeline.zoomOut");
      expect(winner({ key: "ArrowRight" })).toBeUndefined();
    },
  );
});
