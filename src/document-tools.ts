/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import { ToolActivatedEvent, ToolCancelEvent } from "./events.js";
import {
  FrameBridge,
  activeWindow,
  executionError,
  readAncestorToolsPolicy,
  readToolsPolicy,
  type ExecutionFailure,
  type ToolMetadata,
} from "./frames.js";
import { ModelContextPolyfill } from "./model-context.js";
import { ToolManagerPolyfill } from "./tool-manager.js";
import { activeSource, createTool, type ToolState } from "./tool.js";
import { isObject, reactToPromise } from "./webidl.js";

// Detached windows may stop exposing these bindings.
const NativeDOMException = globalThis.DOMException;

/** A tool dictionary after Web IDL conversion. */
export interface ToolDefinition {
  name: string;
  title: string;
  /** Undefined when the tool has no natural language properties. */
  description: string | undefined;
  annotations: WebMCP.ToolAnnotations | undefined;
  inputSchema: object | undefined;
  outputSchema: object | undefined;
  execute: WebMCP.ToolExecuteCallback<object>;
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

  /**
   * Whether toolactivated and toolcancel also fire at the ModelContext, where release 0.2.2 fired
   * them. For every document of this realm; only the legacy entry turns it on.
   */
  static firesLifecycleEventsAtModelContext = false;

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
      execute: (callerOrigin, toolId, serializedInput, signal) => {
        // An owner that unloaded or lost the tools permission rejects before any lookup.
        this.#requireActiveWindow();
        return this.#executeLocal(toolId, serializedInput, callerOrigin, signal);
      },
      changed: () => this.#queueToolChange(),
    });
  }

  async registerTool(
    { name, title, description, annotations, inputSchema, outputSchema, execute }: ToolDefinition,
    exposedTo: string[],
    registrationSignal: AbortSignal | undefined,
  ): Promise<void> {
    this.#requireActiveWindow();
    // The draft checks Permissions Policy before the tool. When a cross-origin parent has to be
    // asked, the rest of the registration waits for its answer.
    const frames = this.#allowedFramesNow() ?? (await this.#requireFrames());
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
    const isBlankDescription = description !== undefined && /^[\t\n\f\r ]*$/u.test(description);
    if (isBlankDescription) {
      throw new NativeDOMException(
        "A tool description cannot be empty or only ASCII whitespace",
        "InvalidStateError",
      );
    }
    // inputSchema is serialized before outputSchema. Either failure rejects before the signal.
    const serializedSchema = serializeToolSchema(inputSchema);
    const serializedOutputSchema = serializeToolSchema(outputSchema);
    // A schema's toJSON() can detach the document or register a tool with this name.
    this.#requireActiveWindow();
    requireUnusedName();
    registrationSignal?.throwIfAborted();
    const exposedOrigins = parseOrigins(exposedTo);

    const toolId = crypto.randomUUID();
    const storedTool: StoredTool = {
      metadata: {
        id: toolId,
        name,
        title,
        description: description ?? "",
        annotations,
        serializedSchema,
        serializedOutputSchema,
      },
      execute,
      exposedTo: exposedOrigins,
    };

    // Stored with no await since the checks. In the synchronous case this is before returning,
    // so a later call in the same script sees the name as taken.
    return new Promise<void>((resolve, reject) => {
      // Abort unregisters this registration, never a later one with the same name, and also
      // rejects the registration if it is still pending.
      registrationSignal?.addEventListener(
        "abort",
        () => {
          this.#tools.delete(toolId);
          void frames.notify(exposedOrigins);
          reject(registrationSignal.reason);
        },
        { once: true },
      );

      this.#tools.set(toolId, storedTool);
      frames.notify(exposedOrigins).then(resolve, reject);
    });
  }

  // The draft's tools ready state is read only by browser agent observations, which have no
  // counterpart here, so the polyfill keeps none. The observable effects remain: the thrown errors,
  // and reacting to the promise, which marks it as handled.
  waitForToolsUntil(readinessPromise: Promise<unknown>): void {
    this.#requireActiveWindow();
    // A cross-origin ancestor answers only by message, which a synchronous method cannot await.
    if (readAncestorToolsPolicy(this.#document) === false) {
      throw executionError("NotAllowedError");
    }

    reactToPromise(readinessPromise, () => {});
  }

  async getTools(fromOrigins: string[]): Promise<WebMCP.Tool[]> {
    this.#requireActiveWindow();
    const frames = await this.#requireFrames();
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

  // The caller is this document.
  async executeTool(
    target: ToolState,
    inputObject: object,
    callerSignal: AbortSignal | undefined,
  ): Promise<string> {
    this.#requireActiveWindow();
    // A Tool's origin is the serialization of its registering document's; an opaque one is "null".
    if (target.origin === "null") {
      throw new NativeDOMException(
        "Tools registered by documents with an opaque origin cannot be executed",
        "NotSupportedError",
      );
    }

    const serializedInput = serializeJSONObject(inputObject);
    const targetWindow = activeSource(target);
    if (!targetWindow) {
      throw executionError("InvalidStateError");
    }
    callerSignal?.throwIfAborted();
    const frames = await this.#requireFrames();
    callerSignal?.throwIfAborted();
    const callerWindow = this.#requireActiveWindow();
    if (targetWindow !== callerWindow) {
      return frames.execute(
        targetWindow,
        target.origin,
        target.documentId,
        target.id,
        serializedInput,
        callerSignal,
      );
    }

    return this.#executeLocal(target.id, serializedInput, callerWindow.origin, callerSignal);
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
      // settles or the call is cancelled, and a late cancellation must not abort or report it.
      let callbackPending = false;
      // Known once the tool is found; a cancellation before then dispatches no event.
      let toolName = "";

      const onCallerAbort = (): void => {
        reject(callerSignal!.reason);

        // Reject the caller first; the running callback receives a default AbortError.
        queueTask(() => {
          if (!callbackPending) {
            return;
          }
          callbackPending = false;
          callbackController.abort();
          this.#fireLifecycleEvent("toolcancel", toolName);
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
        if (callerSignal?.aborted) {
          return;
        }

        // executeTool() and #respond() checked Permissions Policy, which cannot change while the
        // document lives, so only an unloaded document remains to reject here.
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
        toolName = storedTool.metadata.name;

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

        // The draft fires toolactivated after invoking the callback, so listeners observe its
        // synchronous effects. If the callback detached this document, DOM's inner invoke skips
        // every listener because the ToolManager's relevant global is no longer fully active.
        // Listener exceptions are reported, not thrown.
        this.#fireLifecycleEvent("toolactivated", toolName);
      };

      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
      queueTask(dispatchTool);
    });
  }

  // toolactivated and toolcancel fire at the ToolManager of the tool's document.
  // With the legacy entry, each then fires at its ModelContext as a second event.
  #fireLifecycleEvent(type: keyof typeof lifecycleEvents, toolName: string): void {
    const LifecycleEvent = lifecycleEvents[type];
    this.toolManager.dispatchEvent(new LifecycleEvent(type, { toolName }));
    if (DocumentTools.firesLifecycleEventsAtModelContext) {
      this.modelContext.dispatchEvent(new LifecycleEvent(type, { toolName }));
    }
  }

  #requireActiveWindow(): Window {
    const view = activeWindow(this.#document);
    if (!view) {
      throw new NativeDOMException("The document is not active.", "InvalidStateError");
    }

    // Synchronous where the browser exposes the policy; FrameBridge.allowed() covers the rest.
    if (readToolsPolicy(this.#document) === false) {
      throw executionError("NotAllowedError");
    }
    return view;
  }

  // The bridge when its policy is known without asking another frame, or undefined.
  #allowedFramesNow(): FrameBridge | undefined {
    const frames = this.#frames;
    const allowed = frames?.allowedNow();
    if (allowed === false) {
      throw executionError("NotAllowedError");
    }
    return allowed ? frames : undefined;
  }

  async #requireFrames(): Promise<FrameBridge> {
    const frames = this.#frames;
    if (!frames || !(await frames.allowed())) {
      throw executionError("NotAllowedError");
    }
    this.#requireActiveWindow();
    return frames;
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

const lifecycleEvents = { toolactivated: ToolActivatedEvent, toolcancel: ToolCancelEvent };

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

function serializeToolSchema(schema: object | undefined): string | undefined {
  return schema === undefined ? undefined : serializeJSONObject(schema);
}

function serializeJSONObject(value: object): string {
  const result = serializeJSON(value);
  // An object's toJSON() can return a JSON primitive such as 1 or null, which parses
  // back to a non-object. Consumers parse schemas and inputs as objects, so reject here.
  if (!isObject(JSON.parse(result))) {
    throw new TypeError("Value must serialize to a JSON object or array");
  }
  return result;
}

function parseOrigins(origins: string[]): string[] {
  return origins.map((value) => {
    // A blob: URL carries its creator's origin.
    const origin = URL.parse(value)?.origin;
    if (origin === undefined) {
      throw new NativeDOMException("Invalid origin", "SecurityError");
    }
    // An opaque origin, such as a file: URL's, serializes as "null" and does not parse.
    const url = URL.parse(origin);
    if (!url || !isPotentiallyTrustworthy(url)) {
      throw new NativeDOMException("Origin is not potentially trustworthy", "SecurityError");
    }
    return origin;
  });
}

// https://w3c.github.io/webappsec-secure-contexts/#is-origin-trustworthy
// Scheme and host checks cannot recognize browser-specific trusted origins.
function isPotentiallyTrustworthy({ protocol, hostname }: URL): boolean {
  if (["https:", "wss:"].includes(protocol)) {
    return true;
  }
  const isLoopback =
    hostname === "[::1]" ||
    // URL canonicalizes numeric hosts; exclude domains such as 127.example.test.
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
  const isLocalhost =
    hostname === "localhost" ||
    hostname === "localhost." ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".localhost.");
  return ["http:", "ws:"].includes(protocol) && (isLoopback || isLocalhost);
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
