import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const consumerDirectory = mkdtempSync(join(tmpdir(), "webmcp-consumer-"));
const packageDirectory = fileURLToPath(new URL("..", import.meta.url));

try {
  run("pnpm", ["pack", "--pack-destination", consumerDirectory], packageDirectory);
  const archive = readdirSync(consumerDirectory).find((name) => name.endsWith(".tgz"));
  assert.ok(archive, "pnpm pack produced no tarball");
  writeFileSync(
    join(consumerDirectory, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );

  // Resolve published dependencies without this checkout's cached registry metadata.
  run("pnpm", [
    "add",
    "--cache-dir",
    join(consumerDirectory, "cache"),
    "--ignore-scripts",
    join(consumerDirectory, archive),
  ]);

  const installedPackage = join(consumerDirectory, "node_modules/@w3c/webmcp-polyfill");
  const files = readdirSync(installedPackage, {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = relative(installedPackage, join(entry.parentPath, entry.name));
      return path.replaceAll("\\", "/");
    })
    .sort();
  assert.deepEqual(files, [
    "LICENSE",
    "README.md",
    "dist/auto.d.ts",
    "dist/auto.js",
    "dist/document-tools.d.ts",
    "dist/document-tools.js",
    "dist/frames.d.ts",
    "dist/frames.js",
    "dist/index.d.ts",
    "dist/index.js",
    "dist/legacy.d.ts",
    "dist/legacy.js",
    "dist/messages.d.ts",
    "dist/messages.js",
    "dist/polyfill-legacy.js",
    "dist/polyfill.js",
    "dist/tool-execution-error.d.ts",
    "dist/tool-execution-error.js",
    "dist/tool-manager.d.ts",
    "dist/tool-manager.js",
    "dist/tool-source.d.ts",
    "dist/tool-source.js",
    "dist/tool.d.ts",
    "dist/tool.js",
    "dist/webidl.d.ts",
    "dist/webidl.js",
    "package.json",
  ]);
  assert.match(
    readFileSync(join(installedPackage, "dist/polyfill.js"), "utf8"),
    /SPDX-License-Identifier: Apache-2\.0/,
    "dist/polyfill.js lost its licence banner: check esbuild's --legal-comments=inline",
  );

  // Compile outside this checkout so its source files cannot mask missing public types.
  writeFileSync(
    join(consumerDirectory, "consumer.ts"),
    `
    import '@w3c/webmcp-polyfill/auto';

    const manager: WebMCP.ToolManager | undefined = window.toolManager;
    void manager?.registerTool({
      name: 'typed',
      naturalLanguageProperties: {
        description: 'Typed',
        inputSchema: {
          type: 'object',
          properties: {
            count: { type: 'number' },
            options: {
              type: 'object',
              properties: { labels: { type: 'array', items: { type: 'string' } } },
            },
          },
          required: ['count'],
        },
        outputSchema: {
          type: 'object',
          properties: {
            count: { type: 'number' },
            labels: { type: 'array', items: { type: 'string' } },
          },
          required: ['count', 'labels'],
        },
      },
      execute(input) {
        const count: number = input.count;
        const labels: string[] | undefined = input.options?.labels;
        // @ts-expect-error The schema infers count as a number.
        const invalid: string = input.count;
        // @ts-expect-error Nested labels are strings, not numbers.
        const invalidLabels: number[] | undefined = input.options?.labels;
        return { count, labels: labels ?? [] };
      },
    });

    async function invoke() {
      const source: WebMCP.ToolSource = new ToolSource(window);
      const [tool] = source.tools;
      if (!tool) {
        throw new Error('The registered tool was not listed');
      }
      const sourceWindow: WindowProxy | null = tool.source;
      const inputSchema: object | null = tool.inputSchema;
      // @ts-expect-error Tool attributes are read-only.
      tool.name = 'renamed';
      // @ts-expect-error The draft accepts objects, not serialized JSON.
      void tool.execute('{}');
      try {
        const omitted: unknown = await tool.execute();
        const result: unknown = await tool.execute({ count: 1 }, {
          signal: new AbortController().signal,
        });
        return [result, omitted];
      } catch (error) {
        if (error instanceof ToolExecutionError) {
          return [error.cause];
        }
        throw error;
      }
    }
  `,
  );
  for (const [module, moduleResolution] of [
    ["NodeNext", "NodeNext"],
    ["ESNext", "Bundler"],
  ] as const) {
    run(process.execPath, [
      join(packageDirectory, "node_modules/typescript/bin/tsc"),
      "--strict",
      "--noUncheckedIndexedAccess",
      "--exactOptionalPropertyTypes",
      "--noEmit",
      "--target",
      "ES2022",
      "--module",
      module,
      "--moduleResolution",
      moduleResolution,
      "consumer.ts",
    ]);
  }

  run(process.execPath, [
    "--input-type=module",
    "-e",
    `
      import { installWebMCP } from '@w3c/webmcp-polyfill';
      import '@w3c/webmcp-polyfill/auto';
      import '@w3c/webmcp-polyfill/legacy';
      installWebMCP();
    `,
  ]);
  console.log(
    "Packed consumer: public types, inference, SSR imports, and package contents passed.",
  );
} finally {
  rmSync(consumerDirectory, { recursive: true, force: true });
}

function run(command: string, args: string[], cwd = consumerDirectory): void {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 0, `${command} ${args.join(" ")} failed`);
}
