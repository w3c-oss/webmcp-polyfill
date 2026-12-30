/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

// Web IDL's JavaScript binding, for interfaces that script implements: argument conversion,
// promise handling, abort steps, interface objects and event handler attributes. Also the platform
// objects and Window reads that a page's later changes must not affect.

// Captured for code that runs after load: author changes to Promise and Object must not reach
// Web IDL promise conversion or reactions. defineInterface() runs at module load, so it uses
// Object.defineProperty directly.
const NativePromise = Promise;
const promiseThen = Promise.prototype.then;
const defineProperty = Object.defineProperty;

// Detached windows may stop exposing these bindings.
export const NativeDOMException = globalThis.DOMException;
export const nativeStructuredClone = globalThis.structuredClone;

// Web IDL defines the attributes of a [Global] interface on the object itself. `origin` is
// [Replaceable]: a page's global variable of that name takes its place.
const getClosed = Object.getOwnPropertyDescriptor(globalThis, "closed")?.get;
const getOrigin = Object.getOwnPropertyDescriptor(globalThis, "origin")?.get;

export function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

// A cross-origin window allows `closed`, whose getter checks that its receiver is a Window.
export function isWindow(value: unknown): value is Window {
  // Web IDL reads a null or undefined receiver as the realm's global object.
  if (!getClosed || value == null) {
    return false;
  }
  try {
    Reflect.apply(getClosed, value, []);
    return true;
  } catch {
    return false;
  }
}

/**
 * The serialized origin of a window of this realm. If the page replaced `origin` before this
 * script loaded, only its URL tells, which has no origin for a document such as about:srcdoc.
 */
export function originOf(view: Window): string {
  return getOrigin ? Reflect.apply(getOrigin, view, []) : view.location.origin;
}

// https://webidl.spec.whatwg.org/#es-dictionary
export function readDictionary(value: unknown): Record<PropertyKey, unknown> {
  if (value == null) {
    // Every member is missing, whatever the page added to Object.prototype.
    return { __proto__: null };
  }
  if (!isObject(value)) {
    throw new TypeError("Expected a dictionary");
  }
  // SAFETY: the object check permits property reads; each member still needs conversion.
  return value as Record<PropertyKey, unknown>;
}

// https://webidl.spec.whatwg.org/#es-DOMString
export function toDOMString(value: unknown): string {
  if (typeof value === "symbol") {
    throw new TypeError("Cannot convert a Symbol to a string");
  }
  return String(value);
}

// https://webidl.spec.whatwg.org/#es-USVString
export function toUSVString(value: unknown): string {
  return toDOMString(value).toWellFormed();
}

// https://webidl.spec.whatwg.org/#es-enumeration
export function toEnumeration<Value extends string>(
  value: unknown,
  values: readonly Value[],
  name: string,
): Value {
  const string = toDOMString(value);
  const match = values.find((candidate) => candidate === string);
  if (match === undefined) {
    throw new TypeError(`${name} must be one of: ${values.join(", ")}`);
  }
  return match;
}

export function requireMember(value: unknown, name: string): unknown {
  if (value === undefined) {
    throw new TypeError(`${name} is required`);
  }
  return value;
}

export function readAbortSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) {
    return undefined;
  }
  // SAFETY: any() throws for a value that is not an AbortSignal of some realm.
  const signal = value as AbortSignal;
  AbortSignal.any([signal]);
  return signal;
}

/**
 * Runs `steps` with the abort reason when `signal` is aborted, before the author's later `abort`
 * listeners, and before the earlier ones where a capturing listener goes first. Chromium calls a
 * signal's listeners in the order they were added. Returns the steps that remove `steps` again.
 *
 * @see https://dom.spec.whatwg.org/#abortsignal-add
 */
export function addAbortSteps(
  signal: AbortSignal | undefined,
  steps: (reason: unknown) => void,
): () => void {
  if (!signal || signal.aborted) {
    return () => {};
  }
  const listening = new AbortController();
  const run = (): void => {
    // A page can dispatch an event of its own with this name.
    if (!signal.aborted) {
      return;
    }
    listening.abort();
    steps(signal.reason);
  };
  // The dependent signal is aborted next, even if an earlier listener on `signal` stops the event.
  for (const target of [signal, AbortSignal.any([signal])]) {
    target.addEventListener("abort", run, { capture: true, signal: listening.signal });
  }
  return () => listening.abort();
}

// https://webidl.spec.whatwg.org/#js-promise
// Resolving a new promise reads only a thenable's then, as Web IDL's conversion does;
// Promise.resolve() would also read a native promise's constructor. The promise stays private,
// so its own undefined constructor makes then() use %Promise% without a species lookup, like
// PerformPromiseThen.
export function toPromise(value: unknown): Promise<unknown> {
  const promise = new NativePromise((resolve) => resolve(value));
  defineProperty(promise, "constructor", { value: undefined });
  return promise;
}

// https://webidl.spec.whatwg.org/#dfn-perform-steps-once-promise-is-settled
// Reacting to a promise marks it as handled, so a rejection is not reported as unhandled.
export function markAsHandled(promise: Promise<unknown>): void {
  Reflect.apply(promiseThen, promise, [undefined, () => {}]);
}

// https://webidl.spec.whatwg.org/#es-sequence
export function readOriginSequence(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!isObject(value)) {
    throw new TypeError("Origins must be a sequence");
  }
  const getIterator = readDictionary(value)[Symbol.iterator];
  if (typeof getIterator !== "function") {
    throw new TypeError("Origins must be a sequence");
  }
  // Use the cached method and original receiver without reading the method's own properties.
  const iterable = {
    [Symbol.iterator]() {
      const iterator: unknown = Reflect.apply(getIterator, value, []);
      if (!isObject(iterator)) {
        throw new TypeError("Iterator must be an object");
      }
      const next = readDictionary(iterator).next;
      if (typeof next !== "function") {
        throw new TypeError("Iterator next must be a function");
      }
      // Web IDL does not close the iterator when an item's conversion fails.
      return {
        next() {
          return Reflect.apply(next, iterator, []);
        },
      };
    },
  };
  return Array.from(iterable, toUSVString);
}

// https://webidl.spec.whatwg.org/#dfn-create-operation-function
// An operation that returns a promise rejects it where another operation would throw. It returns
// the promise of its steps itself: an async wrapper's would settle microtasks later.
export function promiseOperation<Result>(steps: () => Promise<Result>): Promise<Result> {
  try {
    return steps();
  } catch (error) {
    return rejectWith(error);
  }
}

// An async function's promise comes from %Promise%, whatever the page has done to Promise.
async function rejectWith(reason: unknown): Promise<never> {
  throw reason;
}

/**
 * Makes `prototype` the interface prototype object of a new interface object, and returns that
 * object. Web IDL exposes a non-constructible interface with enumerable prototype members.
 *
 * Every own string-keyed property of `prototype` is a member.
 *
 * @param parent The interface object of the inherited interface, if there is one.
 * @see https://webidl.spec.whatwg.org/#es-interfaces
 */
export function defineInterface(name: string, prototype: object, parent?: object): () => never {
  const interfaceObject = function (): never {
    throw new TypeError("Illegal constructor");
  };
  Object.defineProperty(interfaceObject, "prototype", { value: prototype, writable: false });
  if (parent) {
    Object.setPrototypeOf(interfaceObject, parent);
  }
  Object.defineProperty(prototype, "constructor", {
    value: interfaceObject,
    configurable: true,
    writable: true,
  });
  nameInterface(name, interfaceObject, prototype);
  return interfaceObject;
}

/**
 * Makes a class the interface object of an interface with a constructor, and returns it. The
 * class already has the prototype chain and the `new` requirement that Web IDL asks for.
 *
 * Every own string-keyed property of its prototype is a member.
 *
 * @see https://webidl.spec.whatwg.org/#es-interfaces
 */
export function defineConstructibleInterface<
  Constructor extends abstract new (...args: never) => object,
>(name: string, constructor: Constructor): Constructor {
  nameInterface(name, constructor, constructor.prototype);
  return constructor;
}

function nameInterface(name: string, interfaceObject: object, prototype: object): void {
  // Preserve the public name through minification.
  Object.defineProperty(interfaceObject, "name", { value: name });
  Object.defineProperty(prototype, Symbol.toStringTag, { value: name, configurable: true });
  for (const member of Object.getOwnPropertyNames(prototype)) {
    if (member !== "constructor") {
      Object.defineProperty(prototype, member, { enumerable: true });
    }
  }
}

/**
 * One event handler IDL attribute of an EventTarget: the handler, and the listener that calls it.
 *
 * @see https://html.spec.whatwg.org/multipage/webappapis.html#event-handler-attributes
 */
export class EventHandlerAttribute<Handler extends object> {
  readonly #target: EventTarget;
  readonly #type: string;
  #handler: Handler | null = null;
  readonly #listener = (event: Event): void => {
    const handler: unknown = this.#handler;
    // An EventHandler keeps a non-callable object but never invokes it.
    if (typeof handler !== "function") {
      return;
    }
    const result: unknown = Reflect.apply(handler, this.#target, [event]);
    if (result === false) {
      Event.prototype.preventDefault.call(event);
    }
  };

  /** `type` is the type of the event that the attribute handles: its name without "on". */
  constructor(target: EventTarget, type: string) {
    this.#target = target;
    this.#type = type;
  }

  get value(): Handler | null {
    return this.#handler;
  }

  set value(handler: Handler | null) {
    const previousHandler = this.#handler;
    // [LegacyTreatNonObjectAsNull]: only a non-object becomes null.
    const nextHandler = isObject(handler) ? handler : null;
    // Replacing a handler preserves its listener position; clearing it removes that position.
    if (!previousHandler && nextHandler) {
      this.#target.addEventListener(this.#type, this.#listener);
    }
    if (previousHandler && !nextHandler) {
      this.#target.removeEventListener(this.#type, this.#listener);
    }
    this.#handler = nextHandler;
  }
}
