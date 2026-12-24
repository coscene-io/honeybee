// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/**
 * `when` conditions of key bindings: context key names combined with `!`, `&&`, `||` and
 * parentheses, e.g. `segmentation.brush && (segmentation.canvas || focus.body)`. A key that no
 * provider knows is false. There are no comparisons and no values: a condition is only ever
 * about which context is active, never about what a command will do.
 */
export type ContextLookup = (key: string) => boolean;

export type WhenExpression = {
  readonly source: string;
  /** The context keys the condition reads; more keys is more specific. */
  readonly keys: readonly string[];
  /** Keys the condition requires (`k`) or excludes (`!k`) in every case, from its top-level `&&`. */
  readonly required: ReadonlyMap<string, boolean>;
  readonly evaluate: (lookup: ContextLookup) => boolean;
};

type Node =
  | { type: "key"; name: string }
  | { type: "not"; operand: Node }
  | { type: "and" | "or"; left: Node; right: Node };

const TOKEN = /\s*(\(|\)|!|&&|\|\||[A-Za-z_][\w.]*)/y;

function tokenize(source: string): string[] {
  const tokens: string[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < source.length) {
    if (/^\s*$/.test(source.slice(TOKEN.lastIndex))) {
      break;
    }
    const start = TOKEN.lastIndex;
    const match = TOKEN.exec(source);
    if (!match) {
      throw new Error(`Invalid when condition "${source}" at ${start}`);
    }
    tokens.push(match[1]!);
  }
  return tokens;
}

function parse(source: string): Node {
  const tokens = tokenize(source);
  let index = 0;
  const peek = () => tokens[index];
  const next = () => tokens[index++];

  const primary = (): Node => {
    const token = next();
    if (token === "!") {
      return { type: "not", operand: primary() };
    }
    if (token === "(") {
      const inner = or();
      if (next() !== ")") {
        throw new Error(`Unbalanced parentheses in when condition "${source}"`);
      }
      return inner;
    }
    if (token == undefined || token === ")" || token === "&&" || token === "||") {
      throw new Error(`Unexpected "${token ?? "end"}" in when condition "${source}"`);
    }
    return { type: "key", name: token };
  };
  const and = (): Node => {
    let left = primary();
    while (peek() === "&&") {
      next();
      left = { type: "and", left, right: primary() };
    }
    return left;
  };
  const or = (): Node => {
    let left = and();
    while (peek() === "||") {
      next();
      left = { type: "or", left, right: and() };
    }
    return left;
  };

  const tree = or();
  if (index !== tokens.length) {
    throw new Error(`Unexpected "${tokens[index]}" in when condition "${source}"`);
  }
  return tree;
}

function evaluateNode(node: Node, lookup: ContextLookup): boolean {
  switch (node.type) {
    case "key":
      return node.name === "true" || lookup(node.name);
    case "not":
      return !evaluateNode(node.operand, lookup);
    case "and":
      return evaluateNode(node.left, lookup) && evaluateNode(node.right, lookup);
    case "or":
      return evaluateNode(node.left, lookup) || evaluateNode(node.right, lookup);
  }
}

function keysOf(node: Node, into: Set<string>): Set<string> {
  switch (node.type) {
    case "key":
      if (node.name !== "true") {
        into.add(node.name);
      }
      break;
    case "not":
      keysOf(node.operand, into);
      break;
    default:
      keysOf(node.left, into);
      keysOf(node.right, into);
  }
  return into;
}

function requiredOf(node: Node, into: Map<string, boolean>): Map<string, boolean> {
  if (node.type === "and") {
    requiredOf(node.left, into);
    requiredOf(node.right, into);
  } else if (node.type === "key" && node.name !== "true") {
    into.set(node.name, true);
  } else if (node.type === "not" && node.operand.type === "key") {
    into.set(node.operand.name, false);
  }
  return into;
}

/** False when no context can satisfy both conditions; true when they may hold together. */
export function mayOverlap(a: WhenExpression, b: WhenExpression): boolean {
  for (const [key, value] of a.required) {
    if (b.required.get(key) === !value) {
      return false;
    }
  }
  return true;
}

const compiled = new Map<string, WhenExpression>();

/** Parses a condition once; throws on a malformed one, which is a programming error. */
export function compileWhen(source: string | undefined): WhenExpression {
  const trimmed = source?.trim() ?? "";
  const text = trimmed === "" ? "true" : trimmed;
  const cached = compiled.get(text);
  if (cached) {
    return cached;
  }
  const tree = parse(text);
  const expression: WhenExpression = {
    source: text,
    keys: [...keysOf(tree, new Set())],
    required: requiredOf(tree, new Map()),
    evaluate: (lookup) => evaluateNode(tree, lookup),
  };
  compiled.set(text, expression);
  return expression;
}

/** `a && b` of two conditions; either may be empty. */
export function andWhen(...conditions: (string | undefined)[]): string {
  const parts = conditions.map((condition) => condition?.trim()).filter(Boolean);
  return parts.length <= 1 ? (parts[0] ?? "") : parts.map((part) => `(${part})`).join(" && ");
}
