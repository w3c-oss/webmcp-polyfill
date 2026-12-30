/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

// TODO(https://github.com/w3c-oss/webmcp-polyfill/issues/29): Remove this entry once pages register
// tools on `window.toolManager`. No other module depends on it.

import { installWebMCP, type WebMCP } from "./index.js";
import { NativeDOMException, isObject, readDictionary } from "./webidl.js";
export type { WebMCP } from "./index.js";

installWebMCP();

/**
 * The two members of the earlier drafts' ModelContext that register tools. `webmcp-types` still
 * declares the whole interface as the type of `document.modelContext`.
 */
type LegacyModelContext = Pick<WebMCP.ModelContext, "registerTool" | "waitForToolsUntil">;

// The parameters give each method the length it had: the options were optional.
const modelContext: LegacyModelContext = {
  async registerTool(tool: object, options: object = {}): Promise<void> {
    await window.toolManager!.registerTool(toToolManagerTool(tool, options));
  },

  // Forwarding the arguments keeps a missing one missing, which throws.
  waitForToolsUntil(_promise: Promise<unknown>): void {
    Reflect.apply(window.toolManager!.waitForToolsUntil, window.toolManager, arguments);
  },
};

// For a document that a script created, such as createHTMLDocument()'s. It shares the prototype,
// is never active, and so registers nothing, as in release 0.2.2.
const inactiveModelContext: LegacyModelContext = {
  async registerTool(): Promise<void> {
    throw new NativeDOMException("The document is not active", "InvalidStateError");
  },
  waitForToolsUntil(): void {
    throw new NativeDOMException("The document is not active", "InvalidStateError");
  },
};

// A browser's own document.modelContext stays. Without a tool manager, as outside a secure browser
// context, there is nothing to register on. The prototype, unlike the document, is still there
// after the initial about:blank document is navigated.
if (Object.hasOwn(globalThis, "toolManager") && !("modelContext" in document)) {
  Object.defineProperty(Document.prototype, "modelContext", {
    configurable: true,
    enumerable: true,
    get(this: Document): LegacyModelContext {
      return this === document ? modelContext : inactiveModelContext;
    },
  });
}

// Earlier drafts had the natural language properties beside the name, optional schemas whose type
// was optional too, and a second argument for the options. The defaults claim nothing new: a tool's
// input is always an object, and {} allows any output.
function toToolManagerTool(tool: object, options: object): WebMCP.ToolManagerTool {
  const {
    annotations,
    description,
    execute,
    inputSchema = {},
    name,
    outputSchema = {},
    title,
  } = readDictionary(tool);
  const { exposedTo, signal } = readDictionary(options);

  // SAFETY: the tool manager converts every member, and reads undefined as absent.
  return {
    name,
    naturalLanguageProperties: {
      title,
      description,
      inputSchema: withObjectType(inputSchema),
      outputSchema,
      annotations: annotations === undefined ? undefined : toEnumHints(annotations),
    },
    execute,
    exposedToOrigins: exposedTo,
    signal,
  } as WebMCP.ToolManagerTool;
}

// Chromium registered the JSON of the author's schema, so the type goes into what the schema
// serializes to, which can come from its toJSON().
function withObjectType(schema: unknown): unknown {
  if (!isObject(schema)) {
    return schema;
  }
  const serialized: unknown = JSON.parse(JSON.stringify(schema) ?? "null");
  return isObject(serialized) && !Array.isArray(serialized)
    ? { type: "object", ...serialized }
    : serialized;
}

// The boolean hints defaulted to false, so false may only mean that the author said nothing. It
// becomes "unknown". Of two contradictory effects, the one that asks for more care wins.
function toEnumHints(annotations: unknown): WebMCP.ToolAnnotations {
  const hints = readDictionary(annotations);
  const effectWithoutConsequence = hints.readOnlyHint ? "none" : "unknown";
  return {
    effectHint: hints.consequentialHint ? "consequential" : effectWithoutConsequence,
    outputTrustHint: hints.untrustedContentHint ? "untrusted" : "unknown",
    audienceHint: hints.debugging ? "developer" : "unknown",
  };
}
