// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { TFunction } from "i18next";

import type { PlotConfig } from "./config";
import { buildSettingsTree } from "./settings";

const t = ((key: string) => key) as unknown as TFunction<"plot">;

function makeConfig(overrides: Partial<PlotConfig> = {}): PlotConfig {
  return {
    paths: [
      {
        value: "/topic.value",
        enabled: true,
        timestampMethod: "receiveTime",
      },
    ],
    showLegend: true,
    legendDisplay: "floating",
    showPlotValuesInLegend: false,
    showXAxisLabels: true,
    showYAxisLabels: true,
    isSynced: true,
    xAxisVal: "timestamp",
    sidebarDimension: 240,
    ...overrides,
  };
}

describe("buildSettingsTree Day 3 settings", () => {
  it("shows interpolation only for non-reference paths in timestamp and index modes", () => {
    const tsTree = buildSettingsTree(
      makeConfig({
        xAxisVal: "timestamp",
        paths: [
          { value: "/a.x", enabled: true, timestampMethod: "receiveTime", interpolation: "step" },
          { value: "42", enabled: true, timestampMethod: "receiveTime", interpolation: "step" },
        ],
      }),
      t,
      {},
    );
    expect(tsTree.paths?.children?.["0"]?.fields?.interpolation).toMatchObject({
      input: "select",
      value: "step",
    });
    expect(tsTree.paths?.children?.["1"]?.fields?.interpolation).toBeUndefined();
    // Both normal series and reference lines expose yAxisID selection.
    expect(tsTree.paths?.children?.["0"]?.fields?.yAxisID).toMatchObject({
      input: "select",
      value: "y",
    });
    expect(tsTree.paths?.children?.["1"]?.fields?.yAxisID).toMatchObject({
      input: "select",
      value: "y",
    });

    const indexTree = buildSettingsTree(makeConfig({ xAxisVal: "index" }), t, {});
    expect(indexTree.paths?.children?.["0"]?.fields?.interpolation).toMatchObject({
      value: "linear",
    });

    const customTree = buildSettingsTree(makeConfig({ xAxisVal: "custom" }), t, {});
    expect(customTree.paths?.children?.["0"]?.fields?.interpolation).toBeUndefined();

    const currentCustomTree = buildSettingsTree(makeConfig({ xAxisVal: "currentCustom" }), t, {});
    expect(currentCustomTree.paths?.children?.["0"]?.fields?.interpolation).toBeUndefined();
  });

  it("shows secondary Y-axis settings on demand and validates min/max order", () => {
    const primaryOnly = buildSettingsTree(makeConfig(), t, {});
    expect(primaryOnly.y1Axis).toBeUndefined();

    const withDisabledSecondary = buildSettingsTree(
      makeConfig({
        paths: [
          { value: "/a.x", enabled: true, timestampMethod: "receiveTime" },
          { value: "/b.y", enabled: false, timestampMethod: "receiveTime", yAxisID: "y1" },
        ],
        minY1Value: 10,
        maxY1Value: 5,
        showY1AxisLabels: false,
      }),
      t,
      {},
    );
    expect(withDisabledSecondary.y1Axis).toBeDefined();
    expect(withDisabledSecondary.y1Axis?.fields?.showY1AxisLabels).toMatchObject({
      input: "boolean",
      value: false,
    });
    expect(withDisabledSecondary.y1Axis?.fields?.maxY1Value).toMatchObject({
      input: "number",
      value: 5,
      error: "maxY1Error",
    });

    const withConfiguredY1BoundsOnly = buildSettingsTree(
      makeConfig({ minY1Value: 0, maxY1Value: 100 }),
      t,
      {},
    );
    expect(withConfiguredY1BoundsOnly.y1Axis).toBeDefined();
    expect(withConfiguredY1BoundsOnly.y1Axis?.fields?.maxY1Value?.error).toBeUndefined();
  });

  it("shows XY aspect ratio mode in XY modes and XY sync help in custom accumulated mode", () => {
    const timestampTree = buildSettingsTree(makeConfig({ xAxisVal: "timestamp" }), t, {});
    expect(timestampTree.general?.fields?.aspectRatioMode).toBeUndefined();
    expect(timestampTree.general?.fields?.isSynced?.help).toBeUndefined();

    const customTree = buildSettingsTree(
      makeConfig({ xAxisVal: "custom", aspectRatioMode: "equal" }),
      t,
      {},
    );
    expect(customTree.general?.fields?.aspectRatioMode).toMatchObject({
      input: "select",
      value: "equal",
    });
    expect(customTree.general?.fields?.isSynced?.help).toBe("syncWithOtherPlotsXYHelp");

    const currentCustomTree = buildSettingsTree(makeConfig({ xAxisVal: "currentCustom" }), t, {});
    expect(currentCustomTree.general?.fields?.aspectRatioMode).toMatchObject({
      input: "select",
      value: "independent",
    });
    expect(currentCustomTree.general?.fields?.isSynced?.help).toBeUndefined();
  });
});
