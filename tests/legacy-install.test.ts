import { test, expect } from "@playwright/test";

// What the opt-in legacy entry installs, by the order in which a page loads it and the default
// entry. webmcp-types marks the legacy members optional, so each call asserts that the member
// exists.

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  expect(await page.evaluate(() => "modelContext" in document)).toBe(false);
});

test("the default entry fires no lifecycle events at ModelContext", async ({ page }) => {
  await page.addScriptTag({ url: "/auto.js" });
  const outcome = await page.evaluate(async () => {
    const context = document.modelContext!;
    const events: string[] = [];
    context.addEventListener("toolactivated", (event) => events.push(event.type));
    await window.toolManager!.registerTool({ name: "x", execute: () => null });
    const [tool] = await context.getTools();
    await tool!.execute();
    return events;
  });

  expect(outcome).toEqual([]);
});

test("adds the members of release 0.2.2 to ModelContext and keeps the draft's", async ({
  page,
}) => {
  await page.addScriptTag({ url: "/legacy.js" });
  const result = await page.evaluate(() => {
    const context = document.modelContext!;
    const prototype = Object.getPrototypeOf(context);
    const operation = Object.getOwnPropertyDescriptor(prototype, "executeTool")!;
    const attribute = Object.getOwnPropertyDescriptor(prototype, "ontoolcancel")!;
    let constructionError = "";
    try {
      Reflect.construct(operation.value, []);
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      constructionError = error.name;
    }
    return {
      members: Object.keys(prototype).sort(),
      own: Object.keys(context),
      lengths: [
        context.registerTool!.length,
        context.waitForToolsUntil!.length,
        context.getTools.length,
        context.executeTool!.length,
      ],
      operation: [operation.writable, operation.enumerable, operation.configurable],
      operationName: operation.value.name,
      constructionError,
      attribute: [attribute.get!.name, attribute.set!.name, attribute.enumerable],
      provideContext: "provideContext" in context,
    };
  });

  expect(result).toEqual({
    members: [
      "executeTool",
      "getTools",
      "ontoolactivated",
      "ontoolcancel",
      "ontoolchange",
      "registerTool",
      "waitForToolsUntil",
    ],
    own: [],
    lengths: [1, 1, 0, 1],
    operation: [true, true, true],
    operationName: "executeTool",
    constructionError: "TypeError",
    attribute: ["get ontoolcancel", "set ontoolcancel", true],
    provideContext: false,
  });
});

test("loading either bundle after the legacy one changes nothing", async ({ page }) => {
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning") {
      warnings.push(message.text());
    }
  });
  await page.addScriptTag({ url: "/legacy.js" });
  const initial = await page.evaluateHandle(() => document.modelContext);
  await page.addScriptTag({ url: "/auto.js" });
  await page.addScriptTag({ url: "/legacy.js" });
  const outcome = await page.evaluate(
    (previous) => ({
      context: document.modelContext === previous,
      registerTool: typeof document.modelContext!.registerTool,
    }),
    initial,
  );

  expect(outcome).toEqual({ context: true, registerTool: "function" });
  expect(warnings).toEqual([]);
});

test("a legacy bundle loaded after the default bundle adds nothing and warns once", async ({
  page,
}) => {
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning") {
      warnings.push(message.text());
    }
  });
  await page.addScriptTag({ url: "/auto.js" });
  await page.addScriptTag({ url: "/legacy.js" });
  // A round trip to the page, so that a second warning would have arrived.
  const members = await page.evaluate(() =>
    Object.keys(Object.getPrototypeOf(document.modelContext)).sort(),
  );

  expect(members).toEqual(["getTools", "ontoolchange"]);
  await expect.poll(() => warnings).toEqual([
    expect.stringContaining("the legacy entry added nothing"),
  ]);
});

test("importing the legacy module after the default one adds the members to its ModelContext", async ({
  page,
}) => {
  // dist/auto.js and dist/legacy.js are the package's "./auto" and "./legacy" exports. One
  // document evaluates the modules they share once.
  await page.addScriptTag({ url: "/modules/auto.js", type: "module" });
  const initial = await page.evaluateHandle(() => ({
    context: document.modelContext!,
    legacy: "registerTool" in document.modelContext!,
  }));
  await page.addScriptTag({ url: "/modules/legacy.js", type: "module" });
  const outcome = await initial.evaluate(async ({ context, legacy }) => {
    await context.registerTool!({ name: "x", description: "X", execute: () => "x" });
    const [tool] = await context.getTools();
    return {
      before: legacy,
      same: document.modelContext === context,
      result: await context.executeTool!(tool!),
    };
  });

  expect(outcome).toEqual({ before: false, same: true, result: '"x"' });
});
