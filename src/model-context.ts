/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import type { DocumentTools } from "./document-tools.js";
import {
  EventHandlerAttribute,
  defineInterface,
  promiseOperation,
  readDictionary,
  readOriginSequence,
} from "./webidl.js";

/**
 * The ModelContext interface: `ontoolchange`, and `getTools()`, which converts its arguments and
 * leaves the steps to the document's DocumentTools.
 *
 * @see https://webmachinelearning.github.io/webmcp/#model-context-container
 */
export class ModelContextPolyfill extends EventTarget implements WebMCP.ModelContext {
  readonly #documentTools: DocumentTools;
  readonly #toolChange = new EventHandlerAttribute<
    NonNullable<WebMCP.ModelContext["ontoolchange"]>
  >(this, "toolchange");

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

  // The default parameter preserves Web IDL's required-argument count in function.length.
  // #documentTools is read first, so an invalid receiver fails before arguments are read.
  getTools(options: WebMCP.ModelContextGetToolOptions = {}): Promise<WebMCP.Tool[]> {
    return promiseOperation(() => {
      const documentTools = this.#documentTools;
      const settings = readDictionary(options);
      const fromOrigins = readOriginSequence(settings.fromOrigins);

      return documentTools.getTools(fromOrigins);
    });
  }

  /**
   * The DocumentTools of a ModelContext, for the members that the legacy entry adds to this
   * interface. Throws TypeError for any other value, as the members above do for their receiver.
   */
  static documentToolsOf(context: ModelContextPolyfill): DocumentTools {
    return context.#documentTools;
  }
}

export const modelContextConstructor = defineInterface(
  "ModelContext",
  ModelContextPolyfill.prototype,
  EventTarget,
);
