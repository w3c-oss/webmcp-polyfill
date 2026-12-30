/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import type { DocumentTools, ToolDefinition, ToolProperties } from "./document-tools.js";
import { readAnnotations } from "./messages.js";
import {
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
 * The ToolManager interface: operations that convert their arguments and leave the steps to the
 * document's DocumentTools.
 *
 * @see https://webmachinelearning.github.io/webmcp/#tool-manager-interface
 */
export class ToolManagerPolyfill implements WebMCP.ToolManager {
  readonly #documentTools: DocumentTools;

  constructor(documentTools: DocumentTools) {
    this.#documentTools = documentTools;
  }

  // Each operation reads #documentTools first: an invalid receiver fails before arguments are read.
  // Earlier drafts had a second argument for the signal and the origins; it is ignored.
  registerTool(tool: object): Promise<void> {
    return promiseOperation(() => this.#documentTools.registerTool(readToolDefinition(tool)));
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

export const toolManagerConstructor = defineInterface("ToolManager", ToolManagerPolyfill.prototype);

// Web IDL reads and converts dictionary members in lexicographical order.
function readToolDefinition(value: unknown): ToolDefinition {
  const descriptor = readDictionary(value);
  const composedUnderAncestorOrigins = readOriginSequence(descriptor.composedUnderAncestorOrigins);
  const callback = requireMember(descriptor.execute, "execute");
  if (typeof callback !== "function") {
    throw new TypeError("execute must be a function");
  }
  // SAFETY: callability is checked above; inputs and results are converted at invocation.
  const execute = callback as WebMCP.ToolExecuteCallback<object>;
  const exposedToOrigins = readOriginSequence(descriptor.exposedToOrigins);
  const name = toDOMString(requireMember(descriptor.name, "name"));
  const properties = readNaturalLanguageProperties(descriptor.naturalLanguageProperties);
  const signal = readAbortSignal(descriptor.signal);

  return { name, properties, execute, exposedToOrigins, composedUnderAncestorOrigins, signal };
}

function readNaturalLanguageProperties(value: unknown): ToolProperties | undefined {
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
  const title = rawTitle === undefined ? "" : toUSVString(rawTitle);

  return { title, description, annotations, inputSchema, outputSchema };
}

function readSchema(value: unknown, member: string): object {
  const schema = requireMember(value, member);
  if (!isObject(schema)) {
    throw new TypeError(`${member} must be an object`);
  }
  return schema;
}
