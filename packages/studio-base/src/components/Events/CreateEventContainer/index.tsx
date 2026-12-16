// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import { FieldMaskSchema, TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import {
  EventSchema,
  Event,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/event_pb";
import EastIcon from "@mui/icons-material/East";
import {
  Button,
  Typography,
  CircularProgress,
  Checkbox,
  FormControlLabel,
  Link,
} from "@mui/material";
import cloneDeep from "lodash-es/cloneDeep";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "react-hot-toast";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";
import { v4 as uuidv4 } from "uuid";

import { areEqual, Time } from "@foxglove/rostime";
import { convertCustomFieldValuesMapToArray } from "@foxglove/studio-base/components/CustomFieldProperty/utils/convertCustomFieldForm";
import { EventForm } from "@foxglove/studio-base/components/Events/CreateEventContainer/component/EventForm";
import { TaskForm } from "@foxglove/studio-base/components/Events/CreateEventContainer/component/TaskForm";
import { useDefaultEventForm } from "@foxglove/studio-base/components/Events/CreateEventContainer/hooks";
import Stack from "@foxglove/studio-base/components/Stack";
import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import { CoSceneCurrentUserContext } from "@foxglove/studio-base/context/CoSceneCurrentUserContext";
import {
  CoreDataContext,
  CoreDataStore,
  useCoreData,
} from "@foxglove/studio-base/context/CoreDataContext";
import {
  EventsContext,
  EventsStore,
  useEvents,
  type MomentCreationScope,
} from "@foxglove/studio-base/context/EventsContext";
import { useWorkspaceSlotsStore } from "@foxglove/studio-base/context/WorkspaceSlots";
import { getDomainConfig } from "@foxglove/studio-base/util/appConfig";
import { secondsToDuration } from "@foxglove/studio-base/util/time";

import { buildMomentCustomizedFields } from "../momentDoubtful";
import { isSameMomentCreationScope, restoreMomentCustomFieldValues } from "./customFieldDefaults";
import { CreateEventForm, CreateTaskForm } from "./types";

const useStyles = makeStyles()((theme) => ({
  form: {
    width: "min(500px, calc(100vw - 40px))",
    maxHeight: "calc(100dvh - 100px)",
  },
  title: {
    paddingInline: theme.spacing(3),
    flexShrink: 0,
  },
  fields: {
    paddingInline: theme.spacing(3),
    minHeight: 0,
    overflowY: "auto",
    overscrollBehaviorY: "contain",
  },
}));

const selectRefreshEvents = (store: EventsStore) => store.refreshEvents;
const selectToModifyEvent = (store: EventsStore) => store.toModifyEvent;
const selectExternalInitConfig = (store: CoreDataStore) => store.externalInitConfig;
const selectProject = (store: CoreDataStore) => store.project;
const selectOrganization = (store: CoreDataStore) => store.organization;

export function getEventDurationSeconds(duration: number, durationUnit: "sec" | "nsec"): number {
  return Math.max(0, durationUnit === "sec" ? duration : duration / 1e9);
}

export function timestampFromTime(time: Time): Timestamp {
  return create(TimestampSchema, {
    seconds: BigInt(time.sec),
    nanos: time.nsec,
  });
}

export function getEventUpdateMaskPaths(startTime: Time, originalStartTime?: Time): string[] {
  const paths = [
    "displayName",
    "duration_nanos",
    "description",
    "duration",
    "customizedFields",
    "customFieldValues",
    "files",
  ];

  if (originalStartTime == undefined || !areEqual(startTime, originalStartTime)) {
    paths.unshift("triggerTime");
  }

  return paths;
}

function CreateTaskSuccessToast({ targetUrl }: { targetUrl: string }): React.ReactNode {
  const { t } = useTranslation("event");

  return (
    <Stack direction="row" alignItems="center" gap={1}>
      {t("createTaskSuccess")}
      <Link href={targetUrl} target="_blank" underline="hover" color="inherit">
        <Stack direction="row" alignItems="center" gap={0.5}>
          {t("toView")}
          <EastIcon />
        </Stack>
      </Link>
    </Stack>
  );
}

export function CreateEventContainer({ onClose }: { onClose: () => void }): React.ReactNode {
  const projectName = useCoreData(
    (store) =>
      `warehouses/${store.externalInitConfig?.warehouseId}/projects/${store.externalInitConfig?.projectId}`,
  );
  return <CreateEventFormContainer key={projectName} onClose={onClose} />;
}

function CreateEventFormContainer({ onClose }: { onClose: () => void }): React.ReactNode {
  const { classes } = useStyles();
  const [isComposition, setIsComposition] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [enabledCreateNewTask, setEnabledCreateNewTask] = useState(false);

  const consoleApi = useConsoleApi();
  const domainConfig = getDomainConfig();

  const openRecordName = useCoreData((store) => store.record.value?.name);
  const externalInitConfig = useCoreData(selectExternalInitConfig);
  const project = useCoreData(selectProject);
  const organization = useCoreData(selectOrganization);
  const projectSlug = useMemo(() => project.value?.slug, [project]);
  const organizationSlug = useMemo(() => organization.value?.slug, [organization]);

  const projectName = `warehouses/${externalInitConfig?.warehouseId}/projects/${externalInitConfig?.projectId}`;
  const recordName = `warehouses/${externalInitConfig?.warehouseId}/projects/${externalInitConfig?.projectId}/records/${externalInitConfig?.recordId}`;
  const fieldConfigurationUrl = `https://${domainConfig.webDomain}/${organizationSlug}/${projectSlug}/manage/advanced-settings/custom-field/moment-custom-field`;

  const createMomentBtnRef = useRef<HTMLButtonElement>(ReactNull);
  const isSubmittingRef = useRef(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const refreshEvents = useEvents(selectRefreshEvents);
  const toModifyEvent = useEvents(selectToModifyEvent);
  const isEditing = toModifyEvent != undefined;
  const { t } = useTranslation("event");

  const coreDataStore = useContext(CoreDataContext)!;
  const eventsStore = useContext(EventsContext)!;
  const userStore = useContext(CoSceneCurrentUserContext);
  const workspaceSlots = useWorkspaceSlotsStore();
  const getCreationScope = (): MomentCreationScope => {
    const { externalInitConfig: config, baseUrl } = coreDataStore.getState();
    return {
      projectName: `warehouses/${config?.warehouseId}/projects/${config?.projectId}`,
      baseUrl,
      userId: userStore?.getState().user?.userId,
    };
  };
  const creationScope = getCreationScope();
  // Defaults stay fixed for the lifetime of this dialog.
  const [rememberedValues] = useState(() => {
    const previous = eventsStore.getState().lastCreatedMomentDefaults;
    return previous && isSameMomentCreationScope(previous, creationScope)
      ? cloneDeep(previous.values)
      : [];
  });
  const schema = useEvents((store) => store.customFieldSchema);
  const schemaProjectName = useEvents((store) => store.customFieldSchemaProjectName);
  const properties = schemaProjectName === projectName ? schema?.properties : undefined;
  const restoredValues = useMemo(
    () => restoreMomentCustomFieldValues(properties ?? [], rememberedValues),
    [properties, rememberedValues],
  );
  const defaultEventForm = useDefaultEventForm(restoredValues);
  const eventForm = useForm<CreateEventForm>({ defaultValues: defaultEventForm });
  const defaultsInitialized = useRef(properties != undefined);

  useEffect(() => {
    if (isEditing || defaultsInitialized.current || properties == undefined) {
      return;
    }
    defaultsInitialized.current = true;
    const current = eventForm.getValues("customFieldValues");
    for (const [id, value] of Object.entries(restoredValues)) {
      if (current?.[id] == undefined) {
        eventForm.setValue(`customFieldValues.${id}`, value);
      }
    }
  }, [eventForm, isEditing, properties, restoredValues]);

  const taskForm = useForm<CreateTaskForm>({
    defaultValues: {
      title: "",
      description: "",
      assignee: "",
      assigner: "",
      needSyncTask: false,
    },
  });

  const onMetaDataKeyDown = useCallback(
    (keyboardEvent: React.KeyboardEvent) => {
      if (keyboardEvent.key === "Enter" && !isComposition) {
        createMomentBtnRef.current?.click();
      }
    },
    [createMomentBtnRef, isComposition],
  );

  useEffect(() => {
    const onCompositionStart = () => {
      setIsComposition(true);
    };
    const onCompositionEnd = () => {
      setIsComposition(false);
    };
    document.addEventListener("compositionstart", onCompositionStart);
    document.addEventListener("compositionend", onCompositionEnd);

    return () => {
      document.removeEventListener("compositionstart", onCompositionStart);
      document.removeEventListener("compositionend", onCompositionEnd);
    };
  }, []);

  const handleCreateTask = async (event: Event) => {
    const task = taskForm.getValues();

    try {
      const newTask = await consoleApi.createTask({
        parent: projectName,
        task: {
          ...task,
          customFieldValues: convertCustomFieldValuesMapToArray(task.customFieldValues ?? {}),
          description: task.description,
        },
        event,
      });
      const targetUrl = `${
        window.location.origin
      }/${organizationSlug}/${projectSlug}/tasks/general-tasks/${newTask.name.split("/").pop()}`;

      toast.success(<CreateTaskSuccessToast targetUrl={targetUrl} />);
      if (task.needSyncTask) {
        await consoleApi.syncTask({ name: newTask.name });
      }
    } catch (error) {
      console.error(error);
      toast.error(t("createTaskFailed"));
    }
  };

  const onSubmit = async () => {
    if (isSubmittingRef.current) {
      return;
    }

    isSubmittingRef.current = true;
    setIsLoading(true);
    let shouldResetSubmitting = true;

    try {
      if (!isEditing && properties != undefined) {
        eventForm.setValue(
          "customFieldValues",
          restoreMomentCustomFieldValues(
            properties,
            convertCustomFieldValuesMapToArray(eventForm.getValues("customFieldValues") ?? {}),
          ),
        );
      }
      const isEventFormValid = await eventForm.trigger();
      let isTaskFormValid = true;

      if (enabledCreateNewTask) {
        isTaskFormValid = await taskForm.trigger();
      }

      if (!isEventFormValid || !isTaskFormValid) {
        return;
      }

      const event = eventForm.getValues();
      const customFieldValues = cloneDeep(
        isEditing || properties != undefined
          ? convertCustomFieldValuesMapToArray(event.customFieldValues ?? {})
          : [],
      );

      if (event.startTime == undefined || event.duration == undefined) {
        toast.error(t("startTimeAndDurationRequired"));
        return;
      }

      const filteredMeta = event.metadataEntries.filter(
        (entry) =>
          entry.key.length > 0 && entry.value.length > 0 && entry.key.trim() !== "_doubtful",
      );

      const keyedMetadata = Object.fromEntries(
        filteredMeta.map((entry) => [entry.key.trim(), entry.value.trim()]),
      );
      const durationSeconds = getEventDurationSeconds(event.duration, event.durationUnit);

      // Before anything is written, the image upload included.
      for (const guard of Object.values(workspaceSlots?.getState().momentSaveGuards ?? {})) {
        const answer = await guard({
          values: Object.values(keyedMetadata),
          previousValues: toModifyEvent?.metadataEntries.map(({ value }) => value) ?? [],
        });
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- may unmount meanwhile
        if (answer === "cancel" || !isMountedRef.current) {
          return;
        }
      }

      let imageFiles = toModifyEvent?.files;

      if (event.imageFile) {
        const imgId = uuidv4();

        const imgFileDisplayName = `${imgId}.${
          // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/strict-boolean-expressions, @typescript-eslint/prefer-nullish-coalescing
          ((event.imageFile as any).path || event.imageFile.name).split(".").pop()
        }`;

        await consoleApi.uploadEventPicture({
          recordName,
          file: event.imageFile,
          filename: imgFileDisplayName,
        });

        imageFiles = [`${recordName}/files/.cos/moments/${imgFileDisplayName}`];
      } else if (isEditing) {
        imageFiles = event.imgUrl ? (toModifyEvent.files ?? []) : [];
      } else {
        imageFiles = [];
      }

      const newEvent = create(EventSchema, {
        name: toModifyEvent?.name ?? "",
        displayName: event.eventName,
        triggerTime: timestampFromTime(event.startTime),
        duration: secondsToDuration(durationSeconds),
        description: event.description,
        files: imageFiles,
        customFieldValues,
        customizedFields: buildMomentCustomizedFields({
          fields: keyedMetadata,
          isDoubtful: event.isDoubtful === true,
        }),
      });

      if (isEditing) {
        const maskArray = getEventUpdateMaskPaths(event.startTime, toModifyEvent.startTime);

        await consoleApi.updateEvent({
          event: newEvent,
          updateMask: create(FieldMaskSchema, { paths: maskArray }),
        });
        toast.success(t("editMomentSuccess"));
      } else {
        const res = await consoleApi.createEvent({
          event: newEvent,
          parent: projectName,
          recordName,
        });

        // Missing schema is not an intentional clear: no hidden fields are sent
        // and the previous snapshot stays available for the next dialog.
        if (
          isMountedRef.current &&
          properties != undefined &&
          isSameMomentCreationScope(creationScope, getCreationScope())
        ) {
          eventsStore.getState().setLastCreatedMomentDefaults({
            ...getCreationScope(),
            values: customFieldValues,
          });
        }

        toast.success(t("createMomentSuccess"));
        if (enabledCreateNewTask) {
          await handleCreateTask(res);
        }
      }

      shouldResetSubmitting = false;
      if (isSameMomentCreationScope(creationScope, getCreationScope())) {
        refreshEvents();
      }
      if (isMountedRef.current) {
        onClose();
      }
    } catch (error) {
      console.error(error);
      toast.error(t("createMomentFailed"));
    } finally {
      if (shouldResetSubmitting && isMountedRef.current) {
        isSubmittingRef.current = false;
        setIsLoading(false);
      }
    }
  };

  return (
    <Stack className={classes.form} paddingY={2}>
      <Typography id="event-form-title" component="h2" variant="h4" className={classes.title}>
        {isEditing ? t("editMoment") : t("createMoment")}
      </Typography>

      <div className={classes.fields}>
        <EventForm
          form={eventForm}
          recordName={isEditing ? toModifyEvent.record : openRecordName}
          onMetaDataKeyDown={onMetaDataKeyDown}
        />

        {!isEditing && consoleApi.createTask.permission() && (
          <Stack paddingTop={2}>
            <FormControlLabel
              disableTypography
              checked={enabledCreateNewTask}
              control={
                <Checkbox
                  size="medium"
                  checked={enabledCreateNewTask}
                  onChange={() => {
                    setEnabledCreateNewTask(!enabledCreateNewTask);
                  }}
                />
              }
              label={t("createNewTask")}
            />
          </Stack>
        )}

        {enabledCreateNewTask && <TaskForm form={taskForm} />}
      </div>

      <Stack
        paddingX={3}
        paddingTop={2}
        flexShrink={0}
        direction="row"
        justifyContent="space-between"
        gap={2}
      >
        <Stack>
          <Button
            variant="text"
            onClick={() => {
              window.open(fieldConfigurationUrl, "_blank");
            }}
          >
            {t("fieldConfiguration")}
          </Button>
        </Stack>
        <Stack gap={2} direction="row">
          <Button variant="outlined" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button
            variant="contained"
            id="create-moment"
            ref={createMomentBtnRef}
            disabled={isLoading}
            onClick={onSubmit}
          >
            {isLoading && (
              <CircularProgress color="inherit" size="1rem" style={{ marginRight: "0.5rem" }} />
            )}
            {isEditing ? t("save") : t("createMoment")}
          </Button>
        </Stack>
      </Stack>
    </Stack>
  );
}
