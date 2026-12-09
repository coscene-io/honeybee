/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Policy_Effect } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/role_pb";
import { renderHook, waitFor } from "@testing-library/react";

import { useSetShowtUrlKey } from "@foxglove/studio-base/components/CoreDataSyncAdapter";
import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import { CoreDataStore, useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import { useTasks } from "@foxglove/studio-base/context/TasksContext";
import { useAppConfigurationValue } from "@foxglove/studio-base/hooks";
import CoSceneConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import type ConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import { getPromiseClient } from "@foxglove/studio-base/util/coscene";
import { EndpointDataplatformV1alph3 } from "@foxglove/studio-base/util/permission/endpoint";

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
jest.mock("@foxglove/studio-base/util/coscene", () => ({
  ...jest.requireActual("@foxglove/studio-base/util/coscene"),
  getPromiseClient: jest.fn(),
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
      return true;
    });
    const consoleApi = {
      getExternalInitConfig: jest.fn(async (key: string) => ({
        warehouseId: "warehouse",
        projectId: "project",
        recordId: key,
      })),
      setApiBaseInfo,
      getApiBaseInfoGeneration: jest.fn(() => 0),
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
      return true;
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
      getApiBaseInfoGeneration: jest.fn(() => 0),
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
          return false;
        }
        baseInfoCommitted = true;
        return true;
      },
    );
    const consoleApi = {
      getExternalInitConfig: jest.fn(async () => ({
        warehouseId: "warehouse",
        projectId: "project",
        recordId: "record-a",
      })),
      setApiBaseInfo,
      getApiBaseInfoGeneration: jest.fn(() => 0),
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
      getApiBaseInfoGeneration: jest.fn(() => 0),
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

  it.each(["external-finishes-first", "external-finishes-after-project-cluster"] as const)(
    "aborts without publishing torn state when an external setApiBaseInfo supersedes useSetShowtUrlKey (%s)",
    async (completionOrder) => {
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

      const projectBRolesGate = deferred();
      const projectARolesGate = deferred();
      const projectBClusterGate = deferred();

      const listUserRoles = jest.fn(async ({ parent }: { parent?: string }) => {
        if (parent === "warehouses/warehouse-b/projects/project-b") {
          await projectBRolesGate.promise;
        } else if (parent === "warehouses/warehouse-a/projects/project-a") {
          await projectARolesGate.promise;
        }
        return { userRoles: [] };
      });
      jest.mocked(getPromiseClient).mockReturnValue({
        listUserRoles,
        getProject: jest.fn(async () => ({
          name: "warehouses/warehouse-b/projects/project-b",
          storageCluster: "clusters/cluster-b",
        })),
        getStorageCluster: jest.fn(async () => {
          await projectBClusterGate.promise;
          return { endpoints: [{ honeybeeAddress: "https://cluster-b.example.com" }] };
        }),
      } as never);

      const realConsoleApi = new CoSceneConsoleApi(
        "https://initial.example.com",
        "https://bff.example.com",
        "Bearer test-token",
      );
      jest.spyOn(realConsoleApi, "getExternalInitConfig").mockResolvedValue({
        warehouseId: "warehouse-b",
        projectId: "project-b",
        recordId: "record-b",
      });
      jest.mocked(useConsoleApi).mockReturnValue(realConsoleApi);

      const { result } = renderHook(() => useSetShowtUrlKey());
      const recordBSelection = result.current("record-b");

      await waitFor(() => {
        expect(listUserRoles).toHaveBeenCalledWith(
          expect.objectContaining({ parent: "warehouses/warehouse-b/projects/project-b" }),
        );
      });

      const externalProjectA = {
        warehouseId: "warehouse-a",
        projectId: "project-a",
      };

      if (completionOrder === "external-finishes-first") {
        // External caller (e.g. handleStartCollectionPreLogic) supersedes and finishes first.
        projectARolesGate.resolve();
        const committedA = await realConsoleApi.setApiBaseInfo(externalProjectA);
        expect(committedA).toBe(true);

        projectBRolesGate.resolve();
        projectBClusterGate.resolve();
        await expect(recordBSelection).resolves.toBe(false);
      } else {
        // Project B's roles finish first while waiting on GetStorageCluster, then external caller
        // supersedes generation before GetStorageCluster resolves and finishes after Project B.
        projectBRolesGate.resolve();
        await Promise.resolve();
        await Promise.resolve();

        const externalUpdateA = realConsoleApi.setApiBaseInfo(externalProjectA);
        projectBClusterGate.resolve();
        await expect(recordBSelection).resolves.toBe(false);

        projectARolesGate.resolve();
        await expect(externalUpdateA).resolves.toBe(true);
      }

      expect(realConsoleApi.getApiBaseInfo()).toEqual(externalProjectA);
      expect(realConsoleApi.getBaseUrl()).toBe("https://initial.example.com");
      expect(setExternalInitConfig).not.toHaveBeenCalled();
      expect(setLastExternalInitConfig).not.toHaveBeenCalled();
      expect(setProject).not.toHaveBeenCalled();
      expect(setBaseUrl).not.toHaveBeenCalled();
      expect(setIsReadyForSyncLayout).not.toHaveBeenCalled();
      expect(setShowtUrlKey).not.toHaveBeenCalled();
    },
  );

  it("commits layout readiness and showtUrlKey immediately without waiting for a never-resolving GetTask", async () => {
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

    const projectB = {
      name: "warehouses/warehouse-b/projects/project-b",
      storageCluster: "clusters/cluster-b",
    };
    const getTask = jest.fn(async () => await new Promise<never>(() => {}));
    jest.mocked(getPromiseClient).mockReturnValue({
      listUserRoles: jest.fn(async () => ({ userRoles: [] })),
      getProject: jest.fn(async () => projectB),
      getStorageCluster: jest.fn(async () => ({
        endpoints: [{ honeybeeAddress: "https://cluster-b.example.com" }],
      })),
      getTask,
    } as never);

    const realConsoleApi = new CoSceneConsoleApi(
      "https://initial.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );
    const recordInitConfig = {
      warehouseId: "warehouse-b",
      projectId: "project-b",
      recordId: "record-b",
      taskId: "stuck-task",
    };
    jest.spyOn(realConsoleApi, "getExternalInitConfig").mockResolvedValue(recordInitConfig);
    jest.mocked(useConsoleApi).mockReturnValue(realConsoleApi);

    const { result } = renderHook(() => useSetShowtUrlKey());
    // Must resolve immediately even though getTask never settles.
    await expect(result.current("record-with-stuck-task")).resolves.toBe(true);

    expect(getTask).toHaveBeenCalledTimes(1);
    expect(realConsoleApi.getApiBaseInfo()).toEqual({
      warehouseId: "warehouse-b",
      projectId: "project-b",
      recordId: "record-b",
    });
    expect(realConsoleApi.getBaseUrl()).toBe("https://cluster-b.example.com");
    expect(setExternalInitConfig).toHaveBeenCalledWith(recordInitConfig);
    expect(setLastExternalInitConfig).toHaveBeenCalledWith(JSON.stringify(recordInitConfig));
    expect(setProject).toHaveBeenCalledWith({ loading: false, value: projectB });
    expect(setBaseUrl).toHaveBeenCalledWith("https://cluster-b.example.com");
    expect(setIsReadyForSyncLayout).toHaveBeenCalledWith({ isReadyForSyncLayout: true });
    expect(setShowtUrlKey).toHaveBeenCalledWith("record-with-stuck-task");
    expect(setFocusedTask).not.toHaveBeenCalled();
  });

  it.each(["data-collection-api-switch", "newer-record-selection"] as const)(
    "ignores a late-resolving background GetTask after %s",
    async (switchKind) => {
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

      const taskGate = deferred();
      const getTask = jest.fn(async () => {
        await taskGate.promise;
        return { name: "warehouses/warehouse-b/projects/project-b/tasks/task-b" };
      });
      const listUserRoles = jest.fn(async ({ parent }: { parent?: string }) => {
        if (!parent) {
          return { userRoles: [{ code: "ORGANIZATION_READER" }] };
        }
        if (parent === "warehouses/warehouse-a/projects/project-a") {
          return {
            userRoles: [
              {
                code: "PROJECT_ADMIN",
                policy: {
                  statements: [
                    {
                      effect: Policy_Effect.ALLOW,
                      actions: [EndpointDataplatformV1alph3.GetTask],
                    },
                  ],
                },
              },
            ],
          };
        }
        return { userRoles: [] };
      });
      jest.mocked(getPromiseClient).mockReturnValue({
        listUserRoles,
        getProject: jest.fn(async ({ name }: { name: string }) => ({
          name,
          storageCluster: name.includes("project-c") ? "clusters/cluster-c" : "clusters/cluster-b",
        })),
        getStorageCluster: jest.fn(async ({ name }: { name: string }) => ({
          endpoints: [
            {
              honeybeeAddress: name.includes("cluster-c")
                ? "https://cluster-c.example.com"
                : "https://cluster-b.example.com",
            },
          ],
        })),
        getTask,
      } as never);

      const realConsoleApi = new CoSceneConsoleApi(
        "https://initial.example.com",
        "https://bff.example.com",
        "Bearer test-token",
      );
      jest
        .spyOn(realConsoleApi, "getExternalInitConfig")
        .mockImplementation(async (key: string) => {
          if (key === "record-c") {
            return {
              warehouseId: "warehouse-c",
              projectId: "project-c",
              recordId: "record-c",
            };
          }
          return {
            warehouseId: "warehouse-b",
            projectId: "project-b",
            recordId: "record-b",
            taskId: "task-b",
          };
        });
      jest.mocked(useConsoleApi).mockReturnValue(realConsoleApi);

      const { result } = renderHook(() => useSetShowtUrlKey());
      await expect(result.current("record-b")).resolves.toBe(true);
      expect(getTask).toHaveBeenCalledTimes(1);
      expect(setFocusedTask).not.toHaveBeenCalled();

      if (switchKind === "data-collection-api-switch") {
        // DataCollection switches consoleApi to projectA without touching CoreData generation.
        const projectAConfig = {
          warehouseId: "warehouse-a",
          projectId: "project-a",
        };
        await expect(realConsoleApi.setApiBaseInfo(projectAConfig)).resolves.toBe(true);

        taskGate.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(setFocusedTask).not.toHaveBeenCalled();
        expect(realConsoleApi.getApiBaseInfo()).toEqual(projectAConfig);
        expect(realConsoleApi.getTask.permission()).toBe(true);
      } else {
        // A newer record selection commits before the old background getTask resolves.
        await expect(result.current("record-c")).resolves.toBe(true);

        taskGate.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(setFocusedTask).not.toHaveBeenCalled();
        expect(realConsoleApi.getApiBaseInfo()).toEqual({
          warehouseId: "warehouse-c",
          projectId: "project-c",
          recordId: "record-c",
        });
        expect(realConsoleApi.getBaseUrl()).toBe("https://cluster-c.example.com");
        expect(setShowtUrlKey).toHaveBeenLastCalledWith("record-c");
      }
    },
  );

  it("treats direct-link GetTask failure as non-fatal so layout readiness and playback still commit cleanly", async () => {
    const projectAConfig = {
      warehouseId: "warehouse-a",
      projectId: "project-a",
    };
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

    const taskGate = deferred();
    const projectB = {
      name: "warehouses/warehouse-b/projects/project-b",
      storageCluster: "clusters/cluster-b",
    };
    const getStorageCluster = jest.fn(async () => ({
      endpoints: [{ honeybeeAddress: "https://cluster-b.example.com" }],
    }));
    const getTask = jest.fn(async () => {
      await taskGate.promise;
      return { name: "warehouses/warehouse-b/projects/project-b/tasks/deleted-task" };
    });
    jest.mocked(getPromiseClient).mockReturnValue({
      listUserRoles: jest.fn(async () => ({ userRoles: [] })),
      getProject: jest.fn(async () => projectB),
      getStorageCluster,
      getTask,
    } as never);

    const realConsoleApi = new CoSceneConsoleApi(
      "https://cluster-a.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );
    await realConsoleApi.setApiBaseInfo(projectAConfig);
    const recordInitConfig = {
      warehouseId: "warehouse-b",
      projectId: "project-b",
      recordId: "record-b",
      taskId: "deleted-task",
    };
    jest.spyOn(realConsoleApi, "getExternalInitConfig").mockResolvedValue(recordInitConfig);
    jest.mocked(useConsoleApi).mockReturnValue(realConsoleApi);

    const { result } = renderHook(() => useSetShowtUrlKey());
    // Startup commit completes immediately before the background GetTask rejects.
    await expect(result.current("record-with-deleted-task")).resolves.toBe(true);
    expect(getStorageCluster).toHaveBeenCalledTimes(1);
    expect(getTask).toHaveBeenCalledTimes(1);

    taskGate.reject(new Error("task not found"));
    await waitFor(() => {
      expect(console.warn).toHaveBeenCalledWith(
        "Failed to load focused task during initialization:",
        expect.any(Error),
      );
    });
    (console.warn as jest.Mock).mockClear();
    expect(realConsoleApi.getApiBaseInfo()).toEqual({
      warehouseId: "warehouse-b",
      projectId: "project-b",
      recordId: "record-b",
    });
    expect(realConsoleApi.getBaseUrl()).toBe("https://cluster-b.example.com");
    expect(setExternalInitConfig).toHaveBeenCalledWith(recordInitConfig);
    expect(setLastExternalInitConfig).toHaveBeenCalledWith(JSON.stringify(recordInitConfig));
    expect(setProject).toHaveBeenCalledWith({ loading: false, value: projectB });
    expect(setBaseUrl).toHaveBeenCalledWith("https://cluster-b.example.com");
    expect(setIsReadyForSyncLayout).toHaveBeenCalledWith({ isReadyForSyncLayout: true });
    expect(setShowtUrlKey).toHaveBeenCalledWith("record-with-deleted-task");
    expect(setFocusedTask).not.toHaveBeenCalled();
  });
});
