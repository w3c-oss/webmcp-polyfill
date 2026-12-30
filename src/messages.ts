/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

// What documents with the polyfill send each other: the shapes, and the reading of them. Another
// document's message is untrusted input, so every reader checks what it returns. readAnnotations()
// also converts authors' dictionaries, which keeps the hints and their values in one place.
//
// FrameBridge sends them. A "requester" tracks or executes the tools of an "owner":
//
//   window messages  owner:     announce  when it loads, so that trackers connect at once
//                    requester: connect   carries a port
//                    owner:     ready     tells its origin, which event.origin vouches for
//   port, tracking   requester: observe
//                    owner:     tools     now, and whenever the list changes
//                    requester: applied   one for each list, in order
//   port, execution  requester: execute
//                    owner:     result, or rejected and then reason
//   port, to end it  requester: cancel
//                    owner:     error     it was unloaded, or the request failed

import type { WebMCP } from "webmcp-types";
import { NativeDOMException, isObject, readDictionary, toEnumeration } from "./webidl.js";

/** A registered tool, without its callback: what its owner stores and documents exchange. */
export interface ToolMetadata {
  // The registration's tool id; registering again under the same name creates a new one.
  id: string;
  name: string;
  properties: NaturalLanguageMetadata | undefined;
}

export interface NaturalLanguageMetadata {
  title: string;
  description: string;
  // JSON objects, serialized at registration; each Tool parses a fresh copy.
  inputSchema: string;
  outputSchema: string;
  annotations: ToolAnnotationHints | undefined;
}

/** ToolAnnotations after conversion, when every hint has a value. */
type ToolAnnotationHints = Required<WebMCP.ToolAnnotations>;

const annotationHints: {
  readonly [Hint in keyof ToolAnnotationHints]: readonly ToolAnnotationHints[Hint][];
} = {
  audienceHint: ["unknown", "user", "developer"],
  effectHint: ["unknown", "none", "modifies", "consequential"],
  outputTrustHint: ["unknown", "trusted", "untrusted"],
};

/** Converts a ToolAnnotations dictionary. */
export function readAnnotations(value: unknown): ToolAnnotationHints | undefined {
  if (value === undefined) {
    return undefined;
  }
  const dictionary = readDictionary(value);
  const readHint = <Hint extends keyof ToolAnnotationHints>(
    name: Hint,
  ): ToolAnnotationHints[Hint] => {
    const hint = dictionary[name];
    return toEnumeration(
      hint === undefined ? "unknown" : hint,
      annotationHints[name],
      `annotations.${name}`,
    );
  };
  // Web IDL reads and converts dictionary members in lexicographical order.
  return {
    audienceHint: readHint("audienceHint"),
    effectHint: readHint("effectHint"),
    outputTrustHint: readHint("outputTrustHint"),
  };
}

/**
 * The draft's serialized tool value: a tool's input or result on its way between two documents.
 * JSON for a tool with natural language properties; otherwise a structured clone, which a
 * MessagePort serializes again when the documents are in different windows.
 */
export type ToolValue = { json: string } | { clone: unknown };

/** The draft's tool rejection: what the caller learns when a tool's callback rejects. */
export interface ToolRejection {
  message: string;
  // Null when the value the tool rejected with could not be cloned.
  reason: ClonedReason | null;
}

/**
 * A structured clone of the value a tool rejected with. Structured cloning turns the polyfill's
 * ToolExecutionError into a plain DOMException, so one is sent as its parts and created again.
 */
export type ClonedReason = { value: unknown } | { toolExecutionError: ToolRejection };

export type ExecutionOutcome = { result: ToolValue } | { rejection: ToolRejection };

/** Sent on a port by the document that opened it. */
type PortRequest =
  | { kind: "observe" }
  // The document has applied the oldest list that it had not, and its change listeners have run.
  | { kind: "applied" }
  | { kind: "execute"; documentId: string; toolId: string; input: ToolValue }
  | { kind: "cancel" };

/** Sent on a port by the document that accepted it. */
type PortReply =
  | { kind: "tools"; documentId: string; tools: ToolMetadata[] }
  | { kind: "result"; value: ToolValue }
  // Followed by "reason", apart so that one that does not deserialize does not cost the message.
  | { kind: "rejected"; message: string }
  | { kind: "reason"; reason: ClonedReason | null }
  // The document is done with the exchange: it was unloaded, or the execution failed.
  | { kind: "error"; name: ExecutionFailure };

export function send(port: MessagePort, message: PortRequest | PortReply): void {
  port.postMessage(message);
}

export function readRequest(value: unknown): PortRequest | undefined {
  const message = record(value);
  switch (message?.kind) {
    case "observe":
    case "applied":
    case "cancel":
      return { kind: message.kind };
    case "execute": {
      const { documentId, toolId } = message;
      const input = readToolValue(message.input);
      return typeof documentId === "string" && typeof toolId === "string" && input
        ? { kind: "execute", documentId, toolId, input }
        : undefined;
    }
    default:
      return undefined;
  }
}

export function readReply(value: unknown): PortReply | undefined {
  const message = record(value);
  switch (message?.kind) {
    case "tools":
      try {
        const { documentId, tools } = message;
        if (typeof documentId !== "string" || !Array.isArray(tools)) {
          throw new TypeError("Expected a tool list from the window");
        }
        // Array.from() reads the holes of a sparse array, which map() would skip.
        return { kind: "tools", documentId, tools: Array.from(tools, readToolMetadata) };
      } catch (error) {
        console.warn("WebMCP: could not read tools from a window.", error);
        return undefined;
      }
    case "result": {
      const result = readToolValue(message.value);
      return result && { kind: "result", value: result };
    }
    case "rejected":
      return typeof message.message === "string"
        ? { kind: "rejected", message: message.message }
        : undefined;
    case "reason":
      return { kind: "reason", reason: readReason(message.reason) };
    case "error":
      return {
        kind: "error",
        name: isExecutionFailure(message.name) ? message.name : "OperationError",
      };
    default:
      return undefined;
  }
}

const windowMessagePrefix = "webmcp-polyfill:";
const windowMessageKinds = ["announce", "connect", "ready"] as const;
type WindowMessageKind = (typeof windowMessageKinds)[number];

/** A message to a window, which any page can read: it says nothing about the document's tools. */
export function windowMessage(kind: WindowMessageKind, id = ""): string {
  return `${windowMessagePrefix}${kind}:${id}`;
}

/** Returns an undefined `kind` for a message that only another version of the polyfill knows. */
export function readWindowMessage(
  value: unknown,
): { kind: WindowMessageKind | undefined; id: string } | undefined {
  // Also called with every message of the page, which can be long.
  if (typeof value !== "string" || !value.startsWith(windowMessagePrefix)) {
    return undefined;
  }
  const [name, id = "", extra] = value.slice(windowMessagePrefix.length).split(":", 3);
  const kind = windowMessageKinds.find((candidate) => candidate === name);
  return { kind: extra === undefined ? kind : undefined, id };
}

// The names of the draft's tool execution errors, except "ToolExecutionError", which carries the
// tool's own rejection: https://webmachinelearning.github.io/webmcp/#tool-execution-error
// InvalidStateError comes from other Tool.execute() steps. Protocol failures without a draft
// counterpart, such as a malformed reply, are reported as OperationError.
// The messages are Chromium's: https://crrev.com/c/8546218
const executionFailures = {
  NotFoundError: "The requested tool was not found or is not accessible.",
  DataCloneError: "The tool's input or result could not be cloned.",
  OperationError: "Tool execution failed.",
  AbortError: "Tool execution aborted.",
  InvalidStateError: "Target frame is not accessible.",
} as const;

export type ExecutionFailure = keyof typeof executionFailures;

export function executionError(name: ExecutionFailure): DOMException {
  // Each name has one fixed message, so a message reveals nothing beyond its name.
  return new NativeDOMException(executionFailures[name], name);
}

export function isExecutionError(
  error: unknown,
): error is DOMException & { name: ExecutionFailure } {
  return error instanceof NativeDOMException && isExecutionFailure(error.name);
}

function isExecutionFailure(name: unknown): name is ExecutionFailure {
  return typeof name === "string" && Object.hasOwn(executionFailures, name);
}

function readToolMetadata(value: unknown): ToolMetadata {
  const tool = record(value);
  if (!tool || typeof tool.id !== "string" || typeof tool.name !== "string") {
    throw new TypeError("Invalid tool from the window");
  }
  return {
    id: tool.id,
    name: tool.name,
    properties: tool.properties === undefined ? undefined : readProperties(tool.properties),
  };
}

function readProperties(value: unknown): NaturalLanguageMetadata {
  const properties = record(value);
  if (
    !properties ||
    typeof properties.title !== "string" ||
    typeof properties.description !== "string"
  ) {
    throw new TypeError("Invalid natural language properties from the window");
  }
  return {
    title: properties.title,
    description: properties.description,
    inputSchema: readSchema(properties.inputSchema),
    outputSchema: readSchema(properties.outputSchema),
    annotations: readAnnotations(readHintStrings(properties.annotations)),
  };
}

function readSchema(value: unknown): string {
  if (typeof value !== "string" || !isObject(parseJSON(value))) {
    throw new TypeError("Invalid tool schema from the window");
  }
  return value;
}

// Web IDL converts a hint to a string, which can take forever for another window's sparse array.
function readHintStrings(value: unknown): object | undefined {
  if (value === undefined) {
    return undefined;
  }
  const hints = record(value);
  if (!hints || Object.values(hints).some((hint) => typeof hint !== "string")) {
    throw new TypeError("Invalid annotations from the window");
  }
  return hints;
}

function readToolValue(value: unknown): ToolValue | undefined {
  const holder = record(value);
  if (!holder) {
    return undefined;
  }
  if (typeof holder.json === "string") {
    return parseJSON(holder.json) === undefined ? undefined : { json: holder.json };
  }
  return "clone" in holder ? { clone: holder.clone } : undefined;
}

// Returns undefined, which JSON cannot represent, for text that is not JSON.
function parseJSON(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// A malformed reason is treated as one that could not be cloned.
function readReason(value: unknown): ClonedReason | null {
  try {
    return readClonedReason(value);
  } catch {
    // Structured clones can be cyclic, so a nested reason can overflow the stack.
    return null;
  }
}

function readClonedReason(value: unknown): ClonedReason | null {
  const holder = record(value);
  if (!holder) {
    return null;
  }
  if ("value" in holder) {
    return { value: holder.value };
  }
  const nested = record(holder.toolExecutionError);
  if (!nested || typeof nested.message !== "string") {
    return null;
  }
  return {
    toolExecutionError: { message: nested.message, reason: readClonedReason(nested.reason) },
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  // SAFETY: the object check permits property reads; each reader validates its members.
  return value as Record<string, unknown>;
}
