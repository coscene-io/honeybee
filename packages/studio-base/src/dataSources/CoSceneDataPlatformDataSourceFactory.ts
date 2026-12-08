// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { t } from "i18next";

import Logger from "@foxglove/log";
import {
  getReadAheadDurationDefaultTime,
  getRequestWindowDefaultTime,
} from "@foxglove/studio-base/constants/appSettingsDefaults";
import {
  IDataSourceFactory,
  DataSourceFactoryInitializeArgs,
} from "@foxglove/studio-base/context/PlayerSelectionContext";
import { IterablePlayer, WorkerIterableSource } from "@foxglove/studio-base/players/IterablePlayer";
import {
  findMatchingShardProfilePreference,
  loadShardProfilePreference,
  manifestProfileOptions,
  RAW_PROFILE,
} from "@foxglove/studio-base/players/IterablePlayer/coScene-shard-manifest/profilePreference";
import type {
  ManifestProfile,
  ShardProfileOption,
} from "@foxglove/studio-base/players/IterablePlayer/coScene-shard-manifest/profilePreference";
import { Player } from "@foxglove/studio-base/players/types";
import {
  getAppConfig,
  getDomainConfig,
  getWebBasePathname,
} from "@foxglove/studio-base/util/appConfig";
import { parseAppURLState } from "@foxglove/studio-base/util/appURLState";
import {
  MANIFEST_URL_PARAM,
  SHARD_MODE_RAW,
  SHARD_MODE_PARAM,
} from "@foxglove/studio-base/util/shardManifestUrlParams";

import {
  createDirectMiniMcapPlayer,
  generateValidatedFileDownloadUrl,
  isDirectMiniMcapEnabled,
  presignDirectMiniMcapCandidates,
  resolveDirectMiniMcapCandidates,
  type DirectMiniMcapCandidatesResolution,
} from "./createDirectMiniMcapPlayer";
import { createShardManifestPlayer, definedUrlParams } from "./createShardManifestPlayer";
import { buildManifestUrl, getManifestStorageBaseUrl, manifestExists } from "./manifestStorage";

export { buildManifestUrl } from "./manifestStorage";

const log = Logger.getLogger(__filename);

interface MinimalManifest {
  profiles?: ManifestProfile[];
}

async function fetchShardProfileOptions(manifestUrl: string): Promise<ShardProfileOption[]> {
  try {
    const response = await fetch(manifestUrl);
    if (!response.ok) {
      return [];
    }
    const manifest = (await response.json()) as MinimalManifest;
    return manifestProfileOptions(manifest.profiles ?? []);
  } catch {
    return [];
  }
}

function withProfile(
  args: DataSourceFactoryInitializeArgs,
  profile: string | undefined,
): DataSourceFactoryInitializeArgs {
  if (profile == undefined) {
    return args;
  }
  return { ...args, params: { ...args.params, profile } };
}

function notifyDirectPlaybackTopicsFallback(args: DataSourceFactoryInitializeArgs): void {
  const key = args.params?.key;
  if (key != undefined && key.length > 0) {
    args.onDirectPlaybackTopics?.({ key, status: "fallback" });
  }
}

class CoSceneDataPlatformDataSourceFactory implements IDataSourceFactory {
  public id = "coscene-data-platform";
  public type: IDataSourceFactory["type"] = "connection";
  public displayName = t("openDialog:coSceneDataPlatform");
  public iconName: IDataSourceFactory["iconName"] = "FileASPX";
  public hidden = false;
  public description = t("openDialog:coSceneDataPlatformDesc");
  public needLogin = true;

  #domainConfig = getDomainConfig();
  #webBasePathname = getWebBasePathname();

  public formConfig = {
    fields: [
      {
        id: "url",
        label: t("openDialog:dataPlatformUrl"),
        placeholder: `https://${
          this.#domainConfig.webDomain
        }${this.#webBasePathname}?ds=coscene-data-platform&ds.key=example_key`,
        validate: (newValue: string): Error | undefined => {
          try {
            const url = new URL(newValue);
            if (url.hostname !== this.#domainConfig.webDomain) {
              return new Error(
                t("openDialog:onlySupportDomain", {
                  domain: this.#domainConfig.webDomain,
                }),
              );
            }
            if (url.pathname !== this.#webBasePathname) {
              return new Error(
                t("openDialog:urlPathnameMustBeViz", { path: this.#webBasePathname }),
              );
            }

            const parsedUrl = parseAppURLState(url);
            if (parsedUrl?.ds !== "coscene-data-platform") {
              return new Error(t("openDialog:dataSourceMustBeCosSceneDataPlatform"));
            }

            if (parsedUrl.dsParams?.key == undefined) {
              return new Error(t("openDialog:dataSourceParamsKeyIsRequired"));
            }

            return undefined;
          } catch {
            return new Error(t("openDialog:enterAValidUrl"));
          }
        },
      },
    ],
  };

  public async initialize(args: DataSourceFactoryInitializeArgs): Promise<Player | undefined> {
    const consoleApi = args.consoleApi;

    if (!consoleApi) {
      console.error("coscene-data-platform initialize: consoleApi is undefined");
      return;
    }

    const appConfig = getAppConfig();
    const objectStorageBaseUrl = getManifestStorageBaseUrl(
      args.manifestStorageSource,
      appConfig.OBJECT_STORAGE_BASE_URL,
    );
    const { projectId, recordId } = consoleApi.getApiBaseInfo();
    const requestedProfile = args.params?.profile;

    const manifestUrl =
      objectStorageBaseUrl && projectId && recordId
        ? buildManifestUrl(objectStorageBaseUrl, projectId, recordId)
        : undefined;

    if (requestedProfile === RAW_PROFILE) {
      notifyDirectPlaybackTopicsFallback(args);
      return await this.#createDataPlatformPlayer(args, manifestUrl);
    }

    const directEnabled = isDirectMiniMcapEnabled({
      params: args.params,
      configEnabled: appConfig.DIRECT_MINI_MCAP_ENABLED,
    });

    // When both manifest probing and direct mini.mcap are active, run `manifestExists` and
    // record file discovery (`listFiles` / `getFile`) in parallel to avoid an extra serial RTT
    // on records without `manifest.json`, while preserving ShardManifest's higher priority.
    const manifestExistsPromise =
      manifestUrl != undefined ? manifestExists(manifestUrl) : undefined;
    const directCandidatesPromise = directEnabled
      ? resolveDirectMiniMcapCandidates({
          consoleApi,
          params: args.params,
          externalInitConfig: args.externalInitConfig,
          enabled: true,
        })
      : undefined;

    if (manifestUrl != undefined && manifestExistsPromise != undefined) {
      if (await manifestExistsPromise) {
        notifyDirectPlaybackTopicsFallback(args);
        const profile = await this.#resolveManifestProfile(manifestUrl, requestedProfile);
        if (profile === RAW_PROFILE) {
          return await this.#createDataPlatformPlayer(withProfile(args, profile), manifestUrl);
        }
        // Manifest playback reads directly from object storage and is intentionally
        // not subject to the OUTBOUND_TRAFFIC entitlement check for now.
        return this.#createShardManifestPlayer(withProfile(args, profile), manifestUrl);
      }
    }

    if (directCandidatesPromise != undefined) {
      const directResult = await this.#tryCreateDirectMiniMcapPlayer(args, directCandidatesPromise);
      if (directResult.handled) {
        return directResult.player;
      }
    }

    notifyDirectPlaybackTopicsFallback(args);
    return await this.#createDataPlatformPlayer(args);
  }

  async #tryCreateDirectMiniMcapPlayer(
    args: DataSourceFactoryInitializeArgs,
    candidatesPromise: Promise<DirectMiniMcapCandidatesResolution>,
  ): Promise<{ handled: boolean; player?: Player }> {
    const consoleApi = args.consoleApi;
    if (!consoleApi) {
      return { handled: false };
    }

    const candidatesResolution = await candidatesPromise;
    if (candidatesResolution.status === "fallback") {
      if (
        candidatesResolution.reason === "file-lookup-failed" ||
        candidatesResolution.reason === "invalid-file-size"
      ) {
        log.warn(
          `Direct mini.mcap playback unavailable (${candidatesResolution.reason}); falling back to getStreams`,
          candidatesResolution.detail,
        );
      } else {
        log.debug(
          `Skipping direct mini.mcap playback (${candidatesResolution.reason}); falling back to getStreams`,
          candidatesResolution.detail,
        );
      }
      return { handled: false };
    }

    const resolution = await presignDirectMiniMcapCandidates({
      consoleApi,
      candidates: candidatesResolution.candidates,
    });
    if (resolution.status === "fallback") {
      if (resolution.reason === "presign-failed") {
        log.warn(
          `Direct mini.mcap playback unavailable (${resolution.reason}); falling back to getStreams`,
          resolution.detail,
        );
      } else {
        log.debug(
          `Skipping direct mini.mcap playback (${resolution.reason}); falling back to getStreams`,
          resolution.detail,
        );
      }
      return { handled: false };
    }

    if (args.checkOutboundTrafficEntitlement?.() === false) {
      notifyDirectPlaybackTopicsFallback(args);
      return { handled: true, player: undefined };
    }

    const key = args.params?.key;
    const ensureSyncMedia =
      key != undefined && key.length > 0
        ? async (abortSignal?: AbortSignal) => {
            if (typeof consoleApi.ensureSyncMedia === "function") {
              if (abortSignal != undefined) {
                await consoleApi.ensureSyncMedia(key, { abortSignal });
              } else {
                await consoleApi.ensureSyncMedia(key);
              }
            } else if (typeof consoleApi.waitForSyncMedia === "function") {
              if (abortSignal != undefined) {
                await consoleApi.waitForSyncMedia(key, { abortSignal });
              } else {
                await consoleApi.waitForSyncMedia(key);
              }
            } else if (typeof consoleApi.syncMedia === "function") {
              await consoleApi.syncMedia(abortSignal != undefined ? { key, abortSignal } : { key });
            }
          }
        : undefined;

    const baseUrl = consoleApi.getBaseUrl();
    const bffUrl = consoleApi.getBffUrl();
    const auth = consoleApi.getAuthHeader();
    const baseInfo = consoleApi.getApiBaseInfo();
    const requestWindow = args.requestWindow ?? getRequestWindowDefaultTime();

    const miniFile = candidatesResolution.candidates.miniFile;
    const pairedRawFile = candidatesResolution.candidates.pairedRawFile;
    const refreshMiniUrl = async (abortSignal?: AbortSignal) =>
      await generateValidatedFileDownloadUrl(
        consoleApi,
        miniFile,
        abortSignal != undefined ? { abortSignal } : undefined,
      );
    const refreshPairedRawUrl =
      pairedRawFile != undefined
        ? async (abortSignal?: AbortSignal) =>
            await generateValidatedFileDownloadUrl(
              consoleApi,
              pairedRawFile,
              abortSignal != undefined ? { abortSignal } : undefined,
            )
        : undefined;

    try {
      const { player, initResult } = await createDirectMiniMcapPlayer({
        metricsCollector: args.metricsCollector,
        sourceId: this.id,
        target: resolution.target,
        urlParams: args.params,
        readAheadDuration: args.readAheadDuration,
        requestWindow,
        enablePlaybackSpillCache: args.enablePlaybackSpillCache === true,
        dataPlatformApi: {
          baseUrl,
          bffUrl,
          auth,
        },
        dataPlatformParams: { ...args.params, ...baseInfo },
        ensureSyncMedia,
        refreshMiniUrl,
        refreshPairedRawUrl,
      });

      if (key != undefined && key.length > 0) {
        args.onDirectPlaybackTopics?.({
          key,
          status: "ready",
          topics: initResult.topics.map((topic) => ({
            name: topic.name,
            schemaName: topic.schemaName,
          })),
        });
      }

      log.info(
        resolution.target.pairedRawFile != undefined
          ? `Using hybrid direct object-storage playback for paired mini.mcap: ${resolution.target.displayName} (${resolution.target.sizeBytes} bytes) + raw ${resolution.target.pairedRawFile.displayName}`
          : `Using direct object-storage playback for mini.mcap: ${resolution.target.displayName} (${resolution.target.sizeBytes} bytes)`,
      );

      return {
        handled: true,
        player,
      };
    } catch (error) {
      log.warn(
        `Direct mini.mcap preinitialization failed for ${resolution.target.displayName}; falling back to getStreams:`,
        error,
      );
      return { handled: false };
    }
  }

  async #resolveManifestProfile(
    manifestUrl: string,
    requestedProfile: string | undefined,
  ): Promise<string | undefined> {
    const preference = loadShardProfilePreference();
    if (requestedProfile == undefined && preference?.value === RAW_PROFILE) {
      return RAW_PROFILE;
    }
    if (preference == undefined && requestedProfile != undefined) {
      return requestedProfile;
    }
    if (preference == undefined) {
      return undefined;
    }

    const options = await fetchShardProfileOptions(manifestUrl);
    if (
      requestedProfile != undefined &&
      options.some((option) => option.value === requestedProfile)
    ) {
      return requestedProfile;
    }

    return findMatchingShardProfilePreference(options, preference)?.value ?? requestedProfile;
  }

  async #createDataPlatformPlayer(
    args: DataSourceFactoryInitializeArgs,
    manifestUrl?: string,
  ): Promise<Player | undefined> {
    const consoleApi = args.consoleApi;
    const requestWindow = args.requestWindow ?? getRequestWindowDefaultTime();
    const readAheadDuration = args.readAheadDuration ?? getReadAheadDurationDefaultTime();

    if (!consoleApi) {
      console.error("coscene-data-platform initialize: consoleApi is undefined");
      return;
    }

    if (args.checkOutboundTrafficEntitlement?.() === false) {
      return;
    }

    const key = args.params?.key;
    if (key != undefined && key.length > 0 && typeof consoleApi.waitForSyncMedia === "function") {
      await consoleApi.waitForSyncMedia(key);
    }

    const baseUrl = consoleApi.getBaseUrl();
    const bffUrl = consoleApi.getBffUrl();
    const auth = consoleApi.getAuthHeader();
    const baseInfo = consoleApi.getApiBaseInfo();

    const source = new WorkerIterableSource({
      initWorker: () => {
        return new Worker(
          new URL(
            "@foxglove/studio-base/players/IterablePlayer/coScene-data-platform/DataPlatformIterableSource.worker",
            import.meta.url,
          ),
        );
      },
      initArgs: {
        api: {
          baseUrl,
          bffUrl,
          auth,
        },
        params: { ...args.params, ...baseInfo },
        requestWindow,
      },
    });

    const urlParams = definedUrlParams(args.params);
    if (args.params?.profile === RAW_PROFILE && manifestUrl != undefined) {
      urlParams[SHARD_MODE_PARAM] = SHARD_MODE_RAW;
      urlParams[MANIFEST_URL_PARAM] = manifestUrl;
    }

    return new IterablePlayer({
      metricsCollector: args.metricsCollector,
      source,
      sourceId: this.id,
      urlParams,
      readAheadDuration,
      enablePlaybackSpillCache: args.enablePlaybackSpillCache === true,
    });
  }

  #createShardManifestPlayer(
    args: DataSourceFactoryInitializeArgs,
    manifestUrl: string,
  ): Player | undefined {
    const profile = args.params?.profile;
    return createShardManifestPlayer({
      metricsCollector: args.metricsCollector,
      sourceId: this.id,
      manifestUrl,
      profile,
      name: profile ? `Shard manifest (${profile})` : "Shard manifest",
      urlParams: args.params,
      enablePlaybackSpillCache: args.enablePlaybackSpillCache === true,
    });
  }
}

export default CoSceneDataPlatformDataSourceFactory;
