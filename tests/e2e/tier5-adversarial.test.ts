import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import {
  acquireHarness,
  attachErrorMonitor,
  loginViaUi,
  type E2EHarness,
} from "./harness.ts";

let harness: E2EHarness;
let ownedHarness = false;

describe("Tier 5 — Adversarial Coverage Hardening (SW, Modals, Touch, Foldables, Queue, CORS, Jam, Security)", () => {
  before(async () => {
    ({ harness, owned: ownedHarness } = await acquireHarness());
  });

  after(async () => {
    if (ownedHarness) {
      await harness.stop();
    }
  });

  it("T5-SW-01: First-visit offline boot precaches shell assets and survives immediate offline reload without second reload", async () => {
    harness.mock.reset();
    const ctx: BrowserContext = await harness.newIsolatedContext({
      viewport: { width: 1280, height: 800 },
    });
    try {
      const page: Page = await ctx.newPage();
      const monitor = attachErrorMonitor(page);
      monitor.allowConsole(/ERR_INTERNET_DISCONNECTED|Failed to load resource|Failed to fetch|net::ERR_/i);

      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness, { remember: true });

      // Wait until the service worker is ready AND controlling (clients.claim) with NO extra reload
      await page.waitForFunction(async () => {
        if (!("serviceWorker" in navigator)) return false;
        const reg = await navigator.serviceWorker.ready;
        return Boolean(reg.active && navigator.serviceWorker.controller);
      }, undefined, { timeout: 10_000 });

      // Wait until precache contains /index.html and both hashed .js + .css bundle assets
      await page.waitForFunction(async () => {
        const cacheNames = await caches.keys();
        const shellCache = cacheNames.find((k) => k.startsWith("emify-shell-"));
        if (!shellCache) return false;
        const cache = await caches.open(shellCache);
        const keys = await cache.keys();
        const paths = keys.map((req) => new URL(req.url).pathname);
        return (
          paths.some((p) => p.startsWith("/assets/") && p.endsWith(".js")) &&
          paths.some((p) => p.startsWith("/assets/") && p.endsWith(".css"))
        );
      }, undefined, { timeout: 10_000 });

      const failedAssets: string[] = [];
      page.on("requestfailed", (req) => {
        const pathname = new URL(req.url()).pathname;
        if (pathname.startsWith("/assets/") || pathname === "/" || pathname === "/index.html") {
          failedAssets.push(`${pathname}: ${req.failure()?.errorText || "failed"}`);
        }
      });
      page.on("response", (res) => {
        const pathname = new URL(res.url()).pathname;
        if (res.status() >= 400 && (pathname.startsWith("/assets/") || pathname === "/" || pathname === "/index.html")) {
          failedAssets.push(`${pathname}: HTTP ${res.status()}`);
        }
      });

      await ctx.setOffline(true);
      await page.reload({ waitUntil: "domcontentloaded" });

      assert.deepEqual(
        failedAssets,
        [],
        `Expected 0 failed shell/asset requests offline, got: ${failedAssets.join(", ")}`
      );

      // App shell renders meaningfully offline (not blank screen)
      await page.waitForFunction(() => {
        const root = document.getElementById("root");
        return Boolean(root && root.innerHTML.trim().length > 100);
      }, undefined, { timeout: 10_000 });

      await page.getByRole("heading", { name: "Genres" }).waitFor({ state: "visible", timeout: 10_000 });

      await ctx.setOffline(false);
      monitor.assertNoErrors("T5-SW-01");
    } finally {
      await harness.closeContext(ctx);
    }
  });

  it("T5-CTX-01: ContextMenu stays inside viewport bounds (top & bottom rows + Playlist submenu) with >=44px touch targets on 768x840, 840x900, 1024x768", async () => {
    harness.mock.reset();
    const viewports = [
      { width: 768, height: 840 },
      { width: 840, height: 900 },
      { width: 1024, height: 768 },
    ];

    for (const vp of viewports) {
      const ctx = await harness.newIsolatedContext({
        viewport: vp,
        isMobile: false,
        hasTouch: true,
      });
      try {
        const page = await ctx.newPage();
        const monitor = attachErrorMonitor(page);

        await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
        await loginViaUi(page, harness);
        await page.goto(`${harness.appBaseUrl}/library`, { waitUntil: "domcontentloaded" });
        await page.locator('[data-testid="virtual-track-row"]').first().waitFor({ state: "visible" });

        // Audit both top row (row 0) and lowest visible row
        const visibleIndices = await page.evaluate(() => {
          const vh = window.innerHeight;
          const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="virtual-track-row"]'));
          let lowestIdx = 0;
          let maxBottom = -1;
          rows.forEach((row, idx) => {
            const btn = row.querySelector<HTMLElement>('button[aria-label^="More actions for"]');
            if (!btn) return;
            const r = btn.getBoundingClientRect();
            if (r.top >= 0 && r.bottom <= vh && r.bottom > maxBottom) {
              maxBottom = r.bottom;
              lowestIdx = idx;
            }
          });
          return [0, lowestIdx];
        });

        for (const rowIdx of Array.from(new Set(visibleIndices))) {
          const row = page.locator('[data-testid="virtual-track-row"]').nth(rowIdx);
          await row.locator('button[aria-label^="More actions for"]').click();

          const menu = page.getByRole("menu", { name: "Track actions" });
          await menu.waitFor({ state: "visible" });

          const playlistTrigger = menu.getByRole("menuitem", { name: /Add to Playlist/i });
          if ((await playlistTrigger.count()) > 0) {
            await playlistTrigger.click();
          }

          const check = await page.evaluate(() => {
            const m = document.querySelector<HTMLElement>('[role="menu"]');
            if (!m) return { found: false, issues: ["menu missing"] };
            const mr = m.getBoundingClientRect();
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const issues: string[] = [];

            if (mr.left < -1) issues.push(`menu left clipped: ${mr.left}`);
            if (mr.right > vw + 1) issues.push(`menu right clipped: ${mr.right} > ${vw}`);
            if (mr.bottom > vh + 1) issues.push(`menu bottom clipped: ${mr.bottom} > ${vh}`);

            const items = Array.from(m.querySelectorAll<HTMLElement>('button, [role="menuitem"]'));
            for (const el of items) {
              const style = getComputedStyle(el);
              if (style.display === "none" || style.visibility === "hidden") continue;
              const r = el.getBoundingClientRect();
              if (r.width === 0 && r.height === 0) continue;
              if (r.width < 43.5 || r.height < 43.5) {
                issues.push(`small touch target "${(el.textContent || el.getAttribute("aria-label") || "").trim()}": ${r.width.toFixed(1)}x${r.height.toFixed(1)}`);
              }
            }
            return { found: true, issues };
          });

          assert.equal(check.found, true);
          assert.deepEqual(check.issues, [], `Viewport ${vp.width}x${vp.height} row ${rowIdx} context menu issues: ${check.issues.join("; ")}`);

          await page.keyboard.press("Escape");
          await menu.waitFor({ state: "hidden" });
        }

        monitor.assertNoErrors(`T5-CTX-01 ${vp.width}x${vp.height}`);
      } finally {
        await harness.closeContext(ctx);
      }
    }
  });

  it("T5-KEY-01: Esc modal stack closes EqualizerModal before NowPlayingOverlay, ServerModal Esc works, and EqualizerModal backdrop click closes it", async () => {
    harness.mock.reset();
    const ctx = await harness.newIsolatedContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await ctx.newPage();
      const monitor = attachErrorMonitor(page);

      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness);

      // (a) ServerModal closes on Escape
      await page.locator('button[title="Server settings"]').first().click();
      const serverHeading = page.getByRole("heading", { name: "Navidrome Server" });
      await serverHeading.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await serverHeading.waitFor({ state: "hidden" });

      // Play a track so NowPlayingOverlay has an active track
      await page.goto(`${harness.appBaseUrl}/library`, { waitUntil: "domcontentloaded" });
      const firstRow = page.locator('[data-testid="virtual-track-row"]').first();
      await firstRow.waitFor({ state: "visible" });
      await firstRow.locator('button[aria-label^="Play "]').click();

      // (b) Open NowPlayingOverlay -> open EqualizerModal -> Esc closes ONLY EqualizerModal first -> second Esc closes NowPlayingOverlay
      await page
        .locator('footer button[aria-label^="Open Now Playing"], footer button[title="Fullscreen Now Playing"]')
        .first()
        .click();
      const minimizeBtn = page.getByRole("button", { name: /Minimize/i });
      await minimizeBtn.waitFor({ state: "visible" });

      await page.getByRole("button", { name: "Equalizer & DSP" }).first().click();
      const eqDialog = page.getByRole("dialog", { name: /Audio DSP, Equalizer/i });
      await eqDialog.waitFor({ state: "visible" });

      await page.keyboard.press("Escape");
      await eqDialog.waitFor({ state: "hidden" });
      assert.equal(await minimizeBtn.isVisible(), true, "NowPlayingOverlay must stay open when child EqualizerModal handles Esc");

      await page.keyboard.press("Escape");
      await minimizeBtn.waitFor({ state: "hidden" });

      // (c) Reopen NowPlayingOverlay + EqualizerModal and click outside dialog onto backdrop
      await page
        .locator('footer button[aria-label^="Open Now Playing"], footer button[title="Fullscreen Now Playing"]')
        .first()
        .click();
      await minimizeBtn.waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Equalizer & DSP" }).first().click();
      await eqDialog.waitFor({ state: "visible" });

      await page.mouse.click(10, 10);
      await eqDialog.waitFor({ state: "hidden" });
      assert.equal(await minimizeBtn.isVisible(), true);

      await page.keyboard.press("Escape");
      await minimizeBtn.waitFor({ state: "hidden" });

      monitor.assertNoErrors("T5-KEY-01");
    } finally {
      await harness.closeContext(ctx);
    }
  });

  it("T5-EQ-01: Sleep timer presets (15m / End of Track / Off) highlight exclusively via aria-pressed", async () => {
    harness.mock.reset();
    const ctx = await harness.newIsolatedContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await ctx.newPage();
      const monitor = attachErrorMonitor(page);

      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness);

      await page.getByRole("button", { name: /Equalizer|Audio DSP/i }).first().click();
      const eqDialog = page.getByRole("dialog", { name: /Audio DSP, Equalizer/i });
      await eqDialog.waitFor({ state: "visible" });

      const offBtn = eqDialog.getByRole("button", { name: "Off", exact: true });
      const btn15 = eqDialog.getByRole("button", { name: "15m", exact: true });
      const trackBtn = eqDialog.getByRole("button", { name: "End of Track", exact: true });

      assert.equal(await offBtn.getAttribute("aria-pressed"), "true");

      await btn15.click();
      assert.equal(await btn15.getAttribute("aria-pressed"), "true");
      assert.equal(await offBtn.getAttribute("aria-pressed"), "false");
      assert.equal(await trackBtn.getAttribute("aria-pressed"), "false");
      assert.match((await btn15.getAttribute("class")) || "", /ring-violet|bg-violet/);

      await trackBtn.click();
      assert.equal(await trackBtn.getAttribute("aria-pressed"), "true");
      assert.equal(await btn15.getAttribute("aria-pressed"), "false");
      assert.equal(await offBtn.getAttribute("aria-pressed"), "false");

      await offBtn.click();
      assert.equal(await offBtn.getAttribute("aria-pressed"), "true");
      assert.equal(await trackBtn.getAttribute("aria-pressed"), "false");

      monitor.assertNoErrors("T5-EQ-01");
    } finally {
      await harness.closeContext(ctx);
    }
  });

  it("T5-TOUCH-01: LibraryView batch toolbar & RightPane mobile sheet controls satisfy >=44px targets and non-hover visibility", async () => {
    harness.mock.reset();
    // Part (a): 344x882 LibraryView batch toolbar >= 44px
    const ctxFolded = await harness.newIsolatedContext({
      viewport: { width: 344, height: 882 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      const page = await ctxFolded.newPage();
      const monitor = attachErrorMonitor(page);

      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness);
      await page.goto(`${harness.appBaseUrl}/library`, { waitUntil: "domcontentloaded" });
      await page.locator('[data-testid="virtual-track-row"]').first().waitFor({ state: "visible" });

      // Select two rows via their checkboxes
      const rowCheckboxes = page.locator('[data-testid="virtual-track-row"] input[type="checkbox"]');
      await rowCheckboxes.nth(0).check();
      await rowCheckboxes.nth(1).check();

      // Open Add to Playlist popover so popover buttons are also audited
      const addPlaylistBtn = page.getByRole("button", { name: "Add to Playlist" });
      await addPlaylistBtn.waitFor({ state: "visible" });
      await addPlaylistBtn.click();

      const batchCheck = await page.evaluate(() => {
        const labels = ["Play", "Play Next", "Add to Queue", "Add to Playlist", "Star", "Download Offline", "Clear"];
        const issues: string[] = [];
        for (const label of labels) {
          const btn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
            (b) => (b.textContent || "").trim().replace(/\s+/g, " ").includes(label)
          );
          if (!btn) {
            issues.push(`missing batch button: ${label}`);
            continue;
          }
          const r = btn.getBoundingClientRect();
          if (r.height < 43.5) {
            issues.push(`${label} height=${r.height.toFixed(1)} < 44`);
          }
        }
        return issues;
      });
      assert.deepEqual(batchCheck, [], `Library batch touch target issues: ${batchCheck.join("; ")}`);

      monitor.assertNoErrors("T5-TOUCH-01a");
    } finally {
      await harness.closeContext(ctxFolded);
    }

    // Part (b): 390x844 RightPane mobile sheet Filter queue >=44px & Favorite/Remove visible without hover
    const ctxPhone = await harness.newIsolatedContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      const page = await ctxPhone.newPage();
      const monitor = attachErrorMonitor(page);

      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness);
      await page.goto(`${harness.appBaseUrl}/library`, { waitUntil: "domcontentloaded" });

      // Start playback so queue has items
      const firstRow = page.locator('[data-testid="virtual-track-row"]').first();
      await firstRow.waitFor({ state: "visible" });
      await firstRow.locator('button[aria-label^="Play "]').click();

      // Open mobile RightPane queue sheet via MobileNavDrawer ("Open Queue & Lyrics")
      await page.getByRole("button", { name: "Open navigation menu" }).click();
      await page.getByRole("button", { name: /Open Queue & Lyrics/i }).click();
      await page.getByRole("button", { name: "Close queue" }).waitFor({ state: "visible" });

      // Expand Filter queue input
      await page.getByRole("button", { name: "Filter Queue" }).click();
      const filterInput = page.locator('input[placeholder="Filter queue…"]');
      await filterInput.waitFor({ state: "visible" });

      const sheetCheck = await page.evaluate(() => {
        const input = document.querySelector<HTMLInputElement>('input[placeholder="Filter queue…"]');
        if (!input) return { ok: false, issues: ["Filter queue input missing"] };
        const ir = input.getBoundingClientRect();
        const issues: string[] = [];
        if (ir.height < 43.5) {
          issues.push(`Filter queue input height=${ir.height.toFixed(1)} < 44`);
        }

        const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Queue and Lyrics"]');
        const rows = dialog
          ? Array.from(dialog.querySelectorAll<HTMLElement>('[data-testid="rightpane-queue-row"]'))
          : [];
        if (rows.length === 0) {
          issues.push("no queue rows visible in mobile sheet");
        } else {
          const favBtn = rows[0].querySelector<HTMLElement>('button[aria-label^="Favorite "]');
          const rmBtn = rows[0].querySelector<HTMLElement>('button[aria-label^="Remove "]');
          for (const [name, el] of [
            ["Favorite", favBtn],
            ["Remove", rmBtn],
          ] as const) {
            if (!el) {
              issues.push(`${name} button missing on mobile queue row`);
              continue;
            }
            const r = el.getBoundingClientRect();
            const svg = el.querySelector("svg");
            const opacity = svg ? getComputedStyle(svg).opacity : getComputedStyle(el).opacity;
            if (r.width === 0 || r.height === 0 || opacity === "0") {
              issues.push(`${name} button not visibly clickable without hover (rect=${r.width}x${r.height}, opacity=${opacity})`);
            }
          }
        }
        return { ok: issues.length === 0, issues };
      });

      assert.equal(sheetCheck.ok, true, `RightPane mobile sheet touch issues: ${sheetCheck.issues.join("; ")}`);

      monitor.assertNoErrors("T5-TOUCH-01b");
    } finally {
      await harness.closeContext(ctxPhone);
    }
  });

  it("T5-RESP-01: Live resize auto-hides MobileNavDrawer and RightPane sheet, and Viewport Segments API drives foldable dual-pane", async () => {
    harness.mock.reset();
    const ctx = await harness.newIsolatedContext({
      viewport: { width: 344, height: 882 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      const page = await ctx.newPage();
      const monitor = attachErrorMonitor(page);

      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness);

      // (a) Open MobileNavDrawer on 344x882, do NOT close it, resize to 768x840 -> auto-hides & footer visible
      await page.getByRole("button", { name: "Open navigation menu" }).click();
      const navDrawer = page.getByRole("dialog", { name: /Navigation menu/i });
      await navDrawer.waitFor({ state: "visible" });

      await page.setViewportSize({ width: 768, height: 840 });
      await navDrawer.waitFor({ state: "hidden", timeout: 5000 });
      await page.waitForFunction(() => {
        const footer = document.querySelector("footer");
        const wrapper = footer?.parentElement;
        if (!footer || !wrapper) return false;
        return (
          wrapper.getAttribute("aria-hidden") !== "true" &&
          footer.getAttribute("aria-hidden") !== "true" &&
          getComputedStyle(footer).pointerEvents !== "none"
        );
      }, undefined, { timeout: 5000 });

      // (b) Resize to 390x844, open RightPane mobile sheet via MobileNavDrawer, resize to 1280x800 (xl desktop RightPane) -> sheet unmounts
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "Open navigation menu" }).click();
      const openQueueBtn = page.getByRole("button", { name: /Open Queue & Lyrics/i });
      await openQueueBtn.waitFor({ state: "visible" });
      await openQueueBtn.click();
      const closeQueueBtn = page.getByRole("button", { name: "Close queue" });
      await closeQueueBtn.waitFor({ state: "visible" });

      await page.setViewportSize({ width: 1280, height: 800 });
      await closeQueueBtn.waitFor({ state: "hidden", timeout: 5000 });

      // (c) Mock window.viewport.segments at 1100x900 -> foldable_unfolded + dual-pane
      await page.setViewportSize({ width: 1100, height: 900 });
      await page.evaluate(() => {
        Object.defineProperty(window, "viewport", {
          configurable: true,
          value: {
            segments: [
              { left: 0, top: 0, width: 540, height: 900 },
              { left: 560, top: 0, width: 540, height: 900 },
            ],
          },
        });
        window.dispatchEvent(new Event("resize"));
      });

      await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>("[data-viewport-posture]");
        if (!el) return false;
        return (
          el.getAttribute("data-viewport-posture") === "foldable_unfolded" &&
          el.getAttribute("data-dual-pane") === "true"
        );
      }, undefined, { timeout: 5000 });

      monitor.assertNoErrors("T5-RESP-01");
    } finally {
      await harness.closeContext(ctx);
    }
  });

  it("T5-QUEUE-01: Clicking second copy of duplicate track activates queueIndex 2 instead of index 0 with zero React key errors", async () => {
    harness.mock.reset();
    const ctx = await harness.newIsolatedContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await ctx.newPage();
      const monitor = attachErrorMonitor(page);

      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness);
      await page.goto(`${harness.appBaseUrl}/library`, { waitUntil: "domcontentloaded" });

      const rows = page.locator('[data-testid="virtual-track-row"]');
      await rows.first().waitFor({ state: "visible" });

      // Play Track A cleanly (Wait: clicking Play in LibraryView loads the context list, so clear queue or play Track A + Track B + Track A via Clear Queue first)
      await page.getByRole("button", { name: "Clear Upcoming Queue" }).click();

      // Play Track A (index 0 in RightPane queue)
      await rows.nth(0).locator('button[aria-label^="More actions for"]').click();
      await page.getByRole("menuitem", { name: "Play Now" }).click();

      // Wait for queue to show, then clear upcoming so we can enqueue [A, B, A] cleanly
      await page.getByRole("button", { name: "Clear Upcoming Queue" }).click();

      // Add Track B to Queue
      await rows.nth(1).locator('button[aria-label^="More actions for"]').click();
      await page.getByRole("menuitem", { name: "Add to Queue" }).click();

      // Add Track A to Queue again (duplicate at queue index 2!)
      await rows.nth(0).locator('button[aria-label^="More actions for"]').click();
      await page.getByRole("menuitem", { name: "Add to Queue" }).click();

      const queueRows = page.locator('[data-testid="rightpane-queue-row"]');
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="rightpane-queue-row"]').length === 3,
        undefined,
        { timeout: 5000 }
      );

      // Click index 2 (second copy of Track A)
      await queueRows.nth(2).click();

      // Verify index 2 is highlighted active (text-violet-400) while index 0 is NOT
      await page.waitForFunction(() => {
        const qRows = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="rightpane-queue-row"]'));
        if (qRows.length < 3) return false;
        const row0Active = Boolean(qRows[0].querySelector(".text-violet-400"));
        const row2Active = Boolean(qRows[2].querySelector(".text-violet-400"));
        return !row0Active && row2Active;
      }, undefined, { timeout: 5000 });

      monitor.assertNoErrors("T5-QUEUE-01");
    } finally {
      await harness.closeContext(ctx);
    }
  });

  it("T5-CORS-01: Cross-origin stream without CORS headers triggers audioEngine fallback deck and advances currentTime > 0", async () => {
    harness.mock.reset();
    const ctx = await harness.newIsolatedContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await ctx.newPage();
      const monitor = attachErrorMonitor(page);
      // Chromium logs CORS blocked error on the first anonymous-deck attempt before fallback succeeds cleanly
      monitor.allowConsole(/CORS|Access-Control-Allow-Origin|Failed to load resource|NotSupportedError|AbortError/i);

      // Strip Access-Control-Allow-Origin on /rest/stream.view* responses so <audio crossOrigin="anonymous"> fails
      // and audioEngine recovers transparently via non-CORS fallbackDeck.
      let streamHits = 0;
      await page.route("**/rest/stream.view*", async (route) => {
        streamHits++;
        const res = await route.fetch();
        const body = await res.body();
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers())) {
          if (!k.toLowerCase().startsWith("access-control-")) {
            headers[k] = v;
          }
        }
        await route.fulfill({
          status: res.status(),
          headers,
          body,
        });
      });

      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness);
      await page.goto(`${harness.appBaseUrl}/library`, { waitUntil: "domcontentloaded" });

      const firstRow = page.locator('[data-testid="virtual-track-row"]').first();
      await firstRow.waitFor({ state: "visible" });
      await firstRow.locator('button[aria-label^="Play "]').click();

      // audioEngine's <audio> elements are off-DOM; verify live playback progress via PlayerBar Seek slider > 0 & Pause button
      await page.waitForFunction(() => {
        const seek = document.querySelector<HTMLInputElement>('footer input[aria-label="Seek"]');
        const pauseBtn = document.querySelector('footer button[aria-label="Pause"]');
        return Boolean(pauseBtn && seek && Number(seek.value) > 0);
      }, undefined, { timeout: 10_000 });
      assert.ok(streamHits >= 2, `Expected both blocked CORS fetch and fallback fetch (>=2), got ${streamHits}`);

      monitor.assertNoErrors("T5-CORS-01");
    } finally {
      await harness.closeContext(ctx);
    }
  });

  it("T5-JAM-01: Guest /jam/:code enters without leaking host credentials and preserves remembered session across Jam lifecycle", async () => {
    harness.mock.reset();
    // 1. Fresh guest context hitting /jam/EMIFY-GUEST: no admin creds in localStorage/sessionStorage
    const ctxGuest = await harness.newIsolatedContext({ viewport: { width: 390, height: 844 }, isMobile: true });
    try {
      const guestPage = await ctxGuest.newPage();
      const monitor = attachErrorMonitor(guestPage);

      await guestPage.goto(`${harness.appBaseUrl}/jam/EMIFY-GUEST`, { waitUntil: "domcontentloaded" });
      await guestPage.getByRole("heading", { name: "Emify Jam Guest" }).waitFor({ state: "visible" });

      const storageLeak = await guestPage.evaluate(() => ({
        remembered: localStorage.getItem("emify_remembered_session_v1"),
        session: sessionStorage.getItem("emify_session_v1"),
      }));
      assert.equal(storageLeak.remembered, null);
      assert.equal(storageLeak.session, null);

      monitor.assertNoErrors("T5-JAM-01 guest");
    } finally {
      await harness.closeContext(ctxGuest);
    }

    // 2. Host context with remember=true: start Synced Jam, navigate to /jam/... and End Jam -> remembered creds stay intact
    const ctxHost = await harness.newIsolatedContext({ viewport: { width: 1280, height: 800 } });
    try {
      const hostPage = await ctxHost.newPage();
      const monitor = attachErrorMonitor(hostPage);

      await hostPage.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(hostPage, harness, { companionUrl: harness.companionUrl, remember: true });

      const rememberedBefore = await hostPage.evaluate(() => localStorage.getItem("emify_remembered_session_v1"));
      assert.ok(rememberedBefore && rememberedBefore.includes("admin"), "Expected remembered host session before Jam");

      await hostPage.locator("aside").getByRole("button", { name: "Connect & Jam", exact: true }).click();
      await hostPage.getByRole("button", { name: /Start Synced Jam/i }).click();
      await hostPage.getByRole("button", { name: /End Jam/i }).waitFor({ state: "visible", timeout: 8000 });
      await hostPage.getByRole("button", { name: /End Jam/i }).click();

      const rememberedAfter = await hostPage.evaluate(() => localStorage.getItem("emify_remembered_session_v1"));
      assert.equal(rememberedAfter, rememberedBefore, "Ending Jam must preserve remembered host credentials");

      monitor.assertNoErrors("T5-JAM-01 host");
    } finally {
      await harness.closeContext(ctxHost);
    }
  });

  it("T5-SEC-01: Companion /api/v1/cast/* rejects unauthenticated callers with 401 and SW dynamic cache enforces entry cap", async () => {
    harness.mock.reset();

    // Part A: /api/v1/cast/* requires companion auth headers
    const unauthTargets = await fetch(`${harness.companionUrl}/api/v1/cast/targets`);
    assert.equal(unauthTargets.status, 401);

    const unauthScan = await fetch(`${harness.companionUrl}/api/v1/cast/scan`, { method: "POST" });
    assert.equal(unauthScan.status, 401);

    const unauthManual = await fetch(`${harness.companionUrl}/api/v1/cast/targets/manual`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ protocol: "dlna", host: "127.0.0.1", port: 8200 }),
    });
    assert.equal(unauthManual.status, 401);

    const unauthControl = await fetch(`${harness.companionUrl}/api/v1/cast/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId: "missing", action: "stop" }),
    });
    assert.equal(unauthControl.status, 401);

    const authTargets = await fetch(`${harness.companionUrl}/api/v1/cast/targets`, {
      headers: { "X-Emify-User": "admin", "X-Emify-Pass": "emify-pass" },
    });
    assert.equal(authTargets.status, 200);

    // Part B: Service Worker cache cap (MAX_CACHE_ENTRIES = 100) prevents unbounded dynamic cache growth
    const ctx = await harness.newIsolatedContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await ctx.newPage();
      const monitor = attachErrorMonitor(page);

      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(async () => {
        if (!("serviceWorker" in navigator)) return false;
        const reg = await navigator.serviceWorker.ready;
        return Boolean(reg.active && navigator.serviceWorker.controller);
      }, undefined, { timeout: 10_000 });

      const countAfterFlood = await page.evaluate(async () => {
        for (let i = 0; i < 115; i++) {
          await fetch(`/manifest.webmanifest?swcap=${i}`);
        }
        // Allow async cache eviction promises inside SW fetch handler to flush
        await new Promise((r) => setTimeout(r, 400));
        const cacheNames = await caches.keys();
        const shellCache = cacheNames.find((k) => k.startsWith("emify-shell-"));
        if (!shellCache) return -1;
        const cache = await caches.open(shellCache);
        return (await cache.keys()).length;
      });

      assert.ok(countAfterFlood > 0, `Expected populated SW cache, got ${countAfterFlood}`);
      assert.ok(countAfterFlood <= 100, `Expected SW cache <= 100 entries (cap), got ${countAfterFlood}`);

      monitor.assertNoErrors("T5-SEC-01");
    } finally {
      await harness.closeContext(ctx);
    }
  });
});
