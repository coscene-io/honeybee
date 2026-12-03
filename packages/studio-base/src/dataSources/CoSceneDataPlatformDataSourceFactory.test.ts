// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import { FileSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/file_pb";
import { ListFilesResponseSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/services/file_pb";
import { McapWriter } from "@mcap/core";

import { TempBuffer } from "@foxglove/mcap-support";
import {
  IterablePlayer,
  WorkerIterableSource,
  WorkerSerializedIterableSource,
} from "@foxglove/studio-base/players/IterablePlayer";

import CoSceneDataPlatformDataSourceFactory, {
  buildManifestUrl,
} from "./CoSceneDataPlatformDataSourceFactory";
import { DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES, MCAP_TAIL_BYTES } from "./createDirectMiniMcapPlayer";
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

jest.mock("@foxglove/studio-base/players/IterablePlayer", () => ({
  IterablePlayer: jest.fn().mockImplementation((options: unknown) => ({ options })),
  WorkerIterableSource: jest.fn().mockImplementation((options: unknown) => ({ options })),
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
});

async function createIndexedMcapFixture(): Promise<Uint8Array> {
  const buffer = new TempBuffer();
  const writer = new McapWriter({ writable: buffer, useChunks: true, useSummaryOffsets: true });
  await writer.start({ library: "test", profile: "ros2" });
  const schemaId = await writer.registerSchema({
    name: "std_msgs/msg/String",
    encoding: "ros2msg",
    data: new TextEncoder().encode("string data\n"),
  });
  const channelId = await writer.registerChannel({
    schemaId,
    topic: "/chatter",
    messageEncoding: "cdr",
    metadata: new Map(),
  });
  await writer.addMessage({
    channelId,
    sequence: 1,
    logTime: 1_700_000_000_000_000_000n,
    publishTime: 1_700_000_000_000_000_000n,
    data: new Uint8Array([1, 2, 3, 4]),
  });
  await writer.end();
  return buffer.get();
}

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
    mockWorkerIterableSource.mockClear();
    mockWorkerSerializedIterableSource.mockClear();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function mockDirectProbeFetch(
    mcapBytes: Uint8Array,
    options?: { manifestExists?: boolean },
  ): jest.Mock {
    return jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === "HEAD" && url.endsWith("/manifest.json")) {
        return { ok: options?.manifestExists === true } as Response;
      }
      const headers = new Headers(init?.headers);
      if (headers.get("range") != undefined) {
        const tail = mcapBytes.slice(mcapBytes.byteLength - MCAP_TAIL_BYTES);
        return {
          status: 206,
          ok: true,
          headers: new Headers({
            "accept-ranges": "bytes",
            "content-length": String(tail.byteLength),
          }),
          arrayBuffer: async () =>
            tail.buffer.slice(tail.byteOffset, tail.byteOffset + tail.byteLength),
        } as Response;
      }
      return {
        status: 200,
        ok: true,
        headers: new Headers({
          "accept-ranges": "bytes",
          "content-length": String(mcapBytes.byteLength),
        }),
      } as Response;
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
      ...overrides,
    };
  }

  it("routes a single mini.mcap record directly to McapIterableSource when enabled", async () => {
    const mcapBytes = await createIndexedMcapFixture();
    global.fetch = mockDirectProbeFetch(mcapBytes);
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

    expect(mockWorkerSerializedIterableSource).toHaveBeenCalledTimes(1);
    expect(mockWorkerSerializedIterableSource.mock.calls[0]?.[0]).toMatchObject({
      initArgs: { url: preSignedUrl },
    });
    expect(mockWorkerIterableSource).not.toHaveBeenCalled();
    expect(mockIterablePlayer.mock.calls[0]?.[0]).toMatchObject({
      sourceId: "coscene-data-platform",
      name: "drive.mini.mcap",
      urlParams: { key: "short-key" },
      enablePlaybackSpillCache: true,
    });
    expect(mockIterablePlayer.mock.calls[0]?.[0]?.urlParams).not.toHaveProperty("url");
  });

  it("forces fallback to getStreams when ds.profile=raw is set", async () => {
    const mcapBytes = await createIndexedMcapFixture();
    global.fetch = mockDirectProbeFetch(mcapBytes);
    const consoleApi = makeConsoleApi();
    const factory = new CoSceneDataPlatformDataSourceFactory();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key", profile: "raw" },
      consoleApi: consoleApi as never,
      externalInitConfig: {
        warehouseId: "warehouse-id",
        projectId: "project-id",
        recordId: "record-id",
        files: [{ recordName }],
      },
    });

    expect(consoleApi.listFiles).not.toHaveBeenCalled();
    expect(mockWorkerSerializedIterableSource).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
  });

  it("falls back to getStreams when record contains both raw .mcap and .mini.mcap", async () => {
    const consoleApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            create(FileSchema, {
              name: `${recordName}/files/drive.mcap`,
              filename: "drive.mcap",
              sha256: "111",
              size: 8192n,
            }),
            create(FileSchema, {
              name: miniFileName,
              filename: "drive.mini.mcap",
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
    expect(mockWorkerSerializedIterableSource).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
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
    expect(mockWorkerSerializedIterableSource).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
  });

  it("falls back to getStreams when presigning or direct probing fails", async () => {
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

    expect(mockWorkerSerializedIterableSource).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();

    mockWorkerIterableSource.mockClear();
    global.fetch = jest.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    const consoleApiProbeFail = makeConsoleApi();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApiProbeFail as never,
      externalInitConfig: { files: [{ recordName }] },
    });

    expect(mockWorkerSerializedIterableSource).not.toHaveBeenCalled();
    expect(mockWorkerIterableSource).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("keeps ShardManifest higher priority than direct mini.mcap when manifest.json exists", async () => {
    mockGetAppConfig.mockReturnValue({
      OBJECT_STORAGE_BASE_URL: "default-storage.example.com",
      DIRECT_MINI_MCAP_ENABLED: true,
    });
    const mcapBytes = await createIndexedMcapFixture();
    global.fetch = mockDirectProbeFetch(mcapBytes, { manifestExists: true });
    const consoleApi = makeConsoleApi();
    const factory = new CoSceneDataPlatformDataSourceFactory();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApi as never,
      externalInitConfig: { files: [{ recordName }] },
    });

    expect(consoleApi.listFiles).not.toHaveBeenCalled();
    expect(consoleApi.generateFileDownloadUrl).not.toHaveBeenCalled();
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
    const mcapBytes = await createIndexedMcapFixture();
    global.fetch = mockDirectProbeFetch(mcapBytes);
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
    const mcapBytes = await createIndexedMcapFixture();
    global.fetch = mockDirectProbeFetch(mcapBytes, { manifestExists: false });
    const consoleApi = makeConsoleApi();
    const factory = new CoSceneDataPlatformDataSourceFactory();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key" },
      consoleApi: consoleApi as never,
      externalInitConfig: { files: [{ recordName }] },
    });

    expect(mockWorkerSerializedIterableSource).toHaveBeenCalledTimes(1);
    expect(mockWorkerSerializedIterableSource.mock.calls[0]?.[0]).toMatchObject({
      initArgs: { url: preSignedUrl },
    });
    expect(mockWorkerIterableSource).not.toHaveBeenCalled();
  });

  it("allows enabling direct mini.mcap per-URL with ds.directMiniMcap=1 when config flag is off", async () => {
    mockGetAppConfig.mockReturnValue({
      OBJECT_STORAGE_BASE_URL: undefined,
      DIRECT_MINI_MCAP_ENABLED: false,
    });
    const mcapBytes = await createIndexedMcapFixture();
    global.fetch = mockDirectProbeFetch(mcapBytes);
    const consoleApi = makeConsoleApi();
    const factory = new CoSceneDataPlatformDataSourceFactory();

    await factory.initialize({
      metricsCollector: undefined as never,
      params: { key: "short-key", directMiniMcap: "1" },
      consoleApi: consoleApi as never,
      externalInitConfig: { files: [{ recordName }] },
    });

    expect(mockWorkerSerializedIterableSource).toHaveBeenCalledTimes(1);
    expect(mockWorkerSerializedIterableSource.mock.calls[0]?.[0]).toMatchObject({
      initArgs: { url: preSignedUrl },
    });
  });
});
