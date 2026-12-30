/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import {
  FrameBridge,
  activeWindow,
  executionError,
  type ExecutionFailure,
  type ToolMetadata,
} from "./frames.js";
import type { ToolAnnotationHints } from "./messages.js";
import { ModelContextPolyfill } from "./model-context.js";
import { ToolManagerPolyfill } from "./tool-manager.js";
import { activeSource, createTool, type ToolState } from "./tool.js";
import { isObject, markAsHandled } from "./webidl.js";

// Detached windows may stop exposing these bindings.
const NativeDOMException = globalThis.DOMException;

/** A tool dictionary after Web IDL conversion. */
export interface ToolDefinition {
  name: string;
  /** Undefined when the tool has no natural language properties. */
  properties: ToolProperties | undefined;
  execute: WebMCP.ToolExecuteCallback<object>;
  exposedToOrigins: string[];
  composedUnderAncestorOrigins: string[];
  signal: AbortSignal | undefined;
}

/** A NaturalLanguageProperties dictionary after Web IDL conversion. */
export interface ToolProperties {
  title: string;
  description: string;
  annotations: ToolAnnotationHints | undefined;
  inputSchema: object;
  outputSchema: object;
}

interface StoredTool {
  metadata: ToolMetadata;
  execute: WebMCP.ToolExecuteCallback<object>;
  exposedTo: string[];
}

/**
 * What a document's WebMCP interfaces share: its tool map, its frame bridge, and the steps of
 * their operations. An interface converts an operation's arguments, then calls the operation here.
 */
export class DocumentTools {
  static readonly #instances = new WeakMap<Document, DocumentTools>();

  /** The document's one instance, created with its interfaces on first use. */
  static of(owner: Document): DocumentTools {
    let tools = DocumentTools.#instances.get(owner);
    if (!tools) {
      tools = new DocumentTools(owner);
      DocumentTools.#instances.set(owner, tools);
    }
    return tools;
  }

  /** The document's associated ModelContext. */
  readonly modelContext: ModelContextPolyfill;
  /** The document's associated ToolManager. */
  readonly toolManager: ToolManagerPolyfill;
  readonly #document: Document;
  readonly #tools = new Map<string, StoredTool>();
  // Only a document that was active when this was created has a bridge.
  readonly #frames?: FrameBridge;

  private constructor(owner: Document) {
    this.#document = owner;
    this.modelContext = new ModelContextPolyfill(this);
    this.toolManager = new ToolManagerPolyfill(this);
    const view = activeWindow(owner);
    if (!view) {
      return;
    }
    this.#frames = new FrameBridge(view, {
      getTools: (callerOrigin) => this.#exposedTools(callerOrigin),
      execute: (callerOrigin, toolId, serializedInput, signal) =>
        this.#executeLocal(toolId, serializedInput, callerOrigin, signal),
      changed: () => this.#queueToolChange(),
    });
  }

  registerTool({
    name,
    properties,
    execute,
    exposedToOrigins,
    composedUnderAncestorOrigins,
    signal,
  }: ToolDefinition): Promise<void> {
    const frames = this.#requireFrames();
    const requireUnusedName = (): void => {
      for (const storedTool of this.#tools.values()) {
        if (storedTool.metadata.name === name) {
          throw new NativeDOMException(
            `A tool named ${name} is already registered`,
            "InvalidStateError",
          );
        }
      }
    };

    // Duplicate, then name, then description, then the schemas: the draft's order.
    requireUnusedName();
    if (!/^[A-Za-z0-9_.-]{1,128}$/u.test(name)) {
      throw new NativeDOMException(
        `Tool names are 1 to 128 characters of ASCII alphanumerics, "_", "-" or ".": ${name}`,
        "InvalidStateError",
      );
    }
    // Stripping leading and trailing ASCII whitespace leaves nothing only when every
    // character is ASCII whitespace.
    if (properties && /^[\t\n\f\r ]*$/u.test(properties.description)) {
      throw new NativeDOMException(
        "A tool description cannot be empty or only ASCII whitespace",
        "InvalidStateError",
      );
    }
    // inputSchema is serialized before outputSchema. Either failure rejects before the signal.
    const serializedSchema =
      properties &&
      serializeJSONObject(properties.inputSchema, "naturalLanguageProperties.inputSchema");
    const serializedOutputSchema =
      properties &&
      serializeJSONObject(properties.outputSchema, "naturalLanguageProperties.outputSchema");
    // A schema's toJSON() can detach the document or register a tool with this name.
    this.#requireActiveWindow();
    requireUnusedName();
    // Not in the draft: Chromium and WPT follow MCP, where a tool's arguments are always an object.
    if (serializedSchema !== undefined && !describesObject(serializedSchema)) {
      throw new TypeError(
        'naturalLanguageProperties.inputSchema must serialize with "type": "object" at its root',
      );
    }
    signal?.throwIfAborted();
    const exposedTo = parseOrigins(exposedToOrigins);
    // The list decides which ancestors a tool may have when the browser's agent uses it. The
    // polyfill has no such agent, so the list is validated and then has no effect.
    const allowsAnyAncestor =
      composedUnderAncestorOrigins.length === 1 && composedUnderAncestorOrigins[0] === "*";
    if (!allowsAnyAncestor) {
      parseOrigins(composedUnderAncestorOrigins);
    }

    const toolId = crypto.randomUUID();
    const storedTool: StoredTool = {
      metadata: {
        id: toolId,
        name,
        title: properties?.title ?? "",
        description: properties?.description ?? "",
        annotations: properties?.annotations,
        serializedSchema,
        serializedOutputSchema,
      },
      execute,
      exposedTo,
    };

    // Stored before returning, so a later call in the same script sees the name as taken.
    return new Promise<void>((resolve, reject) => {
      // Abort unregisters this registration, never a later one with the same name, and also
      // rejects the registration if it is still pending.
      signal?.addEventListener(
        "abort",
        () => {
          this.#tools.delete(toolId);
          void frames.notify(exposedTo);
          reject(signal.reason);
        },
        { once: true },
      );

      this.#tools.set(toolId, storedTool);
      frames.notify(exposedTo).then(resolve, reject);
    });
  }

  // The draft's tools ready state is read only by browser agent observations, which have no
  // counterpart here, so the polyfill keeps none. The observable effects remain: the thrown error,
  // and reacting to the promise, which marks it as handled.
  waitForToolsUntil(readinessPromise: Promise<unknown>): void {
    this.#requireActiveWindow();

    markAsHandled(readinessPromise);
  }

  async getTools(fromOrigins: string[]): Promise<WebMCP.Tool[]> {
    const frames = this.#requireFrames();
    const requestedOrigins = parseOrigins(fromOrigins);

    const snapshots = await frames.getTools(requestedOrigins);

    // Compare code units; localeCompare() would change the draft's sort order.
    snapshots.sort((left, right) => {
      if (left.name === right.name) {
        return 0;
      }
      return left.name < right.name ? -1 : 1;
    });

    // The draft creates the Tool objects and resolves from a queued task.
    return new Promise((resolve) => {
      queueTask(() => resolve(snapshots.map((snapshot) => createTool(snapshot, this))));
    });
  }

  // The caller is this document. The steps up to the first asynchronous one throw, and
  // Tool.execute() returns a promise that is already rejected with what they throw.
  executeTool(
    target: ToolState,
    inputObject: object,
    callerSignal: AbortSignal | undefined,
  ): Promise<string> {
    this.#requireActiveWindow();
    const serializedInput = serializeJSONObject(inputObject, "inputObject");
    const callerWindow = this.#requireActiveWindow();
    const targetWindow = activeSource(target);
    if (!targetWindow) {
      throw executionError("InvalidStateError");
    }
    callerSignal?.throwIfAborted();

    if (targetWindow === callerWindow) {
      return this.#executeLocal(target.id, serializedInput, callerWindow.origin, callerSignal);
    }
    return this.#requireFrames().execute(
      targetWindow,
      target.origin,
      target.documentId,
      target.id,
      serializedInput,
      callerSignal,
    );
  }

  #executeLocal(
    toolId: string,
    serializedInput: string,
    callerOrigin: string,
    callerSignal?: AbortSignal,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      callerSignal?.throwIfAborted();
      const callbackController = new AbortController();
      // The draft's local pending tool execution: it exists from invocation until the callback
      // settles or the call is cancelled, and a late cancellation must not abort it.
      let callbackPending = false;

      const onCallerAbort = (): void => {
        reject(callerSignal!.reason);

        // Reject the caller first; the running callback receives a default AbortError.
        queueTask(() => {
          if (!callbackPending) {
            return;
          }
          callbackPending = false;
          callbackController.abort();
        });
      };

      const rejectExecution = (failure: ExecutionFailure): void => {
        callbackPending = false;
        queueTask(() => {
          callerSignal?.removeEventListener("abort", onCallerAbort);
          reject(executionError(failure));
        });
      };

      const completeExecution = (value: unknown): void => {
        callbackPending = false;
        // A cancelled call must not run the author's toJSON during serialization.
        if (callerSignal?.aborted) {
          return;
        }

        // Serializing runs author code, which can unload this document. The draft then drops the
        // outcome, which needs no check: tasks queued in an unloaded document never run, and the
        // frame bridge rejects a caller in another document with AbortError.
        try {
          const serializedResult = serializeJSON(value);
          queueTask(() => {
            callerSignal?.removeEventListener("abort", onCallerAbort);
            resolve(serializedResult);
          });
        } catch {
          rejectExecution("OperationError");
        }
      };
      const rejectCallback = (): void => rejectExecution("OperationError");

      const dispatchTool = (): void => {
        const ownerWindow = activeWindow(this.#document);
        if (!ownerWindow) {
          rejectExecution("AbortError");
          return;
        }
        // The registration may have been removed since getTools(), even if another tool now has
        // its name. The same failure for an unexposed tool keeps it from being probed.
        const storedTool = this.#tools.get(toolId);
        if (!storedTool || !isExposedTo(storedTool, ownerWindow.origin, callerOrigin)) {
          rejectExecution("NotFoundError");
          return;
        }

        // executeTool() guarantees a JSON object string; a malformed cross-frame message has no
        // draft counterpart and rejects as OperationError.
        let input: unknown;
        try {
          input = JSON.parse(serializedInput);
        } catch {
          rejectExecution("OperationError");
          return;
        }
        if (!isObject(input)) {
          rejectExecution("OperationError");
          return;
        }

        callbackPending = true;
        // A Promise-returning callback that throws is treated as a rejection.
        try {
          // The callback runs without the registration object as its receiver.
          const execute = storedTool.execute;
          const callbackResult = execute(input, { signal: callbackController.signal });
          Promise.resolve(callbackResult).then(completeExecution, rejectCallback);
        } catch {
          rejectCallback();
        }
      };

      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
      queueTask(dispatchTool);
    });
  }

  #requireActiveWindow(): Window {
    const view = activeWindow(this.#document);
    if (!view) {
      throw new NativeDOMException("The document is not active", "InvalidStateError");
    }
    return view;
  }

  #requireFrames(): FrameBridge {
    this.#requireActiveWindow();
    if (!this.#frames) {
      throw executionError("InvalidStateError");
    }
    return this.#frames;
  }

  #exposedTools(callerOrigin: string): ToolMetadata[] {
    const ownerOrigin = this.#requireActiveWindow().origin;
    const exposed = [];
    for (const storedTool of this.#tools.values()) {
      if (!isExposedTo(storedTool, ownerOrigin, callerOrigin)) {
        continue;
      }
      exposed.push(storedTool.metadata);
    }
    return exposed;
  }

  #queueToolChange(): Promise<void> {
    return new Promise((resolve) => {
      queueTask(() => {
        this.modelContext.dispatchEvent(new Event("toolchange"));
        resolve();
      });
    });
  }
}

function isExposedTo(tool: StoredTool, ownerOrigin: string, callerOrigin: string): boolean {
  return ownerOrigin === callerOrigin || tool.exposedTo.includes(callerOrigin);
}

function serializeJSON(value: unknown): string {
  const result = JSON.stringify(value);
  if (result === undefined) {
    throw new TypeError("Value is not JSON-serializable");
  }
  return result;
}

function serializeJSONObject(value: object, name: string): string {
  const result = JSON.stringify(value);
  // An object's toJSON() can return undefined, or a JSON primitive such as 1 or null, which parses
  // back to a non-object. Consumers parse schemas and inputs as objects, so reject here.
  if (result === undefined || !isObject(JSON.parse(result))) {
    throw new TypeError(`${name} must serialize to a JSON object`);
  }
  return result;
}

// Only an own "type" counts: a page can add one to Object.prototype.
function describesObject(schema: string): boolean {
  const root: { type?: unknown } = JSON.parse(schema);
  return Object.hasOwn(root, "type") && root.type === "object";
}

function parseOrigins(origins: string[]): string[] {
  return origins.map((value) => {
    // A blob: URL carries its creator's origin.
    const origin = URL.parse(value)?.origin;
    if (origin === undefined) {
      throw new NativeDOMException(`Invalid origin: ${value}`, "SecurityError");
    }
    // An opaque origin, such as a file: URL's, serializes as "null" and does not parse.
    const url = URL.parse(origin);
    if (!url || !isPotentiallyTrustworthy(url)) {
      throw new NativeDOMException(
        `Origin is not potentially trustworthy: ${value}`,
        "SecurityError",
      );
    }
    return origin;
  });
}

// https://w3c.github.io/webappsec-secure-contexts/#is-origin-trustworthy
// Scheme and host checks cannot recognize browser-specific trusted origins.
function isPotentiallyTrustworthy({ protocol, hostname }: URL): boolean {
  return (
    ["https:", "wss:"].includes(protocol) ||
    hostname === "[::1]" ||
    // URL canonicalizes numeric hosts; exclude domains such as 127.example.test.
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
    // Also with a trailing dot.
    /(^|\.)localhost\.?$/.test(hostname)
  );
}

// Message tasks approximate the WebMCP task source. Chained zero-delay timers are clamped to
// 4 ms, and one port keeps the tasks in order. Created on first use so an import stays inert.
let taskPort: MessagePort | undefined;
const queuedTasks: (() => void)[] = [];

function queueTask(callback: () => void): void {
  if (!taskPort) {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => queuedTasks.shift()?.();
    taskPort = channel.port2;
  }
  queuedTasks.push(callback);
  taskPort.postMessage(undefined);
}
