/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCP } from "webmcp-types";
import { FrameBridge, activeWindow, type SourceTools } from "./frames.js";
import {
  executionError,
  type ExecutionOutcome,
  type NaturalLanguageMetadata,
  type ToolMetadata,
  type ToolValue,
} from "./messages.js";
import { captureToolRejection, createToolExecutionError } from "./tool-execution-error.js";
import { ToolManagerPolyfill } from "./tool-manager.js";
import { activeSource, createTool, type ToolState } from "./tool.js";
import {
  NativeDOMException,
  addAbortSteps,
  isObject,
  markAsHandled,
  nativeStructuredClone,
  originOf,
} from "./webidl.js";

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
export interface ToolProperties extends Omit<
  NaturalLanguageMetadata,
  "inputSchema" | "outputSchema"
> {
  inputSchema: object;
  outputSchema: object;
}

/** A ToolSource's associated members. */
export interface ToolSourceState {
  /** The ToolSource, at which `change` is fired. */
  target: EventTarget;
  source: Window;
  fromOrigins: string[];
  tools: readonly WebMCP.Tool[];
  /** The tool ids of `tools`, in order. */
  toolIds: string[];
}

interface StoredTool {
  metadata: ToolMetadata;
  execute: WebMCP.ToolExecuteCallback<object>;
  exposedTo: string[];
}

// A window that ToolSources of this document track.
interface TrackedWindow {
  // In creation order, which is the order they are updated in.
  toolSources: Set<ToolSourceState>;
  // What the window's document exposed last, sorted by name; undefined while it has none.
  tools: SourceTools | undefined;
  stopTracking(): void;
}

/**
 * What a document's WebMCP interfaces share: its tool map, its ToolSources, its frame bridge, and
 * the steps of their operations. An interface converts an operation's arguments, then calls the
 * operation here.
 */
export class DocumentTools {
  static readonly #instances = new WeakMap<Document, DocumentTools>();

  /** The document's one instance, created with its ToolManager on first use. */
  static of(owner: Document): DocumentTools {
    let tools = DocumentTools.#instances.get(owner);
    if (!tools) {
      tools = new DocumentTools(owner);
      DocumentTools.#instances.set(owner, tools);
    }
    return tools;
  }

  /** The document's associated ToolManager. */
  readonly toolManager: ToolManagerPolyfill;
  readonly #document: Document;
  // Tools record it; a window that now holds another document has a different one.
  readonly #documentId = crypto.randomUUID();
  readonly #tools = new Map<string, StoredTool>();
  readonly #tracked = new Map<Window, TrackedWindow>();
  // Only a document that was active when this was created has a bridge.
  readonly #frames?: FrameBridge;

  private constructor(owner: Document) {
    this.#document = owner;
    this.toolManager = new ToolManagerPolyfill(this);
    const view = activeWindow(owner);
    if (!view) {
      return;
    }
    this.#frames = new FrameBridge(view, this.#documentId, {
      exposedTools: (observerOrigin) => this.#exposedTools(originOf(view), observerOrigin),
      execute: (callerOrigin, toolId, input, signal) =>
        this.#executeLocal(callerOrigin, toolId, input, signal),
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
    this.#requireActiveWindow();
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
    const metadata: ToolMetadata = {
      id: crypto.randomUUID(),
      name,
      properties: properties && serializeProperties(properties),
    };
    // A schema's toJSON() can detach the document or register a tool with this name.
    this.#requireActiveWindow();
    requireUnusedName();
    // Not in the draft: Chromium and WPT follow MCP, where a tool's arguments are always an object.
    if (metadata.properties && !describesObject(metadata.properties.inputSchema)) {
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

    // Stored before returning, so a later call in the same script sees the name as taken.
    return new Promise<void>((resolve, reject) => {
      // Abort unregisters this registration, never a later one with the same name, and also
      // rejects the registration if it is still pending.
      addAbortSteps(signal, (reason) => {
        this.#tools.delete(metadata.id);
        // The ToolSources that tracked a detached document already lost its tools.
        if (activeWindow(this.#document)) {
          void this.#updateToolSources();
        }
        reject(reason);
      });

      this.#tools.set(metadata.id, { metadata, execute, exposedTo });
      // The draft updates the ToolSources, then resolves from a queued task.
      void this.#updateToolSources().then(() => queueTask(resolve), reject);
    });
  }

  // The draft's tools ready state is read only by browser agent observations, which have no
  // counterpart here, so the polyfill keeps none. The observable effects remain: the thrown error,
  // and reacting to the promise, which marks it as handled.
  waitForToolsUntil(readinessPromise: Promise<unknown>): void {
    this.#requireActiveWindow();

    markAsHandled(readinessPromise);
  }

  /** The ToolSource constructor's steps. `fromOrigins` is not yet parsed. */
  observe(
    target: EventTarget,
    source: Window,
    fromOrigins: string[],
    signal: AbortSignal | undefined,
  ): ToolSourceState {
    const ownWindow = this.#requireActiveWindow();
    // A discarded browsing context: its iframe was removed, or its window was closed.
    if (source.closed) {
      throw new NativeDOMException(
        "The source window has no browsing context",
        "InvalidStateError",
      );
    }
    const state: ToolSourceState = {
      target,
      source,
      fromOrigins: parseOrigins(fromOrigins),
      tools: Object.freeze([]),
      toolIds: [],
    };
    // Such a ToolSource never lists any tools.
    if (signal?.aborted) {
      return state;
    }
    addAbortSteps(signal, () => this.#stopObserving(state, true));

    const tracked = this.#tracked.get(source) ?? this.#track(source, ownWindow);
    tracked.toolSources.add(state);
    // A ToolSource gets its first tools from a task, even if another one already tracks the
    // window. The task updates every ToolSource of the window, which changes only the new one.
    if (source === ownWindow) {
      this.#updateOwnToolSources();
    } else {
      queueTask(() => this.#applyToolDefinitions(tracked));
    }
    return state;
  }

  /** A ToolSource's tools. One whose document or source is gone stops observing, and has none. */
  toolsOf(state: ToolSourceState): readonly WebMCP.Tool[] {
    // Both are noticed when script asks: no event follows the unload of this document, and the
    // frame bridge only polls for the removal of the source.
    if (!activeWindow(this.#document)) {
      this.#stopObserving(state, false);
    } else if (state.source.closed) {
      this.#stopObserving(state, true);
    }
    return state.tools;
  }

  // The caller is this document. The steps up to the first asynchronous one throw, and
  // Tool.execute() returns a promise that is already rejected with what they throw.
  executeTool(
    target: ToolState,
    inputObject: object,
    callerSignal: AbortSignal | undefined,
  ): Promise<unknown> {
    this.#requireActiveWindow();
    // A tool that the browser's agent can call takes JSON. Any other takes what postMessage()
    // can send. Either copy runs the caller's getters, which can detach this document.
    // Only the former has an inputSchema.
    const input: ToolValue = target.inputSchema
      ? { json: serializeJSONObject(inputObject, "inputObject") }
      : { clone: nativeStructuredClone(inputObject) };
    const callerWindow = this.#requireActiveWindow();
    const targetWindow = activeSource(target);
    // An active document has a bridge.
    if (!targetWindow || !this.#frames) {
      throw executionError("InvalidStateError");
    }
    // A window that a ToolSource still tracks has said which document it holds. The next
    // document must not get the input of a Tool of the one before.
    const current = this.#tracked.get(targetWindow)?.tools;
    if (current && current.documentId !== target.documentId) {
      throw executionError("InvalidStateError");
    }
    callerSignal?.throwIfAborted();

    if (targetWindow === callerWindow) {
      return deliver(this.#executeLocal(originOf(callerWindow), target.id, input, callerSignal));
    }
    return deliver(this.#frames.execute(targetWindow, target, input, callerSignal));
  }

  // The owner is this document. The call starts and settles in tasks; an abort settles it at once.
  #executeLocal(
    callerOrigin: string,
    toolId: string,
    input: ToolValue,
    callerSignal: AbortSignal | undefined,
  ): Promise<ExecutionOutcome> {
    return new Promise<ExecutionOutcome>((resolve, reject) => {
      const removeAbortSteps = addAbortSteps(callerSignal, reject);
      // An outcome that is on its way loses to an abort.
      const settleFromTask = (settle: () => void): void =>
        queueTask(() => {
          removeAbortSteps();
          settle();
        });

      queueTask(() => {
        this.#runTool(callerOrigin, toolId, input, callerSignal).then(
          (outcome) => settleFromTask(() => resolve(outcome)),
          (error: unknown) => settleFromTask(() => reject(error)),
        );
      });
    });
  }

  // Copying a result or a rejection runs author code, which can unload this document. The draft
  // then drops the outcome, which needs no check: tasks queued in an unloaded document never run,
  // and the frame bridge rejects a caller in another document with AbortError.
  async #runTool(
    callerOrigin: string,
    toolId: string,
    input: ToolValue,
    callerSignal: AbortSignal | undefined,
  ): Promise<ExecutionOutcome> {
    const ownerWindow = activeWindow(this.#document);
    if (!ownerWindow) {
      throw executionError("AbortError");
    }
    // The registration may have been removed since the ToolSource listed it, even if another tool
    // now has its name. The same failure for an unexposed tool keeps it from being probed.
    const storedTool = this.#tools.get(toolId);
    if (!storedTool || !isExposedTo(storedTool, originOf(ownerWindow), callerOrigin)) {
      throw executionError("NotFoundError");
    }
    // Tool.execute() sends JSON to a tool with natural language properties, and a structured clone
    // of an object to any other. Another document's message that does neither has no draft
    // counterpart and rejects as OperationError.
    const asJSON = "json" in input;
    const inputObject: unknown = asJSON ? JSON.parse(input.json) : input.clone;
    if (asJSON !== (storedTool.metadata.properties !== undefined) || !isObject(inputObject)) {
      throw executionError("OperationError");
    }

    const callback = await runCallback(storedTool.execute, inputObject, callerSignal);
    // A cancelled call must not run the author's toJSON() or getters.
    callerSignal?.throwIfAborted();
    if (callback.status === "rejected") {
      return { rejection: captureToolRejection(callback.reason) };
    }
    const { value } = callback;
    try {
      // JSON cannot represent undefined, which a callback that returns nothing fulfills with.
      const result = asJSON
        ? { json: serializeJSON(value === undefined ? null : value) }
        : { clone: nativeStructuredClone(value) };
      return { result };
    } catch {
      throw executionError("OperationError");
    }
  }

  #requireActiveWindow(): Window {
    const view = activeWindow(this.#document);
    if (!view) {
      throw new NativeDOMException("The document is not active", "InvalidStateError");
    }
    return view;
  }

  #exposedTools(ownerOrigin: string, observerOrigin: string): ToolMetadata[] {
    const exposed = [];
    for (const storedTool of this.#tools.values()) {
      if (isExposedTo(storedTool, ownerOrigin, observerOrigin)) {
        exposed.push(storedTool.metadata);
      }
    }
    return exposed;
  }

  // Starts tracking a window for this document's ToolSources. Its own window needs no bridge.
  #track(source: Window, ownWindow: Window): TrackedWindow {
    const tracked: TrackedWindow = { toolSources: new Set(), tools: undefined, stopTracking() {} };
    if (source !== ownWindow && this.#frames) {
      tracked.stopTracking = this.#frames.track(source, (tools) => this.#setTools(tracked, tools));
    }
    this.#tracked.set(source, tracked);
    return tracked;
  }

  // Sends this document's tools, as they are now, to every ToolSource that tracks its window.
  // Resolves once the ToolSources of other documents have applied them.
  #updateToolSources(): Promise<void> {
    this.#updateOwnToolSources();
    return this.#frames?.notify() ?? Promise.resolve();
  }

  #updateOwnToolSources(): void {
    const view = activeWindow(this.#document);
    const tracked = view && this.#tracked.get(view);
    if (!tracked) {
      return;
    }
    const origin = originOf(view);
    const tools: SourceTools = {
      documentId: this.#documentId,
      origin,
      source: view,
      sourceDocument: this.#document,
      tools: this.#exposedTools(origin, origin),
    };
    // A ToolSource that is created before the task runs gets its tools from its own update.
    const recipients = Array.from(tracked.toolSources);
    queueTask(() => this.#setTools(tracked, tools, recipients));
  }

  #setTools(
    tracked: TrackedWindow,
    sourceTools: SourceTools | undefined,
    recipients?: ToolSourceState[],
  ): void {
    // Compare code units; localeCompare() would change the draft's sort order.
    sourceTools?.tools.sort((left, right) => {
      if (left.name === right.name) {
        return 0;
      }
      return left.name < right.name ? -1 : 1;
    });
    tracked.tools = sourceTools;
    this.#applyToolDefinitions(tracked, recipients);
  }

  // The draft's "apply tool definitions", for the ToolSources of a window that an update is for.
  #applyToolDefinitions(
    tracked: TrackedWindow,
    recipients: Iterable<ToolSourceState> = tracked.toolSources,
  ): void {
    const ownWindow = activeWindow(this.#document);
    if (!ownWindow) {
      return;
    }
    const ownOrigin = originOf(ownWindow);
    const sourceTools = tracked.tools;
    // A change handler can stop a ToolSource that comes later in the list.
    for (const state of Array.from(recipients)) {
      if (!tracked.toolSources.has(state)) {
        continue;
      }
      // A document's tools are listed for a document of its own origin, and for one that names
      // its origin in fromOrigins. The document has already left out what it does not expose.
      const isListed =
        sourceTools !== undefined &&
        (sourceTools.origin === ownOrigin || state.fromOrigins.includes(sourceTools.origin));
      const listed = isListed ? sourceTools : undefined;

      // Tools are compared by tool id, not by name: one that was registered again is new. While
      // they are the same, the ToolSource keeps its Tool objects and no event is fired.
      const toolIds = listed?.tools.map((tool) => tool.id) ?? [];
      const isUnchanged =
        toolIds.length === state.toolIds.length &&
        toolIds.every((toolId, index) => toolId === state.toolIds[index]);
      if (isUnchanged) {
        continue;
      }
      const tools = listed?.tools.map((tool) => createTool(listed, tool, this)) ?? [];
      state.tools = Object.freeze(tools);
      state.toolIds = toolIds;
      state.target.dispatchEvent(new Event("change"));
    }
  }

  // The draft's "stop observing".
  #stopObserving(state: ToolSourceState, fireChange: boolean): void {
    const tracked = this.#tracked.get(state.source);
    if (!tracked?.toolSources.delete(state)) {
      return;
    }
    if (tracked.toolSources.size === 0) {
      tracked.stopTracking();
      this.#tracked.delete(state.source);
    }
    if (state.tools.length === 0) {
      return;
    }
    state.tools = Object.freeze([]);
    state.toolIds = [];
    // `tools` is empty at once, and the event follows the signal's own abort event.
    if (fireChange) {
      queueTask(() => state.target.dispatchEvent(new Event("change")));
    }
  }
}

// Invokes the execute callback without a receiver. If the caller aborts, a later task aborts the
// callback's signal, with a default AbortError, unless the callback has settled by then.
async function runCallback(
  execute: WebMCP.ToolExecuteCallback<object>,
  input: object,
  callerSignal: AbortSignal | undefined,
): Promise<PromiseSettledResult<unknown>> {
  const controller = new AbortController();
  let settled = false;
  const abort = (): void =>
    queueTask(() => {
      if (!settled) {
        controller.abort();
      }
    });
  const stopForwarding = addAbortSteps(callerSignal, abort);
  // An abort before the callback starts does not keep it from running.
  if (callerSignal?.aborted) {
    abort();
  }
  try {
    return { status: "fulfilled", value: await execute(input, { signal: controller.signal }) };
  } catch (reason) {
    return { status: "rejected", reason };
  } finally {
    settled = true;
    stopForwarding();
  }
}

// Settles Tool.execute() in the caller's realm. An async function's promise comes from %Promise%,
// whatever the page has done to Promise.
async function deliver(execution: Promise<ExecutionOutcome>): Promise<unknown> {
  const outcome = await execution;
  if ("rejection" in outcome) {
    throw createToolExecutionError(outcome.rejection);
  }
  const { result } = outcome;
  return "json" in result ? JSON.parse(result.json) : result.clone;
}

// Description, then inputSchema, then outputSchema: the draft's order.
function serializeProperties(properties: ToolProperties): NaturalLanguageMetadata {
  // Stripping leading and trailing ASCII whitespace leaves nothing only when every
  // character is ASCII whitespace.
  if (/^[\t\n\f\r ]*$/u.test(properties.description)) {
    throw new NativeDOMException(
      "A tool description cannot be empty or only ASCII whitespace",
      "InvalidStateError",
    );
  }
  return {
    ...properties,
    inputSchema: serializeJSONObject(
      properties.inputSchema,
      "naturalLanguageProperties.inputSchema",
    ),
    outputSchema: serializeJSONObject(
      properties.outputSchema,
      "naturalLanguageProperties.outputSchema",
    ),
  };
}

function isExposedTo(tool: StoredTool, ownerOrigin: string, observerOrigin: string): boolean {
  return ownerOrigin === observerOrigin || tool.exposedTo.includes(observerOrigin);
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
