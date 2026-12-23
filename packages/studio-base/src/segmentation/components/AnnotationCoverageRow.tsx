// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import ChevronLeftIcon from "@mui/icons-material/ChevronLeft";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import { ButtonBase, IconButton, Stack, Tooltip, Typography } from "@mui/material";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import {
  annotationCoverage,
  annotationJumpTarget,
  nearestAnnotatedLogTime,
  type AnnotationJump,
  type RecordTimeline,
} from "../annotationCoverage";
import { pauseForAnnotationSeek } from "../propagationAutoplay";
import { useSegmentationHost, useSegmentationSession } from "../segmentationHostContext";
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
  jumps: { flex: "none", alignItems: "center" },
  jump: { padding: 0, width: 18, height: 18, "& svg": { fontSize: 16 } },
  tooltipAnchor: { display: "inline-flex" },
}));

const JUMPS = [
  { jump: "previous", Icon: ChevronLeftIcon, labelKey: "coverageJumpPrevious" },
  { jump: "next", Icon: ChevronRightIcon, labelKey: "coverageJumpNext" },
] as const;

/**
 * One camera's annotated frames of one instance over the whole recording, wherever the clock is.
 * The mini timeline (`CameraFrameStrip`) shows only the frames next to the current one. Clicking
 * moves the clock to the annotated frame nearest to the pointer, so its two ends lead to the first
 * and the last one; the buttons go to the previous or next start or end of a stretch of annotations
 * from the clock.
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
  const { session } = useSegmentationHost();
  const seek = useSegmentationSession((session) => session.seek);
  const playback = useSegmentationSession((session) => session.playback);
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
  const jumpTo = (jump: AnnotationJump) => {
    const clockNs = playback?.()?.clockNs ?? (current ? BigInt(current.logTimeNs) : undefined);
    const target = annotationJumpTarget(
      coverage,
      jump,
      clockNs,
      current ? BigInt(current.logTimeNs) : undefined,
    );
    if (target != undefined && seek) {
      pauseForAnnotationSeek(session);
      seek(target);
    }
  };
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
          if (target != undefined && seek) {
            pauseForAnnotationSeek(session);
            seek(target);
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
      <Stack direction="row" className={classes.jumps}>
        {JUMPS.map(({ jump, Icon, labelKey }) => {
          const jumpLabel = t(labelKey, { camera: topic ?? camera });
          return (
            <Tooltip key={jump} title={jumpLabel}>
              <span className={classes.tooltipAnchor}>
                <IconButton
                  size="small"
                  className={classes.jump}
                  aria-label={jumpLabel}
                  disabled={disabled || seek == undefined}
                  onClick={() => {
                    jumpTo(jump);
                  }}
                >
                  <Icon />
                </IconButton>
              </span>
            </Tooltip>
          );
        })}
      </Stack>
    </Stack>
  );
});
