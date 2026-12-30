import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

const appHtml = `<!doctype html>
<meta charset="utf-8">
<title>WebMCP counter</title>
<h1>Counter</h1>
<output id="count">0</output>
<label>Amount <input id="amount" type="number" value="2"></label>
<button id="register">Register</button>
<button id="unregister">Unregister</button>
<button id="execute">Execute on page</button>
<output id="status">loading</output>
<output id="result"></output>
<script src="/auto.js"></script>
<script type="module" src="/app.js"></script>`;

// Tracks its parent's tools, or its own as a top-level document, and registers in its first task.
const startupHtml = `<!doctype html>
<meta charset="utf-8">
<title>WebMCP startup</title>
<script src="/auto.js"></script>
<script>
  const source = new ToolSource(window.parent);
  source.onchange = () => {
    document.documentElement.dataset.tools = source.tools.map((tool) => tool.name).join(",");
  };
  window.toolManager.registerTool({ name: "startup", execute: () => "startup" });
</script>`;

const blankHtml = "<!doctype html><title>WebMCP test</title>";
const frameHtml = '<!doctype html><title>WebMCP frame</title><script src="/auto.js"></script>';

const pages: Record<string, string> = {
  "/": blankHtml,
  "/health": blankHtml,
  "/app": appHtml,
  "/frame": frameHtml,
  "/opaque": frameHtml,
  "/startup": startupHtml,
};

const scripts: Record<string, string> = {
  "/auto.js": "../../dist/polyfill.js",
  "/legacy.js": "../../dist/polyfill-legacy.js",
  "/app.js": "./app.js",
};

createServer(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  response.setHeader("Cache-Control", "no-store");
  const page = pages[path];
  const scriptPath = scripts[path];

  try {
    if (scriptPath) {
      const source = await readFile(new URL(scriptPath, import.meta.url));
      response.setHeader("Content-Type", "text/javascript");
      response.end(source);
    } else if (page) {
      if (path === "/opaque") {
        // Without allow-same-origin, the sandboxed document gets an opaque origin.
        response.setHeader("Content-Security-Policy", "sandbox allow-scripts");
      }
      response.setHeader("Content-Type", "text/html");
      response.end(page);
    } else {
      response.writeHead(404).end();
    }
  } catch (error) {
    console.error(error);
    response.writeHead(500).end();
  }
}).listen(8793, "127.0.0.1");
