// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  createContext,
  forwardRef,
  memo,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { VariableSizeList, type ListChildComponentProps } from "react-window";

export type WindowedItem = {
  key: string;
  estimatedSize: number;
  content: React.ReactNode;
  /**
   * Changes whenever the content may change height under the same key; the row then re-measures
   * in the commit that shows the new content, before paint, so the next row never overlaps it.
   * Omitted, every new `content` counts as a change. Rows whose content is rebuilt on each render
   * without changing height pass something stable and leave real resizes to the observer, which
   * corrects the layout a frame later.
   */
  measureKey?: unknown;
};
export type WindowedScrollRequest = { key: string };
/** Where a vertical list is scrolled to. */
export type WindowedView = {
  startIndex: number;
  scrollOffset: number;
  /** Top of a row: measured sizes where a row has been shown, estimates elsewhere. */
  offsetOf: (index: number) => number;
};
/** Group headers that stay at the top of a vertical list while their group is scrolled. */
export type WindowedStickyRows = {
  /** Indices of the rows to draw over the top of the list, outermost first. */
  select: (view: WindowedView) => readonly number[];
  className?: string;
};
type RowData = {
  items: WindowedItem[];
  horizontal: boolean;
  measure: (index: number, size: number) => void;
  pin: (index: number) => void;
  reveal: (index: number) => void;
  styles: Map<string, React.CSSProperties>;
  /** Rows drawn in the sticky layer instead of their own slot. */
  sticky: readonly number[];
};
const PinnedContext = createContext<{ data: RowData; index: number | undefined } | undefined>(
  undefined,
);
const OuterContext = createContext<((event: React.UIEvent<HTMLDivElement>) => void) | undefined>(
  undefined,
);

function clampedScrollOffset(element: HTMLElement, axis: "horizontal" | "vertical"): number {
  const offset = axis === "horizontal" ? element.scrollLeft : element.scrollTop;
  const maxOffset =
    axis === "horizontal"
      ? element.scrollWidth - element.clientWidth
      : element.scrollHeight - element.clientHeight;
  return maxOffset > 0 ? Math.max(0, Math.min(offset, maxOffset)) : Math.max(0, offset);
}

const Outer = forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(function Outer(
  { onScroll, style, ...props },
  ref,
) {
  const onNativeScroll = useContext(OuterContext);
  return (
    <div
      {...props}
      ref={ref}
      // WindowedList anchors scroll offsets explicitly; browser scroll anchoring can conflict.
      style={{ ...style, overflowAnchor: "none" }}
      onScroll={(event) => {
        onNativeScroll?.(event);
        onScroll?.(event);
      }}
    />
  );
});

/** Layout writes must run outside ResizeObserver's delivery cycle. */
function observeSize(element: HTMLElement, measure: () => void): () => void {
  let frame: number | undefined;
  const observer = new ResizeObserver(() => {
    frame ??= requestAnimationFrame(() => {
      frame = undefined;
      measure();
    });
  });
  observer.observe(element);
  measure();
  return () => {
    observer.disconnect();
    if (frame != undefined) {
      cancelAnimationFrame(frame);
    }
  };
}

/** Preserve programmatic focus restoration (e.g. dialogs), but skip retained controls on Tab. */
function excludeFromTabOrder(element: HTMLElement): () => void {
  const original = new Map<Element, string | ReactNull>();
  const rememberChanges = (records: MutationRecord[]) => {
    for (const record of records) {
      if (record.type === "attributes" && record.attributeName === "tabindex") {
        const target = record.target as Element;
        if (original.has(target)) {
          original.set(target, target.getAttribute("tabindex"));
        }
      }
    }
  };
  const restore = (target: Element, tabIndex: string | ReactNull) => {
    if (tabIndex == undefined) {
      target.removeAttribute("tabindex");
    } else {
      target.setAttribute("tabindex", tabIndex);
    }
  };
  const update = () => {
    // Do not record our own writes as application changes to the original tabindex.
    observer.disconnect();
    for (const [target, tabIndex] of original) {
      if (!element.contains(target)) {
        restore(target, tabIndex);
        original.delete(target);
      }
    }
    const targets = element.querySelectorAll(
      "a[href], area[href], button, input, select, textarea, iframe, object, embed, " +
        "summary, audio[controls], video[controls], [tabindex], [contenteditable]",
    );
    for (const target of targets) {
      if (!original.has(target)) {
        original.set(target, target.getAttribute("tabindex"));
      }
      target.setAttribute("tabindex", "-1");
    }
    observer.observe(element, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["tabindex", "href", "contenteditable", "controls"],
    });
  };
  const observer = new MutationObserver((records) => {
    rememberChanges(records);
    update();
  });
  update();
  return () => {
    rememberChanges(observer.takeRecords());
    observer.disconnect();
    for (const [target, tabIndex] of original) {
      restore(target, tabIndex);
    }
  };
}

const Row = memo(function Row({
  index,
  style,
  data,
  retained = false,
}: ListChildComponentProps<RowData> & { retained?: boolean }) {
  const { horizontal, measure } = data;
  // Keep the observer attached across item refreshes, using the latest committed list.
  const measureRef = useRef(measure);
  useLayoutEffect(() => {
    measureRef.current = measure;
  }, [measure]);
  const item = data.items[index]!;
  const ref = useRef<HTMLDivElement>(ReactNull);
  useLayoutEffect(() => {
    data.styles.set(item.key, style);
  }, [data.styles, item.key, style]);
  useLayoutEffect(() => {
    if (retained && ref.current != undefined) {
      return excludeFromTabOrder(ref.current);
    }
    return;
  }, [retained]);
  const measureNow = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element == undefined || horizontal) {
      return;
    }
    const update = () => {
      const size = element.getBoundingClientRect().height;
      if (size > 0) {
        measureRef.current(index, size);
      }
    };
    measureNow.current = update;
    const stop = observeSize(element, update);
    return () => {
      measureNow.current = undefined;
      stop();
    };
  }, [horizontal, index, item.estimatedSize, item.key]);
  // New content can change the height without a resize the observer reports before paint.
  const measureKey = item.measureKey ?? item.content;
  const measuredKey = useRef(measureKey);
  useLayoutEffect(() => {
    if (measuredKey.current !== measureKey) {
      measuredKey.current = measureKey;
      measureNow.current?.();
    }
  }, [measureKey]);
  return (
    <div
      style={style}
      onPointerDownCapture={() => {
        data.pin(index);
      }}
      onFocusCapture={(event) => {
        data.pin(index);
        // A portal's focus bubbles through React, but must not scroll its hidden anchor.
        if (retained && event.currentTarget.contains(event.target)) {
          data.reveal(index);
        }
      }}
    >
      <div ref={ref} style={data.horizontal ? { height: "100%" } : undefined}>
        {data.sticky.includes(index) ? (
          // Shown in the sticky layer; the empty slot keeps the list's geometry.
          <div style={{ height: style.height }} />
        ) : (
          item.content
        )}
      </div>
    </div>
  );
});

// Keep an active row in the same React parent when it leaves the render window.
// Its key/type remain identical, preserving local state, focus and portalled controls.
const Inner = forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(function Inner(
  { children, style, ...props },
  ref,
) {
  const pinned = useContext(PinnedContext);
  const rows = Array.isArray(children)
    ? (children as React.ReactElement<ListChildComponentProps<RowData>>[])
    : [];
  const index = pinned?.index;
  const item = index == undefined ? undefined : pinned?.data.items[index];
  const extra =
    pinned != undefined &&
    index != undefined &&
    item != undefined &&
    !rows.some((row) => row.props.index === index) ? (
      <Row
        key={item.key}
        data={pinned.data}
        index={index}
        retained
        style={{
          ...(pinned.data.styles.get(item.key) ?? { position: "absolute", top: 0 }),
          opacity: 0,
          pointerEvents: "none",
        }}
      />
    ) : undefined;
  return (
    // react-window disables hit testing while scrolling. Refreshes can keep extending its
    // debounce, so visible moment controls must opt out. Retained rows still disable it individually.
    <div {...props} ref={ref} style={{ ...style, pointerEvents: "auto" }}>
      {extra == undefined ? rows : [...rows, extra]}
    </div>
  );
});

/** The same windowing primitive supports variable-height sidebar rows and fixed-width cards. */
export function WindowedList({
  items,
  horizontal = false,
  scrollRequest,
  resetKey,
  stickyRows,
}: {
  items: WindowedItem[];
  horizontal?: boolean;
  scrollRequest?: WindowedScrollRequest;
  resetKey?: unknown;
  stickyRows?: WindowedStickyRows;
}): React.JSX.Element {
  const root = useRef<HTMLDivElement>(ReactNull);
  const outer = useRef<HTMLDivElement>(ReactNull);
  const list = useRef<VariableSizeList<RowData>>(ReactNull);
  const sizes = useRef(new Map<string, number>());
  // Adjacent measurements share their prefix. A resize only invalidates offsets after that row.
  const offsets = useMemo(() => {
    const tops = [0];
    return {
      of: (index: number) => {
        while (tops.length <= index) {
          const i = tops.length - 1;
          const item = items[i]!;
          tops.push(tops[i]! + (sizes.current.get(item.key) ?? item.estimatedSize));
        }
        return tops[index]!;
      },
      resetAfter(index: number) {
        tops.length = Math.min(tops.length, index + 1);
      },
    };
  }, [items]);
  const styles = useRef(new Map<string, React.CSSProperties>());
  const scrollOffset = useRef(0);
  const pendingScrollOffset = useRef<number | undefined>(undefined);
  const visibleStart = useRef(0);
  // Only a list with sticky rows renders again as it scrolls.
  const [position, setPosition] = useState({ startIndex: 0, scrollOffset: 0 });
  const hasStickyRows = stickyRows != undefined;
  const [, setMeasurementVersion] = useState(0);
  const follow = (change: Partial<{ startIndex: number; scrollOffset: number }>) => {
    if (hasStickyRows) {
      setPosition((old) => {
        const next = { ...old, ...change };
        return next.startIndex === old.startIndex && next.scrollOffset === old.scrollOffset
          ? old
          : next;
      });
    }
  };
  const scrollTarget = useRef(scrollRequest);
  const previousScrollRequest = useRef(scrollRequest);
  const [scrollbarHeight, setScrollbarHeight] = useState(0);
  const horizontalHeight = 50 + scrollbarHeight;
  const [bounds, setBounds] = useState({ width: 300, height: horizontal ? 50 : 600 });
  const [pinnedKey, setPinnedKey] = useState<string | undefined>();
  const indices = useMemo(() => new Map(items.map((item, index) => [item.key, index])), [items]);
  useLayoutEffect(() => {
    const element = outer.current;
    if (!horizontal || element == undefined) {
      return;
    }
    return observeSize(element, () => {
      setScrollbarHeight(Math.max(0, element.offsetHeight - element.clientHeight));
    });
  }, [horizontal]);
  useLayoutEffect(() => {
    const element = root.current;
    if (element == undefined) {
      return;
    }
    const measure = () => {
      const rect = element.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setBounds((old) =>
          old.width === rect.width && old.height === rect.height
            ? old
            : { width: rect.width, height: rect.height },
        );
      }
    };
    return observeSize(element, measure);
  }, []);
  const anchorSnapshot = useRef<{
    anchorIndex: number;
    anchorKey: string | undefined;
    withinRow: number;
    offset: number;
  }>(undefined);
  const previousMeasurement = useRef({ width: bounds.width, resetKey });
  useLayoutEffect(() => {
    const { anchorIndex = 0, anchorKey, withinRow = 0, offset = 0 } = anchorSnapshot.current ?? {};
    const committedStyles = styles.current;
    if (
      previousMeasurement.current.width !== bounds.width ||
      previousMeasurement.current.resetKey !== resetKey
    ) {
      sizes.current.clear();
      offsets.resetAfter(0);
      if (hasStickyRows) {
        setMeasurementVersion((version) => version + 1);
      }
    }
    previousMeasurement.current = { width: bounds.width, resetKey };
    for (const key of sizes.current.keys()) {
      if (!indices.has(key)) {
        sizes.current.delete(key);
      }
    }
    for (const key of styles.current.keys()) {
      if (!indices.has(key)) {
        styles.current.delete(key);
      }
    }
    list.current?.resetAfterIndex(0, false);
    if (anchorKey != undefined && offset > 0) {
      const nextIndex = indices.get(anchorKey) ?? Math.min(anchorIndex, items.length - 1);
      const nextAnchor = items[nextIndex];
      const nextSize =
        nextAnchor == undefined
          ? 1
          : (sizes.current.get(nextAnchor.key) ?? nextAnchor.estimatedSize);
      const nextOffset =
        offsets.of(Math.max(0, nextIndex)) + Math.max(0, Math.min(withinRow, nextSize - 1));
      // New rows measure before react-window reports this requested scroll in its next commit.
      const nextScroll = Math.max(0, nextOffset);
      const prevScroll = scrollOffset.current;
      scrollOffset.current = nextScroll;
      visibleStart.current = nextIndex;
      if (nextScroll !== prevScroll) {
        pendingScrollOffset.current = nextScroll;
        list.current?.scrollTo(nextScroll);
      }
    }
    list.current?.resetAfterIndex(0);
    return () => {
      // Capture the previous commit before child layout effects update styles and measurements.
      // A render-time snapshot can become stale if rendering yields while the user scrolls.
      const anchorIndex = visibleStart.current;
      const anchor = items[anchorIndex];
      const anchorStyle = anchor == undefined ? undefined : committedStyles.get(anchor.key);
      const oldPosition = horizontal ? anchorStyle?.left : anchorStyle?.top;
      const offset = scrollOffset.current;
      const withinRow = typeof oldPosition === "number" ? offset - oldPosition : 0;
      anchorSnapshot.current = { anchorIndex, anchorKey: anchor?.key, withinRow, offset };
    };
  }, [bounds.width, resetKey, indices, items, horizontal, hasStickyRows, offsets]);
  const measure = useCallback(
    (index: number, size: number) => {
      const item = items[index];
      if (item == undefined) {
        return;
      }
      const old = sizes.current.get(item.key) ?? item.estimatedSize;
      if (old === size) {
        return;
      }
      sizes.current.set(item.key, size);
      offsets.resetAfter(index);
      if (hasStickyRows) {
        setMeasurementVersion((version) => version + 1);
      }
      list.current?.resetAfterIndex(index);
      const targetIndex =
        scrollTarget.current == undefined ? undefined : indices.get(scrollTarget.current.key);
      if (targetIndex != undefined) {
        // Newly mounted rows can move a target far beyond its estimated position.
        // Keep aligning while measurements settle, until the user scrolls away.
        pendingScrollOffset.current = undefined;
        list.current?.scrollToItem(targetIndex, "center");
        return;
      }
      const currentOffset =
        pendingScrollOffset.current ??
        (outer.current != undefined
          ? clampedScrollOffset(outer.current, horizontal ? "horizontal" : "vertical")
          : scrollOffset.current);
      if (currentOffset <= 0) {
        return;
      }
      // Child layout effects run before react-window's onScroll/onItemsRendered callbacks,
      // so determine whether this row sits above the viewport from live offsets.
      if (offsets.of(index) + old <= currentOffset) {
        const next = Math.max(0, currentOffset + size - old);
        if (next !== currentOffset) {
          scrollOffset.current = next;
          pendingScrollOffset.current = next;
          list.current?.scrollTo(next);
        }
      }
    },
    [hasStickyRows, horizontal, indices, items, offsets],
  );
  const onNativeScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      const nextOffset = clampedScrollOffset(
        event.currentTarget,
        horizontal ? "horizontal" : "vertical",
      );
      if (nextOffset !== scrollOffset.current) {
        scrollTarget.current = undefined;
      }
      pendingScrollOffset.current = undefined;
      scrollOffset.current = nextOffset;
    },
    [horizontal],
  );
  const pin = useCallback(
    (index: number) => {
      setPinnedKey(items[index]?.key);
    },
    [items],
  );
  const reveal = useCallback((index: number) => {
    // Restoring focus takes precedence over the previous hover/selection scroll request.
    scrollTarget.current = undefined;
    pendingScrollOffset.current = undefined;
    list.current?.scrollToItem(index, "smart");
  }, []);
  const sticky = stickyRows?.select({ ...position, offsetOf: offsets.of }) ?? [];
  // Stable while the same rows are sticky, so scrolling does not re-render every row.
  const stickyKey = sticky.join();
  const data = useMemo<RowData>(
    () => ({
      items,
      horizontal,
      measure,
      pin,
      reveal,
      styles: styles.current,
      sticky: stickyKey === "" ? [] : stickyKey.split(",").map(Number),
    }),
    [items, horizontal, measure, pin, reveal, stickyKey],
  );
  const pinned = useMemo(
    () => ({ data, index: pinnedKey == undefined ? undefined : indices.get(pinnedKey) }),
    [data, indices, pinnedKey],
  );
  useLayoutEffect(() => {
    if (previousScrollRequest.current !== scrollRequest) {
      previousScrollRequest.current = scrollRequest;
      scrollTarget.current = scrollRequest;
    }
    // A content refresh must not restart a request canceled by scrolling or focus restoration.
    const index =
      scrollTarget.current == undefined ? undefined : indices.get(scrollTarget.current.key);
    if (index != undefined) {
      pendingScrollOffset.current = undefined;
      list.current?.scrollToItem(index, horizontal ? "smart" : "center");
    }
  }, [scrollRequest, indices, horizontal]);
  return (
    <div
      ref={root}
      style={{
        flex: "1 1 auto",
        minHeight: 0,
        minWidth: 0,
        width: "100%",
        height: horizontal ? horizontalHeight : "100%",
        position: hasStickyRows ? "relative" : undefined,
      }}
    >
      {sticky.length > 0 && (
        <div
          style={{ position: "absolute", top: 0, left: 0, right: 0, zIndex: 3 }}
          // The layer covers the list: hand the wheel on so it keeps scrolling.
          onWheel={(event) => {
            if (outer.current) {
              outer.current.scrollTop += event.deltaY;
            }
          }}
        >
          {sticky.map((index) => (
            <div key={items[index]!.key} className={stickyRows?.className}>
              {items[index]!.content}
            </div>
          ))}
        </div>
      )}
      <OuterContext.Provider value={onNativeScroll}>
        <PinnedContext.Provider value={pinned}>
          <VariableSizeList<RowData>
            ref={list}
            outerRef={outer}
            outerElementType={Outer}
            innerElementType={Inner}
            layout={horizontal ? "horizontal" : "vertical"}
            width={bounds.width}
            height={horizontal ? horizontalHeight : bounds.height}
            itemCount={items.length}
            itemData={data}
            itemKey={(index) => items[index]!.key}
            itemSize={(index) =>
              sizes.current.get(items[index]!.key) ?? items[index]!.estimatedSize
            }
            overscanCount={3}
            onScroll={(state) => {
              if (pendingScrollOffset.current != undefined) {
                if (
                  state.scrollUpdateWasRequested &&
                  state.scrollOffset === pendingScrollOffset.current
                ) {
                  pendingScrollOffset.current = undefined;
                  const applied =
                    outer.current != undefined
                      ? clampedScrollOffset(outer.current, horizontal ? "horizontal" : "vertical")
                      : state.scrollOffset;
                  scrollOffset.current = applied;
                  follow({ scrollOffset: applied });
                }
                return;
              }
              if (!state.scrollUpdateWasRequested && state.scrollOffset !== scrollOffset.current) {
                scrollTarget.current = undefined;
              }
              const applied =
                state.scrollUpdateWasRequested && outer.current != undefined
                  ? clampedScrollOffset(outer.current, horizontal ? "horizontal" : "vertical")
                  : state.scrollOffset;
              scrollOffset.current = applied;
              follow({ scrollOffset: applied });
            }}
            onItemsRendered={(state) => {
              visibleStart.current = state.visibleStartIndex;
              follow({ startIndex: state.visibleStartIndex });
            }}
          >
            {Row}
          </VariableSizeList>
        </PinnedContext.Provider>
      </OuterContext.Provider>
    </div>
  );
}
