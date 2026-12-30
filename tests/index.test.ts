import { test, expect } from "@playwright/test";
import { addFrame, localOrigin } from "./fixtures/add-frame.js";
import { defineOutcomeOf } from "./fixtures/outcome-of.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(defineOutcomeOf);
  await page.goto("/");
  const native = await page.evaluate(() => "toolManager" in window || "ToolSource" in window);
  expect(native).toBe(false);
});

test("operations and attributes reject invalid receivers before reading arguments", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    await manager.registerTool({ name: "x", execute: () => Promise.reject("reason") });
    const tool = source.tools[0]!;
    const rejection = await tool.execute().catch((error: unknown) => error);
    let reads = 0;
    // The first member registerTool() reads, and the only one execute() reads from its options.
    const argument = {
      get composedUnderAncestorOrigins() {
        reads++;
        throw new Error("Read composedUnderAncestorOrigins before checking the receiver");
      },
      get signal() {
        reads++;
        throw new Error("Read signal before checking the receiver");
      },
    };
    const getter = (prototype: object, name: string) =>
      Object.getOwnPropertyDescriptor(prototype, name)!.get!;
    const exceptions = [];
    for (const [member, owner, method] of [
      ["registerTool()", manager, manager.registerTool],
      ["waitForToolsUntil()", manager, manager.waitForToolsUntil],
      ["execute()", tool, tool.execute],
      ["name", tool, getter(Tool.prototype, "name")],
      ["tools", source, getter(ToolSource.prototype, "tools")],
      ["source", source, getter(ToolSource.prototype, "source")],
      ["onchange", source, getter(ToolSource.prototype, "onchange")],
      ["cause", rejection, getter(ToolExecutionError.prototype, "cause")],
    ] as const) {
      for (const [receiverName, receiver] of [
        // Another interface's object is as invalid a receiver as any other object.
        ["another interface's object", owner === manager ? tool : manager],
        ["an object with only the prototype", Object.create(Object.getPrototypeOf(owner))],
        ["null", null],
        ["undefined", undefined],
      ]) {
        const result = await outcomeOf(() => Reflect.apply(method, receiver, [argument, argument]));
        if (result !== "TypeError") {
          exceptions.push(`${member} on ${receiverName}: ${result}`);
        }
      }
    }
    // An operation that returns a promise rejects it; it does not throw.
    const promises = await Promise.allSettled([
      Reflect.apply(manager.registerTool, null, []),
      Reflect.apply(tool.execute, null, []),
    ]);
    return { reads, exceptions, promises: promises.map(({ status }) => status) };
  });

  expect(outcome).toEqual({
    reads: 0,
    exceptions: [],
    promises: ["rejected", "rejected"],
  });
});

test("origin lists accept only potentially trustworthy origins", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const execute = () => null;
    const results: [string, string][] = [];
    for (const origin of [
      "https://example.test",
      "blob:https://example.test/id",
      "blob:http://localhost:8793/id",
      "wss://example.test",
      "file:///tmp",
      "http://127.0.0.1:8793",
      "http://[::1]:8793",
      "http://localhost:8793",
      "http://localhost.:8793",
      "http://app.localhost:8793",
      "ws://localhost:8793",
      "http://example.test",
      "blob:http://example.test/id",
      "ws://example.test",
      "ftp://localhost",
      "http://127.example.test",
      "not a url",
      "*",
    ]) {
      const id = results.length;
      const outcomes = [
        await outcomeOf(() => new ToolSource(window, { fromOrigins: [origin] })),
        await outcomeOf(() =>
          manager.registerTool({ name: `exposed-${id}`, execute, exposedToOrigins: [origin] }),
        ),
        // Two entries, so that "*" is an origin to parse and not the list that allows any ancestor.
        await outcomeOf(() =>
          manager.registerTool({
            name: `composed-${id}`,
            execute,
            composedUnderAncestorOrigins: [origin, origin],
          }),
        ),
      ];
      // The three lists are parsed alike.
      results.push([origin, Array.from(new Set(outcomes)).join()]);
    }
    return { results, registered: source.tools.length };
  });

  expect(outcome.results).toEqual([
    ["https://example.test", "resolved"],
    ["blob:https://example.test/id", "resolved"],
    ["blob:http://localhost:8793/id", "resolved"],
    ["wss://example.test", "resolved"],
    ["file:///tmp", "SecurityError"],
    ["http://127.0.0.1:8793", "resolved"],
    ["http://[::1]:8793", "resolved"],
    ["http://localhost:8793", "resolved"],
    ["http://localhost.:8793", "resolved"],
    ["http://app.localhost:8793", "resolved"],
    ["ws://localhost:8793", "resolved"],
    ["http://example.test", "SecurityError"],
    ["blob:http://example.test/id", "SecurityError"],
    ["ws://example.test", "SecurityError"],
    ["ftp://localhost", "resolved"],
    ["http://127.example.test", "SecurityError"],
    ["not a url", "SecurityError"],
    ["*", "SecurityError"],
  ]);
  // Each accepted origin registered two tools, and the rejected ones none.
  expect(outcome.registered).toBe(22);
});

test('composedUnderAncestorOrigins accepts "*" only as its single entry', async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const results: [string, unknown][] = [];
    for (const origins of [
      ["*"],
      [],
      ["https://app.example"],
      ["*", "https://app.example"],
      ["https://app.example", "*"],
      ["*", "*"],
    ]) {
      const tool = {
        name: `tool-${results.length}`,
        execute: () => null,
        composedUnderAncestorOrigins: origins,
      };
      results.push([origins.join(), await outcomeOf(() => manager.registerTool(tool))]);
    }
    return results;
  });

  expect(outcome).toEqual([
    ["*", "resolved"],
    ["", "resolved"],
    ["https://app.example", "resolved"],
    ["*,https://app.example", "SecurityError"],
    ["https://app.example,*", "SecurityError"],
    ["*,*", "SecurityError"],
  ]);
});

test("registration and execution reject a signal that is not an AbortSignal", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const execute = () => null;
    await manager.registerTool({ name: "x", execute });
    const tool = source.tools[0]!;
    const exceptions = [];
    for (const signal of [1, {}, null, "abort"]) {
      const outcomes = [
        // @ts-expect-error Exercise invalid JavaScript callers at the Web IDL boundary.
        await outcomeOf(() => manager.registerTool({ name: "y", execute, signal })),
        // @ts-expect-error As above.
        await outcomeOf(() => tool.execute({}, { signal })),
      ];
      if (outcomes.some((result) => result !== "TypeError")) {
        exceptions.push([JSON.stringify(signal), outcomes]);
      }
    }
    return exceptions;
  });

  expect(outcome).toEqual([]);
});

test("an already-aborted registration signal registers nothing and fires no change", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    let changes = 0;
    source.onchange = () => changes++;
    const reason = await outcomeOf(() =>
      manager.registerTool({
        name: "x",
        execute: () => null,
        signal: AbortSignal.abort("already aborted"),
      }),
    );
    // A registration resolves after the tasks that update the document's ToolSources.
    await manager.registerTool({ name: "later", execute: () => null });
    return { reason, names: source.tools.map((tool) => tool.name), changes };
  });

  expect(outcome).toEqual({ reason: "already aborted", names: ["later"], changes: 1 });
});

test("registration converts every dictionary member in Web IDL order", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const reads: string[] = [];
    const record = <T>(name: string, value: T): T => {
      reads.push(name);
      return value;
    };
    const tool = {
      get composedUnderAncestorOrigins() {
        return record("composedUnderAncestorOrigins", undefined);
      },
      get execute() {
        return record("execute", () => null);
      },
      get exposedToOrigins() {
        return record("exposedToOrigins", undefined);
      },
      get name() {
        return record("name", "ordered");
      },
      naturalLanguageProperties: {
        get annotations() {
          return record("annotations", {
            get audienceHint() {
              return record("audienceHint", undefined);
            },
            get effectHint() {
              return record("effectHint", undefined);
            },
            get outputTrustHint() {
              return record("outputTrustHint", undefined);
            },
          });
        },
        get description() {
          return record("description", "D");
        },
        get inputSchema() {
          return record("inputSchema", { type: "object" });
        },
        get outputSchema() {
          return record("outputSchema", {});
        },
        get title() {
          return record("title", "Ordered");
        },
      },
      get signal() {
        return record("signal", undefined);
      },
    };
    // A second argument, which earlier drafts had for the options, is ignored.
    const options = {
      get signal() {
        return record("options.signal", undefined);
      },
    };
    const manager = window.toolManager!;
    await Reflect.apply(manager.registerTool, manager, [tool, options]);
    return reads;
  });

  expect(outcome).toEqual([
    "composedUnderAncestorOrigins",
    "execute",
    "exposedToOrigins",
    "name",
    "annotations",
    "audienceHint",
    "effectHint",
    "outputTrustHint",
    "description",
    "inputSchema",
    "outputSchema",
    "title",
    "signal",
  ]);
});

test("annotation hints default to unknown and reject values outside their enumerations", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const annotated = (name: string, annotations: unknown) => ({
      name,
      naturalLanguageProperties: {
        description: "D",
        inputSchema: { type: "object" },
        outputSchema: {},
        annotations,
      },
      execute: () => null,
    });
    const outcomes: Record<string, unknown> = {};
    for (const [name, annotations] of Object.entries({
      omitted: undefined,
      // null converts to an empty dictionary, so every hint has its default.
      null: null,
      empty: {},
      partial: { effectHint: "consequential" },
      full: { audienceHint: "developer", effectHint: "none", outputTrustHint: "untrusted" },
      // An enumeration converts its value to a string first.
      stringified: { outputTrustHint: { toString: (): string => "trusted" } },
      unlisted: { effectHint: "destructive" },
      miscased: { audienceHint: "User" },
      "null-hint": { outputTrustHint: null },
      boolean: { effectHint: true },
      // The hints of earlier drafts are not members, so they are not read.
      legacy: { readOnlyHint: "invalid", untrustedContentHint: "invalid" },
      primitive: 1,
    })) {
      // @ts-expect-error Exercise invalid JavaScript callers at the Web IDL boundary.
      const result = await outcomeOf(() => manager.registerTool(annotated(name, annotations)));
      const tool = source.tools.find((listed) => listed.name === name);
      outcomes[name] = tool ? tool.annotations : result;
    }
    return outcomes;
  });

  const unknown = { audienceHint: "unknown", effectHint: "unknown", outputTrustHint: "unknown" };
  expect(outcome).toEqual({
    omitted: null,
    null: unknown,
    empty: unknown,
    partial: { ...unknown, effectHint: "consequential" },
    full: { audienceHint: "developer", effectHint: "none", outputTrustHint: "untrusted" },
    stringified: { ...unknown, outputTrustHint: "trusted" },
    unlisted: "TypeError",
    miscased: "TypeError",
    "null-hint": "TypeError",
    boolean: "TypeError",
    legacy: unknown,
    primitive: "TypeError",
  });
});

test("a null dictionary has no members, whatever Object.prototype has", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(() => {
    Object.defineProperty(Object.prototype, "effectHint", { value: "invalid" });
    return outcomeOf(() =>
      window.toolManager!.registerTool({
        name: "x",
        naturalLanguageProperties: {
          description: "D",
          inputSchema: { type: "object" },
          outputSchema: {},
          // @ts-expect-error Exercise invalid JavaScript callers at the Web IDL boundary.
          annotations: null,
        },
        execute: () => null,
      }),
    );
  });

  expect(outcome).toBe("resolved");
});

test("origin conversion gets an iterator only once and preserves its receiver", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const results = [];
    for (const member of ["exposedToOrigins", "composedUnderAncestorOrigins", "fromOrigins"]) {
      let reads = 0;
      let receiver = false;
      const origins = {
        get [Symbol.iterator]() {
          reads++;
          if (reads > 1) {
            throw new Error("Iterator getter was read twice");
          }
          const getIterator = function (this: typeof origins) {
            receiver = this === origins;
            return [][Symbol.iterator]();
          };
          // Invocation must not consult the method's call, apply, bind, name, or length.
          return new Proxy(getIterator, {
            get() {
              throw new Error("Iterator method properties must not be read");
            },
          });
        },
      };
      if (member === "fromOrigins") {
        // @ts-expect-error Web IDL accepts iterables; the published types use arrays.
        new ToolSource(window, { fromOrigins: origins });
      } else {
        await manager.registerTool({ name: member, execute: () => null, [member]: origins });
      }
      results.push({ member, reads, receiver });
    }
    return results;
  });

  expect(outcome).toEqual([
    { member: "exposedToOrigins", reads: 1, receiver: true },
    { member: "composedUnderAncestorOrigins", reads: 1, receiver: true },
    { member: "fromOrigins", reads: 1, receiver: true },
  ]);
});

test("failed origin conversion leaves the author's iterator open", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const results = [];
    for (const member of ["exposedToOrigins", "composedUnderAncestorOrigins", "fromOrigins"]) {
      let closed = false;
      function* origins() {
        try {
          yield Symbol("invalid origin");
          yield "https://example.test";
        } finally {
          closed = true;
        }
      }
      const iterator = origins();
      const errorName = await outcomeOf(() =>
        member === "fromOrigins"
          ? // @ts-expect-error Exercise an iterable with an invalid USVString item.
            new ToolSource(window, { fromOrigins: iterator })
          : manager.registerTool({ name: member, execute: () => null, [member]: iterator }),
      );
      results.push({ member, errorName, closed, next: iterator.next() });
      iterator.return();
    }
    return results;
  });

  expect(outcome).toEqual(
    ["exposedToOrigins", "composedUnderAncestorOrigins", "fromOrigins"].map((member) => ({
      member,
      errorName: "TypeError",
      closed: false,
      next: { value: "https://example.test", done: false },
    })),
  );
});

test("operations on a detached frame fail in the frame's realm", async ({ page }) => {
  // The /app iframe installs the polyfill; this document deliberately does not.
  await addFrame(page.mainFrame(), "app", { path: "/app" });
  const outcome = await page.evaluate(async () => {
    const iframe = document.querySelector("iframe")!;
    const frameWindow = iframe.contentDocument!.defaultView!;
    const manager = frameWindow.toolManager!;
    const FrameToolSource = frameWindow.ToolSource;
    const FrameException = frameWindow.DOMException;
    const FrameTypeError = frameWindow.TypeError;
    // /app registered its tool while it loaded.
    const source = new FrameToolSource(frameWindow);
    let changes = 0;
    await new Promise<void>((resolve) => {
      source.onchange = () => {
        changes++;
        resolve();
      };
    });
    const tool = source.tools[0]!;
    iframe.remove();
    const errors = [];
    for (const operation of [
      () => manager.registerTool({ name: "detached", execute: () => null }),
      () => tool.execute({}),
      () => manager.waitForToolsUntil(new Promise(() => {})),
      // The frame's document is checked before its window, which has no browsing context either.
      () => new FrameToolSource(window),
      // Argument conversion precedes the fully active check.
      () => Reflect.apply(manager.waitForToolsUntil, manager, []),
      // @ts-expect-error Exercise an invalid USVString item.
      () => new FrameToolSource(window, { fromOrigins: [Symbol()] }),
    ]) {
      try {
        await operation();
        errors.push("resolved");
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
    // A ToolSource stops observing when its document is unloaded, without an event.
    return { errors, tools: source.tools.length, source: tool.source, changes };
  });

  expect(outcome).toEqual({
    errors: [...Array(4).fill("InvalidStateError"), "TypeError", "TypeError"],
    tools: 0,
    source: null,
    changes: 1,
  });
});

test("installs once, and defines only the draft's interfaces and window.toolManager", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const result = await page.evaluate(async () => {
    const interfaces = [];
    for (const [interfaceObject, parent, parentPrototype] of [
      [Tool, Function.prototype, Object.prototype],
      [ToolExecutionError, DOMException, DOMException.prototype],
      [ToolManager, Function.prototype, Object.prototype],
      [ToolSource, EventTarget, EventTarget.prototype],
    ] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(window, interfaceObject.name)!;
      const prototype: object = interfaceObject.prototype;
      interfaces.push({
        name: interfaceObject.name,
        length: interfaceObject.length,
        members: Object.keys(prototype).sort(),
        global: [descriptor.writable, descriptor.enumerable, descriptor.configurable],
        sameObject: descriptor.value === interfaceObject,
        inherits: [
          Object.getPrototypeOf(interfaceObject) === parent,
          Object.getPrototypeOf(prototype) === parentPrototype,
        ],
        symbols: Object.getOwnPropertySymbols(prototype).map(String),
        brand: Object.prototype.toString.call(prototype),
        constructor: Object.getOwnPropertyDescriptor(prototype, "constructor")!.enumerable,
        // ToolSource has a constructor, whose source argument is required.
        construct: await outcomeOf(() => Reflect.construct(interfaceObject, [])),
        call: await outcomeOf(() => Reflect.apply(interfaceObject, undefined, [window])),
      });
    }
    return {
      interfaces,
      // Earlier drafts' entry points, which the polyfill no longer defines.
      removed: [
        "modelContext" in document,
        "modelContext" in navigator,
        "modelContextTesting" in navigator,
        "ModelContext" in window,
      ],
    };
  });

  const toolMembers = [
    "annotations",
    "description",
    "execute",
    "inputSchema",
    "name",
    "origin",
    "outputSchema",
    "source",
    "title",
  ];
  expect(result.interfaces).toEqual(
    [
      { name: "Tool", length: 0, members: toolMembers },
      { name: "ToolExecutionError", length: 0, members: ["cause"] },
      { name: "ToolManager", length: 0, members: ["registerTool", "waitForToolsUntil"] },
      { name: "ToolSource", length: 1, members: ["onchange", "source", "tools"] },
    ].map((expected) => ({
      ...expected,
      global: [true, false, true],
      sameObject: true,
      inherits: [true, true],
      symbols: ["Symbol(Symbol.toStringTag)"],
      brand: `[object ${expected.name}]`,
      constructor: false,
      construct: "TypeError",
      call: "TypeError",
    })),
  );
  expect(result.removed).toEqual([false, false, false, false]);

  const readGlobals = (): unknown[] => [
    window.toolManager,
    Tool,
    ToolExecutionError,
    ToolManager,
    ToolSource,
    Object.getOwnPropertyDescriptor(window, "toolManager")!.get,
  ];
  const initial = await page.evaluateHandle(readGlobals);
  await page.addScriptTag({ url: "/auto.js" });
  const current = await page.evaluateHandle(readGlobals);
  const kept = await page.evaluate(
    ([before, after]) => after.map((value, index) => value === before[index]),
    [initial, current] as const,
  );
  expect(kept).toEqual(Array(6).fill(true));
});

for (const existing of ["toolManager", "ToolSource"]) {
  test(`does not install over an existing ${existing}`, async ({ page }) => {
    const outcome = await page.evaluate(async (name) => {
      // Stands in for a native implementation, even a partial one.
      const native = {};
      Object.defineProperty(window, name, { value: native, configurable: true });
      await new Promise((resolve) => {
        const script = document.createElement("script");
        script.src = "/auto.js";
        script.onload = resolve;
        document.head.append(script);
      });
      return {
        kept: Reflect.get(window, name) === native,
        defined: ["toolManager", "Tool", "ToolExecutionError", "ToolManager", "ToolSource"].filter(
          (global) => global in window,
        ),
      };
    }, existing);

    expect(outcome).toEqual({ kept: true, defined: [existing] });
  });
}

test("installs over elements that are named like its globals", async ({ page }) => {
  await page.evaluate(() => {
    document.body.innerHTML = '<div id="toolManager"></div><iframe name="ToolSource"></iframe>';
  });
  await page.addScriptTag({ url: "/auto.js" });

  const installed = await page.evaluate(
    () => window.toolManager instanceof ToolManager && typeof ToolSource === "function",
  );
  expect(installed).toBe(true);
});

test("a page that replaced origin and parent keeps its tools' origin", async ({ page }) => {
  const replace = (): void => {
    Object.assign(window, { origin: "replaced", parent: 5 });
  };
  const registeredOrigin = async (): Promise<string> => {
    const source = new ToolSource(window);
    await window.toolManager!.registerTool({ name: "x", execute: () => null });
    return source.tools[0]!.origin;
  };

  // Replaced before the polyfill loads, and then after.
  await page.evaluate(replace);
  await page.addScriptTag({ url: "/auto.js" });
  expect(await page.evaluate(registeredOrigin)).toBe(localOrigin);

  await page.goto("/");
  await page.addScriptTag({ url: "/auto.js" });
  await page.evaluate(replace);
  expect(await page.evaluate(registeredOrigin)).toBe(localOrigin);
});

test("window.toolManager is the document's ToolManager", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const result = await page.evaluate(async () => {
    const manager = window.toolManager!;
    // Web IDL defines the attributes of a [Global] interface on the object itself.
    const descriptor = Object.getOwnPropertyDescriptor(window, "toolManager")!;
    const getterErrors = [];
    for (const receiver of [{}, document, 1]) {
      getterErrors.push(await outcomeOf(() => descriptor.get!.call(receiver)));
    }
    return {
      same: manager === window.toolManager,
      // Web IDL reads a null or undefined receiver as the realm's global object.
      globalReceiver: [null, undefined].map(
        (receiver) => descriptor.get!.call(receiver) === manager,
      ),
      own: Object.keys(manager),
      instance: manager instanceof ToolManager,
      attribute: [descriptor.enumerable, descriptor.configurable, descriptor.set],
      getterName: descriptor.get!.name,
      lengths: [manager.registerTool.length, manager.waitForToolsUntil.length],
      getterErrors,
    };
  });

  expect(result).toEqual({
    same: true,
    globalReceiver: [true, true],
    own: [],
    instance: true,
    attribute: [true, true, undefined],
    getterName: "get toolManager",
    lengths: [1, 1],
    getterErrors: ["TypeError", "TypeError", "TypeError"],
  });
});

test("each window's toolManager is its own document's ToolManager, including after its frame is removed", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  await addFrame(page.mainFrame(), "child");
  const outcome = await page.evaluate(async () => {
    const iframe = document.querySelector("iframe")!;
    const frameWindow = iframe.contentWindow!;
    const frameManager = frameWindow.toolManager!;
    const ownTools = new ToolSource(window);
    const frameTools = new ToolSource(frameWindow);
    await frameManager.registerTool({ name: "framed", execute: () => null });

    const getToolManager = Object.getOwnPropertyDescriptor(window, "toolManager")!.get!;
    const distinct = frameManager !== window.toolManager;
    // This realm's getter returns another window's own ToolManager, not a second one.
    const getter = getToolManager.call(frameWindow) === frameManager;
    // Registering through the frame's ToolManager puts the tool in the frame document's tool map.
    const sources = frameTools.tools.map((tool) => tool.source === frameWindow);
    const own = ownTools.tools.length;
    iframe.remove();
    return { distinct, getter, sources, own, detached: frameWindow.toolManager === frameManager };
  });

  expect(outcome).toEqual({
    distinct: true,
    getter: true,
    sources: [true],
    own: 0,
    detached: true,
  });
});

test("a toolManager getter copied onto another window returns undefined", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  await addFrame(page.mainFrame(), "child");
  const copied = await page.evaluate(() => {
    const frameWindow = frames[0]!;
    const getToolManager = Object.getOwnPropertyDescriptor(window, "toolManager")!.get!;
    // Defined on the frame's window, this realm's getter finds no other getter there to ask.
    Object.defineProperty(frameWindow, "toolManager", { get: getToolManager });
    return frameWindow.toolManager === undefined;
  });

  expect(copied).toBe(true);
});

test("window.toolManager is the new document's after the initial about:blank is navigated", async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const polyfill = await (await fetch("/auto.js")).text();
    const iframe = document.createElement("iframe");
    iframe.src = "/frame";
    const loaded = new Promise<void>((resolve) => {
      iframe.onload = () => resolve();
    });
    document.body.append(iframe);
    // Until /frame loads, the frame shows its initial about:blank document. HTML reuses that
    // document's Window for /frame, so what is installed now is what /frame's script finds.
    const frameWindow = iframe.contentWindow!;
    const initialDocument = frameWindow.document;
    const script = initialDocument.createElement("script");
    script.textContent = polyfill;
    initialDocument.head.append(script);
    const initialManager = frameWindow.toolManager!;
    // A property of the Window itself, which only a reused Window still has after the load.
    Reflect.set(frameWindow, "installedBeforeLoad", true);
    await loaded;

    const manager = frameWindow.toolManager!;
    return {
      initialURL: initialDocument.URL,
      sameWindow: Reflect.get(frameWindow, "installedBeforeLoad") === true,
      newDocument: frameWindow.document !== initialDocument,
      newManager: manager !== initialManager,
      registration: await outcomeOf(() =>
        manager.registerTool({ name: "navigated", execute: () => null }),
      ),
    };
  });

  expect(outcome).toEqual({
    initialURL: "about:blank",
    sameWindow: true,
    newDocument: true,
    newManager: true,
    registration: "resolved",
  });
});

test("a ToolSource lists new Tool snapshots of registration metadata", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const result = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const schema = { type: "object", properties: { query: { type: "string" } } };
    const annotations: WebMCP.ToolAnnotations = { effectHint: "consequential" };
    await manager.registerTool({
      name: "z",
      naturalLanguageProperties: {
        description: "Z",
        inputSchema: schema,
        annotations,
        outputSchema: schema,
      },
      execute: () => ({}),
    });
    // Only naturalLanguageProperties carries metadata; the same members beside it are ignored.
    const misplaced = { name: "a", description: "A", inputSchema: {}, execute: () => null };
    await manager.registerTool(misplaced);
    const tools = source.tools;
    const first = tools[1]!;
    // Neither the author's objects nor a Tool's lead back to the registration.
    schema.properties.query.type = "number";
    annotations.effectHint = "none";
    Object.assign(first.inputSchema!, { mutated: true });
    Object.assign(first.outputSchema!, { mutated: true });
    first.annotations!.effectHint = "none";
    // Another document's ToolSource, or a later one of this document, gets Tools of its own.
    const again = new ToolSource(window);
    await new Promise((resolve) => again.addEventListener("change", resolve));
    const empty = again.tools[0]!;
    const copied = again.tools[1]!;
    return {
      names: tools.map((tool) => tool.name),
      own: tools.map((tool) => Object.keys(tool)),
      fresh: copied !== first,
      // Each attribute returns the same object every time, so a change made through it stays.
      sameSchema: first.inputSchema === first.inputSchema,
      sameAnnotations: first.annotations === first.annotations,
      keptMutation: Object.hasOwn(first.inputSchema!, "mutated"),
      copied: {
        title: copied.title,
        description: copied.description,
        inputSchema: copied.inputSchema,
        outputSchema: copied.outputSchema,
        annotations: copied.annotations,
      },
      empty: {
        title: empty.title,
        description: empty.description,
        inputSchema: empty.inputSchema,
        outputSchema: empty.outputSchema,
        annotations: empty.annotations,
        origin: empty.origin,
        source: empty.source === window,
      },
    };
  });
  expect(result.names).toEqual(["a", "z"]);
  expect(result.own).toEqual([[], []]);
  expect(result).toMatchObject({
    fresh: true,
    sameSchema: true,
    sameAnnotations: true,
    keptMutation: true,
  });
  const schema = { type: "object", properties: { query: { type: "string" } } };
  expect(result.copied).toEqual({
    title: "",
    description: "Z",
    inputSchema: schema,
    outputSchema: schema,
    annotations: {
      audienceHint: "unknown",
      effectHint: "consequential",
      outputTrustHint: "unknown",
    },
  });
  expect(result.empty).toEqual({
    title: "",
    description: "",
    inputSchema: null,
    outputSchema: null,
    annotations: null,
    origin: "http://localhost:8793",
    source: true,
  });
});

test("a Tool's attributes are read-only", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const result = await page.evaluate(async () => {
    const source = new ToolSource(window);
    await window.toolManager!.registerTool({ name: "x", execute: () => null });
    const tool = source.tools[0]!;
    const descriptors = Object.entries(Object.getOwnPropertyDescriptors(Tool.prototype));
    return {
      instance: tool instanceof Tool,
      setters: descriptors.filter(([, { set }]) => set).map(([name]) => name),
      assigned: Reflect.set(tool, "name", "renamed"),
      name: tool.name,
      executeLength: tool.execute.length,
    };
  });

  expect(result).toEqual({
    instance: true,
    setters: [],
    assigned: false,
    name: "x",
    executeLength: 0,
  });
});

test("rejects invalid descriptors, duplicates and unserializable schemas", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const { outcomes, registered } = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const properties = { description: "Valid", inputSchema: { type: "object" }, outputSchema: {} };
    const good = { name: "valid", naturalLanguageProperties: properties, execute: () => null };
    await manager.registerTool(good);
    const circular = {};
    Object.assign(circular, { self: circular });
    const cases: [label: string, descriptor: unknown, expected: string][] = [
      ["null descriptor", null, "TypeError"],
      ["execute is not callable", { ...good, execute: 1 }, "TypeError"],
      ["name is a Symbol", { ...good, name: Symbol() }, "TypeError"],
      ["name is already registered", good, "InvalidStateError"],
      ["name is empty", { ...good, name: "" }, "InvalidStateError"],
      ["name has a disallowed character", { ...good, name: "invalid name" }, "InvalidStateError"],
      ["name exceeds 128 characters", { ...good, name: "a".repeat(129) }, "InvalidStateError"],
      [
        "naturalLanguageProperties is not an object",
        { ...good, name: "bad-properties", naturalLanguageProperties: 1 },
        "TypeError",
      ],
      // null converts to an empty dictionary, which lacks the required members.
      [
        "naturalLanguageProperties is null",
        { ...good, name: "null-properties", naturalLanguageProperties: null },
        "TypeError",
      ],
    ];
    const propertyCases: [label: string, changes: object, expected: string][] = [
      ["description is missing", { description: undefined }, "TypeError"],
      ["description is empty", { description: "" }, "InvalidStateError"],
      ["description is ASCII whitespace", { description: " \t\n\f\r " }, "InvalidStateError"],
      // U+000B VERTICAL TAB and U+00A0 NO-BREAK SPACE are not ASCII whitespace.
      ["description is a vertical tab", { description: "\v" }, "resolved"],
      ["description is a no-break space", { description: "\u00A0" }, "resolved"],
      ["inputSchema is missing", { inputSchema: undefined }, "TypeError"],
      ["inputSchema is not an object", { inputSchema: null }, "TypeError"],
      ["inputSchema is circular", { inputSchema: circular }, "TypeError"],
      [
        "inputSchema serializes to undefined",
        { inputSchema: { toJSON: () => undefined } },
        "TypeError",
      ],
      ["inputSchema serializes to a primitive", { inputSchema: { toJSON: () => 1 } }, "TypeError"],
      ["inputSchema serializes to null", { inputSchema: { toJSON: () => null } }, "TypeError"],
      ["inputSchema serializes to an array", { inputSchema: { toJSON: () => [1] } }, "TypeError"],
      ["inputSchema has no type", { inputSchema: {} }, "TypeError"],
      ["inputSchema has an array type", { inputSchema: { type: ["object"] } }, "TypeError"],
      [
        "inputSchema loses its type",
        { inputSchema: { type: "object", toJSON: () => ({}) } },
        "TypeError",
      ],
      ["outputSchema is missing", { outputSchema: undefined }, "TypeError"],
      ["outputSchema is not an object", { outputSchema: null }, "TypeError"],
      ["outputSchema is circular", { outputSchema: circular }, "TypeError"],
      [
        "outputSchema serializes to undefined",
        { outputSchema: { toJSON: () => undefined } },
        "TypeError",
      ],
      [
        "outputSchema serializes to a primitive",
        { outputSchema: { toJSON: () => "undefined" } },
        "TypeError",
      ],
      ["outputSchema serializes to null", { outputSchema: { toJSON: () => null } }, "TypeError"],
      ["outputSchema serializes to an array", { outputSchema: { toJSON: () => [1] } }, "resolved"],
      ["outputSchema is a BigInt", { outputSchema: BigInt(42) }, "TypeError"],
    ];
    for (const [label, changes, expected] of propertyCases) {
      const name = label.replaceAll(" ", "-");
      const naturalLanguageProperties = { ...properties, ...changes };
      cases.push([label, { ...good, name, naturalLanguageProperties }, expected]);
    }
    const results = [];
    for (const [label, descriptor, expected] of cases) {
      // @ts-expect-error Exercise invalid JavaScript callers at the Web IDL boundary.
      const outcome = await outcomeOf(() => manager.registerTool(descriptor));
      results.push({ label, outcome, expected });
    }
    return { outcomes: results, registered: source.tools.map((tool) => tool.name) };
  });
  for (const { label, outcome, expected } of outcomes) {
    expect(outcome, label).toBe(expected);
  }
  expect(registered).toEqual([
    "description-is-a-no-break-space",
    "description-is-a-vertical-tab",
    "outputSchema-serializes-to-an-array",
    "valid",
  ]);
});

test("registerTool() checks in order", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    await manager.registerTool({ name: "taken", execute: () => null });
    const unserializable = (reason: string) => ({
      toJSON(): object {
        throw reason;
      },
    });
    const properties = {
      description: "",
      inputSchema: unserializable("inputSchema"),
      outputSchema: unserializable("outputSchema"),
    };
    const tool = {
      name: "taken",
      naturalLanguageProperties: properties,
      execute: () => null,
      signal: AbortSignal.abort("signal"),
      exposedToOrigins: ["http://untrusted.test"],
      composedUnderAncestorOrigins: ["http://untrusted.test"],
    };
    const outcomes = [];
    // The first call is wrong in every way; each later one corrects what the last was rejected for.
    for (const [corrected, correct] of [
      ["nothing", () => {}],
      ["duplicate name", () => (tool.name = "invalid name")],
      ["invalid name", () => (tool.name = "x")],
      ["description", () => (properties.description = "D")],
      ["inputSchema", () => (properties.inputSchema = { toJSON: () => ({}) })],
      ["outputSchema", () => (properties.outputSchema = { toJSON: () => ({}) })],
      ["inputSchema type", () => (properties.inputSchema = { toJSON: () => ({ type: "object" }) })],
      ["signal", () => (tool.signal = new AbortController().signal)],
      ["exposedToOrigins", () => (tool.exposedToOrigins = [])],
      ["composedUnderAncestorOrigins", () => (tool.composedUnderAncestorOrigins = [])],
    ] as const) {
      correct();
      outcomes.push([corrected, await outcomeOf(() => manager.registerTool(tool))]);
    }
    return outcomes;
  });

  expect(outcome).toEqual([
    ["nothing", "InvalidStateError"],
    ["duplicate name", "InvalidStateError"],
    ["invalid name", "InvalidStateError"],
    ["description", "inputSchema"],
    ["inputSchema", "outputSchema"],
    ["outputSchema", "TypeError"],
    ["inputSchema type", "signal"],
    ["signal", "SecurityError"],
    ["exposedToOrigins", "SecurityError"],
    ["composedUnderAncestorOrigins", "resolved"],
  ]);
});

test("uses dictionary coercion without retaining or binding the tool object", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const result = await page.evaluate(async () => {
    "use strict";
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const descriptor = {
      name: 123,
      naturalLanguageProperties: {
        title: "\ud800",
        description: true,
        annotations: { effectHint: ["none"] },
        inputSchema: { type: "object" },
        outputSchema: {},
      },
      execute() {
        return this === undefined;
      },
    };
    // @ts-expect-error Web IDL coerces the deliberately non-string fields.
    await manager.registerTool(descriptor);
    // What the registration read is what it keeps.
    descriptor.name = 456;
    descriptor.execute = () => false;
    const tool = source.tools[0]!;
    return {
      name: tool.name,
      title: tool.title,
      description: tool.description,
      annotations: tool.annotations,
      result: await tool.execute({}),
    };
  });
  expect(result).toEqual({
    name: "123",
    title: "\ufffd",
    description: "true",
    annotations: { audienceHint: "unknown", effectHint: "none", outputTrustHint: "unknown" },
    result: true,
  });
});

test("registration updates ToolSources before it resolves, and abort unregisters", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const result = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const registration = new AbortController();
    const events: string[] = [];
    source.onchange = () => events.push(`change:${source.tools.length}`);
    const tool = { name: "x", execute: () => null };
    const pending = manager.registerTool({ ...tool, signal: registration.signal });
    events.push(`sync:${source.tools.length}`);
    await Promise.resolve();
    events.push("microtask");
    await pending;
    events.push("registered");
    // The tool is gone from the tool map at once, also for an abort listener added after it was
    // registered, and from the ToolSource in a task.
    const { promise: reused, resolve: reuse } = Promise.withResolvers<unknown>();
    registration.signal.addEventListener("abort", () => {
      reuse(outcomeOf(() => manager.registerTool(tool)));
    });
    registration.abort();
    events.push(`aborted:${source.tools.length}`);
    events.push(`reused:${await reused}`);
    return events;
  });
  expect(result).toEqual([
    "sync:0",
    "microtask",
    "change:1",
    "registered",
    "aborted:1",
    "change:0",
    "change:1",
    "reused:resolved",
  ]);
});

test("rejects aborted registration and permits reusing its name", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const descriptor = { name: "x", execute: () => null };
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
    const pending = manager
      .registerTool({ ...descriptor, signal: controller.signal })
      .catch((error) => error);
    controller.abort("cancel-registration");
    const reason = await pending;
    await manager.registerTool(descriptor);
    return [reason, source.tools.length];
  });

  expect(outcome).toEqual(["cancel-registration", 1]);
});

test("an abort event that the page dispatches runs no abort steps", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const registration = new AbortController();
    const observation = new AbortController();
    const execution = new AbortController();
    const source = new ToolSource(window, { signal: observation.signal });
    const tool = { name: "x", execute: () => null };
    await manager.registerTool({ ...tool, signal: registration.signal });
    const running = source.tools[0]!.execute({}, { signal: execution.signal });
    for (const { signal } of [registration, observation, execution]) {
      signal.dispatchEvent(new Event("abort"));
    }
    const afterEvents = {
      duplicate: await outcomeOf(() => manager.registerTool(tool)),
      listed: source.tools.length,
      execution: await outcomeOf(() => running),
    };
    // The steps still run when the signals are aborted.
    registration.abort();
    observation.abort();
    return {
      afterEvents,
      reused: await outcomeOf(() => manager.registerTool(tool)),
      listed: source.tools.length,
    };
  });

  expect(outcome).toEqual({
    afterEvents: { duplicate: "InvalidStateError", listed: 1, execution: "resolved" },
    reused: "resolved",
    listed: 0,
  });
});

test("registerTool() rejects when its ToolSources cannot be updated", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(() => {
    // The update takes a turn of the window's messages.
    window.postMessage = () => {
      throw new RangeError("replaced");
    };
    return outcomeOf(() => window.toolManager!.registerTool({ name: "x", execute: () => null }));
  });

  expect(outcome).toBe("RangeError");
});

test("registerTool() checks the name again after serializing the schemas", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    let inner: Promise<unknown> | undefined;
    const outer = await outcomeOf(() =>
      manager.registerTool({
        name: "same",
        naturalLanguageProperties: {
          description: "Outer",
          inputSchema: {
            toJSON() {
              inner = outcomeOf(() =>
                manager.registerTool({ name: "same", execute: () => "inner" }),
              );
              return {};
            },
          },
          outputSchema: {},
        },
        execute: () => "outer",
      }),
    );
    const sameName = [outer, await inner];
    return { sameName, results: await Promise.all(source.tools.map((tool) => tool.execute())) };
  });

  expect(outcome).toEqual({ sameName: ["InvalidStateError", "resolved"], results: ["inner"] });
});

test("registerTool() checks the document again after serializing the schemas", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  await addFrame(page.mainFrame(), "child");
  const outcome = await page.evaluate(async () => {
    const iframe = document.querySelector("iframe")!;
    const frameManager = iframe.contentWindow!.toolManager!;
    const detached = await outcomeOf(() =>
      frameManager.registerTool({
        name: "detaching",
        naturalLanguageProperties: {
          description: "Detaching",
          inputSchema: {},
          outputSchema: {
            toJSON() {
              iframe.remove();
              return {};
            },
          },
        },
        execute: () => null,
      }),
    );
    return { detached, connected: iframe.isConnected };
  });

  expect(outcome).toEqual({ detached: "InvalidStateError", connected: false });
});

test("a detached frame rejects even when its exception constructor was never read", async ({
  page,
}) => {
  // The /app iframe installs the polyfill; this document deliberately does not.
  await addFrame(page.mainFrame(), "app", { path: "/app" });
  const result = await page.evaluate(async () => {
    const iframe = document.querySelector("iframe")!;
    const manager = iframe.contentWindow!.toolManager!;
    iframe.remove();
    try {
      await manager.registerTool({ name: "detached", execute: () => null });
      return "resolved";
    } catch (error) {
      if (!error || typeof error !== "object" || !("name" in error)) {
        throw error;
      }
      return { name: error.name, type: Object.prototype.toString.call(error) };
    }
  });
  expect(result).toEqual({ name: "InvalidStateError", type: "[object DOMException]" });
});

test("waitForToolsUntil() converts any value and marks the promise as handled", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const conversions = [];
    for (const args of [[42], [undefined], [Promise.resolve()], []]) {
      try {
        Reflect.apply(manager.waitForToolsUntil, manager, args);
        conversions.push("returned");
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error;
        }
        conversions.push(error.name);
      }
    }

    // Compared by reason: the polyfill reacts to a promise of its own that follows the argument.
    const unhandled: unknown[] = [];
    const ignoredReported = new Promise<void>((resolve) => {
      window.addEventListener("unhandledrejection", (event) => {
        event.preventDefault();
        unhandled.push(event.reason);
        if (event.reason === "ignored") {
          resolve();
        }
      });
    });
    manager.waitForToolsUntil(Promise.reject("awaited"));
    // A registration resolves from a later task, so "awaited" would be reported before "ignored".
    await manager.registerTool({ name: "later", execute: () => null });
    void Promise.reject("ignored");
    await ignoredReported;
    return { conversions, unhandled };
  });

  expect(outcome).toEqual({
    conversions: ["returned", "returned", "returned", "TypeError"],
    unhandled: ["ignored"],
  });
});

test("waitForToolsUntil() synchronously reads neither a promise's constructor nor Promise[Symbol.species]", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(() => {
    const manager = window.toolManager!;
    const reads: string[] = [];
    const speciesDescriptor = Object.getOwnPropertyDescriptor(Promise, Symbol.species)!;
    Object.defineProperty(Promise, Symbol.species, {
      configurable: true,
      get() {
        reads.push("species");
        throw new Error("Read Promise[Symbol.species]");
      },
    });
    const awaited = Promise.resolve();
    Object.defineProperty(awaited, "constructor", {
      get() {
        reads.push("constructor");
        throw new Error("Read the promise's constructor");
      },
    });
    const errors = [];
    try {
      // Web IDL resolves a new promise with the argument and reacts without a species lookup.
      for (const value of [awaited, 42]) {
        try {
          Reflect.apply(manager.waitForToolsUntil, manager, [value]);
          errors.push("returned");
        } catch (error) {
          if (!(error instanceof Error)) {
            throw error;
          }
          errors.push(error.message);
        }
      }
    } finally {
      Object.defineProperty(Promise, Symbol.species, speciesDescriptor);
    }
    return { errors, reads };
  });

  expect(outcome).toEqual({ errors: ["returned", "returned"], reads: [] });
});

test("the ToolSource constructor converts its arguments, then checks the source", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  await addFrame(page.mainFrame(), "child");
  const outcome = await page.evaluate(async () => {
    const iframe = document.querySelector("iframe")!;
    const frameWindow = iframe.contentWindow!;
    const live = new ToolSource(frameWindow);
    iframe.remove();
    let reads = 0;
    const counted = {
      get fromOrigins() {
        reads++;
        return undefined;
      },
    };
    const results: [string, unknown][] = [];
    for (const [label, args] of Object.entries({
      "no source": [],
      "null source": [null],
      "undefined source": [undefined, counted],
      "object source": [{}, counted],
      "document source": [document, counted],
      "number source": [1, counted],
      "own window": [window],
      "null options": [window, null],
      "undefined options": [window, undefined],
      "primitive options": [window, 1],
      "fromOrigins is a string": [window, { fromOrigins: "https://example.test" }],
      "fromOrigins is null": [window, { fromOrigins: null }],
      "untrustworthy fromOrigins": [window, { fromOrigins: ["http://untrusted.test"] }],
      "signal is not an AbortSignal": [window, { signal: {} }],
      "signal is null": [window, { signal: null }],
      // The origins are converted to strings before the signal is read, and parsed after.
      "untrustworthy fromOrigins and an invalid signal": [
        window,
        { fromOrigins: ["http://untrusted.test"], signal: 1 },
      ],
      "removed frame": [frameWindow],
      // The source's browsing context is checked before the origins are parsed.
      "removed frame and untrustworthy fromOrigins": [
        frameWindow,
        { fromOrigins: ["http://untrusted.test"] },
      ],
      "removed frame and an invalid signal": [frameWindow, { signal: 1 }],
    })) {
      results.push([label, await outcomeOf(() => Reflect.construct(ToolSource, args))]);
    }
    // A ToolSource keeps returning its source after the browsing context is discarded.
    return { results, reads, source: live.source === frameWindow, tools: live.tools.length };
  });

  expect(outcome).toEqual({
    results: [
      ["no source", "TypeError"],
      ["null source", "TypeError"],
      ["undefined source", "TypeError"],
      ["object source", "TypeError"],
      ["document source", "TypeError"],
      ["number source", "TypeError"],
      ["own window", "resolved"],
      ["null options", "resolved"],
      ["undefined options", "resolved"],
      ["primitive options", "TypeError"],
      ["fromOrigins is a string", "TypeError"],
      ["fromOrigins is null", "TypeError"],
      ["untrustworthy fromOrigins", "SecurityError"],
      ["signal is not an AbortSignal", "TypeError"],
      ["signal is null", "TypeError"],
      ["untrustworthy fromOrigins and an invalid signal", "TypeError"],
      ["removed frame", "InvalidStateError"],
      ["removed frame and untrustworthy fromOrigins", "InvalidStateError"],
      ["removed frame and an invalid signal", "TypeError"],
    ],
    reads: 0,
    source: true,
    tools: 0,
  });
});

test("a ToolSource gets its first tools from a task, as a frozen array", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    await manager.registerTool({ name: "x", execute: () => null });
    const first = new ToolSource(window);
    const initial = first.tools;
    await new Promise((resolve) => first.addEventListener("change", resolve));
    const listed = first.tools;
    // Even when another ToolSource of the document already lists the window's tools.
    const second = new ToolSource(window);
    const secondInitial = second.tools.length;
    let firstChanges = 0;
    first.onchange = () => firstChanges++;
    await new Promise((resolve) => second.addEventListener("change", resolve));
    return {
      initial: [initial.length, Object.isFrozen(initial), Array.isArray(initial)],
      sameInitial: initial === first.tools,
      listed: [listed.map((tool) => tool.name), Object.isFrozen(listed), Array.isArray(listed)],
      appended: Reflect.set(listed, 1, listed[0]),
      secondInitial,
      second: second.tools.map((tool) => tool.name),
      // The first ToolSource's tools did not change: it keeps its array and fires no event.
      kept: first.tools === listed && first.tools[0] === listed[0],
      firstChanges,
      separate: second.tools !== listed && second.tools[0] !== listed[0],
    };
  });

  expect(outcome).toEqual({
    initial: [0, true, true],
    sameInitial: false,
    listed: [["x"], true, true],
    appended: false,
    secondInitial: 0,
    second: ["x"],
    kept: true,
    firstChanges: 0,
    separate: true,
  });
});

test("a ToolSource never lists a tool that was removed before it was created", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const record = (source: ToolSource): string[][] => {
      const lists: string[][] = [];
      source.onchange = () => lists.push(source.tools.map((tool) => tool.name));
      return lists;
    };
    const earlier = record(new ToolSource(window));
    const controller = new AbortController();
    const removed = outcomeOf(() =>
      manager.registerTool({ name: "removed", execute: () => null, signal: controller.signal }),
    );
    controller.abort();
    const later = record(new ToolSource(window));
    await manager.registerTool({ name: "kept", execute: () => null });
    return { earlier, later, removed: await removed };
  });

  expect(outcome).toEqual({
    earlier: [["removed"], [], ["kept"]],
    later: [["kept"]],
    removed: "AbortError",
  });
});

test("tools are sorted by the code units of their names", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const names = await page.evaluate(async () => {
    const source = new ToolSource(window);
    // A locale-aware comparison would order these as _ - . 10 9 a B Z.
    for (const name of ["a", "Z", "_", "9", "B", "10", "-", "."]) {
      await window.toolManager!.registerTool({ name, execute: () => null });
    }
    return source.tools.map((tool) => tool.name);
  });

  expect(names).toEqual(["-", ".", "10", "9", "B", "Z", "_", "a"]);
});

test("change fires once for each change of the list, and replaces every Tool", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const events: Event[] = [];
    const lists: (readonly WebMCP.Tool[])[] = [];
    source.addEventListener("change", (event) => {
      events.push(event);
      lists.push(source.tools);
    });
    const registration = new AbortController();
    const tool = { name: "b", execute: () => null };
    await manager.registerTool({ ...tool, signal: registration.signal });
    await manager.registerTool({ name: "a", execute: () => null });
    // The same name again is another registration, so it is another tool.
    registration.abort();
    await manager.registerTool(tool);
    const [event] = events;
    return {
      names: lists.map((tools) => tools.map(({ name }) => name).join()),
      event: {
        type: event!.type,
        constructor: Object.getPrototypeOf(event) === Event.prototype,
        target: event!.target === source,
        bubbles: event!.bubbles,
        cancelable: event!.cancelable,
        composed: event!.composed,
      },
      // A list that changed has new Tool objects, also for the tools that stayed.
      keptB: lists[1]![1] === lists[0]![0],
      keptA: lists[3]![0] === lists[1]![0],
      replacedB: lists[3]![1] !== lists[1]![1],
      current: source.tools === lists.at(-1),
    };
  });

  expect(outcome).toEqual({
    names: ["b", "a,b", "a", "a,b"],
    event: {
      type: "change",
      constructor: true,
      target: true,
      bubbles: false,
      cancelable: false,
      composed: false,
    },
    keptB: false,
    keptA: false,
    replacedB: true,
    current: true,
  });
});

test("a ToolSource aborted before it lists any tools stays empty and fires no change", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    await manager.registerTool({ name: "before", execute: () => null });
    const outcomes = [];
    for (const abortedAtFirst of [true, false]) {
      const controller = new AbortController();
      if (abortedAtFirst) {
        controller.abort();
      }
      const source = new ToolSource(window, { signal: controller.signal });
      const initial = source.tools;
      let changes = 0;
      source.onchange = () => changes++;
      controller.abort();
      // A registration resolves after the tasks that update the document's ToolSources.
      await manager.registerTool({ name: `after-${outcomes.length}`, execute: () => null });
      outcomes.push({
        tools: source.tools.length,
        same: source.tools === initial,
        source: source.source === window,
        changes,
      });
    }
    return outcomes;
  });

  expect(outcome).toEqual(Array(2).fill({ tools: 0, same: true, source: true, changes: 0 }));
});

test("aborting a ToolSource's signal empties its tools at once and fires change from a task", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const controller = new AbortController();
    const source = new ToolSource(window, { signal: controller.signal });
    const other = new ToolSource(window);
    await manager.registerTool({ name: "x", execute: () => null });
    const events: string[] = [];
    const listed = source.tools.length;
    controller.signal.addEventListener("abort", () => events.push(`abort:${source.tools.length}`));
    const changed = new Promise<void>((resolve) => {
      source.onchange = () => {
        events.push(`change:${source.tools.length}`);
        resolve();
      };
    });
    controller.abort();
    events.push(`sync:${source.tools.length}`);
    await Promise.resolve();
    events.push("microtask");
    await changed;
    // It stays empty, and another ToolSource of the same window is unaffected.
    await manager.registerTool({ name: "y", execute: () => null });
    return { listed, events, tools: source.tools.length, other: other.tools.length };
  });

  expect(outcome).toEqual({
    listed: 1,
    events: ["abort:0", "sync:0", "microtask", "change:0"],
    tools: 0,
    other: 2,
  });
});

test("a change handler that aborts a later ToolSource keeps the update from it", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const controller = new AbortController();
    const first = new ToolSource(window);
    const second = new ToolSource(window, { signal: controller.signal });
    let secondChanges = 0;
    first.onchange = () => controller.abort();
    second.onchange = () => secondChanges++;
    await window.toolManager!.registerTool({ name: "x", execute: () => null });
    return { first: first.tools.length, second: second.tools.length, secondChanges };
  });

  expect(outcome).toEqual({ first: 1, second: 0, secondChanges: 0 });
});

test("onchange is an event handler attribute", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const source = new ToolSource(window);
    const failures: string[] = [];
    window.addEventListener("error", (event) => failures.push(event.message));
    const initial = source.onchange;

    // A non-callable object is kept and never called; any other non-object becomes null.
    const object = {};
    Reflect.set(source, "onchange", object);
    const kept = Reflect.get(source, "onchange") === object;
    const coerced = [1, "handler", true, undefined].map((value) => {
      Reflect.set(source, "onchange", value);
      return Reflect.get(source, "onchange");
    });

    const order: string[] = [];
    source.addEventListener("change", () => order.push("first"));
    source.onchange = () => order.push("old");
    source.addEventListener("change", () => order.push("last"));
    // Replacing a handler keeps its place among the listeners.
    source.onchange = function (event) {
      order.push(this === source && event.type === "change" ? "new" : "wrong receiver");
    };
    // The handler is called without consulting its own call property.
    Object.defineProperty(source.onchange, "call", { value: null });
    await manager.registerTool({ name: "x", execute: () => null });
    // Clearing the handler removes its listener, so setting one again appends at the end.
    source.onchange = null;
    source.onchange = () => order.push("reassigned");
    await manager.registerTool({ name: "y", execute: () => null });

    const handled = Array.from(order);

    // Returning false cancels the event.
    source.onchange = () => false;
    const event = new Event("change", { cancelable: true });
    const dispatched = source.dispatchEvent(event);
    return {
      initial,
      kept,
      coerced,
      order: handled,
      dispatched,
      prevented: event.defaultPrevented,
      failures,
    };
  });

  expect(outcome).toEqual({
    initial: null,
    kept: true,
    coerced: [null, null, null, null],
    order: ["first", "new", "last", "first", "last", "reassigned"],
    dispatched: false,
    prevented: true,
    failures: [],
  });
});
