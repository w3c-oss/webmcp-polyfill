import { test, expect } from "@playwright/test";
import { toolNames } from "./fixtures/tool-source.js";

test("a served application executes, rejects invalid input, unregisters, and resets on reload", async ({
  page,
  browser,
}, testInfo) => {
  await testInfo.attach("browser.json", {
    body: JSON.stringify({ project: testInfo.project.name, version: browser.version() }),
    contentType: "application/json",
  });
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));

  await page.goto("/app");
  await expect(page.locator("#status")).toHaveText("registered");

  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(page.locator("#status")).toHaveText("registered");

  await page.getByRole("button", { name: "Execute on page" }).click();
  await expect(page.locator("#result")).toHaveText('{"count":2}');
  await expect(page.locator("#count")).toHaveText("2");

  await page.getByLabel("Amount").fill("-1");
  await page.getByRole("button", { name: "Execute on page" }).click();
  await expect(page.locator("#result")).toHaveText("ToolExecutionError");
  await expect(page.locator("#count")).toHaveText("2");

  await page.getByRole("button", { name: "Unregister", exact: true }).click();
  await expect(page.locator("#status")).toHaveText("unregistered");
  // The page's ToolSource was created before the tool was registered, so it is already current.
  const source = await page.evaluateHandle(() => new ToolSource(window));
  await expect.poll(() => toolNames(source)).toEqual([]);

  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(page.locator("#status")).toHaveText("registered");
  await expect.poll(() => toolNames(source)).toEqual(["increment"]);

  await page.getByRole("button", { name: "Unregister", exact: true }).click();
  await expect(page.locator("#status")).toHaveText("unregistered");
  await expect.poll(() => toolNames(source)).toEqual([]);

  await page.reload();
  await expect(page.locator("#status")).toHaveText("registered");
  await expect(page.locator("#count")).toHaveText("0");
  expect(errors).toEqual([]);
});
