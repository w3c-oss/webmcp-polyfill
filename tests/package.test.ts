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
    "dist/events.d.ts",
    "dist/events.js",
    "dist/frames.d.ts",
    "dist/frames.js",
    "dist/index.d.ts",
    "dist/index.js",
    "dist/legacy.d.ts",
    "dist/legacy.js",
    "dist/model-context.d.ts",
    "dist/model-context.js",
    "dist/polyfill-legacy.js",
    "dist/polyfill.js",
    "dist/tool-manager.d.ts",
    "dist/tool-manager.js",
    "dist/tool.d.ts",
    "dist/tool.js",
    "dist/webidl.d.ts",
    "dist/webidl.js",
    "package.json",
  ]);
  for (const bundle of ["dist/polyfill.js", "dist/polyfill-legacy.js"]) {
    assert.match(
      readFileSync(join(installedPackage, bundle), "utf8"),
      /SPDX-License-Identifier: Apache-2\.0/,
      `${bundle} lost its licence banner: check esbuild's --legal-comments=inline`,
    );
  }

  // Compile outside this checkout so its source files cannot mask missing public types.
  writeFileSync(
    join(consumerDirectory, "consumer.ts"),
    `
    import '@w3c/webmcp-polyfill/auto';
    import { installWebMCP } from '@w3c/webmcp-polyfill';
    import type { WebMCP as LegacyEntry } from '@w3c/webmcp-polyfill/legacy';

    void installWebMCP;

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

    async function invoke(context: WebMCP.ModelContext) {
      const [tool] = await context.getTools();
      if (!tool) {
        throw new Error('The registered tool was not discovered');
      }
      const source: WindowProxy | null = tool.source;
      const inputSchema: object | null = tool.inputSchema;
      // @ts-expect-error Tool attributes are read-only.
      tool.name = 'renamed';
      const omitted: string = await tool.execute();
      const explicitUndefined: string = await tool.execute(undefined, {
        signal: new AbortController().signal,
      });
      const result: string = await tool.execute({ count: 1 });
      // @ts-expect-error The current draft accepts objects, not serialized JSON.
      await tool.execute('{}');
      return [result, omitted, explicitUndefined];
    }

    // webmcp-types marks the members that the legacy entry adds as optional.
    function registerLegacy(context: LegacyEntry.ModelContext) {
      return context.registerTool?.({ name: 'legacy', description: 'Legacy', execute: () => null });
    }

    function observe(manager: WebMCP.ToolManager): ToolCancelEvent {
      manager.addEventListener('toolactivated', (event) => {
        const activated: string = event.toolName;
      });
      manager.ontoolcancel = (event) => {
        const cancelled: string = event.toolName;
      };
      return new ToolCancelEvent('toolcancel', { toolName: 'typed' });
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
      import assert from 'node:assert/strict';
      import * as root from '@w3c/webmcp-polyfill';
      import '@w3c/webmcp-polyfill/auto';
      import '@w3c/webmcp-polyfill/legacy';
      // The legacy entry builds on the other modules directly, so the root exports nothing for it.
      assert.deepEqual(Object.keys(root), ['installWebMCP']);
      root.installWebMCP();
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
