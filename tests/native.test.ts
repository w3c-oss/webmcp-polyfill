import { test, expect } from "@playwright/test";

test("loading the polyfill preserves the real native context, its tools, and whether window.toolManager exists", async ({
  page,
  browser,
}, testInfo) => {
  await page.goto("/");
  const registerToolType = await page.evaluate(() => typeof document.modelContext?.registerTool);
  expect(registerToolType).toBe("function");

  const original = await page.evaluateHandle(async () => {
    const context = document.modelContext!;
    const getter = Object.getOwnPropertyDescriptor(Document.prototype, "modelContext")!.get;
    // Playwright's Chromium registers on ModelContext, a member the published types mark optional.
    await context.registerTool!({
      name: "native",
      description: "Native tool",
      execute: () => ({ native: true }),
    });
    return { context, getter };
  });
  const hadToolManager = await page.evaluate(() => "toolManager" in window);

  await page.addScriptTag({ url: "/auto.js" });

  const outcome = await page.evaluate(async ({ context, getter }) => {
    const currentGetter = Object.getOwnPropertyDescriptor(Document.prototype, "modelContext")!.get;
    const tools = await document.modelContext!.getTools();
    return {
      sameContext: document.modelContext === context,
      sameGetter: currentGetter === getter,
      tools: tools.map((tool) => tool.name),
      toolManager: "toolManager" in window,
    };
  }, original);
  expect(outcome).toEqual({
    sameContext: true,
    sameGetter: true,
    tools: ["native"],
    toolManager: hadToolManager,
  });

  await testInfo.attach("browser.json", {
    body: JSON.stringify({ version: browser.version() }),
    contentType: "application/json",
  });
});

test("loading the legacy entry adds nothing to the real native context", async ({ page }) => {
  await page.goto("/");
  const original = await page.evaluateHandle(() => {
    const context = document.modelContext!;
    const prototype = Object.getPrototypeOf(context);
    return {
      context,
      members: Object.getOwnPropertyNames(prototype),
      registerTool: Object.getOwnPropertyDescriptor(prototype, "registerTool")?.value,
    };
  });
  const hadToolManager = await page.evaluate(() => "toolManager" in window);

  await page.addScriptTag({ url: "/legacy.js" });

  const outcome = await page.evaluate(({ context, members, registerTool }) => {
    const prototype = Object.getPrototypeOf(document.modelContext);
    return {
      sameContext: document.modelContext === context,
      sameMembers: Object.getOwnPropertyNames(prototype).join() === members.join(),
      sameRegisterTool:
        Object.getOwnPropertyDescriptor(prototype, "registerTool")?.value === registerTool,
      toolManager: "toolManager" in window,
    };
  }, original);
  expect(outcome).toEqual({
    sameContext: true,
    sameMembers: true,
    sameRegisterTool: true,
    toolManager: hadToolManager,
  });
});
