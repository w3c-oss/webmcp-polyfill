/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import { DocumentTools } from "./document-tools.js";
import { toolExecutionErrorConstructor } from "./tool-execution-error.js";
import { toolManagerConstructor } from "./tool-manager.js";
import { toolSourceConstructor } from "./tool-source.js";
import { toolConstructor } from "./tool.js";
export type { WebMCP } from "webmcp-types";

/**
 * Install WebMCP in the current window.
 *
 * Defines `window.toolManager`, for registering tools, and `ToolSource`, for tracking the tools of
 * a window as `Tool` objects to execute. Does nothing outside a secure browser context, or when
 * the browser already has `window.toolManager` or `ToolSource`. That includes a partial native
 * implementation. Call before registering tools in each frame; repeated calls preserve existing
 * registrations.
 *
 * Installing joins tool tracking between windows: the window listens for the polyfill's messages
 * and announces itself to the other frames of its tree and to its opener.
 *
 * @throws {TypeError} If the window prevents installation.
 * @example
 * import { installWebMCP } from "@w3c/webmcp-polyfill";
 * installWebMCP();
 *
 * @see https://webmachinelearning.github.io/webmcp/#window-extension
 * @see https://github.com/w3c-oss/webmcp-polyfill/blob/main/TESTING.md
 */
export function installWebMCP(): void {
  if (typeof document === "undefined" || !globalThis.isSecureContext) {
    return;
  }
  // `in` would also find an element with one of these names.
  if (Object.hasOwn(globalThis, "toolManager") || Object.hasOwn(globalThis, "ToolSource")) {
    return;
  }

  const interfaceObjects = {
    Tool: toolConstructor,
    ToolExecutionError: toolExecutionErrorConstructor,
    ToolManager: toolManagerConstructor,
    ToolSource: toolSourceConstructor,
  };
  const canDefineGlobal = (name: string): boolean => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    return descriptor ? descriptor.configurable === true : Object.isExtensible(globalThis);
  };
  if (![...Object.keys(interfaceObjects), "toolManager"].every(canDefineGlobal)) {
    throw new TypeError("Cannot install WebMCP on this realm");
  }

  for (const [name, value] of Object.entries(interfaceObjects)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }

  // Web IDL defines the attributes of a [Global] interface on the object itself.
  const getWindowDocument = Object.getOwnPropertyDescriptor(globalThis, "document")!.get!;
  // A method is non-constructible.
  const { getToolManager } = {
    getToolManager(this: Window | null | undefined): WebMCP.ToolManager | undefined {
      // Read on each call: this realm's Window gets a new document when its initial about:blank
      // document is navigated, and keeps its document after it is detached.
      const ownDocument = document;
      // Web IDL reads a null or undefined receiver as the realm's global object. The native
      // `document` getter supplies the Window brand check.
      if (this == null || getWindowDocument.call(this) === ownDocument) {
        return DocumentTools.of(ownDocument).toolManager;
      }
      // Another window's ToolManager belongs to its own realm, which has one only if it also
      // installed the polyfill. A page can define this getter on that window; calling it again
      // would recurse.
      const windowGetter = Object.getOwnPropertyDescriptor(this, "toolManager")?.get;
      return windowGetter === getToolManager ? undefined : windowGetter?.call(this);
    },
  };
  Object.defineProperty(getToolManager, "name", { value: "get toolManager" });
  Object.defineProperty(globalThis, "toolManager", {
    configurable: true,
    enumerable: true,
    get: getToolManager,
  });

  // A window answers the documents that track it even before its first local API call.
  DocumentTools.of(document);
}
