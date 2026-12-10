// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { timestampDate } from "@bufbuild/protobuf/wkt";
import type { User as CoUser } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/user_pb";
import type { CustomFieldValue } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/common/custom_field_pb";
import { Avatar, Badge, Box, Stack } from "@mui/material";
import dayjs from "dayjs";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";

type FieldUserCache = { users: Map<string, CoUser>; pending: Map<string, Promise<void>> };

export function createFieldUserCache(): FieldUserCache {
  return { users: new Map<string, CoUser>(), pending: new Map<string, Promise<void>>() };
}

// Share lookups only within the current Moment dataset. Standalone fields keep their own cache.
export const FieldUserCacheContext = createContext<FieldUserCache | undefined>(undefined);

const useStyles = makeStyles()((theme) => ({
  layout1: {
    alignItems: "center",
    gap: theme.spacing(1),
    maxWidth: "100%",
  },

  layout2: {
    alignItems: "center",
    gap: theme.spacing(0.5),
    flexShrink: 0,
  },
}));

export function ConvertCustomFieldValue({
  customFieldValue,
  noWrap = false,
}: {
  customFieldValue?: CustomFieldValue;
  noWrap?: boolean;
}): ReactNode {
  const { classes } = useStyles();

  let value: ReactNode;

  const consoleApi = useConsoleApi();
  const { t } = useTranslation("general");
  const [, setCacheVersion] = useState(0);

  const userIds =
    customFieldValue?.value.case === "user" ? customFieldValue.value.value.ids : undefined;
  const sharedCache = useContext(FieldUserCacheContext);
  const cache = useMemo(
    () => sharedCache ?? createFieldUserCache(),
    // Standalone fields must refresh when their data or API changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sharedCache, consoleApi, customFieldValue],
  );
  const names = useMemo(
    () => [
      ...new Set(
        (userIds ?? []).filter(Boolean).map((id) => (id.startsWith("users/") ? id : `users/${id}`)),
      ),
    ],
    [userIds],
  );
  const resolvedUsers = names
    .map((name) => cache.users.get(name))
    .filter((user) => user != undefined);
  const complete = resolvedUsers.length === names.length;

  useEffect(() => {
    if (complete) {
      return;
    }
    const missing = names.filter((name) => !cache.users.has(name) && !cache.pending.has(name));
    if (missing.length > 0) {
      const request = consoleApi
        .batchGetUsers(missing)
        .then(({ users }) => {
          for (const user of users) {
            cache.users.set(user.name, user);
          }
        })
        .catch((error: unknown) => {
          console.error(error);
        })
        .finally(() => {
          for (const name of missing) {
            cache.pending.delete(name);
          }
        });
      for (const name of missing) {
        cache.pending.set(name, request);
      }
    }
    let active = true;
    const pending = new Set<Promise<void>>();
    for (const name of names) {
      const request = cache.pending.get(name);
      if (request != undefined) {
        pending.add(request);
      }
    }
    void Promise.all(pending).then(() => {
      if (active) {
        setCacheVersion((version) => version + 1);
      }
    });
    return () => {
      active = false;
    };
  }, [cache, complete, consoleApi, names]);

  // 包装内容以支持noWrap
  const wrapContent = (content: ReactNode): ReactNode => {
    if (!noWrap) {
      return content;
    }

    return (
      <Box
        style={{
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
          maxWidth: "100%",
        }}
      >
        {content}
      </Box>
    );
  };

  switch (customFieldValue?.value.case) {
    case "text":
      value = wrapContent(customFieldValue.value.value.value);
      break;

    case "number":
      value = wrapContent(customFieldValue.value.value.value);
      break;

    case "enums":
      if (customFieldValue.property?.type.case === "enums") {
        const findEnumValue = (id: string) => {
          return customFieldValue.property?.type.case === "enums"
            ? customFieldValue.property.type.value.values[id]
            : undefined;
        };

        const enumValue = customFieldValue.value.value;
        if (!enumValue.id && enumValue.ids.length === 0) {
          value = wrapContent("");
        } else if (customFieldValue.property.type.value.multiple) {
          const findedValues = enumValue.ids
            .map((id) => findEnumValue(id))
            .filter((item) => item != undefined);
          value =
            findedValues.length > 0 ? (
              wrapContent(findedValues.join(", "))
            ) : (
              <Badge color="error">{t("unknownField")}</Badge>
            );
        } else {
          const enumContent = findEnumValue(enumValue.id) ?? (
            <Badge color="error">{t("unknownField")}</Badge>
          );
          value = typeof enumContent === "string" ? wrapContent(enumContent) : enumContent;
        }
      }
      break;

    case "time":
      if (customFieldValue.value.value.value) {
        value = wrapContent(
          dayjs(timestampDate(customFieldValue.value.value.value)).format("YYYY-MM-DD HH:mm:ss"),
        );
      }
      break;

    case "user":
      value = (
        <Stack
          direction="row"
          style={{
            flexWrap: noWrap ? "nowrap" : "wrap",
            minHeight: userIds != undefined && userIds.length > 0 ? 24 : undefined,
            ...(noWrap ? { overflow: "hidden" } : undefined),
          }}
          className={classes.layout1}
        >
          {resolvedUsers.map((user) => (
            <Stack direction="row" key={user.name} className={classes.layout2}>
              <Avatar
                src={user.avatar ?? undefined}
                variant="circular"
                style={{ width: 24, height: 24 }}
              />
              <Box
                component="span"
                style={
                  noWrap
                    ? {
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }
                    : undefined
                }
              >
                {user.nickname}
              </Box>
            </Stack>
          ))}
        </Stack>
      );

      break;
  }

  return value;
}
