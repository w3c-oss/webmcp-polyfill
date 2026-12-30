import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.test.ts",
  testIgnore: ["**/native.test.ts", "**/package.test.ts"],
  forbidOnly: !!process.env.CI,
  fullyParallel: true,
  workers: 3,
  reporter: [["list"], ["html", { open: "never" }]],
  use: { baseURL: "http://localhost:8793", trace: "retain-on-failure" },
  webServer: {
    command: "node tests/fixtures/server.ts",
    url: "http://localhost:8793/health",
    reuseExistingServer: false,
  },
  projects: [
    {
      name: "chromium",
      use: {
        browserName: "chromium",
        // Cross-origin frames run in processes of their own, as in Chrome on desktop.
        launchOptions: { args: ["--disable-features=WebMCP,WebMCPv2", "--site-per-process"] },
      },
    },
    { name: "firefox", use: { browserName: "firefox" } },
    { name: "webkit", use: { browserName: "webkit" } },
    {
      name: "native-chromium",
      testMatch: "native.test.ts",
      testIgnore: [],
      use: {
        browserName: "chromium",
        launchOptions: { args: ["--enable-features=WebMCP,WebMCPv2"] },
      },
    },
  ],
});
