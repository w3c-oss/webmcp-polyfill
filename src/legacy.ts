/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

// TODO: Remove this entry once Chrome ships `window.toolManager` and `Tool.execute()` in the
// stable channel. Reverting the commit that added it removes all of it. By hand: remove its
// packaging, tests and documentation, then search the other modules for "legacy entry". Delete
// each static so marked and the code that reads it, and drop `export` where the comment says
// "Exported for the legacy entry".

import type { WebMCP } from "webmcp-types";
import { DocumentTools, type ToolDefinition } from "./document-tools.js";
import { installWebMCP } from "./index.js";
import { ModelContextPolyfill } from "./model-context.js";
import { readAnnotations, readExecuteCallback, readRegistrationOptions } from "./tool-manager.js";
import { ToolPolyfill, type ToolState } from "./tool.js";
import {
  EventHandlerAttribute,
  isObject,
  promiseOperation,
  readAbortSignal,
  readDictionary,
  requireMember,
  toDOMString,
  toPromise,
  toUSVString,
} from "./webidl.js";
export type { WebMCP } from "webmcp-types";

// A registered symbol, so the polyfills of other realms in this agent use the same key. Only
// same-origin script can pass this realm an object, and the tool's owner still checks the
// registration, its exposure and its document, so a forged object grants nothing.
const foreignStateKey: unique symbol = Symbol.for("webmcp-polyfill.tool-state");

/**
 * Installs WebMCP as `installWebMCP()` does, then adds the members that `document.modelContext`
 * had in release 0.2.2 and the draft has since moved to `window.toolManager` and `Tool`:
 * `registerTool()` with its flat tool dictionary, `waitForToolsUntil()`, `executeTool()`,
 * `ontoolactivated` and `ontoolcancel`.
 *
 * Adds nothing where `installWebMCP()` installs nothing: outside a secure browser context, and
 * over a `document.modelContext` that is native or belongs to another copy of the polyfill.
 *
 * @see https://github.com/w3c-oss/webmcp-polyfill/issues/29
 */
function installLegacyModelContext(): void {
  installWebMCP();
  if (typeof document === "undefined") {
    return;
  }
  const context = document.modelContext;
  if (!(context instanceof ModelContextPolyfill)) {
    // Native, or installed by another copy of the polyfill, whose objects this one cannot extend.
    // Without registerTool() there, the page gets none of what it loaded this entry for.
    if (context && !("registerTool" in context)) {
      console.warn(
        "WebMCP: the legacy entry added nothing: document.modelContext already exists and has " +
          "no registerTool(). If the default entry installed it, load the legacy entry in its place.",
      );
    }
    return;
  }

  // The descriptors of an object literal's members are Web IDL's: enumerable, configurable and,
  // for an operation, writable.
  Object.defineProperties(
    ModelContextPolyfill.prototype,
    Object.getOwnPropertyDescriptors(legacyMembers),
  );
  // The polyfill in another realm reads a genuine Tool's members here. The getter lives on the
  // prototype, so a spread copy of a Tool does not carry it. Script can call it too, so it returns
  // a frozen copy, as release 0.2.2 did, and freezes the two source references that the copy
  // shares with the Tool.
  Object.defineProperty(ToolPolyfill.prototype, foreignStateKey, {
    configurable: true,
    get(this: unknown): ToolState {
      const state = ToolPolyfill.stateOf(this);
      if (!state) {
        throw new TypeError("Illegal invocation");
      }
      return Object.freeze({
        ...state,
        source: Object.freeze(state.source),
        sourceDocument: Object.freeze(state.sourceDocument),
      });
    },
  });
  DocumentTools.firesLifecycleEventsAtModelContext = true;
}

// Each member reads the receiver's DocumentTools first, as the members of ModelContext do, so an
// invalid receiver fails before arguments are read.
const legacyMembers = {
  get ontoolactivated(): LegacyMembers["ontoolactivated"] {
    return eventHandlersOf(this).ontoolactivated.value;
  },

  set ontoolactivated(handler: LegacyMembers["ontoolactivated"]) {
    eventHandlersOf(this).ontoolactivated.value = handler;
  },

  get ontoolcancel(): LegacyMembers["ontoolcancel"] {
    return eventHandlersOf(this).ontoolcancel.value;
  },

  set ontoolcancel(handler: LegacyMembers["ontoolcancel"]) {
    eventHandlersOf(this).ontoolcancel.value = handler;
  },

  // Default parameters preserve Web IDL's required-argument counts in function.length.
  registerTool(tool: object, options: WebMCP.ModelContextRegisterToolOptions = {}): Promise<void> {
    return promiseOperation(() => {
      const documentTools = ModelContextPolyfill.documentToolsOf(this);
      const definition = readFlatToolDefinition(tool);
      const { exposedTo, registrationSignal } = readRegistrationOptions(options);

      return documentTools.registerTool(definition, exposedTo, registrationSignal);
    });
  },

  waitForToolsUntil(promise: unknown): void {
    const documentTools = ModelContextPolyfill.documentToolsOf(this);
    // Every value converts to Promise<any>, so only a missing argument fails conversion.
    if (arguments.length < 1) {
      throw new TypeError("waitForToolsUntil() requires a promise");
    }
    const readinessPromise = toPromise(promise);

    documentTools.waitForToolsUntil(readinessPromise);
  },

  executeTool(
    tool: WebMCP.Tool,
    inputObject: object = {},
    options: WebMCP.ModelContextExecuteToolOptions = {},
  ): Promise<string> {
    return promiseOperation(() => {
      const documentTools = ModelContextPolyfill.documentToolsOf(this);
      const state = readToolState(tool);
      if (!isObject(inputObject)) {
        throw new TypeError("inputObject must be an object");
      }
      const settings = readDictionary(options);
      const callerSignal = readAbortSignal(settings.signal);

      // The caller is the receiver's document, whichever document discovered the Tool.
      return documentTools.executeTool(state, inputObject, callerSignal);
    });
  },
} satisfies ThisType<ModelContextPolyfill> & LegacyMembers;

// webmcp-types declares the members optional, for a ModelContext without this entry.
type LegacyMembers = Required<
  Pick<
    WebMCP.ModelContext,
    "registerTool" | "waitForToolsUntil" | "executeTool" | "ontoolactivated" | "ontoolcancel"
  >
>;

interface EventHandlers {
  ontoolactivated: EventHandlerAttribute<NonNullable<LegacyMembers["ontoolactivated"]>>;
  ontoolcancel: EventHandlerAttribute<NonNullable<LegacyMembers["ontoolcancel"]>>;
}

// A ModelContext can exist before this entry loads, so its legacy event handler attributes are
// kept here, created on first use.
const eventHandlers = new WeakMap<ModelContextPolyfill, EventHandlers>();

function eventHandlersOf(context: ModelContextPolyfill): EventHandlers {
  // Throws TypeError for a receiver that is not a ModelContext, which the WeakMap would accept.
  ModelContextPolyfill.documentToolsOf(context);
  let handlers = eventHandlers.get(context);
  if (!handlers) {
    handlers = {
      ontoolactivated: new EventHandlerAttribute(context, "toolactivated"),
      ontoolcancel: new EventHandlerAttribute(context, "toolcancel"),
    };
    eventHandlers.set(context, handlers);
  }
  return handlers;
}

// Web IDL reads and converts dictionary members in lexicographical order. This is the flat tool
// dictionary of release 0.2.2, whose members the draft moved into naturalLanguageProperties:
// the description is required and each schema is optional.
function readFlatToolDefinition(value: unknown): ToolDefinition {
  const descriptor = readDictionary(value);
  const annotations = readAnnotations(descriptor.annotations);
  const description = toDOMString(requireMember(descriptor.description, "description"));
  const execute = readExecuteCallback(descriptor.execute);
  const inputSchema = readOptionalSchema(descriptor.inputSchema, "inputSchema");
  const name = toDOMString(requireMember(descriptor.name, "name"));
  const outputSchema = readOptionalSchema(descriptor.outputSchema, "outputSchema");
  const rawTitle = descriptor.title;
  const title = rawTitle === undefined ? "" : toUSVString(rawTitle);

  return { name, title, description, annotations, inputSchema, outputSchema, execute };
}

function readOptionalSchema(
  value: unknown,
  member: "inputSchema" | "outputSchema",
): object | undefined {
  if (value !== undefined && !isObject(value)) {
    throw new TypeError(`${member} must be an object`);
  }
  return value;
}

// https://webidl.spec.whatwg.org/#es-interface
// A Tool created in any realm that loaded this entry or release 0.2.2 converts, as Web IDL
// allows. A value without that state is a TypeError; an object forged with it is accepted and
// grants nothing (see foreignStateKey).
function readToolState(value: unknown): ToolState {
  const localState = ToolPolyfill.stateOf(value);
  if (localState) {
    return localState;
  }

  // Each realm loads its own polyfill, so its Tools carry another class's private brand.
  let foreignState: unknown;
  try {
    foreignState = isObject(value) ? Reflect.get(value, foreignStateKey) : undefined;
  } catch {
    // A realm's getter throws for an object without its brand, such as
    // Object.create(Tool.prototype). That leaves no state, like a value without the getter.
  }
  if (!isToolState(foreignState)) {
    throw new TypeError("parameter 1 is not of type 'Tool'.");
  }
  return foreignState;
}

// Another realm's getter can be replaced by its page, so check what this realm relies on.
function isToolState(value: unknown): value is ToolState {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const state: Partial<Record<keyof ToolState, unknown>> = value;
  // A source is a WeakRef, or the object that stands in for one; both are read through deref().
  const hasDeref = (reference: unknown): boolean =>
    typeof reference === "object" &&
    reference !== null &&
    typeof Reflect.get(reference, "deref") === "function";
  return (
    typeof state.id === "string" &&
    typeof state.documentId === "string" &&
    typeof state.origin === "string" &&
    hasDeref(state.source) &&
    (state.sourceDocument === undefined || hasDeref(state.sourceDocument))
  );
}

installLegacyModelContext();
