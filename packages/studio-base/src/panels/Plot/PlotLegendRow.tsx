// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  Add12Regular,
  Dismiss12Regular,
  ErrorCircle16Filled,
  Eye16Regular,
  EyeOff16Regular,
  Square12Filled,
  Square12Regular,
} from "@fluentui/react-icons";
import { ButtonBase, Tooltip, Typography, buttonBaseClasses } from "@mui/material";
import { MouseEventHandler } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { isTime, toSec } from "@foxglove/rostime";
import { Immutable } from "@foxglove/studio";
import { usePanelContext } from "@foxglove/studio-base/components/PanelContext";
import { useSelectedPanels } from "@foxglove/studio-base/context/CurrentLayoutContext";
import { useWorkspaceActions } from "@foxglove/studio-base/context/Workspace/useWorkspaceActions";
import { getLineColor } from "@foxglove/studio-base/util/plotColors";

import { PlotPath, plotPathDisplayName, resolvePlotPathYAxisID } from "./config";

type PlotLegendRowProps = Immutable<{
  hasMismatchedDataLength: boolean;
  highlighted?: boolean;
  index: number;
  onClickColor?: () => void;
  onClickPath: () => void;
  onHoverStart?: () => void;
  onHoverEnd?: () => void;
  path: PlotPath;
  paths: PlotPath[];
  value?: unknown;
  valueSource: "hover" | "current";
  savePaths: (paths: PlotPath[]) => void;
}>;

export const ROW_HEIGHT = 30;

const useStyles = makeStyles<void, "plotName" | "actionButton" | "hoverOnlyButton">()(
  (theme, _params, classes) => ({
    root: {
      display: "contents",
      cursor: "pointer",

      "&:hover": {
        "& > *": {
          backgroundColor: theme.palette.background.paper,
          backgroundImage: `linear-gradient(${[
            "0deg",
            theme.palette.action.hover,
            theme.palette.action.hover,
          ].join(" ,")})`,
        },
      },
      ":not(:hover)": {
        [`& .${classes.hoverOnlyButton}`]: {
          opacity: 0,
        },
      },
    },

    highlighted: {
      "& > *": {
        backgroundColor: theme.palette.background.paper,
        backgroundImage: `linear-gradient(${[
          "0deg",
          theme.palette.action.selected,
          theme.palette.action.selected,
        ].join(" ,")})`,
      },
    },

    showPlotValue: {
      [`.${classes.plotName}`]: {
        gridColumn: "span 1",
        padding: theme.spacing(0, 1.5, 0, 0.5),
      },
    },

    listIcon: {
      display: "flex",
      alignItems: "center",
      position: "sticky",
      height: ROW_HEIGHT,
      left: 0,
    },

    swatchButton: {
      height: ROW_HEIGHT,
      width: ROW_HEIGHT,
      borderRadius: 0,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",

      ":hover": {
        backgroundColor: theme.palette.action.hover,
      },
    },

    disabledPathLabel: {
      opacity: 0.5,
    },

    plotName: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      justifySelf: "stretch",
      gap: theme.spacing(0.5),
      height: ROW_HEIGHT,
      paddingInline: theme.spacing(0.75, 2.5),
      gridColumn: "span 2",
      fontFeatureSettings: `${theme.typography.fontFeatureSettings}, "zero"`,

      ".MuiTypography-root": {
        whiteSpace: "nowrap",
      },
    },

    plotValue: {
      display: "flex",
      alignItems: "center",
      justifySelf: "stretch",
      height: ROW_HEIGHT,
      padding: theme.spacing(0.25, 1, 0.25, 0.25),
      whiteSpace: "pre-wrap",
    },

    errorIcon: {
      color: theme.palette.error.main,
    },

    actionButton: {
      display: "flex",
      justifyContent: "center",
      alignItems: "center",
      position: "sticky",
      right: 0,

      [`.${buttonBaseClasses.root}`]: {
        height: ROW_HEIGHT,
        width: 24,

        ":hover": {
          backgroundColor: theme.palette.action.hover,
        },
      },
    },

    hoverOnlyButton: {},

    disabledVisibilityButton: {
      opacity: 0.65,
    },

    layout1: {
      flex: "auto",
    },
  }),
);

function renderValue(value: unknown): string | number | undefined {
  switch (typeof value) {
    case "bigint":
    case "boolean":
      return value.toString();
    case "number":
    case "string":
      return value;
    case "object":
      if (isTime(value)) {
        return toSec(value);
      }
      return undefined;
    default:
      return undefined;
  }
}

export function PlotLegendRow({
  hasMismatchedDataLength,
  highlighted = false,
  index,
  onClickColor,
  onClickPath,
  onHoverStart,
  onHoverEnd,
  path,
  paths,
  savePaths,
  value,
  valueSource,
}: PlotLegendRowProps): React.JSX.Element {
  const { openPanelSettings } = useWorkspaceActions();
  const { id: panelId } = usePanelContext();
  const { setSelectedPanelIds } = useSelectedPanels();
  const { classes, cx } = useStyles();
  const { t } = useTranslation("plot");

  // When there are no series configured we render an extra row to show an "add series" button.
  const isAddSeriesRow = paths.length === 0;

  const handleToggleVisibility: MouseEventHandler<HTMLButtonElement> = (ev) => {
    ev.stopPropagation();

    const newPaths = paths.slice();
    const newPath = newPaths[index];
    if (newPath) {
      newPaths[index] = { ...newPath, enabled: !newPath.enabled };
      savePaths(newPaths);
    }
  };

  const handleClickColorSwatch: MouseEventHandler<HTMLButtonElement> = (ev) => {
    ev.stopPropagation();
    setSelectedPanelIds([panelId]);
    openPanelSettings();
    if (onClickColor) {
      onClickColor();
    } else {
      onClickPath();
    }
  };

  const handleDeletePath: MouseEventHandler<HTMLButtonElement> = (ev) => {
    // Deleting a path is a "quick action" and we want to avoid opening the settings sidebar
    // so whatever sidebar the user is already viewing says active.
    //
    // This prevents the click event from going up to the entire row and showing the sidebar.
    ev.stopPropagation();

    const newPaths = paths.slice();
    if (newPaths.length > 0) {
      newPaths.splice(index, 1);
    }
    savePaths(newPaths);
  };

  const showPlotValuesInLegend = value != undefined;
  const lineColor = getLineColor(path.color, index);

  return (
    <div
      className={cx(classes.root, {
        [classes.highlighted]: highlighted,
        [classes.showPlotValue]: showPlotValuesInLegend,
      })}
      data-testid={`plot-legend-row-${index}`}
      data-highlighted={highlighted ? "true" : undefined}
      data-yaxis={isAddSeriesRow ? undefined : resolvePlotPathYAxisID(path)}
      onMouseEnter={() => {
        if (!isAddSeriesRow) {
          onHoverStart?.();
        }
      }}
      onMouseLeave={() => {
        if (!isAddSeriesRow) {
          onHoverEnd?.();
        }
      }}
      onClick={() => {
        setSelectedPanelIds([panelId]);
        openPanelSettings();
        onClickPath();
      }}
    >
      <div className={classes.listIcon}>
        <ButtonBase
          className={classes.swatchButton}
          data-testid={`plot-legend-color-${index}`}
          title={isAddSeriesRow ? t("addSeries") : t("editSeriesColor")}
          aria-label={isAddSeriesRow ? t("addSeries") : t("editSeriesColor")}
          style={{ color: lineColor }}
          onClick={handleClickColorSwatch}
        >
          {path.enabled ? <Square12Filled /> : <Square12Regular />}
        </ButtonBase>
      </div>
      <div
        className={classes.plotName}
        style={{ gridColumn: !showPlotValuesInLegend ? "span 2" : undefined }}
      >
        <Typography
          noWrap={showPlotValuesInLegend}
          variant="body2"
          className={cx(cx({ [classes.disabledPathLabel]: !path.enabled }), classes.layout1)}
        >
          {isAddSeriesRow ? t("clickToAddASeries") : plotPathDisplayName(path, index, t)}
        </Typography>
        {hasMismatchedDataLength && (
          <Tooltip
            placement="top"
            title="Mismatch in the number of elements in x-axis and y-axis messages"
          >
            <ErrorCircle16Filled className={classes.errorIcon} />
          </Tooltip>
        )}
      </div>
      {showPlotValuesInLegend && (
        <div className={classes.plotValue}>
          <Typography
            variant="body2"
            align="right"
            color={valueSource === "hover" ? "warning" : "textSecondary"}
          >
            {renderValue(value)}
          </Typography>
        </div>
      )}
      <div className={classes.actionButton}>
        {isAddSeriesRow ? (
          <ButtonBase
            className={classes.hoverOnlyButton}
            title={t("addSeries")}
            aria-label={t("addSeries")}
            onClick={onClickPath}
          >
            <Add12Regular />
          </ButtonBase>
        ) : (
          <>
            <ButtonBase
              className={cx({
                [classes.hoverOnlyButton]: path.enabled,
                [classes.disabledVisibilityButton]: !path.enabled,
              })}
              data-testid={`plot-legend-visibility-${index}`}
              title={path.enabled ? t("hideSeries") : t("showSeries")}
              aria-label={path.enabled ? t("hideSeries") : t("showSeries")}
              aria-pressed={!path.enabled}
              onClick={handleToggleVisibility}
            >
              {path.enabled ? <Eye16Regular /> : <EyeOff16Regular />}
            </ButtonBase>
            <ButtonBase
              className={classes.hoverOnlyButton}
              data-testid={`plot-legend-delete-${index}`}
              title={t("deleteSeries")}
              aria-label={t("deleteSeries")}
              onClick={handleDeletePath}
            >
              <Dismiss12Regular />
            </ButtonBase>
          </>
        )}
      </div>
    </div>
  );
}
