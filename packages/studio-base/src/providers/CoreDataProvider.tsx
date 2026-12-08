// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

import { Organization } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/organization_pb";
import { Project } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/project_pb";
import { Device } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/device_pb";
import { Record } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/record_pb";
import { CustomFieldSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/common/custom_field_pb";
import { JobRun } from "@coscene-io/cosceneapis-es-v2/coscene/matrix/v1alpha1/resources/job_run_pb";
import { ReactNode, useEffect, useState } from "react";
import { AsyncState } from "react-use/lib/useAsyncFn";
import { createStore } from "zustand";

import {
  CoreDataContext,
  CoreDataStore,
  DataSource,
  DirectPlaybackTopicsState,
  ExternalInitConfig,
  CoordinatorConfig,
} from "@foxglove/studio-base/context/CoreDataContext";
import { DevicesApiFactory } from "@foxglove/studio-base/services/api/CoLink";
import {
  getDesktopSession,
  preservesDesktopPlayback,
  subscribeDesktopSession,
} from "@foxglove/studio-base/util/desktopSession";
import { SHARE_MANIFEST_DATA_SOURCE_ID } from "@foxglove/studio-base/util/shareManifest";

const defaultCoreDataStore = {
  showtUrlKey: undefined,
  externalInitConfig: undefined,
  isReadyForSyncLayout: undefined,
  dataSource: undefined,
  directPlaybackTopics: undefined,

  organization: { loading: true, value: undefined },
  project: { loading: true, value: undefined },
  device: { loading: true, value: undefined },
  record: { loading: true, value: undefined },
  jobRun: { loading: true, value: undefined },

  recordCustomFieldSchema: undefined,
  deviceCustomFieldSchema: undefined,

  coordinatorConfig: undefined,
  colinkApi: undefined,

  reloadRecordTrigger: 0,
  reloadProjectTrigger: 0,
  reloadDeviceTrigger: 0,
  reloadJobRunTrigger: 0,
  reloadRecordCustomFieldSchemaTrigger: 0,
  reloadDeviceCustomFieldSchemaTrigger: 0,
  reloadOrganizationTrigger: 0,
};

function CreateCoreDataStore() {
  type EnableList = ReturnType<CoreDataStore["getEnableList"]>;

  // Keep a cached enable list so selectors get a stable reference unless values change.
  let cachedEnableList: EnableList | undefined;
  let externalInitConfigUpdateGeneration = 0;

  return createStore<CoreDataStore>((set, get) => ({
    ...defaultCoreDataStore,

    setShowtUrlKey: (showtUrlKey: string) => {
      set({ showtUrlKey });
    },
    setExternalInitConfig: (externalInitConfig: ExternalInitConfig) => {
      set({ externalInitConfig });
    },
    beginExternalInitConfigUpdate: () => {
      const generation = ++externalInitConfigUpdateGeneration;
      return {
        isCurrent: () => generation === externalInitConfigUpdateGeneration,
      };
    },
    setIsReadyForSyncLayout: ({ isReadyForSyncLayout }) => {
      set({ isReadyForSyncLayout });
    },
    setDataSource: (dataSource: DataSource | undefined) => {
      set({ dataSource });
    },
    setDirectPlaybackTopics: (directPlaybackTopics: DirectPlaybackTopicsState | undefined) => {
      set({ directPlaybackTopics });
    },
    setOrganization: (organization: AsyncState<Organization>) => {
      set({ organization });
    },
    setRecord: (record: AsyncState<Record>) => {
      set({ record });
    },
    setDevice: (device: AsyncState<Device>) => {
      set({ device });
    },
    setJobRun: (jobRun: AsyncState<JobRun>) => {
      set({ jobRun });
    },
    setProject: (project: AsyncState<Project>) => {
      set({ project });
    },
    setRecordCustomFieldSchema: (recordCustomFieldSchema: CustomFieldSchema) => {
      set({ recordCustomFieldSchema });
    },
    setDeviceCustomFieldSchema: (deviceCustomFieldSchema: CustomFieldSchema) => {
      set({ deviceCustomFieldSchema });
    },
    setCoordinatorConfig: (coordinatorConfig: CoordinatorConfig) => {
      set({ coordinatorConfig });
    },
    setColinkApi: (colinkApi: ReturnType<typeof DevicesApiFactory>) => {
      set({ colinkApi });
    },
    setBaseUrl: (baseUrl: string) => {
      set({ baseUrl });
    },

    refreshOrganization: () => {
      set({ reloadOrganizationTrigger: get().reloadOrganizationTrigger + 1 });
    },
    refreshProject: () => {
      set({ reloadProjectTrigger: get().reloadProjectTrigger + 1 });
    },
    refreshDevice: () => {
      set({ reloadDeviceTrigger: get().reloadDeviceTrigger + 1 });
    },
    refreshRecord: () => {
      set({ reloadRecordTrigger: get().reloadRecordTrigger + 1 });
    },
    refreshJobRun: () => {
      set({ reloadJobRunTrigger: get().reloadJobRunTrigger + 1 });
    },
    refreshRecordCustomFieldSchema: () => {
      set({ reloadRecordCustomFieldSchemaTrigger: get().reloadRecordCustomFieldSchemaTrigger + 1 });
    },
    refreshDeviceCustomFieldSchema: () => {
      set({ reloadDeviceCustomFieldSchemaTrigger: get().reloadDeviceCustomFieldSchemaTrigger + 1 });
    },

    resetCoreDataStore: () => {
      externalInitConfigUpdateGeneration++;
      set(defaultCoreDataStore);
    },

    getEnableList: () => {
      const { dataSource, project, externalInitConfig } = get();

      if (dataSource?.id === SHARE_MANIFEST_DATA_SOURCE_ID) {
        const next: EnableList = {
          event: "DISABLE",
          playlist: "DISABLE",
          task: "DISABLE",
          layoutSync: "DISABLE",
          recordInfo: "DISABLE",
        };
        if (
          cachedEnableList?.event === next.event &&
          cachedEnableList.playlist === next.playlist &&
          cachedEnableList.task === next.task &&
          cachedEnableList.layoutSync === next.layoutSync &&
          cachedEnableList.recordInfo === next.recordInfo
        ) {
          return cachedEnableList;
        }
        cachedEnableList = next;
        return next;
      }

      const next: EnableList = {
        event:
          dataSource?.type === "connection" && dataSource.id === "coscene-data-platform"
            ? "ENABLE"
            : "DISABLE",
        playlist:
          dataSource?.type === "connection" && dataSource.id === "coscene-data-platform"
            ? "ENABLE"
            : "DISABLE",
        task: project.value != undefined ? "ENABLE" : "DISABLE",
        layoutSync:
          externalInitConfig?.warehouseId && externalInitConfig.projectId ? "ENABLE" : "DISABLE",
        recordInfo:
          dataSource?.type === "connection" && dataSource.id === "coscene-data-platform"
            ? "ENABLE"
            : "DISABLE",
      };

      if (
        cachedEnableList?.event === next.event &&
        cachedEnableList.playlist === next.playlist &&
        cachedEnableList.task === next.task &&
        cachedEnableList.layoutSync === next.layoutSync &&
        cachedEnableList.recordInfo === next.recordInfo
      ) {
        return cachedEnableList;
      }

      cachedEnableList = next;
      return next;
    },
  }));
}

export default function CoreDataProvider({
  children,
}: {
  children?: ReactNode;
}): React.JSX.Element {
  const [store] = useState(CreateCoreDataStore);
  useEffect(() => {
    if (getDesktopSession() == undefined) {
      return;
    }
    return subscribeDesktopSession(() => {
      const dataSource = preservesDesktopPlayback() ? store.getState().dataSource : undefined;
      store.getState().resetCoreDataStore();
      store.setState({ dataSource });
    });
  }, [store]);

  return <CoreDataContext.Provider value={store}>{children}</CoreDataContext.Provider>;
}
