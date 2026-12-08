// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useCallback, useEffect, useMemo, useRef, useState, type PropsWithChildren } from "react";

import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import { CoreDataStore, useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import {
  RecommendedLayoutContext,
  type RecommendedLayoutState,
} from "@foxglove/studio-base/context/RecommendedLayoutContext";
import { useFeatureIsOnWithConfig } from "@foxglove/studio-base/providers/GrowthBookProvider";
import {
  hasCompressedVideoTopic,
  listRecommendedLayouts,
  loadRecommendedLayoutData,
  loadRecommendedLayoutManifest,
  matchRecommendedLayoutDeviceType,
  resolveRecommendedLayout,
} from "@foxglove/studio-base/services/RecommendedLayouts";

const selectRecord = (state: CoreDataStore) => state.record;
const selectShowtUrlKey = (state: CoreDataStore) => state.showtUrlKey;
const selectRecordId = (state: CoreDataStore) => state.externalInitConfig?.recordId;
const selectDataSource = (state: CoreDataStore) => state.dataSource;
const selectDirectPlaybackTopics = (state: CoreDataStore) => state.directPlaybackTopics;
const RECOMMENDED_LAYOUTS_FEATURE_FLAG = "honeybee_recommended_layouts";

export default function RecommendedLayoutProvider({
  children,
  enabled = true,
}: PropsWithChildren<{ enabled?: boolean }>): React.JSX.Element {
  const consoleApi = useConsoleApi();
  const record = useCoreData(selectRecord);
  const showtUrlKey = useCoreData(selectShowtUrlKey);
  const recordId = useCoreData(selectRecordId);
  const dataSource = useCoreData(selectDataSource);
  const directPlaybackTopics = useCoreData(selectDirectPlaybackTopics);
  const hasSelectedDataSourceRef = useRef(dataSource != undefined);
  const [state, setState] = useState<RecommendedLayoutState>({ status: "loading", layouts: [] });
  const currentRecord = record.loading ? undefined : record.value;
  const hasCurrentRecord = currentRecord != undefined;
  const deviceTypeValue = currentRecord?.customMetadata?.attributes["deviceType"];
  const deviceType =
    deviceTypeValue?.kind.case === "stringValue" ? deviceTypeValue.kind.value : undefined;

  useEffect(() => {
    if (!enabled) {
      setState({ status: "ready", layouts: [] });
      return;
    }

    if (dataSource != undefined) {
      hasSelectedDataSourceRef.current = true;
    }
    const isRecordPlayback =
      dataSource?.type === "connection" && dataSource.id === "coscene-data-platform";
    const dataSourceKey =
      typeof dataSource?.params?.key === "string" && dataSource.params.key.length > 0
        ? dataSource.params.key
        : undefined;
    const hasPlaybackKey =
      showtUrlKey != undefined || directPlaybackTopics != undefined || dataSourceKey != undefined;

    if (!recordId) {
      if (isRecordPlayback && hasPlaybackKey) {
        // The static recommended-layouts manifest does not depend on externalInitConfig.recordId;
        // warm and cache it immediately once a record playback source and key are selected.
        void loadRecommendedLayoutManifest().catch(() => {});
      }
      setState({ status: "ready", layouts: [] });
      return;
    }
    if (!isRecordPlayback) {
      const isRecordPlaybackInitializing =
        dataSource == undefined &&
        !hasSelectedDataSourceRef.current &&
        (record.loading || showtUrlKey != undefined);
      setState(
        isRecordPlaybackInitializing
          ? { status: "loading", layouts: [] }
          : { status: "ready", layouts: [] },
      );
      return;
    }

    if (record.loading || !showtUrlKey) {
      // The static recommended-layouts manifest does not depend on record metadata or topics.
      // Warm and cache it immediately once the record key is known so it overlaps with getRecord().
      if (hasPlaybackKey) {
        void loadRecommendedLayoutManifest().catch(() => {});
      }
      setState({ status: "loading", layouts: [] });
      return;
    }
    if (!hasCurrentRecord) {
      setState({ status: "ready", layouts: [] });
      return;
    }

    if (!deviceType) {
      setState({ status: "ready", layouts: [] });
      return;
    }

    const matchingDirectTopics =
      directPlaybackTopics?.key === showtUrlKey ? directPlaybackTopics : undefined;
    if (matchingDirectTopics?.status === "loading") {
      void loadRecommendedLayoutManifest().catch(() => {});
      setState({ status: "loading", layouts: [] });
      return;
    }
    const directTopicsForTransport =
      matchingDirectTopics?.status === "ready" ? matchingDirectTopics.topics : undefined;

    let cancelled = false;
    setState({ status: "loading", layouts: [] });
    const resolve = async () => {
      const manifest = await loadRecommendedLayoutManifest();
      const match = matchRecommendedLayoutDeviceType(manifest, deviceType);
      if (!match) {
        return { status: "ready", layouts: [] } as const;
      }

      const layouts = listRecommendedLayouts(manifest, match);
      if (layouts.length === 0) {
        return { status: "ready", robot: match.robot, layouts } as const;
      }

      const topicSchemas =
        directTopicsForTransport ?? (await consoleApi.topics(showtUrlKey)).metaData;
      const transport = hasCompressedVideoTopic(topicSchemas) ? "h264" : "default";
      const resolvedAutomaticLayout = resolveRecommendedLayout(manifest, match, transport);
      const automaticLayout = resolvedAutomaticLayout
        ? (layouts.find((layout) => layout.id === resolvedAutomaticLayout.id) ??
          resolvedAutomaticLayout)
        : undefined;
      return { status: "ready", robot: match.robot, layouts, automaticLayout } as const;
    };

    const resolveWithRetry = async () => {
      try {
        return await resolve();
      } catch {
        return await resolve();
      }
    };

    void resolveWithRetry()
      .then((nextState) => {
        if (!cancelled) {
          setState(nextState);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({
            status: "error",
            layouts: [],
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    consoleApi,
    dataSource,
    deviceType,
    directPlaybackTopics,
    enabled,
    hasCurrentRecord,
    record.loading,
    recordId,
    showtUrlKey,
  ]);

  const loadLayout = useCallback(loadRecommendedLayoutData, []);
  const value = useMemo(() => ({ ...state, loadLayout }), [loadLayout, state]);
  return (
    <RecommendedLayoutContext.Provider value={value}>{children}</RecommendedLayoutContext.Provider>
  );
}

export function GrowthBookRecommendedLayoutProvider({
  children,
  enabled,
}: PropsWithChildren<{ enabled?: boolean }>): React.JSX.Element {
  const growthBookEnabled = useFeatureIsOnWithConfig(RECOMMENDED_LAYOUTS_FEATURE_FLAG, {
    fallback: false,
  });

  return (
    <RecommendedLayoutProvider enabled={enabled ?? growthBookEnabled}>
      {children}
    </RecommendedLayoutProvider>
  );
}
