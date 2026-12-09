/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, render, screen, waitFor } from "@testing-library/react";
import toast from "react-hot-toast";

import {
  DeepLinksSyncAdapter,
  getWebLoginRedirectUrl,
} from "@foxglove/studio-base/components/DeepLinksSyncAdapter";
import { useSyncLayoutFromUrl } from "@foxglove/studio-base/hooks/useSyncLayoutFromUrl";
import CoSceneConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import { getPromiseClient } from "@foxglove/studio-base/util/coscene";
import { SHARE_MANIFEST_DATA_SOURCE_ID } from "@foxglove/studio-base/util/shareManifest";

const mockSources = [
  { id: "persistent-cache", type: "persistent-cache", legacyIds: ["old-cache"] },
  { id: "coscene-data-platform", type: "connection" },
  { id: "sample", type: "sample" },
];
const mockSelectSource = jest.fn();
const mockSelectEvent = jest.fn();
const mockSetIsReadyForSyncLayout = jest.fn();
const mockSetLastExternalInitConfig = jest.fn();
const mockDataSourceClose = jest.fn();
const mockSetExternalInitConfig = jest.fn();
const mockCoreDataSetExternalInitConfig = jest.fn();
const mockCoreDataSetProject = jest.fn();
const mockCoreDataSetBaseUrl = jest.fn();
const mockSetFocusedTask = jest.fn();
const mockBeginExternalInitConfigUpdate = jest.fn();
const mockGetProject = jest.fn();
const mockToastError = toast.error as jest.Mock;
let mockCurrentUser: { userId: string } | undefined;
let mockLoginStatus = "notLogin";
let mockLastExternalInitConfig: string | undefined;
let useRealSetExternalInitConfig = false;
let mockConsoleApiOverride: unknown;

jest.mock("@foxglove/studio-base/context/PlayerSelectionContext", () => ({
  usePlayerSelection: () => ({ availableSources: mockSources, selectSource: mockSelectSource }),
}));

jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { error: jest.fn() },
}));

jest.mock("@foxglove/studio-base/context/CoSceneCurrentUserContext", () => ({
  useCurrentUser: (selector: (store: unknown) => unknown) =>
    selector({ user: mockCurrentUser, loginStatus: mockLoginStatus }),
}));

jest.mock("@foxglove/studio-base/context/Workspace/WorkspaceContext", () => ({
  useWorkspaceStore: (selector: (store: unknown) => unknown) =>
    selector({ dialogs: { dataSource: { open: true } } }),
}));

jest.mock("@foxglove/studio-base/context/Workspace/useWorkspaceActions", () => ({
  useWorkspaceActions: () => ({
    dialogActions: { dataSource: { close: mockDataSourceClose } },
  }),
}));

jest.mock("@foxglove/studio-base/context/EventsContext", () => ({
  useEvents: () => mockSelectEvent,
}));

jest.mock("@foxglove/studio-base/context/CoreDataContext", () => ({
  useCoreData: (selector: (store: unknown) => unknown) =>
    selector({
      project: { loading: false, value: undefined },
      beginExternalInitConfigUpdate: mockBeginExternalInitConfigUpdate,
      setExternalInitConfig: mockCoreDataSetExternalInitConfig,
      setIsReadyForSyncLayout: mockSetIsReadyForSyncLayout,
      setProject: mockCoreDataSetProject,
      setBaseUrl: mockCoreDataSetBaseUrl,
    }),
}));

jest.mock("@foxglove/studio-base/context/TasksContext", () => ({
  useTasks: (selector: (store: unknown) => unknown) =>
    selector({ setFocusedTask: mockSetFocusedTask }),
}));

jest.mock("@foxglove/studio-base/hooks", () => ({
  useAppConfigurationValue: () => [mockLastExternalInitConfig, mockSetLastExternalInitConfig],
}));

jest.mock("@foxglove/studio-base/components/CoreDataSyncAdapter", () => {
  const actual = jest.requireActual<
    typeof import("@foxglove/studio-base/components/CoreDataSyncAdapter")
  >("@foxglove/studio-base/components/CoreDataSyncAdapter");
  return {
    useSetExternalInitConfig: () => {
      const realSetExternalInitConfig = actual.useSetExternalInitConfig();
      return useRealSetExternalInitConfig ? realSetExternalInitConfig : mockSetExternalInitConfig;
    },
  };
});

jest.mock("@foxglove/studio-base/context/CoSceneConsoleApiContext", () => ({
  useConsoleApi: () => mockConsoleApiOverride ?? { getProject: mockGetProject },
}));

jest.mock("@foxglove/studio-base/util/coscene", () => ({
  ...jest.requireActual("@foxglove/studio-base/util/coscene"),
  getPromiseClient: jest.fn(),
}));

jest.mock("@foxglove/studio-base/hooks/useSyncLayoutFromUrl", () => ({
  useSyncLayoutFromUrl: jest.fn(),
}));

jest.mock("@foxglove/studio-base/hooks/useSyncTimeFromUrl", () => ({
  useSyncTimeFromUrl: jest.fn(),
}));

jest.mock("@foxglove/studio-base/util/appConfig", () => ({
  getDomainConfig: () => ({ webDomain: "dev.coscene.cn" }),
  getWebBasePathname: () => "/viz",
}));

jest.mock("@foxglove/studio-base/util/isDesktopApp", () => ({
  __esModule: true,
  default: () => false,
}));

function encodeBase64Url(value: unknown): string {
  const json = JSON.stringify(value);
  if (json == undefined) {
    throw new Error("Unable to encode share manifest");
  }
  return Buffer.from(json, "utf8").toString("base64url");
}

function shareUrl(expiresAt: string): { url: string; encodedManifest: string } {
  const encodedManifest = encodeBase64Url({
    version: 1,
    expireTime: expiresAt,
    links: {
      mini_mcap: "https://mock-storage.example.com/artifacts/process.mini.mcap?sig=playback",
      layout: "https://mock-storage.example.com/shares/layout.json?sig=layout",
    },
  });
  return {
    url: `${window.location.origin}/viz#manifest=${encodedManifest}`,
    encodedManifest,
  };
}

function directShareUrl(profile?: string): string {
  const search = new URLSearchParams({ ds: SHARE_MANIFEST_DATA_SOURCE_ID });
  if (profile != undefined) {
    search.set("ds.profile", profile);
  }
  const hash = new URLSearchParams({
    manifestUrl: "https://mock-storage.example.com/public/shards/manifest.json",
    layoutUrl: "https://mock-storage.example.com/public/layouts/share.json",
  });
  return `${window.location.origin}/viz?${search.toString()}#${hash.toString()}`;
}

describe("<DeepLinksSyncAdapter /> share manifest handling", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-06-25T00:00:00Z") });
    mockCurrentUser = undefined;
    mockLoginStatus = "notLogin";
    mockLastExternalInitConfig = undefined;
    useRealSetExternalInitConfig = false;
    mockConsoleApiOverride = undefined;
    mockSelectSource.mockClear();
    mockSelectEvent.mockClear();
    mockSetIsReadyForSyncLayout.mockClear();
    mockSetLastExternalInitConfig.mockReset();
    mockDataSourceClose.mockClear();
    mockSetExternalInitConfig.mockReset().mockResolvedValue(true);
    mockCoreDataSetExternalInitConfig.mockReset();
    mockCoreDataSetProject.mockReset();
    mockCoreDataSetBaseUrl.mockReset();
    mockSetFocusedTask.mockReset();
    mockBeginExternalInitConfigUpdate.mockReset();
    mockGetProject.mockReset();
    mockToastError.mockClear();
    jest.mocked(getPromiseClient).mockReset();

    let updateGeneration = 0;
    mockBeginExternalInitConfigUpdate.mockImplementation(() => {
      const generation = ++updateGeneration;
      return { isCurrent: () => generation === updateGeneration };
    });
  });

  it.each([
    ["persistent-cache", "persistent-cache"],
    ["old-cache", "persistent-cache"],
    ["coscene-data-platform", "connection"],
    ["sample", "connection"],
  ])("preserves deep-link arguments for %s", (sourceId, type) => {
    mockCurrentUser = { userId: "users/current-user" };
    mockLoginStatus = "alreadyLogin";
    const url = `${window.location.origin}/viz?ds=${sourceId}&ds.sessionId=link-session`;
    const view = render(<DeepLinksSyncAdapter deepLinks={[url]} />);
    expect(mockSelectSource).toHaveBeenCalledTimes(1);
    expect(mockSelectSource).toHaveBeenCalledWith(sourceId, {
      type,
      params: { sessionId: "link-session", userId: "users/current-user" },
    });
    view.unmount();
  });

  it.each([
    ["before the login toast debounce", 500, 0],
    ["after the login toast debounce", 1000, 1],
  ])(
    "initializes the original data source once when login completes %s",
    async (_description, elapsedBeforeLogin, expectedToastCount) => {
      const url = `${window.location.origin}/viz?ds=coscene-data-platform&ds.key=record-key&layoutId=${encodeURIComponent(
        "warehouses/warehouse-a/projects/project-a/layouts/layout-a",
      )}`;
      window.history.replaceState(undefined, "", url);
      const deepLinks = [url];
      const { rerender } = render(<DeepLinksSyncAdapter deepLinks={deepLinks} />);

      act(() => {
        jest.advanceTimersByTime(elapsedBeforeLogin);
      });
      expect(mockToastError).toHaveBeenCalledTimes(expectedToastCount);

      mockCurrentUser = { userId: "users/current-user" };
      mockLoginStatus = "alreadyLogin";
      rerender(<DeepLinksSyncAdapter deepLinks={deepLinks} />);

      await waitFor(() => {
        expect(mockSelectSource).toHaveBeenCalledWith("coscene-data-platform", {
          type: "connection",
          params: {
            key: "record-key",
            userId: "users/current-user",
          },
        });
      });
      expect(mockSelectSource).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);

      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(mockSelectSource).toHaveBeenCalledTimes(1);
      expect(mockToastError).toHaveBeenCalledTimes(expectedToastCount);
    },
  );

  it("keeps the complete viz URL while a logged-out user is redirected", async () => {
    const url = `${window.location.origin}/viz?ds=coscene-data-platform&ds.key=record-key&time=2025-04-07T02%3A08%3A22.721000000Z&layoutId=${encodeURIComponent(
      "warehouses/warehouse-a/projects/project-a/layouts/layout-a",
    )}#detail`;
    window.history.replaceState(undefined, "", url);

    render(<DeepLinksSyncAdapter deepLinks={[url]} />);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);
    expect(getWebLoginRedirectUrl(window.location)).toBe(
      `/auth/login?redirectToPath=${encodeURIComponent(
        new URL(url).pathname + new URL(url).search + new URL(url).hash,
      )}`,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("initializes the hidden share manifest data source without login", async () => {
    const { url, encodedManifest } = shareUrl("2026-06-30T10:00:00Z");
    window.history.replaceState(undefined, "", url);

    render(<DeepLinksSyncAdapter deepLinks={[url]} />);

    await waitFor(() => {
      expect(mockSelectSource).toHaveBeenCalledWith(SHARE_MANIFEST_DATA_SOURCE_ID, {
        type: "connection",
        params: { manifest: encodedManifest },
      });
    });
    expect(mockDataSourceClose).toHaveBeenCalled();
  });

  it("initializes direct shard share manifest URLs without login", async () => {
    const url = directShareUrl("720p");
    window.history.replaceState(undefined, "", url);

    render(<DeepLinksSyncAdapter deepLinks={[url]} />);

    await waitFor(() => {
      expect(mockSelectSource).toHaveBeenCalledWith(SHARE_MANIFEST_DATA_SOURCE_ID, {
        type: "connection",
        params: {
          manifestUrl: "https://mock-storage.example.com/public/shards/manifest.json",
          layoutUrl: "https://mock-storage.example.com/public/layouts/share.json",
          profile: "720p",
        },
      });
    });
    expect(mockDataSourceClose).toHaveBeenCalled();
  });

  it("drops raw profile from direct shard share manifest URLs", async () => {
    const url = directShareUrl("raw");
    window.history.replaceState(undefined, "", url);

    render(<DeepLinksSyncAdapter deepLinks={[url]} />);

    await waitFor(() => {
      expect(mockSelectSource).toHaveBeenCalledWith(SHARE_MANIFEST_DATA_SOURCE_ID, {
        type: "connection",
        params: {
          manifestUrl: "https://mock-storage.example.com/public/shards/manifest.json",
          layoutUrl: "https://mock-storage.example.com/public/layouts/share.json",
        },
      });
    });
  });

  it("does not restore a cached project after a newer external update starts", async () => {
    mockCurrentUser = { userId: "user" };
    mockLoginStatus = "alreadyLogin";
    mockLastExternalInitConfig = JSON.stringify({
      warehouseId: "warehouse-a",
      projectId: "project-a",
    });
    let resolveProject: ((project: { name: string }) => void) | undefined;
    mockGetProject.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          resolveProject = resolve;
        }),
    );

    render(<DeepLinksSyncAdapter />);
    await waitFor(() => {
      expect(mockGetProject).toHaveBeenCalledTimes(1);
    });

    mockBeginExternalInitConfigUpdate();
    await act(async () => {
      resolveProject?.({ name: "warehouses/warehouse-a/projects/project-a" });
      await Promise.resolve();
    });

    expect(mockSetExternalInitConfig).not.toHaveBeenCalled();
    expect(mockSetLastExternalInitConfig).not.toHaveBeenCalled();
    expect(mockSetIsReadyForSyncLayout).not.toHaveBeenCalled();
  });

  it("does not release layout sync after stale cached-config cleanup", async () => {
    mockCurrentUser = { userId: "user" };
    mockLoginStatus = "alreadyLogin";
    mockLastExternalInitConfig = "invalid json";
    let resolveCleanup: (() => void) | undefined;
    mockSetLastExternalInitConfig.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        resolveCleanup = resolve;
      });
    });

    render(<DeepLinksSyncAdapter />);
    await waitFor(() => {
      expect(mockSetLastExternalInitConfig).toHaveBeenCalledWith(undefined);
    });

    mockBeginExternalInitConfigUpdate();
    await act(async () => {
      resolveCleanup?.();
      await Promise.resolve();
    });

    expect(mockSetIsReadyForSyncLayout).not.toHaveBeenCalled();
  });

  it("shows a non-dismissible expired dialog and does not initialize playback", async () => {
    const { url } = shareUrl("2026-06-20T10:00:00Z");
    window.history.replaceState(undefined, "", url);

    render(<DeepLinksSyncAdapter deepLinks={[url]} />);

    await screen.findByText("分享链接已过期");
    expect(mockSelectSource).not.toHaveBeenCalled();
    expect(mockSetIsReadyForSyncLayout).not.toHaveBeenCalled();
  });

  it("starts logged-in data-platform source selection before GetUser resolves while gating remote layout sync", async () => {
    mockLoginStatus = "alreadyLogin";
    mockCurrentUser = undefined;
    const url = `${window.location.origin}/viz?ds=coscene-data-platform&ds.key=record-key`;
    const deepLinks = [url];

    const view = render(<DeepLinksSyncAdapter deepLinks={deepLinks} />);

    // selectSource runs immediately without blocking on currentUser.userId.
    await waitFor(() => {
      expect(mockSelectSource).toHaveBeenCalledTimes(1);
    });
    expect(mockSelectSource).toHaveBeenCalledWith("coscene-data-platform", {
      type: "connection",
      params: { key: "record-key" },
    });
    expect(useSyncLayoutFromUrl).toHaveBeenLastCalledWith(
      expect.objectContaining({ ds: "coscene-data-platform" }),
      { isUserContextReady: false },
    );

    mockCurrentUser = { userId: "users/current-user" };
    view.rerender(<DeepLinksSyncAdapter deepLinks={deepLinks} />);

    await waitFor(() => {
      expect(useSyncLayoutFromUrl).toHaveBeenLastCalledWith(
        expect.objectContaining({ ds: "coscene-data-platform" }),
        { isUserContextReady: true },
      );
    });
    expect(mockSelectSource).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("unblocks isReadyForSyncLayout when an independent setApiBaseInfo supersedes cached startup restoration", async () => {
    jest.useRealTimers();
    useRealSetExternalInitConfig = true;
    mockCurrentUser = { userId: "users/current-user" };
    mockLoginStatus = "alreadyLogin";
    mockLastExternalInitConfig = JSON.stringify({
      warehouseId: "warehouse-cached",
      projectId: "project-cached",
    });

    let resolveCachedRoles: (() => void) | undefined;
    const cachedRolesGate = new Promise<void>((resolve) => {
      resolveCachedRoles = resolve;
    });
    const listUserRoles = jest.fn(async ({ parent }: { parent?: string }) => {
      if (parent === "warehouses/warehouse-cached/projects/project-cached") {
        await cachedRolesGate;
      }
      return { userRoles: [] };
    });
    jest.mocked(getPromiseClient).mockReturnValue({
      listUserRoles,
      getProject: jest.fn(async () => ({
        name: "warehouses/warehouse-cached/projects/project-cached",
        storageCluster: "clusters/cluster-cached",
      })),
      getStorageCluster: jest.fn(async () => ({
        endpoints: [{ honeybeeAddress: "https://cached-cluster.example.com" }],
      })),
    } as never);

    const realConsoleApi = new CoSceneConsoleApi(
      "https://initial.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );
    mockConsoleApiOverride = realConsoleApi;

    const view = render(<DeepLinksSyncAdapter />);

    // Wait until cached startup restoration starts setApiBaseInfo for project-cached.
    await waitFor(() => {
      expect(listUserRoles).toHaveBeenCalledWith(
        expect.objectContaining({
          parent: "warehouses/warehouse-cached/projects/project-cached",
        }),
      );
    });

    // An independent caller (e.g. DataCollection) updates consoleApi without bumping CoreData generation.
    const otherProject = {
      warehouseId: "warehouse-dc",
      projectId: "project-dc",
    };
    await expect(realConsoleApi.setApiBaseInfo(otherProject)).resolves.toBe(true);

    // Let the superseded startup restoration settle.
    resolveCachedRoles?.();
    await waitFor(() => {
      expect(mockSetIsReadyForSyncLayout).toHaveBeenCalledWith({ isReadyForSyncLayout: true });
    });

    // Cached project must not clobber the superseding API update, yet layout sync is unblocked.
    expect(realConsoleApi.getApiBaseInfo()).toEqual(otherProject);
    expect(realConsoleApi.getBaseUrl()).toBe("https://initial.example.com");
    expect(mockCoreDataSetExternalInitConfig).not.toHaveBeenCalled();
    expect(mockCoreDataSetProject).not.toHaveBeenCalled();
    expect(mockCoreDataSetBaseUrl).not.toHaveBeenCalled();
    view.unmount();
  });

  it("does not unblock isReadyForSyncLayout when a newer CoreData update supersedes setExternalInitConfig", async () => {
    mockCurrentUser = { userId: "users/current-user" };
    mockLoginStatus = "alreadyLogin";
    mockLastExternalInitConfig = JSON.stringify({
      warehouseId: "warehouse-cached",
      projectId: "project-cached",
    });
    mockGetProject.mockResolvedValue({
      name: "warehouses/warehouse-cached/projects/project-cached",
    });

    let finishSupersededRestore: (() => void) | undefined;
    mockSetExternalInitConfig.mockImplementation(
      async () =>
        await new Promise<boolean>((resolve) => {
          finishSupersededRestore = () => {
            resolve(false);
          };
        }),
    );

    const view = render(<DeepLinksSyncAdapter />);
    await waitFor(() => {
      expect(mockSetExternalInitConfig).toHaveBeenCalledTimes(1);
    });

    // A newer CoreData update starts before setExternalInitConfig finishes.
    mockBeginExternalInitConfigUpdate();
    await act(async () => {
      finishSupersededRestore?.();
      await Promise.resolve();
    });

    expect(mockSetIsReadyForSyncLayout).not.toHaveBeenCalled();
    view.unmount();
  });
});
