// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as _ from "lodash-es";
import { useCallback, useEffect, useRef, useState } from "react";
import tinycolor from "tinycolor2";
import { makeStyles } from "tss-react/mui";

import { Immutable } from "@foxglove/studio";
import { SaveConfig } from "@foxglove/studio-base/types/panels";

import type { PlotCoordinator } from "./PlotCoordinator";
import { PlotLegendRow, ROW_HEIGHT } from "./PlotLegendRow";
import { isFloatingLegendDisplay, PlotConfig, PlotLegendDisplay, PlotPath } from "./config";
import { DEFAULT_PATH } from "./settings";

const minLegendWidth = 25;
const maxLegendWidth = 800;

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
  const isFloating = isFloatingLegendDisplay(legendDisplay);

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
        className={classes.grid}
        style={{
          height: legendDisplay === "top" ? Math.round(sidebarDimension) : undefined,
          width: legendDisplay === "left" ? Math.round(sidebarDimension) : undefined,
        }}
      >
        {(paths.length === 0 ? [DEFAULT_PATH] : paths).map((path, index) => (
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
        ))}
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
