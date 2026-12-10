// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/
//
// This file incorporates work covered by the following copyright and
// permission notice:
//
//   Copyright 2018-2021 Cruise LLC
//
//   This source code is licensed under the Apache License, Version 2.0,
//   found at http://www.apache.org/licenses/LICENSE-2.0
//   You may not use this file except in compliance with the License.

import { Square12Filled } from "@fluentui/react-icons";
import * as _ from "lodash-es";
import { Fragment, PropsWithChildren, useMemo } from "react";
import { makeStyles } from "tss-react/mui";

import { Immutable } from "@foxglove/studio";
import Stack from "@foxglove/studio-base/components/Stack";

export type TimeBasedChartTooltipData = {
  configIndex: number;
  value: number | bigint | boolean | string;
  constantName?: string;
  timeLabel?: string;
  /** True when the displayed value is latched from an earlier sample rather than an exact hit. */
  latched?: boolean;
  /** Concise relative age label for a latched value (e.g. "0.4s"). */
  latchedAgeLabel?: string;
};

type Props = Immutable<{
  colorsByConfigIndex?: Record<string, undefined | string>;
  content: TimeBasedChartTooltipData[];
  labelsByConfigIndex?: Record<string, undefined | string>;
  // Flag indicating the containing chart has multiple datasets
  multiDataset: boolean;
  highlightedConfigIndex?: number;
}>;

const useStyles = makeStyles()((theme) => ({
  root: {
    fontFamily: theme.typography.fontMonospace,
    fontSize: theme.typography.caption.fontSize,
    lineHeight: theme.typography.caption.lineHeight,
    overflowWrap: "break-word",
  },
  grid: {
    columnGap: theme.spacing(0.5),
    rowGap: 1,
    display: "grid",
    gridTemplateColumns: "auto minmax(0px, max-content) minmax(auto, max-content)",
    alignItems: "center",
    fontFamily: theme.typography.fontMonospace,
    fontSize: theme.typography.caption.fontSize,
    lineHeight: theme.typography.caption.lineHeight,
    overflowWrap: "break-word",
  },
  icon: {
    gridColumn: "1",
    height: 12,
    width: 12,
  },
  colorIconReplacement: {
    gridColumn: "1",
  },
  path: {
    opacity: 0.9,
    whiteSpace: "nowrap",
    paddingInline: theme.spacing(0.25),
  },
  value: {
    fontWeight: 600,
    paddingLeft: theme.spacing(2),
    paddingRight: theme.spacing(0.5),
    whiteSpace: "nowrap",
  },
  highlightedCell: {
    backgroundColor: theme.palette.action.selected,
  },
  highlightedPath: {
    opacity: 1,
    fontWeight: 700,
  },
  latched: {
    opacity: 0.65,
  },
  latchedAge: {
    fontWeight: 400,
    fontStyle: "italic",
    opacity: 0.85,
    marginLeft: theme.spacing(0.5),
  },
  overflow: {
    gridColumn: "2/4",
    opacity: theme.palette.action.disabledOpacity,
    fontStyle: "italic",

    ":not(:last-child)": {
      marginBottom: theme.spacing(0.5),
    },
  },
  timeLabel: {
    fontSize: "0.75rem",
    opacity: 0.8,
    marginBottom: theme.spacing(0.25),
  },
  timeLabelGrid: {
    gridColumn: "1/4",
    fontSize: "0.75rem",
    opacity: 0.8,
    marginBottom: theme.spacing(0.25),
  },
}));

function OverflowMessage(): React.JSX.Element {
  const { classes } = useStyles();

  return <div className={classes.overflow}>&lt;multiple values under cursor&gt;</div>;
}

export default function TimeBasedChartTooltipContent(
  props: PropsWithChildren<Props>,
): React.ReactElement {
  const {
    colorsByConfigIndex: colorsByDatasetIndex,
    content,
    highlightedConfigIndex,
    labelsByConfigIndex: labelsByDatasetIndex,
    multiDataset,
  } = props;
  const { classes, cx } = useStyles();

  // Compute whether there are multiple items for the dataset so we can show the user
  // a message informing them about the multiple items.
  //
  // We do not actually show all the items to keep the tooltip size sane.
  const sortedItems = useMemo(() => {
    // for single dataset plots we don't care about grouping by path - there is only one path
    if (!multiDataset) {
      return [];
    }

    const out = new Map<
      number,
      { tooltip: TimeBasedChartTooltipData; hasMultipleValues: boolean }
    >();

    // group items by path; prefer an exact hit over a latched fallback for the same series
    for (const item of content) {
      const datasetIndex = item.configIndex;
      const existing = out.get(datasetIndex);
      if (existing) {
        if (existing.tooltip.latched === true && item.latched !== true) {
          existing.tooltip = item;
        } else if (item.latched !== true) {
          existing.hasMultipleValues = true;
        }
        continue;
      }

      out.set(datasetIndex, {
        tooltip: item,
        hasMultipleValues: false,
      });
    }

    // Sort by datasetIndex to keep the displayed values in the same order as the settings
    return _.sortBy([...out.entries()], ([, items]) => items.tooltip.configIndex);
  }, [content, multiDataset]);

  // If the chart contains only one dataset, we don't need to render the dataset label - saving space
  //
  // We cannot detect this from the content since content is only what is actively hovered which may
  // not include all datasets
  if (!multiDataset) {
    const tooltip = content[0];
    if (!tooltip) {
      return <></>;
    }

    const value =
      typeof tooltip.value === "string"
        ? tooltip.value
        : typeof tooltip.value === "bigint"
          ? tooltip.value.toString()
          : JSON.stringify(tooltip.value);

    return (
      <Stack className={classes.root} data-testid="TimeBasedChartTooltipContent">
        <div className={cx({ [classes.latched]: tooltip.latched === true })}>
          {value}
          {tooltip.constantName != undefined ? ` (${tooltip.constantName})` : ""}
          {tooltip.latched === true && tooltip.latchedAgeLabel != undefined && (
            <span className={classes.latchedAge}>({tooltip.latchedAgeLabel})</span>
          )}
        </div>
        {content.length > 1 && <OverflowMessage />}
        {tooltip.timeLabel && <div className={classes.timeLabel}>{tooltip.timeLabel}</div>}
      </Stack>
    );
  }

  return (
    <div className={cx(classes.root, classes.grid)} data-testid="TimeBasedChartTooltipContent">
      {sortedItems.map(([datasetIndex, item], idx) => {
        const color = colorsByDatasetIndex?.[datasetIndex];
        const label = labelsByDatasetIndex?.[datasetIndex];
        const tooltip = item.tooltip;
        const isHighlighted = highlightedConfigIndex === datasetIndex;
        const isLatched = tooltip.latched === true;
        const value =
          typeof tooltip.value === "string"
            ? tooltip.value
            : typeof tooltip.value === "bigint"
              ? tooltip.value.toString()
              : JSON.stringify(tooltip.value);

        return (
          <Fragment key={idx}>
            {color ? (
              <Square12Filled
                className={cx(classes.icon, {
                  [classes.highlightedCell]: isHighlighted,
                  [classes.latched]: isLatched,
                })}
                primaryFill={color}
              />
            ) : (
              <span
                className={cx(classes.colorIconReplacement, {
                  [classes.highlightedCell]: isHighlighted,
                })}
              />
            )}
            <div
              className={cx(classes.path, {
                [classes.highlightedCell]: isHighlighted,
                [classes.highlightedPath]: isHighlighted,
                [classes.latched]: isLatched,
              })}
              data-highlighted={isHighlighted ? "true" : undefined}
            >
              {label ?? ""}
            </div>
            <div
              className={cx(classes.value, {
                [classes.highlightedCell]: isHighlighted,
                [classes.latched]: isLatched,
              })}
              data-latched={isLatched ? "true" : undefined}
            >
              {value}
              {tooltip.constantName != undefined ? ` (${tooltip.constantName})` : ""}
              {isLatched && tooltip.latchedAgeLabel != undefined && (
                <span className={classes.latchedAge}>({tooltip.latchedAgeLabel})</span>
              )}
            </div>
            {item.hasMultipleValues && <OverflowMessage />}
            {tooltip.timeLabel && idx === sortedItems.length - 1 && (
              <>
                <div className={classes.timeLabelGrid}>{tooltip.timeLabel}</div>
              </>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
