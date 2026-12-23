# Angular

These steps apply to Angular apps with or without server-side rendering. They were tested with Angular 22.3 and `@angular/ssr`.

## Load the polyfill

Import the polyfill at the top of `src/main.ts`, before `bootstrapApplication()`:

```ts
import "@w3c/webmcp-polyfill/auto";

import { bootstrapApplication } from "@angular/platform-browser";
import { appConfig } from "./app/app.config";
import { App } from "./app/app";

bootstrapApplication(App, appConfig).catch((err) => console.error(err));
```

`main.ts` is the browser entry point. The server build starts from `main.server.ts`, so the polyfill stays out of the server bundle. Installation does nothing without a document anyway, but there is no reason to ship it there.

## Register a tool

`window` does not exist during server rendering. Register inside [`afterNextRender`](https://angular.dev/api/core/afterNextRender), which only runs in the browser:

```ts
import { Component, DestroyRef, afterNextRender, inject } from "@angular/core";

@Component({
  selector: "app-page-title-tool",
  template: `<p>The page-title tool is registered while this component is on screen.</p>`,
})
export class PageTitleTool {
  constructor() {
    const registration = new AbortController();
    inject(DestroyRef).onDestroy(() => registration.abort());

    afterNextRender(() => {
      window.toolManager?.registerTool(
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
    });
  }
}
```

Aborting the signal unregisters the tool. [`DestroyRef`](https://angular.dev/api/core/DestroyRef) does that when the component is destroyed, for example when the user navigates to another route.

`window.toolManager` is undefined outside secure contexts, so serve the app over HTTPS or from localhost. It is also undefined in a browser whose native implementation registers tools on `document.modelContext`.

Tool names are unique per document: `registerTool()` rejects if the name is already registered. Use this pattern in components that are on screen at most once at a time, or register from a root service instead.

## Angular's experimental WebMCP APIs

Angular 22 ships its own [WebMCP support](https://angular.dev/ai/webmcp). It is experimental, so it can change outside major versions.

`provideExperimentalWebMcpTools()` and `declareExperimentalWebMcpTool()` from `@angular/core` call `document.modelContext.registerTool()`, which the draft has since moved to `window.toolManager`. This polyfill follows the draft, so with it they register nothing, without an error, until Angular follows too. Until then, register with `window.toolManager` directly, as on this page. The [Angular docs](https://angular.dev/ai/webmcp) cover both, and a Signal Forms integration.
