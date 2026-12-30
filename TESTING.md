# Testing

## What runs

`pnpm test` runs lint, build, type checking, and real-browser tests in Chromium,
Firefox, and Playwright WebKit. `pnpm test:package` checks imports, types, SSR, and
tarball contents. CI runs both plus WPT in Chrome Canary, Firefox Nightly, and
Safari on `macos-26`; its logs have the current counts and browser versions.

`pnpm test:wpt` runs the WebMCP testharness files that test the draft's interfaces, at the
pinned revision, and prints the subtest tally. [Expectations](wpt/metadata/) record each known
failure and its reason. Expected failures are still failures, and `NOTRUN` means an earlier
timeout prevented the test from running. This is not full conformance.

## Run locally

Use Node.js 24 and pnpm. Leave port 8793 free for the fixture server.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium firefox webkit
pnpm test
pnpm test:package
```

Polyfill tests disable native WebMCP. A separate Chromium test enables it (`WebMCP` and
`WebMCPv2`), and checks that loading the polyfill keeps the browser's own `document.modelContext`,
`window.toolManager` and `ToolSource`.

WPT needs Python 3.11+ and a clean checkout at
[`7b578f6`](https://github.com/web-platform-tests/wpt/commit/7b578f6372269ffbc590c59e89072c7aaacaf017).
The [CI workflow](.github/workflows/release.yml) has the sparse-checkout and dependency setup.

```sh
WPT_ROOT=../wpt CHROME_BIN=/path/to/chrome-canary pnpm test:wpt
WPT_ROOT=../wpt WPT_BROWSER=firefox pnpm test:wpt
WPT_ROOT=../wpt WPT_BROWSER=safari pnpm test:wpt
```

Firefox downloads Nightly unless `FIREFOX_BIN` is set.
Safari requires macOS, [Remote Automation, and WPT hosts-file setup](https://web-platform-tests.org/running-tests/safari.html).

Set `WPT_PYTHON` or `WPT_VENV` to use an existing Python environment. Extra arguments
go to WPT. On macOS, Firefox may need `--certutil-binary` pointing to a wrapper that
unsets `DYLD_LIBRARY_PATH` before calling Homebrew's `certutil`.

Reports go to `wpt-results/<browser>.json`. Unexpected passes, unexpected failures, and incomplete
runs fail the command.

WPT does not inject scripts into empty pages, so the runner serves `/common/blank.html` with the
polyfill, through a temporary `config.json` in the WPT root. If an interrupted run leaves that file
behind, delete it.

## Draft alignment and limitations

Checked against [draft `3fc5d8c`](https://github.com/webmachinelearning/webmcp/blob/3fc5d8c/index.bs).

Where Chromium and upstream WPT agree with each other and differ from the draft's text, the polyfill
follows them:

- **Input schemas:** `registerTool()` rejects with `TypeError` an `inputSchema` that does not
  serialize with `"type": "object"` at its root.
- **Descriptions:** one of only ASCII whitespace is rejected, like an empty one
  ([webmcp#372](https://github.com/webmachinelearning/webmcp/issues/372),
  [webmcp#393](https://github.com/webmachinelearning/webmcp/pull/393)).
- **Opaque origins:** a document with an opaque origin can execute its own tools. The draft rejects
  with `NotSupportedError` ([webmcp#349](https://github.com/webmachinelearning/webmcp/issues/349)).

The polyfill's own limits and differences:

- **Declarative forms:** not implemented, nor are their CSS states.
- **Browser agent:** nothing connects the polyfill to one, so nothing acts on
  `waitForToolsUntil()`, `composedUnderAncestorOrigins` or the annotation hints. They are validated,
  `Tool.annotations` has the hints, and `waitForToolsUntil()` marks its promise as handled. The
  `tool-composition` policy, which only limits the agent, is not read.
- **Native WebMCP:** the polyfill does not install over `window.toolManager` or `ToolSource`. A
  browser that has only `document.modelContext` keeps it, separate from the polyfill's tools, but
  the polyfill replaces its `Tool` interface, which has no `execute()`.
- **Frames:** every document must load the polyfill. One that has not lists nothing; an initial
  `about:blank` has it only if a script adds it there. Other windows cannot track a document with
  an opaque origin, and such a document can track only its own window.
  A `ToolSource` can take up to 30 s to notice a new document in its window's opener, or, from a
  frame inside a shadow tree, in a window other than the top one or its own child frames.
- **Deadlines:** another window has 500 ms for each answer. `registerTool()` then stops waiting for
  it, and its `ToolSource`s catch up later. Executing a tool in a window that does not connect in
  time rejects with `InvalidStateError`. Tool callbacks have no deadline.
- **Loading documents:** while one loads, its `registerTool()` can resolve before the `ToolSource`s
  of a window in another process list the tool.
- **Updates from another window:** several registrations in one task can arrive as one `change`,
  and one that is aborted in the same task is never listed. When a frame is removed or a window
  closed, `tools` is empty at once, and `change` follows within about 100 ms if it listed any.
- **Registration:** `change` fires before `registerTool()` resolves, as in the draft. By its
  source, Chromium can resolve first for a `ToolSource` that was created in the same task.
- **Abort:** the steps for an aborted signal run as its `abort` listeners. A listener that the page
  added earlier can still see the tool registered, or the `ToolSource` listing its tools.
- **Initial `about:blank`:** a `ToolSource` that one creates stops when the next document replaces
  it. Here the polyfill keeps to the draft; in Chromium and upstream WPT, it goes on.
- **Tool:** the `source` of a cross-origin `Tool` stays non-null after that window navigates, until
  it closes.
- **Realms:** each realm loads its own polyfill, so the methods and getters of one realm's `Tool`,
  `ToolManager` and `ToolSource` throw `TypeError` for an object of another realm. An object's own
  methods work from any realm.
- **Cloning:** `structuredClone()` and `postMessage()` copy a `Tool` or a `ToolManager` as a plain
  object, where the draft's interfaces throw `DataCloneError`.
- **Results and errors:** as in the older draft `8364133`, `execute()` sends every tool's input as
  JSON, resolves with a JSON string, and rejects with `OperationError` when the tool fails. The
  types already declare `ToolExecutionError`, which is not defined at run time.
- **Events:** the `isTrusted` of `change` is false, as for any event that script dispatches.
- **Origins:** schemes that a browser trusts on its own are not recognized as potentially
  trustworthy.
- **WPT:** upstream has not caught up with the draft, so `wpt/run.ts` leaves out the files that only
  test `document.modelContext`. Some of the others still use it.

When updating the pins, compare the [draft](https://webmachinelearning.github.io/webmcp/),
[WPT](https://github.com/web-platform-tests/wpt/tree/master/webmcp), and
[types](https://github.com/webmachinelearning/webmcp-types). Update `wpt/revision.txt`,
the counts in `wpt/run.ts`, and each affected expectation after reviewing the changes.
[Blink source](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/core/script_tools/)
is a reference for Chromium behavior.
