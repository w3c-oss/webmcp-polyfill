# WebMCP polyfill

A polyfill for [WebMCP](https://webmachinelearning.github.io/webmcp/), the API that lets web pages expose tools to browser agents: pages register tools on `window.toolManager` and discover them through `document.modelContext`. It follows the [WebMCP draft](https://webmachinelearning.github.io/webmcp/) from the [Web Machine Learning Community Group](https://www.w3.org/groups/cg/webmachinelearning/), uses types from [webmcp-types](https://github.com/webmachinelearning/webmcp-types), and has no runtime JavaScript dependencies.

WebMCP is a Community Group draft, not a W3C Standard, and it is still changing. Expect this package to change with it.

This project is part of the [W3C Open Source Program](https://github.com/w3c-oss/open-source-program) pilot. See its [project page](https://github.com/w3c-oss/open-source-program/blob/main/projects/webmcp-polyfill/README.md) for what that means.

## Install

```sh
npm install @w3c/webmcp-polyfill
```

## Usage

The API only exists in secure contexts, so serve your page over HTTPS or from localhost.

Load the polyfill before you register tools. To avoid downloading it in browsers
with native WebMCP support, import it conditionally:

```ts
if (isSecureContext && !("modelContext" in document)) {
  await import("@w3c/webmcp-polyfill/auto");
}

const manager = window.toolManager;
const context = document.modelContext;
if (!manager || !context) {
  throw new Error("window.toolManager is unavailable");
}

const registration = new AbortController();
await manager.registerTool(
  {
    name: "page-title",
    naturalLanguageProperties: {
      description: "Get the title of this page",
      inputSchema: { type: "object" },
      outputSchema: {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      },
    },
    execute() {
      return { title: document.title };
    },
  },
  { signal: registration.signal },
);

const tools = await context.getTools();
const pageTitleTool = tools.find((tool) => tool.name === "page-title");
if (!pageTitleTool) {
  throw new Error("The page-title tool is unavailable");
}

const result = await pageTitleTool.execute();
console.log(result);

// Remove the tool when it is no longer needed.
registration.abort();
```

If you'd rather install it yourself, call `installWebMCP()` from `@w3c/webmcp-polyfill`. Calling it more than once is fine. No entry point replaces a native `document.modelContext`, even a partial one, so a browser whose native implementation registers tools on `document.modelContext` gets no `window.toolManager`.

### Script tag

The package also ships a standalone build at `dist/polyfill.js`. Load it before your app:

```html
<script src="/assets/polyfill.js"></script>
<script src="/assets/app.js"></script>
```

It installs `window.toolManager` and `document.modelContext` as soon as it runs.

### Legacy `document.modelContext` API

Earlier drafts, release 0.2.2 of this package, and native implementations that predate `window.toolManager` register and execute tools on `document.modelContext`. A page written that way can keep working while it migrates. Load the legacy entry in place of `auto`:

```ts
if (isSecureContext && !("modelContext" in document)) {
  await import("@w3c/webmcp-polyfill/legacy");
}
```

As a script, load `dist/polyfill-legacy.js` in place of `dist/polyfill.js`, not after it: the bundles are separate copies of the polyfill, and the second finds `document.modelContext` installed, adds nothing and logs a warning. If you call `installWebMCP()` yourself, import `@w3c/webmcp-polyfill/legacy` as well, without the check above; importing it installs. In TypeScript, `webmcp-types` declares the legacy members optional and deprecated, so call them as `document.modelContext?.registerTool?.(…)`.

The legacy entry installs everything the default entry does, then adds the members `document.modelContext` had in release 0.2.2: `registerTool()` taking `title`, `description`, `inputSchema`, `outputSchema` and `annotations` beside `name`, `waitForToolsUntil()`, `executeTool()`, `ontoolactivated` and `ontoolcancel`.

Both APIs work on the same tools: a tool registered through either one is returned by `getTools()`, its name cannot be registered again through the other, and `executeTool()` and `Tool.execute()` both run it.

Load it in each frame that uses those members, or whose `Tool` objects another frame passes to `executeTool()`. It adds neither `navigator.modelContext` nor `provideContext()`, and like the default entry it leaves a native `document.modelContext` alone. The entry is temporary: it will be removed once Chrome ships `window.toolManager` and `Tool.execute()` in its stable channel ([#29](https://github.com/w3c-oss/webmcp-polyfill/issues/29)).

### Frameworks

- [Angular](https://github.com/w3c-oss/webmcp-polyfill/blob/main/docs/frameworks/angular.md)
- [Next.js](https://github.com/w3c-oss/webmcp-polyfill/blob/main/docs/frameworks/nextjs.md)

## Frames

Load the polyfill in each frame. Same-origin tools are visible by default, including those in parents and siblings. `getTools()` returns [`Tool`](https://webmachinelearning.github.io/webmcp/#tool-interface) objects. `Tool.execute()` runs the tool in the frame that registered it, so frames can register the same name. Each `Tool` refers to one registration: once that tool is unregistered, or its document navigates away, executing the `Tool` rejects, even if a new tool has the same name.

For cross-origin tools, delegate the `tools` permission on the iframe, register the tool with `exposedTo: [callerOrigin]`, and discover it with `getTools({ fromOrigins: [toolOrigin] })`. Same-origin tools are still included in that result.

```html
<iframe src="https://tools.example/app" allow="tools https://tools.example"></iframe>
```

Initial discovery waits up to 500 ms for existing frames. Requests use `MessageChannel` after checking the peer's source and origin; callbacks run in their owning frame. Cancellation preserves the caller's reason and sends the callback a default `AbortError`.

## Implementation status

The polyfill covers registration, `waitForToolsUntil()`, discovery, execution, cancellation, `toolchange` and the `toolactivated`/`toolcancel` events, including frame exposure and origin filtering. Until [webmcp-types#22](https://github.com/webmachinelearning/webmcp-types/pull/22) is released, the types come from a pinned commit based on it. Declarative forms are not implemented yet. Talking to an actual browser agent needs support from the browser itself, so `waitForToolsUntil()` only validates its call and marks the promise as handled.

Native contexts do not join the polyfill's channels. [TESTING.md](https://github.com/w3c-oss/webmcp-polyfill/blob/main/TESTING.md) lists the known differences from the draft, the test commands, and the spec and WPT revisions we test against.

`Tool.execute()` accepts an object and returns a JSON-serialized result. Omitted or `undefined` input defaults to a fresh empty object. Callbacks must validate their inputs; schema inference provides TypeScript checks only.

A failed execution rejects with the draft's `DOMException` name, such as `NotFoundError` or `OperationError`, rather than the callback's own error.

Breaking API changes ship with notes: in minor releases while the version is 0.x, in majors after 1.0.

## Contributing

`src/` holds the polyfill, `tests/` the browser and package checks, and `wpt/` the [web-platform-tests](https://github.com/web-platform-tests/wpt/tree/master/webmcp) runner, pin, and expectations. To work on it, use Node.js 24 and pnpm:

```sh
pnpm install
pnpm test
```

Spec questions belong in the [WebMCP repository](https://github.com/webmachinelearning/webmcp/issues). See [CONTRIBUTING.md](CONTRIBUTING.md) for the contributor agreement and [GOVERNANCE.md](GOVERNANCE.md) for how the project is run.

## License

[Apache-2.0](LICENSE) © 2026 [World Wide Web Consortium](https://www.w3.org/)
