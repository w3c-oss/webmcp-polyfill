/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import type { DocumentTools, ToolDefinition } from "./document-tools.js";
import { annotationNames } from "./frames.js";
import { readToolState } from "./tool.js";
import {
  EventHandlerAttribute,
  defineInterface,
  isObject,
  promiseOperation,
  readAbortSignal,
  readDictionary,
  readOriginSequence,
  requireMember,
  toDOMString,
  toPromise,
  toUSVString,
} from "./webidl.js";

/**
 * The ModelContext interface: its event handler attributes, and operations that convert their
 * arguments and leave the steps to the document's DocumentTools.
 *
 * @see https://webmachinelearning.github.io/webmcp/#model-context-container
 */
export class ModelContextPolyfill extends EventTarget implements WebMCP.ModelContext {
  readonly #documentTools: DocumentTools;
  readonly #toolChange = new EventHandlerAttribute<
    NonNullable<WebMCP.ModelContext["ontoolchange"]>
  >(this, "toolchange");
  readonly #toolActivated = new EventHandlerAttribute<
    NonNullable<WebMCP.ModelContext["ontoolactivated"]>
  >(this, "toolactivated");
  readonly #toolCancel = new EventHandlerAttribute<
    NonNullable<WebMCP.ModelContext["ontoolcancel"]>
  >(this, "toolcancel");

  constructor(documentTools: DocumentTools) {
    super();
    this.#documentTools = documentTools;
  }

  get ontoolchange(): WebMCP.ModelContext["ontoolchange"] {
    return this.#toolChange.value;
  }

  set ontoolchange(handler: WebMCP.ModelContext["ontoolchange"]) {
    this.#toolChange.value = handler;
  }

  get ontoolactivated(): WebMCP.ModelContext["ontoolactivated"] {
    return this.#toolActivated.value;
  }

  set ontoolactivated(handler: WebMCP.ModelContext["ontoolactivated"]) {
    this.#toolActivated.value = handler;
  }

  get ontoolcancel(): WebMCP.ModelContext["ontoolcancel"] {
    return this.#toolCancel.value;
  }

  set ontoolcancel(handler: WebMCP.ModelContext["ontoolcancel"]) {
    this.#toolCancel.value = handler;
  }

  // Default parameters preserve Web IDL's required-argument counts in function.length.
  // Each operation reads #documentTools first: an invalid receiver fails before arguments are read.
  registerTool(
    tool: object,
    options: WebMCP.ModelContextRegisterToolOptions = {},
  ): Promise<void> {
    return promiseOperation(() => {
      const documentTools = this.#documentTools;
      const definition = readToolDefinition(tool);
      const settings = readDictionary(options);
      const exposedTo = readOriginSequence(settings.exposedTo);
      const registrationSignal = readAbortSignal(settings.signal);

      return documentTools.registerTool(definition, exposedTo, registrationSignal);
    });
  }

  waitForToolsUntil(promise: unknown): void {
    const documentTools = this.#documentTools;
    // Every value converts to Promise<any>, so only a missing argument fails conversion.
    if (arguments.length < 1) {
      throw new TypeError("waitForToolsUntil() requires a promise");
    }
    const readinessPromise = toPromise(promise);

    documentTools.waitForToolsUntil(readinessPromise);
  }

  getTools(options: WebMCP.ModelContextGetToolOptions = {}): Promise<WebMCP.Tool[]> {
    return promiseOperation(() => {
      const documentTools = this.#documentTools;
      const settings = readDictionary(options);
      const fromOrigins = readOriginSequence(settings.fromOrigins);

      return documentTools.getTools(fromOrigins);
    });
  }

  executeTool(
    tool: WebMCP.Tool,
    inputObject: object = {},
    options: WebMCP.ModelContextExecuteToolOptions = {},
  ): Promise<string> {
    return promiseOperation(() => {
      const documentTools = this.#documentTools;
      const target = readToolState(tool);
      const settings = readDictionary(options);
      const callerSignal = readAbortSignal(settings.signal);

      return documentTools.executeTool(target, inputObject, callerSignal);
    });
  }
}

export const modelContextConstructor = defineInterface(
  "ModelContext",
  ModelContextPolyfill.prototype,
  EventTarget,
);

// Web IDL reads and converts dictionary members in lexicographical order.
function readToolDefinition(value: unknown): ToolDefinition {
  const descriptor = readDictionary(value);
  const annotations = readAnnotations(descriptor.annotations);
  const description = toDOMString(requireMember(descriptor.description, "description"));
  const callback = requireMember(descriptor.execute, "execute");
  if (typeof callback !== "function") {
    throw new TypeError("execute must be a function");
  }
  // SAFETY: callability is checked above; inputs and results are converted at invocation.
  const execute = callback as WebMCP.ToolExecuteCallback<object>;
  const inputSchema = readSchema(descriptor.inputSchema, "inputSchema");
  const name = toDOMString(requireMember(descriptor.name, "name"));
  const outputSchema = readSchema(descriptor.outputSchema, "outputSchema");
  const rawTitle = descriptor.title;
  const title = rawTitle === undefined ? "" : toUSVString(rawTitle);

  return { name, title, description, annotations, inputSchema, outputSchema, execute };
}

function readSchema(value: unknown, member: "inputSchema" | "outputSchema"): object | undefined {
  if (value !== undefined && !isObject(value)) {
    throw new TypeError(`${member} must be an object`);
  }
  return value;
}

function readAnnotations(value: unknown): WebMCP.ToolAnnotations | undefined {
  if (value === undefined) {
    return undefined;
  }
  const dictionary = readDictionary(value);
  const annotations: WebMCP.ToolAnnotations = {};
  for (const name of annotationNames) {
    annotations[name] = Boolean(dictionary[name]);
  }
  return annotations;
}
