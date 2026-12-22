/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import posthog from "posthog-js";

import { AppEvent } from "@foxglove/studio-base/services/IAnalytics";

import { initializePostHog } from "./initializePostHog";

const config = {
  VITE_APP_PROJECT_ENV: "saas",
  RELEASE_TAG: "test-release",
  POSTHOG: { token: "phc_honeybee_test", api_host: "https://posthog.example.test" },
};

describe("initializePostHog", () => {
  afterEach(() => {
    jest.useRealTimers();
    localStorage.clear();
  });

  it.each([
    { VITE_APP_PROJECT_ENV: "aws" },
    { VITE_APP_PROJECT_ENV: "gcp" },
    { POSTHOG: undefined },
    { POSTHOG: { ...config.POSTHOG, token: "" } },
    { POSTHOG: { ...config.POSTHOG, api_host: "" } },
  ])("skips initialization and registration for %j", (overrides) => {
    const init = jest.spyOn(posthog, "init");
    const register = jest.spyOn(posthog, "register");
    const registerOnce = jest.spyOn(posthog, "register_once");

    initializePostHog({ ...config, ...overrides });

    expect(init).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(registerOnce).not.toHaveBeenCalled();
  });

  it("uses only event ingestion even when previous visits enabled remote extensions", () => {
    jest.useFakeTimers();
    // Keep the real SDK and intercept its jsdom transport before it sends any data.
    const open = jest.spyOn(XMLHttpRequest.prototype, "open");
    const send = jest.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
    const init = jest.spyOn(posthog, "init");
    localStorage.setItem(
      `ph_${config.POSTHOG.token}_posthog`,
      JSON.stringify({
        $web_vitals_enabled_server_side: true,
        $dead_clicks_enabled_server_side: true,
        release: "old-release",
      })!,
    );

    initializePostHog(config);
    initializePostHog(config);
    const captured = jest.fn();
    const unsubscribe = posthog.on("eventCaptured", captured);
    document.dispatchEvent(new Event("DOMContentLoaded"));
    posthog.identify("test-user");
    const event = posthog.capture(
      AppEvent.PLAYBACK_PERFORMANCE,
      { status: "settled", duration_ms: 42, topic: "/private/topic" },
      { send_instantly: true },
    );
    jest.advanceTimersByTime(6_000);
    unsubscribe();

    expect(captured).toHaveBeenCalledWith(expect.objectContaining({ event: "$pageview" }));
    expect(captured).toHaveBeenCalledWith(expect.objectContaining({ event: "$identify" }));
    expect(event?.properties).toMatchObject({
      distinct_id: "test-user",
      platform: "honeybee",
      environment: "saas",
      release: "test-release",
      status: "settled",
      duration_ms: 42,
    });
    expect(event?.properties).not.toHaveProperty("$current_url");
    expect(event?.properties).not.toHaveProperty("topic");

    posthog.reset();
    initializePostHog(config);
    jest.advanceTimersByTime(6_000);
    expect(init).toHaveBeenCalledTimes(1);
    expect(posthog.get_property("platform")).toBe("honeybee");
    expect(posthog.get_property("release")).toBe(config.RELEASE_TAG);
    expect(document.querySelectorAll("script[src]")).toHaveLength(0);
    expect(open).toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(open.mock.calls.length);
    for (const [method, url] of open.mock.calls) {
      const request = new URL(url);
      expect(method).toBe("POST");
      expect(request.origin).toBe(config.POSTHOG.api_host);
      expect(request.pathname).toMatch(/^\/(?:i\/v0\/)?e\/?$/);
    }
  });
});
