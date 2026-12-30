/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import { DocumentTools, type ToolSourceState } from "./document-tools.js";
import {
  EventHandlerAttribute,
  defineConstructibleInterface,
  isWindow,
  readAbortSignal,
  readDictionary,
  readOriginSequence,
} from "./webidl.js";

/**
 * The ToolSource interface: its constructor, which converts its arguments, and its attributes.
 * The steps that track the source and update `tools` are the document's DocumentTools'.
 *
 * @see https://webmachinelearning.github.io/webmcp/#tool-source-interface
 */
class ToolSourcePolyfill extends EventTarget implements WebMCP.ToolSource {
  readonly #state: ToolSourceState;
  // The document that created this ToolSource, for which it lists tools.
  readonly #documentTools: DocumentTools;
  readonly #change = new EventHandlerAttribute<NonNullable<WebMCP.ToolSource["onchange"]>>(
    this,
    "change",
  );

  // The default parameter preserves Web IDL's required-argument count in function.length.
  constructor(source: WindowProxy, options: WebMCP.ToolSourceOptions = {}) {
    if (arguments.length < 1) {
      throw new TypeError("ToolSource requires a source window");
    }
    if (!isWindow(source)) {
      throw new TypeError("source must be a Window");
    }
    const settings = readDictionary(options);
    const fromOrigins = readOriginSequence(settings.fromOrigins);
    const signal = readAbortSignal(settings.signal);

    super();
    // This realm's Window gets a new document when its initial about:blank document is navigated.
    this.#documentTools = DocumentTools.of(document);
    this.#state = this.#documentTools.observe(this, source, fromOrigins, signal);
  }

  get source(): WindowProxy {
    return this.#state.source;
  }

  get tools(): readonly WebMCP.Tool[] {
    return this.#documentTools.toolsOf(this.#state);
  }

  get onchange(): WebMCP.ToolSource["onchange"] {
    return this.#change.value;
  }

  set onchange(handler: WebMCP.ToolSource["onchange"]) {
    this.#change.value = handler;
  }
}

export const toolSourceConstructor = defineConstructibleInterface("ToolSource", ToolSourcePolyfill);
