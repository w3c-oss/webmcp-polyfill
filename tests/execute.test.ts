import { test, expect } from "@playwright/test";
import { defineOutcomeOf } from "./fixtures/outcome-of.js";

// A tool with natural language properties exchanges JSON; one without exchanges structured clones.
const jsonTool = {
  description: "A tool that the browser's agent could call",
  inputSchema: { type: "object" },
  outputSchema: {},
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(defineOutcomeOf);
  await page.goto("/");
  const native = await page.evaluate(() => "toolManager" in window || "ToolSource" in window);
  expect(native).toBe(false);
  await page.addScriptTag({ url: "/auto.js" });
});

test("ignores late results after cancellation, including serialization side effects", async ({
  page,
}) => {
  const outcome = await page.evaluate(async (naturalLanguageProperties) => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const { promise: started, resolve: entered } = Promise.withResolvers<void>();
    const { promise: completion, resolve: finish } = Promise.withResolvers<object>();
    let serialized = false;

    await manager.registerTool({
      name: "late",
      naturalLanguageProperties,
      execute() {
        entered();
        return completion;
      },
    });

    const tool = source.tools[0]!;
    const caller = new AbortController();
    const result = tool.execute({}, { signal: caller.signal }).catch((error) => error);

    await started;
    caller.abort("cancelled");
    await result;
    finish({
      toJSON() {
        serialized = true;
        return {};
      },
    });
    // A registration resolves from a task that follows the ones already queued.
    await manager.registerTool({ name: "settled", execute: () => null });

    return serialized;
  }, jsonTool);

  expect(outcome).toBe(false);
});

test("cancellation during result serialization wins over queued delivery", async ({ page }) => {
  const outcome = await page.evaluate(async (naturalLanguageProperties) => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const caller = new AbortController();
    let callbackSignal: AbortSignal | undefined;

    await manager.registerTool({
      name: "serialization",
      naturalLanguageProperties,
      execute(_input, { signal }) {
        callbackSignal = signal;
        return {
          toJSON() {
            caller.abort("cancelled during serialization");
            return "completed";
          },
        };
      },
    });

    const tool = source.tools[0]!;
    const reason = await tool.execute({}, { signal: caller.signal }).catch((error) => error);
    await manager.registerTool({ name: "settled", execute: () => null });
    return { reason, callbackAborted: callbackSignal?.aborted };
  }, jsonTool);

  expect(outcome).toEqual({
    reason: "cancelled during serialization",
    callbackAborted: false,
  });
});

test("concurrent calls to the same tool have independent cancellation", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const signals: AbortSignal[] = [];
    const { promise: bothStarted, resolve: start } = Promise.withResolvers<void>();
    const { promise: completion, resolve: finish } = Promise.withResolvers<object>();

    await manager.registerTool({
      name: "concurrent",
      execute(_input, { signal }) {
        signals.push(signal);
        if (signals.length === 2) {
          start();
        }
        return completion;
      },
    });

    const tool = source.tools[0]!;
    const caller = new AbortController();
    const first = tool.execute({}, { signal: caller.signal }).catch((error) => error);
    const second = tool.execute({});

    await bothStarted;
    const aborted = new Promise<void>((resolve) => {
      signals[0]!.addEventListener("abort", () => resolve(), { once: true });
    });
    caller.abort("first only");
    await aborted;
    finish({ second: true });
    return {
      first: await first,
      second: await second,
      aborted: signals.map((signal) => signal.aborted),
    };
  });

  expect(outcome).toEqual({
    first: "first only",
    second: { second: true },
    aborted: [true, false],
  });
});

test("executes copied object and array inputs with a fresh callback signal", async ({ page }) => {
  const outcome = await page.evaluate(async (naturalLanguageProperties) => {
    "use strict";
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const input = { nested: { value: 1 } };
    const caller = new AbortController();

    await manager.registerTool({
      name: "echo",
      naturalLanguageProperties,
      execute(args, { signal }) {
        return {
          args,
          fresh: signal instanceof AbortSignal && signal !== caller.signal,
          unbound: this === undefined,
        };
      },
    });

    const tool = source.tools[0]!;
    const pending = tool.execute(input, { signal: caller.signal });
    input.nested.value = 9;
    return [await pending, await tool.execute([1, 2]), await tool.execute()];
  }, jsonTool);

  expect(outcome).toEqual([
    { args: { nested: { value: 1 } }, fresh: true, unbound: true },
    { args: [1, 2], fresh: true, unbound: true },
    { args: {}, fresh: true, unbound: true },
  ]);
});

test("rejects inputs that are not objects and preserves input serialization errors", async ({
  page,
}) => {
  const outcome = await page.evaluate(async (naturalLanguageProperties) => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);

    await manager.registerTool({ name: "json", naturalLanguageProperties, execute: () => null });
    await manager.registerTool({ name: "plain", execute: () => null });

    const errors: Record<string, unknown[]> = {};
    for (const tool of source.tools) {
      const names: unknown[] = (errors[tool.name] = []);
      for (const input of [
        "{}",
        null,
        1,
        {
          toJSON() {
            throw new RangeError("input");
          },
        },
      ]) {
        // @ts-expect-error Exercise primitive inputs from JavaScript callers.
        names.push(await outcomeOf(() => tool.execute(input)));
      }
    }

    return errors;
  }, jsonTool);

  expect(outcome).toEqual({
    json: ["TypeError", "TypeError", "TypeError", "RangeError"],
    // Structured cloning cannot copy a function, and never calls toJSON().
    plain: ["TypeError", "TypeError", "TypeError", "DataCloneError"],
  });
});

test("a tool with natural language properties resolves with a JSON copy of its result", async ({
  page,
}) => {
  const pageErrors: Error[] = [];
  page.on("pageerror", (error) => pageErrors.push(error));
  // Nothing checks a result against outputSchema, which most of these contradict.
  const properties = { ...jsonTool, outputSchema: { type: "object" } };
  const outcome = await page.evaluate(async (naturalLanguageProperties) => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const circular = {};
    Object.assign(circular, { self: circular });
    const returned = { success: true, when: new Date(0), skipped: undefined };
    const results: Record<string, unknown> = {
      string: "hello",
      null: null,
      number: 42,
      array: [1, "two", null],
      object: returned,
      undefined: undefined,
      circular,
      bigint: 1n,
      function: () => {},
      toJSON: {
        toJSON() {
          throw new RangeError("result");
        },
      },
    };

    await manager.registerTool({
      name: "x",
      naturalLanguageProperties,
      execute: ({ value }) => results[String(value)],
    });

    const tool = source.tools[0]!;
    const output: Record<string, unknown> = {};
    for (const value of Object.keys(results)) {
      try {
        output[value] = await tool.execute({ value });
      } catch (error) {
        if (!(error instanceof DOMException)) {
          throw error;
        }
        output[value] = `${error.name}: ${error.message}`;
      }
    }

    return { output, copied: output.object !== returned };
  }, properties);

  const unserializable = "OperationError: Tool execution failed.";
  expect(outcome).toEqual({
    output: {
      string: "hello",
      null: null,
      number: 42,
      array: [1, "two", null],
      object: { success: true, when: "1970-01-01T00:00:00.000Z" },
      // JSON cannot represent undefined, which a callback that returns nothing fulfills with.
      undefined: null,
      circular: unserializable,
      bigint: unserializable,
      function: unserializable,
      toJSON: unserializable,
    },
    copied: true,
  });
  expect(pageErrors).toEqual([]);
});

test("a tool without natural language properties exchanges structured clones", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const received: unknown[] = [];
    await manager.registerTool({
      name: "clone",
      execute(input) {
        received.push(input);
        return input;
      },
    });
    await manager.registerTool({ name: "function", execute: () => () => {} });
    await manager.registerTool({ name: "nothing", execute: () => undefined });
    const [clone, returnsFunction, returnsNothing] = source.tools;

    const input: { map: Map<string, Date>; self?: unknown } = {
      map: new Map([["when", new Date(5)]]),
    };
    input.self = input;
    // Structured cloning copies enumerable own properties, and never calls toJSON().
    Object.defineProperty(input, "toJSON", {
      value() {
        throw new Error("Called toJSON()");
      },
    });
    const result: unknown = await clone!.execute(input);
    const describe = (value: unknown) => {
      // SAFETY: a value without these members fails the test.
      const copy = value as typeof input;
      return {
        copied: copy !== input,
        cyclic: copy.self === copy,
        when: copy.map.get("when")!.getTime(),
      };
    };
    return {
      input: describe(received[0]),
      result: describe(result),
      resultIsNotInput: result !== received[0],
      // A function cannot be cloned: as input it fails in execute(), as a result in the tool.
      functionInput: await outcomeOf(() => clone!.execute({ value: () => {} })),
      calls: received.length,
      functionResult: await outcomeOf(() => returnsFunction!.execute()),
      undefinedResult: await returnsNothing!.execute().then((value: unknown) => typeof value),
      // An array is an object, so it is a valid input, and it may hold what JSON cannot.
      array: await outcomeOf(() => clone!.execute([1n])),
    };
  });

  const copy = { copied: true, cyclic: true, when: 5 };
  expect(outcome).toEqual({
    input: copy,
    result: copy,
    resultIsNotInput: true,
    functionInput: "DataCloneError",
    calls: 1,
    functionResult: "OperationError",
    undefinedResult: "undefined",
    array: "resolved",
  });
});

test("a callback that rejects or throws rejects the call with a ToolExecutionError", async ({
  page,
}) => {
  const pageErrors: Error[] = [];
  page.on("pageerror", (error) => pageErrors.push(error));
  const outcome = await page.evaluate(async (naturalLanguageProperties) => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const reason = new RangeError("out of range");

    await manager.registerTool({
      name: "rejects",
      naturalLanguageProperties,
      execute: () => Promise.reject(reason),
    });
    await manager.registerTool({
      name: "throws",
      execute() {
        throw reason;
      },
    });

    const outcomes: Record<string, unknown> = {};
    for (const tool of source.tools) {
      const error: unknown = await tool.execute({}).then(
        () => "resolved",
        (rejection: unknown) => rejection,
      );
      if (!(error instanceof ToolExecutionError)) {
        throw new Error(`${tool.name} did not reject with a ToolExecutionError`);
      }
      const cause: unknown = error.cause;
      outcomes[tool.name] = {
        isDOMException: error instanceof DOMException,
        prototype: Object.getPrototypeOf(error) === ToolExecutionError.prototype,
        name: error.name,
        message: error.message,
        code: error.code,
        causeIsRangeError: cause instanceof RangeError,
        causeMessage: cause instanceof Error && cause.message,
        causeIsCopy: cause !== reason,
        sameCauseEachRead: error.cause === cause,
      };
    }
    return outcomes;
  }, jsonTool);

  const rejection = {
    isDOMException: true,
    prototype: true,
    name: "ToolExecutionError",
    message: "out of range",
    code: 0,
    causeIsRangeError: true,
    causeMessage: "out of range",
    causeIsCopy: true,
    sameCauseEachRead: true,
  };
  expect(outcome).toEqual({ rejects: rejection, throws: rejection });
  expect(pageErrors).toEqual([]);
});

test("a ToolExecutionError's message is the reason's message, or else its string conversion", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const reasons: Record<string, unknown> = {
      error: new Error("boom"),
      domException: new DOMException("denied", "NotAllowedError"),
      string: "plain string",
      number: 42,
      null: null,
      undefined: undefined,
      object: { code: 7 },
      messageProperty: { message: "custom" },
      numericMessage: { message: 5 },
      undefinedMessage: { message: undefined, toString: () => "converted" },
      // ToString throws for a Symbol, and a Symbol cannot be cloned.
      symbol: Symbol("reason"),
      symbolMessage: { message: Symbol("message") },
      throwingMessage: {
        get message() {
          throw new Error("message getter");
        },
        toString: () => "unused",
      },
      throwingToString: {
        toString() {
          throw new Error("toString");
        },
      },
      function: Object.assign(() => {}, { message: "from a function" }),
    };

    await manager.registerTool({
      name: "rejects",
      execute: ({ reason }) => Promise.reject(reasons[String(reason)]),
    });

    const tool = source.tools[0]!;
    const output: Record<string, unknown> = {};
    for (const reason of Object.keys(reasons)) {
      const error: unknown = await tool
        .execute({ reason })
        .catch((rejection: unknown) => rejection);
      if (!(error instanceof ToolExecutionError)) {
        throw new Error(`${reason} did not reject with a ToolExecutionError`);
      }
      const cause: unknown = error.cause;
      let described: unknown = cause;
      if (cause instanceof DOMException) {
        described = `DOMException ${cause.name}: ${cause.message}`;
      } else if (cause instanceof Error) {
        described = `${cause.name}: ${cause.message}`;
      } else if (cause === undefined) {
        described = "undefined";
      }
      output[reason] = [error.message, described];
    }
    return output;
  });

  expect(outcome).toEqual({
    error: ["boom", "Error: boom"],
    domException: ["denied", "DOMException NotAllowedError: denied"],
    string: ["plain string", "plain string"],
    number: ["42", 42],
    null: ["null", null],
    undefined: ["undefined", "undefined"],
    object: ["[object Object]", { code: 7 }],
    messageProperty: ["custom", { message: "custom" }],
    numericMessage: ["5", { message: 5 }],
    // An undefined message leaves the reason itself to convert; its function cannot be cloned.
    undefinedMessage: ["converted", "undefined"],
    symbol: ["", "undefined"],
    symbolMessage: ["", "undefined"],
    throwingMessage: ["", "undefined"],
    throwingToString: ["", "undefined"],
    function: ["from a function", "undefined"],
  });
});

test("a ToolExecutionError's cause is a structured clone without any Error's stack", async ({
  page,
  browserName,
}) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    class CustomError extends Error {
      override name = "CustomError";
      detail = "dropped";
    }
    const withStack = (message: string): Error => {
      const error = new TypeError(message);
      if (!error.stack) {
        throw new Error("The reason has no stack to remove");
      }
      return error;
    };
    const listWithMember = Object.assign([withStack("in an array")], {
      member: withStack("in an array's member"),
    });
    const reasons: Record<string, unknown> = {
      custom: new CustomError("custom"),
      nested: new Error("outer", { cause: withStack("inner") }),
      containers: {
        list: listWithMember,
        map: new Map([["key", withStack("in a map")]]),
        set: new Set([withStack("in a set")]),
        plain: { deep: withStack("in an object") },
      },
    };

    await manager.registerTool({
      name: "rejects",
      execute: ({ reason }) => Promise.reject(reasons[String(reason)]),
    });
    const tool = source.tools[0]!;
    const causeOf = async (reason: string): Promise<unknown> => {
      const error: unknown = await tool
        .execute({ reason })
        .catch((rejection: unknown) => rejection);
      if (!(error instanceof ToolExecutionError)) {
        throw new Error(`${reason} did not reject with a ToolExecutionError`);
      }
      return error.cause;
    };
    const describe = (error: unknown): string => {
      if (!(error instanceof Error)) {
        return "not an Error";
      }
      return error.stack ? "has a stack" : `${error.name}: ${error.message}`;
    };

    const custom = await causeOf("custom");
    const nested = await causeOf("nested");
    // SAFETY: describe() checks each value that is read through this shape.
    const containers = (await causeOf("containers")) as {
      list: unknown[] & { member: unknown };
      map: Map<string, unknown>;
      set: Set<unknown>;
      plain: { deep: unknown };
    };
    return {
      custom: describe(custom),
      // Structured cloning keeps an Error's name only when it is a standard one.
      customIsPlainError: Object.getPrototypeOf(custom) === Error.prototype,
      customDetail: Object.hasOwn(Object(custom), "detail"),
      nested: describe(nested),
      nestedCause: describe(nested instanceof Error ? nested.cause : undefined),
      list: describe(containers.list[0]),
      listMember: describe(containers.list.member),
      map: describe(containers.map.get("key")),
      set: describe(Array.from(containers.set)[0]),
      plain: describe(containers.plain.deep),
    };
  });

  expect(outcome).toEqual({
    custom: "Error: custom",
    customIsPlainError: true,
    customDetail: false,
    nested: "Error: outer",
    // WebKit's structured clone drops an Error's cause.
    nestedCause: browserName === "webkit" ? "not an Error" : "TypeError: inner",
    list: "TypeError: in an array",
    listMember: "TypeError: in an array's member",
    map: "TypeError: in a map",
    set: "TypeError: in a set",
    plain: "TypeError: in an object",
  });
});

test("a tool that rejects with another tool's ToolExecutionError passes it on as the cause", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    let innerError: unknown;

    await manager.registerTool({
      name: "inner",
      execute: () => Promise.reject(new DOMException("inner refused", "NotFoundError")),
    });
    await manager.registerTool({
      name: "outer",
      async execute() {
        const inner = source.tools.find((tool) => tool.name === "inner")!;
        try {
          return await inner.execute({});
        } catch (error) {
          innerError = error;
          throw error;
        }
      },
    });

    const outer = source.tools.find((tool) => tool.name === "outer")!;
    const error: unknown = await outer.execute({}).catch((rejection: unknown) => rejection);
    if (!(error instanceof ToolExecutionError)) {
      throw new Error("The outer tool did not reject with a ToolExecutionError");
    }
    const cause: unknown = error.cause;
    if (!(cause instanceof ToolExecutionError)) {
      return "The cause is not a ToolExecutionError";
    }
    const original: unknown = cause.cause;
    return {
      // A tool cannot pose as the platform: its NotFoundError arrives wrapped.
      name: error.name,
      message: error.message,
      causeIsCopy: cause !== innerError,
      causeName: cause.name,
      causeMessage: cause.message,
      original: original instanceof DOMException && `${original.name}: ${original.message}`,
    };
  });

  expect(outcome).toEqual({
    name: "ToolExecutionError",
    message: "inner refused",
    causeIsCopy: true,
    causeName: "ToolExecutionError",
    causeMessage: "inner refused",
    original: "NotFoundError: inner refused",
  });
});

test("a ToolExecutionError whose message is no longer a string is still passed on", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    await manager.registerTool({ name: "inner", execute: () => Promise.reject(new Error("no")) });
    await manager.registerTool({
      name: "outer",
      async execute() {
        const [inner] = source.tools;
        const error: unknown = await inner!.execute({}).catch((reason: unknown) => reason);
        // An own property hides the message that DOMException's getter returns.
        Object.defineProperty(error, "message", { value: Symbol("hidden") });
        throw error;
      },
    });

    const outer = source.tools.find((tool) => tool.name === "outer")!;
    const error: unknown = await outer.execute({}).catch((rejection: unknown) => rejection);
    const cause: unknown = error instanceof ToolExecutionError ? error.cause : undefined;
    return {
      name: error instanceof Error && error.name,
      message: error instanceof Error && error.message,
      causeName: cause instanceof Error && cause.name,
      causeMessage: cause instanceof Error && cause.message,
    };
  });

  expect(outcome).toEqual({
    name: "ToolExecutionError",
    message: "",
    causeName: "ToolExecutionError",
    causeMessage: "",
  });
});

test("cancels the caller immediately and sends a default AbortError to the callback", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const { promise: started, resolve: entered } = Promise.withResolvers<void>();
    const { promise: callbackAborted, resolve: observed } = Promise.withResolvers<string>();

    await manager.registerTool({
      name: "pending",
      execute(_input, { signal }) {
        entered();
        return new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              observed(signal.reason.name);
              resolve("late result");
            },
            { once: true },
          );
        });
      },
    });

    const tool = source.tools[0]!;
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
    const result = tool.execute({}, { signal: controller.signal }).catch((error) => error);

    await started;
    controller.abort("caller reason");
    return [await result, await callbackAborted];
  });

  expect(outcome).toEqual(["caller reason", "AbortError"]);
});

test("a callback that rejects after cancellation does not have its reason read", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const { promise: started, resolve: entered } = Promise.withResolvers<void>();
    let messageReads = 0;

    await manager.registerTool({
      name: "pending",
      execute(_input, { signal }) {
        entered();
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject({
              get message() {
                messageReads++;
                return "late rejection";
              },
            }),
          );
        });
      },
    });

    const controller = new AbortController();
    const result = source.tools[0]!.execute({}, { signal: controller.signal }).catch(
      (error) => error,
    );
    await started;
    controller.abort("caller reason");
    const reason = await result;
    await manager.registerTool({ name: "settled", execute: () => null });
    return { reason, messageReads };
  });

  expect(outcome).toEqual({ reason: "caller reason", messageReads: 0 });
});

test("unregistration leaves an already-running invocation alive", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const registration = new AbortController();
    const { promise: started, resolve: entered } = Promise.withResolvers<AbortSignal>();
    const { promise: completion, resolve: complete } = Promise.withResolvers<string>();

    await manager.registerTool({
      name: "pending",
      execute(_input, { signal }) {
        entered(signal);
        return completion;
      },
      signal: registration.signal,
    });

    const tool = source.tools[0]!;
    const pending = tool.execute({});
    const callbackSignal = await started;
    registration.abort();
    await manager.registerTool({ name: "other", execute: () => null });
    const names = source.tools.map((listed) => listed.name);
    complete("finished");
    return { names, aborted: callbackSignal.aborted, result: await pending };
  });

  expect(outcome).toEqual({ names: ["other"], aborted: false, result: "finished" });
});

test("execute() returns an already-rejected promise for an already-aborted signal", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    let executions = 0;
    await manager.registerTool({ name: "x", execute: () => ++executions });
    const [tool] = source.tools;

    let reason: unknown = "pending";
    tool!.execute({}, { signal: AbortSignal.abort("already aborted") }).catch((error: unknown) => {
      reason = error;
    });
    // A promise that was already rejected runs its handler before this continuation.
    await Promise.resolve();
    const afterOneMicrotask = reason;
    await manager.registerTool({ name: "settled", execute: () => null });
    return { afterOneMicrotask, executions };
  });

  expect(outcome).toEqual({ afterOneMicrotask: "already aborted", executions: 0 });
});

test("aborting a call cancels the call that its callback forwarded its signal to", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const aborted: string[] = [];
    const { promise: innerStarted, resolve: enterInner } = Promise.withResolvers<void>();
    const { promise: innerAborted, resolve: observeInner } = Promise.withResolvers<void>();

    await manager.registerTool({
      name: "inner",
      execute(_input, { signal }) {
        signal.addEventListener(
          "abort",
          () => {
            aborted.push("inner");
            observeInner();
          },
          { once: true },
        );
        enterInner();
        return new Promise(() => {});
      },
    });
    await manager.registerTool({
      name: "outer",
      execute(_input, { signal }) {
        signal.addEventListener("abort", () => aborted.push("outer"), { once: true });
        const inner = source.tools.find((tool) => tool.name === "inner")!;
        return inner.execute({}, { signal });
      },
    });

    const outer = source.tools.find((tool) => tool.name === "outer")!;
    const caller = new AbortController();
    const result = outer.execute({}, { signal: caller.signal }).catch((error) => error);
    await innerStarted;
    caller.abort("cascade");
    const reason = await result;
    await innerAborted;
    return { reason, aborted };
  });

  expect(outcome).toEqual({ reason: "cascade", aborted: ["outer", "inner"] });
});

test("aborting before the callback starts rejects at once, then runs it and aborts its signal", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const source = new ToolSource(window);
    const { promise: callback, resolve: observe } = Promise.withResolvers<unknown>();
    await window.toolManager!.registerTool({
      name: "x",
      execute(_input, { signal }) {
        const startedAborted = signal.aborted;
        signal.onabort = () => observe({ startedAborted, reason: signal.reason.name });
        return new Promise(() => {});
      },
    });
    const [tool] = source.tools;

    const controller = new AbortController();
    const pending = tool!.execute({}, { signal: controller.signal }).catch((error) => error);
    controller.abort("before the callback");
    return { reason: await pending, callback: await callback };
  });

  expect(outcome).toEqual({
    reason: "before the callback",
    callback: { startedAborted: false, reason: "AbortError" },
  });
});

test("aborting in the task that settles the callback leaves its signal alone", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const { promise: started, resolve: start } = Promise.withResolvers<AbortSignal>();
    const { promise: completion, resolve: finish } = Promise.withResolvers<null>();
    await manager.registerTool({
      name: "x",
      execute(_input, { signal }) {
        start(signal);
        return completion;
      },
    });
    const [tool] = source.tools;

    const controller = new AbortController();
    const pending = tool!.execute({}, { signal: controller.signal }).catch((error) => error);
    const callbackSignal = await started;
    controller.abort("too late");
    finish(null);
    const reason = await pending;
    // A registration resolves from a later task than the one that would abort the signal.
    await manager.registerTool({ name: "later", execute: () => null });
    return { reason, callbackAborted: callbackSignal.aborted };
  });

  expect(outcome).toEqual({ reason: "too late", callbackAborted: false });
});

test("a stale Tool does not run a tool registered again under its name", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const registration = new AbortController();
    const executed: string[] = [];

    await manager.registerTool({
      name: "reused",
      execute: () => executed.push("first"),
      signal: registration.signal,
    });
    const [staleTool] = source.tools;
    registration.abort();
    await manager.registerTool({ name: "reused", execute: () => executed.push("second") });

    const staleExecution = await outcomeOf(() => staleTool!.execute({}));
    const executedBefore = [...executed];
    await source.tools[0]!.execute({});
    return { staleExecution, executedBefore, executed };
  });

  expect(outcome).toEqual({
    staleExecution: "NotFoundError",
    executedBefore: [],
    executed: ["second"],
  });
});

test("an opaque-origin document can execute its own tools", async ({ page }) => {
  await page.goto("/opaque");
  const outcome = await page.evaluate(async () => {
    const source = new ToolSource(window);
    await window.toolManager!.registerTool({ name: "opaque", execute: () => "ran" });
    const [tool] = source.tools;
    return { origin: tool!.origin, result: await tool!.execute() };
  });

  expect(outcome).toEqual({ origin: "null", result: "ran" });
});

test("execute() converts inputObject before it reads options", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const source = new ToolSource(window);
    await window.toolManager!.registerTool({ name: "x", execute: () => null });
    const [tool] = source.tools;
    let signalRead = false;
    const options = {
      get signal() {
        signalRead = true;
        return undefined;
      },
    };
    // @ts-expect-error Exercise a null input from JavaScript callers.
    const errorName = await outcomeOf(() => tool!.execute(null, options));
    return { errorName, signalRead };
  });

  expect(outcome).toEqual({ errorName: "TypeError", signalRead: false });
});

test("execute() copies the input before it checks the signal", async ({ page }) => {
  const outcome = await page.evaluate(async (naturalLanguageProperties) => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    await manager.registerTool({ name: "json", naturalLanguageProperties, execute: () => null });
    await manager.registerTool({ name: "plain", execute: () => null });

    const names: unknown[] = [];
    for (const tool of source.tools) {
      const input = {
        toJSON() {
          throw new RangeError("input");
        },
      };
      names.push(
        await outcomeOf(() => tool.execute(input, { signal: AbortSignal.abort("aborted") })),
      );
    }
    return names;
  }, jsonTool);

  expect(outcome).toEqual(["RangeError", "DataCloneError"]);
});

test("unregistering before dispatch rejects without running the callback", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const registration = new AbortController();
    let executions = 0;

    await manager.registerTool({
      name: "x",
      execute: () => ++executions,
      signal: registration.signal,
    });

    const tool = source.tools[0]!;
    const pending = tool.execute({}).catch((error: Error) => `${error.name}: ${error.message}`);
    registration.abort();
    return [await pending, executions];
  });

  expect(outcome).toEqual([
    "NotFoundError: The requested tool was not found or is not accessible.",
    0,
  ]);
});

test("JSON input that serializes to a non-object rejects before the callback runs", async ({
  page,
}) => {
  const outcome = await page.evaluate(async (naturalLanguageProperties) => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    let executions = 0;

    await manager.registerTool({
      name: "x",
      naturalLanguageProperties,
      execute: () => ++executions,
    });

    const tool = source.tools[0]!;
    const names = [];
    for (const input of [
      { toJSON: () => 5 },
      { toJSON: () => null },
      { toJSON: () => "primitive" },
      { toJSON: () => true },
      { toJSON: () => undefined },
    ]) {
      names.push(await outcomeOf(() => tool.execute(input)));
    }
    return [names, executions];
  }, jsonTool);

  expect(outcome).toEqual([["TypeError", "TypeError", "TypeError", "TypeError", "TypeError"], 0]);
});

test("chained calls are not slowed by nested timer clamping", async ({ page }) => {
  const elapsed = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    await manager.registerTool({ name: "x", execute: () => null });
    const tool = source.tools[0]!;
    const time = async (step: () => Promise<unknown>) => {
      const start = performance.now();
      for (let index = 0; index < 40; index++) {
        await step();
      }
      return performance.now() - start;
    };
    return {
      timers: await time(() => new Promise((resolve) => setTimeout(resolve, 0))),
      calls: await time(() => tool.execute({})),
    };
  });

  expect(elapsed.timers).toBeGreaterThan(40);
  expect(elapsed.calls).toBeLessThan(elapsed.timers / 2);
});
