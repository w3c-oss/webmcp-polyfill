/*!
 * Copyright (c) 2026 World Wide Web Consortium
 * SPDX-License-Identifier: Apache-2.0
 */

// Web IDL's JavaScript binding, for interfaces that script implements: argument conversion,
// promise handling, interface objects and event handler attributes. All of it is generic except
// readOriginSequence(), whose error messages name the origin lists that WebMCP's operations take.

// Captured for code that runs after load: author changes to Promise and Object must not reach
// Web IDL promise conversion or reactions. defineInterface() runs at module load, so it uses
// Object.defineProperty directly.
const NativePromise = Promise;
const promiseThen = Promise.prototype.then;
const defineProperty = Object.defineProperty;

export function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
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
  // SAFETY: any() validates the native brand across realms before we use the signal.
  // Composition also survives stopImmediatePropagation() on the original signal.
  return AbortSignal.any([value as AbortSignal]);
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
  // Preserve the public name through minification.
  Object.defineProperty(interfaceObject, "name", { value: name });
  Object.defineProperty(interfaceObject, "prototype", { value: prototype, writable: false });
  if (parent) {
    Object.setPrototypeOf(interfaceObject, parent);
  }
  Object.defineProperties(prototype, {
    constructor: { value: interfaceObject, configurable: true, writable: true },
    [Symbol.toStringTag]: { value: name, configurable: true },
  });
  for (const member of Object.getOwnPropertyNames(prototype)) {
    if (member !== "constructor") {
      Object.defineProperty(prototype, member, { enumerable: true });
    }
  }
  return interfaceObject;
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
