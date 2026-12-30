# Testing

## What runs

`pnpm test` runs lint, build, type checking, and real-browser tests in Chromium,
Firefox, and Playwright WebKit. `pnpm test:package` checks imports, types, SSR, and
tarball contents. CI runs both plus WPT in Chrome Canary, Firefox Nightly, and
Safari on `macos-26`; its logs have the current counts and browser versions.

`pnpm test:wpt` runs the WebMCP testharness files that test what the polyfill has, at the
pinned revision, and prints the subtest tally. [Expectations](wpt/metadata/) record each known
failure and its reason. Expected failures are still failures, and `NOTRUN` means an earlier timeout
prevented the test from running. This is not full conformance.

## Run locally

Use Node.js 24 and pnpm. Leave port 8793 free for the fixture server.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium firefox webkit
pnpm test
pnpm test:package
```

Polyfill tests disable native WebMCP. A separate Chromium test uses
`--enable-features=WebMCP,WebMCPv2` to check that loading the polyfill preserves the native
context, its tools, and `window.toolManager`, which the second feature adds.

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

Reports go to `wpt-results/<browser>.json`. Upstream tests stay unmodified;
[expectations](wpt/metadata/) record known failures and their reasons. Unexpected
passes, unexpected failures, and incomplete runs fail the command. Crashtests and
other non-testharness files are outside this suite.

WPT injection skips empty pages, so the runner serves the empty `/common/blank.html` with
the markup from `tools/serve/serve.py`, through a temporary `config.json` in the WPT root
(listed in WPT's `.gitignore`); it never replaces an existing one. Documents WPT does not
serve, such as `javascript:` URL results, still run without the polyfill.

## Draft alignment and limitations

Checked against [draft `3fc5d8c`](https://github.com/webmachinelearning/webmcp/blob/3fc5d8c/index.bs),
except for discovery and execution, which still follow
[draft `8364133`](https://github.com/webmachinelearning/webmcp/blob/8364133a78df95db7ed9d0a8b0714757b1a4e631/index.bs):
`document.modelContext.getTools()` and `toolchange`, and `Tool.execute()` with JSON input for every
tool, JSON string results and no `ToolExecutionError`.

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

- **Missing APIs:** `ToolSource`, declarative forms and CSS states are not implemented.
- **WPT:** `wpt/run.ts` leaves out the files that execute tools on `document.modelContext`, wait
  for `toolactivated` or `toolcancel`, or test one of the missing APIs, and all but one of those
  that register there. That one tests annotations; its subtest that registers there is an expected
  failure.
- **Browser agent:** nothing connects the polyfill to one, so nothing acts on
  `waitForToolsUntil()`, `composedUnderAncestorOrigins` or the annotation hints. They are validated,
  `Tool.annotations` has the hints, and `waitForToolsUntil()` marks its promise as handled. The
  `tool-composition` policy, which only limits the agent, is not read.
- **Events:** the `toolchange` event's `isTrusted` is false, as for any event that script
  dispatches.
- **Tool:** `getTools()` returns `Tool` objects, and `execute()` rejects any other
  receiver with `TypeError`. Each realm loads its own polyfill, so one realm's
  `Tool.prototype.execute` also rejects a `Tool` from another realm with `TypeError`;
  calling the `Tool`'s own `execute()` works from any realm. A `Tool` targets one
  registration by an id hidden from script, so it never runs a tool registered later under
  the same name. Without `naturalLanguageProperties`, `title` and `description` are empty
  and `inputSchema`, `outputSchema` and `annotations` are `null`. A cross-origin
  document cannot be read, so `source` stays non-null after it navigates until its
  window closes; executing such a `Tool` still rejects with `InvalidStateError` when the
  new document answers. Firefox throws "Permission denied to access object" for a
  `WeakRef` to a cross-origin `WindowProxy`, so there the source is held strongly.
- **Execution errors:** failures reject with the draft's `NotFoundError`,
  `OperationError`, `AbortError`, or `InvalidStateError`, with Chromium's messages.
  Failures of the polyfill's own frame messages,
  such as a malformed reply, have no draft counterpart and reject with `OperationError`.
- **Timing:** MessagePorts approximate native task ordering.
- **Frames:** each participating document must load the polyfill. Native contexts
  and documents WPT does not serve, such as `javascript:` URL results, cannot answer its messages.
  Opaque-origin handshakes and inaccessible cross-origin shadow frames are
  unsupported; closed shadow trees limit discovery and ordering.
- **Deadlines:** initial discovery, handshakes, and discovery replies wait up to
  500 ms. Late peers can be absent from results, and executing a tool in a
  frame that misses the handshake deadline rejects with `InvalidStateError`, as the
  document that registered it is treated as gone. Callbacks and
  `toolchange` listeners have no deadline, so an unresponsive peer can leave a call
  pending. Navigation cleanup depends on `pagehide`; removed frames are polled
  every 100 ms. Background suspension affects timing.
- **Tool removal:** a disappearing frame emits no `toolchange`; later discovery
  excludes it.
- **Origins:** schemes that a browser trusts on its own are not recognized as potentially
  trustworthy.

When updating the pins, compare the [draft](https://webmachinelearning.github.io/webmcp/),
[WPT](https://github.com/web-platform-tests/wpt/tree/master/webmcp), and
[types](https://github.com/webmachinelearning/webmcp-types). Update `wpt/revision.txt`,
the counts in `wpt/run.ts`, and each affected expectation after reviewing the changes.
[Blink source](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/core/script_tools/)
is a reference for Chromium behavior.
