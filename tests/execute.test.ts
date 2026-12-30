import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  const hasNativeContext = await page.evaluate(() => "modelContext" in document);
  expect(hasNativeContext).toBe(false);
  await page.addScriptTag({ url: "/auto.js" });
});

test("ignores late results after cancellation, including serialization side effects", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const { promise: started, resolve: entered } = Promise.withResolvers<void>();
    const { promise: completion, resolve: finish } = Promise.withResolvers<object>();
    let serialized = false;

    await manager.registerTool({
      name: "late",
      execute() {
        entered();
        return completion;
      },
    });

    const tool = (await context.getTools())[0]!;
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
    await context.getTools();

    return serialized;
  });

  expect(outcome).toBe(false);
});

test("cancellation during result serialization wins over queued delivery", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const caller = new AbortController();
    let callbackSignal: AbortSignal | undefined;

    await manager.registerTool({
      name: "serialization",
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

    const tool = (await context.getTools())[0]!;
    const reason = await tool.execute({}, { signal: caller.signal }).catch((error) => error);
    await context.getTools();
    return { reason, callbackAborted: callbackSignal?.aborted };
  });

  expect(outcome).toEqual({
    reason: "cancelled during serialization",
    callbackAborted: false,
  });
});

test("concurrent calls to the same tool have independent cancellation", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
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

    const tool = (await context.getTools())[0]!;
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
    second: '{"second":true}',
    aborted: [true, false],
  });
});

test("executes copied object and array inputs with a fresh callback signal", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    "use strict";
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const input = { nested: { value: 1 } };
    const caller = new AbortController();

    await manager.registerTool({
      name: "echo",
      execute(args, { signal }) {
        return {
          args,
          fresh: signal instanceof AbortSignal && signal !== caller.signal,
          unbound: this === undefined,
        };
      },
    });

    const tool = (await context.getTools())[0]!;
    const pending = tool.execute(input, { signal: caller.signal });
    input.nested.value = 9;
    const objectResult = JSON.parse(await pending);
    const arrayResult = JSON.parse(await tool.execute([1, 2]));
    return [objectResult, arrayResult];
  });

  expect(outcome).toEqual([
    { args: { nested: { value: 1 } }, fresh: true, unbound: true },
    { args: [1, 2], fresh: true, unbound: true },
  ]);
});

test("rejects legacy JSON strings and preserves input serialization errors", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;

    await manager.registerTool({ name: "x", execute: () => null });

    const tool = (await context.getTools())[0]!;
    const errors = [];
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
      try {
        // @ts-expect-error Exercise primitive inputs from JavaScript callers.
        await tool.execute(input);
        errors.push("resolved");
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error;
        }
        errors.push(error.name);
      }
    }

    return errors;
  });

  expect(outcome).toEqual(["TypeError", "TypeError", "TypeError", "RangeError"]);
});

test("serializes results as JSON and rejects callback or serialization failures", async ({
  page,
}) => {
  const pageErrors: Error[] = [];
  page.on("pageerror", (error) => pageErrors.push(error));
  const results = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const circular = {};
    Object.assign(circular, { self: circular });

    await manager.registerTool({
      name: "x",
      execute({ value }) {
        if (value === "throw") {
          throw new Error("callback");
        }
        if (value === "circular") {
          return circular;
        }
        if (value === "undefined") {
          return undefined;
        }
        return value;
      },
    });

    const tool = (await context.getTools())[0]!;
    const output = [];
    for (const value of ["hello", null, 42, { success: true }, "throw", "circular", "undefined"]) {
      try {
        output.push(await tool.execute({ value }));
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error;
        }
        output.push(error.name);
      }
    }

    return output;
  });

  expect(results).toEqual([
    '"hello"',
    "null",
    "42",
    '{"success":true}',
    "OperationError",
    "OperationError",
    "OperationError",
  ]);
  expect(pageErrors).toEqual([]);
});

test("cancels the caller immediately and sends a default AbortError to the callback", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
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

    const tool = (await context.getTools())[0]!;
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
    const result = tool.execute({}, { signal: controller.signal }).catch((error) => error);

    await started;
    controller.abort("caller reason");
    return [await result, await callbackAborted];
  });

  expect(outcome).toEqual(["caller reason", "AbortError"]);
});

test("unregistration leaves an already-running invocation alive", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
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

    const tool = (await context.getTools())[0]!;
    const pending = tool.execute({});
    const callbackSignal = await started;
    registration.abort();
    const count = (await context.getTools()).length;
    complete("finished");
    return { count, aborted: callbackSignal.aborted, result: await pending };
  });

  expect(outcome).toEqual({ count: 0, aborted: false, result: '"finished"' });
});

test("execute() returns an already-rejected promise for an already-aborted signal", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    let executions = 0;
    await window.toolManager!.registerTool({ name: "x", execute: () => ++executions });
    const [tool] = await document.modelContext!.getTools();

    let reason: unknown = "pending";
    tool!.execute({}, { signal: AbortSignal.abort("already aborted") }).catch((error: unknown) => {
      reason = error;
    });
    // A promise that was already rejected runs its handler before this continuation.
    await Promise.resolve();
    const afterOneMicrotask = reason;
    await document.modelContext!.getTools();
    return { afterOneMicrotask, executions };
  });

  expect(outcome).toEqual({ afterOneMicrotask: "already aborted", executions: 0 });
});

test("aborting a call cancels the call that its callback forwarded its signal to", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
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
      async execute(_input, { signal }) {
        signal.addEventListener("abort", () => aborted.push("outer"), { once: true });
        const inner = (await context.getTools()).find((tool) => tool.name === "inner")!;
        return inner.execute({}, { signal });
      },
    });

    const outer = (await context.getTools()).find((tool) => tool.name === "outer")!;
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
    const { promise: callback, resolve: observe } = Promise.withResolvers<unknown>();
    await window.toolManager!.registerTool({
      name: "x",
      execute(_input, { signal }) {
        const startedAborted = signal.aborted;
        signal.onabort = () => observe({ startedAborted, reason: signal.reason.name });
        return new Promise(() => {});
      },
    });
    const [tool] = await document.modelContext!.getTools();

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
    const { promise: started, resolve: start } = Promise.withResolvers<AbortSignal>();
    const { promise: completion, resolve: finish } = Promise.withResolvers<null>();
    await manager.registerTool({
      name: "x",
      execute(_input, { signal }) {
        start(signal);
        return completion;
      },
    });
    const [tool] = await document.modelContext!.getTools();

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

test("execute() rejects a receiver that is not a Tool returned by getTools()", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    let calls = 0;

    await manager.registerTool({
      name: "x",
      execute() {
        return ++calls;
      },
    });

    const tool = (await context.getTools())[0]!;
    const toolInterface = window.Tool;
    // Copies an attribute value onto a plain object for every Tool attribute.
    const attributes = Object.fromEntries(
      Object.keys(toolInterface.prototype).map((key) => [key, Reflect.get(tool, key)]),
    );
    const notTools = [attributes, Object.create(toolInterface.prototype), null, "x"];
    const errors = [];
    for (const notTool of notTools) {
      try {
        await Reflect.apply(tool.execute, notTool, [{}]);
        errors.push("resolved");
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error;
        }
        errors.push(error.name);
      }
    }
    const invalidCalls = calls;
    // An operation that returns a promise rejects for an invalid receiver; it does not throw.
    const rejects = await Reflect.apply(tool.execute, null, []).then(
      () => false,
      () => true,
    );
    return { errors, invalidCalls, rejects, result: await tool.execute({}) };
  });

  expect(result).toEqual({
    errors: ["TypeError", "TypeError", "TypeError", "TypeError"],
    invalidCalls: 0,
    rejects: true,
    result: "1",
  });
});

test("a stale Tool does not run a tool registered again under its name", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const registration = new AbortController();
    const executed: string[] = [];

    await manager.registerTool({
      name: "reused",
      naturalLanguageProperties: {
        description: "First",
        inputSchema: { type: "object" },
        outputSchema: {},
      },
      execute: () => executed.push("first"),
      signal: registration.signal,
    });
    const [staleTool] = await context.getTools();

    registration.abort();
    await manager.registerTool({
      name: "reused",
      naturalLanguageProperties: {
        description: "Second",
        inputSchema: { type: "object" },
        outputSchema: {},
      },
      execute: () => executed.push("second"),
    });

    const staleExecution = await staleTool!.execute({}).then(
      () => "resolved",
      (error: Error) => error.name,
    );
    const executedBefore = [...executed];
    const [freshTool] = await context.getTools();
    await freshTool!.execute({});
    return {
      staleDescription: staleTool!.description,
      staleExecution,
      executedBefore,
      executed,
    };
  });

  expect(outcome).toEqual({
    staleDescription: "First",
    staleExecution: "NotFoundError",
    executedBefore: [],
    executed: ["second"],
  });
});

test("an opaque-origin document can execute its own tools", async ({ page }) => {
  await page.goto("/opaque");
  const outcome = await page.evaluate(async () => {
    await window.toolManager!.registerTool({ name: "opaque", execute: () => "ran" });
    const [tool] = await document.modelContext!.getTools();
    return { origin: tool!.origin, result: await tool!.execute() };
  });

  expect(outcome).toEqual({ origin: "null", result: '"ran"' });
});

test("execute() converts inputObject before it reads options", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    await window.toolManager!.registerTool({ name: "x", execute: () => null });
    const [tool] = await document.modelContext!.getTools();
    let signalRead = false;
    const options = {
      get signal() {
        signalRead = true;
        return undefined;
      },
    };
    // @ts-expect-error Exercise a null input from JavaScript callers.
    const errorName = await tool!.execute(null, options).then(
      () => "resolved",
      (error: Error) => error.name,
    );
    return { errorName, signalRead };
  });

  expect(outcome).toEqual({ errorName: "TypeError", signalRead: false });
});

test("execution rejects a signal option that is not an AbortSignal", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;

    await manager.registerTool({ name: "x", execute: () => null });

    const tool = (await context.getTools())[0]!;
    const results: [string, string][] = [];
    for (const signal of [1, {}, null, "abort"]) {
      const label = JSON.stringify(signal);
      try {
        // @ts-expect-error Exercise invalid JavaScript callers at the Web IDL boundary.
        await tool.execute({}, { signal });
        results.push([label, "resolved"]);
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error;
        }
        results.push([label, error.name]);
      }
    }

    return results;
  });

  expect(outcome).toEqual([
    ["1", "TypeError"],
    ["{}", "TypeError"],
    ["null", "TypeError"],
    ['"abort"', "TypeError"],
  ]);
});

test("unregistering before dispatch rejects without running the callback", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const registration = new AbortController();
    let executions = 0;

    await manager.registerTool({
      name: "x",
      execute: () => ++executions,
      signal: registration.signal,
    });

    const tool = (await context.getTools())[0]!;
    const pending = tool.execute({}).catch((error: Error) => error.name);
    registration.abort();
    return [await pending, executions];
  });

  expect(outcome).toEqual(["NotFoundError", 0]);
});

test("input that serializes to a non-object rejects before the callback runs", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    let executions = 0;

    await manager.registerTool({ name: "x", execute: () => ++executions });

    const tool = (await context.getTools())[0]!;
    const names = [];
    for (const input of [
      { toJSON: () => 5 },
      { toJSON: () => null },
      { toJSON: () => "primitive" },
      { toJSON: () => true },
    ]) {
      names.push(
        await tool.execute(input).then(
          () => "resolved",
          (error: Error) => error.name,
        ),
      );
    }
    return [names, executions];
  });

  expect(outcome).toEqual([["TypeError", "TypeError", "TypeError", "TypeError"], 0]);
});

test("chained calls are not slowed by nested timer clamping", async ({ page }) => {
  const elapsed = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    await manager.registerTool({ name: "x", execute: () => null });
    const tool = (await context.getTools())[0]!;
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
