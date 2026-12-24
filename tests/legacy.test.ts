import { test, expect } from "@playwright/test";
import { addFrame, localOrigin, remoteOrigin } from "./fixtures/add-frame.js";

// The members that the opt-in legacy entry adds to ModelContext, on a page that loads the legacy
// bundle: registerTool() with the flat tool dictionary, waitForToolsUntil(), executeTool(),
// ontoolactivated and ontoolcancel. webmcp-types marks those members optional, so each call
// asserts that the member exists.

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  expect(await page.evaluate(() => "modelContext" in document)).toBe(false);
  await page.goto("/legacy");
});

test("legacy members reject invalid receivers, registerTool() before it reads the tool", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const prototype = Object.getPrototypeOf(context);
    let reads = 0;
    const argument = {
      get annotations() {
        reads++;
        throw new Error("Read annotations before checking the receiver");
      },
    };
    const errors = [];
    const receivers = [{}, Object.create(prototype), null, undefined];
    const handler = Object.getOwnPropertyDescriptor(prototype, "ontoolactivated")!;
    for (const method of [
      context.registerTool!,
      context.waitForToolsUntil!,
      context.executeTool!,
      handler.get!,
      handler.set!,
    ]) {
      for (const receiver of receivers) {
        try {
          await Reflect.apply(method, receiver, [argument, {}]);
          errors.push("resolved");
        } catch (error) {
          if (!(error instanceof Error)) {
            throw error;
          }
          errors.push(error.name);
        }
      }
    }
    // An operation that returns a promise rejects for an invalid receiver; it does not throw.
    const rejects = [context.registerTool!, context.executeTool!].map((method) => {
      const result: unknown = Reflect.apply(method, null, [argument]);
      return result instanceof Promise && result.then(null, () => "rejected");
    });
    return { reads, errors, rejects: await Promise.all(rejects) };
  });

  expect(outcome).toEqual({
    reads: 0,
    errors: Array(20).fill("TypeError"),
    rejects: ["rejected", "rejected"],
  });
});

test("registerTool() converts every member of the flat dictionary in Web IDL order", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const reads: string[] = [];
    const record = <T>(name: string, value: T): T => {
      reads.push(name);
      return value;
    };
    await document.modelContext!.registerTool!(
      // @ts-expect-error Web IDL accepts undefined optional dictionary members from JavaScript.
      {
        get annotations() {
          return record("annotations", {});
        },
        get description() {
          return record("description", "D");
        },
        get execute() {
          return record("execute", () => null);
        },
        get inputSchema() {
          return record("inputSchema", undefined);
        },
        get name() {
          return record("name", "ordered");
        },
        get outputSchema() {
          return record("outputSchema", undefined);
        },
        get title() {
          return record("title", "Ordered");
        },
      },
      {
        get exposedTo() {
          return record("exposedTo", undefined);
        },
        get signal() {
          return record("signal", undefined);
        },
      },
    );
    return reads;
  });

  expect(outcome).toEqual([
    "annotations",
    "description",
    "execute",
    "inputSchema",
    "name",
    "outputSchema",
    "title",
    "exposedTo",
    "signal",
  ]);
});

test("registerTool() takes the flat dictionary, with or without schemas", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const context = document.modelContext!;
    await context.registerTool!({
      name: "z",
      title: "Zed\ud800",
      description: "Z",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      outputSchema: { type: "string" },
      annotations: { consequentialHint: true, debugging: true },
      execute: () => "z",
    });
    await context.registerTool!({ name: "a", description: "A", execute: () => null });
    const [bare, full] = await context.getTools();
    const describe = (tool: WebMCP.Tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: tool.annotations,
      origin: tool.origin,
      source: tool.source === window,
    });
    return [describe(bare!), describe(full!)];
  });

  expect(result).toEqual([
    {
      name: "a",
      title: "",
      description: "A",
      inputSchema: null,
      outputSchema: null,
      annotations: null,
      origin: localOrigin,
      source: true,
    },
    {
      name: "z",
      title: "Zed\ufffd",
      description: "Z",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      outputSchema: { type: "string" },
      annotations: {
        consequentialHint: true,
        debugging: true,
        readOnlyHint: false,
        untrustedContentHint: false,
      },
      origin: localOrigin,
      source: true,
    },
  ]);
});

test("registerTool() rejects a flat dictionary that does not convert", async ({ page }) => {
  const { outcomes, registered } = await page.evaluate(async () => {
    const context = document.modelContext!;
    const good = { name: "valid", description: "Valid", execute: () => null };
    await context.registerTool!(good);
    const cases = [
      ["null descriptor", null],
      ["description is missing", { name: "undescribed", execute: () => null }],
      [
        "description is only in naturalLanguageProperties",
        {
          name: "nested",
          naturalLanguageProperties: { description: "Nested", inputSchema: {}, outputSchema: {} },
          execute: () => null,
        },
      ],
      ["execute is not callable", { ...good, execute: 1 }],
      ["name is a Symbol", { ...good, name: Symbol() }],
      ["inputSchema is not an object", { ...good, name: "bad-schema", inputSchema: null }],
      ["outputSchema is not an object", { ...good, name: "bad-output", outputSchema: null }],
    ] as const;
    const results: [string, string][] = [];
    for (const [label, descriptor] of cases) {
      // @ts-expect-error Exercise invalid JavaScript callers at the Web IDL boundary.
      const outcome = await context.registerTool!(descriptor).then(
        () => "resolved",
        (error: Error) => error.name,
      );
      results.push([label, outcome]);
    }
    const tools = await context.getTools();
    return { outcomes: results, registered: tools.map((tool) => tool.name) };
  });

  expect(outcomes.filter(([, outcome]) => outcome !== "TypeError")).toEqual([]);
  expect(registered).toEqual(["valid"]);
});

test("both APIs register into one tool map and execute its tools alike", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const changes: string[] = [];
    context.ontoolchange = () => changes.push("change");
    const settle = (operation: Promise<unknown>): Promise<unknown> =>
      operation.then(
        () => "resolved",
        (error: Error) => error.name,
      );

    const legacyRegistration = new AbortController();
    await context.registerTool!(
      { name: "legacy", description: "Legacy", execute: (input) => ({ legacy: input }) },
      { signal: legacyRegistration.signal },
    );
    await manager.registerTool({ name: "current", execute: (input) => ({ current: input }) });
    const collisions = [
      await settle(manager.registerTool({ name: "legacy", execute: () => null })),
      await settle(
        context.registerTool!({ name: "current", description: "Again", execute: () => null }),
      ),
    ];

    const tools = await context.getTools();
    const results = [];
    for (const tool of tools) {
      results.push([tool.name, await context.executeTool!(tool, { n: 1 }), await tool.execute()]);
    }

    legacyRegistration.abort();
    const remaining = (await context.getTools()).map((tool) => tool.name);
    const reused = await settle(manager.registerTool({ name: "legacy", execute: () => null }));
    return { collisions, results, remaining, reused, changes: changes.length };
  });

  expect(outcome).toEqual({
    collisions: ["InvalidStateError", "InvalidStateError"],
    results: [
      ["current", '{"current":{"n":1}}', '{"current":{}}'],
      ["legacy", '{"legacy":{"n":1}}', '{"legacy":{}}'],
    ],
    remaining: ["current"],
    reused: "resolved",
    changes: 4,
  });
});

test("executeTool() accepts only Tool objects returned by getTools()", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const context = document.modelContext!;
    let calls = 0;

    await context.registerTool!({
      name: "x",
      description: "X",
      execute() {
        return ++calls;
      },
    });

    const tool = (await context.getTools())[0]!;
    const toolInterface = Reflect.get(window, "Tool");
    // Copies an attribute value onto a plain object for every Tool attribute.
    const attributes = Object.fromEntries(
      Object.keys(toolInterface.prototype).map((key) => [key, Reflect.get(tool, key)]),
    );
    const notTools = [{ ...tool }, attributes, Object.create(toolInterface.prototype), null, "x"];
    const errors = [];
    for (const notTool of notTools) {
      errors.push(
        await context.executeTool!(notTool, {}).then(
          () => "resolved",
          (error: Error) => error.name,
        ),
      );
    }
    const invalidCalls = calls;
    return { errors, invalidCalls, result: await context.executeTool!(tool, {}) };
  });

  expect(result).toEqual({
    errors: ["TypeError", "TypeError", "TypeError", "TypeError", "TypeError"],
    invalidCalls: 0,
    result: "1",
  });
});

test("script cannot change a Tool through the state its other realms read", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const context = document.modelContext!;
    await context.registerTool!({ name: "kept", description: "Kept", execute: () => "kept" });
    const [tool] = await context.getTools();
    const readState = (): object => {
      const state: unknown = Reflect.get(tool!, Symbol.for("webmcp-polyfill.tool-state"));
      if (typeof state !== "object" || state === null) {
        throw new Error("The cross-realm state is missing");
      }
      return state;
    };
    const state = readState();
    for (const key of ["id", "name", "origin", "source"]) {
      Reflect.set(state, key, "x");
    }
    // The Tool reads its source through these two references.
    const freshState = readState();
    for (const key of ["source", "sourceDocument"]) {
      Reflect.set(Reflect.get(freshState, key), "deref", () => undefined);
    }
    return {
      name: tool!.name,
      origin: tool!.origin,
      source: tool!.source === window,
      result: await context.executeTool!(tool!, {}),
    };
  });

  expect(result).toEqual({
    name: "kept",
    origin: localOrigin,
    source: true,
    result: '"kept"',
  });
});

test("executeTool() returns an already-rejected promise for an already-aborted signal", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    let executions = 0;
    await context.registerTool!({ name: "x", description: "X", execute: () => ++executions });
    const [tool] = await context.getTools();

    let reason: unknown = "pending";
    context.executeTool!(tool!, {}, { signal: AbortSignal.abort("already aborted") }).catch(
      (error: unknown) => {
        reason = error;
      },
    );
    // A promise that was already rejected runs its handler before this continuation.
    await Promise.resolve();
    const afterOneMicrotask = reason;
    await context.getTools();
    return { afterOneMicrotask, executions };
  });

  expect(outcome).toEqual({ afterOneMicrotask: "already aborted", executions: 0 });
});

test("ontoolactivated and ontoolcancel on ModelContext are its own, one per event type", async ({
  page,
}) => {
  const outcome = await page.evaluate(() => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const initial = [context.ontoolactivated, context.ontoolcancel];
    const handled: string[] = [];
    context.ontoolactivated = (event) => handled.push(`ontoolactivated: ${event.type}`);
    context.ontoolcancel = (event) => handled.push(`ontoolcancel: ${event.type}`);
    context.dispatchEvent(new Event("toolactivated"));
    context.dispatchEvent(new Event("toolcancel"));
    // Each interface has its own handlers.
    return { initial, handled, manager: [manager.ontoolactivated, manager.ontoolcancel] };
  });

  expect(outcome).toEqual({
    initial: [null, null],
    handled: ["ontoolactivated: toolactivated", "ontoolcancel: toolcancel"],
    manager: [null, null],
  });
});

test("toolactivated and toolcancel fire once at each interface", async ({ page }) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const order: string[] = [];
    const events: [string | null, boolean][] = [];
    const { promise: activated, resolve: observeActivation } = Promise.withResolvers<void>();
    const { promise: cancelled, resolve: observeCancel } = Promise.withResolvers<void>();
    for (const [label, target] of [
      ["ModelContext", context],
      ["ToolManager", manager],
    ] as const) {
      const record = (event: Event): void => {
        order.push(`${event.type} at ${label}`);
        const toolName =
          event instanceof ToolActivatedEvent || event instanceof ToolCancelEvent
            ? event.toolName
            : null;
        events.push([toolName, event.target === target]);
      };
      target.addEventListener("toolactivated", record);
      target.addEventListener("toolcancel", record);
    }
    context.ontoolactivated = () => observeActivation();
    context.ontoolcancel = () => observeCancel();

    await context.registerTool!({
      name: "pending",
      description: "Pending",
      execute(_input, { signal }) {
        order.push("callback");
        signal.addEventListener("abort", () => order.push("callback aborted"), { once: true });
        return new Promise(() => {});
      },
    });

    const tool = (await context.getTools())[0]!;
    const controller = new AbortController();
    const rejected = context.executeTool!(tool, {}, { signal: controller.signal }).catch(() =>
      order.push("rejected"),
    );
    await activated;
    controller.abort();
    await Promise.all([rejected, cancelled]);

    return { order, events };
  });

  expect(outcome).toEqual({
    order: [
      "callback",
      "toolactivated at ToolManager",
      "toolactivated at ModelContext",
      "rejected",
      "callback aborted",
      "toolcancel at ToolManager",
      "toolcancel at ModelContext",
    ],
    events: Array(4).fill(["pending", true]),
  });
});

test("waitForToolsUntil() forwards its arguments to ToolManager's steps, even after the page changes ToolManager.prototype", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    // A page's change to the operation it moved to does not reach the legacy member.
    Object.getPrototypeOf(window.toolManager).waitForToolsUntil = () => {
      throw new Error("Called the page's ToolManager.prototype.waitForToolsUntil");
    };

    let missingArgument = "returned";
    try {
      Reflect.apply(context.waitForToolsUntil!, context, []);
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      missingArgument = error.name;
    }

    const awaited = Promise.reject(new Error("awaited"));
    // A rejection that nothing reacts to shows when this browser reports unhandled ones.
    const ignored = Promise.reject(new Error("ignored"));
    const unhandled: Promise<unknown>[] = [];
    const ignoredReported = new Promise<void>((resolve) => {
      window.addEventListener("unhandledrejection", (event) => {
        event.preventDefault();
        unhandled.push(event.promise);
        if (event.promise === ignored) {
          resolve();
        }
      });
    });
    context.waitForToolsUntil!(awaited);
    await ignoredReported;
    return { missingArgument, awaitedReported: unhandled.includes(awaited) };
  });

  expect(outcome).toEqual({ missingArgument: "TypeError", awaitedReported: false });
});

test("lifecycle events fire at the context of the legacy frame that owns the tool", async ({
  page,
}) => {
  // The parent loads the default entry and uses only the draft's API.
  await page.goto("/frame");
  const owner = await addFrame(page.mainFrame(), "owner", {
    origin: remoteOrigin,
    path: "/legacy",
  });
  await owner.evaluate(async (origin) => {
    const context = document.modelContext!;
    const events: string[] = [];
    const record = (event: ToolActivatedEvent | ToolCancelEvent): void => {
      events.push(`${event.type}:${event.toolName}`);
      document.body.dataset.events = events.join(",");
    };
    context.addEventListener("toolactivated", record);
    context.addEventListener("toolcancel", record);
    await context.registerTool!(
      {
        name: "pending",
        description: "Pending",
        execute() {
          document.body.dataset.state = "started";
          return new Promise(() => {});
        },
      },
      { exposedTo: [origin] },
    );
  }, localOrigin);

  const execution = await page.evaluateHandle(async (origin) => {
    const context = document.modelContext!;
    const events: string[] = [];
    for (const target of [context, window.toolManager!]) {
      target.addEventListener("toolactivated", (event) => events.push(event.type));
      target.addEventListener("toolcancel", (event) => events.push(event.type));
    }
    const tool = (await context.getTools({ fromOrigins: [origin] }))[0]!;
    const controller = new AbortController();
    const result = tool.execute({}, { signal: controller.signal }).catch(() => null);
    return { controller, events, result, legacy: "executeTool" in context };
  }, remoteOrigin);

  await expect(owner.locator("body")).toHaveAttribute("data-state", "started");
  await execution.evaluate(async ({ controller, result }) => {
    controller.abort();
    await result;
  });
  await expect(owner.locator("body")).toHaveAttribute(
    "data-events",
    "toolactivated:pending,toolcancel:pending",
  );
  expect(await execution.evaluate(({ events, legacy }) => ({ events, legacy }))).toEqual({
    events: [],
    legacy: false,
  });
});

test("a legacy page discovers and executes the tool of a frame that loads the default entry", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin, path: "/frame" });
  await owner.evaluate(async (origin) => {
    await window.toolManager!.registerTool(
      {
        name: "current",
        naturalLanguageProperties: {
          description: "Current",
          inputSchema: { type: "object" },
          outputSchema: {},
        },
        execute: (input) => ({ received: input, legacy: "executeTool" in document.modelContext! }),
      },
      { exposedTo: [origin] },
    );
  }, localOrigin);

  const outcome = await page.evaluate(async (origin) => {
    const context = document.modelContext!;
    const [tool] = await context.getTools({ fromOrigins: [origin] });
    return {
      description: tool!.description,
      inputSchema: tool!.inputSchema,
      result: await context.executeTool!(tool!, { n: 1 }),
    };
  }, remoteOrigin);

  expect(outcome).toEqual({
    description: "Current",
    inputSchema: { type: "object" },
    result: '{"received":{"n":1},"legacy":false}',
  });
});

test("executeTool() takes a Tool created in another same-origin realm that loaded the legacy entry", async ({
  page,
}) => {
  await addFrame(page.mainFrame(), "legacy", { path: "/legacy" });
  await addFrame(page.mainFrame(), "current", { path: "/frame" });
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    await context.registerTool!({ name: "top", description: "Top", execute: () => "top" });
    const [legacyFrame, currentFrame] = [frames[0]!, frames[1]!];
    const [legacyTool] = await legacyFrame.document.modelContext!.getTools();
    const [currentTool] = await currentFrame.document.modelContext!.getTools();
    // The legacy frame's prototype, but no Tool behind it.
    const unbranded: WebMCP.Tool = Object.create(Reflect.get(legacyFrame, "Tool").prototype);
    const malformed: WebMCP.Tool = Object.assign(Object.create(null), {
      [Symbol.for("webmcp-polyfill.tool-state")]: {},
    });
    const settle = (execution: Promise<string>): Promise<string> =>
      execution.then(
        (result) => result,
        (error: Error) => `${error.name}: ${error.message}`,
      );
    const result = await settle(context.executeTool!(legacyTool!, {}));
    const unbrandedError = await settle(context.executeTool!(unbranded, {}));
    const malformedError = await settle(context.executeTool!(malformed, {}));
    // The default entry gives this realm no way to read its Tool.
    const withoutLegacy = await context.executeTool!(currentTool!, {}).then(
      () => "resolved",
      (error: Error) => error.name,
    );
    // The caller is this document, so the Tool outlives the frame whose getTools() created it.
    document.querySelector("iframe")!.remove();
    return {
      foreign: Object.getPrototypeOf(legacyTool) !== Reflect.get(window, "Tool").prototype,
      result,
      unbranded: unbrandedError,
      malformed: malformedError,
      withoutLegacy,
      afterRemoval: await settle(context.executeTool!(legacyTool!, {})),
    };
  });

  expect(outcome).toEqual({
    foreign: true,
    result: '"top"',
    unbranded: "TypeError: parameter 1 is not of type 'Tool'.",
    malformed: "TypeError: parameter 1 is not of type 'Tool'.",
    withoutLegacy: "TypeError",
    afterRemoval: '"top"',
  });
});

test("waitForToolsUntil() on a detached frame's ModelContext fails in the frame's realm", async ({
  page,
}) => {
  await addFrame(page.mainFrame(), "detached", { path: "/legacy" });
  const outcome = await page.evaluate(() => {
    const iframe = document.querySelector("iframe")!;
    const frameWindow = iframe.contentDocument!.defaultView!;
    const context = frameWindow.document.modelContext!;
    const FrameException = frameWindow.DOMException;
    const FrameTypeError = frameWindow.TypeError;
    iframe.remove();
    const errors = [];
    for (const operation of [
      () => context.waitForToolsUntil!(new Promise(() => {})),
      // Argument conversion precedes the fully active check.
      () => Reflect.apply(context.waitForToolsUntil!, context, []),
    ]) {
      try {
        operation();
        errors.push("returned");
      } catch (error) {
        if (error instanceof FrameException) {
          errors.push(error.name);
        } else if (error instanceof FrameTypeError) {
          errors.push("TypeError");
        } else {
          errors.push("wrong realm");
        }
      }
    }
    return errors;
  });

  expect(outcome).toEqual(["InvalidStateError", "TypeError"]);
});

test("executeTool() rejects an inputObject that is not an object before it reads options", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    await context.registerTool!({ name: "x", description: "X", execute: () => null });
    const [tool] = await context.getTools();
    let optionsRead = false;
    const options = {
      get signal() {
        optionsRead = true;
        return undefined;
      },
    };
    // @ts-expect-error Exercise a null input from JavaScript callers.
    const errorName = await context.executeTool!(tool!, null, options).then(
      () => "resolved",
      (error: Error) => error.name,
    );
    return { errorName, optionsRead };
  });

  expect(outcome).toEqual({ errorName: "TypeError", optionsRead: false });
});
