/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  executionError,
  isExecutionError,
  readReply,
  readRequest,
  readWindowMessage,
  send,
  windowMessage,
  type ClonedReason,
  type ExecutionFailure,
  type ExecutionOutcome,
  type ToolMetadata,
  type ToolValue,
} from "./messages.js";
import type { ToolState } from "./tool.js";
import { addAbortSteps, isWindow, originOf } from "./webidl.js";

/** The tools that the document in a window exposes to this one. */
export interface SourceTools {
  // Identifies the document, so a window that has navigated is not mistaken for it.
  documentId: string;
  // The serialized origin of the document.
  origin: string;
  source: Window;
  // The document, when this one can read it; a cross-origin one cannot be read.
  sourceDocument: Document | undefined;
  tools: ToolMetadata[];
}

interface Handlers {
  // The tools this document exposes to a document of `observerOrigin`.
  exposedTools(observerOrigin: string): ToolMetadata[];
  execute(
    callerOrigin: string,
    toolId: string,
    input: ToolValue,
    signal: AbortSignal,
  ): Promise<ExecutionOutcome>;
}

interface Channel {
  port: MessagePort;
  // The origin of the document that answered, as the browser reported it.
  origin: string;
}

// An open exchange with the document in another window.
interface Session {
  peer: Window;
  // The peer's browsing context was discarded: its iframe was removed, or its window closed.
  discarded(): void;
  // This document was unloaded.
  unloaded(): void;
}

// A document that tracks this one's tools.
interface Subscriber {
  port: MessagePort;
  origin: string;
  // The ids of the tools in the list it was sent last.
  toolIds: string | undefined;
  // The waits for it to apply each list whose deadline has not passed, oldest first.
  unapplied: BoundedWait<true>[];
  // The lists it has yet to apply whose deadline has passed. Updates do not wait for it meanwhile.
  overdue: number;
  stopWatching(): void;
}

// A wait for another document, which ends at the deadline if it does not answer before.
interface BoundedWait<Answer> {
  // The answer, or undefined if the wait ended without one.
  ended: Promise<Answer | undefined>;
  end(answer?: Answer): void;
}

// Bounds each wait for another document: a handshake, the first request after it, and a tracking
// document applying an update. A tool's callback has no deadline.
const deadline = 500;
// How long a tracked window that did not answer is left alone, which doubles each time.
const minRetryDelay = 1000;
const maxRetryDelay = 30_000;

/**
 * A document's connection to the polyfills of other documents. Documents find each other with
 * window messages that carry no data, then talk over a MessagePort, which reaches only the
 * document that answered, even after its window navigates.
 */
export class FrameBridge {
  readonly #document: Document;
  readonly #documentId: string;
  readonly #window: Window;
  readonly #handlers: Handlers;
  // The steps that take each "ready" message this document waits for, by id.
  readonly #handshakes = new Map<string, (event: MessageEvent<unknown>) => void>();
  readonly #sessions = new Set<Session>();
  readonly #subscribers = new Set<Subscriber>();
  // The windows this document tracks, each with the steps that connect to its current document.
  readonly #tracked = new Map<Window, () => void>();
  // Settle when a document that connected has sent its request, or missed the deadline for it.
  readonly #connecting = new Set<Promise<unknown>>();
  // Settles once the documents of this agent have read this one's latest announcement.
  #announced: Promise<unknown>;
  #monitor: number | undefined;
  #hidden = false;

  constructor(view: Window, documentId: string, handlers: Handlers) {
    this.#window = view;
    this.#document = view.document;
    this.#documentId = documentId;
    this.#handlers = handlers;
    this.#listen();
    // document.open() keeps the document but removes its children and its window's listeners.
    new MutationObserver(() => this.#listen()).observe(this.#document, { childList: true });
    this.#announced = this.#announce();
  }

  /**
   * Tracks the tools that the documents of `source` expose to this one, across navigations.
   * Calls `update` with each new list, and with undefined once a document is gone.
   * Returns the steps that stop tracking.
   */
  track(source: Window, update: (tools: SourceTools | undefined) => void): () => void {
    let port: MessagePort | undefined;
    let attempts = 0;
    // A new document announces itself, which connects sooner. The retry covers a missed deadline,
    // and a document whose announcement cannot reach this window.
    let retry: number | undefined;

    const disconnect = (): void => {
      this.#window.clearTimeout(retry);
      if (port) {
        cancelPort(port);
        port = undefined;
      }
    };
    const connect = (retryDelay = minRetryDelay): void => {
      disconnect();
      const attempt = ++attempts;
      this.#open(source).then(
        (channel) => {
          // A newer attempt, or stop(), replaced this one while it was opening.
          if (attempt !== attempts) {
            cancelPort(channel.port);
            return;
          }
          port = channel.port;
          port.onmessage = (event: MessageEvent<unknown>) => {
            const reply = readReply(event.data);
            if (reply?.kind === "error") {
              // The document was unloaded.
              disconnect();
              retry = this.#window.setTimeout(connect, minRetryDelay);
              update(undefined);
              return;
            }
            if (reply?.kind === "tools") {
              update({
                documentId: reply.documentId,
                origin: channel.origin,
                source,
                sourceDocument: readDocument(source, channel.origin === originOf(this.#window)),
                tools: reply.tools,
              });
            }
            // The document waits for this, even if the list could not be read.
            send(channel.port, { kind: "applied" });
          };
          send(port, { kind: "observe" });
        },
        () => {
          // No document with the polyfill answered, or it was too busy to answer in time.
          if (attempt === attempts) {
            const nextDelay = Math.min(retryDelay * 2, maxRetryDelay);
            retry = this.#window.setTimeout(connect, retryDelay, nextDelay);
          }
        },
      );
    };
    const stop = (): void => {
      attempts++;
      disconnect();
      stopWatching();
      this.#tracked.delete(source);
    };
    // A discarded browsing context never has another document.
    const stopWatching = this.#watch(
      source,
      () => {
        stop();
        update(undefined);
      },
      disconnect,
    );

    this.#tracked.set(source, connect);
    connect();
    return stop;
  }

  /**
   * Sends this document's tools to the documents that track it. Resolves once each has applied
   * them or missed the deadline, as the draft queues those tasks before the task that resolves a
   * registration.
   */
  async notify(): Promise<void> {
    // A ToolSource that was created before this update may still be connecting. Window messages
    // arrive in the order they were posted, so a message to this window follows the connection
    // message of any ToolSource that a script of this agent has already created, or that connects
    // because this document announced itself.
    await this.#announced;
    await this.#takeTurn();

    await Promise.all(this.#connecting);
    const waits = [];
    for (const subscriber of this.#subscribers) {
      this.#sendTools(subscriber);
      if (subscriber.overdue === 0) {
        // Lists are applied in order, so the last one ends the wait for all.
        waits.push(subscriber.unapplied.at(-1)?.ended);
      }
    }
    await Promise.all(waits);
  }

  /** Executes a tool of the document that `target` held when its tools were listed. */
  execute(
    target: Window,
    { origin, documentId, id: toolId }: ToolState,
    input: ToolValue,
    signal: AbortSignal | undefined,
  ): Promise<ExecutionOutcome> {
    return new Promise((resolve, reject) => {
      // The draft only executes tools within one traversable navigable: this frame tree.
      if (!this.#inTree(target)) {
        reject(executionError("InvalidStateError"));
        return;
      }

      let port: MessagePort | undefined;
      let finished = false;
      // Set once the tool has rejected, while its reason is still on the way.
      let rejectionMessage: string | undefined;

      const finish = (settle: () => void): void => {
        if (finished) {
          return;
        }
        finished = true;
        stopWatching();
        removeAbortSteps();
        port?.close();
        settle();
      };
      const fail = (error: unknown): void => {
        if (port) {
          cancelPort(port);
        }
        finish(() => reject(error));
      };
      const finishRejection = (message: string, reason: ClonedReason | null): void => {
        finish(() => resolve({ rejection: { message, reason } }));
      };
      const targetUnloaded = (): void => fail(executionError("AbortError"));
      const stopWatching = this.#watch(target, targetUnloaded, targetUnloaded);
      const removeAbortSteps = addAbortSteps(signal, fail);

      const run = (channel: Channel): void => {
        port = channel.port;
        // A Tool's origin is its registering document's, so another origin means that document is
        // gone. The one that took its place must not get the input.
        if (channel.origin !== origin) {
          fail(executionError("InvalidStateError"));
          return;
        }
        port.onmessage = (event: MessageEvent<unknown>) => {
          const reply = readReply(event.data);
          if (rejectionMessage !== undefined) {
            finishRejection(rejectionMessage, reply?.kind === "reason" ? reply.reason : null);
          } else if (reply?.kind === "rejected") {
            rejectionMessage = reply.message;
          } else if (reply?.kind === "result" && "json" in reply.value === "json" in input) {
            // A tool that was sent JSON answers with JSON, and any other with a structured clone.
            finish(() => resolve({ result: reply.value }));
          } else {
            fail(executionError(reply?.kind === "error" ? reply.name : "OperationError"));
          }
        };
        port.onmessageerror = () => {
          // Only a structured clone can fail to deserialize: the reason a tool rejected with,
          // which the caller then does without, or a tool's result.
          if (rejectionMessage !== undefined) {
            finishRejection(rejectionMessage, null);
          } else {
            fail(executionError("DataCloneError"));
          }
        };
        send(port, { kind: "execute", documentId, toolId, input });
        // The caller aborted meanwhile: the tool still runs, then sees its signal aborted.
        if (finished) {
          cancelPort(port);
        }
      };
      this.#open(target).then(run).catch(fail);
    });
  }

  // Opens a port to the document in `target`. If none with the polyfill answers in time, a Tool's
  // document is gone, since it answered before: the error is what Tool.execute() rejects with.
  async #open(target: Window): Promise<Channel> {
    if (this.#hidden) {
      throw executionError("InvalidStateError");
    }
    const id = crypto.randomUUID();
    const { port1, port2 } = new MessageChannel();
    // The document's origin is unknown until it answers, and this message carries only the id.
    target.postMessage(windowMessage("connect", id), "*", [port2]);
    // If this document is unloaded meanwhile, a target that is still busy must find a closed port.
    const cancel = (): void => cancelPort(port1);
    const stopWatching = this.#watch(target, cancel, cancel);
    const answer = await this.#ready(target, id);
    stopWatching();
    // Two opaque origins both serialize as "null", and are never the same origin.
    if (!answer || answer.origin === "null") {
      cancelPort(port1);
      throw executionError("InvalidStateError");
    }
    return { port: port1, origin: answer.origin };
  }

  // Resolves once this window has received the messages that were posted to it before.
  #takeTurn(): Promise<unknown> {
    const id = crypto.randomUUID();
    this.#window.postMessage(windowMessage("ready", id), "*");
    return this.#ready(this.#window, id);
  }

  // Resolves with the "ready" message from `source` that has this id, or with undefined at the
  // deadline: `source` may not answer, and an earlier listener of the page can stop the message.
  async #ready(source: Window, id: string): Promise<MessageEvent<unknown> | undefined> {
    const wait = boundedWait<MessageEvent<unknown>>();
    this.#handshakes.set(id, (event) => {
      if (event.source === source) {
        wait.end(event);
      }
    });
    const answer = await wait.ended;
    this.#handshakes.delete(id);
    return answer;
  }

  // Adding a listener that is still there has no effect.
  #listen(): void {
    this.#window.addEventListener("message", this.#receive, true);
    this.#window.addEventListener("pagehide", this.#hide);
    this.#window.addEventListener("pageshow", this.#show);
  }

  readonly #hide = (event: PageTransitionEvent): void => {
    // A page can dispatch an event of its own with this name.
    if (event.isTrusted) {
      this.#hidden = true;
      for (const session of this.#sessions) {
        session.unloaded();
      }
    }
  };

  readonly #show = (event: PageTransitionEvent): void => {
    // Only a restore from the back/forward cache follows pagehide.
    if (event.isTrusted && event.persisted) {
      this.#hidden = false;
      this.#announced = this.#announce();
      for (const connect of this.#tracked.values()) {
        connect();
      }
    }
  };

  readonly #receive = (event: MessageEvent<unknown>): void => {
    const message = readWindowMessage(event.data);
    // A Window keeps its listeners when its initial about:blank document is replaced; the
    // message is then for the new document's bridge.
    if (!message || !activeWindow(this.#document)) {
      return;
    }
    // Protocol traffic must not reach the application's listeners, one-shot ones included.
    event.stopImmediatePropagation();
    const source = event.source;
    if (!event.isTrusted || !isWindow(source)) {
      return;
    }
    if (message.kind === "ready") {
      const handshake = this.#handshakes.get(message.id);
      if (handshake) {
        handshake(event);
      } else {
        // A tracked document that was too busy to answer in time can answer now.
        this.#tracked.get(source)?.();
      }
      return;
    }
    // An opaque origin cannot be named by exposedToOrigins or fromOrigins.
    if (event.origin === "null" || this.#hidden) {
      return;
    }
    if (message.kind === "announce") {
      this.#tracked.get(source)?.();
      return;
    }
    const [port] = event.ports;
    if (message.kind === "connect" && message.id && port && event.ports.length === 1) {
      this.#accept(source, event.origin, message.id, port);
    }
  };

  #accept(source: Window, origin: string, id: string, port: MessagePort): void {
    const controller = new AbortController();
    let requested = false;
    // A requester that sends nothing holds up updates only until the deadline.
    const connecting = boundedWait();
    this.#connecting.add(connecting.ended);
    void connecting.ended.then(() => this.#connecting.delete(connecting.ended));

    const close = (): void => {
      connecting.end();
      stopWatching();
      port.close();
    };
    const cancel = (): void => {
      controller.abort();
      close();
    };
    const fail = (name: ExecutionFailure): void => {
      send(port, { kind: "error", name });
      cancel();
    };
    // This document unloading ends the request; if the requester left, no one reads the answer.
    const stopWatching = this.#watch(source, cancel, () => fail("AbortError"));

    const execute = async (toolId: string, input: ToolValue): Promise<void> => {
      try {
        const outcome = await this.#handlers.execute(origin, toolId, input, controller.signal);
        if ("result" in outcome) {
          send(port, { kind: "result", value: outcome.result });
        } else {
          send(port, { kind: "rejected", message: outcome.rejection.message });
          send(port, { kind: "reason", reason: outcome.rejection.reason });
        }
        close();
      } catch (error) {
        fail(isExecutionError(error) ? error.name : "OperationError");
      }
    };

    port.onmessage = (event: MessageEvent<unknown>) => {
      const request = readRequest(event.data);
      if (request?.kind === "cancel") {
        cancel();
        return;
      }
      // A port takes one request: a repeat must not run the callback again.
      if (requested) {
        return;
      }
      requested = true;
      connecting.end();
      if (request?.kind === "observe") {
        // Tracking outlives this exchange; the subscriber has its own watch on the window.
        stopWatching();
        this.#subscribe(source, origin, port);
      } else if (request?.kind !== "execute") {
        fail("OperationError");
      } else if (!this.#inTree(source) || request.documentId !== this.#documentId) {
        // In the second case, the window held another document when the tool was registered.
        fail("InvalidStateError");
      } else {
        void execute(request.toolId, request.input);
      }
    };
    // Only a tool's input can fail to deserialize.
    port.onmessageerror = () => fail("DataCloneError");
    source.postMessage(windowMessage("ready", id), origin);
  }

  #subscribe(source: Window, origin: string, port: MessagePort): void {
    const subscriber: Subscriber = {
      port,
      origin,
      toolIds: undefined,
      unapplied: [],
      overdue: 0,
      stopWatching: this.#watch(
        source,
        () => this.#unsubscribe(subscriber),
        () => {
          // The next document of this window has no tools until it registers some.
          send(port, { kind: "error", name: "AbortError" });
          this.#unsubscribe(subscriber);
        },
      ),
    };
    // The handler of #accept() would close the port and leave the subscriber.
    port.onmessageerror = null;
    port.onmessage = (event: MessageEvent<unknown>) => {
      const request = readRequest(event.data);
      if (request?.kind === "cancel") {
        this.#unsubscribe(subscriber);
      } else if (request?.kind === "applied") {
        // Lists are applied in order, so the overdue ones come first.
        if (subscriber.overdue > 0) {
          subscriber.overdue--;
        } else {
          subscriber.unapplied.shift()?.end(true);
        }
      }
    };
    this.#subscribers.add(subscriber);
    this.#sendTools(subscriber);
  }

  #unsubscribe(subscriber: Subscriber): void {
    this.#subscribers.delete(subscriber);
    subscriber.stopWatching();
    subscriber.port.close();
    for (const wait of subscriber.unapplied) {
      wait.end();
    }
  }

  // Sends a subscriber the tools it is exposed to, unless it has them: a message for every update
  // would tell it that other tools exist.
  #sendTools(subscriber: Subscriber): void {
    const tools = this.#handlers.exposedTools(subscriber.origin);
    const toolIds = tools.map((tool) => tool.id).join();
    if (toolIds === subscriber.toolIds) {
      return;
    }
    subscriber.toolIds = toolIds;
    const wait = boundedWait<true>();
    void wait.ended.then((applied) => {
      // Waits end in the order they began, so one that ends unanswered is the oldest.
      if (!applied) {
        subscriber.unapplied.shift();
        subscriber.overdue++;
      }
    });
    subscriber.unapplied.push(wait);
    send(subscriber.port, { kind: "tools", documentId: this.#documentId, tools });
  }

  // Whether `peer` is another window of this document's frame tree.
  #inTree(peer: Window): boolean {
    return !peer.closed && peer !== this.#window && peer.top === this.#window.top;
  }

  // Tells the windows that may track this one that it holds a new document with the polyfill.
  // Messages that one agent posts are read in order, so a turn of this window follows the others.
  #announce(): Promise<unknown> {
    for (const peer of reachableWindows(this.#window)) {
      peer.postMessage(windowMessage("announce"), "*");
    }
    return this.#takeTurn();
  }

  // Reports the end of an exchange with `peer`; returns the steps that stop watching. No event
  // reports a removed iframe, so one shared interval polls the peers. Tracking is an exchange that
  // lasts, so the interval runs in both documents for as long as one tracks the other.
  #watch(peer: Window, discarded: () => void, unloaded: () => void): () => void {
    const session: Session = { peer, discarded, unloaded };
    this.#sessions.add(session);
    if (this.#monitor === undefined) {
      this.#monitor = this.#window.setInterval(() => {
        for (const open of this.#sessions) {
          if (open.peer.closed) {
            this.#sessions.delete(open);
            open.discarded();
          }
        }
      }, 100);
    }
    return () => {
      this.#sessions.delete(session);
      if (this.#sessions.size === 0) {
        this.#window.clearInterval(this.#monitor);
        this.#monitor = undefined;
      }
    };
  }
}

// The time has two halves: a long task of this document can use up the first, and what arrived
// meanwhile is then read before the second ends.
function boundedWait<Answer = never>(): BoundedWait<Answer> {
  const { promise, resolve } = Promise.withResolvers<Answer | undefined>();
  const end = (answer?: Answer): void => {
    clearTimeout(timer);
    resolve(answer);
  };
  let timer = setTimeout(() => {
    timer = setTimeout(end, deadline / 2);
  }, deadline / 2);
  return { ended: promise, end };
}

// Ends an exchange that this document opened.
function cancelPort(port: MessagePort): void {
  send(port, { kind: "cancel" });
  port.close();
}

export function activeWindow(owner: Document): Window | undefined {
  const view = owner.defaultView;
  return view && !view.closed && view.document === owner ? view : undefined;
}

// The windows that are likely to track `view`: the others of its frame tree, and its opener.
// Indexed access omits frames inside shadow trees. A window that this misses finds the document in
// `view` within 30 s, when it next tries to connect.
function reachableWindows(view: Window): Set<Window> {
  const found = new Set<Window>([view.top!, view]);
  // A page can replace `parent` and `opener` with any value.
  if (isWindow(view.parent)) {
    found.add(view.parent);
  }
  // Also visits the windows that are added on the way.
  for (const frame of found) {
    for (let index = 0; index < frame.length; index++) {
      const child = frame[index];
      if (child) {
        found.add(child);
      }
    }
  }
  const opener: unknown = view.opener;
  if (isWindow(opener)) {
    found.add(opener);
  }
  found.delete(view);
  return found;
}

// WebKit reports a blocked cross-origin access even when the error is caught, so a window is
// read only when the origins say the read can succeed.
function readDocument(view: Window, sameOrigin: boolean): Document | undefined {
  if (!sameOrigin) {
    return undefined;
  }
  try {
    return view.document;
  } catch {
    return undefined;
  }
}
