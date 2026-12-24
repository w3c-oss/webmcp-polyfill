/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import type { DocumentTools, ToolDefinition } from "./document-tools.js";
import { annotationNames } from "./frames.js";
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
 * The ToolManager interface: its event handler attributes, and operations that convert their
 * arguments and leave the steps to the document's DocumentTools.
 *
 * @see https://webmachinelearning.github.io/webmcp/#tool-manager-interface
 */
export class ToolManagerPolyfill extends EventTarget implements WebMCP.ToolManager {
  readonly #documentTools: DocumentTools;
  readonly #toolActivated = new EventHandlerAttribute<
    NonNullable<WebMCP.ToolManager["ontoolactivated"]>
  >(this, "toolactivated");
  readonly #toolCancel = new EventHandlerAttribute<
    NonNullable<WebMCP.ToolManager["ontoolcancel"]>
  >(this, "toolcancel");

  constructor(documentTools: DocumentTools) {
    super();
    this.#documentTools = documentTools;
  }

  get ontoolactivated(): WebMCP.ToolManager["ontoolactivated"] {
    return this.#toolActivated.value;
  }

  set ontoolactivated(handler: WebMCP.ToolManager["ontoolactivated"]) {
    this.#toolActivated.value = handler;
  }

  get ontoolcancel(): WebMCP.ToolManager["ontoolcancel"] {
    return this.#toolCancel.value;
  }

  set ontoolcancel(handler: WebMCP.ToolManager["ontoolcancel"]) {
    this.#toolCancel.value = handler;
  }

  // Default parameters preserve Web IDL's required-argument counts in function.length.
  // Each operation reads #documentTools first: an invalid receiver fails before arguments are read.
  registerTool(tool: object, options: WebMCP.ToolManagerRegisterToolOptions = {}): Promise<void> {
    return promiseOperation(() => {
      const documentTools = this.#documentTools;
      const definition = readToolDefinition(tool);
      const { exposedTo, registrationSignal } = readRegistrationOptions(options);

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
}

export const toolManagerConstructor = defineInterface(
  "ToolManager",
  ToolManagerPolyfill.prototype,
  EventTarget,
);

// Web IDL reads and converts dictionary members in lexicographical order.
function readToolDefinition(value: unknown): ToolDefinition {
  const descriptor = readDictionary(value);
  const execute = readExecuteCallback(descriptor.execute);
  const name = toDOMString(requireMember(descriptor.name, "name"));
  const {
    title = "",
    description,
    annotations,
    inputSchema,
    outputSchema,
  } = readNaturalLanguageProperties(descriptor.naturalLanguageProperties) ?? {};

  return { name, title, description, annotations, inputSchema, outputSchema, execute };
}

// Exported for the legacy entry, whose registerTool() takes the same options.
export function readRegistrationOptions(value: unknown): {
  exposedTo: string[];
  registrationSignal: AbortSignal | undefined;
} {
  const settings = readDictionary(value);
  const exposedTo = readOriginSequence(settings.exposedTo);
  const registrationSignal = readAbortSignal(settings.signal);

  return { exposedTo, registrationSignal };
}

// Exported for the legacy entry, whose flat tool dictionary has the same member.
export function readExecuteCallback(value: unknown): WebMCP.ToolExecuteCallback<object> {
  const callback = requireMember(value, "execute");
  if (typeof callback !== "function") {
    throw new TypeError("execute must be a function");
  }
  // SAFETY: callability is checked above; inputs and results are converted at invocation.
  return callback as WebMCP.ToolExecuteCallback<object>;
}

function readNaturalLanguageProperties(value: unknown) {
  if (value === undefined) {
    return undefined;
  }
  const dictionary = readDictionary(value);
  const annotations = readAnnotations(dictionary.annotations);
  const description = toDOMString(
    requireMember(dictionary.description, "naturalLanguageProperties.description"),
  );
  const inputSchema = readSchema(dictionary.inputSchema, "naturalLanguageProperties.inputSchema");
  const outputSchema = readSchema(
    dictionary.outputSchema,
    "naturalLanguageProperties.outputSchema",
  );
  const rawTitle = dictionary.title;
  const title = rawTitle === undefined ? undefined : toUSVString(rawTitle);

  return { title, description, annotations, inputSchema, outputSchema };
}

function readSchema(value: unknown, member: string): object {
  const schema = requireMember(value, member);
  if (!isObject(schema)) {
    throw new TypeError(`${member} must be an object`);
  }
  return schema;
}

// Exported for the legacy entry, whose flat tool dictionary has the same member.
export function readAnnotations(value: unknown): WebMCP.ToolAnnotations | undefined {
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
