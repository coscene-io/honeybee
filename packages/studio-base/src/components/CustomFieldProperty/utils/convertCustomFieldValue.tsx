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
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";

type ConsoleApi = ReturnType<typeof useConsoleApi>;

const userCacheByApi = new WeakMap<ConsoleApi, Map<string, CoUser | undefined>>();

function getApiUserCache(api: ConsoleApi): Map<string, CoUser | undefined> {
  let cache = userCacheByApi.get(api);
  if (cache == undefined) {
    cache = new Map();
    userCacheByApi.set(api, cache);
  }
  return cache;
}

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
  const userIdsKey = userIds?.join("\0") ?? "";
  const userCache = getApiUserCache(consoleApi);

  useEffect(() => {
    if (userIds == undefined || userIds.length === 0) {
      return;
    }
    const missingNames = Array.from(
      new Set(
        userIds
          .map((id) => (id.startsWith("users/") ? id : `users/${id}`))
          .filter((name) => !userCache.has(name)),
      ),
    );
    if (missingNames.length === 0) {
      return;
    }
    let active = true;
    consoleApi
      .batchGetUsers(missingNames)
      .then((response) => {
        const fetchedByName = new Map(response.users.map((entry) => [entry.name, entry]));
        for (const name of missingNames) {
          userCache.set(name, fetchedByName.get(name));
        }
        if (active) {
          setCacheVersion((version) => version + 1);
        }
      })
      .catch((err: unknown) => {
        console.error(err);
      });
    return () => {
      active = false;
    };
    // Depend on serialized userIdsKey to avoid refetches when parent recreates identical arrays.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consoleApi, userCache, userIdsKey]);

  const resolvedUsers =
    userIds == undefined
      ? undefined
      : userIds
          .map((id) => userCache.get(id.startsWith("users/") ? id : `users/${id}`))
          .filter((entry): entry is CoUser => entry != undefined);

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
          {resolvedUsers?.map((user) => (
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
