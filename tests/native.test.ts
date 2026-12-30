import { test, expect } from "@playwright/test";

test("loading the polyfill keeps the browser's own context, tool manager and ToolSource", async ({
  page,
  browser,
}, testInfo) => {
  await testInfo.attach("browser.json", {
    body: JSON.stringify({ version: browser.version() }),
    contentType: "application/json",
  });
  await page.goto("/");

  const original = await page.evaluateHandle(() => ({
    // Removed from the draft; browsers that shipped it before the tool manager still have it.
    context: document.modelContext,
    manager: window.toolManager,
    ToolSource: window.ToolSource,
  }));
  expect(
    await original.evaluate(({ context, manager }) => Boolean(context ?? manager)),
    "the browser has no native WebMCP",
  ).toBe(true);
  const hasToolManager = await original.evaluate(
    ({ manager, ToolSource }) => manager !== undefined || ToolSource !== undefined,
  );

  await page.addScriptTag({ url: "/auto.js" });

  const outcome = await page.evaluate(
    ({ context, manager, ToolSource }) => ({
      sameContext: document.modelContext === context,
      sameManager: window.toolManager === manager,
      sameToolSource: window.ToolSource === ToolSource,
      installed: typeof window.toolManager?.registerTool,
    }),
    original,
  );
  // The polyfill installs only where the browser has neither window.toolManager nor ToolSource.
  expect(outcome).toEqual({
    sameContext: true,
    sameManager: hasToolManager,
    sameToolSource: hasToolManager,
    installed: "function",
  });
});

test("the legacy entry leaves the browser's document.modelContext", async ({ page }) => {
  await page.goto("/");
  const original = await page.evaluateHandle(() => document.modelContext);
  await page.addScriptTag({ url: "/legacy.js" });

  // A browser that has only window.toolManager has nothing to leave.
  const kept = (context: unknown): boolean => !context || document.modelContext === context;
  expect(await page.evaluate(kept, original)).toBe(true);
});
