/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { renderHook, waitFor } from "@testing-library/react";

import { useSetShowtUrlKey } from "@foxglove/studio-base/components/CoreDataSyncAdapter";
import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import { CoreDataStore, useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import { useTasks } from "@foxglove/studio-base/context/TasksContext";
import { useAppConfigurationValue } from "@foxglove/studio-base/hooks";
import type ConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";

jest.mock("@foxglove/studio-base/context/CoSceneConsoleApiContext", () => ({
  useConsoleApi: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/CoreDataContext", () => ({
  useCoreData: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/TasksContext", () => ({
  useTasks: jest.fn(),
}));
jest.mock("@foxglove/studio-base/hooks", () => ({
  useAppConfigurationValue: jest.fn(),
}));

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
} {
  let resolve: (() => void) | undefined;
  let reject: ((error: Error) => void) | undefined;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return {
    promise,
    resolve: () => {
      resolve?.();
    },
    reject: (error: Error) => {
      reject?.(error);
    },
  };
}

describe("useSetShowtUrlKey", () => {
  it("coordinates updates across hook instances without blocking the newer request", async () => {
    const setExternalInitConfig = jest.fn();
    const setIsReadyForSyncLayout = jest.fn();
    const setProject = jest.fn();
    const setBaseUrl = jest.fn();
    const setShowtUrlKey = jest.fn();
    const setFocusedTask = jest.fn();
    const setLastExternalInitConfig = jest.fn();
    let updateGeneration = 0;
    const beginExternalInitConfigUpdate = jest.fn(() => {
      const generation = ++updateGeneration;
      return { isCurrent: () => generation === updateGeneration };
    });
    const coreData = {
      project: { loading: false, value: undefined },
      beginExternalInitConfigUpdate,
      setExternalInitConfig,
      setIsReadyForSyncLayout,
      setProject,
      setBaseUrl,
      setShowtUrlKey,
    } as unknown as CoreDataStore;
    jest.mocked(useCoreData).mockImplementation((selector) => selector(coreData));
    jest.mocked(useTasks).mockImplementation((selector) => selector({ setFocusedTask } as never));
    jest
      .mocked(useAppConfigurationValue)
      .mockReturnValue([undefined, setLastExternalInitConfig] as never);

    const firstBaseInfo = deferred();
    const setApiBaseInfo = jest.fn(async ({ recordId }: { recordId?: string }) => {
      if (recordId === "record-a") {
        await firstBaseInfo.promise;
      }
    });
    const consoleApi = {
      getExternalInitConfig: jest.fn(async (key: string) => ({
        warehouseId: "warehouse",
        projectId: "project",
        recordId: key,
      })),
      setApiBaseInfo,
      getBaseUrl: jest.fn(() => undefined),
      getProject: jest.fn(async () => ({
        name: "warehouses/warehouse/projects/project",
        storageCluster: "clusters/cluster",
      })),
      getStorageCluster: jest.fn(async () => ({ endpoints: [] })),
    } as unknown as ConsoleApi;
    jest.mocked(useConsoleApi).mockReturnValue(consoleApi);

    const firstHook = renderHook(() => useSetShowtUrlKey());
    const secondHook = renderHook(() => useSetShowtUrlKey());
    const first = firstHook.result.current("record-a");
    await waitFor(() => {
      expect(setApiBaseInfo).toHaveBeenCalledTimes(1);
    });

    const second = secondHook.result.current("record-b");
    await waitFor(() => {
      expect(setApiBaseInfo).toHaveBeenCalledTimes(2);
    });
    await second;

    expect(setExternalInitConfig).toHaveBeenCalledTimes(1);
    expect(setExternalInitConfig).toHaveBeenCalledWith(
      expect.objectContaining({ recordId: "record-b" }),
    );
    expect(setShowtUrlKey).toHaveBeenCalledTimes(1);
    expect(setShowtUrlKey).toHaveBeenCalledWith("record-b");

    firstBaseInfo.resolve();
    await first;

    expect(setApiBaseInfo.mock.calls.map(([baseInfo]) => baseInfo.recordId)).toEqual([
      "record-a",
      "record-b",
    ]);
    expect(setExternalInitConfig).toHaveBeenCalledTimes(1);
    expect(setLastExternalInitConfig).toHaveBeenCalledTimes(1);
    expect(setLastExternalInitConfig).toHaveBeenCalledWith(
      JSON.stringify({ warehouseId: "warehouse", projectId: "project", recordId: "record-b" }),
    );
    expect(setShowtUrlKey).toHaveBeenCalledTimes(1);
  });

  it("starts GetProject and GetStorageCluster in parallel with setApiBaseInfo", async () => {
    const setExternalInitConfig = jest.fn();
    const setIsReadyForSyncLayout = jest.fn();
    const setProject = jest.fn();
    const setBaseUrl = jest.fn();
    const setShowtUrlKey = jest.fn();
    const setFocusedTask = jest.fn();
    const setLastExternalInitConfig = jest.fn();
    const beginExternalInitConfigUpdate = jest.fn(() => ({ isCurrent: () => true }));
    const coreData = {
      project: { loading: false, value: undefined },
      beginExternalInitConfigUpdate,
      setExternalInitConfig,
      setIsReadyForSyncLayout,
      setProject,
      setBaseUrl,
      setShowtUrlKey,
    } as unknown as CoreDataStore;
    jest.mocked(useCoreData).mockImplementation((selector) => selector(coreData));
    jest.mocked(useTasks).mockImplementation((selector) => selector({ setFocusedTask } as never));
    jest
      .mocked(useAppConfigurationValue)
      .mockReturnValue([undefined, setLastExternalInitConfig] as never);

    const permissionGate = deferred();
    const storageClusterGate = deferred();
    const setApiBaseInfo = jest.fn(async () => {
      await permissionGate.promise;
    });
    const getProject = jest.fn(async () => ({
      name: "warehouses/warehouse/projects/project",
      storageCluster: "clusters/cluster",
    }));
    const getStorageCluster = jest.fn(async () => {
      await storageClusterGate.promise;
      return { endpoints: [{ honeybeeAddress: "https://viz.example.com" }] };
    });
    const setConsoleBaseUrl = jest.fn();

    const consoleApi = {
      getExternalInitConfig: jest.fn(async () => ({
        warehouseId: "warehouse",
        projectId: "project",
        recordId: "record-a",
      })),
      setApiBaseInfo,
      getBaseUrl: jest.fn(() => undefined),
      setBaseUrl: setConsoleBaseUrl,
      getProject,
      getStorageCluster,
    } as unknown as ConsoleApi;
    jest.mocked(useConsoleApi).mockReturnValue(consoleApi);

    const { result } = renderHook(() => useSetShowtUrlKey());
    const pending = result.current("record-a");

    // GetProject and GetStorageCluster must start while setApiBaseInfo is still pending.
    await waitFor(() => {
      expect(setApiBaseInfo).toHaveBeenCalledTimes(1);
      expect(getProject).toHaveBeenCalledTimes(1);
      expect(getStorageCluster).toHaveBeenCalledTimes(1);
    });
    // Neither externalInitConfig nor project is committed until both parallel branches succeed.
    expect(setExternalInitConfig).not.toHaveBeenCalled();
    expect(setProject).not.toHaveBeenCalled();

    permissionGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(setExternalInitConfig).not.toHaveBeenCalled();
    expect(setIsReadyForSyncLayout).not.toHaveBeenCalled();

    storageClusterGate.resolve();
    await pending;

    expect(setExternalInitConfig).toHaveBeenCalledTimes(1);
    expect(setProject).toHaveBeenCalledWith({
      loading: false,
      value: {
        name: "warehouses/warehouse/projects/project",
        storageCluster: "clusters/cluster",
      },
    });
    expect(setBaseUrl).toHaveBeenCalledWith("https://viz.example.com");
    expect(setConsoleBaseUrl).toHaveBeenCalledWith("https://viz.example.com");
    expect(setIsReadyForSyncLayout).toHaveBeenCalledWith({ isReadyForSyncLayout: true });
    expect(setShowtUrlKey).toHaveBeenCalledWith("record-a");
  });

  it("commits no partial state when GetProject/GetStorageCluster fails before setApiBaseInfo resolves", async () => {
    const setExternalInitConfig = jest.fn();
    const setIsReadyForSyncLayout = jest.fn();
    const setProject = jest.fn();
    const setBaseUrl = jest.fn();
    const setShowtUrlKey = jest.fn();
    const setFocusedTask = jest.fn();
    const setLastExternalInitConfig = jest.fn();
    const coreData = {
      project: { loading: false, value: { name: "warehouses/old/projects/old" } },
      beginExternalInitConfigUpdate: jest.fn(() => ({ isCurrent: () => true })),
      setExternalInitConfig,
      setIsReadyForSyncLayout,
      setProject,
      setBaseUrl,
      setShowtUrlKey,
    } as unknown as CoreDataStore;
    jest.mocked(useCoreData).mockImplementation((selector) => selector(coreData));
    jest.mocked(useTasks).mockImplementation((selector) => selector({ setFocusedTask } as never));
    jest
      .mocked(useAppConfigurationValue)
      .mockReturnValue([undefined, setLastExternalInitConfig] as never);

    const permissionGate = deferred();
    const clusterGate = deferred();
    let baseInfoCommitted = false;
    const setApiBaseInfo = jest.fn(
      async (
        _baseInfo: unknown,
        options?: { isCurrent?: () => boolean; commitAfter?: Promise<unknown> },
      ) => {
        options?.commitAfter?.catch(() => {});
        await permissionGate.promise;
        if (options?.commitAfter != undefined) {
          await options.commitAfter;
        }
        if (options?.isCurrent && !options.isCurrent()) {
          return;
        }
        baseInfoCommitted = true;
      },
    );
    const consoleApi = {
      getExternalInitConfig: jest.fn(async () => ({
        warehouseId: "warehouse",
        projectId: "project",
        recordId: "record-a",
      })),
      setApiBaseInfo,
      getBaseUrl: jest.fn(() => "https://old.example.com"),
      setBaseUrl: jest.fn(),
      getProject: jest.fn(async () => ({
        name: "warehouses/warehouse/projects/project",
        storageCluster: "clusters/cluster",
      })),
      getStorageCluster: jest.fn(async () => {
        await clusterGate.promise;
        return { endpoints: [{ honeybeeAddress: "https://new.example.com" }] };
      }),
    } as unknown as ConsoleApi;
    jest.mocked(useConsoleApi).mockReturnValue(consoleApi);

    const { result } = renderHook(() => useSetShowtUrlKey());
    const pending = result.current("record-a");

    await waitFor(() => {
      expect(setApiBaseInfo).toHaveBeenCalledTimes(1);
      expect(consoleApi.getStorageCluster).toHaveBeenCalledTimes(1);
    });

    clusterGate.reject(new Error("storage cluster unavailable"));
    await expect(pending).rejects.toThrow("storage cluster unavailable");

    // Even when the slower permission branch resolves afterwards, nothing is committed.
    permissionGate.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(baseInfoCommitted).toBe(false);
    expect(setExternalInitConfig).not.toHaveBeenCalled();
    expect(setLastExternalInitConfig).not.toHaveBeenCalled();
    expect(setProject).not.toHaveBeenCalled();
    expect(setBaseUrl).not.toHaveBeenCalled();
    expect(setIsReadyForSyncLayout).not.toHaveBeenCalled();
    expect(setShowtUrlKey).not.toHaveBeenCalled();
  });

  it("commits no partial state when setApiBaseInfo fails before GetStorageCluster resolves", async () => {
    const setExternalInitConfig = jest.fn();
    const setIsReadyForSyncLayout = jest.fn();
    const setProject = jest.fn();
    const setBaseUrl = jest.fn();
    const setShowtUrlKey = jest.fn();
    const setFocusedTask = jest.fn();
    const setLastExternalInitConfig = jest.fn();
    const coreData = {
      project: { loading: false, value: undefined },
      beginExternalInitConfigUpdate: jest.fn(() => ({ isCurrent: () => true })),
      setExternalInitConfig,
      setIsReadyForSyncLayout,
      setProject,
      setBaseUrl,
      setShowtUrlKey,
    } as unknown as CoreDataStore;
    jest.mocked(useCoreData).mockImplementation((selector) => selector(coreData));
    jest.mocked(useTasks).mockImplementation((selector) => selector({ setFocusedTask } as never));
    jest
      .mocked(useAppConfigurationValue)
      .mockReturnValue([undefined, setLastExternalInitConfig] as never);

    const permissionGate = deferred();
    const clusterGate = deferred();
    const setApiBaseInfo = jest.fn(async () => {
      await permissionGate.promise;
    });
    const setConsoleBaseUrl = jest.fn();
    const consoleApi = {
      getExternalInitConfig: jest.fn(async () => ({
        warehouseId: "warehouse",
        projectId: "project",
        recordId: "record-a",
      })),
      setApiBaseInfo,
      getBaseUrl: jest.fn(() => undefined),
      setBaseUrl: setConsoleBaseUrl,
      getProject: jest.fn(async () => ({
        name: "warehouses/warehouse/projects/project",
        storageCluster: "clusters/cluster",
      })),
      getStorageCluster: jest.fn(async () => {
        await clusterGate.promise;
        return { endpoints: [{ honeybeeAddress: "https://new.example.com" }] };
      }),
    } as unknown as ConsoleApi;
    jest.mocked(useConsoleApi).mockReturnValue(consoleApi);

    const { result } = renderHook(() => useSetShowtUrlKey());
    const pending = result.current("record-a");

    await waitFor(() => {
      expect(setApiBaseInfo).toHaveBeenCalledTimes(1);
      expect(consoleApi.getStorageCluster).toHaveBeenCalledTimes(1);
    });

    permissionGate.reject(new Error("roles unavailable"));
    await expect(pending).rejects.toThrow("roles unavailable");

    clusterGate.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(setExternalInitConfig).not.toHaveBeenCalled();
    expect(setLastExternalInitConfig).not.toHaveBeenCalled();
    expect(setProject).not.toHaveBeenCalled();
    expect(setBaseUrl).not.toHaveBeenCalled();
    expect(setConsoleBaseUrl).not.toHaveBeenCalled();
    expect(setIsReadyForSyncLayout).not.toHaveBeenCalled();
    expect(setShowtUrlKey).not.toHaveBeenCalled();
  });
});
