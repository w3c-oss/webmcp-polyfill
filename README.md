# WebMCP polyfill

A polyfill for [WebMCP](https://webmachinelearning.github.io/webmcp/), the API that lets web pages expose tools to browser agents: pages register tools on `window.toolManager`, and list the tools of a window with `ToolSource`. It follows the draft from the [Web Machine Learning Community Group](https://www.w3.org/groups/cg/webmachinelearning/), uses types from [webmcp-types](https://github.com/webmachinelearning/webmcp-types), and has no runtime JavaScript dependencies.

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
if (isSecureContext && !Object.hasOwn(globalThis, "toolManager")) {
  await import("@w3c/webmcp-polyfill/auto");
}

const manager = window.toolManager;
if (!manager) {
  throw new Error("window.toolManager is unavailable");
}

// Lists this window's tools, and fires "change" whenever the list changes.
const source = new ToolSource(window);

const registration = new AbortController();
await manager.registerTool({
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
  signal: registration.signal,
});

// A browser's own ToolSource may list the tool only after registerTool() has resolved.
if (source.tools.length === 0) {
  await new Promise((resolve) => source.addEventListener("change", resolve, { once: true }));
}
const pageTitleTool = source.tools.find((tool) => tool.name === "page-title");
if (!pageTitleTool) {
  throw new Error("The page-title tool is unavailable");
}

const result = await pageTitleTool.execute();
console.log(result);

// Remove the tool when it is no longer needed.
registration.abort();
```

If you'd rather install it yourself, call `installWebMCP()` from `@w3c/webmcp-polyfill`. Neither entry point does anything in a browser that already has `window.toolManager` or `ToolSource`.

### Script tag

The package also ships a standalone build at `dist/polyfill.js`. Load it before your app:

```html
<script src="/assets/polyfill.js"></script>
<script src="/assets/app.js"></script>
```

It installs `window.toolManager` and `ToolSource` as soon as it runs.

### Frameworks

- [Angular](https://github.com/w3c-oss/webmcp-polyfill/blob/main/docs/frameworks/angular.md)
- [Next.js](https://github.com/w3c-oss/webmcp-polyfill/blob/main/docs/frameworks/nextjs.md)

## Frames

Load the polyfill in each frame. `new ToolSource(otherWindow)` lists the tools of the document in another window, such as `iframe.contentWindow`, `window.parent` or the result of `window.open()`, and keeps listing them as that window navigates. Its `tools` start out empty and arrive with the first `change` event:

```ts
// contentWindow is null only while the iframe is not in a document.
const source = new ToolSource(iframe.contentWindow!, { fromOrigins: ["https://tools.example"] });
source.addEventListener("change", () => {
  console.log(source.tools.map((tool) => tool.name));
});
```

A same-origin document's tools are always listed. A cross-origin document's tools are listed only when it registered them with `exposedToOrigins: [yourOrigin]` and you name its origin in `fromOrigins`.

`tools` holds [`Tool`](https://webmachinelearning.github.io/webmcp/#tool-interface) objects. `Tool.execute()` runs the tool in the frame that registered it, so frames can register the same name. Each `Tool` refers to one registration: once that tool is unregistered, or its document navigates away, executing the `Tool` rejects, even if a new tool has the same name. A window in another tab or popup can be listed, but its tools cannot be executed.

## Implementation status

Declarative forms are not implemented. Nothing connects the polyfill to a browser's agent, so nothing acts on `waitForToolsUntil()`, `composedUnderAncestorOrigins` or the annotation hints. As in Chromium, `registerTool()` requires `"type": "object"` in `inputSchema`. [TESTING.md](https://github.com/w3c-oss/webmcp-polyfill/blob/main/TESTING.md) lists the other differences from the draft. Until [webmcp-types#22](https://github.com/webmachinelearning/webmcp-types/pull/22) is released, the types come from a pinned commit of it.

`Tool.execute()` accepts an object and returns a JSON-serialized result. Omitted or `undefined` input defaults to a fresh empty object. Callbacks must validate their inputs; schema inference provides TypeScript checks only.

A failed execution rejects with a `DOMException`, such as `NotFoundError` or `OperationError`, never with the callback's own error.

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
