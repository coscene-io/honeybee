// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Dialog, DialogContent, DialogTitle, Typography } from "@mui/material";
import * as _ from "lodash-es";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import toast from "react-hot-toast";
import { useTranslation } from "react-i18next";
import { useAsync } from "react-use";

import Logger from "@foxglove/log";
import { AppSetting } from "@foxglove/studio-base/AppSetting";
import { useSetExternalInitConfig } from "@foxglove/studio-base/components/CoreDataSyncAdapter";
import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import { useCurrentUser, UserStore } from "@foxglove/studio-base/context/CoSceneCurrentUserContext";
import {
  CoreDataStore,
  ExternalInitConfig,
  useCoreData,
} from "@foxglove/studio-base/context/CoreDataContext";
import { EventsStore, useEvents } from "@foxglove/studio-base/context/EventsContext";
import {
  DataSourceArgs,
  usePlayerSelection,
} from "@foxglove/studio-base/context/PlayerSelectionContext";
import {
  WorkspaceContextStore,
  useWorkspaceStore,
} from "@foxglove/studio-base/context/Workspace/WorkspaceContext";
import { useWorkspaceActions } from "@foxglove/studio-base/context/Workspace/useWorkspaceActions";
import { useAppConfigurationValue } from "@foxglove/studio-base/hooks";
import { useSyncLayoutFromUrl } from "@foxglove/studio-base/hooks/useSyncLayoutFromUrl";
import { useSyncTimeFromUrl } from "@foxglove/studio-base/hooks/useSyncTimeFromUrl";
import { getDomainConfig } from "@foxglove/studio-base/util/appConfig";
import { parseAppURLState } from "@foxglove/studio-base/util/appURLState";
import type { AppURLState } from "@foxglove/studio-base/util/appURLState";
import { getBrowserAuthUrl } from "@foxglove/studio-base/util/browserSession";
import { isAuthlessDataSource } from "@foxglove/studio-base/util/coscene";
import isDesktopApp from "@foxglove/studio-base/util/isDesktopApp";
import {
  SHARE_MANIFEST_DIRECT_LAYOUT_URL_PARAM,
  SHARE_MANIFEST_DIRECT_MANIFEST_URL_PARAM,
  SHARE_MANIFEST_DATA_SOURCE_ID,
  SHARE_MANIFEST_HASH_PARAM,
  parseShareManifestFromUrl,
} from "@foxglove/studio-base/util/shareManifest";

const log = Logger.getLogger(__filename);

const selectUser = (store: UserStore) => store.user;
const selectUserLoginStatus = (store: UserStore) => store.loginStatus;
const selectWorkspaceDataSourceDialog = (store: WorkspaceContextStore) => store.dialogs.dataSource;
const selectSelectEvent = (store: EventsStore) => store.selectEvent;
const selectSetIsReadyForSyncLayout = (state: CoreDataStore) => state.setIsReadyForSyncLayout;
const selectBeginExternalInitConfigUpdate = (state: CoreDataStore) =>
  state.beginExternalInitConfigUpdate;

const DEFAULT_DEEPLINKS = Object.freeze([]);

export function getWebLoginRedirectUrl(
  location: Pick<Location, "pathname" | "search" | "hash">,
): string {
  return getBrowserAuthUrl("/auth/login", location);
}

function ExpiredShareManifestDialog(): React.JSX.Element {
  return (
    <Dialog open>
      <DialogTitle>分享链接已过期</DialogTitle>
      <DialogContent>
        <Typography>该分享链接已过期，请联系分享者获取新的链接。</Typography>
      </DialogContent>
    </Dialog>
  );
}

/**
 * DeepLinksSyncAdapter
 *
 * 负责处理应用启动时的深度链接（deep links）初始化：
 * 1. 解析 URL 参数，初始化数据源和项目上下文
 * 2. 在用户刷新页面时，从缓存恢复上次的项目配置
 * 3. 协调 layout 和播放时间的同步
 */
export function DeepLinksSyncAdapter({
  deepLinks = DEFAULT_DEEPLINKS,
}: {
  deepLinks?: readonly string[];
}): React.JSX.Element | ReactNull {
  // ========== 依赖和状态 ==========
  const { t } = useTranslation("workspace");
  const domainConfig = getDomainConfig();

  // 数据源和用户相关
  const { availableSources, selectSource } = usePlayerSelection();
  const currentUser = useCurrentUser(selectUser);
  const loginStatus = useCurrentUser(selectUserLoginStatus);

  // 工作区状态
  const dataSourceDialog = useWorkspaceStore(selectWorkspaceDataSourceDialog);
  const { dialogActions } = useWorkspaceActions();
  const selectEvent = useEvents(selectSelectEvent);

  // ========== URL 解析和验证 ==========
  const targetUrlState = useMemo<AppURLState | undefined>(() => {
    if (deepLinks[0] == undefined) {
      return undefined;
    }

    const url = new URL(deepLinks[0]);
    const shareManifest = parseShareManifestFromUrl(url);
    if (shareManifest.status === "valid") {
      const dsParams: Record<string, string> = {};
      if (shareManifest.kind === "encoded") {
        dsParams[SHARE_MANIFEST_HASH_PARAM] = shareManifest.encodedManifest;
      } else {
        dsParams[SHARE_MANIFEST_DIRECT_MANIFEST_URL_PARAM] = shareManifest.manifestUrl;
        if (shareManifest.layoutUrl != undefined) {
          dsParams[SHARE_MANIFEST_DIRECT_LAYOUT_URL_PARAM] = shareManifest.layoutUrl;
        }
        if (shareManifest.profile != undefined) {
          dsParams.profile = shareManifest.profile;
        }
      }
      return {
        ds: SHARE_MANIFEST_DATA_SOURCE_ID,
        dsParams,
      };
    }
    if (shareManifest.status === "expired") {
      return undefined;
    }

    const parsedUrl = parseAppURLState(url);

    return parsedUrl;
  }, [deepLinks]);

  const targetShareManifest = useMemo(() => {
    if (deepLinks[0] == undefined) {
      return undefined;
    }
    try {
      const result = parseShareManifestFromUrl(new URL(deepLinks[0]));
      return result.status === "missing" || result.status === "invalid" ? undefined : result;
    } catch {
      return undefined;
    }
  }, [deepLinks]);

  const shareManifestExpired = targetShareManifest?.status === "expired";

  // ========== 状态管理 ==========
  // 待应用的数据源参数（只在组件挂载时从 URL 初始化一次）
  const [unappliedSourceArgs, setUnappliedSourceArgs] = useState(() =>
    targetUrlState
      ? {
          ds: targetUrlState.ds,
          dsParams: targetUrlState.dsParams,
          layoutId: targetUrlState.layoutId,
        }
      : undefined,
  );

  // 处理状态标记
  const isSourceProcessed = useRef(false);
  const hasShownInvalidDomainToast = useRef(false);
  const loginRedirectTimeout = useRef<ReturnType<typeof setTimeout>>(undefined);

  // ========== 工具函数 ==========
  // 防抖的登录提示
  const debouncedPleaseLoginFirstToast = useMemo(() => {
    return _.debounce(() => {
      toast.error(t("pleaseLoginFirst", { ns: "openDialog" }));
      loginRedirectTimeout.current = setTimeout(() => {
        loginRedirectTimeout.current = undefined;
        if (isDesktopApp()) {
          window.open(`https://${domainConfig.webDomain}/studio/login`);
        } else {
          window.location.href = getWebLoginRedirectUrl(
            deepLinks[0] != undefined ? new URL(deepLinks[0]) : window.location,
          );
        }
      }, 500);
    }, 1000);
  }, [t, domainConfig.webDomain, deepLinks]);

  // ========== 配置和 API ==========
  const [lastExternalInitConfig, setLastExternalInitConfig] = useAppConfigurationValue<string>(
    AppSetting.LAST_EXTERNAL_INIT_CONFIG,
  );

  const consoleApi = useConsoleApi();
  const setExternalInitConfig = useSetExternalInitConfig();
  const setIsReadyForSyncLayout = useCoreData(selectSetIsReadyForSyncLayout);
  const beginExternalInitConfigUpdate = useCoreData(selectBeginExternalInitConfigUpdate);

  /**
   * 从 lastExternalInitConfig 恢复项目配置
   *
   * 用于用户刷新页面时，在没有 URL 参数的情况下恢复上次的项目上下文
   *
   * 流程：
   * 1. 检查是否有缓存配置
   * 2. 验证配置完整性
   * 3. 验证项目是否仍然存在
   * 4. 设置 externalInitConfig 或 isReadyForSyncLayout
   */
  const loadLastExternalInitConfig = useCallback(async () => {
    if (!lastExternalInitConfig) {
      // 没有缓存配置，直接标记准备好同步 layout
      setIsReadyForSyncLayout({ isReadyForSyncLayout: true });
      return;
    }

    const update = beginExternalInitConfigUpdate();
    try {
      const parsedConfig = JSON.parse(lastExternalInitConfig) as ExternalInitConfig;

      // 验证配置完整性
      if (!parsedConfig.warehouseId || !parsedConfig.projectId) {
        setIsReadyForSyncLayout({ isReadyForSyncLayout: true });
        return;
      }

      const projectName = `warehouses/${parsedConfig.warehouseId}/projects/${parsedConfig.projectId}`;
      // 验证项目是否仍然存在
      const targetProject = await consoleApi.getProject({ projectName });
      if (!update.isCurrent()) {
        return;
      }

      if (targetProject.name) {
        // 项目存在，设置配置（会自动设置 isReadyForSyncLayout）
        const committed = await setExternalInitConfig(parsedConfig, { update });
        if (!committed && update.isCurrent()) {
          // An independent non-CoreData API update (e.g. DataCollection) superseded
          // setApiBaseInfo without bumping CoreData's update generation; unblock layout
          // sync so startup layout initialization does not stay deadlocked.
          setIsReadyForSyncLayout({ isReadyForSyncLayout: true });
        }
      } else {
        // 项目不存在，清理缓存
        await setLastExternalInitConfig(undefined);
        if (!update.isCurrent()) {
          return;
        }
        setIsReadyForSyncLayout({ isReadyForSyncLayout: true });
      }
    } catch (error) {
      if (!update.isCurrent()) {
        return;
      }
      log.debug("Failed to restore from lastExternalInitConfig", error);
      await setLastExternalInitConfig(undefined);
      if (!update.isCurrent()) {
        return;
      }
      setIsReadyForSyncLayout({ isReadyForSyncLayout: true });
    }
  }, [
    consoleApi,
    beginExternalInitConfigUpdate,
    lastExternalInitConfig,
    setExternalInitConfig,
    setLastExternalInitConfig,
    setIsReadyForSyncLayout,
  ]);

  // ========== 域名验证处理 ==========
  /**
   * 桌面应用的域名验证
   *
   * 检查 deepLinks 中的域名是否与配置的域名匹配
   * 如果不匹配，显示错误提示并关闭数据源对话框
   */
  useEffect(() => {
    // 确保只显示一次 toast
    if (hasShownInvalidDomainToast.current) {
      return;
    }

    if (!deepLinks[0] || !targetUrlState) {
      return;
    }

    // 桌面应用的域名验证
    if (isDesktopApp() && targetUrlState.ds === "coscene-data-platform") {
      try {
        const url = new URL(deepLinks[0]);
        if (url.hostname !== domainConfig.webDomain) {
          hasShownInvalidDomainToast.current = true;
          dialogActions.dataSource.close();

          // 延迟显示 toast，确保对话框已关闭
          setTimeout(() => {
            toast.error(t("invalidDomain", { domain: domainConfig.webDomain }));
          }, 500);

          // 清除无效的数据源参数
          setUnappliedSourceArgs(undefined);
        }
      } catch (error) {
        log.debug("Failed to parse deepLink URL", error);
      }
    }
  }, [deepLinks, targetUrlState, domainConfig.webDomain, dialogActions.dataSource, t]);

  useEffect(() => {
    const authless = targetShareManifest?.status === "valid" || isAuthlessDataSource();
    if (loginStatus === "notLogin" && unappliedSourceArgs?.ds && !authless) {
      debouncedPleaseLoginFirstToast();
    }

    return () => {
      debouncedPleaseLoginFirstToast.cancel();
      if (loginRedirectTimeout.current != undefined) {
        clearTimeout(loginRedirectTimeout.current);
        loginRedirectTimeout.current = undefined;
      }
    };
  }, [
    debouncedPleaseLoginFirstToast,
    loginStatus,
    targetShareManifest?.status,
    unappliedSourceArgs,
  ]);

  // ========== 处理数据源初始化的主逻辑 ==========
  /**
   * 数据源初始化主逻辑
   *
   * 特殊情况：未登录访问需要登录的数据源
   *   → 显示登录提示
   *   → 引导用户登录
   *
   * 两种初始化路径：
   *
   * 路径 1（有 ds 参数）：从 URL 参数初始化
   *   → 等待登录和用户信息
   *   → 构建 sourceParams
   *   → 调用 selectSource（内部会设置 externalInitConfig 和 isReadyForSyncLayout）
   *   → 选择事件
   *
   * 路径 2（无 ds 参数）：从缓存恢复
   *   → 调用 loadLastExternalInitConfig
   *   → 验证并恢复项目配置
   *   → 设置 isReadyForSyncLayout
   */
  useEffect(() => {
    // 确保只处理一次
    if (isSourceProcessed.current) {
      return;
    }

    if (shareManifestExpired) {
      isSourceProcessed.current = true;
      if (dataSourceDialog.open) {
        dialogActions.dataSource.close();
      }
      setUnappliedSourceArgs(undefined);
      return;
    }

    // Authless data sources bypass the login gate.
    const authless = targetShareManifest?.status === "valid" || isAuthlessDataSource();

    // 特殊情况：用户未登录但试图访问需要登录的数据源
    if (loginStatus === "notLogin" && unappliedSourceArgs?.ds && !authless) {
      return;
    }

    // 用户未登录，不设置data source，直接设置恢复layout的标志
    if (loginStatus !== "alreadyLogin" && !authless) {
      isSourceProcessed.current = true;
      setUnappliedSourceArgs(undefined);
      setIsReadyForSyncLayout({ isReadyForSyncLayout: true });
      return;
    }

    // 路径 1：从 URL 参数初始化数据源
    if (unappliedSourceArgs?.ds != undefined) {
      // 关闭数据源对话框
      if (dataSourceDialog.open) {
        dialogActions.dataSource.close();
      }

      const sourceId = unappliedSourceArgs.ds;
      const foundSource = availableSources.find(
        (source) => source.id === sourceId || source.legacyIds?.includes(sourceId) === true,
      );

      // 构建数据源参数 (do not block source initialization on GetUser when already logged in;
      // remote layout sync separately waits for currentUser.userId via isUserContextReady)
      const sourceParams: DataSourceArgs = {
        type: foundSource?.type === "persistent-cache" ? "persistent-cache" : "connection",
        params: {
          ...(authless ? {} : currentUser),
          ...unappliedSourceArgs.dsParams,
        },
      };

      log.debug("Initialising source from URL", unappliedSourceArgs);
      isSourceProcessed.current = true;

      // 初始化数据源（selectSource 内部会通过 key 调用 setShowtUrlKey，从而设置 externalInitConfig）
      selectSource(unappliedSourceArgs.ds, sourceParams);

      // 选择事件（如果有）
      selectEvent(unappliedSourceArgs.dsParams?.eventId);

      // 清理待应用的参数
      setUnappliedSourceArgs(undefined);
      return;
    }

    // 路径 2：从缓存恢复项目配置
    void loadLastExternalInitConfig();
    isSourceProcessed.current = true;
  }, [
    currentUser,
    selectEvent,
    selectSource,
    availableSources,
    unappliedSourceArgs,
    loginStatus,
    dataSourceDialog.open,
    dialogActions.dataSource,
    loadLastExternalInitConfig,
    setIsReadyForSyncLayout,
    shareManifestExpired,
    targetShareManifest?.status,
  ]);

  /**
   * 清理逻辑：用户登出时清除缓存的配置
   */
  useAsync(async () => {
    if (loginStatus === "notLogin") {
      void setLastExternalInitConfig(undefined);
    }
  }, [loginStatus, setLastExternalInitConfig]);

  const isUserContextReady =
    targetShareManifest?.status === "valid" ||
    isAuthlessDataSource() ||
    loginStatus !== "alreadyLogin" ||
    currentUser?.userId != undefined;

  /**
   * 同步 layout 和播放时间
   * 这些 hooks 会等待 isReadyForSyncLayout 标志后再执行
   */
  useSyncLayoutFromUrl(shareManifestExpired ? undefined : targetUrlState, {
    isUserContextReady,
  });
  useSyncTimeFromUrl(shareManifestExpired ? undefined : targetUrlState);

  return shareManifestExpired ? <ExpiredShareManifestDialog /> : ReactNull;
}
