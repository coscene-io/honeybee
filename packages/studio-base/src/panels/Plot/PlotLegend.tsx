// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Typography } from "@mui/material";
import * as _ from "lodash-es";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import tinycolor from "tinycolor2";
import { makeStyles } from "tss-react/mui";

import { Immutable } from "@foxglove/studio";
import { SaveConfig } from "@foxglove/studio-base/types/panels";

import type { PlotCoordinator } from "./PlotCoordinator";
import { PlotLegendRow, ROW_HEIGHT } from "./PlotLegendRow";
import {
  hasSecondaryYAxisPaths,
  isFloatingLegendDisplay,
  PlotConfig,
  PlotLegendDisplay,
  PlotPath,
  PlotYAxisID,
  resolvePlotPathYAxisID,
} from "./config";
import { DEFAULT_PATH } from "./settings";

const minLegendWidth = 25;
const maxLegendWidth = 800;
const GROUP_HEADER_HEIGHT = 22;

export type PlotLegendGroupItem = {
  path: Immutable<PlotPath>;
  /** Original index in `config.paths`. */
  index: number;
};

export type PlotLegendGroup = {
  yAxisID: PlotYAxisID;
  items: PlotLegendGroupItem[];
};

/**
 * Partition configured paths into Primary (`"y"`) and Secondary (`"y1"`) Y-axis sections when any
 * configured path targets `"y1"`, retaining each path's original index in `config.paths`.
 *
 * Returns `undefined` when no paths target `"y1"`, so single-axis plots render identically to before.
 */
export function groupPlotLegendPaths(
  paths: readonly Immutable<PlotPath>[],
): PlotLegendGroup[] | undefined {
  if (!hasSecondaryYAxisPaths(paths)) {
    return undefined;
  }

  const primaryItems: PlotLegendGroupItem[] = [];
  const secondaryItems: PlotLegendGroupItem[] = [];

  paths.forEach((path, index) => {
    if (resolvePlotPathYAxisID(path) === "y1") {
      secondaryItems.push({ path, index });
    } else {
      primaryItems.push({ path, index });
    }
  });

  const groups: PlotLegendGroup[] = [];
  if (primaryItems.length > 0) {
    groups.push({ yAxisID: "y", items: primaryItems });
  }
  if (secondaryItems.length > 0) {
    groups.push({ yAxisID: "y1", items: secondaryItems });
  }
  return groups;
}

type Props = Immutable<{
  coordinator: PlotCoordinator | undefined;
  legendDisplay: Exclude<PlotLegendDisplay, "none">;
  onClickPath: (index: number, field?: "color") => void;
  paths: PlotPath[];
  saveConfig: SaveConfig<PlotConfig>;
  showLegend: boolean;
  sidebarDimension: number;
  showValues: boolean;
  hoveredValuesBySeriesIndex?: string[];
  highlightedSeriesIndex?: number;
  onHoverSeries?: (index: number | undefined) => void;
}>;

const useStyles = makeStyles<void, "grid">()(
  ({ palette, shadows, shape, spacing }, _params, classes) => ({
    root: {
      display: "flex",
      overflow: "hidden",
    },
    rootFloating: {
      pointerEvents: "none",
      alignItems: "flex-start",
      justifyContent: "flex-start",
      position: "absolute",
      inset: "0 0 0 0",
      height: "100%",
      width: "100%",
      overflow: "hidden",
      zIndex: 1000,
      padding: spacing(1, 1.5, 4, 4.5),

      [`.${classes.grid}`]: {
        pointerEvents: "auto",
        flex: "0 1 auto",
        width: "max-content",
        maxHeight: "100%",
        borderRadius: shape.borderRadius,
        gridTemplateColumns: "auto repeat(2, minmax(max-content, auto)) auto",
        backgroundImage: `linear-gradient(${[
          "0deg",
          tinycolor(palette.background.default).setAlpha(0.2).toHex8String(),
          tinycolor(palette.background.default).setAlpha(0.2).toHex8String(),
        ].join(" ,")})`,
        backgroundColor: tinycolor(palette.background.paper).setAlpha(0.8).toHex8String(),
        backdropFilter: "blur(3px)",
        boxShadow: shadows[3],
      },
    },
    rootFloatingTopRight: {
      alignItems: "flex-start",
      justifyContent: "flex-end",
    },
    rootFloatingBottomLeft: {
      alignItems: "flex-end",
      justifyContent: "flex-start",
    },
    rootFloatingBottomRight: {
      alignItems: "flex-end",
      justifyContent: "flex-end",
    },
    rootLeft: {
      alignItems: "flex-start",
      maxWidth: "80%",

      [`.${classes.grid}`]: {
        overflow: "auto",
        height: "100%",
        alignContent: "flex-start",
      },
    },
    rootTop: {
      flexDirection: "column",
      maxHeight: "80%",
    },
    grid: {
      alignItems: "center",
      display: "grid",
      gridTemplateColumns: "auto repeat(2, minmax(max-content, 1fr)) auto",
      gridAutoRows: ROW_HEIGHT,
      width: "100%",
      columnGap: 1,
      overflow: "auto",
      justifyItems: "flex-start",
    },
    gridGrouped: {
      gridAutoRows: "auto",
      alignContent: "flex-start",
    },
    groupHeader: {
      gridColumn: "1 / -1",
      justifySelf: "stretch",
      display: "flex",
      alignItems: "center",
      height: GROUP_HEADER_HEIGHT,
      paddingInline: spacing(1),
      userSelect: "none",
      borderBottom: `1px solid ${palette.divider}`,
    },
    groupHeaderNotFirst: {
      borderTop: `1px solid ${palette.divider}`,
    },
    groupHeaderLabel: {
      position: "sticky",
      left: spacing(1),
      fontSize: "0.6875rem",
      fontWeight: 600,
      lineHeight: 1,
      letterSpacing: "0.04em",
      textTransform: "uppercase",
      color: palette.text.secondary,
      whiteSpace: "nowrap",
    },
    dragHandle: {
      userSelect: "none",
      border: `0px solid ${palette.action.hover}`,

      "&:hover": {
        borderColor: palette.action.selected,
      },
    },
  }),
);

const emptyPaths: string[] = [];

function PlotLegendComponent(props: Props): React.JSX.Element | ReactNull {
  const {
    coordinator,
    legendDisplay,
    onClickPath,
    paths,
    saveConfig,
    showLegend,
    sidebarDimension,
    showValues,
    hoveredValuesBySeriesIndex,
    highlightedSeriesIndex,
    onHoverSeries,
  } = props;
  const { classes, cx } = useStyles();
  const { t } = useTranslation("plot");
  const isFloating = isFloatingLegendDisplay(legendDisplay);
  const legendGroups = useMemo(() => groupPlotLegendPaths(paths), [paths]);

  const dragStart = useRef({ x: 0, y: 0, sidebarDimension: 0 });

  const handlePointerMove = useCallback(
    (event: React.PointerEvent) => {
      if (isFloating || event.buttons !== 1) {
        return;
      }
      const delta =
        legendDisplay === "left"
          ? event.clientX - dragStart.current.x
          : event.clientY - dragStart.current.y;
      const newDimension = _.clamp(
        dragStart.current.sidebarDimension + delta,
        minLegendWidth,
        maxLegendWidth,
      );
      saveConfig({ sidebarDimension: newDimension });
    },
    [isFloating, legendDisplay, saveConfig],
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent) => {
      event.currentTarget.setPointerCapture(event.pointerId);
      dragStart.current = { x: event.clientX, y: event.clientY, sidebarDimension };
    },
    [sidebarDimension],
  );

  const handlePointerUp = useCallback((event: React.PointerEvent) => {
    event.currentTarget.releasePointerCapture(event.pointerId);
  }, []);

  const savePaths = useCallback(
    (newPaths: PlotPath[]) => {
      saveConfig({ paths: newPaths });
    },
    [saveConfig],
  );

  const [pathsWithMismatchedDataLengths, setPathsWithMismatchedDataLengths] =
    useState<string[]>(emptyPaths);
  useEffect(() => {
    if (!coordinator) {
      return;
    }
    const handler = (newPaths: readonly string[]) => {
      setPathsWithMismatchedDataLengths(newPaths.slice());
    };
    coordinator.on("pathsWithMismatchedDataLengthsChanged", handler);
    return () => {
      coordinator.off("pathsWithMismatchedDataLengthsChanged", handler);
      setPathsWithMismatchedDataLengths(emptyPaths);
    };
  }, [coordinator]);

  const [currentValuesBySeriesIndex, setCurrentValuesBySeriesIndex] = useState<
    unknown[] | undefined
  >();
  useEffect(() => {
    if (!coordinator || !showValues) {
      return;
    }
    const handler = (values: readonly unknown[]) => {
      setCurrentValuesBySeriesIndex(values.slice());
    };
    coordinator.on("currentValuesChanged", handler);
    return () => {
      coordinator.off("currentValuesChanged", handler);
      setCurrentValuesBySeriesIndex(undefined);
    };
  }, [coordinator, showValues]);

  const valuesBySeriesIndex = hoveredValuesBySeriesIndex ?? currentValuesBySeriesIndex;
  const valueSource = hoveredValuesBySeriesIndex ? "hover" : "current";

  if (!showLegend) {
    return ReactNull;
  }

  const renderLegendRow = (path: Immutable<PlotPath>, index: number) => (
    <PlotLegendRow
      hasMismatchedDataLength={pathsWithMismatchedDataLengths.includes(path.value)}
      highlighted={highlightedSeriesIndex === index}
      index={index}
      key={index}
      onClickColor={() => {
        onClickPath(index, "color");
      }}
      onClickPath={() => {
        onClickPath(index);
      }}
      onHoverStart={
        onHoverSeries
          ? () => {
              onHoverSeries(index);
            }
          : undefined
      }
      onHoverEnd={
        onHoverSeries
          ? () => {
              onHoverSeries(undefined);
            }
          : undefined
      }
      path={path}
      paths={paths}
      savePaths={savePaths}
      value={valuesBySeriesIndex?.[index]}
      valueSource={valueSource}
    />
  );

  return (
    <div
      className={cx(classes.root, {
        [classes.rootFloating]: isFloating,
        [classes.rootFloatingTopRight]: legendDisplay === "floating-top-right",
        [classes.rootFloatingBottomLeft]: legendDisplay === "floating-bottom-left",
        [classes.rootFloatingBottomRight]: legendDisplay === "floating-bottom-right",
        [classes.rootLeft]: legendDisplay === "left",
        [classes.rootTop]: legendDisplay === "top",
      })}
      data-testid="plot-legend"
      data-legend-display={legendDisplay}
    >
      <div
        className={cx(classes.grid, { [classes.gridGrouped]: legendGroups != undefined })}
        style={{
          height: legendDisplay === "top" ? Math.round(sidebarDimension) : undefined,
          width: legendDisplay === "left" ? Math.round(sidebarDimension) : undefined,
        }}
      >
        {legendGroups
          ? legendGroups.map((group, groupIndex) => (
              <Fragment key={group.yAxisID}>
                <div
                  className={cx(classes.groupHeader, {
                    [classes.groupHeaderNotFirst]: groupIndex > 0,
                  })}
                  data-testid={`plot-legend-group-header-${group.yAxisID}`}
                  data-yaxis={group.yAxisID}
                >
                  <Typography component="span" className={classes.groupHeaderLabel}>
                    {group.yAxisID === "y1" ? t("secondaryYAxis") : t("primaryYAxis")}
                  </Typography>
                </div>
                {group.items.map(({ path, index }) => renderLegendRow(path, index))}
              </Fragment>
            ))
          : (paths.length === 0 ? [DEFAULT_PATH] : paths).map((path, index) =>
              renderLegendRow(path, index),
            )}
      </div>
      {!isFloating && (
        <div
          className={classes.dragHandle}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          style={
            legendDisplay === "left"
              ? {
                  marginLeft: -6,
                  cursor: "ew-resize",
                  borderRightWidth: 2,
                  height: "100%",
                  width: 4,
                }
              : {
                  marginTop: -6,
                  cursor: "ns-resize",
                  borderBottomWidth: 2,
                  width: "100%",
                  height: 4,
                }
          }
        />
      )}
    </div>
  );
}

export const PlotLegend = React.memo(PlotLegendComponent);
