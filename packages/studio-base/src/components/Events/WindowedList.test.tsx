/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { createPortal } from "react-dom";

import { WindowedList } from "./WindowedList";

function StatefulRow({ name }: { name: string }): React.JSX.Element {
  const [value, setValue] = useState(0);
  return (
    <button
      onClick={() => {
        setValue(value + 1);
      }}
    >
      {name}:{value}
    </button>
  );
}

it.each([false, true])(
  "keeps visible controls hit-testable during scrolling and refreshes, horizontal=%s",
  (horizontal) => {
    // Keep react-window's scroll debounce pending throughout the assertions.
    jest.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    const items = Array.from({ length: 100 }, (_, index) => ({
      key: `row-${index}`,
      estimatedSize: 100,
      content: <StatefulRow name={`row-${index}`} />,
    }));
    const { container, rerender } = render(<WindowedList items={items} horizontal={horizontal} />);
    const retainedButton = screen.getByText("row-0:0");
    fireEvent.pointerDown(retainedButton);
    const viewport = container.firstElementChild!.firstElementChild as HTMLElement;
    Object.defineProperties(viewport, {
      clientHeight: { value: 600 },
      scrollHeight: { value: 10000 },
      clientWidth: { value: 300 },
      scrollWidth: { value: 10000 },
    });
    fireEvent.scroll(viewport, {
      target: horizontal ? { scrollLeft: 5000 } : { scrollTop: 5000 },
    });

    const expectInteractiveRows = () => {
      // fireEvent.click bypasses CSS hit testing; check the inherited pointer-events too.
      expect(getComputedStyle(screen.getByText("row-50:0")).pointerEvents).toBe("auto");
      expect(getComputedStyle(retainedButton).pointerEvents).toBe("none");
      expect(retainedButton.tabIndex).toBe(-1);
    };
    expectInteractiveRows();
    for (let refresh = 0; refresh < 5; refresh++) {
      rerender(<WindowedList items={items.map((item) => ({ ...item }))} horizontal={horizontal} />);
      expectInteractiveRows();
      expect(horizontal ? viewport.scrollLeft : viewport.scrollTop).toBe(5000);
    }

    fireEvent.click(screen.getByText("row-50:0"));
    expect(screen.getByText("row-50:1")).toBeDefined();
  },
);

it("windows rows, locates unmounted IDs and retains the active row's state", () => {
  const items = Array.from({ length: 1000 }, (_, index) => ({
    key: `row-${index}`,
    estimatedSize: 100,
    content: <StatefulRow name={`row-${index}`} />,
  }));
  const { rerender } = render(<WindowedList items={items} />);
  expect(screen.getAllByRole("button").length).toBeLessThan(15);
  fireEvent.pointerDown(screen.getByText("row-0:0"));
  fireEvent.click(screen.getByText("row-0:0"));
  rerender(<WindowedList items={items} scrollRequest={{ key: "row-900" }} />);
  expect(screen.getByText("row-900:0")).toBeDefined();
  expect(screen.getByText("row-0:1")).toBeDefined();
  expect(screen.getAllByRole("button").length).toBeLessThan(16);
  rerender(<WindowedList items={items} scrollRequest={{ key: "row-0" }} />);
  expect(screen.getByText("row-0:1")).toBeDefined();
});

it("windows horizontal cards and removes stale pinned rows when the data changes", () => {
  const items = Array.from({ length: 1000 }, (_, index) => ({
    key: `row-${index}`,
    estimatedSize: 168,
    content: <StatefulRow name={`row-${index}`} />,
  }));
  const { rerender } = render(<WindowedList items={items} horizontal />);
  expect(screen.getAllByRole("button").length).toBeLessThan(10);
  fireEvent.pointerDown(screen.getByText("row-0:0"));
  rerender(<WindowedList items={items.slice(500)} horizontal scrollRequest={{ key: "row-999" }} />);
  expect(screen.queryByText("row-0:0")).toBeNull();
  expect(screen.getByText("row-999:0")).toBeDefined();
});

it("excludes retained controls from Tab and restores their original tabindex when visible", () => {
  const items = Array.from({ length: 1000 }, (_, index) => ({
    key: `row-${index}`,
    estimatedSize: 100,
    content: (
      <div>
        <button>row-{index}</button>
        <a href="#" target="_self" tabIndex={2}>
          link-{index}
        </a>
        <button tabIndex={-1}>excluded-{index}</button>
      </div>
    ),
  }));
  const { rerender } = render(<WindowedList items={items} />);
  const button = screen.getByText("row-0");
  fireEvent.pointerDown(button);
  rerender(<WindowedList items={items} scrollRequest={{ key: "row-900" }} />);
  expect(button.tabIndex).toBe(-1);
  expect(screen.getByText("link-0").tabIndex).toBe(-1);
  rerender(<WindowedList items={items} scrollRequest={{ key: "row-0" }} />);
  expect(button.hasAttribute("tabindex")).toBe(false);
  expect(screen.getByText("link-0").tabIndex).toBe(2);
  expect(screen.getByText("excluded-0").tabIndex).toBe(-1);
});

it("preserves focused controls and reveals a retained row when focus is restored", () => {
  const items = Array.from({ length: 1000 }, (_, index) => ({
    key: `row-${index}`,
    estimatedSize: 100,
    content: <StatefulRow name={`row-${index}`} />,
  }));
  const { rerender } = render(<WindowedList items={items} />);
  const button = screen.getByText("row-0:0");
  act(() => {
    button.focus();
  });
  rerender(<WindowedList items={items} scrollRequest={{ key: "row-900" }} />);
  expect(document.activeElement).toBe(button);
  expect(button.tabIndex).toBe(-1);
  act(() => {
    button.blur();
    button.focus();
  });
  expect(document.activeElement).toBe(button);
  expect(button.tabIndex).toBe(0);
  expect(screen.queryByText("row-900:0")).toBeNull();
});

it("leaves portalled controls usable without revealing their retained row", () => {
  function PortalRow() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button
          onClick={() => {
            setOpen(true);
          }}
        >
          open portal
        </button>
        {open && createPortal(<button>portal control</button>, document.body)}
      </>
    );
  }
  const items = Array.from({ length: 1000 }, (_, index) => ({
    key: `row-${index}`,
    estimatedSize: 100,
    content: index === 0 ? <PortalRow /> : <StatefulRow name={`row-${index}`} />,
  }));
  const { rerender } = render(<WindowedList items={items} />);
  fireEvent.pointerDown(screen.getByText("open portal"));
  fireEvent.click(screen.getByText("open portal"));
  rerender(<WindowedList items={items} scrollRequest={{ key: "row-900" }} />);
  const portal = screen.getByText("portal control");
  act(() => {
    portal.focus();
  });
  expect(portal.tabIndex).toBe(0);
  expect(document.activeElement).toBe(portal);
  expect(screen.getByText("row-900:0")).toBeDefined();
  expect(screen.getByText("open portal").tabIndex).toBe(-1);
});

it("tracks dynamic controls and tabindex changes only while a row is retained", async () => {
  const items = Array.from({ length: 1000 }, (_, index) => ({
    key: `row-${index}`,
    estimatedSize: 100,
    content: <StatefulRow name={`row-${index}`} />,
  }));
  const { rerender, unmount } = render(<WindowedList items={items} />);
  const button = screen.getByText("row-0:0");
  fireEvent.pointerDown(button);
  rerender(<WindowedList items={items} scrollRequest={{ key: "row-900" }} />);
  const dynamic = document.createElement("button");
  await act(async () => {
    button.parentElement!.append(dynamic);
  });
  expect(dynamic.tabIndex).toBe(-1);
  await act(async () => {
    dynamic.tabIndex = 3;
  });
  expect(dynamic.tabIndex).toBe(-1);
  await act(async () => {
    document.body.append(dynamic);
  });
  expect(dynamic.tabIndex).toBe(3);
  dynamic.remove();

  // A pending application write must not be overwritten by layout-effect cleanup.
  button.setAttribute("tabindex", "-1");
  rerender(<WindowedList items={items} scrollRequest={{ key: "row-0" }} />);
  expect(button.tabIndex).toBe(-1);
  await act(async () => {
    button.tabIndex = 4;
  });
  expect(button.tabIndex).toBe(4);
  fireEvent.pointerDown(button);
  rerender(<WindowedList items={items} scrollRequest={{ key: "row-900" }} />);
  unmount();
  expect(button.tabIndex).toBe(4);
});

it("preserves the visible item when estimates change with the display mode", () => {
  const items = Array.from({ length: 1000 }, (_, index) => ({
    key: `row-${index}`,
    estimatedSize: 100,
    content: <StatefulRow name={`row-${index}`} />,
  }));
  const { rerender } = render(<WindowedList items={items} scrollRequest={{ key: "row-800" }} />);
  rerender(<WindowedList items={items} />);
  const visibleBefore = screen.getAllByRole("button").map((button) => button.textContent);
  const compact = items.map((item) => ({ ...item, estimatedSize: 50 }));
  rerender(<WindowedList items={compact} resetKey="compact" />);
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(
    expect.arrayContaining(visibleBefore),
  );
});

it("keeps an automatic target visible when mounted rows are much taller than estimated", () => {
  jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return DOMRect.fromRect({
      width: 300,
      height: this.firstElementChild?.tagName === "BUTTON" ? 1000 : 0,
    });
  });
  const items = Array.from({ length: 1000 }, (_, index) => ({
    key: `row-${index}`,
    estimatedSize: 100,
    content: <StatefulRow name={`row-${index}`} />,
  }));
  const { container } = render(<WindowedList items={items} scrollRequest={{ key: "row-800" }} />);
  const target = screen.getByText("row-800:0").parentElement!.parentElement!;
  const viewport = container.firstElementChild!.firstElementChild as HTMLElement;
  expect(parseFloat(target.style.top)).toBeLessThan(viewport.scrollTop + 600);
  expect(parseFloat(target.style.top) + 1000).toBeGreaterThan(viewport.scrollTop);
  expect(screen.getAllByRole("button").length).toBeLessThan(15);
});

describe("resize delivery", () => {
  let notifications: Map<Element, () => void>;
  let frames: Map<number, FrameRequestCallback>;
  let rectangles: Map<Element, { width: number; height: number }>;
  let rectSpy: jest.SpyInstance<DOMRect, []>;
  const items = Array.from({ length: 20 }, (_, index) => ({
    key: `row-${index}`,
    estimatedSize: 100,
    content: <StatefulRow name={`row-${index}`} />,
  }));

  beforeEach(() => {
    notifications = new Map();
    frames = new Map();
    rectangles = new Map();
    let nextFrame = 0;
    jest.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    jest.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    jest.spyOn(window, "ResizeObserver").mockImplementation((callback) => {
      const observed = new Set<Element>();
      const observer: ResizeObserver = {
        observe(element) {
          observed.add(element);
          notifications.set(element, () => {
            callback([], observer);
          });
        },
        unobserve(element) {
          observed.delete(element);
          notifications.delete(element);
        },
        disconnect() {
          for (const element of observed) {
            notifications.delete(element);
          }
        },
      };
      return observer;
    });
    rectSpy = jest
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const { width = 0, height = 0 } = rectangles.get(this) ?? {};
        return DOMRect.fromRect({ width, height });
      });
  });

  function flushFrame() {
    const callbacks = [...frames.values()];
    frames.clear();
    act(() => {
      callbacks.forEach((callback) => {
        callback(0);
      });
    });
  }

  it("coalesces row resizes outside observer delivery and uses the latest height", () => {
    render(<WindowedList items={items} />);
    const measuredRow = screen.getByText("row-0:0").parentElement!;
    const nextRow = screen.getByText("row-1:0").parentElement!.parentElement!;
    act(() => {
      rectangles.set(measuredRow, { width: 300, height: 140 });
      notifications.get(measuredRow)!();
      rectangles.set(measuredRow, { width: 300, height: 180 });
      notifications.get(measuredRow)!();
    });
    expect(nextRow.style.top).toBe("100px");
    expect(frames.size).toBe(1);
    flushFrame();
    expect(nextRow.style.top).toBe("180px");

    // Focusing/pinning a row must not reconnect unchanged observers.
    const observeCount = jest.mocked(window.ResizeObserver).mock.calls.length;
    fireEvent.pointerDown(screen.getByText("row-0:0"));
    expect(jest.mocked(window.ResizeObserver).mock.calls).toHaveLength(observeCount);
  });

  it("re-measures a row whose content grows under the same key before the next row paints", () => {
    const tall = (name: string, height: number) => ({
      key: "row-0",
      estimatedSize: 180,
      content: <StatefulRow name={`${name}:${height}`} />,
    });
    const first = [tall("event", 130), ...items.slice(1)];
    const { rerender } = render(<WindowedList items={first} />);
    const measuredRow = screen.getByText("event:130:0").parentElement!;
    const nextRow = screen.getByText("row-1:0").parentElement!.parentElement!;
    act(() => {
      rectangles.set(measuredRow, { width: 300, height: 130 });
      notifications.get(measuredRow)!();
    });
    flushFrame();
    expect(nextRow.style.top).toBe("130px");
    const observeCount = jest.mocked(window.ResizeObserver).mock.calls.length;

    // Same key, index and estimate; the new description makes the row taller.
    rectangles.set(measuredRow, { width: 300, height: 260 });
    rerender(<WindowedList items={[tall("event", 260), ...items.slice(1)]} />);
    // Placed in the same commit: no animation frame runs in between.
    expect(nextRow.style.top).toBe("260px");
    expect(jest.mocked(window.ResizeObserver).mock.calls).toHaveLength(observeCount);
  });

  it("leaves rows with a stable measure key to the observer when their content is rebuilt", () => {
    const stable = items.map((item) => ({ ...item, measureKey: "row" }));
    const { rerender } = render(<WindowedList items={stable} />);
    rectSpy.mockClear();
    for (let i = 0; i < 3; i++) {
      rerender(
        <WindowedList
          items={stable.map((item) => ({ ...item, content: <StatefulRow name={item.key} /> }))}
        />,
      );
    }
    expect(rectSpy).not.toHaveBeenCalled();
  });

  it("keeps row observers intact across items array refreshes while still measuring subsequent resizes", () => {
    const { rerender } = render(<WindowedList items={items} />);
    const observeCount = jest.mocked(window.ResizeObserver).mock.calls.length;
    rectSpy.mockClear();

    for (let i = 0; i < 5; i++) {
      rerender(<WindowedList items={items.map((item) => ({ ...item }))} />);
    }
    expect(jest.mocked(window.ResizeObserver).mock.calls).toHaveLength(observeCount);
    expect(rectSpy).not.toHaveBeenCalled();

    const measuredRow = screen.getByText("row-0:0").parentElement!;
    const nextRow = screen.getByText("row-1:0").parentElement!.parentElement!;
    act(() => {
      rectangles.set(measuredRow, { width: 300, height: 175 });
      notifications.get(measuredRow)!();
    });
    flushFrame();
    expect(nextRow.style.top).toBe("175px");
  });

  it("defers container resizes and cancels pending row/container work on unmount", () => {
    const { container, unmount } = render(<WindowedList items={items} />);
    const root = container.firstElementChild!;
    const viewport = root.firstElementChild as HTMLElement;
    const measuredRow = screen.getByText("row-0:0").parentElement!;
    act(() => {
      rectangles.set(root, { width: 420, height: 720 });
      notifications.get(root)!();
      notifications.get(root)!();
    });
    expect(viewport.style.width).toBe("300px");
    expect(frames.size).toBe(1);
    flushFrame();
    expect(viewport.style.width).toBe("420px");
    expect(viewport.style.height).toBe("720px");

    act(() => {
      notifications.get(root)!();
      notifications.get(measuredRow)!();
    });
    expect(frames.size).toBe(2);
    unmount();
    expect(frames.size).toBe(0);
    expect(notifications.size).toBe(0);
  });

  it.each([6, 15])("reserves a %i px native horizontal scrollbar below the cards", (size) => {
    let scrollbarSize = size;
    jest.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      const height = parseFloat(this.style.height);
      return Number.isNaN(height) ? 0 : height;
    });
    jest.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.offsetHeight - (this.style.overflow === "auto" ? scrollbarSize : 0);
    });
    const { container, unmount } = render(<WindowedList items={items} horizontal />);
    const root = container.firstElementChild as HTMLElement;
    const viewport = root.firstElementChild as HTMLElement;
    expect(viewport.clientHeight).toBe(50);
    expect(root.style.height).toBe(`${50 + size}px`);

    // Overlay scrollbars and disappearance of overflow must release the extra space.
    act(() => {
      scrollbarSize = 0;
      notifications.get(viewport)!();
    });
    flushFrame();
    expect(viewport.style.height).toBe("50px");
    expect(root.style.height).toBe("50px");
    act(() => {
      notifications.get(viewport)!();
    });
    unmount();
    expect(frames.size).toBe(0);
    expect(notifications.size).toBe(0);
  });

  it("cancels measurements for rows replaced by a new dataset", () => {
    const { rerender } = render(<WindowedList items={items} />);
    const measuredRow = screen.getByText("row-0:0").parentElement!;
    act(() => {
      rectangles.set(measuredRow, { width: 300, height: 200 });
      notifications.get(measuredRow)!();
    });
    rerender(<WindowedList items={items.slice(10)} />);
    expect(frames.size).toBe(0);
    expect(notifications.has(measuredRow)).toBe(false);
    flushFrame();
    expect(screen.getByText("row-11:0").parentElement!.parentElement!.style.top).toBe("100px");
  });

  it("keeps restored focus visible when a later resize follows an old automatic target", () => {
    const { container, rerender } = render(<WindowedList items={items} />);
    const button = screen.getByText("row-0:0");
    act(() => {
      button.focus();
    });
    rerender(<WindowedList items={items} scrollRequest={{ key: "row-10" }} />);
    act(() => {
      button.blur();
      button.focus();
    });
    const viewport = container.firstElementChild!.firstElementChild as HTMLElement;
    expect(viewport.scrollTop).toBe(0);
    const measuredRow = button.parentElement!;
    act(() => {
      rectangles.set(measuredRow, { width: 300, height: 180 });
      notifications.get(measuredRow)!();
    });
    flushFrame();
    expect(viewport.scrollTop).toBe(0);
    expect(document.activeElement).toBe(button);
    expect(screen.queryByText("row-10:0")).toBeNull();
  });

  it.each(["manual scroll", "cleared target"])(
    "stops measurement-driven automatic positioning after %s",
    (cancellation) => {
      const { container, rerender } = render(
        <WindowedList items={items} scrollRequest={{ key: "row-10" }} />,
      );
      const viewport = container.firstElementChild!.firstElementChild as HTMLElement;
      if (cancellation === "manual scroll") {
        Object.defineProperties(viewport, {
          clientHeight: { value: 600 },
          scrollHeight: { value: 2000 },
        });
        fireEvent.scroll(viewport, { target: { scrollTop: 400 } });
      } else {
        rerender(<WindowedList items={items} />);
      }
      const offset = viewport.scrollTop;
      const measuredRow = screen.getByText(
        cancellation === "manual scroll" ? "row-4:0" : "row-10:0",
      ).parentElement!;
      act(() => {
        rectangles.set(measuredRow, { width: 300, height: 400 });
        notifications.get(measuredRow)!();
      });
      flushFrame();
      expect(viewport.scrollTop).toBe(offset);
    },
  );

  it("reuses the unchanged prefix when adjacent rows resize deep in the list", () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      key: `row-${i}`,
      estimatedSize: 100,
      content: <StatefulRow name={`row-${i}`} />,
    }));
    const estimate = jest.fn(() => 100);
    Object.defineProperty(rows[5]!, "estimatedSize", { get: estimate });
    const { container } = render(<WindowedList items={rows} />);
    const viewport = container.firstElementChild!.firstElementChild as HTMLElement;
    Object.defineProperties(viewport, {
      clientHeight: { value: 600 },
      scrollHeight: { value: 100000 },
    });
    fireEvent.scroll(viewport, { target: { scrollTop: 90000 } });
    for (const i of [900, 901]) {
      const row = screen.getByText(`row-${i}:0`).parentElement!;
      rectangles.set(row, { width: 300, height: 140 });
      notifications.get(row)!();
      flushFrame();
      if (i === 900) {
        estimate.mockClear();
      }
    }
    expect(estimate).not.toHaveBeenCalled();
    expect(screen.getByText("row-902:0").parentElement!.parentElement!.style.top).toBe("90280px");
  });

  it.each([
    [1020, 1020],
    [1100, 1200],
  ])("anchors a resizing row by its previous bottom at offset %i", (offset, expected) => {
    const { container } = render(<WindowedList items={items} />);
    const viewport = container.firstElementChild!.firstElementChild as HTMLElement;
    Object.defineProperties(viewport, {
      clientHeight: { value: 600 },
      scrollHeight: { value: 2000 },
    });
    fireEvent.scroll(viewport, { target: { scrollTop: offset } });
    // Row 10 originally occupies [1000, 1100). Content at its bottom loads later.
    const row = screen.getByText("row-10:0").parentElement!;
    rectangles.set(row, { width: 300, height: 200 });
    notifications.get(row)!();
    flushFrame();
    expect(screen.getByText("row-11:0").parentElement!.parentElement!.style.top).toBe("1200px");
    expect(viewport.scrollTop).toBe(expected);
  });

  it("keeps visible rows anchored when a top overscan row shrinks on remount and grows asynchronously while scrolling up", () => {
    const rowHeights = new Map<string, number>();
    jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const text =
        this.firstElementChild?.tagName === "BUTTON"
          ? this.firstElementChild.textContent
          : undefined;
      if (text != undefined) {
        return DOMRect.fromRect({ width: 300, height: rowHeights.get(text) ?? 100 });
      }
      const { width = 0, height = 0 } = rectangles.get(this) ?? {};
      return DOMRect.fromRect({ width, height });
    });

    const longItems = Array.from({ length: 40 }, (_, index) => ({
      key: `row-${index}`,
      estimatedSize: 100,
      content: <StatefulRow name={`row-${index}`} />,
    }));
    const { container } = render(<WindowedList items={longItems} />);
    const viewport = container.firstElementChild!.firstElementChild as HTMLElement;
    Object.defineProperties(viewport, {
      clientHeight: { value: 600 },
      scrollHeight: { value: 10000 },
    });

    // Measure row-10 at 160px while visible, then scroll down until it unmounts.
    rowHeights.set("row-10:0", 160);
    fireEvent.scroll(viewport, { target: { scrollTop: 1000 } });
    fireEvent.scroll(viewport, { target: { scrollTop: 1500 } });
    expect(screen.queryByText("row-10:0")).toBeNull();

    // Simulate remounting row-10 temporarily shorter (120px) as we scroll upward by 120px.
    const row16 = () => screen.getByText("row-16:0").parentElement!.parentElement!;
    const screenTop = () => parseFloat(row16().style.top) - viewport.scrollTop;
    const beforeUp = screenTop();
    rowHeights.set("row-10:0", 120);
    fireEvent.scroll(viewport, { target: { scrollTop: viewport.scrollTop - 120 } });
    expect(screenTop()).toBe(beforeUp + 120);

    // Now row-10 finishes loading asynchronously and grows back to 160px in rAF.
    const measuredRow10 = screen.getByText("row-10:0").parentElement!;
    act(() => {
      rowHeights.set("row-10:0", 160);
      notifications.get(measuredRow10)!();
    });
    flushFrame();
    expect(screenTop()).toBe(beforeUp + 120);
  });
});

describe("scroll anchoring", () => {
  const items = Array.from({ length: 100 }, (_, index) => ({
    key: `row-${index}`,
    estimatedSize: 100,
    content: <StatefulRow name={`row-${index}`} />,
  }));

  function viewportOf(container: HTMLElement) {
    const viewport = container.firstElementChild!.firstElementChild as HTMLElement;
    Object.defineProperties(viewport, {
      clientHeight: { value: 600 },
      scrollHeight: { value: 10000 },
      clientWidth: { value: 300 },
      scrollWidth: { value: 10000 },
    });
    return viewport;
  }

  it.each([
    [false, "insert", 1100],
    [false, "delete", 900],
    [true, "insert", 1100],
    [true, "delete", 900],
  ] as const)(
    "preserves the visible key and row offset, horizontal=%s, change=%s",
    (horizontal, change, expectedPosition) => {
      const { container, rerender } = render(
        <WindowedList items={items} horizontal={horizontal} />,
        { wrapper: StrictMode },
      );
      const viewport = viewportOf(container);
      fireEvent.scroll(viewport, {
        target: horizontal ? { scrollLeft: 1037 } : { scrollTop: 1037 },
      });
      const next =
        change === "insert"
          ? [{ key: "new", estimatedSize: 100, content: <button>new</button> }, ...items]
          : items.slice(1);
      rerender(<WindowedList items={next} horizontal={horizontal} />);
      const anchor = screen.getByText("row-10:0").parentElement!.parentElement!;
      expect(parseFloat(horizontal ? anchor.style.left : anchor.style.top)).toBe(expectedPosition);
      expect(horizontal ? viewport.scrollLeft : viewport.scrollTop).toBe(expectedPosition + 37);
    },
  );

  it.each([false, true])(
    "uses the latest scroll before each update, horizontal=%s",
    (horizontal) => {
      const { container, rerender } = render(
        <WindowedList items={items} horizontal={horizontal} />,
        { wrapper: StrictMode },
      );
      const viewport = viewportOf(container);
      fireEvent.scroll(viewport, {
        target: horizontal ? { scrollLeft: 1037 } : { scrollTop: 1037 },
      });
      rerender(<WindowedList items={items.slice(1)} horizontal={horizontal} />);
      fireEvent.scroll(viewport, {
        target: horizontal ? { scrollLeft: 1961 } : { scrollTop: 1961 },
      });
      rerender(<WindowedList items={items.slice(2)} horizontal={horizontal} />);
      const anchor = screen.getByText("row-20:0").parentElement!.parentElement!;
      expect(parseFloat(horizontal ? anchor.style.left : anchor.style.top)).toBe(1800);
      expect(horizontal ? viewport.scrollLeft : viewport.scrollTop).toBe(1861);
    },
  );

  it.each([false, true])(
    "uses the previous index if the anchor was deleted, horizontal=%s",
    (horizontal) => {
      const { container, rerender } = render(
        <WindowedList items={items} horizontal={horizontal} />,
      );
      const viewport = viewportOf(container);
      fireEvent.scroll(viewport, {
        target: horizontal ? { scrollLeft: 1037 } : { scrollTop: 1037 },
      });
      rerender(
        <WindowedList
          items={items.filter((item) => item.key !== "row-10")}
          horizontal={horizontal}
        />,
      );
      const anchor = screen.getByText("row-11:0").parentElement!.parentElement!;
      expect(parseFloat(horizontal ? anchor.style.left : anchor.style.top)).toBe(1000);
      expect(horizontal ? viewport.scrollLeft : viewport.scrollTop).toBe(1037);
    },
  );

  it.each(["insert", "delete"])(
    "preserves the row offset when rows measure during %s",
    (change) => {
      const heights = new Map<string, number>([["row-8:0", 140]]);
      jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
      ) {
        const text =
          this.firstElementChild?.tagName === "BUTTON"
            ? this.firstElementChild.textContent
            : undefined;
        return DOMRect.fromRect({
          width: 300,
          height: text == undefined ? 0 : (heights.get(text) ?? 100),
        });
      });
      const { container, rerender } = render(<WindowedList items={items} />);
      const viewport = viewportOf(container);
      fireEvent.scroll(viewport, { target: { scrollTop: 1077 } });
      expect(screen.getByText("row-10:0").parentElement!.parentElement!.style.top).toBe("1040px");
      heights.set("row-9:0", 180);
      const next =
        change === "insert"
          ? [{ key: "new", estimatedSize: 100, content: <button>new</button> }, ...items]
          : items.slice(1);
      rerender(<WindowedList items={next} />);
      const expectedPosition = change === "insert" ? 1220 : 1020;
      expect(screen.getByText("row-10:0").parentElement!.parentElement!.style.top).toBe(
        `${expectedPosition}px`,
      );
      expect(viewport.scrollTop).toBe(expectedPosition + 37);
    },
  );

  it.each([140, 70])(
    "anchors visible rows without snapping backward when scrolling upward into unmeasured rows (height=%ipx)",
    (actualHeight) => {
      const heights = new Map<string, number>();
      // Leave initially mounted rows (0..8) at 100px so jumping to 3000 lands on row-30
      // while rows 10..27 above remain unmeasured with a height different from the estimate.
      // Row 28 is partially visible after the first upward step; keep its own height stable
      // so only offscreen resizes can affect the screen position of row 30.
      for (let i = 10; i < 28; i++) {
        heights.set(`row-${i}:0`, actualHeight);
      }
      jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
      ) {
        const text =
          this.firstElementChild?.tagName === "BUTTON"
            ? this.firstElementChild.textContent
            : undefined;
        return DOMRect.fromRect({
          width: 300,
          height: text == undefined ? 0 : (heights.get(text) ?? 100),
        });
      });
      const { container } = render(<WindowedList items={items} />);
      const viewport = viewportOf(container);
      expect(viewport.style.overflowAnchor).toBe("none");

      // Jump directly to row 30 so rows 10..27 above remain unmeasured.
      fireEvent.scroll(viewport, { target: { scrollTop: 3000 } });
      const row30 = () => screen.getByText("row-30:0").parentElement!.parentElement!;
      const screenTop = () => parseFloat(row30().style.top) - viewport.scrollTop;

      const beforeStep1 = screenTop();
      fireEvent.scroll(viewport, { target: { scrollTop: viewport.scrollTop - 120 } });
      expect(screenTop()).toBe(beforeStep1 + 120);

      const beforeStep2 = screenTop();
      fireEvent.scroll(viewport, { target: { scrollTop: viewport.scrollTop - 120 } });
      expect(screenTop()).toBe(beforeStep2 + 120);
    },
  );
});

it.each([false, true])(
  "does not replay a canceled scroll request when rows refresh or reorder, horizontal=%s",
  (horizontal) => {
    const items = Array.from({ length: 1000 }, (_, index) => ({
      key: `row-${index}`,
      estimatedSize: 100,
      content: <StatefulRow name={`row-${index}`} />,
    }));
    const scrollRequest = { key: "row-0" };
    const { container, rerender } = render(
      <WindowedList items={items} horizontal={horizontal} scrollRequest={scrollRequest} />,
    );
    const viewport = container.firstElementChild!.firstElementChild as HTMLElement;
    Object.defineProperties(viewport, {
      clientHeight: { value: 600 },
      scrollHeight: { value: 100000 },
      clientWidth: { value: 300 },
      scrollWidth: { value: 100000 },
    });
    fireEvent.scroll(viewport, {
      target: horizontal ? { scrollLeft: 90037 } : { scrollTop: 90037 },
    });
    const refreshed = items.map((item) => ({ ...item }));
    rerender(
      <WindowedList items={refreshed} horizontal={horizontal} scrollRequest={scrollRequest} />,
    );
    expect(horizontal ? viewport.scrollLeft : viewport.scrollTop).toBe(90037);
    expect(screen.queryByText("row-0:0")).toBeNull();
    const reordered = [refreshed[1]!, refreshed[0]!, ...refreshed.slice(2)];
    rerender(
      <WindowedList items={reordered} horizontal={horizontal} scrollRequest={scrollRequest} />,
    );
    expect(horizontal ? viewport.scrollLeft : viewport.scrollTop).toBe(90037);
    expect(screen.queryByText("row-0:0")).toBeNull();
    rerender(
      <WindowedList items={reordered} horizontal={horizontal} scrollRequest={{ key: "row-0" }} />,
    );
    expect(screen.getByText("row-0:0")).toBeTruthy();
  },
);

it("draws sticky rows over the top of the list and leaves their slots empty", () => {
  const estimateOffscreen = jest.fn(() => 100);
  const items = Array.from({ length: 100 }, (_, index) => ({
    key: `row-${index}`,
    estimatedSize: 100,
    content: <button>row-{index}</button>,
  }));
  Object.defineProperty(items[99]!, "estimatedSize", { get: estimateOffscreen });
  const { container } = render(
    <WindowedList
      items={items}
      stickyRows={{
        // The first row of the group of ten that is at the top.
        select: ({ scrollOffset, offsetOf }) => {
          const first = Math.floor(scrollOffset / offsetOf(10)) * 10;
          return scrollOffset > offsetOf(first) ? [first] : [];
        },
      }}
    />,
  );
  expect(screen.getAllByText("row-0")).toHaveLength(1);
  const viewport = container.firstElementChild!.firstElementChild as HTMLElement;
  Object.defineProperties(viewport, {
    clientHeight: { value: 600 },
    scrollHeight: { value: 10000 },
  });
  expect(estimateOffscreen).not.toHaveBeenCalled();
  fireEvent.scroll(viewport, { target: { scrollTop: 150 } });
  expect(estimateOffscreen).not.toHaveBeenCalled();
  // Row 0 is still in the render window, but its content is only in the sticky layer.
  expect(screen.getAllByText("row-0")).toHaveLength(1);
  expect(viewport.contains(screen.getByText("row-0"))).toBe(false);
  fireEvent.scroll(viewport, { target: { scrollTop: 5050 } });
  expect(screen.queryByText("row-0")).toBeNull();
  expect(viewport.contains(screen.getByText("row-50"))).toBe(false);
});
