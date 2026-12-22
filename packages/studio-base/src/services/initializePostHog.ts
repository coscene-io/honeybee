// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import posthog from "posthog-js";

import { sanitizePrivacySafeCaptureResult } from "@foxglove/studio-base/services/playbackPerformanceTelemetry";
import type { getAppConfig } from "@foxglove/studio-base/util/appConfig";
import isDesktopApp from "@foxglove/studio-base/util/isDesktopApp";

// Match mono's POSTHOG_SELF_HOSTED_COMPATIBILITY_CONFIG. Our self-hosted service
// accepts events but cannot serve this SDK's flags API or versioned extensions.
const SELF_HOSTED_COMPATIBILITY_CONFIG = {
  advanced_disable_flags: true,
  capture_dead_clicks: false,
  capture_exceptions: false,
  capture_heatmaps: false,
  capture_performance: false,
  disable_conversations: true,
  disable_external_dependency_loading: true,
  disable_product_tours: true,
  disable_session_recording: true,
  disable_surveys: true,
  disable_web_experiments: true,
} as const;

export function initializePostHog(appConfig: ReturnType<typeof getAppConfig>): void {
  const { VITE_APP_PROJECT_ENV: environment, POSTHOG: config } = appConfig;
  if (environment === "aws" || environment === "gcp" || !config?.token || !config.api_host) {
    return;
  }

  // The singleton has an empty token until init. SharedRoot can render more than once.
  if (!posthog.config.token) {
    posthog.init(config.token, {
      ...SELF_HOSTED_COMPATIBILITY_CONFIG,
      api_host: config.api_host,
      defaults: "unset",
      autocapture: true,
      capture_pageview: true,
      capture_pageleave: "if_capture_pageview",
      persistence: "localStorage+cookie",
      session_recording: { streamNetworkBody: false, captureJsonLd: false },
      person_profiles: "always",
      before_send: sanitizePrivacySafeCaptureResult,
    });
  }

  // reset() clears registered properties while keeping the SDK initialized.
  posthog.register_once({ platform: isDesktopApp() ? "coStudio" : "honeybee", environment });
  // Refresh the persisted release across upgrades.
  posthog.register({ release: appConfig.RELEASE_TAG });
}
