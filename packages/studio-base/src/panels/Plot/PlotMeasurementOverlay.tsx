// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Dismiss12Regular, Square12Filled } from "@fluentui/react-icons";
import { alpha, IconButton, Typography } from "@mui/material";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { Immutable } from "@foxglove/studio";

import type { ChartScales } from "./ChartRenderer";
import type { PlotCoordinator } from "./PlotCoordinator";
import type { ActivePlotXAxisVal, PlotLegendDisplay } from "./config";
import {
  computeMeasurementDelta,
  formatDurationDelta,
  formatMeasurementDisplayValue,
  formatMeasurementNumber,
  formatSignedMeasurementNumber,
  MeasurementPoint,
  projectMeasurementPoint,
  resolveMeasurementPointYAxisID,
} from "./plotMeasurement";

type Props = Immutable<{
  coordinator: PlotCoordinator | undefined;
  points: readonly MeasurementPoint[];
  xAxisMode: ActivePlotXAxisVal;
  colorsByConfigIndex: Record<string, string | undefined>;
  labelsByConfigIndex: Record<string, string | undefined>;
  formatXValue?: (x: number) => string;
  legendDisplay: PlotLegendDisplay;
  onClear: () => void;
}>;

const useStyles = makeStyles()((theme) => ({
  svg: {
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
    pointerEvents: "none",
    zIndex: 8,
  },
  card: {
    position: "absolute",
    zIndex: 1001,
    pointerEvents: "auto",
    minWidth: 196,
    maxWidth: 320,
    padding: theme.spacing(0.75, 1),
    borderRadius: theme.shape.borderRadius,
    backgroundColor: alpha(theme.palette.background.paper, 0.9),
    backdropFilter: "blur(4px)",
    border: `1px solid ${theme.palette.divider}`,
    boxShadow: theme.shadows[3],
    fontFamily: theme.typography.fontMonospace,
    fontSize: theme.typography.caption.fontSize,
    lineHeight: 1.4,
  },
  cardTopRight: {
    top: theme.spacing(1),
    right: theme.spacing(1.5),
  },
  cardBottomRight: {
    bottom: theme.spacing(4),
    right: theme.spacing(1.5),
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing(1),
    marginBottom: theme.spacing(0.5),
  },
  headerTitle: {
    fontWeight: 600,
    fontSize: "0.7rem",
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    color: theme.palette.text.secondary,
  },
  closeButton: {
    padding: theme.spacing(0.25),
    marginRight: theme.spacing(-0.25),
  },
  pointBlock: {
    display: "flex",
    flexDirection: "column",
    gap: 1,
    paddingBlock: theme.spacing(0.25),
  },
  pointHeader: {
    display: "flex",
    alignItems: "center",
    gap: theme.spacing(0.5),
    minWidth: 0,
  },
  badge: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 16,
    height: 16,
    borderRadius: 3,
    fontSize: "0.65rem",
    fontWeight: 700,
    flexShrink: 0,
    color: theme.palette.common.white,
  },
  seriesLabel: {
    flex: "1 1 auto",
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: theme.palette.text.secondary,
    fontSize: "0.7rem",
  },
  axisTag: {
    marginLeft: "auto",
    flexShrink: 0,
    padding: theme.spacing(0, 0.5),
    borderRadius: 3,
    border: `1px solid ${theme.palette.divider}`,
    backgroundColor: theme.palette.action.hover,
    color: theme.palette.text.secondary,
    fontSize: "0.625rem",
    lineHeight: 1.5,
    whiteSpace: "nowrap",
  },
  coordsRow: {
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    columnGap: theme.spacing(0.75),
    paddingLeft: theme.spacing(2.5),
    color: theme.palette.text.primary,
  },
  coordKey: {
    color: theme.palette.text.secondary,
  },
  coordValue: {
    fontWeight: 600,
    textAlign: "right",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  deltaSection: {
    marginTop: theme.spacing(0.5),
    paddingTop: theme.spacing(0.5),
    borderTop: `1px solid ${theme.palette.divider}`,
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    columnGap: theme.spacing(0.75),
    rowGap: 1,
  },
  deltaKey: {
    color: theme.palette.text.secondary,
  },
  deltaValue: {
    fontWeight: 700,
    textAlign: "right",
    color: theme.palette.primary.main,
  },
  deltaUnavailable: {
    textAlign: "right",
    color: theme.palette.text.secondary,
    fontStyle: "italic",
  },
}));

const POINT_BADGES = ["A", "B"] as const;

export const PlotMeasurementOverlay = React.memo(function PlotMeasurementOverlay({
  coordinator,
  points,
  xAxisMode,
  colorsByConfigIndex,
  labelsByConfigIndex,
  formatXValue,
  legendDisplay,
  onClear,
}: Props): React.JSX.Element | ReactNull {
  const { classes, cx, theme } = useStyles();
  const { t } = useTranslation("plot");
  const [scales, setScales] = useState<Immutable<ChartScales> | undefined>(() =>
    coordinator?.getLatestScales(),
  );

  useEffect(() => {
    setScales(coordinator?.getLatestScales());
    if (!coordinator) {
      return;
    }
    const handler = (nextScales: ChartScales | undefined) => {
      setScales(nextScales);
    };
    coordinator.on("scalesChanged", handler);
    return () => {
      coordinator.off("scalesChanged", handler);
    };
  }, [coordinator]);

  const isXyMode = xAxisMode === "custom" || xAxisMode === "currentCustom";
  const isTimestampMode = xAxisMode === "timestamp";

  const projectedPoints = useMemo(() => {
    if (!scales) {
      return [];
    }
    return points.map((point, index) => {
      const projected = projectMeasurementPoint(point, scales);
      const color =
        (point.configIndex != undefined ? colorsByConfigIndex[point.configIndex] : undefined) ??
        theme.palette.primary.main;
      return {
        badge: POINT_BADGES[index] ?? String(index + 1),
        point,
        ...projected,
        color,
      };
    });
  }, [colorsByConfigIndex, points, scales, theme.palette.primary.main]);

  const showYAxisIndicator =
    scales?.y1 != undefined ||
    points.some((point) => resolveMeasurementPointYAxisID(point) === "y1");

  const delta = useMemo(() => {
    const pointA = points[0];
    const pointB = points[1];
    if (!pointA || !pointB) {
      return undefined;
    }
    return computeMeasurementDelta(pointA, pointB, { includeDistance: isXyMode });
  }, [isXyMode, points]);

  if (points.length === 0) {
    return ReactNull;
  }

  const firstProjected = projectedPoints[0];
  const secondProjected = projectedPoints[1];

  const spanRect =
    scales &&
    !isXyMode &&
    firstProjected?.px != undefined &&
    secondProjected?.px != undefined &&
    scales.chartArea.bottom > scales.chartArea.top
      ? (() => {
          const left = Math.max(
            scales.chartArea.left,
            Math.min(firstProjected.px, secondProjected.px),
          );
          const right = Math.min(
            scales.chartArea.right,
            Math.max(firstProjected.px, secondProjected.px),
          );
          return right > left
            ? {
                x: left,
                y: scales.chartArea.top,
                width: right - left,
                height: scales.chartArea.bottom - scales.chartArea.top,
              }
            : undefined;
        })()
      : undefined;

  const xySegment =
    isXyMode &&
    delta?.sameYAxis === true &&
    firstProjected?.inChart === true &&
    secondProjected?.inChart === true &&
    firstProjected.px != undefined &&
    firstProjected.py != undefined &&
    secondProjected.px != undefined &&
    secondProjected.py != undefined
      ? {
          x1: firstProjected.px,
          y1: firstProjected.py,
          x2: secondProjected.px,
          y2: secondProjected.py,
        }
      : undefined;

  const placeCardBottomRight = legendDisplay === "floating-top-right";

  return (
    <>
      {scales && (
        <svg className={classes.svg} data-testid="plot-measurement-svg">
          {spanRect && (
            <rect
              x={spanRect.x}
              y={spanRect.y}
              width={spanRect.width}
              height={spanRect.height}
              fill={alpha(theme.palette.primary.main, 0.12)}
            />
          )}
          {xySegment && (
            <line
              x1={xySegment.x1}
              y1={xySegment.y1}
              x2={xySegment.x2}
              y2={xySegment.y2}
              stroke={theme.palette.primary.main}
              strokeWidth={1.5}
              strokeDasharray="4 3"
            />
          )}
          {projectedPoints.map((item) => (
            <g
              key={item.badge}
              data-testid={`plot-measurement-marker-${item.badge}`}
              data-yaxis={item.yAxisID}
            >
              {item.inChartX && item.px != undefined && (
                <line
                  x1={item.px}
                  y1={scales.chartArea.top}
                  x2={item.px}
                  y2={scales.chartArea.bottom}
                  stroke={item.color}
                  strokeOpacity={0.7}
                  strokeWidth={1}
                  strokeDasharray="3 3"
                />
              )}
              {item.inChartY && item.py != undefined && (
                <line
                  x1={scales.chartArea.left}
                  y1={item.py}
                  x2={scales.chartArea.right}
                  y2={item.py}
                  stroke={item.color}
                  strokeOpacity={0.5}
                  strokeWidth={1}
                  strokeDasharray="3 3"
                />
              )}
              {item.inChart && item.px != undefined && item.py != undefined && (
                <>
                  <circle
                    cx={item.px}
                    cy={item.py}
                    r={6}
                    fill={theme.palette.background.paper}
                    fillOpacity={0.85}
                    stroke={item.color}
                    strokeWidth={2}
                  />
                  <circle cx={item.px} cy={item.py} r={2.5} fill={item.color} />
                </>
              )}
            </g>
          ))}
        </svg>
      )}
      <div
        className={cx(
          classes.card,
          placeCardBottomRight ? classes.cardBottomRight : classes.cardTopRight,
        )}
        data-testid="plot-measurement-card"
        onClick={(event) => {
          event.stopPropagation();
        }}
        onDoubleClick={(event) => {
          event.stopPropagation();
        }}
      >
        <div className={classes.header}>
          <Typography component="span" className={classes.headerTitle}>
            {delta ? t("measurement") : t("inspection")}
          </Typography>
          <IconButton
            size="small"
            className={classes.closeButton}
            data-testid="plot-measurement-clear"
            title={`${t("clearMeasurement")} (Esc)`}
            aria-label={t("clearMeasurement")}
            onClick={onClear}
          >
            <Dismiss12Regular />
          </IconButton>
        </div>

        {points.map((point, index) => {
          const badge = POINT_BADGES[index] ?? String(index + 1);
          const color =
            (point.configIndex != undefined ? colorsByConfigIndex[point.configIndex] : undefined) ??
            theme.palette.primary.main;
          const label =
            point.configIndex != undefined ? labelsByConfigIndex[point.configIndex] : undefined;
          const yAxisID = resolveMeasurementPointYAxisID(point);
          const yAxisLabel = yAxisID === "y1" ? t("secondaryYAxis") : t("primaryYAxis");
          const xDisplay = formatXValue ? formatXValue(point.x) : formatMeasurementNumber(point.x);
          const yDisplay = formatMeasurementDisplayValue(point);

          return (
            <div key={badge} className={classes.pointBlock}>
              <div className={classes.pointHeader}>
                <span className={classes.badge} style={{ backgroundColor: color }}>
                  {badge}
                </span>
                {label != undefined && (
                  <>
                    <Square12Filled primaryFill={color} style={{ flexShrink: 0 }} />
                    <span className={classes.seriesLabel} title={label}>
                      {label}
                    </span>
                  </>
                )}
                {showYAxisIndicator && (
                  <span
                    className={classes.axisTag}
                    data-testid={`plot-measurement-axis-${badge}`}
                    data-yaxis={yAxisID}
                    title={yAxisLabel}
                  >
                    {yAxisLabel}
                  </span>
                )}
              </div>
              <div className={classes.coordsRow}>
                <span className={classes.coordKey}>X</span>
                <span className={classes.coordValue}>{xDisplay}</span>
                <span className={classes.coordKey}>Y</span>
                <span className={classes.coordValue}>{yDisplay}</span>
              </div>
            </div>
          );
        })}

        {delta && (
          <div className={classes.deltaSection}>
            <span className={classes.deltaKey}>ΔX</span>
            <span className={classes.deltaValue} data-testid="plot-measurement-delta-x">
              {isTimestampMode
                ? formatDurationDelta(delta.dx)
                : formatSignedMeasurementNumber(delta.dx)}
            </span>
            <span className={classes.deltaKey}>ΔY</span>
            {delta.sameYAxis ? (
              <span className={classes.deltaValue} data-testid="plot-measurement-delta-y">
                {formatSignedMeasurementNumber(delta.dy)}
              </span>
            ) : (
              <span
                className={classes.deltaUnavailable}
                data-testid="plot-measurement-different-y-axes"
              >
                {t("differentYAxes")}
              </span>
            )}
            {delta.sameYAxis && delta.slope != undefined && (
              <>
                <span className={classes.deltaKey}>ΔY/ΔX</span>
                <span className={classes.deltaValue} data-testid="plot-measurement-slope">
                  {isTimestampMode
                    ? `${formatSignedMeasurementNumber(delta.slope)}/s`
                    : formatSignedMeasurementNumber(delta.slope)}
                </span>
              </>
            )}
            {delta.sameYAxis && delta.distance != undefined && (
              <>
                <span className={classes.deltaKey}>{t("distance")}</span>
                <span className={classes.deltaValue} data-testid="plot-measurement-distance">
                  {formatMeasurementNumber(delta.distance)}
                </span>
              </>
            )}
          </div>
        )}
      </div>
    </>
  );
});
