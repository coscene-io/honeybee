/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, render, screen } from "@testing-library/react";
import EventEmitter from "eventemitter3";
import { createInstance } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";

import { plot as enPlot } from "@foxglove/studio-base/i18n/en/plot";
import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";
import type { SaveConfig } from "@foxglove/studio-base/types/panels";

import type { PlotCoordinator } from "./PlotCoordinator";
import { groupPlotLegendPaths, PlotLegend } from "./PlotLegend";
import type { PlotConfig, PlotLegendDisplay, PlotPath } from "./config";

const mockOpenPanelSettings = jest.fn();
const mockSetSelectedPanelIds = jest.fn();

jest.mock("@foxglove/studio-base/components/PanelContext", () => ({
  usePanelContext: () => ({ id: "plot-panel-1" }),
}));

jest.mock("@foxglove/studio-base/context/CurrentLayoutContext", () => ({
  useSelectedPanels: () => ({ setSelectedPanelIds: mockSetSelectedPanelIds }),
}));

jest.mock("@foxglove/studio-base/context/Workspace/useWorkspaceActions", () => ({
  useWorkspaceActions: () => ({ openPanelSettings: mockOpenPanelSettings }),
}));

function makePath(overrides: Partial<PlotPath> = {}): PlotPath {
  return {
    value: "/topic.data",
    enabled: true,
    timestampMethod: "receiveTime",
    ...overrides,
  };
}

async function createPlotI18n() {
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({
    lng: "en",
    resources: { en: { plot: enPlot } },
    interpolation: { escapeValue: false },
  });
  return i18n;
}

describe("groupPlotLegendPaths", () => {
  it("returns undefined when no configured path targets the secondary Y-axis", () => {
    expect(groupPlotLegendPaths([])).toBeUndefined();
    expect(
      groupPlotLegendPaths([makePath({ value: "/a" }), makePath({ value: "/b", yAxisID: "y" })]),
    ).toBeUndefined();
  });

  it("partitions mixed primary and secondary paths while preserving original config indices", () => {
    const paths = [
      makePath({ value: "/rpm", yAxisID: "y1" }),
      makePath({ value: "/vel" }),
      makePath({ value: "/temp", yAxisID: "y1", enabled: false }),
      makePath({ value: "/accel", yAxisID: "y" }),
    ];

    const groups = groupPlotLegendPaths(paths);
    expect(groups).toEqual([
      {
        yAxisID: "y",
        items: [
          { path: paths[1], index: 1 },
          { path: paths[3], index: 3 },
        ],
      },
      {
        yAxisID: "y1",
        items: [
          { path: paths[0], index: 0 },
          { path: paths[2], index: 2 },
        ],
      },
    ]);
  });

  it("keeps grouping active even when the only secondary path is disabled", () => {
    const paths = [
      makePath({ value: "/vel" }),
      makePath({ value: "/rpm", yAxisID: "y1", enabled: false }),
    ];

    const groups = groupPlotLegendPaths(paths);
    expect(groups?.map((group) => group.yAxisID)).toEqual(["y", "y1"]);
    expect(groups?.[1]?.items).toEqual([{ path: paths[1], index: 1 }]);
  });

  it("omits an empty primary group when all paths are assigned to the secondary Y-axis", () => {
    const paths = [
      makePath({ value: "/rpm", yAxisID: "y1" }),
      makePath({ value: "/torque", yAxisID: "y1" }),
    ];

    const groups = groupPlotLegendPaths(paths);
    expect(groups).toEqual([
      {
        yAxisID: "y1",
        items: [
          { path: paths[0], index: 0 },
          { path: paths[1], index: 1 },
        ],
      },
    ]);
  });
});

describe("PlotLegend dual Y-axis grouping", () => {
  beforeEach(() => {
    mockOpenPanelSettings.mockClear();
    mockSetSelectedPanelIds.mockClear();
  });

  it("renders flat without group headers when all paths use the primary Y-axis", async () => {
    const i18n = await createPlotI18n();
    const paths = [makePath({ value: "/vel" }), makePath({ value: "/accel", yAxisID: "y" })];

    render(
      <I18nextProvider i18n={i18n}>
        <ThemeProvider isDark>
          <PlotLegend
            coordinator={undefined}
            legendDisplay="floating"
            onClickPath={jest.fn()}
            paths={paths}
            saveConfig={jest.fn()}
            showLegend
            sidebarDimension={240}
            showValues={false}
          />
        </ThemeProvider>
      </I18nextProvider>,
    );

    expect(screen.queryByTestId("plot-legend-group-header-y")).toBeNull();
    expect(screen.queryByTestId("plot-legend-group-header-y1")).toBeNull();
    expect(screen.getByTestId("plot-legend-row-0")).toBeDefined();
    expect(screen.getByTestId("plot-legend-row-1")).toBeDefined();
  });

  it("groups rows by Y-axis and preserves original config indices for edit, color, toggle, delete, hover, highlight, and values", async () => {
    const i18n = await createPlotI18n();
    const paths = [
      makePath({ value: "/rpm", label: "RPM", yAxisID: "y1" }),
      makePath({ value: "/vel", label: "Velocity" }),
      makePath({ value: "/temp", label: "Temp", yAxisID: "y1" }),
      makePath({ value: "/accel", label: "Accel", yAxisID: "y" }),
    ];
    const onClickPath = jest.fn();
    const onHoverSeries = jest.fn();
    const saveConfig = jest.fn<void, Parameters<SaveConfig<PlotConfig>>>();

    render(
      <I18nextProvider i18n={i18n}>
        <ThemeProvider isDark>
          <PlotLegend
            coordinator={undefined}
            legendDisplay="left"
            onClickPath={onClickPath}
            onHoverSeries={onHoverSeries}
            paths={paths}
            saveConfig={saveConfig}
            showLegend
            sidebarDimension={240}
            showValues
            hoveredValuesBySeriesIndex={["1500", "2.5", "68", "0.4"]}
            highlightedSeriesIndex={2}
          />
        </ThemeProvider>
      </I18nextProvider>,
    );

    const primaryHeader = screen.getByTestId("plot-legend-group-header-y");
    const secondaryHeader = screen.getByTestId("plot-legend-group-header-y1");
    expect(primaryHeader.textContent).toBe("Primary Y Axis");
    expect(secondaryHeader.textContent).toBe("Secondary Y Axis");

    // Verify visual DOM order: Primary header -> idx 1, idx 3 -> Secondary header -> idx 0, idx 2.
    const legendRoot = screen.getByTestId("plot-legend");
    const orderedTestIds = Array.from(
      legendRoot.querySelectorAll(
        '[data-testid^="plot-legend-group-header-"], [data-testid^="plot-legend-row-"]',
      ),
    ).map((el) => el.getAttribute("data-testid"));

    expect(orderedTestIds).toEqual([
      "plot-legend-group-header-y",
      "plot-legend-row-1",
      "plot-legend-row-3",
      "plot-legend-group-header-y1",
      "plot-legend-row-0",
      "plot-legend-row-2",
    ]);

    // Original index values and highlight stay mapped to the right rows.
    const row0 = screen.getByTestId("plot-legend-row-0");
    const row1 = screen.getByTestId("plot-legend-row-1");
    const row2 = screen.getByTestId("plot-legend-row-2");
    expect(row0.textContent).toContain("RPM");
    expect(row0.textContent).toContain("1500");
    expect(row1.textContent).toContain("Velocity");
    expect(row1.textContent).toContain("2.5");
    expect(row2.getAttribute("data-highlighted")).toBe("true");
    expect(row0.getAttribute("data-highlighted")).toBeNull();

    // Clicking a grouped row passes its original index.
    fireEvent.click(row1);
    expect(onClickPath).toHaveBeenLastCalledWith(1);
    fireEvent.click(row0);
    expect(onClickPath).toHaveBeenLastCalledWith(0);

    // Clicking color swatch passes original index and "color".
    fireEvent.click(screen.getByTestId("plot-legend-color-2"));
    expect(onClickPath).toHaveBeenLastCalledWith(2, "color");

    // Hovering a grouped row notifies with its original index.
    fireEvent.mouseEnter(row0);
    expect(onHoverSeries).toHaveBeenLastCalledWith(0);
    fireEvent.mouseLeave(row0);
    expect(onHoverSeries).toHaveBeenLastCalledWith(undefined);

    // Toggling visibility updates the original index in paths.
    fireEvent.click(screen.getByTestId("plot-legend-visibility-0"));
    expect(saveConfig).toHaveBeenLastCalledWith({
      paths: [{ ...paths[0], enabled: false }, paths[1], paths[2], paths[3]],
    });

    // Deleting removes the original index from paths.
    fireEvent.click(screen.getByTestId("plot-legend-delete-2"));
    expect(saveConfig).toHaveBeenLastCalledWith({
      paths: [paths[0], paths[1], paths[3]],
    });
  });

  it.each<Exclude<PlotLegendDisplay, "none">>([
    "floating",
    "floating-top-right",
    "floating-bottom-left",
    "floating-bottom-right",
    "left",
    "top",
  ])("renders grouped headers cleanly in %s legend position", async (legendDisplay) => {
    const i18n = await createPlotI18n();
    const paths = [makePath({ value: "/vel" }), makePath({ value: "/rpm", yAxisID: "y1" })];

    render(
      <I18nextProvider i18n={i18n}>
        <ThemeProvider isDark>
          <PlotLegend
            coordinator={undefined}
            legendDisplay={legendDisplay}
            onClickPath={jest.fn()}
            paths={paths}
            saveConfig={jest.fn()}
            showLegend
            sidebarDimension={220}
            showValues
            hoveredValuesBySeriesIndex={["1.2", "3000"]}
          />
        </ThemeProvider>
      </I18nextProvider>,
    );

    expect(screen.getByTestId("plot-legend").getAttribute("data-legend-display")).toBe(
      legendDisplay,
    );
    expect(screen.getByTestId("plot-legend-group-header-y").textContent).toBe("Primary Y Axis");
    expect(screen.getByTestId("plot-legend-group-header-y1").textContent).toBe("Secondary Y Axis");
    expect(screen.getByTestId("plot-legend-row-0").getAttribute("data-yaxis")).toBe("y");
    expect(screen.getByTestId("plot-legend-row-1").getAttribute("data-yaxis")).toBe("y1");
  });

  it("maps coordinator currentValuesChanged values using original config indices when grouped", async () => {
    const i18n = await createPlotI18n();
    const emitter = new EventEmitter();
    const coordinator = {
      on: emitter.on.bind(emitter),
      off: emitter.off.bind(emitter),
    } as unknown as PlotCoordinator;
    const paths = [
      makePath({ value: "/rpm", label: "RPM", yAxisID: "y1" }),
      makePath({ value: "/vel", label: "Velocity", yAxisID: "y" }),
    ];

    render(
      <I18nextProvider i18n={i18n}>
        <ThemeProvider isDark>
          <PlotLegend
            coordinator={coordinator}
            legendDisplay="top"
            onClickPath={jest.fn()}
            paths={paths}
            saveConfig={jest.fn()}
            showLegend
            sidebarDimension={140}
            showValues
          />
        </ThemeProvider>
      </I18nextProvider>,
    );

    act(() => {
      emitter.emit("currentValuesChanged", [4200, 3.75]);
    });

    expect(screen.getByTestId("plot-legend-row-0").textContent).toContain("4200");
    expect(screen.getByTestId("plot-legend-row-1").textContent).toContain("3.75");
  });
});
