// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import type { CustomFieldValue } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/common/custom_field_pb";
import { TextValueSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/common/custom_field_pb";
import { FilledInput } from "@mui/material";
import { useRef, useState } from "react";

export function CustomFieldStringEditor({
  error,
  onChange,
  customFieldValue,
  disabled,
}: {
  error?: boolean;
  onChange: (value: CustomFieldValue) => void;
  customFieldValue: CustomFieldValue;
  disabled?: boolean;
}): React.ReactNode {
  const value = customFieldValue.value.case === "text" ? customFieldValue.value.value.value : "";
  // The IME owns this draft during composition. A ref also handles compositionend and the
  // final input arriving in the same render, including a return to the original value.
  const composing = useRef(false);
  const [composition, setComposition] = useState<string>();

  const commit = (text: string) => {
    onChange({
      ...customFieldValue,
      value: text
        ? { case: "text", value: create(TextValueSchema, { value: text }) }
        : { case: undefined },
    });
  };

  return (
    <FilledInput
      size="small"
      value={composition ?? value}
      error={error}
      disabled={disabled}
      placeholder={customFieldValue.property?.description}
      slotProps={{
        input: {
          onCompositionStart: (event) => {
            composing.current = true;
            setComposition(event.currentTarget.value);
          },
          onCompositionEnd: (event) => {
            composing.current = false;
            setComposition(undefined);
            if (event.currentTarget.value !== value) {
              commit(event.currentTarget.value);
            }
          },
        },
      }}
      onChange={(event) => {
        if (composing.current || (event.nativeEvent as InputEvent).isComposing) {
          setComposition(event.target.value);
        } else {
          commit(event.target.value);
        }
      }}
    />
  );
}
