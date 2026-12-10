/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { fireEvent, render, screen } from "@testing-library/react";

import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";

import AnnotationDeduplicatedAutocomplete from "./AnnotationDeduplicatedAutocomplete";
import { Autocomplete } from "./Autocomplete";

function renderWithTheme(ui: React.ReactElement): ReturnType<typeof render> {
  return render(<ThemeProvider isDark={false}>{ui}</ThemeProvider>);
}

describe("Autocomplete", () => {
  it("opens the virtualized dropdown on focus and selects an option on click without MenuListContext errors", () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const onSelect = jest.fn();

    try {
      renderWithTheme(
        <Autocomplete
          items={["/cam_head/compressed_image", "/imu/data", "/joint_states"]}
          onSelect={onSelect}
        />,
      );

      const input = screen.getByRole("combobox");
      fireEvent.focus(input);

      const options = screen.getAllByTestId("autocomplete-item");
      expect(options).toHaveLength(3);
      expect(options.map((item) => item.textContent)).toEqual([
        "/cam_head/compressed_image",
        "/imu/data",
        "/joint_states",
      ]);
      expect(options[0]?.getAttribute("role")).toBe("option");

      fireEvent.click(options[1]!);

      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith(
        "/imu/data",
        expect.objectContaining({
          focus: expect.any(Function),
          blur: expect.any(Function),
          setSelectionRange: expect.any(Function),
        }),
      );
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("filters options, highlights matches, and supports keyboard selection", () => {
    const onSelect = jest.fn();

    renderWithTheme(
      <Autocomplete
        items={["/cam_head/compressed_image", "/imu/data", "/joint_states"]}
        onSelect={onSelect}
      />,
    );

    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "joint" } });

    const options = screen.getAllByTestId("autocomplete-item");
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toBe("/joint_states");
    expect(options[0]?.querySelector("mark")).not.toBeNull();

    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("/joint_states", expect.any(Object));
  });
});

describe("AnnotationDeduplicatedAutocomplete", () => {
  it("opens the virtualized dropdown on focus and selects an option on click without MenuListContext errors", () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const onSelect = jest.fn();

    try {
      renderWithTheme(
        <AnnotationDeduplicatedAutocomplete
          items={["/cam_head/compressed_image", "/imu/data"]}
          onSelect={onSelect}
        />,
      );

      const input = screen.getByRole("combobox");
      fireEvent.focus(input);

      const options = screen.getAllByTestId("autocomplete-item");
      expect(options).toHaveLength(2);
      expect(options.map((item) => item.textContent)).toEqual([
        "/cam_head/compressed_image",
        "/imu/data",
      ]);

      fireEvent.click(options[0]!);

      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith(
        "/cam_head/compressed_image",
        expect.objectContaining({
          focus: expect.any(Function),
          blur: expect.any(Function),
          setSelectionRange: expect.any(Function),
        }),
      );
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
