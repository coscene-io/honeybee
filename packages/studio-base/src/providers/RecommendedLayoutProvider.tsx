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
import {
  CoreDataStore,
  type ExternalInitConfig,
  useCoreData,
} from "@foxglove/studio-base/context/CoreDataContext";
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
const selectExternalInitConfig = (state: CoreDataStore) => state.externalInitConfig;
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
  | { status: "idle" }
  | { status: "loading"; deviceType: string }
  | { status: "error"; deviceType: string; error: Error }
  | {
      status: "ready";
      deviceType: string;
      manifest?: RecommendedLayoutManifest;
      match?: RecommendedLayoutMatch;
      layouts: RecommendedLayoutDescriptor[];
    };

function getExpectedRecordName(
  externalInitConfig: ExternalInitConfig | undefined,
): string | undefined {
  if (
    externalInitConfig?.warehouseId &&
    externalInitConfig.projectId &&
    externalInitConfig.recordId
  ) {
    return `warehouses/${externalInitConfig.warehouseId}/projects/${externalInitConfig.projectId}/records/${externalInitConfig.recordId}`;
  }
  const firstFile = externalInitConfig?.files?.[0];
  if (firstFile != undefined && "recordName" in firstFile && firstFile.recordName) {
    return firstFile.recordName;
  }
  return undefined;
}

function doesRecordMatchConfig(
  recordValue: { name?: string },
  externalInitConfig: ExternalInitConfig | undefined,
): boolean {
  const expectedRecordName = getExpectedRecordName(externalInitConfig);
  if (expectedRecordName != undefined) {
    return recordValue.name === expectedRecordName;
  }
  const recordId = externalInitConfig?.recordId;
  if (recordId != undefined && recordValue.name) {
    return recordValue.name.endsWith(`/records/${recordId}`);
  }
  return true;
}

export default function RecommendedLayoutProvider({
  children,
  enabled = true,
}: PropsWithChildren<{ enabled?: boolean }>): React.JSX.Element {
  const record = useCoreData(selectRecord);
  const showtUrlKey = useCoreData(selectShowtUrlKey);
  const externalInitConfig = useCoreData(selectExternalInitConfig);
  const recordId = externalInitConfig?.recordId;
  const dataSource = useCoreData(selectDataSource);
  const { selectedSource, sourceError } = usePlayerSelection();
  const playerPresence = useMessagePipeline(selectPlayerPresence);
  const playerSourceId = useMessagePipeline(selectPlayerSourceId);
  const playerUrlKey = useMessagePipeline(selectPlayerUrlKey);
  const playerTopics = useMessagePipeline(selectPlayerTopics);
  const playerHasCompressedVideoTopic = useMessagePipeline(selectPlayerHasCompressedVideoTopic);

  const hasSelectedDataSourceRef = useRef(dataSource != undefined || selectedSource != undefined);
  const [manifestState, setManifestState] = useState<ManifestResolutionState>({
    status: "idle",
  });
  const isRecordStale =
    !record.loading &&
    record.value != undefined &&
    !doesRecordMatchConfig(record.value, externalInitConfig);
  const currentRecord = record.loading || isRecordStale ? undefined : record.value;
  const hasCurrentRecord = currentRecord != undefined;
  const deviceTypeValue = currentRecord?.customMetadata?.attributes["deviceType"];
  const deviceType =
    deviceTypeValue?.kind.case === "stringValue" ? deviceTypeValue.kind.value : undefined;

  const isRecordPlayback =
    dataSource?.type === "connection" && dataSource.id === "coscene-data-platform";
  const activeSelectionKey = isRecordPlayback ? dataSource.params?.key : undefined;
  const isSelectionKeyMismatched =
    activeSelectionKey != undefined && showtUrlKey !== activeSelectionKey;
  const hasSelectedDataSource =
    hasSelectedDataSourceRef.current || dataSource != undefined || selectedSource != undefined;
  const recordPlaybackSourceError =
    isRecordPlayback || selectedSource?.id === "coscene-data-platform" ? sourceError : undefined;
  const isRecordPlaybackInitializing =
    dataSource == undefined &&
    !hasSelectedDataSource &&
    (record.loading || showtUrlKey != undefined);
  const dataSourceKey =
    typeof dataSource?.params?.key === "string" && dataSource.params.key.length > 0
      ? dataSource.params.key
      : undefined;
  const hasPlaybackKey = showtUrlKey != undefined || dataSourceKey != undefined;

  useEffect(() => {
    if (dataSource != undefined || selectedSource != undefined) {
      hasSelectedDataSourceRef.current = true;
    }

    if (
      !enabled ||
      !recordId ||
      recordPlaybackSourceError != undefined ||
      !isRecordPlayback ||
      record.loading ||
      !showtUrlKey ||
      isSelectionKeyMismatched ||
      isRecordStale ||
      !hasCurrentRecord ||
      !deviceType
    ) {
      // The static recommended-layouts manifest does not depend on externalInitConfig.recordId,
      // record metadata, or topics. Warm and cache it immediately once a record playback source
      // and key are selected so it overlaps with syncBaseInfo and getRecord().
      if (
        enabled &&
        isRecordPlayback &&
        hasPlaybackKey &&
        recordPlaybackSourceError == undefined &&
        (!recordId || record.loading || !showtUrlKey)
      ) {
        void loadRecommendedLayoutManifest().catch(() => {});
      }
      setManifestState((prev) => (prev.status === "idle" ? prev : { status: "idle" }));
      return;
    }

    let cancelled = false;
    setManifestState({ status: "loading", deviceType });
    const resolveManifest = async (): Promise<ManifestResolutionState> => {
      const manifest = await loadRecommendedLayoutManifest();
      const match = matchRecommendedLayoutDeviceType(manifest, deviceType);
      if (!match) {
        return { status: "ready", deviceType, layouts: [] };
      }

      const layouts = listRecommendedLayouts(manifest, match);
      return { status: "ready", deviceType, manifest, match, layouts };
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
            deviceType,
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
    hasPlaybackKey,
    isRecordPlayback,
    isRecordStale,
    isSelectionKeyMismatched,
    record.loading,
    recordId,
    recordPlaybackSourceError,
    selectedSource,
    showtUrlKey,
  ]);

  const expectedPlayerKey = activeSelectionKey ?? showtUrlKey;
  const isMatchingPlayer =
    playerSourceId === "coscene-data-platform" &&
    expectedPlayerKey != undefined &&
    showtUrlKey === expectedPlayerKey &&
    playerUrlKey === expectedPlayerKey;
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
    if (!enabled || !recordId) {
      return { status: "ready", layouts: [] };
    }
    if (recordPlaybackSourceError != undefined) {
      return { status: "error", layouts: [], error: recordPlaybackSourceError };
    }
    if (!isRecordPlayback) {
      return isRecordPlaybackInitializing
        ? { status: "loading", layouts: [] }
        : { status: "ready", layouts: [] };
    }
    if (record.loading || !showtUrlKey || isSelectionKeyMismatched || isRecordStale) {
      return { status: "loading", layouts: [] };
    }
    if (!hasCurrentRecord || !deviceType) {
      return { status: "ready", layouts: [] };
    }
    if (
      manifestState.status === "idle" ||
      manifestState.deviceType !== deviceType ||
      manifestState.status === "loading"
    ) {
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
  }, [
    deviceType,
    enabled,
    hasCurrentRecord,
    isRecordPlayback,
    isRecordPlaybackInitializing,
    isRecordStale,
    isSelectionKeyMismatched,
    manifestState,
    playerTopicsStatus,
    record.loading,
    recordId,
    recordPlaybackSourceError,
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
