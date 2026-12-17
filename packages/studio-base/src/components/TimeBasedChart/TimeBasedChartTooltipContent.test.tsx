/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { render, screen } from "@testing-library/react";

import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";

import TimeBasedChartTooltipContent from "./TimeBasedChartTooltipContent";

it.each([false, true])("shows the formatted playback time for multiDataset=%s", (multiDataset) => {
  render(
    <ThemeProvider isDark>
      <TimeBasedChartTooltipContent
        content={[{ configIndex: 0, value: 42, timeLabel: "00:00:14.605" }]}
        multiDataset={multiDataset}
      />
    </ThemeProvider>,
  );
  expect(screen.getByText("00:00:14.605")).toBeTruthy();
  expect(screen.getByText("42")).toBeTruthy();
});

it("renders latched values with relative age and highlights the active series row", () => {
  render(
    <ThemeProvider isDark>
      <TimeBasedChartTooltipContent
        content={[
          { configIndex: 0, value: 10.5, timeLabel: "00:00:15.000" },
          {
            configIndex: 1,
            value: 3.25,
            timeLabel: "00:00:15.000",
            latched: true,
            latchedAgeLabel: "400ms ago",
          },
          // Latched duplicate for an exact-hit series should be ignored in favor of the exact hit.
          {
            configIndex: 0,
            value: 9.9,
            timeLabel: "00:00:15.000",
            latched: true,
            latchedAgeLabel: "1s ago",
          },
        ]}
        multiDataset
        highlightedConfigIndex={0}
        colorsByConfigIndex={{ 0: "#4e98e2", 1: "#f5774d" }}
        labelsByConfigIndex={{ 0: "/fast.value", 1: "/slow.value" }}
      />
    </ThemeProvider>,
  );

  const fastLabel = screen.getByText("/fast.value");
  expect(fastLabel.getAttribute("data-highlighted")).toBe("true");
  expect(screen.getByText("10.5")).toBeTruthy();
  expect(screen.queryByText("9.9")).toBeNull();

  const slowValue = screen.getByText("3.25");
  expect(slowValue.getAttribute("data-latched")).toBe("true");
  expect(screen.getByText("(400ms ago)")).toBeTruthy();
});

it("shows latched age for a single-series tooltip", () => {
  render(
    <ThemeProvider isDark>
      <TimeBasedChartTooltipContent
        content={[
          {
            configIndex: 0,
            value: 7.5,
            latched: true,
            latchedAgeLabel: "1.2s ago",
            timeLabel: "00:00:16.200",
          },
        ]}
        multiDataset={false}
      />
    </ThemeProvider>,
  );

  expect(screen.getByText("7.5")).toBeTruthy();
  expect(screen.getByText("(1.2s ago)")).toBeTruthy();
  expect(screen.getByText("00:00:16.200")).toBeTruthy();
});
