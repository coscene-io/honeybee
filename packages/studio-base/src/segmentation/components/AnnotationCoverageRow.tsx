// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { ButtonBase, Stack, Typography } from "@mui/material";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import {
  annotationCoverage,
  nearestAnnotatedLogTime,
  type RecordTimeline,
} from "../annotationCoverage";
import { useSegmentationSession } from "../segmentationHostContext";
import { frameIndexOf } from "../segmentationTreeIndex";
import type { SegmentationDocument } from "../types";

const useStyles = makeStyles()((theme) => ({
  root: { alignItems: "center", minWidth: 0 },
  camera: { flex: "none", maxWidth: 80, overflow: "hidden", textOverflow: "ellipsis" },
  bar: {
    position: "relative",
    flex: 1,
    minWidth: 40,
    height: 7,
    borderRadius: 2,
    overflow: "hidden",
    backgroundColor: theme.palette.action.disabledBackground,
  },
  run: { position: "absolute", top: 0, bottom: 0 },
  clock: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: 1,
    backgroundColor: theme.palette.text.primary,
  },
  count: { flex: "none", whiteSpace: "nowrap" },
}));

/**
 * One camera's annotated frames of one instance over the whole recording, wherever the clock is.
 * The mini timeline (`CameraFrameStrip`) shows only the frames next to the current one. Clicking
 * moves the clock to the annotated frame nearest to the pointer.
 */
export const AnnotationCoverageRow = memo(function AnnotationCoverageRow({
  document,
  timeline,
  videoId,
  instanceId,
  currentFrameId,
  camera,
  topic,
  color,
  disabled,
}: {
  document: SegmentationDocument;
  timeline: RecordTimeline;
  videoId: string;
  instanceId: string;
  /** This camera's shown frame, if any, for the clock mark. */
  currentFrameId: string | undefined;
  camera: string;
  topic?: string;
  color: string;
  disabled: boolean;
}): React.JSX.Element | ReactNull {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const seek = useSegmentationSession((session) => session.seek);
  const coverage = useMemo(
    () => annotationCoverage(document, timeline, videoId, instanceId),
    [document, timeline, videoId, instanceId],
  );
  if (coverage.times.length === 0) {
    return ReactNull;
  }
  const { frameById, videoById } = frameIndexOf(document);
  const durationSec = videoById.get(videoId)?.durationSec ?? 0;
  const current = currentFrameId == undefined ? undefined : frameById.get(currentFrameId);
  const percent = (fraction: number) => `${Math.min(100, Math.max(0, fraction * 100))}%`;
  const label = t("coverageLabel", { camera: topic ?? camera });
  return (
    <Stack
      direction="row"
      spacing={0.75}
      className={classes.root}
      data-testid={`coverage-${instanceId}-${camera}`}
    >
      <Typography variant="caption" color="text.secondary" className={classes.camera} title={topic}>
        {camera}
      </Typography>
      <ButtonBase
        className={classes.bar}
        aria-label={label}
        title={label}
        disabled={disabled || seek == undefined}
        onClick={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          // A key press has no position: go to the first annotated frame.
          const fraction =
            event.detail === 0 || bounds.width === 0
              ? 0
              : (event.clientX - bounds.left) / bounds.width;
          const target = nearestAnnotatedLogTime(
            coverage,
            timeline.startNs,
            fraction * durationSec,
          );
          if (target != undefined) {
            seek?.(target);
          }
        }}
      >
        {coverage.runs.map(({ from, to }) => (
          <span
            key={from}
            data-run=""
            className={classes.run}
            style={{ left: percent(from), width: percent(to - from), backgroundColor: color }}
          />
        ))}
        {current && durationSec > 0 && (
          <span
            className={classes.clock}
            style={{ left: percent(current.timestampSec / durationSec) }}
          />
        )}
      </ButtonBase>
      {coverage.frameCount != undefined && (
        <Typography variant="caption" color="text.secondary" className={classes.count}>
          {t("coverageFrames", { count: coverage.frameCount })}
        </Typography>
      )}
    </Stack>
  );
});
