/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { fireEvent, render, screen } from "@testing-library/react";

import {
  KeybindingsProvider,
  useCommandHandlers,
  useHeldCommand,
} from "@foxglove/studio-base/keybindings/KeybindingsContext";
import { createKeybindingRegistry } from "@foxglove/studio-base/keybindings/registry";

import KeyListener from "./KeyListener";
import { inputOwnerProps } from "./inputOwnership";

describe("<KeyListener />", () => {
  it("matches handlers by keyboard code", () => {
    const handler = jest.fn();

    render(<KeyListener global keyDownHandlers={{ KeyO: handler }} />);

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        altKey: true,
        bubbles: true,
        code: "KeyO",
        key: "ø",
      }),
    );

    expect(handler).toHaveBeenCalledTimes(1);
  });

  // Regression: a guard on defaultPrevented / cancelBubble swallowed shortcuts app-wide,
  // because MUI Slider, Menu, Autocomplete and editors prevent or stop key events routinely.
  it.each(["keydown", "keypress", "keyup"])(
    "still handles %s events that controls outside an input owner prevented or stopped",
    (type) => {
      const handler = jest.fn();
      const stop = (event: Event) => {
        event.stopPropagation();
      };
      render(
        <>
          <KeyListener
            global
            keyDownHandlers={{ ArrowRight: handler }}
            keyPressHandlers={{ ArrowRight: handler }}
            keyUpHandlers={{ ArrowRight: handler }}
          />
          <span role="slider" aria-valuenow={0} data-testid="slider" />
        </>,
      );

      const prevented = new KeyboardEvent(type, {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
      });
      prevented.preventDefault();
      fireEvent(screen.getByTestId("slider"), prevented);
      expect(handler).toHaveBeenCalledTimes(1);

      // Another listener on the document itself stopping propagation does not hide the event
      // from listeners registered on the same node.
      document.addEventListener(type, stop);
      try {
        document.dispatchEvent(new KeyboardEvent(type, { key: "ArrowRight", bubbles: true }));
      } finally {
        document.removeEventListener(type, stop);
      }
      expect(handler).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["Backquote", "Escape"])("multicasts %s to every global listener", (key) => {
    const first = jest.fn();
    const second = jest.fn();
    render(
      <>
        <KeyListener global keyDownHandlers={{ [key]: first }} />
        <KeyListener global keyDownHandlers={{ [key]: second }} />
        <div data-testid="ordinary-panel" />
        <div {...inputOwnerProps()} data-testid="owner" />
      </>,
    );
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    fireEvent(screen.getByTestId("ordinary-panel"), event);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);

    fireEvent.keyDown(screen.getByTestId("owner"), { key });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it.each(["keydown", "keypress", "keyup"])(
    "leaves %s events inside an input owner to the owner and its native controls",
    (type) => {
      const handler = jest.fn();
      render(
        <>
          <KeyListener
            global
            keyDownHandlers={{ " ": handler, ArrowRight: handler }}
            keyPressHandlers={{ " ": handler, ArrowRight: handler }}
            keyUpHandlers={{ " ": handler, ArrowRight: handler }}
          />
          <div {...inputOwnerProps()} data-testid="viewport">
            <svg>
              <circle role="button" data-testid="vertex" />
            </svg>
            <button data-testid="retry">Retry</button>
          </div>
          <div data-testid="timeline" />
        </>,
      );

      for (const target of ["viewport", "vertex", "retry"]) {
        for (const key of [" ", "ArrowRight"]) {
          const event = new KeyboardEvent(type, { key, bubbles: true, cancelable: true });
          fireEvent(screen.getByTestId(target), event);
          expect(event.defaultPrevented).toBe(false);
        }
      }
      expect(handler).not.toHaveBeenCalled();

      fireEvent(
        screen.getByTestId("timeline"),
        new KeyboardEvent(type, { key: " ", bubbles: true }),
      );
      expect(handler).toHaveBeenCalledTimes(1);
    },
  );

  it("ignores editable fields and input-owning dialogs", () => {
    const handler = jest.fn();
    render(
      <>
        <KeyListener global keyDownHandlers={{ " ": handler }} />
        <input aria-label="Seek time" />
        <textarea aria-label="Editor" />
        <div role="dialog" {...inputOwnerProps()}>
          <button>Dialog action</button>
        </div>
      </>,
    );

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Seek time" }), { key: " " });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Editor" }), { key: " " });
    fireEvent.keyDown(screen.getByRole("button", { name: "Dialog action" }), { key: " " });

    expect(handler).not.toHaveBeenCalled();
  });

  it("ignores the keys of an IME composition", () => {
    const handler = jest.fn();
    render(<KeyListener global keyDownHandlers={{ b: handler }} />);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "b", isComposing: true }));
    expect(handler).not.toHaveBeenCalled();
  });

  it("keeps local KeyListener handlers inside an input owner available", () => {
    const handler = jest.fn();
    render(
      <div {...inputOwnerProps()} data-testid="viewport">
        <KeyListener keyDownHandlers={{ ArrowRight: handler }} />
      </div>,
    );

    fireEvent.keyDown(screen.getByTestId("viewport"), { key: "ArrowRight" });

    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("Workspace keyboard routing", () => {
  it("does not update panel hold state on frame steps or unrelated holds", () => {
    const registry = createKeybindingRegistry();
    const step = jest.fn();
    const notify = jest.fn();
    const rendered = jest.fn();
    registry.held.subscribe(notify);
    function Panel(): React.JSX.Element {
      useCommandHandlers({
        "playback.stepForward": { run: step },
        "panels.quickActions": { run: () => {}, up: () => {} },
        "plot.zoomY": { run: () => {}, up: () => {} },
      });
      const quickActions = useHeldCommand("panels.quickActions");
      rendered(quickActions);
      return <div />;
    }
    render(
      <KeybindingsProvider registry={registry}>
        <Panel />
      </KeybindingsProvider>,
    );
    const initial = rendered.mock.calls.length;
    for (let i = 0; i < 20; i++) {
      fireEvent.keyDown(document.body, { key: "ArrowRight", code: "ArrowRight", repeat: i > 0 });
    }
    fireEvent.keyUp(document.body, { key: "ArrowRight", code: "ArrowRight" });
    expect(step).toHaveBeenCalledTimes(20);
    expect(notify).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "v", code: "KeyV" });
    fireEvent.keyUp(document.body, { key: "v", code: "KeyV" });
    expect(rendered).toHaveBeenCalledTimes(initial);
    fireEvent.keyDown(document.body, { key: "`", code: "Backquote" });
    expect(rendered).toHaveBeenLastCalledWith(true);
    fireEvent.keyUp(document.body, { key: "~", code: "Backquote", shiftKey: true });
    expect(rendered).toHaveBeenLastCalledWith(false);
  });

  it("lets the frame listener take an arrow once and passes declined arrows to the timeline", () => {
    const registry = createKeybindingRegistry();
    const moment = jest.fn();
    const frame = jest.fn().mockReturnValueOnce(true).mockReturnValue(false);
    registry.registerHandler("moments.selectNext", { run: moment });
    render(
      <KeybindingsProvider registry={registry}>
        <KeyListener global keyDownHandlers={{ ArrowDown: frame }} />
        <div data-timeline-scrubber="" data-testid="scrubber" />
      </KeybindingsProvider>,
    );
    const target = screen.getByTestId("scrubber");
    fireEvent.keyDown(target, { key: "ArrowDown", isComposing: true });
    expect(frame).not.toHaveBeenCalled();
    fireEvent.keyDown(target, { key: "ArrowDown" });
    expect(moment).not.toHaveBeenCalled();
    fireEvent.keyDown(target, { key: "ArrowDown" });
    expect(frame).toHaveBeenCalledTimes(2);
    expect(moment).toHaveBeenCalledTimes(1);
  });

  it("toggles perspective once per press in the focused 3D panel only", () => {
    const registry = createKeybindingRegistry();
    render(
      <KeybindingsProvider registry={registry}>
        <div data-testid="panel">
          <canvas data-testid="scene" />
          <input />
        </div>
        <canvas data-testid="other" />
      </KeybindingsProvider>,
    );
    const toggle = jest.fn();
    const remove = registry.registerHandler(
      "threeDee.togglePerspective",
      { run: toggle },
      {
        scope: () => screen.getByTestId("panel"),
      },
    );
    const scene = screen.getByTestId("scene");
    const key = { key: "3", code: "Digit3" };
    fireEvent.keyDown(screen.getByTestId("other"), key);
    fireEvent.keyDown(screen.getByRole("textbox"), key);
    fireEvent.keyDown(scene, { ...key, ctrlKey: true });
    expect(toggle).not.toHaveBeenCalled();
    fireEvent.keyDown(scene, key);
    fireEvent.keyDown(scene, { ...key, repeat: true });
    expect(toggle).toHaveBeenCalledTimes(1);
    remove();
    fireEvent.keyDown(scene, key);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it("keeps menu, dialog, range, editor and stopped extension keys local", () => {
    const registry = createKeybindingRegistry();
    const action = jest.fn();
    for (const id of [
      "playback.stepForward",
      "playback.togglePlay",
      "moments.create",
      "file.open",
    ]) {
      registry.registerHandler(id, { run: action });
    }
    const { container } = render(
      <KeybindingsProvider registry={registry}>
        <div role="menu">
          <div role="menuitem" data-local />
        </div>
        <div role="dialog">
          <button data-local />
        </div>
        <div className="monaco-editor">
          <div data-local />
        </div>
        <div role="slider" aria-valuenow={5} data-local />
        <div contentEditable suppressContentEditableWarning>
          <span data-local />
        </div>
        <div
          onKeyDown={(event) => {
            event.stopPropagation();
          }}
          data-local
        />
      </KeybindingsProvider>,
    );
    for (const target of container.querySelectorAll("[data-local]")) {
      fireEvent.keyDown(target, { key: "ArrowRight", code: "ArrowRight" });
      fireEvent.keyDown(target, { key: " ", code: "Space" });
      fireEvent.keyDown(target, { key: "¡", code: "Digit1", altKey: true });
      fireEvent.keyDown(target, { key: "o", code: "KeyO", ctrlKey: true });
    }
    expect(action).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    expect(action).toHaveBeenCalledTimes(1);
  });
});
