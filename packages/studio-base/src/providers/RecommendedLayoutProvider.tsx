// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from "react";

import {
  type MessagePipelineContext,
  useMessagePipeline,
} from "@foxglove/studio-base/components/MessagePipeline";
import { CoreDataStore, useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import { usePlayerSelection } from "@foxglove/studio-base/context/PlayerSelectionContext";
import {
  RecommendedLayoutContext,
  type RecommendedLayoutState,
} from "@foxglove/studio-base/context/RecommendedLayoutContext";
import { PlayerPresence } from "@foxglove/studio-base/players/types";
import { useFeatureIsOnWithConfig } from "@foxglove/studio-base/providers/GrowthBookProvider";
import {
  hasCompressedVideoTopic,
  listRecommendedLayouts,
  loadRecommendedLayoutData,
  loadRecommendedLayoutManifest,
  matchRecommendedLayoutDeviceType,
  resolveRecommendedLayout,
  type RecommendedLayoutDescriptor,
  type RecommendedLayoutManifest,
  type RecommendedLayoutMatch,
  type RecommendedLayoutTransport,
} from "@foxglove/studio-base/services/RecommendedLayouts";

const selectRecord = (state: CoreDataStore) => state.record;
const selectShowtUrlKey = (state: CoreDataStore) => state.showtUrlKey;
const selectRecordId = (state: CoreDataStore) => state.externalInitConfig?.recordId;
const selectDataSource = (state: CoreDataStore) => state.dataSource;
const selectPlayerPresence = (ctx: MessagePipelineContext) => ctx.playerState.presence;
const selectPlayerSourceId = (ctx: MessagePipelineContext) => ctx.playerState.urlState?.sourceId;
const selectPlayerUrlKey = (ctx: MessagePipelineContext) =>
  ctx.playerState.urlState?.parameters?.key;
const selectPlayerTopics = (ctx: MessagePipelineContext) => ctx.playerState.activeData?.topics;
const selectPlayerHasCompressedVideoTopic = (ctx: MessagePipelineContext) =>
  ctx.playerState.activeData?.hasCompressedVideoTopic;
const RECOMMENDED_LAYOUTS_FEATURE_FLAG = "honeybee_recommended_layouts";

export const RecommendedLayoutEnabledOverrideContext = createContext<boolean | undefined>(
  undefined,
);

type ManifestResolutionState =
  | { status: "loading" }
  | { status: "error"; error: Error }
  | {
      status: "ready";
      manifest?: RecommendedLayoutManifest;
      match?: RecommendedLayoutMatch;
      layouts: RecommendedLayoutDescriptor[];
    };

export default function RecommendedLayoutProvider({
  children,
  enabled = true,
}: PropsWithChildren<{ enabled?: boolean }>): React.JSX.Element {
  const record = useCoreData(selectRecord);
  const showtUrlKey = useCoreData(selectShowtUrlKey);
  const recordId = useCoreData(selectRecordId);
  const dataSource = useCoreData(selectDataSource);
  const { selectedSource, sourceError } = usePlayerSelection();
  const playerPresence = useMessagePipeline(selectPlayerPresence);
  const playerSourceId = useMessagePipeline(selectPlayerSourceId);
  const playerUrlKey = useMessagePipeline(selectPlayerUrlKey);
  const playerTopics = useMessagePipeline(selectPlayerTopics);
  const playerHasCompressedVideoTopic = useMessagePipeline(selectPlayerHasCompressedVideoTopic);

  const hasSelectedDataSourceRef = useRef(dataSource != undefined || selectedSource != undefined);
  const [manifestState, setManifestState] = useState<ManifestResolutionState>({
    status: "loading",
  });
  const currentRecord = record.loading ? undefined : record.value;
  const hasCurrentRecord = currentRecord != undefined;
  const deviceTypeValue = currentRecord?.customMetadata?.attributes["deviceType"];
  const deviceType =
    deviceTypeValue?.kind.case === "stringValue" ? deviceTypeValue.kind.value : undefined;

  useEffect(() => {
    if (!enabled) {
      setManifestState({ status: "ready", layouts: [] });
      return;
    }

    if (dataSource != undefined || selectedSource != undefined) {
      hasSelectedDataSourceRef.current = true;
    }
    const isRecordPlayback =
      dataSource?.type === "connection" && dataSource.id === "coscene-data-platform";
    const dataSourceKey =
      typeof dataSource?.params?.key === "string" && dataSource.params.key.length > 0
        ? dataSource.params.key
        : undefined;
    const hasPlaybackKey = showtUrlKey != undefined || dataSourceKey != undefined;

    if (!recordId) {
      if (isRecordPlayback && hasPlaybackKey) {
        // The static recommended-layouts manifest does not depend on externalInitConfig.recordId;
        // warm and cache it immediately once a record playback source and key are selected.
        void loadRecommendedLayoutManifest().catch(() => {});
      }
      setManifestState({ status: "ready", layouts: [] });
      return;
    }
    if (
      sourceError != undefined &&
      (isRecordPlayback || selectedSource?.id === "coscene-data-platform")
    ) {
      setManifestState({ status: "error", error: sourceError });
      return;
    }
    if (!isRecordPlayback) {
      const isRecordPlaybackInitializing =
        dataSource == undefined &&
        !hasSelectedDataSourceRef.current &&
        (record.loading || showtUrlKey != undefined);
      setManifestState(
        isRecordPlaybackInitializing ? { status: "loading" } : { status: "ready", layouts: [] },
      );
      return;
    }

    if (record.loading || !showtUrlKey) {
      // The static recommended-layouts manifest does not depend on record metadata or topics.
      // Warm and cache it immediately once the record key is known so it overlaps with getRecord().
      if (hasPlaybackKey) {
        void loadRecommendedLayoutManifest().catch(() => {});
      }
      setManifestState({ status: "loading" });
      return;
    }
    if (!hasCurrentRecord) {
      setManifestState({ status: "ready", layouts: [] });
      return;
    }

    if (!deviceType) {
      setManifestState({ status: "ready", layouts: [] });
      return;
    }

    let cancelled = false;
    setManifestState({ status: "loading" });
    const resolveManifest = async (): Promise<ManifestResolutionState> => {
      const manifest = await loadRecommendedLayoutManifest();
      const match = matchRecommendedLayoutDeviceType(manifest, deviceType);
      if (!match) {
        return { status: "ready", layouts: [] };
      }

      const layouts = listRecommendedLayouts(manifest, match);
      return { status: "ready", manifest, match, layouts };
    };

    const resolveWithRetry = async () => {
      try {
        return await resolveManifest();
      } catch {
        return await resolveManifest();
      }
    };

    void resolveWithRetry()
      .then((nextState) => {
        if (!cancelled) {
          setManifestState(nextState);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setManifestState({
            status: "error",
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    dataSource,
    deviceType,
    enabled,
    hasCurrentRecord,
    record.loading,
    recordId,
    selectedSource,
    showtUrlKey,
    sourceError,
  ]);

  const isMatchingPlayer =
    playerSourceId === "coscene-data-platform" &&
    showtUrlKey != undefined &&
    playerUrlKey === showtUrlKey;
  const playerTopicsReady =
    isMatchingPlayer &&
    playerTopics != undefined &&
    (playerPresence === PlayerPresence.PRESENT ||
      playerPresence === PlayerPresence.BUFFERING ||
      playerPresence === PlayerPresence.RECONNECTING);
  const playerTopicsStatus: "loading" | "error" | RecommendedLayoutTransport = !isMatchingPlayer
    ? "loading"
    : playerPresence === PlayerPresence.ERROR
      ? "error"
      : playerTopicsReady
        ? (playerHasCompressedVideoTopic ?? hasCompressedVideoTopic(playerTopics))
          ? "h264"
          : "default"
        : "loading";

  const state = useMemo<RecommendedLayoutState>(() => {
    if (manifestState.status === "loading") {
      return { status: "loading", layouts: [] };
    }
    if (manifestState.status === "error") {
      return { status: "error", layouts: [], error: manifestState.error };
    }
    const { manifest, match, layouts } = manifestState;
    if (!manifest || !match) {
      return { status: "ready", layouts: [] };
    }
    if (layouts.length === 0) {
      return { status: "ready", robot: match.robot, layouts };
    }
    if (playerTopicsStatus === "loading") {
      return { status: "loading", layouts: [] };
    }
    if (playerTopicsStatus === "error") {
      return {
        status: "error",
        layouts: [],
        error: new Error("Failed to load record topics from active player"),
      };
    }

    const resolvedAutomaticLayout = resolveRecommendedLayout(manifest, match, playerTopicsStatus);
    const automaticLayout = resolvedAutomaticLayout
      ? (layouts.find((layout) => layout.id === resolvedAutomaticLayout.id) ??
        resolvedAutomaticLayout)
      : undefined;
    return { status: "ready", robot: match.robot, layouts, automaticLayout };
  }, [manifestState, playerTopicsStatus]);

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
  const enabledOverride = useContext(RecommendedLayoutEnabledOverrideContext);
  const growthBookEnabled = useFeatureIsOnWithConfig(RECOMMENDED_LAYOUTS_FEATURE_FLAG, {
    fallback: false,
  });

  return (
    <RecommendedLayoutProvider enabled={enabled ?? enabledOverride ?? growthBookEnabled}>
      {children}
    </RecommendedLayoutProvider>
  );
}
