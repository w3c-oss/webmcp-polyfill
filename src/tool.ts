/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import type { DocumentTools } from "./document-tools.js";
import { activeWindow, type SourceTools } from "./frames.js";
import type { ToolMetadata } from "./messages.js";
import {
  defineInterface,
  isObject,
  promiseOperation,
  readAbortSignal,
  readDictionary,
} from "./webidl.js";

/** A Tool's associated members. The source and its document are held weakly where they can be. */
export interface ToolState {
  /** The registration's tool id. No interface exposes it; documents send it to each other. */
  id: string;
  /** Identifies the registering document, so a navigated window is not mistaken for it. */
  documentId: string;
  name: string;
  title: string;
  description: string;
  inputSchema: object | null;
  outputSchema: object | null;
  annotations: WebMCP.ToolAnnotations | null;
  /** The serialized origin of the registering document. */
  origin: string;
  source: SourceReference;
  /** The registering document, when this document can read it; cross-origin ones cannot be read. */
  sourceDocument: WeakRef<Document> | undefined;
}

/** A reference that WeakRef satisfies; see referToSource() for when it is strong instead. */
interface SourceReference {
  deref(): Window | undefined;
}

/**
 * A tool that has been registered and exposed to a document for execution.
 *
 * @see https://webmachinelearning.github.io/webmcp/#tool-interface
 */
class ToolPolyfill implements WebMCP.Tool {
  readonly #state: ToolState;
  // The document whose ToolSource listed this Tool, which is the document it executes for.
  readonly #documentTools: DocumentTools;

  constructor(state: ToolState, documentTools: DocumentTools) {
    this.#state = state;
    this.#documentTools = documentTools;
  }

  get name(): string {
    return this.#state.name;
  }

  get title(): string {
    return this.#state.title;
  }

  get description(): string {
    return this.#state.description;
  }

  get inputSchema(): object | null {
    return this.#state.inputSchema;
  }

  get outputSchema(): object | null {
    return this.#state.outputSchema;
  }

  get source(): WindowProxy | null {
    return activeSource(this.#state) ?? null;
  }

  get origin(): string {
    return this.#state.origin;
  }

  get annotations(): WebMCP.ToolAnnotations | null {
    return this.#state.annotations;
  }

  // Default parameters preserve Web IDL's required-argument counts in function.length.
  // #documentTools is read first, so an invalid receiver fails before arguments are read. Web IDL
  // converts inputObject, then options, before the first step.
  execute(inputObject: object = {}, options: WebMCP.ToolExecuteOptions = {}): Promise<unknown> {
    return promiseOperation(() => {
      const documentTools = this.#documentTools;
      if (!isObject(inputObject)) {
        throw new TypeError("inputObject must be an object");
      }
      const settings = readDictionary(options);
      const callerSignal = readAbortSignal(settings.signal);

      return documentTools.executeTool(this.#state, inputObject, callerSignal);
    });
  }
}

/**
 * Creates a Tool in this realm for one of the tools that a document exposes to this one.
 * Each call creates a new object, even for the same registration.
 */
export function createTool(
  { documentId, origin, source, sourceDocument }: SourceTools,
  { id, name, properties }: ToolMetadata,
  documentTools: DocumentTools,
): WebMCP.Tool {
  const state: ToolState = {
    id,
    documentId,
    name,
    title: properties?.title ?? "",
    description: properties?.description ?? "",
    inputSchema: properties ? JSON.parse(properties.inputSchema) : null,
    outputSchema: properties ? JSON.parse(properties.outputSchema) : null,
    // Each Tool gets its own annotations object.
    annotations: properties?.annotations ? { ...properties.annotations } : null,
    origin,
    source: referToSource(source),
    sourceDocument: sourceDocument && new WeakRef(sourceDocument),
  };
  return new ToolPolyfill(state, documentTools);
}

/**
 * The registering document's window, or undefined if that document is gone or no longer active.
 *
 * Only a document this one can read is checked. For a cross-origin one, the window is returned
 * until it closes, even after it navigates.
 */
export function activeSource(state: ToolState): Window | undefined {
  const view = state.source.deref();
  if (!view || view.closed) {
    return undefined;
  }
  if (!state.sourceDocument) {
    return view;
  }
  const sourceDocument = state.sourceDocument.deref();
  return sourceDocument && activeWindow(sourceDocument) === view ? view : undefined;
}

export const toolConstructor = defineInterface("Tool", ToolPolyfill.prototype);

// The draft holds the source weakly. Firefox refuses a WeakRef to a cross-origin WindowProxy
// ("Permission denied to access object"), so that one is held strongly. A WindowProxy follows its
// browsing context's active Window, so it does not keep a navigated-away document alive.
function referToSource(source: Window): SourceReference {
  try {
    return new WeakRef(source);
  } catch {
    return { deref: () => source };
  }
}
