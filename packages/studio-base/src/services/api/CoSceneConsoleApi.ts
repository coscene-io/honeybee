// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { DescService, MessageInitShape } from "@bufbuild/protobuf";
import { create, fromBinary } from "@bufbuild/protobuf";
import type { Empty, FieldMask } from "@bufbuild/protobuf/wkt";
import type { Label } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/label_pb";
import type { Organization } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/organization_pb";
import type { Project } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/project_pb";
import type { Role } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/role_pb";
import { Policy_Effect } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/role_pb";
import type { User as CoUser } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/user_pb";
import {
  LabelService,
  CreateLabelRequestSchema,
  DeleteLabelRequestSchema,
  ListLabelsRequestSchema,
  UpdateLabelRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/services/label_pb";
import type { ListLabelsResponse } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/services/label_pb";
import {
  OrganizationService,
  GetOrganizationRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/services/organization_pb";
import {
  ProjectService,
  GetProjectRequestSchema,
  ListUserProjectsRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/services/project_pb";
import type { ListUserProjectsResponse } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/services/project_pb";
import {
  RoleService,
  ListUserRolesRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/services/role_pb";
import type { ListUserRolesResponse } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/services/role_pb";
import {
  SubscriptionService,
  ListOrganizationSubscriptionsRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/services/subscription_pb";
import type { ListOrganizationSubscriptionsResponse } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/services/subscription_pb";
import {
  UserService,
  GetUserRequestSchema,
  BatchGetUsersRequestSchema,
  ListOrganizationUsersRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/services/user_pb";
import type { BatchGetUsersResponse } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/services/user_pb";
import { LayoutViewEnum_LayoutView } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/enums/layout_view_pb";
import type { ConfigMap } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/config_map_pb";
import type { Device } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/device_pb";
import type { DiagnosisRule } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/diagnosis_rule_pb";
import { EventSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/event_pb";
import type { Event } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/event_pb";
import type { Layout } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/layout_pb";
import type { Record as CoSceneRecord } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/record_pb";
import {
  ConfigMapService,
  GetConfigMapRequestSchema,
  UpsertConfigMapRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/services/config_map_pb";
import {
  DeviceService,
  GetDeviceRequestSchema,
  ListProjectDevicesRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/services/device_pb";
import {
  DiagnosisService,
  GetDiagnosisRuleRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/services/diagnosis_rule_pb";
import {
  EventService,
  CreateEventRequestSchema,
  DeleteEventRequestSchema,
  UpdateEventRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/services/event_pb";
import {
  LayoutService,
  GetUserLayoutRequestSchema,
  GetProjectLayoutRequestSchema,
  CreateUserLayoutRequestSchema,
  CreateProjectLayoutRequestSchema,
  UpdateUserLayoutRequestSchema,
  UpdateProjectLayoutRequestSchema,
  DeleteUserLayoutRequestSchema,
  DeleteProjectLayoutRequestSchema,
  ListUserLayoutsRequestSchema,
  ListProjectLayoutsRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/services/layout_pb";
import type {
  ListUserLayoutsResponse,
  ListProjectLayoutsResponse,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/services/layout_pb";
import {
  RecordService,
  GetRecordRequestSchema,
  ListRecordsRequestSchema,
  CreateRecordRequestSchema,
  UpdateRecordRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/services/record_pb";
import type { ListRecordsResponse } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/services/record_pb";
import {
  TicketSystemService,
  GetTicketSystemMetadataRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/services/ticket_system_pb";
import type { TicketSystemMetadata } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/services/ticket_system_pb";
import type {
  CustomFieldValue,
  CustomFieldSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/common/custom_field_pb";
import { TaskCategoryEnum_TaskCategory } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/enums/task_category_pb";
import { TaskStateEnum_TaskState } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/enums/task_state_pb";
import { FileSchema as File_esSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/file_pb";
import type { File as File_es } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/file_pb";
import type { StorageCluster } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/storage_cluster_pb";
import { TaskSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/task_pb";
import type { Task } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/task_pb";
import {
  CustomFieldService,
  GetRecordCustomFieldSchemaRequestSchema,
  GetDeviceCustomFieldSchemaRequestSchema,
  GetTaskCustomFieldSchemaRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/services/custom_field_pb";
import {
  FileService,
  ListFilesRequestSchema,
  DeleteFileRequestSchema,
  GenerateFileDownloadUrlRequestSchema,
  GenerateFileUploadUrlsRequestSchema,
  GetFileRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/services/file_pb";
import type {
  ListFilesResponse,
  GenerateFileDownloadUrlResponse,
  GenerateFileUploadUrlsResponse,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/services/file_pb";
import {
  GetStorageClusterRequestSchema,
  StorageClusterService,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/services/storage_cluster_pb";
import {
  TaskService,
  UpsertTaskRequestSchema,
  SyncTaskRequestSchema,
  CreateTaskRequestSchema,
  GetTaskRequestSchema,
  ListTasksRequestSchema,
  UpdateTaskRequestSchema,
  LinkTaskRequestSchema,
  UnlinkTaskRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/services/task_pb";
import type { ListTasksResponse } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/services/task_pb";
import {
  SecurityTokenService,
  GenerateSecurityTokenRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/datastorage/v1alpha1/services/security_token_pb";
import type { GenerateSecurityTokenResponse } from "@coscene-io/cosceneapis-es-v2/coscene/datastorage/v1alpha1/services/security_token_pb";
import type { JobRun } from "@coscene-io/cosceneapis-es-v2/coscene/matrix/v1alpha1/resources/job_run_pb";
import {
  JobRunService,
  GetJobRunRequestSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/matrix/v1alpha1/services/job_run_pb";
import * as base64 from "@protobufjs/base64";
import { t } from "i18next";
import race from "race-as-promised";
import toast from "react-hot-toast";

import type { Time } from "@foxglove/rostime";
import { toRFC3339String } from "@foxglove/rostime";
import { CoSceneErrors } from "@foxglove/studio-base/CoSceneErrors";
import type {
  CoordinatorConfig,
  ExternalInitConfig,
} from "@foxglove/studio-base/context/CoreDataContext";
import PlayerProblemManager from "@foxglove/studio-base/players/PlayerProblemManager";
import {
  getBrowserAuthUrl,
  getBrowserSession,
  markBrowserCredentialInvalid,
} from "@foxglove/studio-base/util/browserSession";
import {
  getPromiseClient,
  CosQuery,
  SerializeOption,
  isAuthlessDataSource,
} from "@foxglove/studio-base/util/coscene";
import { generateFileName } from "@foxglove/studio-base/util/coscene/upload";
import { getDesktopSession } from "@foxglove/studio-base/util/desktopSession";
import isDesktopApp from "@foxglove/studio-base/util/isDesktopApp";
import {
  Endpoint,
  EndpointDataplatformV1alph1,
  EndpointDataplatformV1alph2,
  EndpointDataplatformV1alph3,
  EndpointDatastorageV1alph1,
  checkUserPermission,
} from "@foxglove/studio-base/util/permission/endpoint";
import { timestampToTime } from "@foxglove/studio-base/util/time";
import type { Auth } from "@foxglove/studio-desktop/src/common/types";

import { HttpError } from "./HttpError";
import {
  CustomFieldService as MomentCustomFieldService,
  GetMomentCustomFieldSchemaRequestSchema,
} from "./moment-custom-field/generated/services/custom_field_pb";
import type { MomentCustomFieldSchema } from "./moment-custom-field/types";
import { createProjectUserDirectory, type ProjectUserDirectory } from "./projectUserDirectory";

const authBridge = (global as { authBridge?: Auth }).authBridge;

// Volcano Engine (火山云) base URL — used by China-region clients.
const VOLC_BASE_URL = "https://viz.volc.coscene.cn";

// International host for getStreams requests redirected from the Volcano Engine base URL.
const VOLC_STREAM_INTL_HOST = "https://viz-volc.intl.coscene.cn";

const VOLC_DOMESTIC_STREAM_TIME_ZONES = new Set([
  "Asia/Shanghai",
  "Etc/GMT-8", // Windows browsers can report Beijing time as a fixed UTC+8 offset.
  "Asia/Chongqing",
  "Asia/Harbin",
  "Asia/Urumqi",
  "Asia/Kashgar",
  "PRC",
]);

const STREAM_ENDPOINTS_REQUIRING_INTL_REDIRECT = new Set(["/v1/data/getStreams"]);

export type User = {
  id: string;
  email: string;
  orgId: string;
  orgDisplayName: string | null; // eslint-disable-line no-restricted-syntax
  orgSlug: string;
  orgPaid: boolean | null; // eslint-disable-line no-restricted-syntax
  org: {
    id: string;
    slug: string;
    displayName: string;
    isEnterprise: boolean;
    allowsUploads: boolean;
    supportsEdgeSites: boolean;
  };
};

export type UserPersonalInfo = {
  history?: {
    visitedProject?: string[];
  };
  settings?: {
    language?: string;
  };
};

type SigninArgs = {
  idToken: string;
};

type Session = {
  bearerToken: string;
};

type Org = {
  id: string;
  slug: string;
  displayName?: string;
};

type DeviceCodeArgs = {
  clientId: string;
};

type DeviceCodeResponse = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
};

type ExtensionResponse = {
  activeVersion: string;
  description?: string;
  foxe: string;
  id: string;
  name: string;
  publisher: string;
  sha256Sum?: string;
};

export type ConsoleEvent = {
  id: string;
  createdAt: string;
  deviceId: string;
  durationNanos: string;
  endTime: Time;
  endTimeInSeconds: number;
  metadata: Record<string, string>;
  startTime: Time;
  startTimeInSeconds: number;
  timestampNanos: string;
  updatedAt: string;
};

type TokenArgs = {
  deviceCode: string;
  clientId: string;
};

type TokenResponse = {
  accessToken: string;
  idToken: string;
};

type TopicResponse = {
  topic: string;
  encoding: string;
  schemaName: string;
  schemaEncoding: string;
  schema?: Uint8Array;
  version: string;
  messageCount?: number;
  messageFrequency?: number;
};

type RawTopicResponse = Omit<TopicResponse, "schema"> & { schema?: string };

type topicInterfaceReturns = {
  startTime: number;
  endTime: number;
  topics: RawTopicResponse[];
};

type customTopicResponse = {
  start: string;
  end: string;
  metaData: TopicResponse[];
};

export type MediaStatus =
  | "NORMAL"
  | "MEDIA_LOST"
  | "GENERATING"
  | "GENERATE_INCAPABLE"
  | "MEDIA_ILLEGAL"
  | "PERMISSION"
  | "GENERATED_SUCCESS"
  | "PENDING";

export type FileList = {
  source: string;
  displayName: string;
  startTime: number;
  endTime: number;
  projectName: string;
  recordName: string;
  ghostModeFileType: "NORMAL_FILE" | "GHOST_RESULT_FILE" | "GHOST_SOURCE_FILE";
  mediaStatus: MediaStatus;
};

export type getPlaylistResponse = {
  fileList: FileList[];
};

type CoverageResponse = {
  deviceId: string;
  start: string;
  end: string;
};

export enum MetricType {
  RecordPlaysTotal = "honeybee_record_plays_total",
  RecordPlaysEveryFiveSecondsTotal = "honeybee_record_plays_every_five_seconds_total",
}

type ApiResponse<T> = { status: number; json: T };

export type SingleFileGetEventsRequest = {
  projectName: string;
  projectDisplayName: string;
  recordDisplayName: string;
  filter?: string;
  startTime: number;
  endTime: number;
};

export type EventList = {
  event: Event;
  projectDisplayName: string;
  recordDisplayName: string;
}[];

export type GetEventsResponse = {
  eventList: {
    event: string;
    projectDisplayName: string;
    recordDisplayName: string;
  }[];
};

export type ApiBaseInfo = {
  projectId?: string;
  warehouseId?: string;
  recordId?: string;
};

type PermissionList = {
  userDirectory?: ProjectUserDirectory;
  orgPermissionList: string[];
  projectPermissionList: string[];
  orgDenyList: string[];
  projectDenyList: string[];
};

export type GetFileStatusResponse = { filename: string; status: MediaStatus }[];

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (headers == undefined) {
    return {};
  }
  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }
  return headers;
}

function permissionListFromRole(role: Role | undefined) {
  if (!role?.policy?.statements) {
    return { permissionList: [], denyList: [] };
  }

  return role.policy.statements.reduce(
    (acc, statement) => {
      const actions = statement.actions;
      if (statement.effect === Policy_Effect.DENY) {
        acc.denyList.push(...actions);
      } else if (statement.effect === Policy_Effect.ALLOW) {
        acc.permissionList.push(...actions);
      }
      return acc;
    },
    { permissionList: [] as string[], denyList: [] as string[] },
  );
}

function mergePermissionList(targetRole: Role, mergeRole: Role) {
  const { permissionList: targetPermissionList, denyList: targetDenyList } =
    permissionListFromRole(targetRole);
  const { permissionList: mergePermissionList, denyList: mergeDenyList } =
    permissionListFromRole(mergeRole);

  return {
    permissionList: [...new Set([...targetPermissionList, ...mergePermissionList])],
    denyList: [...new Set([...targetDenyList, ...mergeDenyList])],
  };
}

type SyncMediaState = {
  generation: number;
  sessionGeneration: number;
  status: "pending" | "fulfilled" | "rejected";
  promise: Promise<void>;
  abortController: AbortController;
  backgroundOwned: boolean;
  foregroundWaiters: number;
  cancelTimeout: () => void;
  rejectOnReset: (error: Error) => void;
};

const DEFAULT_SYNC_MEDIA_TIMEOUT_MS = 15_000;
const MAX_TRACKED_SYNCED_KEYS = 16;

function isAbortSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function createAbortError(): DOMException {
  return new DOMException("signal is aborted without reason", "AbortError");
}

class CoSceneConsoleApi {
  #baseUrl: string;
  #bffUrl: string;
  #authHeader?: string;
  #desktopSession = getDesktopSession();
  #responseObserver: undefined | ((response: Response) => void);
  #problemManager = new PlayerProblemManager();
  #baseInfo: ApiBaseInfo = {};
  #type?: "realtime" | "playback" | "other";
  #permissionList: PermissionList = {
    orgPermissionList: [],
    projectPermissionList: [],
    orgDenyList: [],
    projectDenyList: [],
  };
  #syncMediaStates = new Map<string, SyncMediaState>();
  #syncedMediaKeys = new Set<string>();
  #syncMediaGeneration = 0;
  #syncSessionGeneration = 0;
  #inFlightUserRoles = new Map<string, Promise<ListUserRolesResponse>>();
  #baseInfoRolesSnapshot = new Map<string, ListUserRolesResponse>();
  #apiBaseInfoGeneration = 0;

  public constructor(baseUrl: string, bffUrl: string, jwt: string) {
    this.#baseUrl = baseUrl;
    this.#bffUrl = bffUrl;
    this.#authHeader = jwt;
    this.#desktopSession?.controller.signal.addEventListener(
      "abort",
      () => {
        this.#authHeader = "";
        this.#apiBaseInfoGeneration += 1;
        this.#inFlightUserRoles.clear();
        this.#baseInfoRolesSnapshot.clear();
        this.#resetSyncMediaSession();
      },
      { once: true },
    );
  }

  #getPromiseClient<T extends DescService>(service: T) {
    this.#desktopSession?.assertCurrent(this.#authHeader);
    return getPromiseClient(service, this.#desktopSession);
  }

  /**
   * A client for a service this class has no wrapper for (the segmentation editor's
   * AnnotationService), bound to this API's desktop session like every other call here.
   */
  public rpcClient<T extends DescService>(service: T): ReturnType<typeof getPromiseClient<T>> {
    return this.#getPromiseClient(service);
  }

  public async setApiBaseInfo(
    baseInfo: ApiBaseInfo,
    options?: {
      fetchPermissionList?: boolean;
      isCurrent?: () => boolean;
      commitAfter?: Promise<unknown>;
    },
  ): Promise<boolean> {
    const isCurrent = options?.isCurrent;
    if (isCurrent && !isCurrent()) {
      return false;
    }
    const generation = ++this.#apiBaseInfoGeneration;
    const isStillCurrent = () =>
      generation === this.#apiBaseInfoGeneration && (isCurrent == undefined || isCurrent());

    if (options?.fetchPermissionList === false) {
      if (
        this.#baseInfo.warehouseId !== baseInfo.warehouseId ||
        this.#baseInfo.projectId !== baseInfo.projectId
      ) {
        this.#baseInfoRolesSnapshot.clear();
      }
      this.#baseInfo = baseInfo;
      return true;
    }

    // Prevent an unhandled rejection if commitAfter rejects while #getPermissionList is still pending.
    options?.commitAfter?.catch(() => {});
    const { permissionList, rolesSnapshot } = await this.#getPermissionList(baseInfo);
    if (options?.commitAfter != undefined) {
      await options.commitAfter;
    }
    if (!isStillCurrent()) {
      return false;
    }
    this.#baseInfo = baseInfo;
    this.#permissionList = permissionList;
    this.#baseInfoRolesSnapshot = rolesSnapshot;
    return true;
  }

  public getApiBaseInfo(): ApiBaseInfo {
    return this.#baseInfo;
  }

  public getApiBaseInfoGeneration(): number {
    return this.#apiBaseInfoGeneration;
  }

  public setType(type?: "realtime" | "playback" | "other"): void {
    this.#type = type;
  }

  public getType(): "realtime" | "playback" | "other" | undefined {
    return this.#type;
  }

  public getProblemManager(): PlayerProblemManager {
    return this.#problemManager;
  }

  public getBaseUrl(): string {
    return this.#baseUrl;
  }

  public setBaseUrl(baseUrl: string): void {
    if (this.#baseUrl !== baseUrl) {
      this.#baseUrl = baseUrl;
      this.#resetSyncMediaSession();
    }
  }

  public getBffUrl(): string {
    return this.#bffUrl;
  }

  public setAuthHeader(header: string): void {
    (getBrowserSession() ?? this.#desktopSession)?.assertCurrent(header);
    if (this.#authHeader !== header) {
      this.#authHeader = header;
      this.#apiBaseInfoGeneration += 1;
      this.#inFlightUserRoles.clear();
      this.#baseInfoRolesSnapshot.clear();
      this.#resetSyncMediaSession();
    }
  }

  public getAuthHeader(): string | undefined {
    return this.#authHeader;
  }

  public setResponseObserver(observer: undefined | ((response: Response) => void)): void {
    this.#responseObserver = observer;
  }

  #getRecordName(): string | undefined {
    const { warehouseId, projectId, recordId } = this.#baseInfo;

    if (!warehouseId || !projectId || !recordId) {
      return undefined;
    }

    return `warehouses/${warehouseId}/projects/${projectId}/records/${recordId}`;
  }

  public async orgs(): Promise<Org[]> {
    return await this.#get<Org[]>("/v1/orgs");
  }

  public async me(): Promise<User> {
    return await this.#get<User>("/v1/me");
  }

  public async signin(args: SigninArgs): Promise<Session> {
    return await this.#post<Session>("/v1/signin", args);
  }

  public async signout(): Promise<void> {
    await this.#post<void>("/v1/signout");
  }

  public async deviceCode(args: DeviceCodeArgs): Promise<DeviceCodeResponse> {
    return await this.#post<DeviceCodeResponse>("/v1/auth/device-code", {
      clientId: args.clientId,
    });
  }

  public async token(args: TokenArgs): Promise<TokenResponse> {
    return await this.#post<TokenResponse>("/v1/auth/token", {
      deviceCode: args.deviceCode,
      clientId: args.clientId,
    });
  }

  async #get<T>(
    apiPath: string,
    query?: Record<string, string | undefined>,
    // eslint-disable-next-line @coscene-io/no-boolean-parameters
    customHost?: boolean,
    config?: RequestInit,
  ): Promise<T> {
    // Strip keys with undefined values from the final query
    let queryWithoutUndefined: Record<string, string> | undefined;
    if (query) {
      queryWithoutUndefined = {};
      for (const [key, value] of Object.entries(query)) {
        if (value != undefined) {
          queryWithoutUndefined[key] = value;
        }
      }
    }

    return (
      await this.#request<T>(
        query == undefined
          ? apiPath
          : `${apiPath}?${new URLSearchParams(queryWithoutUndefined).toString()}`,
        { method: "GET", ...config },
        undefined,
        customHost,
      )
    ).json;
  }

  public async getExtensions(): Promise<ExtensionResponse[]> {
    return await this.#get<ExtensionResponse[]>("/v1/extensions");
  }

  public async getExtension(id: string): Promise<ExtensionResponse> {
    return await this.#get<ExtensionResponse>(`/v1/extensions/${id}`);
  }

  public async createUserLayout({
    parent,
    layout,
  }: {
    parent: string;
    layout: Layout;
  }): Promise<Layout> {
    const req = create(CreateUserLayoutRequestSchema, {
      parent,
      layout,
    });
    return await this.#getPromiseClient(LayoutService).createUserLayout(req);
  }

  public async getUserLayout({ name }: { name: string }): Promise<Layout> {
    const req = create(GetUserLayoutRequestSchema, { name });
    return await this.#getPromiseClient(LayoutService).getUserLayout(req);
  }

  public async listUserLayouts({
    parent,
    filter,
    view = LayoutViewEnum_LayoutView.FULL,
  }: {
    parent: string;
    filter?: string;
    view?: LayoutViewEnum_LayoutView;
  }): Promise<ListUserLayoutsResponse> {
    const req = create(ListUserLayoutsRequestSchema, {
      parent,
      filter,
      view,
    });
    return await this.#getPromiseClient(LayoutService).listUserLayouts(req);
  }

  public async updateUserLayout({
    layout,
    updateMask,
  }: {
    layout: Layout;
    updateMask?: FieldMask;
  }): Promise<Layout> {
    const req = create(UpdateUserLayoutRequestSchema, {
      userLayout: layout,
      updateMask,
    });
    return await this.#getPromiseClient(LayoutService).updateUserLayout(req);
  }

  public async deleteUserLayout({ name }: { name: string }): Promise<Empty> {
    const req = create(DeleteUserLayoutRequestSchema, { name });
    return await this.#getPromiseClient(LayoutService).deleteUserLayout(req);
  }

  public createProjectLayout = Object.assign(
    async ({ parent, layout }: { parent: string; layout: Layout }): Promise<Layout> => {
      const req = create(CreateProjectLayoutRequestSchema, {
        parent,
        layout,
      });
      return await this.#getPromiseClient(LayoutService).createProjectLayout(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDataplatformV1alph2.CreateProjectLayout,
          this.#permissionList,
        );
      },
    },
  );

  public getProjectLayout = Object.assign(
    async ({ name }: { name: string }): Promise<Layout> => {
      const req = create(GetProjectLayoutRequestSchema, { name });
      return await this.#getPromiseClient(LayoutService).getProjectLayout(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDataplatformV1alph2.GetProjectLayout,
          this.#permissionList,
        );
      },
    },
  );

  public listProjectLayouts = Object.assign(
    async ({
      parent,
      filter,
      view = LayoutViewEnum_LayoutView.FULL,
    }: {
      parent: string;
      filter?: string;
      view?: LayoutViewEnum_LayoutView;
    }): Promise<ListProjectLayoutsResponse> => {
      const req = create(ListProjectLayoutsRequestSchema, {
        parent,
        filter,
        view,
      });
      return await this.#getPromiseClient(LayoutService).listProjectLayouts(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDataplatformV1alph2.ListProjectLayouts,
          this.#permissionList,
        );
      },
    },
  );

  public updateProjectLayout = Object.assign(
    async ({ layout, updateMask }: { layout: Layout; updateMask?: FieldMask }): Promise<Layout> => {
      const req = create(UpdateProjectLayoutRequestSchema, {
        projectLayout: layout,
        updateMask,
      });
      return await this.#getPromiseClient(LayoutService).updateProjectLayout(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDataplatformV1alph2.UpdateProjectLayout,
          this.#permissionList,
        );
      },
    },
  );

  public deleteProjectLayout = Object.assign(
    async ({ name }: { name: string }): Promise<Empty> => {
      const req = create(DeleteProjectLayoutRequestSchema, { name });
      return await this.#getPromiseClient(LayoutService).deleteProjectLayout(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDataplatformV1alph2.DeleteProjectLayout,
          this.#permissionList,
        );
      },
    },
  );

  #needsIntlStreamRedirect(url: string): boolean {
    return (
      STREAM_ENDPOINTS_REQUIRING_INTL_REDIRECT.has(url) &&
      this.#baseUrl === VOLC_BASE_URL &&
      !VOLC_DOMESTIC_STREAM_TIME_ZONES.has(Intl.DateTimeFormat().resolvedOptions().timeZone)
    );
  }

  public getRequectConfig(
    url: string,
    config?: RequestInit,
    // eslint-disable-next-line @coscene-io/no-boolean-parameters
    customHost?: boolean,
  ): { fullUrl: string; fullConfig: RequestInit } {
    const recordName = this.#getRecordName();
    let fullUrl;

    if (this.#needsIntlStreamRedirect(url)) {
      fullUrl = `${VOLC_STREAM_INTL_HOST}${url}`;
    } else {
      fullUrl =
        customHost != undefined && customHost
          ? url
          : url.startsWith("/bff")
            ? `${this.#bffUrl}${url}`
            : `${this.#baseUrl}${url}`;
    }

    const headers = {
      Authorization: this.#authHeader?.replace(/(^\s*)|(\s*$)/g, "") ?? "",
      ...(recordName ? { "Record-Name": recordName } : {}),
      ...headersToRecord(config?.headers),
    };

    const fullConfig: RequestInit = {
      ...config,
      headers,
    };

    return { fullUrl, fullConfig };
  }

  async #sessionFetch(url: string, config: RequestInit): Promise<Response> {
    const session = getBrowserSession() ?? this.#desktopSession;
    session?.assertCurrent(this.#authHeader);
    const response = await fetch(url, {
      ...config,
      signal:
        session == undefined ? config.signal : session.requestSignal(config.signal ?? undefined),
    });
    session?.assertCurrent(this.#authHeader);
    if (response.status === 401 && new Headers(config.headers).has("Authorization")) {
      session?.rejectCredential(this.#authHeader ?? "");
    }
    return response;
  }

  async #request<T>(
    url: string,
    config?: RequestInit,
    {
      allowedStatuses = [],
    }: {
      /** By default, status codes other than 200 will throw an error. */
      allowedStatuses?: number[];
    } = {},
    // eslint-disable-next-line @coscene-io/no-boolean-parameters
    customHost?: boolean,
  ): Promise<ApiResponse<T>> {
    if (url.length === 0 || url === "/") {
      throw new Error("Invalid URL");
    }

    const { fullUrl, fullConfig } = this.getRequectConfig(url, config, customHost);

    const res = await this.#sessionFetch(fullUrl, fullConfig);
    this.#responseObserver?.(res);
    if (res.status !== 200 && !allowedStatuses.includes(res.status)) {
      if (res.status === 401) {
        if (!isDesktopApp()) {
          const session = getBrowserSession() ?? this.#desktopSession;
          if (session != undefined) {
            session.rejectCredential(this.#authHeader ?? "");
          } else if (localStorage.getItem("coScene_org_jwt") === this.#authHeader) {
            markBrowserCredentialInvalid(this.#authHeader ?? "");
            window.location.href = getBrowserAuthUrl("/auth/recover");
          }
        } else if (this.#desktopSession != undefined) {
          this.#desktopSession.rejectCredential(this.#authHeader ?? "");
        } else if (!isAuthlessDataSource()) {
          authBridge?.logout();
        }
      } else if (res.status === 403) {
        toast.error(t("unauthorized", { ns: "error" }));
        throw new HttpError(
          403,
          "Unauthorized. Please check if you are logged in and have permission to access.",
        );
      }
      const json = (await res.json().catch((err: unknown) => {
        throw new Error(
          `Status ${res.status}: ${err instanceof Error ? err.message : String(err)}`,
        );
      })) as { message?: string; error?: string; errorCode?: number };
      (getBrowserSession() ?? this.#desktopSession)?.assertCurrent(this.#authHeader);
      const message = json.message ?? json.error;
      if (json.errorCode != undefined) {
        const coSceneErrorMessageKey = CoSceneErrors[json.errorCode];
        if (coSceneErrorMessageKey) {
          toast.error(t(coSceneErrorMessageKey, "error", { ns: "error" }));
        }

        this.#problemManager.addProblem("CoScene:request-error", {
          message: String(json.errorCode),
          severity: "error",
        });
      }
      throw new HttpError(res.status, message ?? `Status ${res.status}`, res);
    }

    let json: T;
    try {
      json = (await res.json()) as T;
    } catch {
      throw new Error("Request Failed.");
    }
    (getBrowserSession() ?? this.#desktopSession)?.assertCurrent(this.#authHeader);
    return { status: res.status, json };
  }

  async #post<T>(
    apiPath: string,
    body?: unknown,
    // eslint-disable-next-line @coscene-io/no-boolean-parameters
    customHost?: boolean,
    config?: RequestInit,
  ): Promise<T> {
    const headers = {
      "Content-Type": "application/json",
      ...headersToRecord(config?.headers),
    };

    return (
      await this.#request<T>(
        apiPath,
        {
          method: "POST",
          body: JSON.stringify(body),
          ...(config ?? {}),
          headers,
        },
        {},
        customHost,
      )
    ).json;
  }

  async #patch<T>(apiPath: string, body?: unknown, config?: RequestInit): Promise<ApiResponse<T>> {
    return await this.#request<T>(
      apiPath,
      {
        ...config,
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          ...headersToRecord(config?.headers),
        },
        body: JSON.stringify(body),
      },
      { allowedStatuses: [409] },
    );
  }

  // coScene-----------------------------------------------------------

  public async topics(
    key: string,
    options?: { abortSignal?: AbortSignal },
  ): Promise<customTopicResponse> {
    const topics = await this.#post<topicInterfaceReturns>(
      "/v1/data/getMetadata",
      {
        id: key,
      },
      undefined,
      {
        signal: options?.abortSignal,
        headers: {
          "Topic-Prefix": "false",
          "Relative-Time": "false",
        },
      },
    );

    const metaData = topics.topics.map(({ schema, ...topic }): TopicResponse => {
      if (schema == undefined) {
        return topic;
      }
      const decodedSchema = new Uint8Array(base64.length(schema));
      base64.decode(schema, decodedSchema, 0);
      return { ...topic, schema: decodedSchema };
    });

    return {
      // ...topics,
      start: toRFC3339String(timestampToTime(topics.startTime)),
      end: toRFC3339String(timestampToTime(topics.endTime)),
      metaData,
    };
  }

  public async getStreams({
    start,
    end,
    topics,
    id,
    signal,
    projectName,
    fetchCompleteTopicState,
  }: {
    start: number;
    end: number;
    topics: string[];
    id: string;
    signal: AbortSignal;
    projectName: string;
    fetchCompleteTopicState?: "complete" | "incremental";
  }): Promise<Response> {
    const { fullUrl, fullConfig } = this.getRequectConfig("/v1/data/getStreams", {
      method: "POST",
      signal,
      cache: "no-cache",
      headers: {
        // Include the version of studio in the request Useful when scraping logs to determine what
        // versions of the app are making requests.
        "Content-Type": "application/json",
        "Project-Name": projectName,
        "Topic-Prefix": "false",
        "Relative-Time": "false",
      },
      body: JSON.stringify({
        start,
        end,
        topics,
        id,
        fetchCompleteTopicState: fetchCompleteTopicState ?? "incremental",
      }),
    });

    return await this.#sessionFetch(fullUrl, fullConfig);
  }

  public async getPlaylist(key: string): Promise<getPlaylistResponse> {
    const entrySessionGeneration = this.#syncSessionGeneration;
    await this.waitForSyncMedia(key);
    if (this.#syncSessionGeneration !== entrySessionGeneration) {
      throw new Error("syncMedia aborted due to session reset");
    }
    return await this.#post<getPlaylistResponse>(
      "/v1/data/getPlaylist",
      {
        id: key,
      },
      undefined,
    );
  }

  // event
  public createEvent = Object.assign(
    async ({
      event,
      parent,
      recordName,
    }: {
      event: Event;
      parent: string;
      recordName: string;
    }): Promise<Event> => {
      const createEventRequest = create(CreateEventRequestSchema, {
        parent,
        event,
        record: recordName,
      });

      const newEvent = await this.#getPromiseClient(EventService).createEvent(createEventRequest);

      return newEvent;
    },
    {
      permission: () => {
        return checkUserPermission(Endpoint.CreateEvent, this.#permissionList);
      },
    },
  );

  public async getEvents(params: { fileList: SingleFileGetEventsRequest[] }): Promise<EventList> {
    const eventBinaryArray = await this.#post<GetEventsResponse>(
      "/bff/honeybee/event/v1/listEvents",
      params,
    );

    return eventBinaryArray.eventList.map((event) => {
      const binaryEvent = event.event;
      const binaryString = atob(binaryEvent);
      const uint8Array = new Uint8Array(binaryString.length);
      for (let i = 0; i < binaryString.length; i++) {
        uint8Array[i] = binaryString.charCodeAt(i);
      }
      return {
        event: fromBinary(EventSchema, uint8Array),
        projectDisplayName: event.projectDisplayName,
        recordDisplayName: event.recordDisplayName,
      };
    });
  }

  public deleteEvent = Object.assign(
    async ({ eventName }: { eventName: string }): Promise<Empty> => {
      const deleteEventRequest = create(DeleteEventRequestSchema, {
        name: eventName,
      });

      return await this.#getPromiseClient(EventService).deleteEvent(deleteEventRequest);
    },
    {
      permission: () => {
        return checkUserPermission(Endpoint.DeleteEvent, this.#permissionList);
      },
    },
  );

  public updateEvent = Object.assign(
    async ({ event, updateMask }: { event: Event; updateMask: FieldMask }): Promise<void> => {
      const req = create(UpdateEventRequestSchema, {
        event,
        updateMask,
      });

      await this.#getPromiseClient(EventService).updateEvent(req);
    },
    {
      permission: () => {
        return checkUserPermission(Endpoint.UpdateEvent, this.#permissionList);
      },
    },
  );

  // user detail info only for current user
  public async getUser(userName: string): Promise<CoUser> {
    const request = create(GetUserRequestSchema, {
      name: userName,
    });
    const result = await this.#getPromiseClient(UserService).getUser(request);
    return result;
  }

  // no sensitive info, can get all users info
  public async batchGetUsers(userNames: string[]): Promise<BatchGetUsersResponse> {
    const request = create(BatchGetUsersRequestSchema, {
      names: userNames,
    });
    return await this.#getPromiseClient(UserService).batchGetUsers(request);
  }

  public async getOrg(orgName: string): Promise<Organization> {
    const request = create(GetOrganizationRequestSchema, { name: orgName });
    return await this.#getPromiseClient(OrganizationService).getOrganization(request);
  }

  public createTask = Object.assign(
    async ({
      parent,
      task,
      event,
    }: {
      parent: string;
      task: {
        title: string;
        description: string;
        assignee: string;
        assigner: string;
        customFieldValues?: CustomFieldValue[];
      };
      event: Event;
    }): Promise<Task> => {
      const currentUser = await this.getUser("users/current");
      const newTask = create(TaskSchema, {
        category: TaskCategoryEnum_TaskCategory.COMMON,
        title: task.title,
        description: task.description,
        state: TaskStateEnum_TaskState.PENDING,
        assignee: task.assignee,
        assigner: currentUser.name,
        detail: {
          case: "commonTaskDetail",
          value: {
            related: {
              case: "event",
              value: event.name,
            },
          },
        },
        customFieldValues: task.customFieldValues,
      });

      const request = create(UpsertTaskRequestSchema, {
        parent,
        task: newTask,
      });
      // create task does not have remove dumplicates logic, so we use upsert task to create task
      return await this.#getPromiseClient(TaskService).upsertTask(request);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph3.CreateTask, this.#permissionList);
      },
    },
  );

  public createTask_v2 = Object.assign(
    async ({ parent, task }: { parent: string; task: Task }): Promise<Task> => {
      const request = create(CreateTaskRequestSchema, {
        parent,
        task,
      });
      // create task does not have remove dumplicates logic, so we use upsert task to create task
      return await this.#getPromiseClient(TaskService).createTask(request);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph3.CreateTask, this.#permissionList);
      },
    },
  );

  public async getTicketSystemMetadata({
    parent,
  }: {
    parent: string;
  }): Promise<TicketSystemMetadata> {
    const request = create(GetTicketSystemMetadataRequestSchema, {
      name: parent,
    });
    const result =
      await this.#getPromiseClient(TicketSystemService).getTicketSystemMetadata(request);
    return result;
  }

  public async syncTask({ name }: { name: string }): Promise<void> {
    const req = create(SyncTaskRequestSchema, {
      name,
    });

    await this.#getPromiseClient(TaskService).syncTask(req);
  }

  public async listOrganizationUsers(): Promise<CoUser[]> {
    const request = create(ListOrganizationUsersRequestSchema, {
      parent: "organizations/current",
      pageSize: 100,
    });
    const result = await this.#getPromiseClient(UserService).listOrganizationUsers(request);
    return result.organizationUsers;
  }

  public getProjectUserDirectory(parent: string | undefined): ProjectUserDirectory | undefined {
    const directory = this.#permissionList.userDirectory;
    return directory?.parent === parent ? directory : undefined;
  }

  public async getRecord({ recordName }: { recordName: string }): Promise<CoSceneRecord> {
    const req = create(GetRecordRequestSchema, {
      name: recordName,
    });

    return await this.#getPromiseClient(RecordService).getRecord(req);
  }

  public async getProject({ projectName }: { projectName: string }): Promise<Project> {
    const req = create(GetProjectRequestSchema, {
      name: projectName,
    });
    return await this.#getPromiseClient(ProjectService).getProject(req);
  }

  public async listUserProjects({
    userId,
    pageSize,
    filter,
    currentPage,
  }: {
    userId: string;
    pageSize: number;
    filter?: string;
    currentPage: number;
  }): Promise<ListUserProjectsResponse> {
    const req = create(ListUserProjectsRequestSchema, {
      parent: `users/${userId}`,
      pageSize,
      skip: pageSize * currentPage,
    });

    if (filter) {
      req.filter = filter;
    }

    const projectClient = this.#getPromiseClient(ProjectService);

    return await projectClient.listUserProjects(req);
  }

  public async listRecord({
    projectName,
    pageSize,
    filter,
    currentPage,
  }: {
    projectName: string;
    pageSize: number;
    filter: string;
    currentPage: number;
  }): Promise<ListRecordsResponse> {
    const req = create(ListRecordsRequestSchema, {
      parent: projectName,
      filter,
      pageSize,
      skip: pageSize * currentPage,
    });

    const recordClient = this.#getPromiseClient(RecordService);

    return await recordClient.listRecords(req);
  }

  public async listFiles({
    parent,
    pageSize,
    filter,
    currentPage,
  }: {
    parent: string;
    pageSize: number;
    filter?: string;
    currentPage: number;
  }): Promise<ListFilesResponse> {
    const req = create(ListFilesRequestSchema, {
      parent,
      filter,
      pageSize,
      skip: pageSize * currentPage,
    });

    const fileClient = this.#getPromiseClient(FileService);

    return await fileClient.listFiles(req);
  }

  public async generateFileUploadUrls(
    payload: MessageInitShape<typeof GenerateFileUploadUrlsRequestSchema>,
  ): Promise<GenerateFileUploadUrlsResponse> {
    const req = create(GenerateFileUploadUrlsRequestSchema, payload);
    return await this.#getPromiseClient(FileService)
      .generateFileUploadUrls(req)
      .catch((err: unknown) => {
        console.error("generateFileUploadUrls", err);
        throw err;
      });
  }

  public async uploadEventPicture({
    recordName,
    file,
    filename,
  }: {
    recordName: string;
    file: File;
    filename: string;
  }): Promise<void> {
    const name = generateFileName({
      filename,
      recordName,
      targetDir: ".cos/moments",
    });

    const Es_file = create(File_esSchema, {
      filename,
      name,
      size: BigInt(file.size),
    });

    const uploadUrlsResult = await this.generateFileUploadUrls({
      files: [Es_file],
      parent: recordName,
    });

    const url = uploadUrlsResult.preSignedUrls[name] ?? "";

    const res = await this.#sessionFetch(url, {
      method: "PUT",
      body: file,
    });

    if (res.status !== 200) {
      throw new Error("Failed to upload file");
    }
  }

  public async generateFileDownloadUrl(
    payload: MessageInitShape<typeof GenerateFileDownloadUrlRequestSchema>,
    options?: { abortSignal?: AbortSignal },
  ): Promise<GenerateFileDownloadUrlResponse> {
    const req = create(GenerateFileDownloadUrlRequestSchema, payload);
    const client = this.#getPromiseClient(FileService);
    const call =
      options?.abortSignal != undefined
        ? client.generateFileDownloadUrl(req, { signal: options.abortSignal })
        : client.generateFileDownloadUrl(req);
    return await call.catch((err: unknown) => {
      console.error("error", err);
      throw err;
    });
  }

  public async getJobRun(jobRunName: string): Promise<JobRun> {
    const jobRunClient = this.#getPromiseClient(JobRunService);

    const req = create(GetJobRunRequestSchema, {
      name: jobRunName,
    });

    return await jobRunClient.getJobRun(req);
  }

  // getBaseInfo
  public async getExternalInitConfig(key: string): Promise<ExternalInitConfig> {
    const externalInitConfig: ExternalInitConfig = await this.#get<ExternalInitConfig>(
      `/bff/shortenUrl/${key}`,
    );

    return externalInitConfig;
  }

  // setBaseInfo
  public async setExternalInitConfig(externalInitConfig: ExternalInitConfig): Promise<string> {
    const externalInitConfigString: string = JSON.stringify(externalInitConfig) ?? "";

    const key = await this.#post<{ id: string }>("/bff/shortenUrl", {
      url: externalInitConfigString,
    });

    return key.id;
  }

  public async deleteFile(
    payload: MessageInitShape<typeof DeleteFileRequestSchema>,
  ): Promise<void> {
    const req = create(DeleteFileRequestSchema, payload);
    await this.#getPromiseClient(FileService)
      .deleteFile(req)
      .catch((err: unknown) => {
        throw err;
      });
  }

  public async getFilesStatus(key: string): Promise<Response> {
    const { fullConfig, fullUrl } = this.getRequectConfig(`/v1/data/getFilesStatus/${key}`);
    return await this.#sessionFetch(fullUrl, fullConfig);
  }

  public createRecord = Object.assign(
    async (payload: MessageInitShape<typeof CreateRecordRequestSchema>): Promise<CoSceneRecord> => {
      const req = create(CreateRecordRequestSchema, payload);
      return await this.#getPromiseClient(RecordService).createRecord(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph2.CreateRecord, this.#permissionList);
      },
    },
  );

  public async getDiagnosisRule(): Promise<DiagnosisRule> {
    const projectId = this.#baseInfo.projectId;
    const warehouseId = this.#baseInfo.warehouseId;

    const name = `warehouses/${warehouseId}/projects/${projectId}/diagnosisRule`;

    const req = create(GetDiagnosisRuleRequestSchema, {
      name,
    });

    return await this.#getPromiseClient(DiagnosisService).getDiagnosisRule(req);
  }

  #resetSyncMediaSession(): void {
    this.#syncSessionGeneration += 1;
    this.#syncMediaGeneration += 1;
    const inFlight = Array.from(this.#syncMediaStates.values());
    this.#syncMediaStates.clear();
    this.#syncedMediaKeys.clear();
    const resetError = new Error("syncMedia aborted due to session reset");
    for (const state of inFlight) {
      state.cancelTimeout();
      if (state.status === "pending") {
        state.status = "rejected";
        state.abortController.abort();
        state.rejectOnReset(resetError);
      }
    }
  }

  #markKeySynced(key: string): void {
    this.#syncedMediaKeys.delete(key);
    this.#syncedMediaKeys.add(key);
    while (this.#syncedMediaKeys.size > MAX_TRACKED_SYNCED_KEYS) {
      const oldest = this.#syncedMediaKeys.values().next().value;
      if (oldest == undefined) {
        break;
      }
      this.#syncedMediaKeys.delete(oldest);
    }
  }

  public async syncMedia({
    key,
    force = true,
    abortSignal,
    timeoutMs,
  }: {
    key: string;
    force?: boolean;
    abortSignal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<void> {
    if (!force) {
      await this.#joinOrStartSyncMedia(key, { abortSignal, timeoutMs });
      return;
    }
    if (isAbortSignalAborted(abortSignal)) {
      throw createAbortError();
    }
    const entrySessionGeneration = this.#syncSessionGeneration;
    const existing = this.#syncMediaStates.get(key);
    if (existing?.status === "pending") {
      await this.#awaitSyncMediaState(key, existing, abortSignal);
      if (this.#syncSessionGeneration !== entrySessionGeneration) {
        throw new Error("syncMedia aborted due to session reset");
      }
      return;
    }

    // Route explicit syncMedia through the shared per-key state so reopening a record clears
    // any settled synced marker and forces concurrent getPlaylist/waitForSyncMedia callers to
    // wait for this reopen PATCH to complete.
    this.#syncedMediaKeys.delete(key);
    const state = this.#startSyncMediaAttempt(key, { backgroundOwned: false, timeoutMs });
    await this.#awaitSyncMediaState(key, state, abortSignal);
    if (this.#syncSessionGeneration !== entrySessionGeneration) {
      throw new Error("syncMedia aborted due to session reset");
    }
  }

  #startSyncMediaAttempt(
    key: string,
    options: { backgroundOwned: boolean; timeoutMs?: number },
  ): SyncMediaState {
    const timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_MEDIA_TIMEOUT_MS;
    const generation = ++this.#syncMediaGeneration;
    const sessionGeneration = this.#syncSessionGeneration;
    const abortController = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const cancelTimeout = () => {
      if (timeoutId != undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
    };

    let rejectOnReset!: (error: Error) => void;
    const resetPromise = new Promise<void>((_resolve, reject) => {
      rejectOnReset = reject;
    });

    const state: SyncMediaState = {
      generation,
      sessionGeneration,
      status: "pending",
      promise: Promise.resolve(),
      abortController,
      backgroundOwned: options.backgroundOwned,
      foregroundWaiters: 0,
      cancelTimeout,
      rejectOnReset,
    };

    const rawPromise = this.#patch(
      "/v1/data/sync",
      { id: key },
      { signal: abortController.signal },
    ).then(
      () => {
        if (
          this.#syncMediaStates.get(key) !== state ||
          state.generation !== generation ||
          state.sessionGeneration !== this.#syncSessionGeneration ||
          abortController.signal.aborted
        ) {
          throw new Error("syncMedia attempt was superseded");
        }
        state.status = "fulfilled";
        this.#markKeySynced(key);
        this.#syncMediaStates.delete(key);
      },
      (error: unknown) => {
        if (
          this.#syncMediaStates.get(key) === state &&
          state.generation === generation &&
          state.sessionGeneration === this.#syncSessionGeneration
        ) {
          state.status = "rejected";
          this.#syncMediaStates.delete(key);
        }
        throw error;
      },
    );
    rawPromise.catch(() => {});

    const racers: Array<Promise<void>> = [rawPromise, resetPromise];
    if (timeoutMs > 0) {
      racers.push(
        new Promise<void>((_resolve, reject) => {
          timeoutId = setTimeout(() => {
            if (this.#syncMediaStates.get(key) === state && state.status === "pending") {
              this.#syncMediaStates.delete(key);
              state.status = "rejected";
            }
            abortController.abort();
            reject(new Error(`syncMedia timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      );
    }

    const boundedPromise = race(racers).finally(() => {
      cancelTimeout();
      if (this.#syncMediaStates.get(key) === state) {
        this.#syncMediaStates.delete(key);
      }
    });
    // Prevent unhandled rejection noise when callers start syncMedia in the background
    // and only await it later on demand.
    boundedPromise.catch(() => {});

    state.promise = boundedPromise;
    this.#syncMediaStates.set(key, state);
    return state;
  }

  async #awaitSyncMediaState(
    key: string,
    state: SyncMediaState,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    if (isAbortSignalAborted(abortSignal)) {
      throw createAbortError();
    }
    state.foregroundWaiters += 1;
    let onAbort: (() => void) | undefined;
    try {
      if (abortSignal == undefined) {
        await state.promise;
        return;
      }
      const abortPromise = new Promise<void>((_resolve, reject) => {
        onAbort = () => {
          reject(createAbortError());
        };
        abortSignal.addEventListener("abort", onAbort, { once: true });
      });
      await race([state.promise, abortPromise]);
    } finally {
      if (abortSignal != undefined && onAbort != undefined) {
        abortSignal.removeEventListener("abort", onAbort);
      }
      state.foregroundWaiters -= 1;
      // Only abort and evict when no background owner (startSyncMedia) holds the attempt
      // and all foreground waiters have cancelled; background-owned attempts remain active
      // until completion or the hard timeout upper bound.
      if (
        !state.backgroundOwned &&
        state.foregroundWaiters === 0 &&
        state.status === "pending" &&
        this.#syncMediaStates.get(key) === state
      ) {
        state.cancelTimeout();
        this.#syncMediaStates.delete(key);
        state.status = "rejected";
        state.abortController.abort();
        state.rejectOnReset(createAbortError());
      }
    }
  }

  async #joinOrStartSyncMedia(
    key: string,
    options?: { abortSignal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> {
    if (isAbortSignalAborted(options?.abortSignal)) {
      throw createAbortError();
    }
    const entrySessionGeneration = this.#syncSessionGeneration;
    if (this.#syncedMediaKeys.has(key)) {
      return;
    }
    const state = this.#syncMediaStates.get(key);
    if (state?.status === "pending") {
      try {
        await this.#awaitSyncMediaState(key, state, options?.abortSignal);
        if (this.#syncSessionGeneration !== entrySessionGeneration) {
          throw new Error("syncMedia aborted due to session reset");
        }
        return;
      } catch (error) {
        if (
          isAbortSignalAborted(options?.abortSignal) ||
          this.#syncSessionGeneration !== entrySessionGeneration
        ) {
          throw error;
        }
        // The shared sync rejected while we were awaiting it. Share a single retry across
        // concurrent non-aborted waiters if nobody else already started a newer attempt.
        if (this.#syncedMediaKeys.has(key)) {
          return;
        }
        const latest = this.#syncMediaStates.get(key);
        if (latest != undefined && latest !== state && latest.status === "pending") {
          await this.#awaitSyncMediaState(key, latest, options?.abortSignal);
          if (this.#syncSessionGeneration !== entrySessionGeneration) {
            throw new Error("syncMedia aborted due to session reset");
          }
          return;
        }
        const retryState = this.#startSyncMediaAttempt(key, {
          backgroundOwned: false,
          timeoutMs: options?.timeoutMs,
        });
        await this.#awaitSyncMediaState(key, retryState, options?.abortSignal);
        if (this.#syncSessionGeneration !== entrySessionGeneration) {
          throw new Error("syncMedia aborted due to session reset");
        }
        return;
      }
    }
    const nextState = this.#startSyncMediaAttempt(key, {
      backgroundOwned: false,
      timeoutMs: options?.timeoutMs,
    });
    await this.#awaitSyncMediaState(key, nextState, options?.abortSignal);
    if (this.#syncSessionGeneration !== entrySessionGeneration) {
      throw new Error("syncMedia aborted due to session reset");
    }
  }

  /**
   * Starts `syncMedia` in the background for a record selection and retains a shared per-key
   * in-flight Promise marked as `backgroundOwned` so dependent endpoints (`getPlaylist`, lazy
   * `getStreams` fallback) can await it without blocking direct object-storage playback startup,
   * and foreground waiter cancellations cannot prematurely kill the background sync.
   *
   * Re-invoking `startSyncMedia` after a prior sync has already settled (e.g., when re-opening
   * the same record) starts a fresh `PATCH /v1/data/sync` so server-side media changes are
   * always reflected.
   */
  public async startSyncMedia({
    key,
    timeoutMs,
  }: {
    key: string;
    timeoutMs?: number;
  }): Promise<void> {
    const existing = this.#syncMediaStates.get(key);
    if (existing?.status === "pending") {
      existing.backgroundOwned = true;
      await existing.promise;
      return;
    }

    this.#syncedMediaKeys.delete(key);
    const state = this.#startSyncMediaAttempt(key, { backgroundOwned: true, timeoutMs });
    await state.promise;
  }

  /**
   * Ensures `syncMedia` has succeeded for `key` in the current selection/session before proceeding
   * (e.g., before `getPlaylist` or `getStreams`). Never treats a missing/evicted cache entry as
   * synced: if no attempt is in flight and the key has not succeeded in the current selection,
   * starts and awaits a single-flight sync attempt.
   */
  public async waitForSyncMedia(
    key: string,
    options?: { abortSignal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> {
    await this.#joinOrStartSyncMedia(key, options);
  }

  /**
   * Ensures `syncMedia` has completed for `key` in the current selection/session, reusing any
   * in-flight or already-succeeded sync (with a single shared retry if an in-flight sync fails)
   * or starting a new one if needed. When no background owner holds the attempt and all waiting
   * callers abort (or `timeoutMs` elapses), aborts the underlying `PATCH /v1/data/sync` request
   * and evicts the stuck entry so a subsequent retry starts cleanly.
   */
  public async ensureSyncMedia(
    key: string,
    options?: { abortSignal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> {
    await this.#joinOrStartSyncMedia(key, options);
  }

  #userRolesCacheKey(parent: string | undefined): string {
    return `${this.#authHeader ?? ""}\0${parent ?? ""}`;
  }

  async #fetchUserRoles({
    isProjectRole,
    baseInfo = this.#baseInfo,
    bypassSnapshot = false,
  }: {
    isProjectRole: boolean;
    baseInfo?: ApiBaseInfo;
    bypassSnapshot?: boolean;
  }): Promise<{ cacheKey: string; response: ListUserRolesResponse }> {
    const parent = isProjectRole
      ? `warehouses/${baseInfo.warehouseId}/projects/${baseInfo.projectId}`
      : undefined;
    const cacheKey = this.#userRolesCacheKey(parent);

    // Single-flight deduplication for concurrent in-flight requests.
    const inFlight = this.#inFlightUserRoles.get(cacheKey);
    if (inFlight != undefined) {
      return { cacheKey, response: await inFlight };
    }

    // Reuse the role snapshot fetched by the current setApiBaseInfo cycle so adapters
    // (e.g. CoSceneCurrentUserSyncAdapter) do not duplicate ListUserRoles RPCs, while
    // allowing new setApiBaseInfo calls (bypassSnapshot) to always refresh server roles.
    if (!bypassSnapshot) {
      const snapshot = this.#baseInfoRolesSnapshot.get(cacheKey);
      if (snapshot != undefined) {
        return { cacheKey, response: snapshot };
      }
    }

    const req = create(ListUserRolesRequestSchema, { parent });
    const promise = Promise.resolve(this.#getPromiseClient(RoleService).listUserRoles(req)).finally(
      () => {
        if (this.#inFlightUserRoles.get(cacheKey) === promise) {
          this.#inFlightUserRoles.delete(cacheKey);
        }
      },
    );
    this.#inFlightUserRoles.set(cacheKey, promise);
    return { cacheKey, response: await promise };
  }

  public async listUserRoles({
    isProjectRole,
    baseInfo = this.#baseInfo,
  }: {
    isProjectRole: boolean;
    baseInfo?: ApiBaseInfo;
  }): Promise<ListUserRolesResponse> {
    const { response } = await this.#fetchUserRoles({ isProjectRole, baseInfo });
    return response;
  }

  async #getPermissionList(baseInfo: ApiBaseInfo): Promise<{
    permissionList: PermissionList;
    rolesSnapshot: Map<string, ListUserRolesResponse>;
  }> {
    const [orgResult, projectResult] = await Promise.all([
      this.#fetchUserRoles({ isProjectRole: false, baseInfo, bypassSnapshot: true }),
      this.#fetchUserRoles({ isProjectRole: true, baseInfo, bypassSnapshot: true }),
    ]);
    const userOrgRole = orgResult.response;
    const userProjectRole = projectResult.response;

    const orgRole: Role | undefined = userOrgRole.userRoles[0];
    const projectRole: Role | undefined = userProjectRole.userRoles[0];

    const { permissionList: orgPermissionList, denyList: orgDenyList } =
      permissionListFromRole(orgRole);

    let projectPermissionList: string[] = [];
    let projectDenyList: string[] = [];

    if (projectRole && orgRole) {
      const { permissionList, denyList } = mergePermissionList(projectRole, orgRole);
      projectPermissionList = permissionList;
      projectDenyList = denyList;
    }

    const permissions: PermissionList = {
      orgPermissionList,
      orgDenyList,
      projectPermissionList,
      projectDenyList,
    };
    if (baseInfo.warehouseId && baseInfo.projectId) {
      const parent = `warehouses/${baseInfo.warehouseId}/projects/${baseInfo.projectId}`;
      permissions.userDirectory = createProjectUserDirectory({
        parent,
        getClient: () => this.#getPromiseClient(UserService),
        canListMembers: checkUserPermission(Endpoint.ListProjectUsers, permissions),
        canListExcluded:
          !!orgRole?.code &&
          orgRole.code !== "EXTERNAL_USER" &&
          checkUserPermission(Endpoint.ListProjectExcludedUsers, permissions),
      });
    }
    const rolesSnapshot = new Map<string, ListUserRolesResponse>([
      [orgResult.cacheKey, userOrgRole],
      [projectResult.cacheKey, userProjectRole],
    ]);
    return { permissionList: permissions, rolesSnapshot };
  }

  public listProjectDevices = Object.assign(
    async ({
      filter,
      pageSize,
      currentPage,
      warehouseId,
      projectId,
    }: {
      filter: CosQuery;
      pageSize: number;
      currentPage: number;
      warehouseId: string;
      projectId: string;
    }) => {
      const realFilter = CosQuery.Companion.empty();
      realFilter.mergeFrom(filter);
      const realFilterStr = realFilter.toQueryString(new SerializeOption(false));

      const req = create(ListProjectDevicesRequestSchema, {
        orderBy: "create_time desc",
        parent: `warehouses/${warehouseId}/projects/${projectId}`,
        filter: realFilterStr,
        pageSize,
        skip: pageSize * currentPage,
      });

      return await this.#getPromiseClient(DeviceService).listProjectDevices(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDataplatformV1alph2.ListProjectDevices,
          this.#permissionList,
        );
      },
    },
  );

  public listLabels = Object.assign(
    async ({
      pageSize,
      warehouseId,
      projectId,
    }: {
      pageSize: number;
      warehouseId: string;
      projectId: string;
    }): Promise<ListLabelsResponse> => {
      const req = create(ListLabelsRequestSchema, {
        parent: `warehouses/${warehouseId}/projects/${projectId}`,
        pageSize,
      });

      return await this.#getPromiseClient(LabelService).listLabels(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph1.ListLabels, this.#permissionList);
      },
    },
  );

  public createLabel = Object.assign(
    async (payload: MessageInitShape<typeof CreateLabelRequestSchema>): Promise<Label> => {
      const req = create(CreateLabelRequestSchema, payload);
      return await this.#getPromiseClient(LabelService).createLabel(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph1.CreateLabel, this.#permissionList);
      },
    },
  );

  public deleteLabel = Object.assign(
    async (payload: MessageInitShape<typeof DeleteLabelRequestSchema>): Promise<void> => {
      const req = create(DeleteLabelRequestSchema, payload);
      await this.#getPromiseClient(LabelService).deleteLabel(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph1.DeleteLabel, this.#permissionList);
      },
    },
  );

  public updateLabel = Object.assign(
    async (payload: MessageInitShape<typeof UpdateLabelRequestSchema>): Promise<Label> => {
      const req = create(UpdateLabelRequestSchema, payload);
      return await this.#getPromiseClient(LabelService).updateLabel(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph1.UpdateLabel, this.#permissionList);
      },
    },
  );

  public updateRecord = Object.assign(
    async (payload: MessageInitShape<typeof UpdateRecordRequestSchema>): Promise<CoSceneRecord> => {
      const req = create(UpdateRecordRequestSchema, payload);
      return await this.#getPromiseClient(RecordService).updateRecord(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph2.UpdateRecord, this.#permissionList);
      },
    },
  );

  public getDevice = Object.assign(
    async ({ deviceName }: { deviceName: string }): Promise<Device> => {
      const req = create(GetDeviceRequestSchema, { name: deviceName });
      return await this.#getPromiseClient(DeviceService).getDevice(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph2.GetDevice, this.#permissionList);
      },
    },
  );

  public getTask = Object.assign(
    async ({ taskName }: { taskName: string }): Promise<Task> => {
      const req = create(GetTaskRequestSchema, { name: taskName });
      return await this.#getPromiseClient(TaskService).getTask(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph3.GetTask, this.#permissionList);
      },
    },
  );

  public listOrganizationSubscriptions = Object.assign(
    async (
      payload: MessageInitShape<typeof ListOrganizationSubscriptionsRequestSchema>,
    ): Promise<ListOrganizationSubscriptionsResponse> => {
      const req = create(ListOrganizationSubscriptionsRequestSchema, payload);
      return await this.#getPromiseClient(SubscriptionService).listOrganizationSubscriptions(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDataplatformV1alph1.ListOrganizationSubscriptions,
          this.#permissionList,
        );
      },
    },
  );

  public getRecordCustomFieldSchema = Object.assign(
    async (project: string): Promise<CustomFieldSchema> => {
      const req = create(GetRecordCustomFieldSchemaRequestSchema, { project });
      return await this.#getPromiseClient(CustomFieldService).getRecordCustomFieldSchema(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDataplatformV1alph3.GetRecordCustomFieldSchema,
          this.#permissionList,
        );
      },
    },
  );

  public canConfigureMomentCustomFieldRules(): boolean {
    return checkUserPermission(
      EndpointDataplatformV1alph3.SetMomentCustomFieldRules,
      this.#permissionList,
    );
  }

  public getMomentCustomFieldSchema = Object.assign(
    async (project: string): Promise<MomentCustomFieldSchema> => {
      const req = create(GetMomentCustomFieldSchemaRequestSchema, { project });
      return await this.#getPromiseClient(MomentCustomFieldService).getMomentCustomFieldSchema(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDataplatformV1alph3.GetMomentCustomFieldSchema,
          this.#permissionList,
        );
      },
    },
  );

  public getDeviceCustomFieldSchema = Object.assign(
    async (): Promise<CustomFieldSchema> => {
      const req = create(GetDeviceCustomFieldSchemaRequestSchema);
      return await this.#getPromiseClient(CustomFieldService).getDeviceCustomFieldSchema(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDataplatformV1alph3.GetDeviceCustomFieldSchema,
          this.#permissionList,
        );
      },
    },
  );

  public getTaskCustomFieldSchema = Object.assign(
    async (project: string): Promise<CustomFieldSchema> => {
      const req = create(GetTaskCustomFieldSchemaRequestSchema, { project });
      return await this.#getPromiseClient(CustomFieldService).getTaskCustomFieldSchema(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDataplatformV1alph3.GetTaskCustomFieldSchema,
          this.#permissionList,
        );
      },
    },
  );

  public getFile = Object.assign(
    async (payload: MessageInitShape<typeof GetFileRequestSchema>): Promise<File_es> => {
      const req = create(GetFileRequestSchema, payload);
      return await this.#getPromiseClient(FileService).getFile(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph2.GetFile, this.#permissionList);
      },
    },
  );

  public generateSecurityToken = Object.assign(
    async (
      payload: MessageInitShape<typeof GenerateSecurityTokenRequestSchema>,
    ): Promise<GenerateSecurityTokenResponse> => {
      const req = create(GenerateSecurityTokenRequestSchema, payload);
      return await this.#getPromiseClient(SecurityTokenService).generateSecurityToken(req);
    },
    {
      permission: () => {
        return checkUserPermission(
          EndpointDatastorageV1alph1.GenerateSecurityToken,
          this.#permissionList,
        );
      },
    },
  );

  public listTasks = Object.assign(
    async (
      payload: MessageInitShape<typeof ListTasksRequestSchema>,
    ): Promise<ListTasksResponse> => {
      const req = create(ListTasksRequestSchema, payload);
      return await this.#getPromiseClient(TaskService).listTasks(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph3.ListTasks, this.#permissionList);
      },
    },
  );

  public updateTask = Object.assign(
    async (payload: MessageInitShape<typeof UpdateTaskRequestSchema>): Promise<Task> => {
      const req = create(UpdateTaskRequestSchema, payload);
      return await this.#getPromiseClient(TaskService).updateTask(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph3.UpdateTask, this.#permissionList);
      },
    },
  );

  public linkTasks = Object.assign(
    async (payload: MessageInitShape<typeof LinkTaskRequestSchema>): Promise<Empty> => {
      const req = create(LinkTaskRequestSchema, payload);
      return await this.#getPromiseClient(TaskService).linkTask(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph3.LinkTask, this.#permissionList);
      },
    },
  );

  public unlinkTasks = Object.assign(
    async (payload: MessageInitShape<typeof UnlinkTaskRequestSchema>): Promise<Empty> => {
      const req = create(UnlinkTaskRequestSchema, payload);
      return await this.#getPromiseClient(TaskService).unlinkTask(req);
    },
    {
      permission: () => {
        return checkUserPermission(EndpointDataplatformV1alph3.UnlinkTask, this.#permissionList);
      },
    },
  );

  public async getCoordinatorConfig({
    currentOrganizationId,
    coordinatorUrl,
  }: {
    currentOrganizationId: string;
    coordinatorUrl: string;
  }): Promise<CoordinatorConfig> {
    if (!coordinatorUrl || !currentOrganizationId) {
      throw new Error("Coordinator URL or current organization ID is not set");
    }

    const url = `${coordinatorUrl}/api/v1/networks/${currentOrganizationId}/config`;
    const config = await this.#get<CoordinatorConfig>(url, undefined, true);

    return config;
  }

  public upsertOrgConfigMap = Object.assign(
    async (payload: MessageInitShape<typeof UpsertConfigMapRequestSchema>): Promise<void> => {
      const req = create(UpsertConfigMapRequestSchema, payload);
      await this.#getPromiseClient(ConfigMapService).upsertConfigMap(req);
    },
    {
      permission: () => {
        return checkUserPermission(Endpoint.UpsertOrgConfigMap, this.#permissionList);
      },
    },
  );

  public getOrgConfigMap = Object.assign(
    async (payload: MessageInitShape<typeof GetConfigMapRequestSchema>): Promise<ConfigMap> => {
      const req = create(GetConfigMapRequestSchema, payload);
      return await this.#getPromiseClient(ConfigMapService).getConfigMap(req);
    },
    {
      permission: () => {
        return checkUserPermission(Endpoint.GetOrgConfigMap, this.#permissionList);
      },
    },
  );

  public getStorageCluster = Object.assign(
    async (
      payload: MessageInitShape<typeof GetStorageClusterRequestSchema>,
    ): Promise<StorageCluster> => {
      const req = create(GetStorageClusterRequestSchema, payload);
      return await this.#getPromiseClient(StorageClusterService).getStorageCluster(req);
    },
    {
      permission: () => {
        return true;
      },
    },
  );
}

export type { Org, DeviceCodeResponse, Session, CoverageResponse };
export default CoSceneConsoleApi;
