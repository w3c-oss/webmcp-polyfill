/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import { DocumentTools } from "./document-tools.js";
import { ToolActivatedEvent, ToolCancelEvent } from "./events.js";
import { modelContextConstructor } from "./model-context.js";
import { toolManagerConstructor } from "./tool-manager.js";
import { toolConstructor } from "./tool.js";
export type { WebMCP } from "webmcp-types";

/**
 * Install WebMCP in the current window.
 *
 * Defines `window.toolManager`, for registering tools, and `document.modelContext`, for
 * discovering them as `Tool` objects to execute. Does nothing outside a secure browser context,
 * or when `document.modelContext` already exists. That includes a partial native implementation,
 * and one that predates `window.toolManager` and registers tools on `document.modelContext`.
 * Call before registering tools in each frame; repeated calls preserve existing contexts and
 * registrations.
 *
 * Installing joins cross-frame discovery: the window listens for the polyfill's messages and
 * announces itself to the other frames of its tree.
 *
 * @throws {TypeError} If the window or Document prototype prevents installation.
 * @example
 * import { installWebMCP } from "@w3c/webmcp-polyfill";
 * installWebMCP();
 *
 * @see https://webmachinelearning.github.io/webmcp/#document-extension
 * @see https://github.com/w3c-oss/webmcp-polyfill/blob/main/TESTING.md
 */
export function installWebMCP(): void {
  if (typeof document === "undefined" || !globalThis.isSecureContext) {
    return;
  }
  if ("modelContext" in document) {
    return;
  }

  const documentPrototype = Document.prototype;
  const getDefaultView = Object.getOwnPropertyDescriptor(documentPrototype, "defaultView")!.get!;
  const interfaceObjects = {
    ModelContext: modelContextConstructor,
    Tool: toolConstructor,
    ToolManager: toolManagerConstructor,
    ToolActivatedEvent,
    ToolCancelEvent,
  };
  const canDefineGlobal = (name: string): boolean => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    return descriptor ? descriptor.configurable === true : Object.isExtensible(globalThis);
  };
  if (
    !Object.isExtensible(documentPrototype) ||
    ![...Object.keys(interfaceObjects), "toolManager"].every(canDefineGlobal)
  ) {
    throw new TypeError("Cannot install WebMCP on this realm");
  }

  for (const [name, value] of Object.entries(interfaceObjects)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }

  // A method is non-constructible; defaultView supplies the native Document brand check.
  const { getModelContext } = {
    getModelContext(this: Document): WebMCP.ModelContext {
      getDefaultView.call(this);
      return DocumentTools.of(this).modelContext;
    },
  };
  Object.defineProperty(getModelContext, "name", { value: "get modelContext" });
  Object.defineProperty(documentPrototype, "modelContext", {
    configurable: true,
    enumerable: true,
    get: getModelContext,
  });

  // Web IDL defines the attributes of a [Global] interface on the object itself.
  const getWindowDocument = Object.getOwnPropertyDescriptor(globalThis, "document")!.get!;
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

  // Frames must answer discovery even before their first local API call.
  void document.modelContext;
}
