import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "playwright-core";
import { startMockServer } from "./mockServer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "../..");
export const WEB_DIST_INDEX = path.join(REPO_ROOT, "apps/web/dist/index.html");

const CHROMIUM_CANDIDATES = [
  process.env.PLAYWRIGHT_EXECUTABLE_PATH,
  "/home/gami/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell",
  "/home/gami/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome",
  "/opt/google/chrome/chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p));

const CHROMIUM_ARGS = [
  "--no-sandbox",
  "--disable-gpu",
  "--disable-dev-shm-usage",
  "--autoplay-policy=no-user-gesture-required",
];

export interface FaultSpec {
  status?: number;
  body?: string;
  malformed?: boolean;
  delayMs?: number;
  drop?: boolean;
  subsonicError?: { code: number; message: string };
  count?: number;
}

export interface MockServerHandle {
  navidromeUrl: string;
  companionUrl: string;
  setCatalogMode: (opts: { stressTracks?: number }) => void;
  setFault: (match: string | RegExp, faultSpec: FaultSpec | null) => void;
  clearFaults: () => void;
  triggerWsDisconnectStorm: (opts?: {
    rounds?: number;
    intervalMs?: number;
    mode?: "destroy" | "close" | "malformed";
    code?: number;
  }) => Promise<void>;
  reset: () => void;
  inspect: () => {
    trackCount: number;
    albumCount: number;
    artistCount: number;
    playlistCount: number;
    scrobbles: Array<{ id: string; submission: boolean; time: number; user: string }>;
    requests: Array<{ server: string; method: string; path: string; query: string; ts: number }>;
    wsClientCount: number;
    jamRooms: string[];
    castTargets: Array<Record<string, unknown>>;
    ingestJobs: Array<Record<string, unknown>>;
    subscriptions: Array<Record<string, unknown>>;
  };
  close: () => Promise<void>;
  stop?: () => Promise<void>;
}

export interface E2EHarness {
  appBaseUrl: string;
  navidromeUrl: string;
  companionUrl: string;
  mockWsUrl: string;
  mock: MockServerHandle;
  browser: Browser;
  newIsolatedContext: (options?: BrowserContextOptions) => Promise<BrowserContext>;
  closeContext: (ctx: BrowserContext) => Promise<void>;
  close: () => Promise<void>;
  stop: () => Promise<void>;
}

export interface ErrorMonitor {
  allowConsole: (pattern: RegExp) => void;
  allowPageError: (pattern: RegExp) => void;
  getConsoleErrors: () => string[];
  getPageErrors: () => string[];
  assertNoErrors: (label?: string) => void;
  reset: () => void;
}

export function resolveChromiumExecutable(): string {
  for (const candidate of CHROMIUM_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `No Chromium executable found. Checked:\n${CHROMIUM_CANDIDATES.map((c) => `  - ${c}`).join("\n")}\nSet PLAYWRIGHT_EXECUTABLE_PATH to override.`
  );
}

export function ensureWebBuild(skipBuild = false): void {
  if (skipBuild) {
    if (!fs.existsSync(WEB_DIST_INDEX)) {
      throw new Error(`--skip-build specified, but ${WEB_DIST_INDEX} does not exist. Run \`pnpm build\` first.`);
    }
    return;
  }
  const res = spawnSync("pnpm", ["--filter", "@emify/web", "build"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: process.env,
  });
  if (res.status !== 0) {
    throw new Error(`@emify/web build failed with exit code ${res.status ?? "null"}`);
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to acquire free port")));
        return;
      }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHttpReady(url: string, child: ChildProcess, stderrChunks: string[]): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `vite preview exited prematurely with code ${child.exitCode}.\nStderr:\n${stderrChunks.join("")}`
      );
    }
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for vite preview at ${url}.\nStderr:\n${stderrChunks.join("")}`);
}

async function startVitePreview(): Promise<{ url: string; stop: () => Promise<void> }> {
  const viteJs = path.join(REPO_ROOT, "apps/web/node_modules/vite/bin/vite.js");
  const viteBin = path.join(REPO_ROOT, "apps/web/node_modules/.bin/vite");
  const useNodeDirect = fs.existsSync(viteJs);
  const webRoot = path.join(REPO_ROOT, "apps/web");
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await getFreePort();
    const url = `http://127.0.0.1:${port}`;
    const stderrChunks: string[] = [];
    const child = useNodeDirect
      ? spawn(
          process.execPath,
          [viteJs, "preview", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
          {
            cwd: webRoot,
            detached: true,
            stdio: ["ignore", "ignore", "pipe"],
          }
        )
      : spawn(
          viteBin,
          ["preview", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
          {
            cwd: webRoot,
            detached: true,
            stdio: ["ignore", "ignore", "pipe"],
          }
        );
    child.stderr?.on("data", (chunk) => stderrChunks.push(String(chunk)));

    const killProcessGroup = (signal: NodeJS.Signals) => {
      const pid = child.pid;
      if (!pid) return;
      try {
        process.kill(-pid, signal);
      } catch {
        // ignore if group already exited
      }
      try {
        child.kill(signal);
      } catch {
        // ignore if child already exited
      }
    };

    try {
      await waitForHttpReady(url, child, stderrChunks);
      let stopped = false;
      const stop = async () => {
        if (stopped) return;
        stopped = true;
        try {
          child.stderr?.removeAllListeners();
          child.stderr?.destroy();
        } catch {
          // ignore
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          killProcessGroup("SIGKILL");
          return;
        }
        killProcessGroup("SIGTERM");
        await new Promise<void>((resolve) => {
          let killTimer: ReturnType<typeof setTimeout> | null = null;
          let settleTimer: ReturnType<typeof setTimeout> | null = null;
          const finish = () => {
            if (killTimer) clearTimeout(killTimer);
            if (settleTimer) clearTimeout(settleTimer);
            resolve();
          };
          child.once("exit", finish);
          killTimer = setTimeout(() => {
            killProcessGroup("SIGKILL");
            settleTimer = setTimeout(finish, 200);
            settleTimer.unref?.();
          }, 800);
          killTimer.unref?.();
        });
      };
      return { url, stop };
    } catch (err) {
      lastError = err;
      killProcessGroup("SIGKILL");
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Failed to start vite preview");
}

let sharedHarness: E2EHarness | null = null;
let sharedBootPromise: Promise<E2EHarness> | null = null;

export function setSharedHarness(harness: E2EHarness | null): void {
  sharedHarness = harness;
}

export async function bootE2EHarness(options: {
  headed?: boolean;
  stressTracks?: number;
  skipBuild?: boolean;
} = {}): Promise<E2EHarness> {
  if (!fs.existsSync(WEB_DIST_INDEX)) {
    ensureWebBuild(Boolean(options.skipBuild));
  }

  const mock = (await startMockServer({
    stressTracks: options.stressTracks ?? 0,
    splitPorts: true,
  })) as MockServerHandle;

  const preview = await startVitePreview();
  const executablePath = resolveChromiumExecutable();
  const headed = Boolean(options.headed || process.env.EMIFY_E2E_HEADED === "1");
  const browser = await chromium.launch({
    executablePath,
    headless: !headed,
    args: CHROMIUM_ARGS,
  });

  const openContexts = new Set<BrowserContext>();
  let closed = false;

  const closeContext = async (ctx: BrowserContext) => {
    openContexts.delete(ctx);
    try {
      await ctx.close();
    } catch {
      // ignore already closed
    }
  };

  const newIsolatedContext = async (contextOptions?: BrowserContextOptions) => {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      ...contextOptions,
    });
    openContexts.add(ctx);
    return ctx;
  };

  let handle: E2EHarness;

  const close = async () => {
    if (closed) return;
    closed = true;
    if (sharedHarness === handle) {
      sharedHarness = null;
      sharedBootPromise = null;
    }
    await Promise.allSettled(Array.from(openContexts).map((ctx) => closeContext(ctx)));
    await Promise.race([
      browser.close().catch(() => {}),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 4000);
        t.unref?.();
      }),
    ]);
    await preview.stop();
    await mock.close();
  };

  handle = {
    appBaseUrl: preview.url,
    navidromeUrl: mock.navidromeUrl,
    companionUrl: mock.companionUrl,
    mockWsUrl: `${mock.companionUrl.replace(/^http:/, "ws:")}/ws/realtime`,
    mock,
    browser,
    newIsolatedContext,
    closeContext,
    close,
    stop: close,
  };

  return handle;
}

export async function acquireHarness(): Promise<{ harness: E2EHarness; owned: boolean }> {
  if (sharedHarness) {
    return { harness: sharedHarness, owned: false };
  }
  if (!sharedBootPromise) {
    sharedBootPromise = bootE2EHarness({
      skipBuild: process.env.EMIFY_E2E_SKIP_BUILD === "1",
    }).then((h) => {
      sharedHarness = h;
      return h;
    });
  }
  const harness = await sharedBootPromise;
  return { harness, owned: process.env.EMIFY_E2E_SHARED !== "1" };
}

export function attachErrorMonitor(page: Page): ErrorMonitor {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const allowedConsolePatterns: RegExp[] = [];
  const allowedPagePatterns: RegExp[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      if (!allowedConsolePatterns.some((rx) => rx.test(text))) {
        consoleErrors.push(text);
      }
    }
  });

  page.on("pageerror", (err) => {
    const text = err?.stack || err?.message || String(err);
    if (!allowedPagePatterns.some((rx) => rx.test(text))) {
      pageErrors.push(text);
    }
  });

  return {
    allowConsole(pattern: RegExp) {
      allowedConsolePatterns.push(pattern);
    },
    allowPageError(pattern: RegExp) {
      allowedPagePatterns.push(pattern);
    },
    getConsoleErrors() {
      return [...consoleErrors];
    },
    getPageErrors() {
      return [...pageErrors];
    },
    assertNoErrors(label = "page") {
      assert.deepEqual(
        { pageErrors, consoleErrors },
        { pageErrors: [], consoleErrors: [] },
        `Unexpected browser errors during ${label}: pageErrors=${JSON.stringify(pageErrors)} consoleErrors=${JSON.stringify(consoleErrors)}`
      );
    },
    reset() {
      consoleErrors.length = 0;
      pageErrors.length = 0;
      allowedConsolePatterns.length = 0;
      allowedPagePatterns.length = 0;
    },
  };
}

export async function loginViaUi(
  page: Page,
  harness: E2EHarness,
  opts: {
    username?: string;
    password?: string;
    navidromeUrl?: string;
    companionUrl?: string;
    remember?: boolean;
  } = {}
): Promise<void> {
  const url = opts.navidromeUrl ?? harness.navidromeUrl;
  const user = opts.username ?? "admin";
  const pass = opts.password ?? "emify-pass";

  await page.locator("#login-navidrome-url").fill(url);
  await page.locator("#login-username").fill(user);
  await page.locator("#login-password").fill(pass);

  if (opts.companionUrl !== undefined) {
    const toggleBtn = page.getByRole("button", { name: /Emify Companion URL/i });
    const expanded = await toggleBtn.getAttribute("aria-expanded");
    if (expanded !== "true") {
      await toggleBtn.click();
    }
    await page.locator("#login-companion-url").fill(opts.companionUrl);
  }

  const rememberBox = page.locator("#login-remember");
  if (opts.remember !== undefined) {
    const checked = await rememberBox.isChecked();
    if (checked !== opts.remember) {
      await rememberBox.setChecked(opts.remember);
    }
  }

  await page.getByRole("button", { name: /^Sign In$/i }).click();
  await page.getByRole("heading", { name: "Genres" }).waitFor({ state: "visible", timeout: 10_000 });
}

export async function enterDemoViaUi(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /Continue in Demo Mode/i }).click();
  await page.getByRole("heading", { name: "Genres" }).waitFor({ state: "visible", timeout: 10_000 });
}
