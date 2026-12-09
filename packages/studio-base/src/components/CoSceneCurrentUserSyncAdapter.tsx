// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import { RoleSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/role_pb";
import { useEffect, useRef } from "react";
import { useAsyncFn } from "react-use";

import Logger from "@foxglove/log";
import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import {
  useCurrentUser,
  UserStore,
  OrganizationRoleEnum,
  ProjectRoleEnum,
  OrganizationRoleWeight,
  ProjectRoleWeight,
  User,
} from "@foxglove/studio-base/context/CoSceneCurrentUserContext";
import { CoreDataStore, useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import { getDomainConfig } from "@foxglove/studio-base/util/appConfig";

const log = Logger.getLogger(__filename);

const selectCurrentUser = (store: UserStore) => store.user;
const selectLoginStatus = (store: UserStore) => store.loginStatus;

const selectSetUserRole = (store: UserStore) => store.setRole;
const selectSetUser = (store: UserStore) => store.setUser;

const selectExternalInitConfig = (state: CoreDataStore) => state.externalInitConfig;

export function CoSceneCurrentUserSyncAdapter(): ReactNull {
  const domainConfig = getDomainConfig();

  const loginStatus = useCurrentUser(selectLoginStatus);
  const currentUser = useCurrentUser(selectCurrentUser);

  const setUserRole = useCurrentUser(selectSetUserRole);
  const setUser = useCurrentUser(selectSetUser);

  const externalInitConfig = useCoreData(selectExternalInitConfig);

  const consoleApi = useConsoleApi();

  const roleSyncGenerationRef = useRef(0);

  const [_userRole, syncUserRole] = useAsyncFn(async () => {
    if (
      currentUser != undefined &&
      externalInitConfig?.projectId != undefined &&
      externalInitConfig.warehouseId != undefined
    ) {
      const generation = ++roleSyncGenerationRef.current;
      const [projectRoles, orgRoles] = await Promise.all([
        consoleApi.listUserRoles({ isProjectRole: true, baseInfo: externalInitConfig }),
        consoleApi.listUserRoles({ isProjectRole: false, baseInfo: externalInitConfig }),
      ]);
      if (generation !== roleSyncGenerationRef.current) {
        return;
      }

      const projectRoleCode = projectRoles.userRoles[0] ?? create(RoleSchema);

      const orgRolesCode = orgRoles.userRoles[0] ?? create(RoleSchema);

      setUserRole(
        OrganizationRoleWeight[orgRolesCode.code as OrganizationRoleEnum],
        ProjectRoleWeight[projectRoleCode.code as ProjectRoleEnum],
      );
    }
  }, [consoleApi, currentUser, externalInitConfig, setUserRole]);

  const [_userInfo, syncUserInfo] = useAsyncFn(async () => {
    if (loginStatus === "alreadyLogin") {
      const userInfo = await consoleApi.getUser("users/current");
      const userId = userInfo.name.split("/").pop() ?? "";

      setUser({
        ...(currentUser ?? {}),
        avatarUrl: userInfo.avatar ?? "",
        email: userInfo.email,
        nickName: userInfo.nickname,
        phoneNumber: userInfo.phoneNumber,
        targetSite: `https://${domainConfig.webDomain}`,
        userId,
      } as User);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consoleApi, loginStatus, setUser]);

  useEffect(() => {
    if (externalInitConfig?.projectId != undefined && externalInitConfig.warehouseId != undefined) {
      syncUserRole().catch((err: unknown) => {
        log.error("syncUserRole", err);
      });
    }
    return () => {
      roleSyncGenerationRef.current += 1;
    };
  }, [syncUserRole, externalInitConfig]);

  useEffect(() => {
    syncUserInfo().catch((err: unknown) => {
      log.error("syncUserInfo", err);
    });
  }, [loginStatus, syncUserInfo]);

  return ReactNull;
}
