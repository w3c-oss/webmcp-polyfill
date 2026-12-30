/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import { readDictionary, toEnumeration } from "./webidl.js";

/** ToolAnnotations after conversion, when every hint has a value. */
export type ToolAnnotationHints = Required<WebMCP.ToolAnnotations>;

const annotationHints: {
  readonly [Hint in keyof ToolAnnotationHints]: readonly ToolAnnotationHints[Hint][];
} = {
  audienceHint: ["unknown", "user", "developer"],
  effectHint: ["unknown", "none", "modifies", "consequential"],
  outputTrustHint: ["unknown", "trusted", "untrusted"],
};

/** Converts a ToolAnnotations dictionary, from an author or from another frame's tool list. */
export function readAnnotations(value: unknown): ToolAnnotationHints | undefined {
  if (value === undefined) {
    return undefined;
  }
  const dictionary = readDictionary(value);
  const readHint = <Hint extends keyof ToolAnnotationHints>(
    name: Hint,
  ): ToolAnnotationHints[Hint] => {
    const hint = dictionary[name];
    return toEnumeration(
      hint === undefined ? "unknown" : hint,
      annotationHints[name],
      `annotations.${name}`,
    );
  };
  // Web IDL reads and converts dictionary members in lexicographical order.
  return {
    audienceHint: readHint("audienceHint"),
    effectHint: readHint("effectHint"),
    outputTrustHint: readHint("outputTrustHint"),
  };
}
