/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import type { ClonedReason, ToolRejection } from "./messages.js";
import {
  NativeDOMException,
  defineInterface,
  isObject,
  nativeStructuredClone,
  readDictionary,
} from "./webidl.js";

/**
 * The exception that Tool.execute() rejects with when the tool's execute callback rejected.
 *
 * @see https://webmachinelearning.github.io/webmcp/#tool-execution-error-interface
 */
class ToolExecutionErrorPolyfill extends NativeDOMException implements WebMCP.ToolExecutionError {
  readonly #cause: unknown;

  constructor(message: string, cause: unknown) {
    super(message, "ToolExecutionError");
    this.#cause = cause;
  }

  get cause(): unknown {
    return this.#cause;
  }

  /** Holds the cause of a ToolExecutionError of this realm; undefined for any other value. */
  static read(value: unknown): { cause: unknown } | undefined {
    if (!isObject(value) || !(#cause in value)) {
      return undefined;
    }
    return { cause: value.#cause };
  }
}

export const toolExecutionErrorConstructor = defineInterface(
  "ToolExecutionError",
  ToolExecutionErrorPolyfill.prototype,
  NativeDOMException,
);

/**
 * Creates the ToolExecutionError for a tool's rejection, in this realm.
 *
 * @see https://webmachinelearning.github.io/webmcp/#create-a-toolexecutionerror
 */
export function createToolExecutionError({
  message,
  reason,
}: ToolRejection): WebMCP.ToolExecutionError {
  return new ToolExecutionErrorPolyfill(message, reason === null ? undefined : revive(reason));
}

/**
 * Records what a caller learns about the value a tool's callback rejected with: its message, and
 * a structured clone of it. Runs in the tool's realm.
 *
 * @see https://webmachinelearning.github.io/webmcp/#capture-a-tool-rejection
 */
export function captureToolRejection(reason: unknown): ToolRejection {
  const message = readMessage(reason);
  try {
    return { message, reason: clone(reason) };
  } catch {
    // The caller gets the message without a cause.
    return { message, reason: null };
  }
}

// An Error's or DOMException's message, or else the string conversion of the reason. Either can
// run the tool's own script, and a failure of either leaves the message empty.
function readMessage(reason: unknown): string {
  let messageSource = reason;
  try {
    const message = isObject(reason) ? readDictionary(reason).message : undefined;
    if (message !== undefined) {
      messageSource = message;
    }
    // A template literal converts with ToString, which throws for a Symbol; String() does not.
    return `${messageSource}`;
  } catch {
    return "";
  }
}

function clone(reason: unknown): ClonedReason {
  // The draft makes ToolExecutionError serializable, so that a tool can reject with the one it
  // got from another tool. A polyfilled interface cannot be, so its parts are cloned instead.
  const toolExecutionError = ToolExecutionErrorPolyfill.read(reason);
  if (toolExecutionError) {
    // A page can give the error an own `message` of any type.
    const message = readMessage(reason);
    return { toolExecutionError: { message, reason: clone(toolExecutionError.cause) } };
  }
  const value: unknown = nativeStructuredClone(reason);
  removeErrorStacks(value, new Set());
  return { value };
}

function revive(reason: ClonedReason): unknown {
  return "value" in reason ? reason.value : createToolExecutionError(reason.toolExecutionError);
}

// The draft does not serialize an Error's stack here: it can reveal the URLs of the tool owner's
// scripts to a cross-origin caller, and the tool's author did not choose to send the reason.
// Browsers do clone the stack, so it is removed from the clone, wherever the clone holds an Error.
function removeErrorStacks(value: unknown, visited: Set<object>): void {
  if (!isObject(value) || visited.has(value)) {
    return;
  }
  visited.add(value);
  if (value instanceof Error) {
    Reflect.deleteProperty(value, "stack");
    // Firefox keeps the stack in an internal slot that a prototype accessor reads; deleting
    // nothing leaves it readable, so an empty own property hides it.
    if (value.stack) {
      Object.defineProperty(value, "stack", { value: "", writable: true, configurable: true });
    }
    removeErrorStacks(value.cause, visited);
    return;
  }
  let children: Iterable<unknown> = [];
  if (value instanceof Set) {
    children = value;
  } else if (value instanceof Map) {
    children = [...value.keys(), ...value.values()];
  } else if (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype) {
    children = Object.values(value);
  }
  for (const child of children) {
    removeErrorStacks(child, visited);
  }
}
