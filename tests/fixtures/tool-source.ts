import type { Frame, JSHandle, Page } from "@playwright/test";
import { localOrigin } from "./add-frame.js";

/**
 * Creates a ToolSource in `frame`. `source` is an expression that `frame` evaluates to the window
 * to track, such as `parent` or `top.frames[1]`.
 */
export function trackTools(
  frame: Frame,
  source = "window",
  fromOrigins: string[] = [],
): Promise<JSHandle<ToolSource>> {
  return frame.evaluateHandle<ToolSource>(
    `new ToolSource(${source}, { fromOrigins: ${JSON.stringify(fromOrigins)} })`,
  );
}

/** Creates a ToolSource of the page's first frame that tracks the page's own window. */
export function trackFromFrame(page: Page): Promise<JSHandle<ToolSource>> {
  // The handle belongs to the page, so it outlives the frame.
  return page.evaluateHandle(() => {
    const frameWindow = document.querySelector("iframe")!.contentDocument!.defaultView!;
    return new frameWindow.ToolSource(window);
  });
}

/** Tracks the page's first frame. `lists()` has the names that were listed at each change. */
export async function recordChanges(
  page: Page,
  fromOrigins: string[] = [],
): Promise<{ toolSource: JSHandle<ToolSource>; lists: () => Promise<string[][]> }> {
  const record = await page.evaluateHandle((origins) => {
    const source = new ToolSource(frames[0]!, { fromOrigins: origins });
    const names: string[][] = [];
    source.addEventListener("change", () => {
      names.push(source.tools.map((tool) => tool.name));
    });
    return { source, names };
  }, fromOrigins);
  return {
    toolSource: await record.evaluateHandle(({ source }) => source),
    lists: () => record.evaluate(({ names }) => names),
  };
}

/** Registers a tool that returns its name, and exposes it to `origin`. */
export async function registerExposed(
  frame: Frame,
  name: string,
  origin = localOrigin,
): Promise<void> {
  await frame.evaluate(
    async (settings) => {
      await window.toolManager!.registerTool({
        name: settings.name,
        execute: () => settings.name,
        exposedToOrigins: [settings.origin],
      });
    },
    { name, origin },
  );
}

/** The names of a ToolSource's tools. Tools reach another window's ToolSource asynchronously. */
export function toolNames(toolSource: JSHandle<ToolSource>): Promise<string[]> {
  return toolSource.evaluate((source) => source.tools.map((tool) => tool.name));
}
