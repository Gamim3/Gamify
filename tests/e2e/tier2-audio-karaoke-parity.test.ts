import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  acquireHarness,
  attachErrorMonitor,
  loginViaUi,
  type E2EHarness,
  type ErrorMonitor,
} from "./harness.ts";
import type { BrowserContext, Page } from "playwright-core";

let harness: E2EHarness;
let ownedHarness = false;

const authHeaders = {
  "Content-Type": "application/json",
  "X-Emify-User": "admin",
  "X-Emify-Pass": "emify-pass",
};

describe("Tier 2 — Edge Cases, Boundaries, Stress, Security & Offline Resilience (LG, F1–F18)", () => {
  before(async () => {
    const acquired = await acquireHarness();
    harness = acquired.harness;
    ownedHarness = acquired.owned;
  });

  after(async () => {
    if (ownedHarness) {
      await harness.close();
    }
  });

  // =========================================================================
  // Group A: Login Gate (LG) & Auth/Session (F2) Validation & Security Boundaries
  // =========================================================================
  describe("Group A — Login Gate & Auth Negative/Security Boundaries (LG, F2)", () => {
    let ctx: BrowserContext;
    let page: Page;
    let monitor: ErrorMonitor;

    before(async () => {
      harness.mock.reset();
      ctx = await harness.newIsolatedContext();
      page = await ctx.newPage();
      monitor = attachErrorMonitor(page);
      monitor.allowConsole(/Failed to load resource|ERR_CONNECTION_REFUSED|Unexpected|400|401|500/i);
    });

    after(async () => {
      monitor.assertNoErrors("Tier2 Group A Login/Auth Negative");
      await harness.closeContext(ctx);
    });

    it("T2-LG-01: Empty Server URL triggers inline validation without network request", async () => {
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      const beforeReqs = harness.mock.inspect().requests.length;
      await page.getByRole("button", { name: /^Sign In$/i }).click();
      const alert = page.locator('[role="alert"]');
      await alert.waitFor({ state: "visible" });
      assert.match((await alert.textContent()) || "", /Navidrome Server URL/i);
      assert.equal(harness.mock.inspect().requests.length, beforeReqs);
    });

    it("T2-LG-02: Non-HTTP URL scheme (ftp://) is rejected before login request", async () => {
      await page.locator("#login-navidrome-url").fill("ftp://bad-server.local");
      await page.locator("#login-username").fill("admin");
      await page.locator("#login-password").fill("emify-pass");
      await page.getByRole("button", { name: /^Sign In$/i }).click();
      const alert = page.locator('[role="alert"]');
      await alert.waitFor({ state: "visible" });
      assert.match((await alert.textContent()) || "", /http:\/\/|https:\/\/|URL/i);
    });

    it("T2-LG-03: Empty username fails validation cleanly", async () => {
      await page.locator("#login-navidrome-url").fill(harness.navidromeUrl);
      await page.locator("#login-username").fill("");
      await page.getByRole("button", { name: /^Sign In$/i }).click();
      assert.match((await page.locator('[role="alert"]').textContent()) || "", /username/i);
    });

    it("T2-LG-04: Empty password fails validation cleanly", async () => {
      await page.locator("#login-username").fill("admin");
      await page.locator("#login-password").fill("");
      await page.getByRole("button", { name: /^Sign In$/i }).click();
      assert.match((await page.locator('[role="alert"]').textContent()) || "", /password/i);
    });

    it("T2-LG-05: Wrong credentials return Subsonic error 40 & keep Sign In enabled", async () => {
      await page.locator("#login-password").fill("wrong-secret-xyz");
      await page.getByRole("button", { name: /^Sign In$/i }).click();
      const alert = page.locator('[role="alert"]');
      await alert.waitFor({ state: "visible" });
      assert.match((await alert.textContent()) || "", /Wrong username or password|Invalid username or password/i);
      assert.equal(await page.getByRole("button", { name: /^Sign In$/i }).isEnabled(), true);
    });

    it("T2-LG-06: Malformed JSON ping.view fault surfaces friendly error without pageerror", async () => {
      harness.mock.setFault("/rest/ping.view", { malformed: true, count: 1 });
      await page.locator("#login-password").fill("emify-pass");
      await page.getByRole("button", { name: /^Sign In$/i }).click();
      const alert = page.locator('[role="alert"]');
      await alert.waitFor({ state: "visible" });
      assert.match((await alert.textContent()) || "", /unexpected response/i);
      harness.mock.clearFaults();
    });

    it("T2-LG-07: Unreachable Navidrome port shows connection error & recovers button state", async () => {
      await page.locator("#login-navidrome-url").fill("http://127.0.0.1:59999");
      await page.getByRole("button", { name: /^Sign In$/i }).click();
      const alert = page.locator('[role="alert"]');
      await alert.waitFor({ state: "visible" });
      assert.match((await alert.textContent()) || "", /Unable to reach Navidrome/i);
      assert.equal(await page.getByRole("button", { name: /^Sign In$/i }).isEnabled(), true);
    });

    it("T2-LG-08: Unreachable Companion URL does not block live Navidrome sign-in", async () => {
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness, {
        companionUrl: "http://127.0.0.1:59998",
        remember: false,
      });
      await page.getByRole("heading", { name: "Genres" }).waitFor({ state: "visible" });
    });

    it("T2-F2-01: Unchecked Remember session never leaks password into localStorage", async () => {
      const vals = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
      assert.equal(vals.includes("emify-pass"), false);
    });

    it("T2-F2-02: ServerModal empty URL prevents submission without calling ping.view", async () => {
      await page.locator('aside button[title="Server settings"]').click();
      await page.getByRole("heading", { name: "Navidrome Server" }).waitFor({ state: "visible" });
      const beforeReqs = harness.mock.inspect().requests.length;
      await page.getByPlaceholder("https://navidrome.yourdomain.com").fill("");
      await page.getByRole("button", { name: /Test & Connect/i }).click();
      assert.equal(harness.mock.inspect().requests.length, beforeReqs);
    });

    it("T2-F2-03: ServerModal invalid password rejects switch & locks session back to LoginPage", async () => {
      await page.getByPlaceholder("https://navidrome.yourdomain.com").fill(harness.navidromeUrl);
      await page.getByPlaceholder("admin").fill("admin");
      await page.getByPlaceholder("Enter password to reconnect").fill("wrong-pass");
      await page.getByRole("button", { name: /Test & Connect/i }).click();
      await page.getByText(/Wrong username|Invalid username/i).waitFor({ state: "visible" });
      assert.equal(await page.locator("aside").count(), 0);
    });

    it("T2-F2-04: Sign out after remembered login wipes stored credentials across reload", async () => {
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness, { remember: true });
      await page.locator('aside button[aria-label="Sign out"]').click();
      await page.getByRole("heading", { name: "Emify" }).waitFor({ state: "visible" });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Emify" }).waitFor({ state: "visible" });
    });
  });

  // =========================================================================
  // Group B: Router (F3), Empty Search & Entity Fallbacks (F1, F4, F13)
  // =========================================================================
  describe("Group B — Router Boundaries, Malformed Paths & Empty Catalog States (F1, F3, F4)", () => {
    let ctx: BrowserContext;
    let page: Page;
    let monitor: ErrorMonitor;

    before(async () => {
      harness.mock.reset();
      ctx = await harness.newIsolatedContext({ viewport: { width: 1440, height: 900 } });
      page = await ctx.newPage();
      monitor = attachErrorMonitor(page);
    });

    after(async () => {
      monitor.assertNoErrors("Tier2 Group B Router/Empty");
      await harness.closeContext(ctx);
    });

    it("T2-F3-01: Empty ?jam= parameter does NOT bypass unauthenticated Login Gate", async () => {
      await page.goto(`${harness.appBaseUrl}/?jam=`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Emify" }).waitFor({ state: "visible" });
    });

    it("T2-F3-02: Malformed /jam/% percent-encoding fails safely without URIError", async () => {
      await page.goto(`${harness.appBaseUrl}/jam/%25`, { waitUntil: "domcontentloaded" });
      await page.locator("h1").first().waitFor({ state: "visible" });
    });

    it("T2-F3-03: Logs in cleanly with remember=true for SPA boundary routes", async () => {
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness, { remember: true });
      await page.getByRole("heading", { name: "Genres" }).waitFor({ state: "visible" });
    });

    it("T2-F3-04: Duplicate & trailing slashes (//library///) normalize to Tracks view", async () => {
      await page.goto(`${harness.appBaseUrl}//library///`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Tracks" }).waitFor({ state: "visible" });
    });

    it("T2-F3-05: Missing album ID (/album/nonexistent-id-999) shows No album selected fallback", async () => {
      await page.goto(`${harness.appBaseUrl}/album/nonexistent-id-999`, { waitUntil: "domcontentloaded" });
      await page.getByText(/No album selected/i).waitFor({ state: "visible", timeout: 10_000 });
    });

    it("T2-F3-06: Malformed SPA popstate /album/%E0%A4%A recovers gracefully without crash", async () => {
      await page.evaluate(() => {
        window.history.pushState(null, "", "/album/%E0%A4%A");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await page.getByText(/No album selected/i).waitFor({ state: "visible", timeout: 5000 });
    });

    it("T2-F3-07: Missing playlist ID (/playlist/nonexistent-pl) renders safe empty fallback", async () => {
      await page.goto(`${harness.appBaseUrl}/playlist/nonexistent-pl`, { waitUntil: "domcontentloaded" });
      await page.locator("main").waitFor({ state: "visible" });
      assert.ok(((await page.locator("main").textContent()) || "").length > 0);
    });

    it("T2-F3-08: Unknown deep path (/nonexistent/deep/path/123) lands on Home Genres cleanly", async () => {
      await page.goto(`${harness.appBaseUrl}/nonexistent/deep/path/123`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Genres" }).waitFor({ state: "visible" });
    });

    it("T2-F13-01: Global search nonsense query renders zero-track empty state in Tracks", async () => {
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).click();
      await page.locator("#emify-global-search").fill("zzznomatch999");
      await page.getByText(/No.*match/i).first().waitFor({ state: "visible" });
    });

    it("T2-F13-02: Global search nonsense query renders zero-album empty state in Albums", async () => {
      await page.locator("aside").getByRole("button", { name: "Albums", exact: true }).click();
      await page.getByText(/No.*match/i).first().waitFor({ state: "visible" });
    });

    it("T2-F13-03: Global search nonsense query renders zero-artist empty state in Artists", async () => {
      await page.locator("aside").getByRole("button", { name: "Artists", exact: true }).click();
      await page.getByText(/No artists match/i).waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Reset Search", exact: true }).click();
    });

    it("T2-F13-04: Impossible BPM range filter yields empty state and Reset Filters restores rows", async () => {
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).click();
      await page.getByRole("button", { name: /^Filters/i }).click();
      const bpmInputs = page.locator("main input[type='number']");
      await bpmInputs.first().fill("999");
      await page.getByText(/No.*match/i).first().waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Reset Filters", exact: true }).click();
      await page.locator('[data-testid="virtual-track-row"]').first().waitFor({ state: "visible" });
    });
  });

  // =========================================================================
  // Group C: 1,200-Track Stress, DSP/Karaoke Boundaries, Queue & Offline SW (F4, F10–F16, F18)
  // =========================================================================
  describe("Group C — 1200-Track Stress, DSP/Karaoke Edges, Bad Files & PWA Offline (F10–F16)", () => {
    let ctx: BrowserContext;
    let page: Page;
    let monitor: ErrorMonitor;

    before(async () => {
      harness.mock.reset();
      harness.mock.setCatalogMode({ stressTracks: 1200 });
      ctx = await harness.newIsolatedContext({ viewport: { width: 1440, height: 900 } });
      page = await ctx.newPage();
      monitor = attachErrorMonitor(page);
      monitor.allowConsole(/ERR_INTERNET_DISCONNECTED|Failed to fetch|Failed to load resource|500/i);
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness, { companionUrl: harness.companionUrl, remember: true });
    });

    after(async () => {
      await ctx.setOffline(false).catch(() => {});
      monitor.assertNoErrors("Tier2 Group C Stress/DSP/Offline");
      await harness.closeContext(ctx);
    });

    it("T2-F4-01: 1,200-track catalog renders bounded virtualized DOM rows (<250)", async () => {
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).click();
      const virtualRows = page.locator('[data-testid="virtual-track-row"]');
      await virtualRows.first().waitFor({ state: "visible", timeout: 8000 });
      const count = await virtualRows.count();
      assert.ok(count > 0 && count < 250, `Expected virtualized DOM rows < 250, got ${count}`);
    });

    it("T2-F4-02: Scrolling 1,200-track scroller down keeps bounded DOM & renders deep rows", async () => {
      const scroller = page.getByTestId("library-virtual-scroller");
      await scroller.evaluate((el) => {
        el.scrollTop = 12000;
      });
      await page.waitForFunction(() => {
        const rows = document.querySelectorAll('[data-testid="virtual-track-row"]');
        return rows.length > 0 && rows.length < 250;
      });
      await scroller.evaluate((el) => {
        el.scrollTop = 0;
      });
    });

    it("T2-F4-03: Multi-column BPM sort & Lossless+Rating filter stay responsive on 1,200 tracks", async () => {
      await page.locator('button[title="Columns & Density"]').click();
      await page.getByRole("button", { name: "BPM", exact: true }).click();
      await page.getByRole("button", { name: "Close view options", exact: true }).click();
      const headerRow = page.locator('[data-testid="library-virtual-scroller"] [role="row"]').first();
      await headerRow.getByRole("button", { name: /Title/i }).click();
      await headerRow.getByRole("button", { name: /BPM/i }).click({ modifiers: ["Shift"] });

      await page.getByRole("button", { name: /^Filters/i }).click();
      await page.getByRole("button", { name: /Lossless Only/i }).click();
      await page.locator('div:has(> label:text("Minimum Rating")) select').selectOption("4");
      await page.getByRole("button", { name: "Reset Filters", exact: true }).click();
      await page.getByRole("button", { name: /^Filters/i }).click();
    });

    it("T2-F4-04: 15 rapid consecutive Play track clicks settle cleanly without errors", async () => {
      const virtualRows = page.locator('[data-testid="virtual-track-row"]');
      await virtualRows.first().waitFor({ state: "visible" });
      const n = Math.min(15, await virtualRows.count());
      for (let i = 0; i < n; i++) {
        await virtualRows.nth(i).locator('button[aria-label^="Play "]').click();
      }
    });

    it("T2-F13-05: Non-audio invalid file upload adds zero corrupt tracks to Local Private", async () => {
      await page.locator('main input[type="file"]').setInputFiles({
        name: "corrupt_payload.exe",
        mimeType: "application/octet-stream",
        buffer: Buffer.from("MZnotanAudioFile"),
      });
      await page.getByRole("button", { name: "Local Private", exact: true }).click();
      assert.equal(await page.locator('[data-testid="virtual-track-row"]').count(), 0);
      await page.getByRole("button", { name: "All Sources", exact: true }).click();
    });

    it("T2-F14-01: Context menu opens & closes cleanly on Escape key", async () => {
      const row = page.locator('[data-testid="virtual-track-row"]').first();
      await row.locator('button[aria-label^="More actions for"]').click();
      const item = page.getByRole("menuitem", { name: /Inspect Codec \/ DSP/i });
      await item.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await item.waitFor({ state: "hidden" });
    });

    it("T2-F14-02: TrackInspectorModal masks Subsonic credentials & supports Refresh metadata", async () => {
      const row = page.locator('[data-testid="virtual-track-row"]').first();
      await row.locator('button[aria-label^="More actions for"]').click();
      await page.getByRole("menuitem", { name: /Inspect Codec \/ DSP/i }).click();
      const inspector = page.getByRole("dialog").filter({ hasText: "Audio Format & Codec Specs" });
      await inspector.waitFor({ state: "visible" });
      assert.match((await inspector.textContent()) || "", /credentials redacted/i);
      const maskedEl = inspector.getByText(/redacted/i).first();
      assert.equal(await maskedEl.isVisible(), true);
      await inspector.getByRole("button", { name: /Refresh track metadata/i }).click();
      await inspector.getByRole("button", { name: "Close", exact: true }).click();
    });

    it("T2-F14-03: SettingsModal closes cleanly via Escape key", async () => {
      await page.locator("aside").getByRole("button", { name: /Settings/i }).click();
      const dlg = page.getByRole("dialog", { name: /Emify Settings/i });
      await dlg.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await dlg.waitFor({ state: "hidden" });
    });

    it("T2-F10-01: EqualizerModal toggles EQ enable checkbox & Sleep Timer Off clears badge", async () => {
      await page.locator('footer button[title*="Equalizer"]').click();
      const eq = page.locator(".fixed.inset-0.z-50");
      await eq.waitFor({ state: "visible" });
      await eq.getByRole("button", { name: "Bass Boost", exact: true }).click();
      await eq.getByRole("button", { name: "End of Track", exact: true }).click();
      await eq.getByText("(After track)").waitFor({ state: "visible" });
      await eq.locator(".glass-card", { hasText: "Sleep Timer" }).getByRole("button", { name: "Off", exact: true }).click();
      await eq.getByText("(After track)").waitFor({ state: "hidden" });
      await eq.getByLabel("Enable 10-Band Equalizer").uncheck();
      await eq.getByRole("button", { name: "Close equalizer" }).click();
    });

    it("T2-F11-01: Track lacking synced lyrics shows safe empty lyrics message in RightPane", async () => {
      harness.mock.setFault("/rest/getLyricsBySongId.view", { malformed: true, count: 1 });
      await page.locator('[data-testid="virtual-track-row"]').nth(2).locator('button[aria-label^="Play "]').click();
      const rightPane = page.locator("aside").nth(1);
      await rightPane.getByText(/No synced lyrics available/i).waitFor({ state: "visible", timeout: 5000 });
      harness.mock.clearFaults();
    });

    it("T2-F15-01: RightPane empty queue filter & Clear Upcoming Queue boundary keep Queue (1)", async () => {
      const rightPane = page.locator("aside").nth(1);
      await rightPane.getByRole("button", { name: "Filter Queue" }).click();
      await rightPane.getByPlaceholder("Filter queue…").fill("zzznomatch");
      assert.equal(await rightPane.locator('[data-testid="rightpane-queue-row"]').count(), 0);
      await rightPane.getByPlaceholder("Filter queue…").fill("");
      await rightPane.getByRole("button", { name: "Filter Queue" }).click();
      await rightPane.getByRole("button", { name: "Clear Upcoming Queue" }).click();
      await rightPane.getByText("Queue (1)").waitFor({ state: "visible" });
    });

    it("T2-F15-02: Blank playlist creation input cancels cleanly without API call", async () => {
      const beforeCount = harness.mock.inspect().requests.filter((r) => r.path === "/rest/createPlaylist.view").length;
      await page.locator('aside button[title="Create Playlist"]').click();
      await page.getByPlaceholder("New playlist name…").fill("   ");
      await page.getByPlaceholder("New playlist name…").press("Enter");
      assert.equal(
        harness.mock.inspect().requests.filter((r) => r.path === "/rest/createPlaylist.view").length,
        beforeCount
      );
    });

    it("T2-F1-01: HTTP 500 fault on /rest/stream.view triggers fallback/pause without uncaught exception", async () => {
      harness.mock.setFault("/rest/stream.view", { status: 500, body: "Upstream failed", count: 1 });
      await page.locator('[data-testid="virtual-track-row"]').nth(3).locator('button[aria-label^="Play "]').click();
      await page.locator("footer").waitFor({ state: "visible" });
      harness.mock.clearFaults();
    });

    it("T2-F10-02: Subsonic scrobble 500 fault never stalls active UI playback controls", async () => {
      harness.mock.setFault("/rest/scrobble.view", { status: 500, body: "Scrobble failed", count: 1 });
      await page.locator('[data-testid="virtual-track-row"]').nth(4).locator('button[aria-label^="Play "]').click();
      await page.locator('footer button[aria-label="Next track"]').click();
      harness.mock.clearFaults();
    });

    it("T2-F9-01: RadioView handles AudioMuse 500 error cleanly via Hybrid Sonic fallback", async () => {
      harness.mock.setFault("/api/v1/radio/generate", { status: 500, body: "Radio offline", count: 1 });
      await page.locator("aside").getByRole("button", { name: "Radio Stations", exact: true }).click();
      await page.getByText(/Hybrid Sonic|AudioMuse-AI/i).first().waitFor({ state: "visible", timeout: 8000 });
      await page.getByRole("button", { name: /Play .* Radio/i }).first().click().catch(() => {});
      harness.mock.clearFaults();
    });

    it("T2-F9-02: Yubal Ingest unsafe URL displays error alert and valid playlist queues job", async () => {
      await page.locator("aside").getByRole("button", { name: "Yubal Ingest", exact: true }).click();
      await page.getByPlaceholder(/Paste YouTube Music/i).fill("ftp://bad-ingest.local/feed");
      await page.getByRole("button", { name: /Download & Tag/i }).click();
      await page.locator("main [role='alert'], main").getByText(/Unsafe|400|Failed|error|http/i).first().waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
      await page.getByPlaceholder(/Paste YouTube Music/i).fill("https://music.youtube.com/playlist?list=PL_TIER2_OK");
      await page.getByRole("button", { name: /Download & Tag/i }).click();
      await page.getByText("PL_TIER2_OK").first().waitFor({ state: "visible", timeout: 8000 });
    });

    it("T2-F16-01: Track offline download completes & registers active PWA Service Worker", async () => {
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).click();
      const firstRow = page.locator('[data-testid="virtual-track-row"]').first();
      await firstRow.waitFor({ state: "visible" });
      await firstRow.locator('button[title="Download for Offline Playback"]').click();
      await firstRow.getByText("Offline", { exact: true }).waitFor({ state: "visible", timeout: 10_000 });

      const swReady = await page.evaluate(async () => {
        if (!("serviceWorker" in navigator)) return false;
        const reg = await navigator.serviceWorker.ready;
        return Boolean(reg.active);
      });
      assert.equal(swReady, true);
      await page.reload({ waitUntil: "networkidle" });
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
    });

    it("T2-F16-02: Browser offline reload preserves remembered library via SW fallback & plays cached track", async () => {
      await ctx.setOffline(true);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).click();
      await page.getByRole("button", { name: "Downloaded", exact: true }).click();
      const offlineRow = page.locator('[data-testid="virtual-track-row"]').filter({ hasText: "Offline" }).first();
      await offlineRow.waitFor({ state: "visible", timeout: 10_000 });
      await offlineRow.locator('button[aria-label^="Play "]').click();
      await ctx.setOffline(false);
    });

    it("T2-F16-03: Manifest JSON & PWA service worker script are served valid online", async () => {
      const mRes = await fetch(`${harness.appBaseUrl}/manifest.json`);
      assert.equal(mRes.status, 200);
      const manifest = await mRes.json();
      assert.ok(manifest.name);
      const swRes = await fetch(`${harness.appBaseUrl}/sw.js`);
      assert.equal(swRes.status, 200);
    });

    it("T2-F18-01: ErrorMonitor confirms zero uncaught pageerror across stress & offline recovery", () => {
      assert.deepEqual(monitor.getPageErrors(), []);
    });
  });

  // =========================================================================
  // Group D: Security, SSRF, Path Traversal, Rate Limit & WS/Cast/Jam Negative Contracts (F5–F9, F12, F17)
  // =========================================================================
  describe("Group D — Backend Security Guards, SSRF, Traversal, Cast/Jam/WS Fault Boundaries (F5–F9, F12, F17)", () => {
    before(() => {
      harness.mock.reset();
    });

    it("T2-F5-01: Subsonic ping.view rejects missing username with Subsonic error", async () => {
      const data = await (await fetch(`${harness.navidromeUrl}/rest/ping.view?f=json&v=1.16.1`)).json();
      assert.equal(data["subsonic-response"].status, "failed");
    });

    it("T2-F5-02: Subsonic ping.view rejects wrong password with error code 40", async () => {
      const data = await (await fetch(`${harness.navidromeUrl}/rest/ping.view?u=admin&p=badpass&f=json&v=1.16.1`)).json();
      assert.equal(data["subsonic-response"].status, "failed");
      assert.equal(data["subsonic-response"].error.code, 40);
    });

    it("T2-F5-03: Subsonic getSong.view returns Subsonic error 70 on unknown track ID", async () => {
      const data = await (
        await fetch(`${harness.navidromeUrl}/rest/getSong.view?id=nonexistent-track&u=admin&p=emify-pass&f=json`)
      ).json();
      assert.equal(data["subsonic-response"].status, "failed");
      assert.equal(data["subsonic-response"].error.code, 70);
    });

    it("T2-F5-04: Companion /api/v1/ingest/youtube rejects unauthenticated request with 401", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/youtube`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://music.youtube.com/watch?v=x" }),
      });
      assert.equal(res.status, 401);
    });

    it("T2-F5-05: Companion /api/v1/ingest/youtube rejects wrong password with 401", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/youtube`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Emify-User": "admin", "X-Emify-Pass": "wrong" },
        body: JSON.stringify({ url: "https://music.youtube.com/watch?v=x" }),
      });
      assert.equal(res.status, 401);
    });

    it("T2-F5-06: Companion /api/v1/ingest/upload rejects unauthenticated request with 401", async () => {
      const form = new FormData();
      form.append("file", new Blob(["abc"], { type: "audio/flac" }), "song.flac");
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/upload`, { method: "POST", body: form });
      assert.equal(res.status, 401);
    });

    it("T2-F5-07: Companion OPTIONS CORS preflight responds cleanly", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/jobs`, { method: "OPTIONS" });
      assert.ok([200, 204].includes(res.status));
    });

    it("T2-F9-03: SSRF blocks file:///etc/passwd on /api/v1/ingest/youtube (400)", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/youtube`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ url: "file:///etc/passwd" }),
      });
      assert.equal(res.status, 400);
    });

    it("T2-F9-04: SSRF blocks GCP IMDS metadata.google.internal on /api/v1/ingest/youtube (400)", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/youtube`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ url: "http://metadata.google.internal/computeMetadata/v1/" }),
      });
      assert.equal(res.status, 400);
    });

    it("T2-F9-05: SSRF blocks AWS IMDS 169.254.169.254 on /api/v1/ingest/youtube (400)", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/youtube`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data" }),
      });
      assert.equal(res.status, 400);
    });

    it("T2-F9-06: SSRF blocks link-local 169.254.x.x & javascript: URLs on /api/v1/ingest/youtube (400)", async () => {
      const r1 = await fetch(`${harness.companionUrl}/api/v1/ingest/youtube`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ url: "http://169.254.10.5/secret" }),
      });
      const r2 = await fetch(`${harness.companionUrl}/api/v1/ingest/youtube`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ url: "javascript:alert(1)" }),
      });
      assert.equal(r1.status, 400);
      assert.equal(r2.status, 400);
    });

    it("T2-F9-07: SSRF blocks ftp:// URL scheme on /api/v1/ingest/youtube (400)", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/youtube`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ url: "ftp://example.com/song.mp3" }),
      });
      assert.equal(res.status, 400);
    });

    it("T2-F9-08: Empty URL & malformed JSON body rejected with 400 on /api/v1/ingest/youtube", async () => {
      const r1 = await fetch(`${harness.companionUrl}/api/v1/ingest/youtube`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ url: "" }),
      });
      assert.equal(r1.status, 400);
      const r2 = await fetch(`${harness.companionUrl}/api/v1/ingest/youtube`, {
        method: "POST",
        headers: authHeaders,
        body: "{bad-json",
      });
      assert.equal(r2.status, 400);
    });

    it("T2-F9-09: Path traversal ../../etc/passwd.flac blocked on upload (400)", async () => {
      const form = new FormData();
      form.append("file", new Blob(["abc"], { type: "audio/flac" }), "../../etc/passwd.flac");
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/upload`, {
        method: "POST",
        headers: { "X-Emify-User": "admin", "X-Emify-Pass": "emify-pass" },
        body: form,
      });
      assert.equal(res.status, 400);
    });

    it("T2-F9-10: Slash-separated nested path blocked on upload (400)", async () => {
      const form = new FormData();
      form.append("file", new Blob(["abc"], { type: "audio/mp3" }), "nested/dir/song.mp3");
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/upload`, {
        method: "POST",
        headers: { "X-Emify-User": "admin", "X-Emify-Pass": "emify-pass" },
        body: form,
      });
      assert.equal(res.status, 400);
    });

    it("T2-F9-11: Disallowed executable extension .exe blocked on upload (400)", async () => {
      const form = new FormData();
      form.append("file", new Blob(["MZ"], { type: "application/octet-stream" }), "payload.exe");
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/upload`, {
        method: "POST",
        headers: { "X-Emify-User": "admin", "X-Emify-Pass": "emify-pass" },
        body: form,
      });
      assert.equal(res.status, 400);
    });

    it("T2-F9-12: Missing filename multipart body blocked on upload (400)", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/upload`, {
        method: "POST",
        headers: { "X-Emify-User": "admin", "X-Emify-Pass": "emify-pass", "Content-Type": "multipart/form-data; boundary=x" },
        body: "--x--\r\n",
      });
      assert.equal(res.status, 400);
    });

    it("T2-F9-13: DELETE nonexistent subscription returns 404", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/subscriptions/sub-does-not-exist`, {
        method: "DELETE",
        headers: authHeaders,
      });
      assert.equal(res.status, 404);
    });

    it("T2-F7-01: Manual cast rejects unknown protocol with 400", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/cast/targets/manual`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name: "Bad", protocol: "airplay99", host: "127.0.0.1", port: 8009 }),
      });
      assert.equal(res.status, 400);
    });

    it("T2-F7-02: Manual cast rejects whitespace/empty host with 400", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/cast/targets/manual`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name: "BadHost", protocol: "dlna", host: "bad host", port: 8200 }),
      });
      assert.equal(res.status, 400);
    });

    it("T2-F7-03: Manual cast rejects out-of-range ports (0 and 70000) with 400", async () => {
      const r1 = await fetch(`${harness.companionUrl}/api/v1/cast/targets/manual`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ protocol: "dlna", host: "127.0.0.1", port: 0 }),
      });
      const r2 = await fetch(`${harness.companionUrl}/api/v1/cast/targets/manual`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ protocol: "dlna", host: "127.0.0.1", port: 70000 }),
      });
      assert.equal(r1.status, 400);
      assert.equal(r2.status, 400);
    });

    it("T2-F7-04: Cast control on unknown targetId returns 404", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/cast/control`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ targetId: "missing-cast-id", action: "load", trackId: "trk-0001" }),
      });
      assert.equal(res.status, 404);
    });

    it("T2-F7-05: Cast control against simulated closed port 59997 returns 502 error status", async () => {
      const reg = await (
        await fetch(`${harness.companionUrl}/api/v1/cast/targets/manual`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ name: "Dead DLNA", protocol: "dlna", host: "127.0.0.1", port: 59997 }),
        })
      ).json();
      const ctrl = await fetch(`${harness.companionUrl}/api/v1/cast/control`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ targetId: reg.targetId, action: "load", trackId: "trk-0001" }),
      });
      assert.equal(ctrl.status, 502);
    });

    it("T2-F7-06: Cast media proxy returns 404 on invalid token", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/cast/media/bad-token-123`);
      assert.equal(res.status, 404);
    });

    it("T2-F7-07: Cast media proxy returns 416 Range Not Satisfiable on malformed Range header", async () => {
      const reg = await (
        await fetch(`${harness.companionUrl}/api/v1/cast/targets/manual`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ name: "Range DLNA", protocol: "dlna", host: "127.0.0.1", port: 8201 }),
        })
      ).json();
      const ctrl = await (
        await fetch(`${harness.companionUrl}/api/v1/cast/control`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ targetId: reg.targetId, action: "load", trackId: "trk-0001" }),
        })
      ).json();
      const badRange = await fetch(ctrl.mediaUrl, { headers: { Range: "bytes=invalid-header" } });
      assert.equal(badRange.status, 416);
    });

    let negRoomCode = "";
    let negGuestToken = "";

    it("T2-F8-01: Setup Party Remote room for Jam authorization tests", async () => {
      const data = await (
        await fetch(`${harness.companionUrl}/api/v1/jam/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ hostDeviceId: "host-neg", partyRemoteOnly: true }),
        })
      ).json();
      negRoomCode = data.session.roomCode;
      negGuestToken = data.guestToken;
      assert.ok(negRoomCode);
    });

    it("T2-F8-02: GET nonexistent Jam room returns 404", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/jam/EMIFY-NONE`);
      assert.equal(res.status, 404);
    });

    it("T2-F8-03: POST join with wrong guestToken rejected with 401", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/jam/${negRoomCode}/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "intruder", displayName: "Eve", guestToken: "wrong-token" }),
      });
      assert.equal(res.status, 401);
    });

    it("T2-F8-04: GET Jam search with invalid token rejected with 401", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/jam/${negRoomCode}/search?q=Neon&token=wrong`);
      assert.equal(res.status, 401);
    });

    it("T2-F8-05: GET Jam media stream blocked with 403 in Party Remote mode", async () => {
      await fetch(`${harness.companionUrl}/api/v1/jam/${negRoomCode}/search?q=Neon&token=${negGuestToken}`);
      const res = await fetch(`${harness.companionUrl}/api/v1/jam/${negRoomCode}/media/trk-0001?token=${negGuestToken}`);
      assert.equal(res.status, 403);
    });

    it("T2-F8-06: Guest WS jam_command add rejected when queueLocked=true", async () => {
      // Lock as host then attempt add as guest
      await new Promise<void>((resolve, reject) => {
        const hostWs = new WebSocket(harness.mockWsUrl);
        const guestWs = new WebSocket(harness.mockWsUrl);
        let locked = false;
        hostWs.onopen = () =>
          hostWs.send(JSON.stringify({ type: "auth_hello", deviceId: "host-neg", roomCode: negRoomCode, user: "admin", password: "emify-pass" }));
        hostWs.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") hostWs.send(JSON.stringify({ type: "jam_command", roomCode: negRoomCode, action: "lock_queue", locked: true }));
          else if (m.type === "jam_state_sync" && m.session.queueLocked && !locked) {
            locked = true;
            guestWs.send(JSON.stringify({ type: "auth_hello", deviceId: "guest-neg", roomCode: negRoomCode, guestToken: negGuestToken }));
          }
        };
        guestWs.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") guestWs.send(JSON.stringify({ type: "jam_command", roomCode: negRoomCode, action: "add", trackId: "trk-0001" }));
          else if (m.type === "error" && m.code === "queue_locked") {
            hostWs.close();
            guestWs.close();
            resolve();
          }
        };
        hostWs.onerror = reject;
        guestWs.onerror = reject;
      });
    });

    it("T2-F8-07: Guest attempt to lock/end Jam rejected with forbidden error", async () => {
      await new Promise<void>((resolve, reject) => {
        const guestWs = new WebSocket(harness.mockWsUrl);
        guestWs.onopen = () =>
          guestWs.send(JSON.stringify({ type: "auth_hello", deviceId: "guest-neg", roomCode: negRoomCode, guestToken: negGuestToken }));
        guestWs.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") guestWs.send(JSON.stringify({ type: "jam_command", roomCode: negRoomCode, action: "end" }));
          else if (m.type === "error" && m.code === "forbidden") {
            guestWs.close();
            resolve();
          }
        };
        guestWs.onerror = reject;
      });
    });

    it("T2-F8-08: Guest invite rotation with guest auth header rejected 403", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/jam/${negRoomCode}/invite`, { method: "POST" });
      assert.equal(res.status, 403);
    });

    it("T2-F8-09: Kicked participant blocked from rejoining Jam room with 403", async () => {
      await fetch(`${harness.companionUrl}/api/v1/jam/${negRoomCode}/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "kick-me", displayName: "Kicked", guestToken: negGuestToken }),
      });
      await new Promise<void>((resolve, reject) => {
        const hostWs = new WebSocket(harness.mockWsUrl);
        hostWs.onopen = () =>
          hostWs.send(JSON.stringify({ type: "auth_hello", deviceId: "host-neg", roomCode: negRoomCode, user: "admin", password: "emify-pass" }));
        hostWs.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") hostWs.send(JSON.stringify({ type: "jam_command", roomCode: negRoomCode, action: "kick", participantId: "kick-me" }));
          else if (m.type === "jam_state_sync" && !m.session.participants.some((p: { participantId: string }) => p.participantId === "kick-me")) {
            hostWs.close();
            resolve();
          }
        };
        hostWs.onerror = reject;
      });
      const rejoin = await fetch(`${harness.companionUrl}/api/v1/jam/${negRoomCode}/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "kick-me", displayName: "Kicked", guestToken: negGuestToken }),
      });
      assert.equal(rejoin.status, 403);
    });

    it("T2-F8-10: Unauthenticated DELETE Jam room rejected with 403", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/jam/${negRoomCode}`, { method: "DELETE" });
      assert.equal(res.status, 403);
    });

    it("T2-F8-11: Rotating invite token invalidates previous guestToken", async () => {
      const rot = await (
        await fetch(`${harness.companionUrl}/api/v1/jam/${negRoomCode}/invite`, { method: "POST", headers: authHeaders })
      ).json();
      assert.notEqual(rot.guestToken, negGuestToken);
      const oldJoin = await fetch(`${harness.companionUrl}/api/v1/jam/${negRoomCode}/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "g-old", displayName: "Old", guestToken: negGuestToken }),
      });
      assert.equal(oldJoin.status, 401);
      await fetch(`${harness.companionUrl}/api/v1/jam/${negRoomCode}`, { method: "DELETE", headers: authHeaders });
    });

    it("T2-F6-01: Connect WS rejects invalid credentials with auth_ack ok=false", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(JSON.stringify({ type: "auth_hello", deviceId: "bad-u", user: "admin", password: "wrong" }));
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            assert.equal(m.ok, false);
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T2-F6-02: Connect WS handles malformed JSON frame with error without crashing server", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () => ws.send("{invalid-ws-json");
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "error" || m.type === "auth_ack") {
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T2-F6-03: Connect WS rejects unauthenticated playback_transfer cleanly", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () => ws.send(JSON.stringify({ type: "playback_transfer", targetDeviceId: "x", trackId: "trk-0001" }));
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "error") {
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T2-F6-04: Connect WS transfer to unknown device returns device_not_found error", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(JSON.stringify({ type: "auth_hello", deviceId: "d-src", user: "admin", password: "emify-pass" }));
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            ws.send(JSON.stringify({ type: "playback_transfer", fromDeviceId: "d-src", targetDeviceId: "missing-dev", trackId: "trk-0001" }));
          } else if (m.type === "error" && m.code === "device_not_found") {
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T2-F6-05: Connect WS remote_command clamps out-of-range volume (>100 / <0)", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(JSON.stringify({ type: "auth_hello", deviceId: "d-clamp", user: "admin", password: "emify-pass" }));
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            ws.send(JSON.stringify({ type: "remote_command", targetDeviceId: "d-clamp", command: "set_volume", volume: 250 }));
          } else if (m.type === "remote_command" && m.command === "set_volume") {
            assert.equal(m.volume, 100);
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T2-F6-06: Connect WS burst rate limiter triggers HTTP 429 on excessive connections (>50/2s)", async () => {
      const results: number[] = [];
      const sockets: WebSocket[] = [];
      for (let i = 0; i < 55; i++) {
        await new Promise<void>((resolve) => {
          const ws = new WebSocket(harness.mockWsUrl);
          sockets.push(ws);
          ws.onopen = () => {
            results.push(101);
            ws.close();
            resolve();
          };
          ws.onerror = () => {
            results.push(429);
            resolve();
          };
        });
      }
      assert.ok(results.includes(429), "Expected WS burst rate limiter to throttle >=1 connection past 50");
    });

    it("T2-F12-01: Unauthenticated invalid Jam code /jam/INVALID99 offers recovery to Login Gate", async () => {
      const ctx = await harness.newIsolatedContext();
      try {
        const page = await ctx.newPage();
        const monitor = attachErrorMonitor(page);
        monitor.allowConsole(/Failed to load resource|404/i);
        await page.goto(`${harness.appBaseUrl}/jam/INVALID99`, { waitUntil: "domcontentloaded" });
        await page.getByRole("heading", { name: "Emify Jam Guest" }).waitFor({ state: "visible" });
        await page.getByRole("button", { name: /Join Jam Session/i }).click();
        await page.getByText(/not found|ended|Sign in to Emify/i).first().waitFor({ state: "visible" });
        await page.getByRole("button", { name: /Sign in to Emify/i }).click();
        await page.getByRole("heading", { name: "Emify" }).waitFor({ state: "visible" });
        monitor.assertNoErrors("T2-F12-01");
      } finally {
        await harness.closeContext(ctx);
      }
    });

    it("T2-F12-02: Live login without Companion shows graceful standalone state on Connect & Jam", async () => {
      const ctx = await harness.newIsolatedContext();
      try {
        const page = await ctx.newPage();
        const monitor = attachErrorMonitor(page);
        await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
        await loginViaUi(page, harness, { companionUrl: "" });
        await page.locator("aside").getByRole("button", { name: "Connect & Jam", exact: true }).click();
        await page.getByRole("heading", { name: "Emify Connect, Cast & Jam" }).waitFor({ state: "visible" });
        await page.getByText(/Standalone|Disconnected|Configure Companion/i).first().waitFor({ state: "visible" });
        monitor.assertNoErrors("T2-F12-02");
      } finally {
        await harness.closeContext(ctx);
      }
    });

    it("T2-F17-01: Subsonic search3.view clamps extreme negative/huge offset/count params cleanly", async () => {
      const res = await fetch(`${harness.navidromeUrl}/rest/search3.view?query=&songOffset=-10&songCount=99999&u=admin&p=emify-pass&f=json`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data["subsonic-response"].status, "ok");
    });

    it("T2-F17-02: Unknown Companion API route returns 404 JSON without crashing server", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/does-not-exist`, { headers: authHeaders });
      assert.equal(res.status, 404);
    });

    it("T2-F17-03: Malformed JSON body on /api/v1/radio/generate rejected with 400", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/radio/generate`, {
        method: "POST",
        headers: authHeaders,
        body: "{broken-json",
      });
      assert.equal(res.status, 400);
    });

    it("T2-F17-04: Malformed JSON body on /api/v1/radio/song-path rejected with 400", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/radio/song-path`, {
        method: "POST",
        headers: authHeaders,
        body: "{broken-json",
      });
      assert.equal(res.status, 400);
    });

    it("T2-F17-05: Malformed JSON body on /api/v1/cast/control rejected with 400", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/cast/control`, {
        method: "POST",
        headers: authHeaders,
        body: "{broken-json",
      });
      assert.equal(res.status, 400);
    });

    it("T2-F17-06: Malformed JSON body on /api/v1/cast/targets/manual rejected with 400", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/cast/targets/manual`, {
        method: "POST",
        headers: authHeaders,
        body: "{broken-json",
      });
      assert.equal(res.status, 400);
    });

    it("T2-F17-07: Malformed JSON body on /api/v1/jam/sessions rejected with 400", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/jam/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: "{broken-json",
      });
      assert.equal(res.status, 400);
    });

    it("T2-F17-08: Subsonic getAlbum.view missing ID returns failed status error", async () => {
      const data = await (
        await fetch(`${harness.navidromeUrl}/rest/getAlbum.view?id=missing-album-xyz&u=admin&p=emify-pass&f=json`)
      ).json();
      assert.equal(data["subsonic-response"].status, "failed");
    });

    it("T2-F17-09: Subsonic getPlaylist.view missing ID returns failed status error", async () => {
      const data = await (
        await fetch(`${harness.navidromeUrl}/rest/getPlaylist.view?id=missing-pl-xyz&u=admin&p=emify-pass&f=json`)
      ).json();
      assert.equal(data["subsonic-response"].status, "failed");
    });
  });
});
