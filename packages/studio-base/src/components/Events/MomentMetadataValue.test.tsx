/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { render } from "@testing-library/react";

import { HighlightedText } from "@foxglove/studio-base/components/HighlightedText";
import { WorkspaceSlotsProvider } from "@foxglove/studio-base/context/WorkspaceSlots";

import { MomentMetadataValue } from "./MomentMetadataValue";

function html(node: React.ReactNode): string {
  const { container, unmount } = render(<WorkspaceSlotsProvider>{node}</WorkspaceSlotsProvider>);
  const markup = container.innerHTML;
  unmount();
  return markup;
}

// With no feature rendering the value, the markup is what each caller rendered before.
describe("MomentMetadataValue without a value renderer", () => {
  it("is plain text without a highlight, as in moment details", () => {
    expect(html(<MomentMetadataValue value="https://example.com/a b" />)).toBe(
      "https://example.com/a b",
    );
  });

  it.each(["", "ar", "zz"])("is the list's HighlightedText for the filter %j", (highlight) => {
    expect(html(<MomentMetadataValue value="foo bar" highlight={highlight} />)).toBe(
      html(<HighlightedText text="foo bar" highlight={highlight} />),
    );
  });
});
