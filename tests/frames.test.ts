import { test, expect, type Frame, type JSHandle, type Page } from "@playwright/test";
import { addFrame, localOrigin, remoteOrigin } from "./fixtures/add-frame.js";
import { defineOutcomeOf } from "./fixtures/outcome-of.js";
import {
  recordChanges,
  registerExposed,
  toolNames,
  trackFromFrame,
  trackTools,
} from "./fixtures/tool-source.js";

// Waits until a ToolSource lists the tool; tools reach another window's ToolSource from a task.
async function listedTool(
  toolSource: JSHandle<ToolSource>,
  name: string,
): Promise<JSHandle<WebMCP.Tool>> {
  await expect.poll(() => toolNames(toolSource)).toContain(name);
  return toolSource.evaluateHandle(
    (source, toolName) => source.tools.find((tool) => tool.name === toolName)!,
    name,
  );
}

async function registerNamed(name: string): Promise<void> {
  await window.toolManager!.registerTool({ name, execute: () => name });
}

// Collects the console messages of one type from a page and its frames.
function collectConsole(page: Page, type: "warning" | "error"): string[] {
  const texts: string[] = [];
  page.on("console", (message) => {
    if (message.type() === type) {
      texts.push(message.text());
    }
  });
  return texts;
}

// Speaks the polyfill's frame protocol by hand: connects to the top window, sends the message on
// the port, and resolves with the first reply. The window message carries no data to forge;
// the receiver takes the sender's origin from the browser.
function sendRawRequest(settings: { origin: string; message: unknown }): Promise<unknown> {
  const channel = new MessageChannel();
  const reply = new Promise<unknown>((resolve) => {
    channel.port1.onmessage = (event) => resolve(event.data);
  });
  top!.postMessage(`webmcp-polyfill:connect:${crypto.randomUUID()}`, settings.origin, [
    channel.port2,
  ]);
  // The port holds the message until the receiver accepts the connection.
  channel.port1.postMessage(settings.message);
  return reply.finally(() => channel.port1.close());
}

// Tracks the page by hand, and resolves with the first tool list it is sent.
async function requestTools(
  frame: Frame,
): Promise<{ documentId: string; tools: { id: string; name: string }[] }> {
  const message = { kind: "observe" };
  // SAFETY: a reply without these members fails the test that reads them.
  return (await frame.evaluate(sendRawRequest, { origin: localOrigin, message })) as {
    documentId: string;
    tools: { id: string; name: string }[];
  };
}

// Answers the polyfill's protocol from a frame that does not load it: a request to observe with
// a list of `holes` missing tools and then each of `lists`, and an execution with the next of
// `executionReplies`.
function actAsPeer(settings: {
  holes: number;
  lists: unknown[];
  executionReplies: unknown[];
}): void {
  window.addEventListener("message", (event: MessageEvent<unknown>) => {
    const requester = event.source;
    if (!requester || !("window" in requester) || typeof event.data !== "string") {
      return;
    }
    if (!event.data.startsWith("webmcp-polyfill:connect:")) {
      return;
    }
    const id = event.data.slice("webmcp-polyfill:connect:".length);
    const port = event.ports[0]!;
    port.onmessage = (message: MessageEvent<{ kind: string }>) => {
      if (message.data.kind === "observe") {
        const tools = Object.assign([], { length: settings.holes });
        port.postMessage({ kind: "tools", documentId: "peer", tools });
        settings.lists.forEach((list) => port.postMessage(list));
      } else if (message.data.kind === "execute") {
        port.postMessage(settings.executionReplies.shift());
      }
    };
    requester.postMessage(`webmcp-polyfill:ready:${id}`, event.origin);
  });
}

// Navigates the page's only frame. Playwright's goto() fails when it moves a frame to another process.
function navigateFrame(page: Page, url: string): Promise<void> {
  return page.locator("iframe").evaluate(async (iframe: HTMLIFrameElement, src) => {
    const loaded = new Promise((resolve) => iframe.addEventListener("load", resolve));
    iframe.src = src;
    await loaded;
  }, url);
}

test.beforeEach(async ({ page }) => {
  await page.context().addInitScript(defineOutcomeOf);
  await page.goto("/");
  expect(await page.evaluate(() => "toolManager" in window || "ToolSource" in window)).toBe(false);
  await page.goto("/frame");
});

test("a ToolSource lists the tools of its one window, and equal names stay separate tools", async ({
  page,
}) => {
  const left = await addFrame(page.mainFrame(), "left");
  const right = await addFrame(page.mainFrame(), "right");
  const nested = await addFrame(left, "nested");
  for (const [frame, toolName] of [
    [page.mainFrame(), "top"],
    [left, "shared"],
    [right, "shared"],
    [nested, "nested"],
  ] as const) {
    await frame.evaluate(async (name) => {
      await window.toolManager!.registerTool({ name, execute: () => window.name || "top" });
    }, toolName);
  }

  const listed = [];
  for (const source of ["window", "parent", "top", "top.frames[1]"]) {
    const toolSource = await trackTools(nested, source);
    await expect.poll(() => toolNames(toolSource)).toHaveLength(1);
    listed.push(
      await toolSource.evaluate(async ({ tools }) => {
        const [tool] = tools;
        return {
          name: tool!.name,
          owner: tool!.source!.name || "top",
          result: await tool!.execute({}),
        };
      }),
    );
  }

  expect(listed).toEqual([
    { name: "nested", owner: "nested", result: "nested" },
    { name: "shared", owner: "left", result: "left" },
    { name: "top", owner: "top", result: "top" },
    { name: "shared", owner: "right", result: "right" },
  ]);
});

test("a cross-origin tool is listed only when its owner exposes it and the observer names its origin", async ({
  page,
}) => {
  const consoleErrors = collectConsole(page, "error");
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  const sameOrigin = await addFrame(page.mainFrame(), "same-origin", { origin: remoteOrigin });
  await owner.evaluate(registerNamed, "private");
  await registerExposed(owner, "public");

  const unfiltered = await trackTools(page.mainFrame(), "frames[0]");
  const otherOrigin = await trackTools(page.mainFrame(), "frames[0]", ["https://example.test"]);
  const filtered = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  // A document of the owner's origin needs neither list.
  const fromSameOrigin = await trackTools(sameOrigin, "parent.frames[0]");
  await expect.poll(() => toolNames(filtered)).toEqual(["public"]);
  await expect.poll(() => toolNames(fromSameOrigin)).toEqual(["private", "public"]);

  // This registration resolves once every ToolSource that tracks the owner is up to date.
  await registerExposed(owner, "later");
  expect(await toolNames(filtered)).toEqual(["later", "public"]);
  expect(await toolNames(fromSameOrigin)).toEqual(["later", "private", "public"]);
  expect(await toolNames(unfiltered)).toEqual([]);
  expect(await toolNames(otherOrigin)).toEqual([]);

  const execution = await filtered.evaluate(async ({ tools }) => {
    const remote = tools.find((tool) => tool.name === "public")!;
    return { ownerWindow: remote.source === frames[0], result: await remote.execute({}) };
  });
  expect(execution).toEqual({ ownerWindow: true, result: "public" });
  // Reading a cross-origin window in a way that the browser blocks is reported to the console.
  expect(consoleErrors).toEqual([]);
});

test("a cross-origin Tool keeps its metadata and its source window", async ({ page }) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await owner.evaluate(async (origin) => {
    await window.toolManager!.registerTool({
      name: "described",
      naturalLanguageProperties: {
        title: "Described",
        description: "Described tool",
        annotations: { effectHint: "none", outputTrustHint: "untrusted" },
        inputSchema: { type: "object", properties: { value: { type: "string" } } },
        outputSchema: { type: "object", properties: { value: { type: "string" } } },
      },
      execute: () => ({}),
      exposedToOrigins: [origin],
    });
  }, localOrigin);
  await registerExposed(owner, "plain");

  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  await expect.poll(() => toolNames(toolSource)).toEqual(["described", "plain"]);
  const listed = await toolSource.evaluate(({ tools }) =>
    tools.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: tool.annotations,
      origin: tool.origin,
      ownerWindow: tool.source === frames[0],
    })),
  );

  expect(listed).toEqual([
    {
      name: "described",
      title: "Described",
      description: "Described tool",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
      outputSchema: { type: "object", properties: { value: { type: "string" } } },
      annotations: { audienceHint: "unknown", effectHint: "none", outputTrustHint: "untrusted" },
      origin: remoteOrigin,
      ownerWindow: true,
    },
    // A tool without natural language properties has only its name.
    {
      name: "plain",
      title: "",
      description: "",
      inputSchema: null,
      outputSchema: null,
      annotations: null,
      origin: remoteOrigin,
      ownerWindow: true,
    },
  ]);
});

test("registration and unregistration fire change only at ToolSources that list the tool", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  const observed = await recordChanges(page, [remoteOrigin]);
  await owner.evaluate(registerNamed, "private");
  const registration = await owner.evaluateHandle(async (origin) => {
    const controller = new AbortController();
    await window.toolManager!.registerTool({
      name: "visible",
      execute: () => null,
      exposedToOrigins: [origin],
      signal: controller.signal,
    });
    return controller;
  }, localOrigin);

  await expect.poll(observed.lists).toEqual([["visible"]]);
  await registration.evaluate((controller) => controller.abort());
  await expect.poll(observed.lists).toEqual([["visible"], []]);
});

test("registerTool() resolves after change fired at another window's ToolSource, even a new one", async ({
  page,
}) => {
  await addFrame(page.mainFrame(), "observer");
  const order = await page.evaluate(async () => {
    const manager = window.toolManager!;
    const events: string[] = [];
    // The draft adds the ToolSource to the window before it updates the window's ToolSources.
    const ObserverToolSource: typeof ToolSource = Reflect.get(frames[0]!, "ToolSource");
    const toolSource = new ObserverToolSource(window);
    toolSource.addEventListener("change", () => {
      events.push(`change ${toolSource.tools.map((tool) => tool.name).join()}`);
    });
    await manager.registerTool({ name: "first", execute: () => null });
    events.push("first registered");
    await manager.registerTool({ name: "second", execute: () => null });
    events.push("second registered");
    return events;
  });

  expect(order).toEqual([
    "change first",
    "first registered",
    "change first,second",
    "second registered",
  ]);
});

test("a document's first registerTool() resolves after a ToolSource that waited for it lists the tool", async ({
  page,
}) => {
  await addFrame(page.mainFrame(), "owner", { path: "/" });
  const listed = await page.evaluate(async () => {
    const owner = document.querySelector("iframe")!.contentDocument!.defaultView!;
    const toolSource = new ToolSource(owner);
    // While this loads, the ToolSource's first attempt to connect finds no polyfill.
    const polyfill = await (await fetch("/auto.js")).text();
    const script = owner.document.createElement("script");
    script.textContent = polyfill;
    owner.document.head.append(script);
    await owner.toolManager!.registerTool({ name: "first", execute: () => null });
    return toolSource.tools.map((tool) => tool.name);
  });

  expect(listed).toEqual(["first"]);
});

test("registerTool() waits for a slow cross-origin change listener", async ({ page }) => {
  const observer = await addFrame(page.mainFrame(), "observer", { origin: remoteOrigin });
  const toolSource = await trackTools(observer, "parent", [localOrigin]);
  // The observer is tracking once it lists a tool.
  await registerExposed(page.mainFrame(), "ready", remoteOrigin);
  await expect.poll(() => toolNames(toolSource)).toEqual(["ready"]);
  const listener = await toolSource.evaluateHandle((source) => {
    const completion = { finishedAt: 0 };
    source.addEventListener(
      "change",
      () => {
        const start = performance.now();
        while (performance.now() - start < 300) {
          // Shorter than the frame protocol's deadline.
        }
        completion.finishedAt = Date.now();
      },
      { once: true },
    );
    return completion;
  });

  await registerExposed(page.mainFrame(), "slow-listener", remoteOrigin);
  const registeredAt = Date.now();
  const finishedAt = await listener.evaluate((completion) => completion.finishedAt);

  expect(finishedAt).toBeGreaterThan(0);
  expect(registeredAt).toBeGreaterThanOrEqual(finishedAt);
  expect(await toolNames(toolSource)).toEqual(["ready", "slow-listener"]);
});

test("frames without the polyfill do not delay registration, tracked or not", async ({ page }) => {
  await addFrame(page.mainFrame(), "silent-one", { path: "/" });
  await addFrame(page.mainFrame(), "silent-two", { origin: remoteOrigin, path: "/" });

  const outcome = await page.evaluate(async (origin) => {
    const own = new ToolSource(window);
    const silent = [
      new ToolSource(frames[0]!),
      new ToolSource(frames[1]!, { fromOrigins: [origin] }),
    ];
    const start = performance.now();
    await window.toolManager!.registerTool({ name: "top", execute: () => "top" });
    return {
      registration: performance.now() - start,
      own: own.tools.map((tool) => tool.name),
      silent: silent.map((toolSource) => toolSource.tools.length),
    };
  }, remoteOrigin);

  expect(outcome.own).toEqual(["top"]);
  expect(outcome.silent).toEqual([0, 0]);
  expect(outcome.registration).toBeLessThan(250);
});

test("a tracking document that never applies its tools stalls registration only once", async ({
  page,
}) => {
  const silent = await addFrame(page.mainFrame(), "silent", { path: "/" });
  // It tracks the page once it has been sent the tool list.
  expect(await requestTools(silent)).toMatchObject({ kind: "tools", tools: [] });

  const timings = await page.evaluate(async () => {
    const elapsed = [];
    for (const name of ["first", "second"]) {
      const start = performance.now();
      await window.toolManager!.registerTool({ name, execute: () => null });
      elapsed.push(performance.now() - start);
    }
    return elapsed;
  });

  // The deadline for applying a list passes once, and ends the waiting.
  expect(timings[0]).toBeLessThan(2000);
  expect(timings[1]).toBeLessThan(250);
});

test("a tracking document that is behind with its lists is not waited for", async ({ page }) => {
  const slow = await addFrame(page.mainFrame(), "slow", { path: "/" });
  // Tracks the page by hand, and applies no list by itself.
  const port = await slow.evaluateHandle(async (origin) => {
    const { port1, port2 } = new MessageChannel();
    top!.postMessage(`webmcp-polyfill:connect:${crypto.randomUUID()}`, origin, [port2]);
    port1.postMessage({ kind: "observe" });
    await new Promise((resolve) => {
      port1.onmessage = resolve;
    });
    return port1;
  }, localOrigin);
  const register = (name: string): Promise<number> =>
    page.evaluate(async (toolName) => {
      const start = performance.now();
      await window.toolManager!.registerTool({ name: toolName, execute: () => null });
      return performance.now() - start;
    }, name);

  await register("first");
  // It applies the first of the two lists it was sent, so it is still behind.
  await port.evaluate((tracker) => tracker.postMessage({ kind: "applied" }));

  expect(await register("second")).toBeLessThan(250);
});

test("a ToolSource lists its tools after its connection missed a deadline", async ({ page }) => {
  const owner = await addFrame(page.mainFrame(), "owner");
  await owner.evaluate(registerNamed, "first");
  const toolSource = await page.evaluateHandle(() => {
    const created = new ToolSource(frames[0]!);
    const start = performance.now();
    while (performance.now() - start < 800) {
      // A long task, as while a page loads, outlasts the frame protocol's deadline.
    }
    return created;
  });

  await expect.poll(() => toolNames(toolSource)).toEqual(["first"]);
});

// Needs the frames in separate processes, or the owner is blocked with its observer.
test("a ToolSource whose document was busy for an update still gets the next ones", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  await registerExposed(owner, "first");
  await expect.poll(() => toolNames(toolSource)).toEqual(["first"]);

  const blocked = page.evaluate(() => {
    const start = performance.now();
    while (performance.now() - start < 1500) {
      // A long task outlasts the frame protocol's deadline.
    }
  });
  await registerExposed(owner, "second");
  await blocked;
  await registerExposed(owner, "third");

  await expect.poll(() => toolNames(toolSource)).toEqual(["first", "second", "third"]);
});

test("registerTool() resolves when the page's own listeners stop every message", async ({
  page,
}) => {
  await page.goto("/");
  await page.evaluate(() => {
    window.addEventListener("message", (event) => event.stopImmediatePropagation(), true);
  });
  await page.addScriptTag({ url: "/auto.js" });

  await page.evaluate(registerNamed, "first");
});

test("documents that document.open() cleared still track and are tracked", async ({ page }) => {
  const owner = await addFrame(page.mainFrame(), "owner");
  const observer = await addFrame(page.mainFrame(), "observer");
  for (const frame of [owner, observer]) {
    await frame.evaluate(() => {
      document.open();
      document.write("<!doctype html><title>Opened</title>");
      document.close();
    });
  }
  const toolSource = await trackTools(observer, "parent.frames[0]");
  const registration = await owner.evaluate(async () => {
    const start = performance.now();
    await window.toolManager!.registerTool({ name: "first", execute: () => null });
    return performance.now() - start;
  });

  // Missing the bridge's own message would take registerTool() to the deadline.
  expect(registration).toBeLessThan(250);
  await expect.poll(() => toolNames(toolSource)).toEqual(["first"]);
  // The next document does not load the polyfill, so only the opened one can report its unload.
  await owner.goto("/?name=owner");
  await expect.poll(() => toolNames(toolSource)).toEqual([]);
});

test("a tracking document learns nothing of tools that are not exposed to it", async ({ page }) => {
  const outsider = await addFrame(page.mainFrame(), "outsider", {
    origin: remoteOrigin,
    path: "/",
  });
  const lists = await outsider.evaluateHandle(async () => {
    const received: string[][] = [];
    const { port1, port2 } = new MessageChannel();
    top!.postMessage("webmcp-polyfill:connect:outsider", "*", [port2]);
    port1.postMessage({ kind: "observe" });
    await new Promise<void>((resolve) => {
      port1.onmessage = ({ data }: MessageEvent<{ tools: { name: string }[] }>) => {
        received.push(data.tools.map((tool) => tool.name));
        port1.postMessage({ kind: "applied" });
        resolve();
      };
    });
    return received;
  });

  await page.evaluate(registerNamed, "private");
  await registerExposed(page.mainFrame(), "public", remoteOrigin);
  await page.evaluate(registerNamed, "private-too");
  await registerExposed(page.mainFrame(), "public-too", remoteOrigin);

  expect(await lists.jsonValue()).toEqual([[], ["public"], ["public", "public-too"]]);
});

test("a pagehide event that the page dispatches does not end tracking", async ({ page }) => {
  const owner = await addFrame(page.mainFrame(), "owner");
  const own = await trackTools(page.mainFrame());
  const toolSource = await trackTools(page.mainFrame(), "frames[0]");
  for (const frame of [page.mainFrame(), owner]) {
    await frame.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await frame.evaluate(registerNamed, "after");
  }

  await expect.poll(() => toolNames(toolSource)).toEqual(["after"]);
  expect(await toolNames(own)).toEqual(["after"]);
});

for (const [label, origin] of [
  ["same-origin", localOrigin],
  ["cross-origin", remoteOrigin],
] as const) {
  test(`a ToolSource follows a ${label} window to its next document`, async ({ page }) => {
    const owner = await addFrame(page.mainFrame(), "owner", { origin });
    const register = async (exposedTo: string): Promise<void> => {
      let executions = 0;
      await window.toolManager!.registerTool({
        name: "reused",
        execute: () => ++executions,
        exposedToOrigins: [exposedTo],
      });
    };
    await owner.evaluate(register, localOrigin);
    const { toolSource, lists } = await recordChanges(page, [origin]);
    await expect.poll(lists).toEqual([["reused"]]);
    const staleTool = await listedTool(toolSource, "reused");

    await owner.goto(`${origin}/frame?replacement`);
    await owner.evaluate(register, localOrigin);

    // The first document's tools go with it; the new document has none until it registers.
    await expect.poll(lists).toEqual([["reused"], [], ["reused"]]);
    const outcome = await toolSource.evaluate(
      async ({ source, tools }, stale) => ({
        sameSource: source === frames[0],
        // Only a same-origin document can be read, so that this one knows it is gone.
        staleSource: stale.source === null,
        staleExecution: await outcomeOf(() => stale.execute({})),
        // The stale Tool did not run its successor.
        executions: await tools[0]!.execute({}),
      }),
      staleTool,
    );
    expect(outcome).toEqual({
      sameSource: true,
      staleSource: origin === localOrigin,
      staleExecution: "InvalidStateError",
      executions: 1,
    });
  });
}

test("a ToolSource follows a window to and from an origin whose tools it lists", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  // Without fromOrigins, it lists only the tools of documents of its own origin.
  const { lists } = await recordChanges(page);
  await registerExposed(owner, "remote");

  await navigateFrame(page, `${localOrigin}/frame?replacement`);
  await registerExposed(owner, "local");
  await expect.poll(lists).toEqual([["local"]]);

  await navigateFrame(page, `${remoteOrigin}/frame?replacement`);
  await registerExposed(owner, "remote-again");
  await expect.poll(lists).toEqual([["local"], []]);
});

test("a tracked window that navigates to a page without the polyfill lists no tools", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner");
  await owner.evaluate(registerNamed, "first");
  const toolSource = await trackTools(page.mainFrame(), "frames[0]");
  await expect.poll(() => toolNames(toolSource)).toEqual(["first"]);

  await owner.goto(`${localOrigin}/?replacement`);

  await expect.poll(() => toolNames(toolSource)).toEqual([]);
});

test("a window tracked before it loads the polyfill lists the tools it registers later", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { path: "/" });
  const toolSource = await trackTools(page.mainFrame(), "frames[0]");

  await owner.goto(`${localOrigin}/startup`);

  await expect.poll(() => toolNames(toolSource)).toEqual(["startup"]);
});

test("a frame that registers in its first task lists its parent's tools and is listed", async ({
  page,
}) => {
  await page.evaluate(registerNamed, "top");

  const startup = await addFrame(page.mainFrame(), "startup", { path: "/startup" });
  const toolSource = await trackTools(page.mainFrame(), "frames[0]");

  await expect(startup.locator("html")).toHaveAttribute("data-tools", "top");
  await expect.poll(() => toolNames(toolSource)).toEqual(["startup"]);
});

test("removing a tracked frame empties its ToolSource and fires change", async ({ page }) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await registerExposed(owner, "removed");
  const { toolSource, lists } = await recordChanges(page, [remoteOrigin]);
  await expect.poll(lists).toEqual([["removed"]]);

  await page.locator('iframe[name="owner"]').evaluate((iframe) => iframe.remove());

  await expect.poll(lists).toEqual([["removed"], []]);
  const outcome = await toolSource.evaluate(async ({ source, tools }) => ({
    closed: source.closed,
    tools: tools.length,
    construction: await outcomeOf(() => new ToolSource(source)),
  }));
  // The ToolSource keeps its source, whose browsing context no ToolSource can track any more.
  expect(outcome).toEqual({ closed: true, tools: 0, construction: "InvalidStateError" });
});

test("a ToolSource has no tools as soon as its source is removed", async ({ page }) => {
  await addFrame(page.mainFrame(), "owner");
  const toolSource = await trackTools(page.mainFrame(), "frames[0]");
  await page.frame("owner")!.evaluate(registerNamed, "removed");
  await expect.poll(() => toolNames(toolSource)).toEqual(["removed"]);

  const outcome = await toolSource.evaluate(async (source) => {
    let changes = 0;
    source.addEventListener("change", () => changes++);
    const changed = new Promise((resolve) => source.addEventListener("change", resolve));
    document.querySelector("iframe")!.remove();
    const after = { tools: source.tools.length, changes };
    await changed;
    return { after, changes };
  });

  expect(outcome).toEqual({ after: { tools: 0, changes: 0 }, changes: 1 });
});

test("removing a ToolSource's own frame empties it without firing change", async ({ page }) => {
  await addFrame(page.mainFrame(), "observer");
  const toolSource = await trackFromFrame(page);
  await page.evaluate(registerNamed, "top");
  await expect.poll(() => toolNames(toolSource)).toEqual(["top"]);

  const outcome = await toolSource.evaluate(async (source) => {
    let changes = 0;
    source.addEventListener("change", () => changes++);
    document.querySelector("iframe")!.remove();
    const after = source.tools.length;
    // Registration still resolves, and a ToolSource of this document shows that tasks have run.
    const own = new ToolSource(window);
    await window.toolManager!.registerTool({ name: "later", execute: () => null });
    return { after, later: source.tools.length, own: own.tools.length, changes };
  });

  expect(outcome).toEqual({ after: 0, later: 0, own: 2, changes: 0 });
});

test("aborting a ToolSource's signal ends its updates from another window", async ({ page }) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  const tracked = await page.evaluateHandle((origin) => {
    const controller = new AbortController();
    const options = { fromOrigins: [origin], signal: controller.signal };
    const toolSource = new ToolSource(frames[0]!, options);
    const counts: number[] = [];
    toolSource.addEventListener("change", () => counts.push(toolSource.tools.length));
    return { controller, counts };
  }, remoteOrigin);
  const control = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  await registerExposed(owner, "first");
  await expect.poll(() => tracked.evaluate(({ counts }) => counts)).toEqual([1]);

  await tracked.evaluate(({ controller }) => controller.abort());
  await registerExposed(owner, "second");

  await expect.poll(() => toolNames(control)).toEqual(["first", "second"]);
  expect(await tracked.evaluate(({ counts }) => counts)).toEqual([1, 0]);
});

test("a ToolSource lists the tools of a window in another frame tree, which cannot be executed", async ({
  page,
}) => {
  await page.evaluate(registerNamed, "opener");
  const opened = page.waitForEvent("popup");
  const otherWindow = await page.evaluateHandle(() => window.open("/frame")!);
  const popup = await opened;
  await popup.waitForLoadState();
  await popup.evaluate(registerNamed, "popup");

  const fromOpener = await otherWindow.evaluateHandle((other) => new ToolSource(other));
  const fromPopup = await trackTools(popup.mainFrame(), "opener");
  const openerTool = await listedTool(fromPopup, "opener");
  const popupTool = await listedTool(fromOpener, "popup");
  const execute = (tool: WebMCP.Tool): Promise<unknown> => outcomeOf(() => tool.execute({}));

  // The draft executes tools only within one traversable navigable.
  expect(await openerTool.evaluate(execute)).toBe("InvalidStateError");
  expect(await popupTool.evaluate(execute)).toBe("InvalidStateError");

  await popup.close();
  await expect.poll(() => toolNames(fromOpener)).toEqual([]);
});

// Adds a same-origin frame with the polyfill inside a closed shadow root. window.frames leaves
// such a frame out, so the handle is how other frames get its window.
async function addShadowFrame(page: Page): Promise<{ frame: Frame; view: JSHandle<Window> }> {
  const view = await page.evaluateHandle(async (origin) => {
    const host = document.createElement("div");
    document.body.append(host);
    const iframe = document.createElement("iframe");
    iframe.name = "shadow";
    iframe.src = `${origin}/frame?name=shadow`;
    await new Promise<void>((resolve) => {
      iframe.onload = () => resolve();
      host.attachShadow({ mode: "closed" }).append(iframe);
    });
    return iframe.contentWindow!;
  }, localOrigin);
  const frame = page.frames().find((candidate) => candidate.name() === "shadow");
  if (!frame) {
    throw new Error("The shadow frame did not load");
  }
  return { frame, view };
}

test("a frame in a closed shadow root is tracked across its navigation", async ({ page }) => {
  const shadow = await addShadowFrame(page);
  await addFrame(page.mainFrame(), "sibling");
  await shadow.frame.evaluate(registerNamed, "shadow");
  const fromSibling = await shadow.view.evaluateHandle((shadowFrame) => {
    const SiblingToolSource: typeof ToolSource = Reflect.get(frames[0]!, "ToolSource");
    return new SiblingToolSource(shadowFrame);
  });
  await expect.poll(() => toolNames(fromSibling)).toEqual(["shadow"]);

  await shadow.frame.goto(`${localOrigin}/frame?name=shadow&replacement`);
  await shadow.frame.evaluate(registerNamed, "shadow-again");

  await expect.poll(() => toolNames(fromSibling)).toEqual(["shadow-again"]);
});

test("a frame in a closed shadow root tracks a sibling across the sibling's navigation", async ({
  page,
}) => {
  const shadow = await addShadowFrame(page);
  const sibling = await addFrame(page.mainFrame(), "sibling");
  await sibling.evaluate(registerNamed, "sibling");
  const fromShadow = await trackTools(shadow.frame, "parent.frames[0]");
  await expect.poll(() => toolNames(fromShadow)).toEqual(["sibling"]);

  await sibling.goto(`${localOrigin}/frame?name=sibling&replacement`);
  await sibling.evaluate(registerNamed, "sibling-again");

  await expect.poll(() => toolNames(fromShadow)).toEqual(["sibling-again"]);
});

test("internal frame messages preserve ordinary one-shot page listeners", async ({ page }) => {
  const child = await addFrame(page.mainFrame(), "child", { origin: remoteOrigin });
  const listen = (): void => {
    window.addEventListener(
      "message",
      (event: MessageEvent<string>) => {
        document.body.dataset.message = event.data;
      },
      { once: true },
    );
  };
  await page.evaluate(listen);
  await child.evaluate(listen);
  await registerExposed(page.mainFrame(), "top", remoteOrigin);

  // Tracking exchanges a connect and a ready message between the two windows.
  const toolSource = await trackTools(child, "parent", [localOrigin]);
  await expect.poll(() => toolNames(toolSource)).toEqual(["top"]);
  await child.evaluate((origin) => parent.postMessage("application-message", origin), localOrigin);
  await expect(page.locator("body")).toHaveAttribute("data-message", "application-message");

  await page.evaluate((origin) => frames[0]!.postMessage("child-message", origin), remoteOrigin);
  await expect(child.locator("body")).toHaveAttribute("data-message", "child-message");
});

test("a tool with natural language properties gets a JSON copy of another frame's input", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  const callbackSignals = await owner.evaluateHandle(async (origin) => {
    "use strict";
    const signals: AbortSignal[] = [];
    await window.toolManager!.registerTool({
      name: "echo",
      naturalLanguageProperties: {
        description: "Echo",
        inputSchema: { type: "object" },
        outputSchema: {},
      },
      execute(input: object, { signal }) {
        signals.push(signal);
        return {
          input,
          ownerRealm: Object.getPrototypeOf(input) === Object.prototype,
          signal: signal instanceof AbortSignal && !signal.aborted,
          unbound: this === undefined,
        };
      },
      exposedToOrigins: [origin],
    });
    return signals;
  }, localOrigin);
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const tool = await listedTool(toolSource, "echo");

  const outcome = await tool.evaluate(async (echo) => {
    const input = { nested: { value: 1 }, when: new Date(0), dropped: undefined };
    const controller = new AbortController();
    const pending = echo.execute(input, { signal: controller.signal });
    input.nested.value = 9;
    const result: unknown = await pending;
    return {
      result,
      callerRealm: Object.getPrototypeOf(result) === Object.prototype,
      callerAborted: controller.signal.aborted,
      // Web IDL's default input, and an explicit undefined, are an empty object.
      omitted: [await echo.execute(), await echo.execute(undefined, {})],
    };
  });

  const empty = { input: {}, ownerRealm: true, signal: true, unbound: true };
  expect(outcome).toEqual({
    result: {
      input: { nested: { value: 1 }, when: "1970-01-01T00:00:00.000Z" },
      ownerRealm: true,
      signal: true,
      unbound: true,
    },
    callerRealm: true,
    callerAborted: false,
    omitted: [empty, empty],
  });
  expect(
    await callbackSignals.evaluate((signals) => signals.map((signal) => signal.aborted)),
  ).toEqual([false, false, false]);
});

test("a tool without natural language properties exchanges structured clones with another frame", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await owner.evaluate(async (origin) => {
    await window.toolManager!.registerTool({
      name: "clone",
      execute(input: { map?: Map<string, Date>; self?: unknown }) {
        const result: Record<string, unknown> = {
          received: {
            when: input.map?.get("when")?.getTime(),
            cyclic: input.self === input,
            members: Object.keys(input),
          },
          map: new Map([["when", new Date(7)]]),
        };
        result.self = result;
        return result;
      },
      exposedToOrigins: [origin],
    });
  }, localOrigin);
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const tool = await listedTool(toolSource, "clone");

  const outcome = await tool.evaluate(async (clone) => {
    const input: Record<string, unknown> = { map: new Map([["when", new Date(5)]]) };
    input.self = input;
    const result = await clone.execute(input);
    const omitted = await clone.execute();
    return {
      received: result.received,
      when: result.map.get("when").getTime(),
      cyclic: result.self === result,
      omitted: omitted.received.members,
      // Tool.execute() clones the input before it looks for the tool.
      uncloneable: await outcomeOf(() => clone.execute({ callback() {} })),
    };
  });

  expect(outcome).toEqual({
    received: { when: 5, cyclic: true, members: ["map", "self"] },
    when: 7,
    cyclic: true,
    omitted: [],
    uncloneable: "DataCloneError",
  });
});

test("a value that another frame cannot deserialize rejects with DataCloneError", async ({
  page,
}) => {
  // A WebAssembly.Module can only be sent within an agent cluster, and a cross-site frame is
  // in another one.
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await owner.evaluate(async (origin) => {
    document.body.dataset.executions = "0";
    const emptyModule = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    await window.toolManager!.registerTool({
      name: "module",
      execute(input: { returnModule?: boolean; throwModule?: boolean }) {
        document.body.dataset.executions = String(Number(document.body.dataset.executions) + 1);
        if (input.throwModule) {
          throw Object.assign(new WebAssembly.Module(emptyModule), { message: "module thrown" });
        }
        return input.returnModule ? new WebAssembly.Module(emptyModule) : "plain";
      },
      exposedToOrigins: [origin],
    });
  }, localOrigin);
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const tool = await listedTool(toolSource, "module");

  const outcome = await tool.evaluate(async (moduleTool) => {
    const emptyModule = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    const settle = (execution: Promise<unknown>): Promise<unknown> =>
      execution.then(
        (result) => result,
        (error: DOMException) =>
          `${error.name}: ${error.message}${error.cause === undefined ? "" : " with a cause"}`,
      );
    return {
      input: await settle(moduleTool.execute({ module: new WebAssembly.Module(emptyModule) })),
      result: await settle(moduleTool.execute({ returnModule: true })),
      // The caller gets a rejection's message even when it cannot deserialize the reason.
      rejection: await settle(moduleTool.execute({ throwModule: true })),
      plain: await settle(moduleTool.execute({})),
    };
  });

  expect(outcome).toEqual({
    input: "DataCloneError: The tool's input or result could not be cloned.",
    result: "DataCloneError: The tool's input or result could not be cloned.",
    rejection: "ToolExecutionError: module thrown",
    plain: "plain",
  });
  // The input that did not deserialize never reached the callback.
  await expect(owner.locator("body")).toHaveAttribute("data-executions", "3");
});

test("another frame's tool rejection is a ToolExecutionError of the caller's realm", async ({
  page,
  browserName,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await owner.evaluate(async (origin) => {
    await window.toolManager!.registerTool({
      name: "failing",
      execute({ kind }: { kind?: string }) {
        if (kind === "error") {
          throw new RangeError("too big", { cause: new Error("inner") });
        }
        if (kind === "object") {
          return Promise.reject({ message: "plain object", detail: new Map([["code", 7]]) });
        }
        if (kind === "uncloneable") {
          throw { message: "not cloneable", callback() {} };
        }
        if (kind === "string") {
          throw "a string";
        }
        return () => "a function cannot be cloned";
      },
      exposedToOrigins: [origin],
    });
  }, localOrigin);
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const tool = await listedTool(toolSource, "failing");

  const outcome = await tool.evaluate(async (failing) => {
    const fail = (kind: string): Promise<DOMException> =>
      failing.execute({ kind }).then(
        () => {
          throw new Error(`The tool did not reject for ${kind}`);
        },
        (error) => error,
      );
    const describe = (error: DOMException): string =>
      `${error instanceof ToolExecutionError ? "caller's " : ""}${error.name}: ${error.message}`;

    const withError = await fail("error");
    const cause = withError.cause;
    const innerCause = cause instanceof Error && cause.cause;
    const withObject = await fail("object");
    const detail: unknown = Reflect.get(Object(withObject.cause), "detail");
    const uncloneable = await fail("uncloneable");
    const withString = await fail("string");
    const unserializable = await fail("result");
    return {
      error: describe(withError),
      domException: withError instanceof DOMException,
      cause: cause instanceof RangeError && cause.message,
      innerCause: innerCause instanceof Error && innerCause.message,
      // The owner's script URLs stay in its frame.
      hasStack: [cause, innerCause].some((error) => error instanceof Error && Boolean(error.stack)),
      object: describe(withObject),
      detail: detail instanceof Map && Array.from(detail),
      uncloneable: [describe(uncloneable), uncloneable.cause],
      string: [describe(withString), withString.cause],
      // A result that cannot be copied is not the tool's rejection, and has a fixed message.
      unserializable: describe(unserializable),
    };
  });

  expect(outcome).toEqual({
    error: "caller's ToolExecutionError: too big",
    domException: true,
    cause: "too big",
    // WebKit's structured clone drops an Error's cause.
    innerCause: browserName === "webkit" ? false : "inner",
    hasStack: false,
    object: "caller's ToolExecutionError: plain object",
    detail: [["code", 7]],
    uncloneable: ["caller's ToolExecutionError: not cloneable", undefined],
    string: ["caller's ToolExecutionError: a string", "a string"],
    unserializable: "OperationError: Tool execution failed.",
  });
});

test("cancelling a call to another frame rejects with the caller's reason and ignores a late result", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await owner.evaluate(async (origin) => {
    await window.toolManager!.registerTool({
      name: "pending",
      naturalLanguageProperties: {
        description: "Pending",
        inputSchema: { type: "object" },
        outputSchema: {},
      },
      execute(_input, { signal }) {
        document.body.dataset.state = "started";
        signal.addEventListener(
          "abort",
          () => {
            document.body.dataset.state = "aborted";
            document.body.dataset.reason = signal.reason.name;
          },
          { once: true },
        );
        return new Promise((resolve) => {
          document.addEventListener(
            "finish",
            () =>
              resolve({
                toJSON() {
                  document.body.dataset.serialized = "true";
                  return "late";
                },
              }),
            { once: true },
          );
        });
      },
      exposedToOrigins: [origin],
    });
  }, localOrigin);
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const tool = await listedTool(toolSource, "pending");

  const execution = await tool.evaluateHandle((pending) => {
    const controller = new AbortController();
    const reason = { cancelled: true, nonCloneable: () => null };
    const result = pending.execute({}, { signal: controller.signal }).then(
      () => false,
      (error) => error === reason,
    );
    return { controller, reason, result };
  });
  await expect(owner.locator("body")).toHaveAttribute("data-state", "started");
  await execution.evaluate(({ controller, reason }) => controller.abort(reason));

  expect(await execution.evaluate(async ({ result }) => result)).toBe(true);
  // The reason stays with the caller; the callback's signal has a default AbortError.
  await expect(owner.locator("body")).toHaveAttribute("data-state", "aborted");
  await expect(owner.locator("body")).toHaveAttribute("data-reason", "AbortError");
  await owner.evaluate(async () => {
    document.dispatchEvent(new Event("finish"));
    // A registration resolves from a later task than the one that would serialize the result.
    await window.toolManager!.registerTool({ name: "flush", execute: () => null });
  });
  expect(await owner.locator("body").getAttribute("data-serialized")).toBeNull();
});

test("a call to another frame that is aborted at once runs the callback and aborts its signal", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await owner.evaluate(async (origin) => {
    await window.toolManager!.registerTool({
      name: "x",
      execute(_input, { signal }) {
        const startedAborted = signal.aborted;
        signal.onabort = () => {
          document.body.dataset.callback = `${startedAborted} ${signal.reason.name}`;
        };
        return new Promise(() => {});
      },
      exposedToOrigins: [origin],
    });
  }, localOrigin);

  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const tool = await listedTool(toolSource, "x");

  const reason = await tool.evaluate((slow) => {
    const controller = new AbortController();
    const pending = slow.execute({}, { signal: controller.signal }).catch((error) => error);
    controller.abort("at once");
    return pending;
  });

  expect(reason).toBe("at once");
  await expect(owner.locator("body")).toHaveAttribute("data-callback", "false AbortError");
});

test("same-document navigation preserves a call to another frame and its callback signal", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await owner.evaluate(async (origin) => {
    await window.toolManager!.registerTool({
      name: "pending",
      execute(_input, { signal }) {
        document.body.dataset.state = "started";
        return new Promise((resolve) => {
          document.addEventListener("finish", () => resolve({ aborted: signal.aborted }), {
            once: true,
          });
        });
      },
      exposedToOrigins: [origin],
    });
  }, localOrigin);
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const tool = await listedTool(toolSource, "pending");
  const execution = await tool.evaluateHandle((pending) => ({ result: pending.execute({}) }));
  await expect(owner.locator("body")).toHaveAttribute("data-state", "started");

  await page.goto("/frame#caller");
  await owner.goto(`${owner.url()}#owner`);
  await owner.evaluate(() => document.dispatchEvent(new Event("finish")));

  expect(await execution.evaluate(async ({ result }) => result)).toEqual({ aborted: false });
  expect(await toolNames(toolSource)).toEqual(["pending"]);
});

for (const change of ["navigate", "remove"] as const) {
  test(`a running call rejects with AbortError when its owner frame is ${change}d`, async ({
    page,
  }) => {
    const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
    await owner.evaluate(async (origin) => {
      await window.toolManager!.registerTool({
        name: "pending",
        execute() {
          document.body.dataset.state = "started";
          return new Promise(() => {});
        },
        exposedToOrigins: [origin],
      });
    }, localOrigin);
    const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
    const tool = await listedTool(toolSource, "pending");
    const execution = await tool.evaluateHandle((pending) => ({
      result: outcomeOf(() => pending.execute({})),
    }));
    await expect(owner.locator("body")).toHaveAttribute("data-state", "started");

    if (change === "navigate") {
      await owner.goto(`${remoteOrigin}/frame?replacement`);
    } else {
      await page.locator('iframe[name="owner"]').evaluate((iframe) => iframe.remove());
    }

    expect(await execution.evaluate(async ({ result }) => result)).toBe("AbortError");
    await expect.poll(() => toolNames(toolSource)).toEqual([]);
  });

  test(`a running callback's signal is aborted when its caller frame is ${change}d`, async ({
    page,
  }) => {
    const caller = await addFrame(page.mainFrame(), "caller", { origin: remoteOrigin });
    await page.evaluate(async (origin) => {
      await window.toolManager!.registerTool({
        name: "pending",
        execute(_input, { signal }) {
          document.body.dataset.state = "started";
          return new Promise((resolve) => {
            signal.addEventListener(
              "abort",
              () => {
                document.body.dataset.state = "aborted";
                document.body.dataset.reason = signal.reason.name;
                resolve("cancelled");
              },
              { once: true },
            );
          });
        },
        exposedToOrigins: [origin],
      });
    }, remoteOrigin);
    const toolSource = await trackTools(caller, "parent", [localOrigin]);
    const tool = await listedTool(toolSource, "pending");
    await tool.evaluate((pending) => {
      void pending.execute({}).catch(() => {});
    });
    await expect(page.locator("body")).toHaveAttribute("data-state", "started");

    if (change === "navigate") {
      await caller.goto(`${remoteOrigin}/frame?replacement`);
    } else {
      await page.locator('iframe[name="caller"]').evaluate((iframe) => iframe.remove());
    }

    await expect(page.locator("body")).toHaveAttribute("data-state", "aborted");
    await expect(page.locator("body")).toHaveAttribute("data-reason", "AbortError");
  });
}

for (const [removal, expected] of [
  ["before", "InvalidStateError"],
  ["after", "AbortError"],
] as const) {
  test(`a target frame removed ${removal} the call rejects with ${expected}`, async ({ page }) => {
    const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
    await owner.evaluate(async (origin) => {
      await window.toolManager!.registerTool({
        name: "removed",
        execute: () => new Promise(() => {}),
        exposedToOrigins: [origin],
      });
    }, localOrigin);
    const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
    const tool = await listedTool(toolSource, "removed");

    const outcome = await tool.evaluate((removed, when) => {
      const iframe = document.querySelector('iframe[name="owner"]')!;
      if (when === "before") {
        iframe.remove();
      }
      const execution = outcomeOf(() => removed.execute({}));
      if (when === "after") {
        iframe.remove();
      }
      return execution;
    }, removal);

    // A detached target fails the call's own check; a later removal unloads the target document.
    expect(outcome).toBe(expected);
  });
}

test("serializing a result that unloads the tool's document settles the call with AbortError", async ({
  page,
}) => {
  await addFrame(page.mainFrame(), "failure");
  await addFrame(page.mainFrame(), "result");
  const outcome = await page.evaluate(async () => {
    const settled = [];
    // The callbacks come from this realm, which stays alive after the removals.
    for (const name of ["failure", "result"]) {
      const iframe = document.querySelector<HTMLIFrameElement>(`iframe[name="${name}"]`)!;
      const owner = iframe.contentWindow!;
      const toolSource = new ToolSource(owner);
      await owner.toolManager!.registerTool({
        name,
        naturalLanguageProperties: {
          description: name,
          inputSchema: { type: "object" },
          outputSchema: {},
        },
        execute: () => ({
          toJSON() {
            iframe.remove();
            if (name === "failure") {
              throw new Error("Unserializable");
            }
            return "late";
          },
        }),
      });
      const [tool] = toolSource.tools;
      settled.push(await outcomeOf(() => tool!.execute({})));
    }
    return { settled, frames: frames.length };
  });

  // Neither the result nor the failure to serialize it reaches the caller.
  expect(outcome).toEqual({ settled: ["AbortError", "AbortError"], frames: 0 });
});

// Needs the frames in separate processes, or the owner is blocked with its caller.
test("a caller that is busy after execute() still gets the result", async ({ page }) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await registerExposed(owner, "patient");
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const tool = await listedTool(toolSource, "patient");

  const results = await tool.evaluate(async (patientTool) => {
    const settled = [];
    // The long task starts before the owner has answered, or just after.
    for (const delay of [0, 0, 1, 1, 2, 2]) {
      const execution = patientTool.execute({}).catch((error: Error) => error.name);
      if (delay) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      const start = performance.now();
      while (performance.now() - start < 600) {
        // A long task outlasts the frame protocol's deadline.
      }
      settled.push(await execution);
    }
    return settled;
  });

  expect(results).toEqual(Array(6).fill("patient"));
});

test("executing in a frame that no longer runs the polyfill rejects with InvalidStateError", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await registerExposed(owner, "absent");
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const tool = await listedTool(toolSource, "absent");

  // The new cross-origin document never answers, so the call misses the handshake deadline.
  // The document that registered the tool answered before, so it is the one that is gone.
  await owner.goto(`${remoteOrigin}/?name=owner`);
  const outcome = await tool.evaluate((staleTool) => outcomeOf(() => staleTool.execute({})));

  expect(outcome).toBe("InvalidStateError");
});

test("a call is not sent to a document of another origin that took the tool's window", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await registerExposed(owner, "moved");
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const tool = await listedTool(toolSource, "moved");

  await navigateFrame(page, `${localOrigin}/?name=owner`);
  // The next document would answer any request to execute.
  await owner.evaluate(actAsPeer, {
    holes: 0,
    lists: [],
    executionReplies: [{ kind: "result", value: { clone: "taken" } }],
  });

  expect(await tool.evaluate((stale) => outcomeOf(() => stale.execute({})))).toBe(
    "InvalidStateError",
  );
});

test("a stale Tool rejects before its signal is read once its ToolSource lists the next document", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  await registerExposed(owner, "moved");
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const stale = await listedTool(toolSource, "moved");

  await navigateFrame(page, `${remoteOrigin}/frame?name=next`);
  await registerExposed(owner, "next");
  await expect.poll(() => toolNames(toolSource)).toEqual(["next"]);
  // Were the input sent for the next document to refuse, the aborted signal would reject first.
  const outcome = await stale.evaluate((tool) =>
    outcomeOf(() => tool.execute({}, { signal: AbortSignal.abort() })),
  );

  expect(outcome).toBe("InvalidStateError");
});

test("a document with an opaque origin does not track another window with an opaque origin", async ({
  page,
}) => {
  const tracker = await addFrame(page.mainFrame(), "tracker", { path: "/opaque" });
  const peer = await addFrame(page.mainFrame(), "peer", { path: "/", sandboxed: true });
  // Answers the tracker's connection by hand, and keeps the first request that it is sent.
  const peerState = await peer.evaluateHandle(() => ({
    request: new Promise<unknown>((resolve) => {
      window.addEventListener("message", (event: MessageEvent<string>) => {
        const [port] = event.ports;
        if (!port) {
          return;
        }
        port.onmessage = (message: MessageEvent<{ kind: unknown }>) => resolve(message.data.kind);
        const id = event.data.slice("webmcp-polyfill:connect:".length);
        parent.frames[0]!.postMessage(`webmcp-polyfill:ready:${id}`, "*");
      });
    }),
  }));
  const toolSource = await trackTools(tracker, "parent.frames[1]");

  // Both origins serialize as "null", which does not make them the same origin.
  expect(await peerState.evaluate(({ request }) => request)).toBe("cancel");
  expect(await toolNames(toolSource)).toEqual([]);
});

test("a Tool that was unregistered, or registered again, rejects with NotFoundError", async ({
  page,
}) => {
  const owner = await addFrame(page.mainFrame(), "owner", { origin: remoteOrigin });
  const registration = await owner.evaluateHandle(async (origin) => {
    const controller = new AbortController();
    document.body.dataset.executions = "0";
    const register = (signal?: AbortSignal): Promise<void> =>
      window.toolManager!.registerTool({
        name: "reused",
        execute() {
          document.body.dataset.executions = "1";
          return null;
        },
        exposedToOrigins: [origin],
        ...(signal && { signal }),
      });
    await register(controller.signal);
    return { controller, register };
  }, localOrigin);
  const toolSource = await trackTools(page.mainFrame(), "frames[0]", [remoteOrigin]);
  const staleTool = await listedTool(toolSource, "reused");
  const execute = (tool: WebMCP.Tool): Promise<string> =>
    tool.execute({}).then(
      () => "resolved",
      (error: Error) => `${error.name}: ${error.message}`,
    );

  await registration.evaluate(({ controller }) => controller.abort());
  const unregistered = await staleTool.evaluate(execute);
  await registration.evaluate(({ register }) => register());
  const registeredAgain = await staleTool.evaluate(execute);

  const notFound = "NotFoundError: The requested tool was not found or is not accessible.";
  expect([unregistered, registeredAgain]).toEqual([notFound, notFound]);
  await expect(owner.locator("body")).toHaveAttribute("data-executions", "0");
});

test("raw messages cannot list or execute a tool that is not exposed to their origin", async ({
  page,
}) => {
  await page.evaluate(async (origin) => {
    document.body.dataset.executions = "";
    for (const [name, exposedToOrigins] of [
      ["private", []],
      ["public", [origin]],
    ] as const) {
      await window.toolManager!.registerTool({
        name,
        execute() {
          document.body.dataset.executions += name;
          return name;
        },
        exposedToOrigins: [...exposedToOrigins],
      });
    }
  }, remoteOrigin);
  const insider = await addFrame(page.mainFrame(), "insider", { path: "/" });
  const outsider = await addFrame(page.mainFrame(), "outsider", {
    origin: remoteOrigin,
    path: "/",
  });
  const full = await requestTools(insider);
  const exposed = await requestTools(outsider);
  expect(full.tools.map((tool) => tool.name)).toEqual(["private", "public"]);
  expect(exposed.tools.map((tool) => tool.name)).toEqual(["public"]);

  // A document of another origin that has learned the tool's id still cannot run it.
  const replies = [];
  for (const tool of full.tools) {
    replies.push(
      await outsider.evaluate(sendRawRequest, {
        origin: localOrigin,
        message: {
          kind: "execute",
          documentId: full.documentId,
          toolId: tool.id,
          input: { clone: {} },
        },
      }),
    );
  }

  expect(replies).toEqual([
    { kind: "error", name: "NotFoundError" },
    { kind: "result", value: { clone: "public" } },
  ]);
  await expect(page.locator("body")).toHaveAttribute("data-executions", "public");
});

test("malformed execution requests are answered with an error and run nothing", async ({
  page,
}) => {
  await page.evaluate(async () => {
    document.body.dataset.executions = "0";
    await window.toolManager!.registerTool({
      name: "plain",
      execute() {
        document.body.dataset.executions = "1";
        return null;
      },
    });
  });
  const raw = await addFrame(page.mainFrame(), "raw", { path: "/" });
  const { documentId, tools } = await requestTools(raw);
  const toolId = tools[0]!.id;
  const execute = { kind: "execute", documentId, toolId, input: { clone: {} } };
  const replies = [];
  for (const [label, message] of [
    ["unknown kind", { kind: "unknown" }],
    ["no tool id", { ...execute, toolId: undefined }],
    ["another document's id", { ...execute, documentId: "another-document" }],
    ["no input", { ...execute, input: undefined }],
    ["primitive input", { ...execute, input: { clone: 1 } }],
    // The tool has no natural language properties, so it takes a structured clone.
    ["JSON input", { ...execute, input: { json: "{}" } }],
  ] as const) {
    replies.push([label, await raw.evaluate(sendRawRequest, { origin: localOrigin, message })]);
  }

  expect(replies).toEqual([
    ["unknown kind", { kind: "error", name: "OperationError" }],
    ["no tool id", { kind: "error", name: "OperationError" }],
    ["another document's id", { kind: "error", name: "InvalidStateError" }],
    ["no input", { kind: "error", name: "OperationError" }],
    ["primitive input", { kind: "error", name: "OperationError" }],
    ["JSON input", { kind: "error", name: "OperationError" }],
  ]);
  await expect(page.locator("body")).toHaveAttribute("data-executions", "0");
});

test("a port takes one request", async ({ page }) => {
  await page.evaluate(async () => {
    let executions = 0;
    await window.toolManager!.registerTool({
      name: "counter",
      execute() {
        document.body.dataset.executions = String(++executions);
        return null;
      },
    });
  });
  const raw = await addFrame(page.mainFrame(), "raw", { path: "/" });
  const { documentId, tools } = await requestTools(raw);
  const execute = { kind: "execute", documentId, toolId: tools[0]!.id, input: { clone: {} } };

  // Resolves with the first reply, which would be a tool list if the port went on to track.
  const reply = await raw.evaluate(
    ({ origin, requests }) => {
      const { port1, port2 } = new MessageChannel();
      const answered = new Promise<unknown>((resolve) => {
        port1.onmessage = (event) => resolve(event.data);
      });
      top!.postMessage(`webmcp-polyfill:connect:${crypto.randomUUID()}`, origin, [port2]);
      requests.forEach((request) => port1.postMessage(request));
      return answered;
    },
    { origin: localOrigin, requests: [execute, execute, { kind: "observe" }] },
  );

  expect(reply).toMatchObject({ kind: "result" });
  await expect(page.locator("body")).toHaveAttribute("data-executions", "1");
});

test("malformed connection messages are not answered", async ({ page }) => {
  const raw = await addFrame(page.mainFrame(), "raw", { path: "/" });
  const answered = await raw.evaluate(async (origin) => {
    const id = crypto.randomUUID();
    const labels: string[] = [];
    // Connects with `portCount` ports, and resolves when the first is sent a tool list.
    const connect = (label: string, message: string, portCount = 1): Promise<void> => {
      const channels = Array.from({ length: portCount }, () => new MessageChannel());
      const ports = channels.map((channel) => channel.port2);
      const { port1 } = channels[0]!;
      top!.postMessage(message, origin, ports);
      port1.postMessage({ kind: "observe" });
      return new Promise((resolve) => {
        port1.onmessage = () => {
          labels.push(label);
          resolve();
        };
      });
    };
    void connect("no id", "webmcp-polyfill:connect");
    void connect("empty id", "webmcp-polyfill:connect:");
    void connect("extra field", `webmcp-polyfill:connect:${id}:extra`);
    void connect("two ports", `webmcp-polyfill:connect:${id}`, 2);
    // The window reads its messages in order, so the others have been read by now.
    await connect("valid", `webmcp-polyfill:connect:${id}`);
    return labels;
  }, localOrigin);

  expect(answered).toEqual(["valid"]);
});

test("a window's malformed tool lists are discarded and reported", async ({
  page,
  browserName,
}) => {
  const hostile = await addFrame(page.mainFrame(), "hostile", { path: "/" });
  const properties = { title: "", description: "Fake", inputSchema: "{}", outputSchema: "{}" };
  const tool = { id: "peer-tool", name: "fake" };
  const list = (tools: unknown): unknown => ({ kind: "tools", documentId: "peer", tools });
  const withProperties = (changes: object): unknown =>
    list([{ ...tool, properties: { ...properties, ...changes } }]);
  const malformed: unknown[] = [
    { kind: "tools", tools: [tool] },
    list("fake"),
    list([null]),
    list([{ ...tool, id: undefined }]),
    list([{ ...tool, name: 1 }]),
    list([{ ...tool, properties: null }]),
    withProperties({ title: 1 }),
    withProperties({ description: undefined }),
    withProperties({ annotations: 42 }),
    // Web IDL would convert this hint to "user".
    withProperties({ annotations: { audienceHint: ["user"] } }),
    withProperties({
      annotations: { audienceHint: "user", effectHint: "yes", outputTrustHint: "trusted" },
    }),
    withProperties({ inputSchema: "{" }),
    withProperties({ outputSchema: "1" }),
  ];
  const executionReplies = [
    { kind: "result", value: 42 },
    { kind: "result", value: { json: "{" } },
    // A tool with natural language properties resolves with JSON.
    { kind: "result", value: { clone: "cloned" } },
  ];
  // The last, valid list supplies a Tool whose executions get malformed results.
  await hostile.evaluate(actAsPeer, {
    // Visiting this many entries would block the page. WebKit's structured clone visits them all
    // itself, so it gets fewer.
    holes: browserName === "webkit" ? 2 ** 20 : 2 ** 32 - 1,
    lists: [...malformed, withProperties({})],
    executionReplies,
  });
  const warnings = collectConsole(page, "warning");

  const { toolSource, lists } = await recordChanges(page);
  await expect.poll(lists).toEqual([["fake"]]);
  const executions = [];
  for (let count = 0; count < executionReplies.length; count++) {
    executions.push(
      await toolSource.evaluate(({ tools }) => outcomeOf(() => tools[0]!.execute({}))),
    );
  }

  expect(executions).toEqual(["OperationError", "OperationError", "OperationError"]);
  expect(warnings).toEqual(
    Array.from({ length: malformed.length + 1 }, () =>
      expect.stringContaining("WebMCP: could not read tools from a window."),
    ),
  );
});

test("a Tool executes for the document whose ToolSource listed it", async ({ page }) => {
  await addFrame(page.mainFrame(), "child");
  const toolSource = await trackFromFrame(page);
  await page.evaluate(registerNamed, "top");
  const tool = await listedTool(toolSource, "top");

  const outcome = await tool.evaluate(async (childTool) => {
    const own = new ToolSource(window);
    await window.toolManager!.registerTool({ name: "own", execute: () => "own" });
    const childException: typeof DOMException = Reflect.get(frames[0]!, "DOMException");
    const result = await childTool.execute({});
    document.querySelector("iframe")!.remove();
    // The child's document is the caller and no longer active; this document still is.
    const rejection: unknown = await childTool.execute({}).catch((error: unknown) => error);
    return {
      result,
      rejection: rejection instanceof childException && rejection.name,
      own: await own.tools[0]!.execute({}),
    };
  });

  expect(outcome).toEqual({ result: "top", rejection: "InvalidStateError", own: "own" });
});

test("Tool.prototype.execute rejects a Tool from another realm", async ({ page }) => {
  await addFrame(page.mainFrame(), "child");
  const toolSource = await trackFromFrame(page);
  await page.evaluate(registerNamed, "top");
  const tool = await listedTool(toolSource, "top");

  // Each realm loads its own polyfill, so this realm's execute() does not know the child's Tool.
  const outcome = await tool.evaluate((childTool) => {
    const ownExecute = window.Tool.prototype.execute;
    return outcomeOf(() => Reflect.apply(ownExecute, childTool, [{}]));
  });

  expect(outcome).toBe("TypeError");
});
