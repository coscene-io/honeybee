// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

// coScene custom tools
import { DescService } from "@bufbuild/protobuf";
import { createClient, Client, Interceptor, Code } from "@connectrpc/connect";
import { createGrpcWebTransport } from "@connectrpc/connect-web";
import { File } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/file_pb";
import i18next from "i18next";
import { v4 as uuidv4 } from "uuid";

import { getAppConfig } from "@foxglove/studio-base/util/appConfig";
import { getDesktopSession, DesktopSession } from "@foxglove/studio-base/util/desktopSession";
import isDesktopApp from "@foxglove/studio-base/util/isDesktopApp";
import { ACCESS_TOKEN_NAME } from "@foxglove/studio-base/util/queries";
import { Auth } from "@foxglove/studio-desktop/src/common/types";

import { isExpectedRpcError } from "./rpcContext";
import {
  getBrowserAuthUrl,
  getBrowserSession,
  markBrowserCredentialInvalid,
} from "../browserSession";

export * from "./cosel";

const authBridge = (global as { authBridge?: Auth }).authBridge;
let authlessDataSource = false;

export function isAuthlessDataSource(): boolean {
  return authlessDataSource;
}

export function setAuthlessDataSource({ authless }: { authless: boolean }): void {
  authlessDataSource = authless;
}

// window.navigator.platform is not reliable, use this function to check os
export function getOS(): string | undefined {
  const userAgent = window.navigator.userAgent.toLowerCase(),
    macosPlatforms = /(macintosh|macintel|macppc|mac68k|macos)/i,
    windowsPlatforms = /(win32|win64|windows|wince)/i,
    iosPlatforms = /(iphone|ipad|ipod)/i;

  let os = undefined;

  if (macosPlatforms.test(userAgent)) {
    os = "macos";
  } else if (iosPlatforms.test(userAgent)) {
    os = "ios";
  } else if (windowsPlatforms.test(userAgent)) {
    os = "windows";
  } else if (userAgent.includes("android")) {
    os = "android";
  } else if (userAgent.includes("linux")) {
    os = "linux";
  }

  return os;
}

const setAuthorizationUnaryInterceptor =
  (desktopSession?: DesktopSession): Interceptor =>
  (next) =>
  async (req) => {
    // Public playback does not make profile, layout, or record RPCs public.
    const session = getBrowserSession() ?? desktopSession;
    session?.assertCurrent();
    const jwt = session?.credential ?? localStorage.getItem(ACCESS_TOKEN_NAME);
    const request =
      session == undefined ? req : { ...req, signal: session.requestSignal(req.signal) };
    if (jwt) {
      req.header.set("Authorization", jwt);
      req.header.set("x-cos-request-id", uuidv4());
    } else {
      console.error("no jwt");
    }

    try {
      const response = await next(request);
      session?.assertCurrent();
      return response;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (error: any) {
      // grpc error code-16 === http status code 401
      // https://grpc.github.io/grpc/core/md_doc_statuscodes.html
      if (error.code === Code.Unauthenticated) {
        if (window.location.pathname !== "/login") {
          if (isDesktopApp()) {
            if (session != undefined) {
              session.rejectCredential(jwt ?? "");
            } else if (!isAuthlessDataSource()) {
              authBridge?.logout();
            }
          } else {
            if (session != undefined) {
              session.rejectCredential(jwt ?? "");
            } else if (localStorage.getItem(ACCESS_TOKEN_NAME) === jwt) {
              markBrowserCredentialInvalid(jwt ?? "");
              window.location.href = getBrowserAuthUrl("/auth/recover");
            }
          }
        }
      }

      session?.assertCurrent();
      // Cancellations and codes the caller handles itself (expectingCodes) are not failures.
      if (!isExpectedRpcError(error, req.contextValues, req.signal)) {
        console.error(error);
        try {
          console.error(
            `Error Calling GRPC Service ${req.service.typeName} Code: ${error.code} Message: ${error.message}`,
          );
        } catch (err) {
          console.error(err);
        }
      }
      throw error;
    }
  };

const setLocaleInfoUnaryInterceptor: Interceptor = (next) => async (req) => {
  req.header.set("x-cos-utc-offset", String(new Date().getTimezoneOffset()));
  req.header.set("x-cos-language-code", i18next.language);

  return await next(req);
};

export function getPromiseClient<T extends DescService>(
  service: T,
  desktopSession = getDesktopSession(),
): Client<T> {
  return createClient(
    service,
    createGrpcWebTransport({
      baseUrl: getAppConfig().VITE_APP_BASE_API_URL ?? "https://api.dev.coscene.cn",
      interceptors: [
        setAuthorizationUnaryInterceptor(desktopSession),
        setLocaleInfoUnaryInterceptor,
      ],
    }),
  );
}

export function replaceNullWithUndefined(obj: unknown): unknown {
  // eslint-disable-next-line no-restricted-syntax
  if (obj == null) {
    return undefined;
  }

  if (Array.isArray(obj)) {
    return obj.map(replaceNullWithUndefined);
  }

  if (typeof obj === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = replaceNullWithUndefined(value);
    }
    return result;
  }

  return obj;
}

// 将任意字符串映射为一颜色
export function stringToColor(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }

  let color = "#";
  for (let i = 0; i < 3; i++) {
    let value = (hash >> (i * 8)) & 0xff;
    value = Math.floor(value * 0.3 + 0.5 * 0xff); // adjust value to get a brightness between 30% and 50%
    color += ("00" + value.toString(16)).slice(-2);
  }
  return color;
}

const SupportedFileExtension = [
  "bag",
  "active",
  "txt",
  "log",
  "png",
  "pgm",
  "ppm",
  "pbm",
  "record",
  "mcap",
  "yaml",
  "yml",
];

export const checkBagFileSupported = (file: File): boolean => {
  // if file.filename.split(".").pop() === file.filename
  // this file does not have an extension, so it is treated as a text file.
  return (
    file.filename.split(".").pop() === file.filename ||
    SupportedFileExtension.includes(file.filename.split(".").pop() ?? "")
  );
};
