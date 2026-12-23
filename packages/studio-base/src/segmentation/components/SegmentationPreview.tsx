// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useLayoutEffect, useState } from "react";
import type { RefObject } from "react";
import { makeStyles } from "tss-react/mui";
import { useStore } from "zustand";

import { toNanoSec } from "@foxglove/rostime";
import {
  useMessagePipeline,
  useMessagePipelineGetter,
} from "@foxglove/studio-base/components/MessagePipeline";

import { polygonPath } from "../editorGeometry";
import { polygonsOnFrame, videoFrameAt } from "../frameIndex";
import type { SegmentationImageMetadata, SegmentationPanelBridge } from "../imageSource";
import { OVERLAY_COLORS, instanceStyles } from "../overlayColors";
import type { SegmentationRuntime } from "../runtime";
import { useSegmentationHost, useSegmentationSession } from "../segmentationHostContext";

const useStyles = makeStyles()(() => ({
  preview: { position: "absolute", zIndex: 4, pointerEvents: "none" },
}));

function PreviewPolygons({
  runtime,
  topic,
  videoId,
  panelId,
  containerRef,
  bridge,
}: {
  runtime: SegmentationRuntime;
  topic: string;
  videoId: string;
  panelId: string;
  containerRef: RefObject<ReactNull | HTMLDivElement>;
  bridge: SegmentationPanelBridge;
}): React.JSX.Element | undefined {
  const { classes } = useStyles();
  const host = useSegmentationHost();
  const document = useStore(runtime.store, (state) => state.document);
  const currentTime = useMessagePipeline((state) => state.playerState.activeData?.currentTime);
  const getPipeline = useMessagePipelineGetter();
  const [captured, setCaptured] = useState<SegmentationImageMetadata>();
  const [box, setBox] = useState<{ left: number; top: number; width: number; height: number }>();

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) {
      setCaptured(undefined);
      return;
    }
    const sync = () => {
      const sources = bridge.sources();
      const image = sources?.imageMetadata();
      const data = getPipeline().playerState.activeData;
      const next =
        image?.topic === topic &&
        data &&
        toNanoSec(image.receiveTime) <= toNanoSec(data.currentTime)
          ? image
          : undefined;
      // This runs on every rendered frame. Keep the state when nothing moved, so an unchanged
      // frame does not re-render the polygons.
      setCaptured((previous) =>
        next != undefined &&
        previous?.decodedIdentity === next.decodedIdentity &&
        previous.nativeView === next.nativeView &&
        toNanoSec(previous.receiveTime) === toNanoSec(next.receiveTime)
          ? previous
          : next,
      );
    };
    sync();
    return bridge.subscribeFrames(sync);
  }, [bridge, containerRef, currentTime, getPipeline, topic]);

  // Indexed by video (record, media and topic) and exact log time, built with the mask layer's
  // index: the cost of finding the displayed frame does not grow with the frames seen so far.
  const shown =
    captured && document
      ? videoFrameAt(document, videoId, toNanoSec(captured.receiveTime).toString())
      : undefined;
  // Update this panel's entry in place on every frame and remove it only when the panel goes:
  // deleting and re-adding it per frame moved it to the end and reordered the cameras.
  useLayoutEffect(() => {
    host.session.setState((session) =>
      panelId in session.previewFrames && session.previewFrames[panelId] === shown?.id
        ? session
        : { previewFrames: { ...session.previewFrames, [panelId]: shown?.id } },
    );
  }, [host, panelId, shown?.id]);
  useLayoutEffect(
    () => () => {
      host.session.setState((session) => {
        const previewFrames = { ...session.previewFrames };
        delete previewFrames[panelId];
        return { previewFrames };
      });
    },
    [host, panelId],
  );
  const polygons = document && shown ? polygonsOnFrame(document, shown.id) : [];
  const hasPolygons = polygons.length > 0;
  // Only read DOM layout (getBoundingClientRect) when polygons actually need an SVG overlay;
  // mask-only playback would otherwise force two synchronous layout reflows per camera per frame.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!hasPolygons || !container) {
      return;
    }
    const measure = () => {
      const sources = bridge.sources();
      if (!sources) {
        return;
      }
      const parent = container.getBoundingClientRect();
      const rect = sources.bounds();
      const left = rect.left - parent.left;
      const top = rect.top - parent.top;
      setBox((previous) =>
        previous?.left === left &&
        previous.top === top &&
        previous.width === rect.width &&
        previous.height === rect.height
          ? previous
          : { left, top, width: rect.width, height: rect.height },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => {
      observer.disconnect();
    };
  }, [bridge, containerRef, hasPolygons, captured]);
  const view = captured?.nativeView;
  if (!box || !view || !hasPolygons || !document) {
    return undefined;
  }
  const styles = instanceStyles(document);
  return (
    <svg
      className={classes.preview}
      viewBox={`0 0 ${view.width} ${view.height}`}
      preserveAspectRatio="none"
      data-log-time-ns={shown?.logTimeNs}
      style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
    >
      <g transform={`matrix(${view.matrix.join(" ")})`}>
        {polygons.map(({ polygon, instanceId }) => {
          const style = styles.get(instanceId);
          const color = style?.sharedClass === true ? style.color : OVERLAY_COLORS.previewStroke;
          return (
            <path
              key={polygon.id}
              d={polygonPath(polygon.points, view.imageWidth, view.imageHeight)}
              fill={color}
              fillOpacity={0.28}
              stroke={color}
              strokeWidth={2}
            />
          );
        })}
      </g>
    </svg>
  );
}

/** Read-only polygons for the current annotation sample. It does not cover the image or its notices. */
export function SegmentationPreview({
  containerRef,
  topic,
  videoId,
  panelId,
  bridge,
}: {
  containerRef: RefObject<ReactNull | HTMLDivElement>;
  topic?: string;
  videoId: string;
  panelId: string;
  /** This panel's renderer, from which the displayed image is read. */
  bridge: SegmentationPanelBridge;
}): React.JSX.Element | undefined {
  const open = useSegmentationSession((session) => session.open);
  const runtime = useSegmentationSession((session) => session.previewRuntime);
  if (open || topic == undefined || !runtime) {
    return undefined;
  }
  return (
    <PreviewPolygons
      runtime={runtime}
      topic={topic}
      videoId={videoId}
      panelId={panelId}
      containerRef={containerRef}
      bridge={bridge}
    />
  );
}
