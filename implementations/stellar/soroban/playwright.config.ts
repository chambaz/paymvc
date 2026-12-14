import "../../../conformance/live-run";
import { defineConfig, devices } from "@playwright/test";
// LIVE=1 uses Testnet; add LOCAL=1 to run the live command on the local network.
const testnet = process.env.LIVE === "1" && process.env.LOCAL !== "1";
export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: process.env.LIVE === "1" ? 900_000 : 180_000,
  expect: { timeout: process.env.LIVE === "1" ? 180_000 : 90_000 },
  use: {
    // Dialogs open without animation, so that axe checks the final colors.
    reducedMotion: "reduce",
    baseURL: "http://127.0.0.1:5182",
    trace: "off",
    video: "off",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "desktop",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 1000 },
      },
    },
    {
      name: "mobile",
      use: {
        ...devices["Pixel 7"],
        viewport: { width: 390, height: 844 },
        defaultBrowserType: "chromium",
      },
    },
  ],
  // The `npm run local` launcher starts a fresh local network, deploys to it,
  // and serves the app. It runs without npm here: on shutdown, Playwright waits
  // only for the process it started, and npm exits before the launcher has
  // removed the container. Testnet runs serve the committed deployment record.
  webServer: {
    command: testnet
      ? "npm run dev -- --port 5182 --strictPort"
      : "node --import tsx scripts/local.ts",
    url: "http://127.0.0.1:5182",
    reuseExistingServer: false,
    timeout: 600_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    env: testnet ? { VITE_DEPLOYMENT_URL: "/deployment.json" } : {},
  },
});
