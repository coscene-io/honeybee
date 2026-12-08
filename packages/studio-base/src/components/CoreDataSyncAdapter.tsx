// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Project } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/project_pb";
import axios from "axios";
import { useEffect, useRef } from "react";
import { useAsync, useAsyncFn } from "react-use";
import { AsyncState } from "react-use/lib/useAsync";

import { useGuaranteedContext } from "@foxglove/hooks";
import Logger from "@foxglove/log";
import { AppSetting } from "@foxglove/studio-base/AppSetting";
import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import { useCurrentUser, UserStore } from "@foxglove/studio-base/context/CoSceneCurrentUserContext";
import {
  CoreDataContext,
  CoreDataStore,
  ExternalInitConfig,
  ExternalInitConfigUpdate,
  useCoreData,
  CoordinatorConfig,
} from "@foxglove/studio-base/context/CoreDataContext";
import {
  SubscriptionEntitlementStore,
  useSubscriptionEntitlement,
} from "@foxglove/studio-base/context/SubscriptionEntitlementContext";
import { TaskStore, useTasks } from "@foxglove/studio-base/context/TasksContext";
import { useAppConfigurationValue } from "@foxglove/studio-base/hooks";
import { Configuration, DevicesApiFactory } from "@foxglove/studio-base/services/api/CoLink";
import { getAppConfig } from "@foxglove/studio-base/util/appConfig";
import { getBrowserSession } from "@foxglove/studio-base/util/browserSession";
import { getDesktopSession } from "@foxglove/studio-base/util/desktopSession";

const selectExternalInitConfig = (state: CoreDataStore) => state.externalInitConfig;
const selectOrganization = (state: CoreDataStore) => state.organization;
const selectCoordinatorConfig = (state: CoreDataStore) => state.coordinatorConfig;
const selectProject = (state: CoreDataStore) => state.project;
const selectSetExternalInitConfig = (state: CoreDataStore) => state.setExternalInitConfig;
const selectBeginExternalInitConfigUpdate = (state: CoreDataStore) =>
  state.beginExternalInitConfigUpdate;
const selectSetIsReadyForSyncLayout = (state: CoreDataStore) => state.setIsReadyForSyncLayout;
const selectSetShowtUrlKey = (state: CoreDataStore) => state.setShowtUrlKey;
const selectSetRecord = (state: CoreDataStore) => state.setRecord;
const selectSetDevice = (state: CoreDataStore) => state.setDevice;
const selectSetJobRun = (state: CoreDataStore) => state.setJobRun;
const selectSetProject = (state: CoreDataStore) => state.setProject;
const selectSetRecordCustomFieldSchema = (state: CoreDataStore) => state.setRecordCustomFieldSchema;
const selectSetDeviceCustomFieldSchema = (state: CoreDataStore) => state.setDeviceCustomFieldSchema;
const selectSetCoordinatorConfig = (state: CoreDataStore) => state.setCoordinatorConfig;
const selectSetColinkApi = (state: CoreDataStore) => state.setColinkApi;
const selectSetOrganization = (state: CoreDataStore) => state.setOrganization;
const selectSetBaseUrl = (state: CoreDataStore) => state.setBaseUrl;

const selectReloadRecordTrigger = (state: CoreDataStore) => state.reloadRecordTrigger;
const selectReloadProjectTrigger = (state: CoreDataStore) => state.reloadProjectTrigger;
const selectReloadDeviceTrigger = (state: CoreDataStore) => state.reloadDeviceTrigger;
const selectReloadJobRunTrigger = (state: CoreDataStore) => state.reloadJobRunTrigger;
const selectReloadRecordCustomFieldSchemaTrigger = (state: CoreDataStore) =>
  state.reloadRecordCustomFieldSchemaTrigger;
const selectReloadDeviceCustomFieldSchemaTrigger = (state: CoreDataStore) =>
  state.reloadDeviceCustomFieldSchemaTrigger;
const selectReloadOrganizationTrigger = (state: CoreDataStore) => state.reloadOrganizationTrigger;

const selectLoginStatus = (state: UserStore) => state.loginStatus;
const selectSetFocusedTask = (state: TaskStore) => state.setFocusedTask;
const selectPaid = (store: SubscriptionEntitlementStore) => store.paid;

const log = Logger.getLogger(__filename);

type ProjectAndBaseUrlResult = {
  project: Project;
  honeybeeAddress?: string;
};

async function fetchProjectAndBaseUrl({
  consoleApi,
  project,
  externalInitConfig,
  isCurrent = () => true,
}: {
  consoleApi: ReturnType<typeof useConsoleApi>;
  project: AsyncState<Project>;
  externalInitConfig: ExternalInitConfig;
  isCurrent?: () => boolean;
}): Promise<ProjectAndBaseUrlResult | undefined> {
  const projectName = `warehouses/${externalInitConfig.warehouseId}/projects/${externalInitConfig.projectId}`;

  const baseReady = project.value?.name === projectName && !!consoleApi.getBaseUrl();
  if (baseReady) {
    return undefined;
  }

  if (!isCurrent()) {
    return undefined;
  }

  const targetProject = await consoleApi.getProject({ projectName });
  if (!isCurrent()) {
    return undefined;
  }

  const storageClusterId = targetProject.storageCluster;
  const storageCluster = await consoleApi.getStorageCluster({ name: storageClusterId });
  if (!isCurrent()) {
    return undefined;
  }
  const honeybeeAddress = storageCluster.endpoints[0]?.honeybeeAddress;

  return { project: targetProject, honeybeeAddress };
}

async function ensureProjectAndBaseUrl({
  consoleApi,
  project,
  externalInitConfig,
  setProject,
  setBaseUrl,
  isCurrent = () => true,
}: {
  consoleApi: ReturnType<typeof useConsoleApi>;
  project: AsyncState<Project>;
  externalInitConfig: ExternalInitConfig;
  setProject: CoreDataStore["setProject"];
  setBaseUrl: CoreDataStore["setBaseUrl"];
  isCurrent?: () => boolean;
}): Promise<void> {
  const projectName = `warehouses/${externalInitConfig.warehouseId}/projects/${externalInitConfig.projectId}`;

  const baseReady = project.value?.name === projectName && !!consoleApi.getBaseUrl();
  if (baseReady) {
    return;
  }

  if (!isCurrent()) {
    return;
  }
  const initialApiBaseInfoGeneration = consoleApi.getApiBaseInfoGeneration();
  setProject({ loading: false, value: undefined });

  const result = await fetchProjectAndBaseUrl({
    consoleApi,
    project,
    externalInitConfig,
    isCurrent,
  });
  if (!result || !isCurrent()) {
    return;
  }

  const currentBaseInfo = consoleApi.getApiBaseInfo();
  if (
    consoleApi.getApiBaseInfoGeneration() !== initialApiBaseInfoGeneration ||
    currentBaseInfo.warehouseId !== externalInitConfig.warehouseId ||
    currentBaseInfo.projectId !== externalInitConfig.projectId
  ) {
    return;
  }

  setProject({ loading: false, value: result.project });
  if (result.honeybeeAddress) {
    setBaseUrl(result.honeybeeAddress);
    consoleApi.setBaseUrl(result.honeybeeAddress);
  }
}

export function useSetExternalInitConfig(): (
  externalInitConfig: ExternalInitConfig,
  options?: {
    isCurrent?: () => boolean;
    update?: ExternalInitConfigUpdate;
    onApiBaseInfoCommitted?: (generation: number) => void;
  },
) => Promise<boolean> {
  const consoleApi = useConsoleApi();
  const project = useCoreData(selectProject);
  const setExternalInitConfig = useCoreData(selectSetExternalInitConfig);
  const beginExternalInitConfigUpdate = useCoreData(selectBeginExternalInitConfigUpdate);
  const setIsReadyForSyncLayout = useCoreData(selectSetIsReadyForSyncLayout);
  const setProject = useCoreData(selectSetProject);
  const setBaseUrl = useCoreData(selectSetBaseUrl);
  const setFocusedTask = useTasks(selectSetFocusedTask);
  const [, setLastExternalInitConfig] = useAppConfigurationValue<string>(
    AppSetting.LAST_EXTERNAL_INIT_CONFIG,
  );
  return async (
    externalInitConfig: ExternalInitConfig,
    options?: {
      isCurrent?: () => boolean;
      update?: ExternalInitConfigUpdate;
      onApiBaseInfoCommitted?: (generation: number) => void;
    },
  ): Promise<boolean> => {
    const update = options?.update ?? beginExternalInitConfigUpdate();
    const requestIsCurrent = options?.isCurrent ?? (() => true);
    const isCurrent = () => update.isCurrent() && requestIsCurrent();
    if (!isCurrent()) {
      return false;
    }

    const taskName =
      externalInitConfig.warehouseId && externalInitConfig.projectId && externalInitConfig.taskId
        ? `warehouses/${externalInitConfig.warehouseId}/projects/${externalInitConfig.projectId}/tasks/${externalInitConfig.taskId}`
        : undefined;

    // Start permission loading, project/storage cluster resolution, and optional task lookup
    // in parallel, committing apiBaseInfo/CoreData/project/baseUrl/focusedTask atomically
    // only after every branch succeeds and both CoreData and apiBaseInfo generations still match.
    let failed = false;
    const isActive = () => !failed && isCurrent();

    const projectPromise = fetchProjectAndBaseUrl({
      consoleApi,
      project,
      externalInitConfig,
      isCurrent: isActive,
    }).catch((error: unknown) => {
      failed = true;
      throw error;
    });

    const taskPromise = taskName
      ? consoleApi.getTask({ taskName }).catch((error: unknown) => {
          // Optional task lookup (e.g. direct record links with a deleted or inaccessible taskId)
          // must not block layout readiness or record playback.
          log.warn("Failed to load focused task during initialization:", error);
          return undefined;
        })
      : Promise.resolve(undefined);

    const prerequisitesPromise = Promise.all([projectPromise, taskPromise]);

    const baseInfoPromise = consoleApi
      .setApiBaseInfo(
        {
          projectId: externalInitConfig.projectId,
          warehouseId: externalInitConfig.warehouseId,
          recordId: externalInitConfig.recordId,
        },
        { isCurrent: isActive, commitAfter: prerequisitesPromise },
      )
      .catch((error: unknown) => {
        failed = true;
        throw error;
      });
    // setApiBaseInfo increments #apiBaseInfoGeneration synchronously before its first await.
    const committedApiBaseInfoGeneration = consoleApi.getApiBaseInfoGeneration();
    const isApiBaseInfoCurrent = () =>
      consoleApi.getApiBaseInfoGeneration() === committedApiBaseInfoGeneration;

    const [baseInfoCommitted, [projectResult, focusedTask]] = await Promise.all([
      baseInfoPromise,
      prerequisitesPromise,
    ]);
    if (!baseInfoCommitted || !isActive() || !isApiBaseInfoCurrent()) {
      return false;
    }

    options?.onApiBaseInfoCommitted?.(committedApiBaseInfoGeneration);
    void setLastExternalInitConfig(JSON.stringify(externalInitConfig));
    setExternalInitConfig(externalInitConfig);
    if (projectResult) {
      setProject({ loading: false, value: projectResult.project });
      if (projectResult.honeybeeAddress) {
        setBaseUrl(projectResult.honeybeeAddress);
        consoleApi.setBaseUrl(projectResult.honeybeeAddress);
      }
    }
    if (focusedTask) {
      setFocusedTask(focusedTask);
    }

    // 设置 isReadyForSyncLayout 标志，表示项目/用户上下文已可用于 layout manager
    setIsReadyForSyncLayout({ isReadyForSyncLayout: true });

    return true;
  };
}

export function useSetShowtUrlKey(): (
  showtUrlKey: string,
  options?: {
    isCurrent?: () => boolean;
    onApiBaseInfoCommitted?: (generation: number) => void;
  },
) => Promise<boolean> {
  const consoleApi = useConsoleApi();
  const setShowtUrlKey = useCoreData(selectSetShowtUrlKey);
  const beginExternalInitConfigUpdate = useCoreData(selectBeginExternalInitConfigUpdate);
  const setExternalInitConfig = useSetExternalInitConfig();

  return async (
    showtUrlKey: string,
    options?: {
      isCurrent?: () => boolean;
      onApiBaseInfoCommitted?: (generation: number) => void;
    },
  ): Promise<boolean> => {
    const update = beginExternalInitConfigUpdate();
    const requestIsCurrent = options?.isCurrent ?? (() => true);
    const isCurrent = () => update.isCurrent() && requestIsCurrent();
    const externalInitConfig = await consoleApi.getExternalInitConfig(showtUrlKey);
    if (!isCurrent()) {
      return false;
    }

    let committedApiBaseInfoGeneration: number | undefined;
    const committed = await setExternalInitConfig(externalInitConfig, {
      isCurrent: requestIsCurrent,
      update,
      onApiBaseInfoCommitted: (generation) => {
        committedApiBaseInfoGeneration = generation;
        options?.onApiBaseInfoCommitted?.(generation);
      },
    });
    if (
      !committed ||
      !isCurrent() ||
      (committedApiBaseInfoGeneration != undefined &&
        consoleApi.getApiBaseInfoGeneration() !== committedApiBaseInfoGeneration)
    ) {
      return false;
    }

    setShowtUrlKey(showtUrlKey);
    return true;
  };
}

export function CoreDataSyncAdapter(): ReactNull {
  const coreDataStore = useGuaranteedContext(CoreDataContext);
  const externalInitConfig = useCoreData(selectExternalInitConfig);
  const organization = useCoreData(selectOrganization);
  const coordinatorConfig = useCoreData(selectCoordinatorConfig);
  const project = useCoreData(selectProject);

  const setOrganization = useCoreData(selectSetOrganization);
  const setRecord = useCoreData(selectSetRecord);
  const setDevice = useCoreData(selectSetDevice);
  const setProject = useCoreData(selectSetProject);
  const setJobRun = useCoreData(selectSetJobRun);
  const setRecordCustomFieldSchema = useCoreData(selectSetRecordCustomFieldSchema);
  const setDeviceCustomFieldSchema = useCoreData(selectSetDeviceCustomFieldSchema);
  const setCoordinatorConfig = useCoreData(selectSetCoordinatorConfig);
  const setColinkApi = useCoreData(selectSetColinkApi);
  const setBaseUrl = useCoreData(selectSetBaseUrl);

  const reloadRecordTrigger = useCoreData(selectReloadRecordTrigger);
  const reloadProjectTrigger = useCoreData(selectReloadProjectTrigger);
  const reloadDeviceTrigger = useCoreData(selectReloadDeviceTrigger);
  const reloadJobRunTrigger = useCoreData(selectReloadJobRunTrigger);
  const reloadRecordCustomFieldSchemaTrigger = useCoreData(
    selectReloadRecordCustomFieldSchemaTrigger,
  );
  const reloadDeviceCustomFieldSchemaTrigger = useCoreData(
    selectReloadDeviceCustomFieldSchemaTrigger,
  );
  const reloadOrganizationTrigger = useCoreData(selectReloadOrganizationTrigger);

  const loginStatus = useCurrentUser(selectLoginStatus);

  const paid = useSubscriptionEntitlement(selectPaid);

  const consoleApi = useConsoleApi();

  const [, syncOrganization] = useAsyncFn(async () => {
    setOrganization({ loading: true, value: undefined });
    const organization = await consoleApi.getOrg("organizations/current");

    setOrganization({ loading: false, value: organization });
  }, [consoleApi, setOrganization]);

  useEffect(() => {
    if (loginStatus === "alreadyLogin") {
      syncOrganization().catch((error: unknown) => {
        log.error(error);
      });
    }
  }, [syncOrganization, reloadOrganizationTrigger, loginStatus]);

  // Project
  const [, syncProjects] = useAsyncFn(async () => {
    if (externalInitConfig == undefined) {
      return;
    }

    await ensureProjectAndBaseUrl({
      consoleApi,
      project,
      externalInitConfig,
      setProject,
      setBaseUrl,
    });
  }, [externalInitConfig, project, setProject, consoleApi, setBaseUrl]);

  useEffect(() => {
    if (externalInitConfig?.warehouseId && externalInitConfig.projectId) {
      syncProjects().catch((error: unknown) => {
        log.error(error);
      });
    }
    /** don't listen externalInitConfig, useSetExternalInitConfig will ensure project is initialized
     *  here only as reloadProjectTrigger trigger
     */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadProjectTrigger]);

  // Record
  const recordRequestGenerationRef = useRef(0);
  const [, syncRecord] = useAsyncFn(async () => {
    if (
      externalInitConfig?.warehouseId &&
      externalInitConfig.projectId &&
      externalInitConfig.recordId
    ) {
      const { warehouseId, projectId, recordId } = externalInitConfig;
      const requestGeneration = ++recordRequestGenerationRef.current;
      const previousRecord = coreDataStore.getState().record.value;
      const recordName = `warehouses/${warehouseId}/projects/${projectId}/records/${recordId}`;
      const isCurrentRequest = () => {
        const currentConfig = coreDataStore.getState().externalInitConfig;
        return (
          requestGeneration === recordRequestGenerationRef.current &&
          currentConfig?.warehouseId === warehouseId &&
          currentConfig.projectId === projectId &&
          currentConfig.recordId === recordId
        );
      };

      setRecord({ loading: true, value: previousRecord });
      try {
        const targetRecord = await consoleApi.getRecord({ recordName });
        if (!isCurrentRequest()) {
          return;
        }
        setRecord({ loading: false, value: targetRecord });
      } catch (error) {
        if (!isCurrentRequest()) {
          return;
        }
        setRecord(
          previousRecord?.name === recordName
            ? { loading: false, value: previousRecord }
            : {
                loading: false,
                error: error instanceof Error ? error : new Error(String(error)),
              },
        );
        log.error(error);
      }
    }
  }, [coreDataStore, externalInitConfig, setRecord, consoleApi]);

  useEffect(() => {
    if (
      externalInitConfig?.warehouseId &&
      externalInitConfig.projectId &&
      externalInitConfig.recordId
    ) {
      void syncRecord();
    }

    return () => {
      recordRequestGenerationRef.current += 1;
    };
  }, [
    syncRecord,
    reloadRecordTrigger,
    externalInitConfig?.warehouseId,
    externalInitConfig?.projectId,
    externalInitConfig?.recordId,
  ]);

  // JobRun
  const [, syncJobRuns] = useAsyncFn(async () => {
    if (
      externalInitConfig?.warehouseId &&
      externalInitConfig.projectId &&
      externalInitConfig.jobRunsId
    ) {
      setJobRun({ loading: true, value: undefined });
      const jobRunName = `warehouses/${externalInitConfig.warehouseId}/projects/${externalInitConfig.projectId}/workflowRuns/${externalInitConfig.workflowRunsId}/jobRuns/${externalInitConfig.jobRunsId}`;
      const targetJobRun = await consoleApi.getJobRun(jobRunName);

      setJobRun({ loading: false, value: targetJobRun });
    }
  }, [
    externalInitConfig?.jobRunsId,
    externalInitConfig?.workflowRunsId,
    externalInitConfig?.warehouseId,
    externalInitConfig?.projectId,
    setJobRun,
    consoleApi,
  ]);

  useEffect(() => {
    if (
      externalInitConfig?.warehouseId &&
      externalInitConfig.projectId &&
      externalInitConfig.jobRunsId
    ) {
      syncJobRuns().catch((error: unknown) => {
        log.error(error);
      });
    }
  }, [
    syncJobRuns,
    reloadJobRunTrigger,
    externalInitConfig?.warehouseId,
    externalInitConfig?.projectId,
    externalInitConfig?.jobRunsId,
  ]);

  // Device
  const [, syncDevice] = useAsyncFn(async () => {
    if (
      paid &&
      externalInitConfig?.warehouseId &&
      externalInitConfig.projectId &&
      externalInitConfig.deviceId
    ) {
      setDevice({ loading: true, value: undefined });
      const deviceName = `devices/${externalInitConfig.deviceId}`;
      const targetDevice = await consoleApi.getDevice({ deviceName });
      setDevice({ loading: false, value: targetDevice });
    }
  }, [externalInitConfig, setDevice, consoleApi, paid]);

  useEffect(() => {
    if (
      paid &&
      externalInitConfig?.warehouseId &&
      externalInitConfig.projectId &&
      externalInitConfig.deviceId
    ) {
      syncDevice().catch((error: unknown) => {
        log.error(error);
      });
    }
  }, [
    syncDevice,
    reloadDeviceTrigger,
    externalInitConfig?.warehouseId,
    externalInitConfig?.projectId,
    externalInitConfig?.deviceId,
    paid,
  ]);

  // RecordCustomFieldSchema
  const [, syncRecordCustomFieldSchema] = useAsyncFn(async () => {
    if (externalInitConfig?.warehouseId && externalInitConfig.projectId) {
      const customFieldSchema = await consoleApi.getRecordCustomFieldSchema(
        `warehouses/${externalInitConfig.warehouseId}/projects/${externalInitConfig.projectId}`,
      );
      setRecordCustomFieldSchema(customFieldSchema);
    }
  }, [
    externalInitConfig?.warehouseId,
    externalInitConfig?.projectId,
    consoleApi,
    setRecordCustomFieldSchema,
  ]);

  useEffect(() => {
    if (externalInitConfig?.warehouseId && externalInitConfig.projectId) {
      syncRecordCustomFieldSchema().catch((error: unknown) => {
        log.error(error);
      });
    }
  }, [
    syncRecordCustomFieldSchema,
    reloadRecordCustomFieldSchemaTrigger,
    externalInitConfig?.warehouseId,
    externalInitConfig?.projectId,
  ]);

  // DeviceCustomFieldSchema
  const [, syncDevideCustomFieldSchema] = useAsyncFn(async () => {
    if (paid && externalInitConfig?.warehouseId && externalInitConfig.projectId) {
      const customFieldSchema = await consoleApi.getDeviceCustomFieldSchema();
      setDeviceCustomFieldSchema(customFieldSchema);
    }
  }, [
    externalInitConfig?.warehouseId,
    externalInitConfig?.projectId,
    consoleApi,
    setDeviceCustomFieldSchema,
    paid,
  ]);

  useEffect(() => {
    if (paid && externalInitConfig?.warehouseId && externalInitConfig.projectId) {
      syncDevideCustomFieldSchema().catch((error: unknown) => {
        log.error(error);
      });
    }
  }, [
    syncDevideCustomFieldSchema,
    reloadDeviceCustomFieldSchemaTrigger,
    externalInitConfig?.warehouseId,
    externalInitConfig?.projectId,
    paid,
  ]);

  // CoordinatorConfig
  useAsync(async () => {
    if (organization.value != undefined) {
      const appConfig = getAppConfig();

      const coordinatorConfig: CoordinatorConfig = await consoleApi.getCoordinatorConfig({
        currentOrganizationId: organization.value.name.split("/").pop() ?? "",
        coordinatorUrl: appConfig.COORDINATOR_URL ?? "",
      });

      setCoordinatorConfig(coordinatorConfig);
    }
  }, [organization.value, consoleApi, setCoordinatorConfig]);

  // ColinkApi
  useAsync(async () => {
    const session = getBrowserSession() ?? getDesktopSession();
    const orgJwt = session?.credential ?? localStorage.getItem("coScene_org_jwt");
    if (
      coordinatorConfig == undefined ||
      !coordinatorConfig.enabled ||
      coordinatorConfig.target_server === "" ||
      orgJwt == undefined
    ) {
      return;
    }

    const transport = session == undefined ? axios : axios.create();
    if (session != undefined) {
      transport.interceptors.request.use((config) => {
        session.assertCurrent(orgJwt);
        config.signal = session.requestSignal(config.signal as AbortSignal | undefined);
        return config;
      });
      transport.interceptors.response.use(
        (response) => {
          session.assertCurrent(orgJwt);
          return response;
        },
        (error: unknown) => {
          if (axios.isAxiosError(error) && error.response?.status === 401) {
            session.rejectCredential(orgJwt);
          }
          session.assertCurrent(orgJwt);
          throw error;
        },
      );
    }
    const api = DevicesApiFactory(
      new Configuration({
        accessToken: () => {
          session?.assertCurrent(orgJwt);
          return orgJwt;
        },
        basePath: `${coordinatorConfig.target_server}/api`,
      }),
      undefined,
      transport,
    );

    setColinkApi(api);
  }, [coordinatorConfig, setColinkApi]);

  return ReactNull;
}
