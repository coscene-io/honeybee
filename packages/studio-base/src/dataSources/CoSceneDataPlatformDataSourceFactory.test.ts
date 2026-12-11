// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import { FileSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/file_pb";
import { ListFilesResponseSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/services/file_pb";

import {
  IterablePlayer,
  WorkerIterableSource,
  WorkerSerializedIterableSource,
} from "@foxglove/studio-base/players/IterablePlayer";
import { DataPlatformIterableSource } from "@foxglove/studio-base/players/IterablePlayer/coScene-data-platform/DataPlatformIterableSource";

import CoSceneDataPlatformDataSourceFactory, {
  buildManifestUrl,
} from "./CoSceneDataPlatformDataSourceFactory";
import { DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES } from "./createDirectMiniMcapPlayer";
import {
  COSCENE_VIZ_DATA_BASE_URL,
  ManifestStorageSource,
  getManifestStorageBaseUrl,
} from "./manifestStorage";
import { SHARD_PROFILE_PREFERENCE_STORAGE_KEY } from "../players/IterablePlayer/coScene-shard-manifest/profilePreference";

const mockGetAppConfig = jest.fn();
const mockGetWebBasePathname = jest.fn();

jest.mock("@foxglove/studio-base/util/appConfig", () => ({
  getAppConfig: () => mockGetAppConfig(),
  getDomainConfig: () => ({ webDomain: "dev.coscene.cn" }),
  getWebBasePathname: () => mockGetWebBasePathname(),
}));

const mockPreinitialize = jest.fn();
const mockTerminate = jest.fn();

const mockSetProblem = jest.fn();

jest.mock("@foxglove/studio-base/players/IterablePlayer", () => ({
  IterablePlayer: jest.fn().mockImplementation((options: unknown) => ({
    options,
    setProblem: mockSetProblem,
  })),
  WorkerIterableSource: jest.fn().mockImplementation((options: unknown) => ({
    options,
    preinitialize: mockPreinitialize,
    terminate: mockTerminate,
  })),
  WorkerSerializedIterableSource: jest.fn().mockImplementation((options: unknown) => ({
    options,
  })),
}));

const mockIterablePlayer = IterablePlayer as unknown as jest.Mock;
const mockWorkerIterableSource = WorkerIterableSource as unknown as jest.Mock;
const mockWorkerSerializedIterableSource = WorkerSerializedIterableSource as unknown as jest.Mock;

describe("buildManifestUrl", () => {
  beforeEach(() => {
    mockGetAppConfig.mockReturnValue({
      OBJECT_STORAGE_BASE_URL: "mcap.dev.coscene.cn",
    });
    mockGetWebBasePathname.mockReturnValue("/viz");
    mockIterablePlayer.mockClear();
    mockSetProblem.mockClear();
    mockWorkerIterableSource.mockClear();
    mockWorkerSerializedIterableSource.mockClear();
  });

  it("adds https protocol to object storage base URL without protocol", () => {
    expect(buildManifestUrl("mcap.dev.coscene.cn", "project-id", "record-id")).toBe(
      "https://mcap.dev.coscene.cn/projects/project-id/records/record-id/manifest.json",
    );
  });

  it("keeps existing protocol on object storage base URL", () => {
    expect(buildManifestUrl("http://mcap.dev.coscene.cn", "project-id", "record-id")).toBe(
      "http://mcap.dev.coscene.cn/projects/project-id/records/record-id/manifest.json",
    );
    expect(buildManifestUrl("https://mcap.dev.coscene.cn", "project-id", "record-id")).toBe(
      "https://mcap.dev.coscene.cn/projects/project-id/records/record-id/manifest.json",
    );
  });

  it("trims trailing slashes before appending manifest path", () => {
    expect(buildManifestUrl("mcap.dev.coscene.cn///", "project-id", "record-id")).toBe(
      "https://mcap.dev.coscene.cn/projects/project-id/records/record-id/manifest.json",
    );
  });

  it("builds the fixed coscene viz data manifest URL", () => {
    expect(buildManifestUrl(COSCENE_VIZ_DATA_BASE_URL, "project-id", "record-id")).toBe(
      "https://coscene-viz-data.coscene.io/projects/project-id/records/record-id/manifest.json",
    );
  });

  it("resolves manifest storage selection to the configured base URL", () => {
    expect(getManifestStorageBaseUrl(ManifestStorageSource.Default, "configured.example.com")).toBe(
      "configured.example.com",
    );
    expect(
      getManifestStorageBaseUrl(ManifestStorageSource.CoSceneVizData, "configured.example.com"),
    ).toBe(COSCENE_VIZ_DATA_BASE_URL);
    expect(getManifestStorageBaseUrl(undefined, "configured.example.com")).toBe(
      "configured.example.com",
    );
  });
});

describe("CoSceneDataPlatformDataSourceFactory manifest storage selection", () => {
  const originalFetch = global.fetch;
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );

  beforeEach(() => {
    mockGetAppConfig.mockReturnValue({
      OBJECT_STORAGE_BASE_URL: "default-storage.example.com",
    });
    mockGetWebBasePathname.mockReturnValue("/viz");
    global.fetch = jest.fn().mockResolvedValue({ ok: true });
    mockIterablePlayer.mockClear();
    mockSetProblem.mockClear();
    mockWorkerIterableSource.mockClear();
    mockWorkerSerializedIterableSource.mockClear();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorageDescriptor);
    } else {
      delete (globalThis as Partial<typeof globalThis>).localStorage;
    }
  });

  async function initializeFactory(
    manifestStorageSource?: string,
    params?: Record<string, string | undefined>,
    options?: { enablePlaybackSpillCache?: boolean },
  ) {
    const factory = new CoSceneDataPlatformDataSourceFactory();
    return await factory.initialize({
      metricsCollector: undefined as never,
      params,
      consoleApi: {
        getApiBaseInfo: () => ({ projectId: "project-id", recordId: "record-id" }),
        getAuthHeader: () => "Bearer token",
        getBaseUrl: () => "https://api.example.com",
        getBffUrl: () => "https://bff.example.com",
      } as never,
      manifestStorageSource,
      enablePlaybackSpillCache: options?.enablePlaybackSpillCache,
    });
  }

  it("validates data platform URLs against the configured web base path", () => {
    const field = new CoSceneDataPlatformDataSourceFactory().formConfig.fields[0]!;

    expect(
      field.validate("https://dev.coscene.cn/viz?ds=coscene-data-platform&ds.key=example_key"),
    ).toBeUndefined();
    expect(
      field.validate("https://dev.coscene.cn/?ds=coscene-data-platform&ds.key=example_key")
        ?.message,
    ).toBe("url pathname must be /viz");
  });

  it("supports root data platform URLs when the web base path is root", () => {
    mockGetWebBasePathname.mockReturnValue("/");
    const field = new CoSceneDataPlatformDataSourceFactory().formConfig.fields[0]!;

    expect(
      field.validate("https://dev.coscene.cn/?ds=coscene-data-platform&ds.key=example_key"),
    ).toBeUndefined();
    expect(
      field.validate("https://dev.coscene.cn/viz?ds=coscene-data-platform&ds.key=example_key")
        ?.message,
    ).toBe("url pathname must be /");
  });

  it("uses OBJECT_STORAGE_BASE_URL by default when checking for a manifest", async () => {
    await initializeFactory();

    expect(global.fetch).toHaveBeenCalledWith(
      "https://default-storage.example.com/projects/project-id/records/record-id/manifest.json",
      { method: "HEAD" },
    );
    expect(mockWorkerSerializedIterableSource).toHaveBeenCalledTimes(1);
  });

  it("uses the fixed coscene viz data URL when selected", async () => {
    await initializeFactory(ManifestStorageSource.CoSceneVizData);

    expect(global.fetch).toHaveBeenCalledWith(
      "https://coscene-viz-data.coscene.io/projects/project-id/records/record-id/manifest.json",
      { method: "HEAD" },
    );
    expect(mockWorkerSerializedIterableSource).toHaveBeenCalledTimes(1);
  });

  it("passes the user playback spill setting to manifest playback", async () => {
    await initializeFactory(undefined, undefined, { enablePlaybackSpillCache: true });

    expect(mockIterablePlayer.mock.calls[0]?.[0]).toMatchObject({
      enablePlaybackSpillCache: true,
    });
  });

  it("falls back to the legacy data-platform player when the selected fixed manifest is unavailable", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false });

    await initializeFactory(ManifestStorageSource.CoSceneVizData);

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalledWith(
      "https://default-storage.example.com/projects/project-id/records/record-id/manifest.json",
      { method: "HEAD" },
    );
    expect(mockWorkerSerializedIterableSource).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
    expect(mockIterablePlayer.mock.calls[0]?.[0]).toMatchObject({
      enablePlaybackSpillCache: false,
    });
  });

  it("enables the legacy playback spill cache only when selected by the user", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false });

    await initializeFactory(undefined, undefined, { enablePlaybackSpillCache: true });

    expect(mockIterablePlayer.mock.calls[0]?.[0]).toMatchObject({
      enablePlaybackSpillCache: true,
    });
  });

  it("uses a saved shard profile when the new manifest has a matching profile label", async () => {
    const manifestUrl =
      "https://default-storage.example.com/projects/project-id/records/record-id/manifest.json";
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) =>
          key === SHARD_PROFILE_PREFERENCE_STORAGE_KEY
            ? JSON.stringify({ value: "old-hd", label: "720p @ 15fps" })
            : undefined,
      },
    });
    global.fetch = jest.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return { ok: true } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          profiles: [
            { id: "sd10", modality: "video", label: "480p @ 10fps", params: { h: 480, fps: 10 } },
            { id: "hd15", modality: "video", label: "720p @ 15fps", params: { h: 720, fps: 15 } },
          ],
        }),
      } as Response;
    });

    await initializeFactory();

    expect(global.fetch).toHaveBeenCalledWith(manifestUrl, { method: "HEAD" });
    expect(global.fetch).toHaveBeenCalledWith(manifestUrl);
    expect(mockWorkerSerializedIterableSource.mock.calls[0]?.[0]).toMatchObject({
      initArgs: { params: { url: manifestUrl, profile: "hd15" } },
    });
    expect(mockIterablePlayer.mock.calls[0]?.[0]).toMatchObject({
      urlParams: { profile: "hd15" },
    });
  });

  it("remaps a stale requested profile when localStorage has the matching profile label", async () => {
    const manifestUrl =
      "https://default-storage.example.com/projects/project-id/records/record-id/manifest.json";
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) =>
          key === SHARD_PROFILE_PREFERENCE_STORAGE_KEY
            ? JSON.stringify({ value: "old-hd", label: "720p @ 15fps" })
            : undefined,
      },
    });
    global.fetch = jest.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return { ok: true } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          profiles: [
            { id: "sd10", modality: "video", label: "480p @ 10fps", params: { h: 480, fps: 10 } },
            { id: "hd15", modality: "video", label: "720p @ 15fps", params: { h: 720, fps: 15 } },
          ],
        }),
      } as Response;
    });

    await initializeFactory(undefined, { profile: "old-hd" });

    expect(mockWorkerSerializedIterableSource.mock.calls[0]?.[0]).toMatchObject({
      initArgs: { params: { url: manifestUrl, profile: "hd15" } },
    });
  });

  it("initializes ShardManifest playback without waiting for consoleApi.syncMedia", async () => {
    const syncMedia = jest.fn(async () => {
      await new Promise<void>(() => {});
    });
    const factory = new CoSceneDataPlatformDataSourceFactory();

    const player = await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "record-key" },
      consoleApi: {
        getApiBaseInfo: () => ({ projectId: "project-id", recordId: "record-id" }),
        getAuthHeader: () => "Bearer token",
        getBaseUrl: () => "https://api.example.com",
        getBffUrl: () => "https://bff.example.com",
        syncMedia,
      } as never,
    });

    expect(player).toBeDefined();
    expect(mockWorkerSerializedIterableSource).toHaveBeenCalledTimes(1);
    expect(syncMedia).not.toHaveBeenCalled();
  });

  it("waits for consoleApi.syncMedia before spawning the DataPlatform worker on manifest fallback", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false });
    let resolveSync: (() => void) | undefined;
    const syncMedia = jest.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveSync = resolve;
      });
    });
    const factory = new CoSceneDataPlatformDataSourceFactory();

    const pendingPlayer = factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "record-key" },
      consoleApi: {
        getApiBaseInfo: () => ({ projectId: "project-id", recordId: "record-id" }),
        getAuthHeader: () => "Bearer token",
        getBaseUrl: () => "https://api.example.com",
        getBffUrl: () => "https://bff.example.com",
        syncMedia,
      } as never,
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(syncMedia).toHaveBeenCalledWith({ key: "record-key" });
    expect(mockWorkerIterableSource).not.toHaveBeenCalled();

    resolveSync?.();
    const player = await pendingPlayer;

    expect(player).toBeDefined();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
  });

  it("waits for consoleApi.syncMedia when raw profile bypasses ShardManifest", async () => {
    let resolveSync: (() => void) | undefined;
    const syncMedia = jest.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveSync = resolve;
      });
    });
    const factory = new CoSceneDataPlatformDataSourceFactory();

    const pendingPlayer = factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "record-key", profile: "raw" },
      consoleApi: {
        getApiBaseInfo: () => ({ projectId: "project-id", recordId: "record-id" }),
        getAuthHeader: () => "Bearer token",
        getBaseUrl: () => "https://api.example.com",
        getBffUrl: () => "https://bff.example.com",
        syncMedia,
      } as never,
    });

    await Promise.resolve();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(syncMedia).toHaveBeenCalledWith({ key: "record-key" });
    expect(mockWorkerIterableSource).not.toHaveBeenCalled();

    resolveSync?.();
    const player = await pendingPlayer;

    expect(player).toBeDefined();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
  });
});

describe("CoSceneDataPlatformDataSourceFactory direct mini.mcap fast path", () => {
  const originalFetch = global.fetch;
  const recordName = "warehouses/warehouse-id/projects/project-id/records/record-id";
  const miniFileName = `${recordName}/files/drive.mini.mcap`;
  const preSignedUrl = "https://storage.example.com/drive.mini.mcap?sig=direct";

  beforeEach(() => {
    mockGetAppConfig.mockReturnValue({
      OBJECT_STORAGE_BASE_URL: undefined,
      DIRECT_MINI_MCAP_ENABLED: true,
    });
    mockGetWebBasePathname.mockReturnValue("/viz");
    mockIterablePlayer.mockClear();
    mockSetProblem.mockClear();
    mockWorkerIterableSource.mockClear();
    mockWorkerSerializedIterableSource.mockClear();
    mockPreinitialize.mockReset().mockResolvedValue({
      start: { sec: 1, nsec: 0 },
      end: { sec: 10, nsec: 0 },
      topics: [{ name: "/cam/h264", schemaName: "foxglove.CompressedVideo" }],
      topicStats: new Map(),
      datatypes: new Map(),
      profile: "ros2",
      problems: [],
      publishersByTopic: new Map(),
    });
    mockTerminate.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function mockManifestFetch(options: { manifestExists: boolean }): jest.Mock {
    return jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === "HEAD" && url.endsWith("/manifest.json")) {
        return { ok: options.manifestExists } as Response;
      }
      return { ok: false, status: 404 } as Response;
    });
  }

  function makeConsoleApi(overrides?: Record<string, unknown>) {
    return {
      getApiBaseInfo: () => ({
        warehouseId: "warehouse-id",
        projectId: "project-id",
        recordId: "record-id",
      }),
      getAuthHeader: () => "Bearer token",
      getBaseUrl: () => "https://api.example.com",
      getBffUrl: () => "https://bff.example.com",
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            create(FileSchema, {
              name: miniFileName,
              filename: "drive.mini.mcap",
              sha256: "deadbeef",
              size: 2048n,
            }),
          ],
          nextPageToken: "",
          totalSize: 1n,
        }),
      ),
      generateFileDownloadUrl: jest.fn().mockResolvedValue({ preSignedUrl }),
      waitForSyncMedia: jest.fn().mockResolvedValue(undefined),
      ensureSyncMedia: jest.fn().mockResolvedValue(undefined),
      ...overrides,
    };
  }

  it("routes a single mini.mcap record directly via HybridDirectMiniMcap worker", async () => {
    const consoleApi = makeConsoleApi();
    const factory = new CoSceneDataPlatformDataSourceFactory();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApi as never,
      externalInitConfig: {
        warehouseId: "warehouse-id",
        projectId: "project-id",
        recordId: "record-id",
        files: [{ recordName }],
      },
      enablePlaybackSpillCache: true,
    });

    expect(mockWorkerSerializedIterableSource).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
    expect(mockPreinitialize).toHaveBeenCalledTimes(1);
    expect(mockWorkerIterableSource.mock.calls[0]?.[0]).toMatchObject({
      initArgs: {
        hybridDirectMiniMcap: {
          miniFile: {
            url: preSignedUrl,
            sizeBytes: 2048,
            displayName: "drive.mini.mcap",
          },
          pairedRawFile: undefined,
        },
      },
    });
    expect(mockIterablePlayer.mock.calls[0]?.[0]).toMatchObject({
      sourceId: "coscene-data-platform",
      name: "drive.mini.mcap",
      urlParams: { key: "short-key" },
      enablePlaybackSpillCache: true,
    });
    expect(mockIterablePlayer.mock.calls[0]?.[0]?.urlParams).not.toHaveProperty("url");
    // Fast path never awaits waitForSyncMedia up front
    expect(consoleApi.waitForSyncMedia).not.toHaveBeenCalled();
  });

  it("routes paired <stem>.mcap + <stem>-VBR-crf-23-full.mini.mcap (with metadata.yaml and autolabel/) to Hybrid direct playback", async () => {
    const rawFileName = `${recordName}/files/HY-CJ-260721-10-P2-27.mcap`;
    const pairedMiniFileName = `${recordName}/files/HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap`;
    const rawUrl = "https://storage.example.com/HY-CJ-260721-10-P2-27.mcap?sig=raw";
    const miniUrl =
      "https://storage.example.com/HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap?sig=mini";

    const consoleApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            create(FileSchema, {
              name: rawFileName,
              filename: "HY-CJ-260721-10-P2-27.mcap",
              sha256: "111",
              size: 735_721_472n,
            }),
            create(FileSchema, {
              name: pairedMiniFileName,
              filename: "HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap",
              sha256: "222",
              size: 51_380_224n,
            }),
            create(FileSchema, {
              name: `${recordName}/files/metadata.yaml`,
              filename: "metadata.yaml",
              sha256: "333",
              size: 2099n,
            }),
            create(FileSchema, {
              name: `${recordName}/files/autolabel/`,
              filename: "autolabel/",
              sha256: "",
              size: 0n,
            }),
          ],
          nextPageToken: "",
          totalSize: 4n,
        }),
      ),
      generateFileDownloadUrl: jest.fn(async ({ file }: { file: { name: string } }) => ({
        preSignedUrl: file.name === rawFileName ? rawUrl : miniUrl,
      })),
    });

    const factory = new CoSceneDataPlatformDataSourceFactory();
    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApi as never,
      externalInitConfig: {
        warehouseId: "warehouse-id",
        projectId: "project-id",
        recordId: "record-id",
        files: [{ recordName }],
      },
    });

    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
    const workerCall = mockWorkerIterableSource.mock.calls[0]?.[0] as {
      initArgs: Record<string, unknown>;
      initCallbacks?: {
        ensureSyncMedia?: (requestId?: string) => Promise<void>;
        cancelSyncMedia?: (requestId: string) => void;
        refreshMiniUrl?: (requestId?: string) => Promise<string>;
        cancelRefreshMiniUrl?: (requestId: string) => void;
        refreshPairedRawUrl?: (requestId?: string) => Promise<string>;
        cancelRefreshPairedRawUrl?: (requestId: string) => void;
        reportProblem?: (
          id: string,
          problem: { severity: "warn"; message: string } | undefined,
        ) => void;
      };
    };
    expect(workerCall.initArgs).toMatchObject({
      hybridDirectMiniMcap: {
        miniFile: {
          url: miniUrl,
          sizeBytes: 51_380_224,
          displayName: "HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap",
        },
        pairedRawFile: {
          url: rawUrl,
          sizeBytes: 735_721_472,
          displayName: "HY-CJ-260721-10-P2-27.mcap",
        },
      },
    });

    // Verify lazy raw-only fallback callback delegates to consoleApi.ensureSyncMedia(key)
    await workerCall.initCallbacks?.ensureSyncMedia?.();
    expect(consoleApi.ensureSyncMedia).toHaveBeenCalledWith("short-key");

    // Verify URL refresh callbacks re-sign the respective FileResource
    await expect(workerCall.initCallbacks?.refreshMiniUrl?.()).resolves.toBe(miniUrl);
    await expect(workerCall.initCallbacks?.refreshPairedRawUrl?.()).resolves.toBe(rawUrl);

    // Verify requestId-based Comlink cancellation aborts main-thread ensureSyncMedia and presign signals
    let syncSignal: AbortSignal | undefined;
    consoleApi.ensureSyncMedia.mockImplementationOnce(
      async (_key: string, options?: { abortSignal?: AbortSignal }) => {
        syncSignal = options?.abortSignal;
        await new Promise<void>((_resolve, reject) => {
          options?.abortSignal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
        });
      },
    );
    const pendingSync = workerCall.initCallbacks?.ensureSyncMedia?.("req-sync-1");
    await Promise.resolve();
    expect(syncSignal?.aborted).toBe(false);
    workerCall.initCallbacks?.cancelSyncMedia?.("req-sync-1");
    expect(syncSignal?.aborted).toBe(true);
    await expect(pendingSync).rejects.toThrow("aborted");

    let presignSignal: AbortSignal | undefined;
    consoleApi.generateFileDownloadUrl.mockImplementationOnce(
      async (_payload: unknown, options?: { abortSignal?: AbortSignal }) => {
        presignSignal = options?.abortSignal;
        return await new Promise<never>((_resolve, reject) => {
          options?.abortSignal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
        });
      },
    );
    const pendingRefresh = workerCall.initCallbacks?.refreshMiniUrl?.("req-mini-1");
    await Promise.resolve();
    expect(presignSignal?.aborted).toBe(false);
    workerCall.initCallbacks?.cancelRefreshMiniUrl?.("req-mini-1");
    expect(presignSignal?.aborted).toBe(true);
    await expect(pendingRefresh).rejects.toThrow("aborted");

    // Verify clearable problem callback delegates to IterablePlayer.setProblem
    workerCall.initCallbacks?.reportProblem?.("hybrid-raw-fallback", {
      severity: "warn",
      message: "raw failed",
    });
    workerCall.initCallbacks?.reportProblem?.("hybrid-raw-fallback", undefined);
    expect(mockSetProblem).toHaveBeenNthCalledWith(1, "hybrid-raw-fallback", {
      severity: "warn",
      message: "raw failed",
    });
    expect(mockSetProblem).toHaveBeenNthCalledWith(2, "hybrid-raw-fallback", undefined);
  });

  it("forces fallback to DataPlatformIterableSource (getStreams) for both record-level and single-.mini.mcap keys when ds.profile=raw is set", async () => {
    mockGetAppConfig.mockReturnValue({
      OBJECT_STORAGE_BASE_URL: "https://storage.example.com",
      DIRECT_MINI_MCAP_ENABLED: true,
    });
    const fetchSpy = mockManifestFetch({ manifestExists: true });
    global.fetch = fetchSpy;
    const factory = new CoSceneDataPlatformDataSourceFactory();

    // Case 1: Record-level key on a paired record with ds.profile=raw -> bypasses both ShardManifest
    // and direct/Hybrid and delegates the exact record key to backend DataPlatformIterableSource.
    const recordConsoleApi = makeConsoleApi();
    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "record-key", profile: "raw" },
      consoleApi: recordConsoleApi as never,
      externalInitConfig: {
        warehouseId: "warehouse-id",
        projectId: "project-id",
        recordId: "record-id",
        files: [{ recordName }],
      },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(recordConsoleApi.listFiles).not.toHaveBeenCalled();
    expect(recordConsoleApi.generateFileDownloadUrl).not.toHaveBeenCalled();
    expect(mockPreinitialize).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
    const recordWorkerCall = mockWorkerIterableSource.mock.calls[0]?.[0] as {
      initArgs: { params?: Record<string, string | undefined>; hybridDirectMiniMcap?: unknown };
    };
    expect(recordWorkerCall.initArgs.hybridDirectMiniMcap).toBeUndefined();
    expect(recordWorkerCall.initArgs.params?.key).toBe("record-key");
    expect(recordConsoleApi.waitForSyncMedia).toHaveBeenCalledWith("record-key");

    // Confirm backend DataPlatformIterableSource receives the record key and exposes raw-only topics
    const topicsMock = jest.fn(async (key: string) => ({
      start: "1970-01-01T00:00:00.000Z",
      end: "1970-01-01T00:00:02.000Z",
      metaData:
        key === "record-key"
          ? [
              {
                topic: "/cam/h264",
                encoding: "json",
                schemaName: "JsonMsg",
                schemaEncoding: "jsonschema",
                schema: new TextEncoder().encode(JSON.stringify({ type: "object" })),
                version: "1",
              },
              {
                topic: "/lidar/points",
                encoding: "json",
                schemaName: "JsonMsg",
                schemaEncoding: "jsonschema",
                schema: new TextEncoder().encode(JSON.stringify({ type: "object" })),
                version: "1",
              },
            ]
          : [],
    }));
    const backendSource = new DataPlatformIterableSource({
      api: { topics: topicsMock, getStreams: jest.fn() },
      params: { key: recordWorkerCall.initArgs.params!.key! },
    });
    const backendInit = await backendSource.initialize();
    expect(topicsMock).toHaveBeenCalledWith("record-key");
    expect(backendInit.topics.map((topic) => topic.name)).toEqual(["/cam/h264", "/lidar/points"]);

    // Case 2: Explicit single .mini.mcap file key with ds.profile=raw -> also bypasses direct/Hybrid
    // and hands the exact requested key to backend DataPlatformIterableSource without rewriting it.
    mockWorkerIterableSource.mockClear();
    const singleMiniConsoleApi = { ...makeConsoleApi(), getFile: jest.fn() };
    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "single-mini-key", profile: "raw" },
      consoleApi: singleMiniConsoleApi as never,
      externalInitConfig: {
        warehouseId: "warehouse-id",
        projectId: "project-id",
        recordId: "record-id",
        files: [{ filename: "drive.mini.mcap" }],
      },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(singleMiniConsoleApi.getFile).not.toHaveBeenCalled();
    expect(singleMiniConsoleApi.listFiles).not.toHaveBeenCalled();
    expect(singleMiniConsoleApi.generateFileDownloadUrl).not.toHaveBeenCalled();
    expect(mockPreinitialize).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
    const singleWorkerCall = mockWorkerIterableSource.mock.calls[0]?.[0] as {
      initArgs: { params?: Record<string, string | undefined>; hybridDirectMiniMcap?: unknown };
    };
    expect(singleWorkerCall.initArgs.hybridDirectMiniMcap).toBeUndefined();
    expect(singleWorkerCall.initArgs.params?.key).toBe("single-mini-key");
    expect(singleMiniConsoleApi.waitForSyncMedia).toHaveBeenCalledWith("single-mini-key");
  });

  it("falls back to getStreams when record contains unpaired .mcap and .mini.mcap", async () => {
    const consoleApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            create(FileSchema, {
              name: `${recordName}/files/alpha.mcap`,
              filename: "alpha.mcap",
              sha256: "111",
              size: 8192n,
            }),
            create(FileSchema, {
              name: `${recordName}/files/beta.mini.mcap`,
              filename: "beta.mini.mcap",
              sha256: "222",
              size: 2048n,
            }),
          ],
          nextPageToken: "",
          totalSize: 2n,
        }),
      ),
    });
    const factory = new CoSceneDataPlatformDataSourceFactory();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApi as never,
      externalInitConfig: { files: [{ recordName }] },
    });

    expect(consoleApi.generateFileDownloadUrl).not.toHaveBeenCalled();
    expect(mockPreinitialize).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
    expect(consoleApi.waitForSyncMedia).toHaveBeenCalledWith("short-key");
  });

  it("falls back to getStreams when file size exceeds the direct-read limit", async () => {
    const consoleApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            create(FileSchema, {
              name: miniFileName,
              filename: "drive.mini.mcap",
              sha256: "222",
              size: BigInt(DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES + 1),
            }),
          ],
          nextPageToken: "",
          totalSize: 1n,
        }),
      ),
    });
    const factory = new CoSceneDataPlatformDataSourceFactory();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApi as never,
      externalInitConfig: { files: [{ recordName }] },
    });

    expect(consoleApi.generateFileDownloadUrl).not.toHaveBeenCalled();
    expect(mockPreinitialize).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
  });

  it("falls back cleanly to getStreams when presigning or worker preinitialization fails", async () => {
    const consoleApiPresignFail = makeConsoleApi({
      generateFileDownloadUrl: jest.fn().mockRejectedValue(new Error("Forbidden")),
    });
    const factory = new CoSceneDataPlatformDataSourceFactory();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApiPresignFail as never,
      externalInitConfig: { files: [{ recordName }] },
    });

    expect(mockPreinitialize).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
    expect(consoleApiPresignFail.waitForSyncMedia).toHaveBeenCalledWith("short-key");
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();

    mockWorkerIterableSource.mockClear();
    mockPreinitialize.mockRejectedValueOnce(new Error("Range HTTP 206 required"));
    const consoleApiPreinitFail = makeConsoleApi();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApiPreinitFail as never,
      externalInitConfig: { files: [{ recordName }] },
    });

    expect(mockPreinitialize).toHaveBeenCalledTimes(1);
    expect(mockTerminate).toHaveBeenCalledTimes(1);
    // 1st call: Hybrid worker (failed & terminated), 2nd call: DataPlatform fallback worker
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(2);
    expect(mockWorkerIterableSource.mock.calls[1]?.[0]?.initArgs).not.toHaveProperty(
      "hybridDirectMiniMcap",
    );
    expect(consoleApiPreinitFail.waitForSyncMedia).toHaveBeenCalledWith("short-key");
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("keeps ShardManifest higher priority than direct mini.mcap while running manifestExists and listFiles in parallel", async () => {
    mockGetAppConfig.mockReturnValue({
      OBJECT_STORAGE_BASE_URL: "default-storage.example.com",
      DIRECT_MINI_MCAP_ENABLED: true,
    });

    let resolveManifestHead!: (resp: Response) => void;
    global.fetch = jest.fn(async () => {
      return await new Promise<Response>((resolve) => {
        resolveManifestHead = resolve;
      });
    });

    const consoleApi = makeConsoleApi();
    const factory = new CoSceneDataPlatformDataSourceFactory();

    const initPromise = factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApi as never,
      externalInitConfig: { files: [{ recordName }] },
    });

    // listFiles starts immediately in parallel before manifestExists resolves
    await Promise.resolve();
    expect(consoleApi.listFiles).toHaveBeenCalledTimes(1);

    resolveManifestHead({ ok: true } as Response);
    await initPromise;

    // ShardManifest still wins; never presigns or spawns Hybrid worker
    expect(consoleApi.generateFileDownloadUrl).not.toHaveBeenCalled();
    expect(mockPreinitialize).not.toHaveBeenCalled();
    expect(mockWorkerSerializedIterableSource).toHaveBeenCalledTimes(1);
    expect(mockWorkerSerializedIterableSource.mock.calls[0]?.[0]).toMatchObject({
      initArgs: {
        params: {
          url: "https://default-storage.example.com/projects/project-id/records/record-id/manifest.json",
        },
      },
    });
  });

  it("respects outbound traffic entitlement check before creating direct player", async () => {
    const consoleApi = makeConsoleApi();
    const checkOutboundTrafficEntitlement = jest.fn().mockReturnValue(false);
    const factory = new CoSceneDataPlatformDataSourceFactory();

    const player = await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApi as never,
      externalInitConfig: { files: [{ recordName }] },
      checkOutboundTrafficEntitlement,
    });

    expect(player).toBeUndefined();
    expect(checkOutboundTrafficEntitlement).toHaveBeenCalledTimes(1);
    expect(mockWorkerSerializedIterableSource).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).not.toHaveBeenCalled();
  });

  it("uses direct mini.mcap when OBJECT_STORAGE_BASE_URL is set but manifest.json does not exist", async () => {
    mockGetAppConfig.mockReturnValue({
      OBJECT_STORAGE_BASE_URL: "default-storage.example.com",
      DIRECT_MINI_MCAP_ENABLED: true,
    });
    global.fetch = mockManifestFetch({ manifestExists: false });
    const consoleApi = makeConsoleApi();
    const factory = new CoSceneDataPlatformDataSourceFactory();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApi as never,
      externalInitConfig: { files: [{ recordName }] },
    });

    expect(mockWorkerSerializedIterableSource).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
    expect(mockWorkerIterableSource.mock.calls[0]?.[0]).toMatchObject({
      initArgs: {
        hybridDirectMiniMcap: {
          miniFile: { url: preSignedUrl },
        },
      },
    });
  });

  it("allows enabling direct mini.mcap per-URL with ds.directMiniMcap=1 when config flag is off", async () => {
    mockGetAppConfig.mockReturnValue({
      OBJECT_STORAGE_BASE_URL: undefined,
      DIRECT_MINI_MCAP_ENABLED: false,
    });
    const consoleApi = makeConsoleApi();
    const factory = new CoSceneDataPlatformDataSourceFactory();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key", directMiniMcap: "1" },
      consoleApi: consoleApi as never,
      externalInitConfig: { files: [{ recordName }] },
    });

    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
    expect(mockWorkerIterableSource.mock.calls[0]?.[0]).toMatchObject({
      initArgs: {
        hybridDirectMiniMcap: {
          miniFile: { url: preSignedUrl },
        },
      },
    });
  });
});
