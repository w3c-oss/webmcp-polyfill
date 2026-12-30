import { test, expect } from "@playwright/test";
import { addFrame } from "./fixtures/add-frame.js";
import { defineOutcomeOf } from "./fixtures/outcome-of.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(defineOutcomeOf);
  await page.goto("/");
  expect(await page.evaluate(() => "modelContext" in document)).toBe(false);
});

test("operations reject invalid receivers before reading arguments", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    await manager.registerTool({ name: "x", execute: () => null });
    const tool = (await context.getTools())[0]!;
    let reads = 0;
    // The first member registerTool() reads, and the only one getTools() reads.
    const argument = {
      get composedUnderAncestorOrigins() {
        reads++;
        throw new Error("Read composedUnderAncestorOrigins before checking the receiver");
      },
      get fromOrigins() {
        reads++;
        throw new Error("Read fromOrigins before checking the receiver");
      },
    };
    const errors = [];
    for (const [owner, method] of [
      [manager, manager.registerTool],
      [manager, manager.waitForToolsUntil],
      [context, context.getTools],
      [tool, tool.execute],
    ] as const) {
      // Another interface's object is as invalid a receiver as any other object.
      const other = owner === manager ? context : manager;
      for (const receiver of [
        other,
        Object.create(Object.getPrototypeOf(owner)),
        null,
        undefined,
      ]) {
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
    return { reads, errors };
  });

  expect(outcome).toEqual({ reads: 0, errors: Array(16).fill("TypeError") });
});

test("origin lists accept only potentially trustworthy origins", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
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
        await outcomeOf(() => context.getTools({ fromOrigins: [origin] })),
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
    return { results, registered: (await context.getTools()).length };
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

test("registration rejects a signal that is not an AbortSignal", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const results: [string, string][] = [];
    const tool = { name: "x", execute: () => null };
    for (const signal of [1, {}, null, "abort"]) {
      const label = JSON.stringify(signal);
      try {
        // @ts-expect-error Exercise invalid JavaScript callers at the Web IDL boundary.
        await window.toolManager!.registerTool({ ...tool, signal });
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

test("an already-aborted registration signal registers nothing and fires no toolchange", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    let changes = 0;
    context.ontoolchange = () => changes++;
    let reason: unknown;
    try {
      await manager.registerTool({
        name: "x",
        execute: () => null,
        signal: AbortSignal.abort("already aborted"),
      });
    } catch (error) {
      reason = error;
    }
    // getTools() resolves from a queued task, so awaiting it drains any pending toolchange.
    const tools = await context.getTools();
    return { reason, count: tools.length, changes };
  });

  expect(outcome).toEqual({ reason: "already aborted", count: 0, changes: 0 });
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
    const context = document.modelContext!;
    const manager = window.toolManager!;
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
      const tool = (await context.getTools()).find((listed) => listed.name === name);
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
    const context = document.modelContext!;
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
        await context.getTools({ fromOrigins: origins });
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
    const context = document.modelContext!;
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
            context.getTools({ fromOrigins: iterator })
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
  const frame = await page.evaluate(async () => {
    const iframe = document.querySelector("iframe")!;
    const context = iframe.contentDocument!.modelContext!;
    const manager = iframe.contentWindow!.toolManager!;
    const tool = (await context.getTools())[0]!;
    const frameWindow = iframe.contentDocument!.defaultView!;
    const FrameException = frameWindow.DOMException;
    const FrameTypeError = frameWindow.TypeError;
    iframe.remove();
    const errors = [];
    for (const operation of [
      () => context.getTools(),
      () => manager.registerTool({ name: "detached", execute: () => null }),
      () => tool.execute({}),
      () => manager.waitForToolsUntil(new Promise(() => {})),
      // Argument conversion precedes the fully active check.
      () => Reflect.apply(manager.waitForToolsUntil, manager, []),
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
    return errors;
  });
  expect(frame).toEqual([...Array(4).fill("InvalidStateError"), "TypeError"]);
});

test("installs once, exposes only standard members, and keeps document identity", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const initial = await page.evaluateHandle(() => document.modelContext);
  const result = await page.evaluate(() => {
    const context = document.modelContext!;
    const constructor = "ModelContext" in window ? window.ModelContext : undefined;
    if (typeof constructor !== "function") {
      throw new Error("ModelContext constructor is missing");
    }
    const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, "modelContext")!;
    let constructionError = "";
    try {
      Reflect.construct(constructor, []);
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      constructionError = error.name;
    }
    const getterErrors = [];
    for (const receiver of [{}, Object.create(Document.prototype), null, undefined, 1]) {
      try {
        descriptor.get!.call(receiver);
        getterErrors.push("resolved");
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error;
        }
        getterErrors.push(error.name);
      }
    }
    return {
      same: context === document.modelContext,
      members: Object.keys(Object.getPrototypeOf(context)).sort(),
      own: Object.keys(context),
      brand: Object.prototype.toString.call(context),
      instance: context instanceof constructor && context instanceof EventTarget,
      constructorParent: Object.getPrototypeOf(constructor) === EventTarget,
      constructorName: constructor.name,
      writable: descriptor.set !== undefined,
      alias: "modelContext" in navigator,
      testing: "modelContextTesting" in navigator,
      getToolsLength: context.getTools.length,
      constructionError,
      getterErrors,
    };
  });
  expect(result).toEqual({
    same: true,
    members: ["getTools", "ontoolchange"],
    own: [],
    brand: "[object ModelContext]",
    instance: true,
    constructorParent: true,
    constructorName: "ModelContext",
    writable: false,
    alias: false,
    testing: false,
    getToolsLength: 0,
    constructionError: "TypeError",
    getterErrors: ["TypeError", "TypeError", "TypeError", "TypeError", "TypeError"],
  });
  const getter = await page.evaluateHandle(
    () => Object.getOwnPropertyDescriptor(Document.prototype, "modelContext")!.get,
  );
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(
    ([previous, previousGetter]) => ({
      context: document.modelContext === previous,
      getter:
        Object.getOwnPropertyDescriptor(Document.prototype, "modelContext")!.get === previousGetter,
    }),
    [initial, getter] as const,
  );

  expect(outcome).toEqual({ context: true, getter: true });
});

test("does not install over an existing toolManager", async ({ page }) => {
  // Stands in for a browser that has the tool manager but no document.modelContext.
  await page.evaluate(() => {
    Object.defineProperty(window, "toolManager", { value: "native", configurable: true });
  });
  await page.addScriptTag({ url: "/auto.js" });

  const outcome = await page.evaluate(() => [window.toolManager, "modelContext" in document]);
  expect(outcome).toEqual(["native", false]);
});

test("window.toolManager is the document's ToolManager and exposes only standard members", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const initial = await page.evaluateHandle(() => window.toolManager);
  const result = await page.evaluate(() => {
    const manager = window.toolManager!;
    const constructor = window.ToolManager;
    // Web IDL defines the attributes of a [Global] interface on the object itself.
    const descriptor = Object.getOwnPropertyDescriptor(window, "toolManager")!;
    let constructionError = "";
    try {
      Reflect.construct(constructor, []);
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      constructionError = error.name;
    }
    const getterErrors = [];
    for (const receiver of [{}, document, 1]) {
      try {
        descriptor.get!.call(receiver);
        getterErrors.push("resolved");
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error;
        }
        getterErrors.push(error.name);
      }
    }
    return {
      same: manager === window.toolManager,
      // Web IDL reads a null or undefined receiver as the realm's global object.
      globalReceiver: [null, undefined].map(
        (receiver) => descriptor.get!.call(receiver) === manager,
      ),
      isModelContext: Object.is(manager, document.modelContext),
      members: Object.keys(Object.getPrototypeOf(manager)).sort(),
      own: Object.keys(manager),
      brand: Object.prototype.toString.call(manager),
      instance: manager instanceof constructor,
      constructorParent: Object.getPrototypeOf(constructor) === Function.prototype,
      constructorName: constructor.name,
      attribute: [descriptor.enumerable, descriptor.configurable, descriptor.set],
      getterName: descriptor.get!.name,
      lengths: [manager.registerTool.length, manager.waitForToolsUntil.length],
      constructionError,
      getterErrors,
    };
  });
  expect(result).toEqual({
    same: true,
    globalReceiver: [true, true],
    isModelContext: false,
    members: ["registerTool", "waitForToolsUntil"],
    own: [],
    brand: "[object ToolManager]",
    instance: true,
    constructorParent: true,
    constructorName: "ToolManager",
    attribute: [true, true, undefined],
    getterName: "get toolManager",
    lengths: [1, 1],
    constructionError: "TypeError",
    getterErrors: ["TypeError", "TypeError", "TypeError"],
  });

  await page.addScriptTag({ url: "/auto.js" });
  const kept = await page.evaluate((previous) => window.toolManager === previous, initial);
  expect(kept).toBe(true);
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
    await frameManager.registerTool({ name: "framed", execute: () => null });
    const ownTools = await document.modelContext!.getTools();

    const getToolManager = Object.getOwnPropertyDescriptor(window, "toolManager")!.get!;
    const distinct = frameManager !== window.toolManager;
    // This realm's getter returns another window's own ToolManager, not a second one.
    const getter = getToolManager.call(frameWindow) === frameManager;
    // Registering through the frame's ToolManager puts the tool in the frame document's tool map.
    const sources = ownTools.map((tool) => tool.source === frameWindow);
    iframe.remove();
    return { distinct, getter, sources, detached: frameWindow.toolManager === frameManager };
  });

  expect(outcome).toEqual({ distinct: true, getter: true, sources: [true], detached: true });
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
      registration: await manager.registerTool({ name: "navigated", execute: () => null }).then(
        () => "resolved",
        (error: Error) => error.name,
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

test("getTools() resolves with new, sorted Tool snapshots of registration metadata", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const result = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const schema = { type: "object", properties: { query: { type: "string" } } };
    const annotations: WebMCP.ToolAnnotations = { effectHint: "consequential" };
    await manager.registerTool({
      name: "z",
      naturalLanguageProperties: {
        description: "Z",
        inputSchema: schema,
        annotations,
        outputSchema: {},
      },
      execute: () => null,
    });
    // Only naturalLanguageProperties carries metadata; the same members beside it are ignored.
    const misplaced = { name: "a", description: "A", inputSchema: {}, execute: () => null };
    await manager.registerTool(misplaced);
    schema.properties.query.type = "number";
    annotations.effectHint = "none";
    const tools = await context.getTools();
    const first = tools[1]!;
    const firstSchema = JSON.stringify(first.inputSchema);
    Object.assign(first.inputSchema!, { mutated: true });
    first.annotations!.effectHint = "none";
    const again = await context.getTools();
    const empty = again[0]!;
    const copied = again[1]!;
    return {
      names: tools.map((tool) => tool.name),
      own: tools.map((tool) => Object.keys(tool)),
      fresh: copied !== first,
      // Each attribute returns the same object every time, so a change made through it stays.
      sameSchema: first.inputSchema === first.inputSchema,
      keptMutation: Object.hasOwn(first.inputSchema!, "mutated"),
      firstSchema,
      nextSchema: JSON.stringify(copied.inputSchema),
      annotations: copied.annotations,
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
  expect(result).toMatchObject({ fresh: true, sameSchema: true, keptMutation: true });
  expect(result.firstSchema).toBe(result.nextSchema);
  expect(JSON.parse(result.nextSchema!)).toEqual({
    type: "object",
    properties: { query: { type: "string" } },
  });
  expect(result.annotations).toEqual({
    audienceHint: "unknown",
    effectHint: "consequential",
    outputTrustHint: "unknown",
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

test("Tool is a non-constructible interface with read-only attributes", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const result = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    await manager.registerTool({ name: "x", execute: () => null });
    const [tool] = await context.getTools();
    const toolInterface = window.Tool;
    const errorName = (action: () => unknown): string => {
      try {
        action();
        return "none";
      } catch (error) {
        return error instanceof Error ? error.name : String(error);
      }
    };
    const descriptors = Object.entries(Object.getOwnPropertyDescriptors(toolInterface.prototype));
    const nameGetter = Object.getOwnPropertyDescriptor(toolInterface.prototype, "name")!.get!;
    return {
      construct: errorName(() => Reflect.construct(toolInterface, [])),
      call: errorName(() => Reflect.apply(toolInterface, undefined, [])),
      interfaceName: toolInterface.name,
      instance: tool instanceof toolInterface,
      brand: Object.prototype.toString.call(tool),
      attributes: descriptors
        .filter(([, descriptor]) => descriptor.get)
        .map(([key, descriptor]) => [key, descriptor.enumerable, descriptor.set === undefined]),
      operations: descriptors
        .filter(([key, descriptor]) => key !== "constructor" && descriptor.value)
        .map(([key, descriptor]) => [key, descriptor.enumerable, descriptor.value.length]),
      symbols: Object.getOwnPropertySymbols(toolInterface.prototype).map(String),
      assigned: Reflect.set(tool!, "name", "renamed"),
      name: tool!.name,
      receivers: [{}, Object.create(toolInterface.prototype)].map((receiver) =>
        errorName(() => Reflect.apply(nameGetter, receiver, [])),
      ),
    };
  });

  expect(result).toEqual({
    construct: "TypeError",
    call: "TypeError",
    interfaceName: "Tool",
    instance: true,
    brand: "[object Tool]",
    attributes: [
      ["name", true, true],
      ["title", true, true],
      ["description", true, true],
      ["inputSchema", true, true],
      ["outputSchema", true, true],
      ["source", true, true],
      ["origin", true, true],
      ["annotations", true, true],
    ],
    operations: [["execute", true, 0]],
    symbols: ["Symbol(Symbol.toStringTag)"],
    assigned: false,
    name: "x",
    receivers: ["TypeError", "TypeError"],
  });
});

test("rejects invalid descriptors, duplicates and unserializable schemas", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const { rejections, registered } = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const properties = { description: "Valid", inputSchema: { type: "object" }, outputSchema: {} };
    const good = { name: "valid", naturalLanguageProperties: properties, execute: () => null };
    const describedBy = (name: string, changes: object) => ({
      ...good,
      name,
      naturalLanguageProperties: { ...properties, ...changes },
    });
    await manager.registerTool(good);
    const circular = {};
    Object.assign(circular, { self: circular });
    const cases = [
      ["null descriptor", null],
      ["execute is not callable", { ...good, execute: 1 }],
      ["name is a Symbol", { ...good, name: Symbol() }],
      ["name is already registered", good],
      ["name is empty", { ...good, name: "" }],
      ["name has a disallowed character", { ...good, name: "invalid name" }],
      ["name exceeds 128 characters", { ...good, name: "a".repeat(129) }],
      [
        "naturalLanguageProperties is not an object",
        { ...good, name: "bad-properties", naturalLanguageProperties: 1 },
      ],
      // null converts to an empty dictionary, which lacks the required members.
      [
        "naturalLanguageProperties is null",
        { ...good, name: "null-properties", naturalLanguageProperties: null },
      ],
      ["description is missing", describedBy("no-description", { description: undefined })],
      ["description is empty", describedBy("empty", { description: "" })],
      ["description is ASCII whitespace", describedBy("blank", { description: " \t\n\f\r " })],
      // U+000B VERTICAL TAB and U+00A0 NO-BREAK SPACE are not ASCII whitespace.
      ["description is a vertical tab", describedBy("vertical-tab", { description: "\v" })],
      ["description is a no-break space", describedBy("nbsp", { description: "\u00A0" })],
      ["inputSchema is missing", describedBy("no-schema", { inputSchema: undefined })],
      ["inputSchema is not an object", describedBy("bad-schema", { inputSchema: null })],
      ["inputSchema is circular", describedBy("circular", { inputSchema: circular })],
      [
        "inputSchema serializes to undefined",
        describedBy("undefined", { inputSchema: { toJSON: () => undefined } }),
      ],
      [
        "inputSchema serializes to a primitive",
        describedBy("primitive-schema", { inputSchema: { toJSON: () => 1 } }),
      ],
      [
        "inputSchema serializes to null",
        describedBy("null-schema", { inputSchema: { toJSON: () => null } }),
      ],
      [
        "inputSchema serializes to an array",
        describedBy("array-schema", { inputSchema: { toJSON: () => [1] } }),
      ],
      ["inputSchema has no type", describedBy("no-type", { inputSchema: {} })],
      [
        "inputSchema has an array type",
        describedBy("array-type", { inputSchema: { type: ["object"] } }),
      ],
      [
        "inputSchema loses its type",
        describedBy("lost-type", { inputSchema: { type: "object", toJSON: () => ({}) } }),
      ],
      ["outputSchema is missing", describedBy("no-output", { outputSchema: undefined })],
      ["outputSchema is not an object", describedBy("bad-output", { outputSchema: null })],
      ["outputSchema is circular", describedBy("circular-output", { outputSchema: circular })],
      [
        "outputSchema serializes to undefined",
        describedBy("undefined-output", { outputSchema: { toJSON: () => undefined } }),
      ],
      [
        "outputSchema serializes to a primitive",
        describedBy("primitive-output", { outputSchema: { toJSON: () => "undefined" } }),
      ],
      [
        "outputSchema serializes to null",
        describedBy("null-output", { outputSchema: { toJSON: () => null } }),
      ],
      [
        "outputSchema serializes to an array",
        describedBy("array-output", { outputSchema: { toJSON: () => [1] } }),
      ],
      ["outputSchema is a BigInt", describedBy("bigint-output", { outputSchema: BigInt(42) })],
    ] as const;
    const results: [string, string][] = [];
    for (const [label, descriptor] of cases) {
      try {
        // @ts-expect-error Exercise invalid JavaScript callers at the Web IDL boundary.
        await manager.registerTool(descriptor);
        results.push([label, "resolved"]);
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error;
        }
        results.push([label, error.name]);
      }
    }
    const tools = await context.getTools();
    return { rejections: results, registered: tools.map((tool) => tool.name) };
  });
  expect(rejections).toEqual([
    ["null descriptor", "TypeError"],
    ["execute is not callable", "TypeError"],
    ["name is a Symbol", "TypeError"],
    ["name is already registered", "InvalidStateError"],
    ["name is empty", "InvalidStateError"],
    ["name has a disallowed character", "InvalidStateError"],
    ["name exceeds 128 characters", "InvalidStateError"],
    ["naturalLanguageProperties is not an object", "TypeError"],
    ["naturalLanguageProperties is null", "TypeError"],
    ["description is missing", "TypeError"],
    ["description is empty", "InvalidStateError"],
    ["description is ASCII whitespace", "InvalidStateError"],
    ["description is a vertical tab", "resolved"],
    ["description is a no-break space", "resolved"],
    ["inputSchema is missing", "TypeError"],
    ["inputSchema is not an object", "TypeError"],
    ["inputSchema is circular", "TypeError"],
    ["inputSchema serializes to undefined", "TypeError"],
    ["inputSchema serializes to a primitive", "TypeError"],
    ["inputSchema serializes to null", "TypeError"],
    ["inputSchema serializes to an array", "TypeError"],
    ["inputSchema has no type", "TypeError"],
    ["inputSchema has an array type", "TypeError"],
    ["inputSchema loses its type", "TypeError"],
    ["outputSchema is missing", "TypeError"],
    ["outputSchema is not an object", "TypeError"],
    ["outputSchema is circular", "TypeError"],
    ["outputSchema serializes to undefined", "TypeError"],
    ["outputSchema serializes to a primitive", "TypeError"],
    ["outputSchema serializes to null", "TypeError"],
    ["outputSchema serializes to an array", "resolved"],
    ["outputSchema is a BigInt", "TypeError"],
  ]);
  expect(registered).toEqual([
    "array-output",
    "nbsp",
    "valid",
    "vertical-tab",
  ]);
});

test("outputSchema is a snapshot and does not validate results", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const result = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const inputSchema = { type: "object", properties: { query: { type: "string" } } };
    const outputSchema = {
      type: "object",
      properties: { result: { type: "string", description: "The result string" } },
      required: ["result"],
    };
    // Declared as ToolManagerTool: the result deliberately does not match outputSchema.
    const shaped: WebMCP.ToolManagerTool = {
      name: "shaped",
      naturalLanguageProperties: { description: "Shaped", inputSchema, outputSchema },
      execute: () => "not an object",
    };
    await manager.registerTool(shaped);
    inputSchema.properties.query.type = "number";
    outputSchema.properties.result.type = "number";
    outputSchema.required.push("extra");

    const shapedTool = (await context.getTools())[0]!;
    const returnedOutput = shapedTool.outputSchema;
    if (
      typeof returnedOutput !== "object" ||
      returnedOutput === null ||
      !("properties" in returnedOutput)
    ) {
      throw new Error("shaped outputSchema was not returned");
    }
    const properties = Reflect.get(returnedOutput, "properties");
    if (typeof properties !== "object" || properties === null) {
      throw new Error("shaped outputSchema has no properties");
    }
    const resultProperty = Reflect.get(properties, "result");
    if (typeof resultProperty !== "object" || resultProperty === null) {
      throw new Error("shaped outputSchema has no result property");
    }
    Reflect.set(resultProperty, "type", "boolean");
    const copied = (await context.getTools())[0]!;
    return {
      shapedInput: copied.inputSchema,
      shapedOutput: copied.outputSchema,
      execution: await shapedTool.execute({}),
    };
  });

  expect(result.shapedInput).toEqual({
    type: "object",
    properties: { query: { type: "string" } },
  });
  expect(result.shapedOutput).toEqual({
    type: "object",
    properties: { result: { type: "string", description: "The result string" } },
    required: ["result"],
  });
  expect(result.execution).toBe('"not an object"');
});

test("rejects an unserializable outputSchema before an aborted signal", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const invalid: WebMCP.ToolManagerTool = {
      name: "aborted-output",
      naturalLanguageProperties: {
        description: "Aborted output",
        inputSchema: { type: "object" },
        outputSchema: { type: "object", properties: { prop: circular } },
      },
      execute: () => null,
    };
    let rejection: unknown;
    try {
      await manager.registerTool({ ...invalid, signal: AbortSignal.abort("aborted") });
      rejection = "resolved";
    } catch (error) {
      rejection = error instanceof Error ? error.name : error;
    }

    let outputSerialized = false;
    const ordering = {
      name: "ordering",
      naturalLanguageProperties: {
        description: "Ordering",
        inputSchema: {
          toJSON() {
            throw new TypeError("bad input schema");
          },
        },
        outputSchema: {
          toJSON() {
            outputSerialized = true;
            return {};
          },
        },
      },
      execute: () => null,
    };
    let orderingError = "";
    try {
      await manager.registerTool(ordering);
    } catch (error) {
      orderingError = error instanceof Error ? error.name : "not an error";
    }

    const stringSchema = {
      name: "string-undefined",
      naturalLanguageProperties: {
        description: "String undefined",
        inputSchema: { type: "object" },
        outputSchema: { toJSON: () => "undefined" },
      },
      execute: () => null,
    };
    let stringSchemaError = "";
    try {
      await manager.registerTool(stringSchema);
    } catch (error) {
      stringSchemaError = error instanceof Error ? error.name : "not an error";
    }
    const tools = await context.getTools();
    return {
      rejection,
      orderingError,
      outputSerialized,
      stringSchemaError,
      names: tools.map((tool) => tool.name),
    };
  });

  expect(outcome).toEqual({
    rejection: "TypeError",
    orderingError: "TypeError",
    outputSerialized: false,
    stringSchemaError: "TypeError",
    names: [],
  });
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
    const context = document.modelContext!;
    const manager = window.toolManager!;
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
    const tool = (await context.getTools())[0]!;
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
    result: "true",
  });
});

test("queues toolchange and resolves registration after notification; abort unregisters", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const result = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const registration = new AbortController();
    const events: string[] = [];
    context.ontoolchange = () => events.push("change");
    const pending = manager.registerTool({
      name: "x",
      execute: () => null,
      signal: registration.signal,
    });
    events.push("sync");
    await Promise.resolve();
    events.push("microtask");
    await pending;
    events.push("registered");
    registration.abort();
    const tools = await context.getTools();
    return { events, count: tools.length };
  });
  expect(result).toEqual({
    events: ["sync", "microtask", "change", "registered", "change"],
    count: 0,
  });
});

test("ontoolchange ignores a handler's own call property", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const events = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const notifications: string[] = [];
    context.ontoolchange = function (event) {
      notifications.push(this === context ? event.type : "wrong receiver");
    };
    Object.defineProperty(context.ontoolchange, "call", { value: null });

    await manager.registerTool({ name: "event", execute: () => null });
    return notifications;
  });

  expect(events).toEqual(["toolchange"]);
});

test("ontoolchange keeps a non-callable object and treats other values as null", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const failures: string[] = [];
    window.addEventListener("error", (event) => failures.push(event.message));
    const handler = {};
    Reflect.set(context, "ontoolchange", handler);
    const kept = Reflect.get(context, "ontoolchange") === handler;
    await manager.registerTool({ name: "x", execute: () => null });
    const coerced = [1, "handler", true].map((value) => {
      Reflect.set(context, "ontoolchange", value);
      return Reflect.get(context, "ontoolchange");
    });
    return { kept, coerced, failures };
  });

  expect(outcome).toEqual({ kept: true, coerced: [null, null, null], failures: [] });
});

test("returning false from ontoolchange cancels a cancelable event", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(() => {
    const context = document.modelContext!;
    context.ontoolchange = () => false;
    const event = new Event("toolchange", { cancelable: true });
    const dispatched = context.dispatchEvent(event);
    return { dispatched, defaultPrevented: event.defaultPrevented };
  });

  expect(outcome).toEqual({ dispatched: false, defaultPrevented: true });
});

test("preserves event-handler listener order when the handler is replaced", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const order: string[] = [];
    context.addEventListener("toolchange", () => order.push("first"));
    context.ontoolchange = () => order.push("old");
    context.addEventListener("toolchange", () => order.push("last"));
    context.ontoolchange = function () {
      order.push(this === context ? "new" : "wrong-this");
    };
    await manager.registerTool({ name: "x", execute: () => null });
    // Clearing the handler removes its listener, so setting one again appends at the end.
    context.ontoolchange = null;
    context.ontoolchange = () => order.push("reassigned");
    await manager.registerTool({ name: "y", execute: () => null });
    return order;
  });

  expect(outcome).toEqual(["first", "new", "last", "first", "last", "reassigned"]);
});

test("rejects aborted registration and permits reusing its name", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const descriptor = { name: "x", execute: () => null };
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
    const pending = manager
      .registerTool({ ...descriptor, signal: controller.signal })
      .catch((error) => error);
    controller.abort("cancel-registration");
    const reason = await pending;
    await manager.registerTool(descriptor);
    const tools = await context.getTools();
    return [reason, tools.length];
  });

  expect(outcome).toEqual(["cancel-registration", 1]);
});

test("a duplicate name from the same script rejects before an aborted signal", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const descriptor = { name: "b", execute: () => null };
    const controller = new AbortController();
    controller.abort();
    const first = manager.registerTool(descriptor);
    const second = manager.registerTool({ ...descriptor, signal: controller.signal });
    return Promise.all(
      [first, second].map((pending) =>
        pending.then(
          () => "resolved",
          (error: Error) => error.name,
        ),
      ),
    );
  });

  expect(outcome).toEqual(["resolved", "InvalidStateError"]);
});

test("registerTool() checks the name again after serializing the schemas", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const manager = window.toolManager!;
    const settle = (registration: Promise<void>): Promise<string> =>
      registration.then(
        () => "resolved",
        (error: Error) => error.name,
      );

    let inner: Promise<void> | undefined;
    const outer = manager.registerTool({
      name: "same",
      naturalLanguageProperties: {
        description: "Outer",
        inputSchema: {
          toJSON() {
            inner = manager.registerTool({ name: "same", execute: () => "inner" });
            return {};
          },
        },
        outputSchema: {},
      },
      execute: () => "outer",
    });
    const sameName = [await settle(outer), await settle(inner!)];
    const tools = await context.getTools();
    return { sameName, results: await Promise.all(tools.map((tool) => tool.execute())) };
  });

  expect(outcome).toEqual({ sameName: ["InvalidStateError", "resolved"], results: ['"inner"'] });
});

test("registerTool() checks the document again after serializing the schemas", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  await addFrame(page.mainFrame(), "child");
  const outcome = await page.evaluate(async () => {
    const iframe = document.querySelector("iframe")!;
    const frameManager = iframe.contentWindow!.toolManager!;
    const detached = await frameManager
      .registerTool({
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
      })
      .then(
        () => "resolved",
        (error: Error) => error.name,
      );
    return { detached, connected: iframe.isConnected };
  });

  expect(outcome).toEqual({ detached: "InvalidStateError", connected: false });
});

test("inactive documents get their own context but cannot discover tools", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const inactive = document.implementation.createHTMLDocument();
    const context = inactive.modelContext!;
    let errorName = "";
    try {
      await context.getTools();
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      errorName = error.name;
    }
    return {
      same: context === inactive.modelContext,
      distinct: context !== document.modelContext,
      errorName,
    };
  });

  expect(outcome).toEqual({ same: true, distinct: true, errorName: "InvalidStateError" });
});

test("a detached frame rejects even when its exception constructor was never read", async ({
  page,
}) => {
  // The /app iframe installs the polyfill; this document deliberately does not.
  await addFrame(page.mainFrame(), "app", { path: "/app" });
  const result = await page.evaluate(async () => {
    const iframe = document.querySelector("iframe")!;
    const context = iframe.contentDocument!.modelContext!;
    iframe.remove();
    try {
      await context.getTools();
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
