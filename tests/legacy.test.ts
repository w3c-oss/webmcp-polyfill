import { test, expect } from "@playwright/test";
import { addFrame, localOrigin, remoteOrigin } from "./fixtures/add-frame.js";
import { toolNames, trackTools } from "./fixtures/tool-source.js";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

test("a flat tool registers on window.toolManager", async ({ page }) => {
  await page.addScriptTag({ url: "/legacy.js" });
  const tools = await page.evaluate(async () => {
    const source = new ToolSource(window);
    class MinimalTool {
      name = "minimal";
      get description(): string {
        return "Has only the required members, some of them inherited";
      }
      execute(): string {
        return "ran";
      }
    }
    await document.modelContext!.registerTool(new MinimalTool());
    await document.modelContext!.registerTool({
      name: "full",
      title: "Full",
      description: "Has every member",
      // Without the type that the tool manager requires.
      inputSchema: { properties: { x: { type: "number" } } },
      outputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
      execute: (input) => input,
    });

    return Promise.all(
      source.tools.map(async (tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        effectHint: tool.annotations?.effectHint,
        result: await tool.execute({ x: 1 }),
      })),
    );
  });
  expect(tools).toEqual([
    {
      name: "full",
      title: "Full",
      description: "Has every member",
      inputSchema: { type: "object", properties: { x: { type: "number" } } },
      outputSchema: { type: "object" },
      effectHint: "none",
      result: { x: 1 },
    },
    {
      name: "minimal",
      title: "",
      description: "Has only the required members, some of them inherited",
      inputSchema: { type: "object" },
      outputSchema: {},
      effectHint: undefined,
      result: "ran",
    },
  ]);
});

test("a flat inputSchema keeps an explicit type, which must be object", async ({ page }) => {
  await page.addScriptTag({ url: "/legacy.js" });
  const rejection = await page.evaluate(async () => {
    try {
      await document.modelContext!.registerTool({
        name: "string",
        description: "Takes a string",
        inputSchema: { type: "string" },
        execute: () => null,
      });
      return "registered";
    } catch (error) {
      return String(error);
    }
  });
  expect(rejection).toMatch(/^TypeError: naturalLanguageProperties\.inputSchema must serialize/);
});

test("a flat inputSchema is serialized before it gets its type", async ({ page }) => {
  await page.addScriptTag({ url: "/legacy.js" });
  const outcome = await page.evaluate(async () => {
    const source = new ToolSource(window);
    class Schema {
      internal = "not part of the schema";
      toJSON(): object {
        return { properties: { x: { type: "number" } } };
      }
    }
    const register = (name: string, inputSchema: object): Promise<string> =>
      document.modelContext!
        .registerTool({ name, description: name, inputSchema, execute: () => null })
        .then(
          () => "registered",
          (error: unknown) => String(error),
        );
    const outcomes = [
      await register("serialized", new Schema()),
      await register("undefined-type", { type: undefined, required: [] }),
      await register("array", []),
    ];
    return { outcomes, schemas: source.tools.map((tool) => tool.inputSchema) };
  });

  expect(outcome).toEqual({
    outcomes: ["registered", "registered", expect.stringMatching(/^TypeError: /)],
    schemas: [
      { type: "object", properties: { x: { type: "number" } } },
      { type: "object", required: [] },
    ],
  });
});

test("boolean hints become enum hints", async ({ page }) => {
  await page.addScriptTag({ url: "/legacy.js" });
  const falseHints = {
    readOnlyHint: false,
    consequentialHint: false,
    untrustedContentHint: false,
    debugging: false,
  };
  const unknownHints = {
    effectHint: "unknown",
    outputTrustHint: "unknown",
    audienceHint: "unknown",
  };
  for (const [label, hints, expected] of [
    ["all false", falseHints, {}],
    ["read-only", { readOnlyHint: true }, { effectHint: "none" }],
    ["consequential", { consequentialHint: true }, { effectHint: "consequential" }],
    [
      "read-only and consequential",
      { readOnlyHint: true, consequentialHint: true },
      { effectHint: "consequential" },
    ],
    ["untrusted content", { untrustedContentHint: true }, { outputTrustHint: "untrusted" }],
    ["debugging", { debugging: true }, { audienceHint: "developer" }],
  ] as const) {
    const converted = await page.evaluate(async (annotations) => {
      const source = new ToolSource(window);
      const registration = new AbortController();
      await document.modelContext!.registerTool(
        { name: "hinted", description: "Hinted", annotations, execute: () => null },
        { signal: registration.signal },
      );
      const [tool] = source.tools;
      registration.abort();
      return tool!.annotations;
    }, hints);
    expect(converted, label).toEqual({ ...unknownHints, ...expected });
  }
});

test("exposedTo lists a tool in a cross-origin parent until its signal aborts", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/auto.js" });
  const frame = await addFrame(page.mainFrame(), "legacy", { origin: remoteOrigin, path: "/" });
  await frame.addScriptTag({ url: "/legacy.js" });
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);

  const registration = await frame.evaluateHandle(async (parentOrigin) => {
    const controller = new AbortController();
    const describe = (name: string) => ({ name, description: name, execute: () => null });
    await document.modelContext!.registerTool(describe("private"));
    await document.modelContext!.registerTool(describe("exposed"), {
      exposedTo: [parentOrigin],
      signal: controller.signal,
    });
    return controller;
  }, localOrigin);
  await expect.poll(() => toolNames(toolSource)).toEqual(["exposed"]);

  await registration.evaluate((controller) => controller.abort());
  await expect.poll(() => toolNames(toolSource)).toEqual([]);
});

test("waitForToolsUntil() requires a promise and marks it as handled", async ({ page }) => {
  await page.addScriptTag({ url: "/legacy.js" });
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const reported = new Promise((resolve) => {
      window.addEventListener("unhandledrejection", (event) => resolve(event.reason));
    });
    context.waitForToolsUntil(Promise.reject("awaited"));
    // A registration resolves from a later task, so "awaited" would be reported before "ignored".
    await window.toolManager!.registerTool({ name: "later", execute: () => null });
    void Promise.reject("ignored");
    let missingArgument = "accepted";
    try {
      Reflect.apply(context.waitForToolsUntil, context, []);
    } catch (error) {
      missingArgument = String(error);
    }
    return { firstReported: await reported, missingArgument };
  });
  expect(outcome).toEqual({
    firstReported: "ignored",
    missingArgument: expect.stringContaining("TypeError"),
  });
});

test("document.modelContext outlives the initial about:blank document", async ({ page }) => {
  const names = await page.evaluate(async () => {
    const polyfill = await (await fetch("/legacy.js")).text();
    const iframe = document.createElement("iframe");
    iframe.src = "/";
    const loaded = new Promise((resolve) => {
      iframe.onload = resolve;
    });
    document.body.append(iframe);
    // HTML reuses the Window of the frame's initial about:blank document for the page it loads.
    const initialDocument = iframe.contentDocument!;
    const script = initialDocument.createElement("script");
    script.textContent = polyfill;
    initialDocument.head.append(script);
    await loaded;

    const frameWindow = iframe.contentDocument!.defaultView!;
    const source = new frameWindow.ToolSource(frameWindow);
    const tool = { name: "navigated", description: "x", execute: () => null };
    await frameWindow.document.modelContext!.registerTool(tool);
    return source.tools.map(({ name }) => name);
  });
  expect(names).toEqual(["navigated"]);
});

test("a document that a script created gets a document.modelContext that registers nothing", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/legacy.js" });
  const outcome = await page.evaluate(async () => {
    const source = new ToolSource(window);
    const created = document.implementation.createHTMLDocument();
    const context = created.modelContext!;
    const tool = { name: "x", description: "x", execute: () => null };
    const nameOf = (error: unknown): unknown => (error instanceof Error ? error.name : error);
    const registration = await context.registerTool(tool).then(() => "registered", nameOf);
    let waiting: unknown = "accepted";
    try {
      context.waitForToolsUntil(Promise.resolve());
    } catch (error) {
      waiting = nameOf(error);
    }
    // The page's own registration resolves after its ToolSource has been updated.
    await document.modelContext!.registerTool({ ...tool, name: "own" });
    return {
      registration,
      waiting,
      sameContext: context === created.modelContext,
      names: source.tools.map(({ name }) => name),
    };
  });

  expect(outcome).toEqual({
    registration: "InvalidStateError",
    waiting: "InvalidStateError",
    sameContext: true,
    names: ["own"],
  });
});

test("the methods take as many required arguments as in the earlier drafts", async ({ page }) => {
  await page.addScriptTag({ url: "/legacy.js" });
  const lengths = await page.evaluate(() => {
    const { registerTool, waitForToolsUntil } = document.modelContext!;
    return [registerTool.length, waitForToolsUntil.length];
  });

  expect(lengths).toEqual([1, 1]);
});

test("an insecure page gets no document.modelContext", async ({ page, browserName }) => {
  // The element makes window.toolManager defined there.
  await page.goto('data:text/html,<div id="toolManager"></div>');
  await page.addScriptTag({ path: "dist/polyfill-legacy.js" });
  const state = await page.evaluate(() => ({
    secure: isSecureContext,
    hasModelContext: "modelContext" in document,
  }));
  // Firefox treats this page as a secure context, so the polyfill installs there.
  const secure = browserName === "firefox";
  expect(state).toEqual({ secure, hasModelContext: secure });
});

test("a browser that has only ToolSource gets no document.modelContext", async ({ page }) => {
  await page.evaluate(() => Object.defineProperty(window, "ToolSource", { value: class {} }));
  await page.addScriptTag({ url: "/legacy.js" });
  expect(await page.evaluate(() => "modelContext" in document)).toBe(false);
});

for (const scripts of [
  ["/auto.js", "/legacy.js"],
  ["/legacy.js", "/auto.js"],
]) {
  test(`${scripts.join(" then ")} share one tool manager`, async ({ page }) => {
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.addScriptTag({ url: scripts[0]! });
    const manager = await page.evaluateHandle(() => window.toolManager);
    await page.addScriptTag({ url: scripts[1]! });

    const outcome = await page.evaluate(async (firstManager) => {
      const source = new ToolSource(window);
      const execute = (): null => null;
      await document.modelContext!.registerTool({ name: "legacy", description: "x", execute });
      await window.toolManager!.registerTool({ name: "current", execute });
      return {
        sameManager: window.toolManager === firstManager,
        names: source.tools.map((tool) => tool.name),
      };
    }, manager);
    expect(outcome).toEqual({ sameManager: true, names: ["current", "legacy"] });
    expect(errors).toEqual([]);
  });
}
