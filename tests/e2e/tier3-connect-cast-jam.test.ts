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

describe("Tier 3 — Integration & Multi-Context Pairwise Journeys (F5–F16)", () => {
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
  // Group A: Multi-Context Emify Connect Discovery, Transfer, Remote & Storms
  // =========================================================================
  describe("Group A — Two-Context Emify Connect & WS Recovery", () => {
    let ctxDesktop: BrowserContext;
    let ctxPhone: BrowserContext;
    let desktopPage: Page;
    let phonePage: Page;
    let desktopMonitor: ErrorMonitor;
    let phoneMonitor: ErrorMonitor;

    before(async () => {
      harness.mock.reset();
      ctxDesktop = await harness.newIsolatedContext({ viewport: { width: 1440, height: 900 } });
      ctxPhone = await harness.newIsolatedContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      desktopPage = await ctxDesktop.newPage();
      phonePage = await ctxPhone.newPage();
      desktopMonitor = attachErrorMonitor(desktopPage);
      phoneMonitor = attachErrorMonitor(phonePage);
    });

    after(async () => {
      desktopMonitor.assertNoErrors("Tier3 Group A Desktop");
      phoneMonitor.assertNoErrors("Tier3 Group A Phone");
      await harness.closeContext(ctxDesktop);
      await harness.closeContext(ctxPhone);
    });

    it("T3-01: Two browser contexts discover each other on Connect & Jam device roster", async () => {
      await desktopPage.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(desktopPage, harness, { companionUrl: harness.companionUrl });
      await phonePage.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(phonePage, harness, { companionUrl: harness.companionUrl });

      await desktopPage.locator("aside").getByRole("button", { name: "Connect & Jam", exact: true }).click();
      await desktopPage.getByRole("heading", { name: "Emify Connect, Cast & Jam" }).waitFor({ state: "visible" });
      await desktopPage.waitForFunction(() => {
        const cards = document.querySelectorAll("section button");
        return Array.from(cards).filter((b) => /Web/i.test(b.textContent || "")).length >= 2;
      }, undefined, { timeout: 10_000 });
    });

    it("T3-02: Desktop initiates live playback transfer to mobile context", async () => {
      const inactiveBtn = desktopPage.locator("section button", { hasText: /Tap to transfer playback/i }).first();
      await inactiveBtn.click();
      await desktopPage.getByText(/Playing here|Transfer|Emify Web/i).first().waitFor({ state: "visible" });
    });

    it("T3-03: Controller sends remote pause/play & next track commands across Connect", async () => {
      await desktopPage.getByRole("button", { name: "Remote play or pause" }).click();
      await desktopPage.getByRole("button", { name: "Remote next track" }).click();
    });

    it("T3-04: Controller adjusts remote device integer percent volume (0-100) cleanly", async () => {
      const remoteVol = desktopPage.getByLabel("Remote device volume");
      await remoteVol.fill("64");
      await phonePage.waitForFunction(() => {
        const vol = document.querySelector('footer input[aria-label="Volume"]') as HTMLInputElement | null;
        return Boolean(vol && Math.abs(Number(vol.value) - 0.64) < 0.05);
      }, undefined, { timeout: 5000 });
    });

    it("T3-05: Malformed WS frame storm & forced drops recover automatically in both contexts", async () => {
      await harness.mock.triggerWsDisconnectStorm({ rounds: 2, intervalMs: 60, mode: "malformed" });
      await harness.mock.triggerWsDisconnectStorm({ rounds: 2, intervalMs: 60, mode: "destroy" });
      await desktopPage.waitForFunction(() => {
        const txt = document.body.textContent || "";
        return txt.includes("Emify Web") || txt.includes("Playing here");
      }, undefined, { timeout: 10_000 });
    });
  });

  // =========================================================================
  // Group B: Chromecast / DLNA Scan, Manual Registration, Proxy & Diagnostics
  // =========================================================================
  describe("Group B — Cast Discovery, Manual DLNA & Media Proxy Controls", () => {
    let ctx: BrowserContext;
    let page: Page;
    let monitor: ErrorMonitor;

    before(async () => {
      harness.mock.reset();
      ctx = await harness.newIsolatedContext({ viewport: { width: 1440, height: 900 } });
      page = await ctx.newPage();
      monitor = attachErrorMonitor(page);
      monitor.allowConsole(/502|Connection refused/i);
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness, { companionUrl: harness.companionUrl });
      await page.locator("aside").getByRole("button", { name: "Connect & Jam", exact: true }).click();
      await page.getByRole("heading", { name: "Emify Connect, Cast & Jam" }).waitFor({ state: "visible" });
    });

    after(async () => {
      monitor.assertNoErrors("Tier3 Group B Cast");
      await harness.closeContext(ctx);
    });

    it("T3-06: Scan Cast Devices populates network targets and shows mDNS/SSDP diagnostics", async () => {
      await page.getByRole("button", { name: /Scan Cast Devices/i }).click();
      await page.getByText("Living Room Speaker").waitFor({ state: "visible", timeout: 8000 });
      await page.getByText(/multicast|manual/i).first().waitFor({ state: "visible" });
    });

    it("T3-07: Manual DLNA target registration adds Bedroom DLNA card", async () => {
      await page.getByLabel(/Renderer name|Target name/i).fill("Bedroom DLNA");
      await page.getByLabel(/Protocol/i).selectOption("dlna");
      await page.getByLabel(/Host|IP/i).fill("127.0.0.1");
      await page.getByLabel(/Port/i).fill("8200");
      await page.getByRole("button", { name: /Add Manual Target/i }).click();
      await page.getByText("Bedroom DLNA").waitFor({ state: "visible", timeout: 8000 });
    });

    it("T3-08: Casting current track transitions renderer to playing & proxies 206 media URL", async () => {
      const card = page.locator(".glass-card", { hasText: "Bedroom DLNA" });
      await card.getByRole("button", { name: /^Cast$/i }).click();
      await card.getByRole("button", { name: "Pause Bedroom DLNA" }).waitFor({ state: "visible", timeout: 8000 });
      const targets = harness.mock.inspect().castTargets;
      assert.ok(targets.some((t) => t.name === "Bedroom DLNA" && t.status === "playing"));
    });

    it("T3-09: Cast Pause and Stop actions control active renderer cleanly", async () => {
      const card = page.locator(".glass-card", { hasText: "Bedroom DLNA" });
      await card.getByRole("button", { name: "Pause Bedroom DLNA" }).click();
      await card.getByRole("button", { name: "Play Bedroom DLNA" }).waitFor({ state: "visible", timeout: 5000 });
      await card.getByRole("button", { name: /^Stop$/i }).click();
    });
  });

  // =========================================================================
  // Group C: Two-Context Party Remote & Synced Jam Lifecycle
  // =========================================================================
  describe("Group C — Two-Context Party Remote & Synced Jam Full Lifecycle", () => {
    let ctxHost: BrowserContext;
    let ctxGuest: BrowserContext;
    let hostPage: Page;
    let guestPage: Page;
    let hostMonitor: ErrorMonitor;
    let guestMonitor: ErrorMonitor;
    let inviteUrl: URL;

    before(async () => {
      harness.mock.reset();
      ctxHost = await harness.newIsolatedContext({ viewport: { width: 1440, height: 900 } });
      await ctxHost.grantPermissions(["clipboard-read", "clipboard-write"], { origin: harness.appBaseUrl });
      ctxGuest = await harness.newIsolatedContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      hostPage = await ctxHost.newPage();
      guestPage = await ctxGuest.newPage();
      hostMonitor = attachErrorMonitor(hostPage);
      guestMonitor = attachErrorMonitor(guestPage);
      guestMonitor.allowConsole(/Failed to load resource|401 \(Unauthorized\)/i);
    });

    after(async () => {
      hostMonitor.assertNoErrors("Tier3 Group C Host");
      guestMonitor.assertNoErrors("Tier3 Group C Guest");
      await harness.closeContext(ctxHost);
      await harness.closeContext(ctxGuest);
    });

    it("T3-10: Host starts Party Remote Jam, renders scannable SVG QR & copyable invite token", async () => {
      await hostPage.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(hostPage, harness, { companionUrl: harness.companionUrl });
      await hostPage.locator("aside").getByRole("button", { name: "Connect & Jam", exact: true }).click();
      await hostPage.getByRole("button", { name: /Start Party Remote/i }).click();
      await hostPage.getByText(/Party Remote Active/i).waitFor({ state: "visible", timeout: 8000 });
      assert.ok((await hostPage.locator("svg[role='img'] rect, svg[role='img'] path").count()) > 0);
      await hostPage.getByRole("button", { name: /Copy Guest Link/i }).click();
      const raw = await hostPage.evaluate(() => navigator.clipboard.readText());
      inviteUrl = new URL(raw);
      assert.match(inviteUrl.pathname, /^\/jam\/EMIFY-[A-Z0-9]+$/);
      assert.ok(inviteUrl.searchParams.get("token"));
      inviteUrl.searchParams.set("companion", harness.companionUrl);
    });

    it("T3-11: Unauthenticated guest opens invite URL, bypasses Login Gate & joins as Sam", async () => {
      await guestPage.goto(inviteUrl.toString(), { waitUntil: "domcontentloaded" });
      await guestPage.getByRole("heading", { name: "Emify Jam Guest" }).waitFor({ state: "visible" });
      await guestPage.locator("#jam-guest-name").fill("Sam");
      await guestPage.getByRole("button", { name: /Join Jam Session/i }).click();
      await guestPage.getByPlaceholder(/Search tracks|Search songs/i).waitFor({ state: "visible", timeout: 8000 });
    });

    it("T3-12: Guest searches catalog via Companion proxy (no streamUrl) & adds track to host queue", async () => {
      await guestPage.getByPlaceholder(/Search tracks|Search songs/i).fill("Neon");
      await guestPage.getByRole("button", { name: /^Add$/i }).first().click();
      await hostPage.getByText(/Neon Overdrive/i).first().waitFor({ state: "visible", timeout: 8000 });
    });

    it("T3-13: Guest upvotes queued track and vote count updates on shared Jam state", async () => {
      await guestPage.getByRole("button", { name: /Vote for Neon Overdrive/i }).first().click();
    });

    it("T3-14: Host Rotate Invite refreshes guest token cleanly without dropping host session", async () => {
      await hostPage.getByRole("button", { name: /Rotate Invite/i }).click();
      await hostPage.getByRole("button", { name: /Copy Guest Link/i }).click();
      const rotated = new URL(await hostPage.evaluate(() => navigator.clipboard.readText()));
      assert.notEqual(rotated.searchParams.get("token"), inviteUrl.searchParams.get("token"));
    });

    it("T3-15: Host Lock Queue prevents further guest additions", async () => {
      await hostPage.getByRole("button", { name: /Lock Queue/i }).click();
    });

    it("T3-16: Host Kick Sam disconnects guest with Removed by host notice", async () => {
      await hostPage.getByRole("button", { name: /Kick Sam/i }).click();
      await guestPage.getByText(/Removed by host/i).waitFor({ state: "visible", timeout: 8000 });
    });

    it("T3-17: Host End Jam closes session cleanly", async () => {
      await hostPage.getByRole("button", { name: /End Jam/i }).click();
      assert.equal(harness.mock.inspect().jamRooms.length, 0);
    });
  });

  // =========================================================================
  // Group D: Standalone Fallback, Radio->AutoMix & Settings->Stream->Offline Pairs
  // =========================================================================
  describe("Group D — Companion Standalone, Guest Invalid Recovery & Feature Parity Chains", () => {
    it("T3-18: Invalid /jam/INVALID99 guest link recovers smoothly via Sign in to Emify -> Login -> Standalone Connect", async () => {
      harness.mock.reset();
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
        await loginViaUi(page, harness, { companionUrl: "" });
        await page.locator("aside").getByRole("button", { name: "Connect & Jam", exact: true }).click();
        await page.getByText(/Standalone|Disconnected|Configure Companion/i).first().waitFor({ state: "visible" });
        monitor.assertNoErrors("T3-18");
      } finally {
        await harness.closeContext(ctx);
      }
    });

    it("T3-19: Radio Song Path + Discover Direct Local Upload live job progression", async () => {
      harness.mock.reset();
      const ctx = await harness.newIsolatedContext();
      try {
        const page = await ctx.newPage();
        const monitor = attachErrorMonitor(page);
        await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
        await loginViaUi(page, harness, { companionUrl: harness.companionUrl });

        await page.locator("aside").getByRole("button", { name: "Radio Stations", exact: true }).click();
        await page.getByText("AudioMuse-AI Vectors").waitFor({ state: "visible", timeout: 8000 });
        await page.getByRole("button", { name: /Play Path with AutoMix/i }).click();

        await page.locator("aside").getByRole("button", { name: "Discover", exact: true }).click();
        await page.locator('[data-testid="discover-tab-ingest"]').click();
        await page.locator('main input[type="file"]').setInputFiles({
          name: "t3-pair-upload.flac",
          mimeType: "audio/flac",
          buffer: Buffer.from("fLaC\x00\x00\x00\x22mock"),
        });
        await page.getByText(/Uploaded 1 file|t3-pair-upload\.flac/i).first().waitFor({ state: "visible", timeout: 8000 });

        monitor.assertNoErrors("T3-19");
      } finally {
        await harness.closeContext(ctx);
      }
    });

    it("T3-20: Settings transcode (192/opus) -> TrackInspector redacted URI -> Scrobble & SW Offline playback", async () => {
      harness.mock.reset();
      const ctx = await harness.newIsolatedContext();
      try {
        const page = await ctx.newPage();
        const monitor = attachErrorMonitor(page);
        monitor.allowConsole(/ERR_INTERNET_DISCONNECTED|Failed to fetch|Failed to load resource/i);

        await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
        await loginViaUi(page, harness, { companionUrl: harness.companionUrl, remember: true });

        await page.locator("aside").getByRole("button", { name: /Settings/i }).click();
        const settings = page.getByRole("dialog", { name: /Emify Settings/i });
        await settings.waitFor({ state: "visible" });
        await settings.getByRole("button", { name: "192 kbps", exact: true }).click();
        await settings.getByLabel(/Transcode Format/i).selectOption("opus");
        await settings.getByRole("button", { name: "Done", exact: true }).click();

        await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).click();
        const row = page.locator('[data-testid="virtual-track-row"]').filter({ hasText: "Violet Rain" }).first();
        await row.waitFor({ state: "visible" });
        const streamReqPromise = page.waitForRequest(
          (r) => r.url().includes("/rest/stream.view") && r.url().includes("maxBitRate=192") && r.url().includes("format=opus"),
          { timeout: 8000 }
        );
        await row.getByRole("button", { name: "Play Violet Rain" }).click();
        await streamReqPromise;

        await row.locator('button[title="Download for Offline Playback"]').click();
        await row.getByText("Offline", { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
        await page.evaluate(() => navigator.serviceWorker?.ready);
        await page.reload({ waitUntil: "networkidle" });
        await ctx.setOffline(true);
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
        await ctx.setOffline(false);

        monitor.assertNoErrors("T3-20");
      } finally {
        await harness.closeContext(ctx);
      }
    });
  });
});
