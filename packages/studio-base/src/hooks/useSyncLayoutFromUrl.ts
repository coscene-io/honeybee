// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useSnackbar } from "notistack";
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAsync } from "react-use";

import Log from "@foxglove/log";
import { useLayoutManager } from "@foxglove/studio-base/context/CoSceneLayoutManagerContext";
import { CoreDataStore, useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import {
  LayoutState,
  useCurrentLayoutActions,
  useCurrentLayoutSelector,
} from "@foxglove/studio-base/context/CurrentLayoutContext";
import { useRecommendedLayouts } from "@foxglove/studio-base/context/RecommendedLayoutContext";
import { useWorkspaceActions } from "@foxglove/studio-base/context/Workspace/useWorkspaceActions";
import {
  createDefaultRemoteMp4Layout,
  REMOTE_MP4_DEFAULT_LAYOUT_ID,
  REMOTE_MP4_DEFAULT_LAYOUT_NAME,
  resolveRemoteMp4Topic,
} from "@foxglove/studio-base/providers/CurrentLayoutProvider/defaultRemoteMp4Layout";
import { AppURLState } from "@foxglove/studio-base/util/appURLState";

const log = Log.getLogger(__filename);
const selectedLayoutIdSelector = (state: LayoutState) => state.selectedLayout?.id;
const selectIsReadyForSyncLayout = (state: CoreDataStore) => state.isReadyForSyncLayout;
const selectDataSource = (state: CoreDataStore) => state.dataSource;

/**
 * Synchronizes the layout from URL state after isReadyForSyncLayout is true
 */
export function useSyncLayoutFromUrl(
  targetUrlState: AppURLState | undefined,
  options?: { isUserContextReady?: boolean },
): void {
  const isUserContextReady = options?.isUserContextReady ?? true;
  const currentLayoutId = useCurrentLayoutSelector(selectedLayoutIdSelector);
  const { getCurrentLayoutState, setCurrentLayout, setSelectedLayoutId } =
    useCurrentLayoutActions();
  const { layoutDrawer } = useWorkspaceActions();
  const layoutManager = useLayoutManager();
  const isReadyForSyncLayout = useCoreData(selectIsReadyForSyncLayout);
  const dataSource = useCoreData(selectDataSource);
  const recommendedLayouts = useRecommendedLayouts();
  const recommendedLayoutsRef = useRef(recommendedLayouts);
  recommendedLayoutsRef.current = recommendedLayouts;
  const { enqueueSnackbar } = useSnackbar();
  const { t } = useTranslation("layout");

  const isLayoutIdProcessed = useRef(false);
  const syncRunIdRef = useRef(0);
  useLayoutEffect(() => {
    return () => {
      // Invalidate outstanding work before this workspace is detached.
      ++syncRunIdRef.current;
    };
  }, []);
  const appliedRemoteMp4TopicRef = useRef<string | undefined>(undefined);
  const hasSeenDataSourceRef = useRef(false);
  if (dataSource != undefined) {
    hasSeenDataSourceRef.current = true;
  }
  const [{ layoutId }, setUnappliedLayoutArgs] = useState(() => {
    return { layoutId: targetUrlState?.layoutId };
  });

  useAsync(async () => {
    const syncRunId = ++syncRunIdRef.current;

    // 只有在 isReadyForSyncLayout 为 true 时才处理 layout
    if (isReadyForSyncLayout !== true) {
      return;
    }

    // remote-mp4 always uses the single Image panel. Detect the active source
    // as well as the startup URL so in-app dialog selections also get this layout.
    // Do not restore history, recommended layouts, or URL layoutId.
    // Prefer the live source once it exists. targetUrlState is the launch deep
    // link and never updates, so it must not keep forcing this layout after the
    // user switches away — including when selectSource clears dataSource.
    const isRemoteMp4 = hasSeenDataSourceRef.current
      ? dataSource?.id === "remote-mp4"
      : targetUrlState?.ds === "remote-mp4";
    if (isRemoteMp4) {
      // The topic must come from whichever source decided `isRemoteMp4`. Once a
      // live source exists it owns the topic: a URL-only recent has no `topic`
      // and publishes on the default, so falling back to the stale launch
      // `ds.topic` would subscribe the Image panel to a topic nobody publishes.
      const requestedTopic: string | undefined = hasSeenDataSourceRef.current
        ? dataSource?.params?.topic
        : targetUrlState?.dsParams?.topic;
      const remoteMp4Topic = resolveRemoteMp4Topic(requestedTopic);
      if (appliedRemoteMp4TopicRef.current === remoteMp4Topic) {
        // Skip when this topic is already applied, or setCurrentLayout has not
        // flushed yet. Re-apply if the user switched away to another layout.
        if (currentLayoutId === REMOTE_MP4_DEFAULT_LAYOUT_ID || currentLayoutId == undefined) {
          isLayoutIdProcessed.current = true;
          return;
        }
      }
      setCurrentLayout({
        id: REMOTE_MP4_DEFAULT_LAYOUT_ID,
        name: REMOTE_MP4_DEFAULT_LAYOUT_NAME,
        data: createDefaultRemoteMp4Layout(remoteMp4Topic),
        transient: true,
      });
      appliedRemoteMp4TopicRef.current = remoteMp4Topic;
      setUnappliedLayoutArgs({ layoutId: undefined });
      isLayoutIdProcessed.current = true;
      return;
    }

    // When logged in, wait until currentUser.userId is loaded so RemoteLayoutStorage
    // is attached to layoutManager before resolving URL or history layouts.
    if (!isUserContextReady) {
      return;
    }

    // 如果已经有 layout 或已经初始化过，不再处理
    if (currentLayoutId || isLayoutIdProcessed.current) {
      return;
    }

    if (layoutId) {
      if (layoutId.startsWith("recommended:")) {
        if (recommendedLayouts.status === "loading") {
          return;
        }
        const descriptor = recommendedLayouts.layouts.find((item) => item.id === layoutId);
        if (descriptor) {
          try {
            const data = await recommendedLayouts.loadLayout(descriptor);
            if (syncRunId !== syncRunIdRef.current) {
              return;
            }
            if (
              !recommendedLayoutsRef.current.layouts.some(
                (layout) => layout.id === descriptor.id && layout.url === descriptor.url,
              )
            ) {
              return;
            }
            if (getCurrentLayoutState().selectedLayout != undefined) {
              setUnappliedLayoutArgs({ layoutId: undefined });
              isLayoutIdProcessed.current = true;
              return;
            }
            setCurrentLayout({
              id: descriptor.id,
              name: descriptor.name,
              data,
              source: "recommended",
              recommendedLayout: descriptor,
            });
            setUnappliedLayoutArgs({ layoutId: undefined });
            isLayoutIdProcessed.current = true;
            return;
          } catch (error) {
            if (syncRunId !== syncRunIdRef.current) {
              return;
            }
            if (
              !recommendedLayoutsRef.current.layouts.some(
                (layout) => layout.id === descriptor.id && layout.url === descriptor.url,
              )
            ) {
              return;
            }
            if (getCurrentLayoutState().selectedLayout != undefined) {
              setUnappliedLayoutArgs({ layoutId: undefined });
              isLayoutIdProcessed.current = true;
              return;
            }
            const message = error instanceof Error ? error.message : String(error);
            enqueueSnackbar(t("recommendedLayoutLoadFailed", { message }), { variant: "error" });
          }
        }
      } else {
        let urlLayout: Awaited<ReturnType<typeof layoutManager.getLayout>> | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            urlLayout = await layoutManager.getLayout({ id: layoutId });
            break;
          } catch (error) {
            if (
              syncRunId !== syncRunIdRef.current ||
              getCurrentLayoutState().selectedLayout != undefined
            ) {
              return;
            }
            if (attempt === 1) {
              log.warn("Failed to load layout specified in URL", error);
              enqueueSnackbar(t("storedLayoutLoadFailed"), { variant: "error" });
              layoutDrawer.open();
              setUnappliedLayoutArgs({ layoutId: undefined });
              isLayoutIdProcessed.current = true;
              return;
            }
          }
        }
        if (syncRunId !== syncRunIdRef.current) {
          return;
        }
        if (getCurrentLayoutState().selectedLayout != undefined) {
          setUnappliedLayoutArgs({ layoutId: undefined });
          isLayoutIdProcessed.current = true;
          return;
        }
        if (urlLayout) {
          setSelectedLayoutId(layoutId);
          setUnappliedLayoutArgs({ layoutId: undefined });
          isLayoutIdProcessed.current = true;
          return;
        }
      }
    }

    // 尝试从历史记录中恢复 layout
    let layout: Awaited<ReturnType<typeof layoutManager.getHistory>> | undefined;
    try {
      layout = await layoutManager.getHistory();
    } catch (error) {
      if (syncRunId !== syncRunIdRef.current) {
        return;
      }
      log.warn("Failed to restore layout from history:", error);
    }
    if (syncRunId !== syncRunIdRef.current) {
      return;
    }
    if (getCurrentLayoutState().selectedLayout != undefined) {
      setUnappliedLayoutArgs({ layoutId: undefined });
      isLayoutIdProcessed.current = true;
      return;
    }
    if (layout) {
      setSelectedLayoutId(layout.id);
      setUnappliedLayoutArgs({ layoutId: undefined });
      isLayoutIdProcessed.current = true;
      return;
    }

    const latestRecommendedLayouts = recommendedLayoutsRef.current;
    if (latestRecommendedLayouts.status === "loading") {
      return;
    }

    if (latestRecommendedLayouts.status === "ready" && latestRecommendedLayouts.automaticLayout) {
      const descriptor = latestRecommendedLayouts.automaticLayout;
      try {
        const data = await latestRecommendedLayouts.loadLayout(descriptor);
        if (syncRunId !== syncRunIdRef.current) {
          return;
        }
        const currentRecommendedLayouts = recommendedLayoutsRef.current;
        const currentAutomaticLayout =
          currentRecommendedLayouts.status === "ready"
            ? currentRecommendedLayouts.automaticLayout
            : undefined;
        if (
          currentAutomaticLayout?.id !== descriptor.id ||
          currentAutomaticLayout.url !== descriptor.url
        ) {
          return;
        }
        if (getCurrentLayoutState().selectedLayout != undefined) {
          setUnappliedLayoutArgs({ layoutId: undefined });
          isLayoutIdProcessed.current = true;
          return;
        }
        setCurrentLayout({
          id: descriptor.id,
          name: descriptor.name,
          data,
          source: "recommended",
          recommendedLayout: descriptor,
        });
        setUnappliedLayoutArgs({ layoutId: undefined });
        isLayoutIdProcessed.current = true;
        return;
      } catch (error) {
        if (syncRunId !== syncRunIdRef.current) {
          return;
        }
        const currentRecommendedLayouts = recommendedLayoutsRef.current;
        const currentAutomaticLayout =
          currentRecommendedLayouts.status === "ready"
            ? currentRecommendedLayouts.automaticLayout
            : undefined;
        if (
          currentAutomaticLayout?.id !== descriptor.id ||
          currentAutomaticLayout.url !== descriptor.url
        ) {
          return;
        }
        if (getCurrentLayoutState().selectedLayout != undefined) {
          setUnappliedLayoutArgs({ layoutId: undefined });
          isLayoutIdProcessed.current = true;
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        enqueueSnackbar(t("recommendedLayoutLoadFailed", { message }), { variant: "error" });
      }
    }

    // 如果没有 layout，打开 layout drawer
    layoutDrawer.open();
    setUnappliedLayoutArgs({ layoutId: undefined });
    isLayoutIdProcessed.current = true;
  }, [
    currentLayoutId,
    getCurrentLayoutState,
    setSelectedLayoutId,
    setCurrentLayout,
    layoutId,
    layoutManager,
    layoutDrawer,
    isReadyForSyncLayout,
    isUserContextReady,
    recommendedLayouts,
    enqueueSnackbar,
    t,
    targetUrlState?.ds,
    targetUrlState?.dsParams?.topic,
    dataSource?.id,
    dataSource?.params?.topic,
  ]);
}
