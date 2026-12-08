// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { createContext, useContext } from "react";

import type { Time } from "@foxglove/rostime";
import type {
  DirectPlaybackTopicsState,
  ExternalInitConfig,
} from "@foxglove/studio-base/context/CoreDataContext";
import type { LayoutData } from "@foxglove/studio-base/context/CurrentLayoutContext/actions";
import type { confirmTypes } from "@foxglove/studio-base/hooks/useConfirm";
import type AnalyticsMetricsCollector from "@foxglove/studio-base/players/AnalyticsMetricsCollector";
import type { PersistentCacheSourceInitializeArgs } from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import type { Player } from "@foxglove/studio-base/players/types";
import type ConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import type { RegisteredIconNames } from "@foxglove/studio-base/types/Icons";

export type DataSourceFactoryInitializeArgs = {
  metricsCollector: AnalyticsMetricsCollector;
  file?: File;
  files?: File[];
  params?: Record<string, string | undefined>;
  consoleApi?: ConsoleApi;
  externalInitConfig?: ExternalInitConfig;
  confirm?: confirmTypes;
  requestWindow?: Time;
  readAheadDuration?: Time;
  enablePlaybackSpillCache?: boolean;
  manifestStorageSource?: string;
  autoConnectToLan?: boolean;
  checkOutboundTrafficEntitlement?: () => boolean;
  onDirectPlaybackTopics?: (state: DirectPlaybackTopicsState | undefined) => void;
} & PersistentCacheSourceInitializeArgs;

export type DataSourceFactoryType = "file" | "connection" | "sample" | "persistent-cache";

export type Field = {
  id: string;
  label: string;
  defaultValue?: string;
  placeholder?: string;
  description?: string;

  /**
   * Optional validate function
   *
   * The function is called with a value and can return an Error if the value should
   * be rejected. If the function returns `undefined`, then the value is accepted.
   */
  validate?: (value: string) => Error | undefined;
};

export interface IDataSourceFactory {
  id: string;

  // A list of alternate ids used to identify this factory
  // https://github.com/foxglove/studio/issues/4937
  legacyIds?: string[];

  type: DataSourceFactoryType;
  displayName: string;
  iconName?: RegisteredIconNames;
  description?: string;
  docsLinks?: { label?: string; url: string }[];
  showDocs?: boolean;
  disabledReason?: string | React.JSX.Element;
  badgeText?: string;
  hidden?: boolean;
  warning?: string | React.JSX.Element;
  needLogin?: boolean;

  sampleLayout?: LayoutData;

  /** Connection parameters that must be non-empty before the active player is closed. */
  requiredParams?: readonly string[];

  formConfig?: {
    // Initialization args are populated with keys of the _id_ field
    fields: Field[];
  };

  // If data source initialization supports "Open File" workflow, this property lists the supported
  // file types
  supportedFileTypes?: string[];

  supportsMultiFile?: boolean;

  // Initialize a player.
  initialize: (
    args: DataSourceFactoryInitializeArgs,
  ) => Player | Promise<Player | undefined> | undefined;
}

/**
 * Recently selected source information
 *
 * The _id_ is opaque and up to the PlayerSelectionContext implementation.
 */
export type RecentSource = {
  id: string;
  title: string;
  label?: string;
};

// File data sources accept either file instances or handles
type FileDataSourceArgs = {
  type: "file";
  files?: File[];
  handle?: FileSystemFileHandle; // foxglove-depcheck-used: @types/wicg-file-system-access
};

type ConnectionDataSourceArgs = {
  type: "connection";
  params?: Record<string, string | undefined>;
};

type PersistentCacheDataSourceArgs = {
  type: "persistent-cache";
  params?: Record<string, string | undefined>;
};

export type DataSourceArgs =
  FileDataSourceArgs | ConnectionDataSourceArgs | PersistentCacheDataSourceArgs;

/**
 * PlayerSelectionContext exposes the available data sources and a function to set the current data source
 */
export interface PlayerSelection {
  selectSource: (sourceId: string | undefined, args?: DataSourceArgs) => void;
  selectRecent: (recentId: string) => void;
  reloadCurrentSource: (params?: Record<string, string | undefined>) => Promise<void>;

  /** Currently selected data source */
  selectedSource?: IDataSourceFactory;

  /** List of available data sources */
  availableSources: readonly IDataSourceFactory[];

  /** Recently selected sources */
  recentSources: readonly RecentSource[];
}

const PlayerSelectionContext = createContext<PlayerSelection>({
  selectSource: () => {},
  selectRecent: () => {},
  reloadCurrentSource: async () => {},
  availableSources: [],
  recentSources: [],
});
PlayerSelectionContext.displayName = "PlayerSelectionContext";

export function usePlayerSelection(): PlayerSelection {
  return useContext(PlayerSelectionContext);
}

export default PlayerSelectionContext;
