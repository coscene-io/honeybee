// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import fs from "fs";
import path from "path";
import ts from "typescript";

const SRC = path.join(__dirname, "..", "..");
const FEATURE = path.join(SRC, "segmentation");

/**
 * Shared code may load the feature only through these gates, which are what runs with the rollout
 * flag off. Everything else it imports from the feature is types; the editor's code (mask layer,
 * codec, projection, copy) reaches the Image panel through the bridge, from lazy chunks.
 */
const ALLOWED_VALUE_IMPORTS: Record<string, readonly string[]> = {
  "Workspace.tsx": ["components/SegmentationWorkspaceExtension"],
  "panels/ThreeDeeRender/index.tsx": [
    "fastImageMaskSetting",
    "featureFlag",
    "segmentationHostContext",
  ],
};

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return file === FEATURE || ["test", "testing"].includes(entry.name) ? [] : sourceFiles(file);
    }
    return /\.tsx?$/.test(entry.name) && !/\.(test|stories)\.tsx?$/.test(entry.name) ? [file] : [];
  });
}

/** The feature module an import specifier names, relative to segmentation/, if it is one. */
function featureModule(file: string, specifier: string): string | undefined {
  const resolved = specifier.startsWith("@foxglove/studio-base/")
    ? path.join(SRC, specifier.slice("@foxglove/studio-base/".length))
    : specifier.startsWith(".")
      ? path.resolve(path.dirname(file), specifier)
      : undefined;
  return resolved?.startsWith(FEATURE + path.sep) === true
    ? path.relative(FEATURE, resolved)
    : undefined;
}

function valueImportsOfFeature(file: string): string[] {
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  const found: string[] = [];
  for (const statement of source.statements) {
    const declaration =
      ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)
        ? statement
        : undefined;
    if (
      declaration?.moduleSpecifier == undefined ||
      !ts.isStringLiteral(declaration.moduleSpecifier)
    ) {
      continue;
    }
    const target = featureModule(file, declaration.moduleSpecifier.text);
    const typeOnly = ts.isImportDeclaration(declaration)
      ? declaration.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
      : declaration.isTypeOnly;
    if (target != undefined && !typeOnly) {
      found.push(target);
    }
  }
  return found;
}

describe("segmentation import boundary", () => {
  it("lets shared code load the feature only through its gates; the rest is `import type`", () => {
    const files = sourceFiles(SRC);
    expect(files).toContain(
      path.join(SRC, "panels/ThreeDeeRender/renderables/ImageMode/ImageMode.ts"),
    );
    const found: Record<string, string[]> = {};
    for (const file of files) {
      const imports = valueImportsOfFeature(file);
      if (imports.length > 0) {
        found[path.relative(SRC, file)] = imports;
      }
    }
    expect(found).toEqual(ALLOWED_VALUE_IMPORTS);
  });
});
