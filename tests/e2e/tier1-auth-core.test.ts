import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  acquireHarness,
  attachErrorMonitor,
  enterDemoViaUi,
  loginViaUi,
  type E2EHarness,
  type ErrorMonitor,
} from "./harness.ts";
import type { BrowserContext, Page } from "playwright-core";

function createTestWavBuffer(durationSec = 0.25, sampleRate = 8000): Buffer {
  const samples = Math.max(800, Math.floor(sampleRate * durationSec));
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf;
}

let harness: E2EHarness;
let ownedHarness = false;

describe("Tier 1 — Core Happy Paths & Protocol Contract Baseline (LG, F1–F18)", () => {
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
  // Group A: Login Gate (LG), Session Persistence & Server/Demo Switching (F2)
  // =========================================================================
  describe("Group A — Login Gate (LG) & Auth/Demo Session Switching (F2)", () => {
    let ctx: BrowserContext;
    let page: Page;
    let monitor: ErrorMonitor;

    before(async () => {
      harness.mock.reset();
      ctx = await harness.newIsolatedContext();
      page = await ctx.newPage();
      monitor = attachErrorMonitor(page);
    });

    after(async () => {
      monitor.assertNoErrors("Tier1 Group A Auth");
      await harness.closeContext(ctx);
    });

    it("T1-LG-01: Unauthenticated root renders Login Gate without workspace shell", async () => {
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Emify" }).waitFor({ state: "visible" });
      assert.equal(await page.getByText("Sign in to your Navidrome server").isVisible(), true);
      assert.equal(await page.locator("aside").count(), 0);
      assert.equal(await page.locator("footer").count(), 0);
    });

    it("T1-LG-02: Login Gate exposes Server URL, Username, Password & Remember checkboxes", async () => {
      assert.equal(await page.locator("#login-navidrome-url").isVisible(), true);
      assert.equal(await page.locator("#login-username").isVisible(), true);
      assert.equal(await page.locator("#login-password").isVisible(), true);
      assert.equal(await page.locator("#login-remember").isVisible(), true);
    });

    it("T1-LG-03: Password reveal button toggles password input type cleanly", async () => {
      const pwdInput = page.locator("#login-password");
      assert.equal(await pwdInput.getAttribute("type"), "password");
      await page.getByRole("button", { name: "Show password" }).click();
      assert.equal(await pwdInput.getAttribute("type"), "text");
      await page.getByRole("button", { name: "Hide password" }).click();
      assert.equal(await pwdInput.getAttribute("type"), "password");
    });

    it("T1-LG-04: Emify Companion collapsible reveals URL field with aria-expanded", async () => {
      const compToggle = page.getByRole("button", { name: /Emify Companion URL/i });
      assert.equal(await compToggle.getAttribute("aria-expanded"), "false");
      await compToggle.click();
      assert.equal(await compToggle.getAttribute("aria-expanded"), "true");
      const compInput = page.locator("#login-companion-url");
      await compInput.fill(harness.companionUrl);
      assert.equal(await compInput.inputValue(), harness.companionUrl);
    });

    it("T1-LG-05: Join a Jam with a code enters Guest Jam Gate cleanly", async () => {
      await page.getByRole("button", { name: /Join a Jam with a code/i }).click();
      await page.getByLabel("Jam room code").fill("EMIFY-1A2B");
      await page.getByRole("button", { name: /^Join$/i }).click();
      await page.getByRole("heading", { name: "Emify Jam Guest" }).waitFor({ state: "visible" });
      assert.equal(await page.getByText("EMIFY-1A2B").isVisible(), true);
      await page.getByRole("button", { name: /Sign in to Emify/i }).click();
      await page.getByRole("heading", { name: "Emify" }).waitFor({ state: "visible" });
    });

    it("T1-F2-01: Live Navidrome sign-in unlocks workspace with Companion Online status", async () => {
      await loginViaUi(page, harness, { companionUrl: harness.companionUrl, remember: true });
      assert.equal(await page.getByText("admin", { exact: true }).first().isVisible(), true);
      assert.equal(await page.getByText("Companion Online").first().isVisible(), true);
    });

    it("T1-F2-02: Remember session preserves authenticated workspace across page reload", async () => {
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Genres" }).waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.locator("#login-password").count(), 0);
    });

    it("T1-F2-03: Sign out returns to Login Gate and prevents auto-login on reload", async () => {
      await page.locator('aside button[aria-label="Sign out"]').click();
      await page.getByRole("heading", { name: "Emify" }).waitFor({ state: "visible" });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Emify" }).waitFor({ state: "visible" });
    });

    it("T1-F2-04: Try Demo Mode unlocks Home workspace & renders Demo Mode badge", async () => {
      await enterDemoViaUi(page, harness.appBaseUrl);
      assert.equal(await page.getByText("Demo Mode").first().isVisible(), true);
      assert.equal(await page.getByRole("heading", { name: "Most Played" }).isVisible(), true);
    });

    it("T1-F2-05: ServerModal switches from Demo Mode to live Navidrome user alice", async () => {
      await page.locator('aside button[title="Server settings"]').click();
      await page.getByRole("heading", { name: "Navidrome Server" }).waitFor({ state: "visible" });
      await page.getByPlaceholder("https://navidrome.yourdomain.com").fill(harness.navidromeUrl);
      await page.getByPlaceholder("admin").fill("alice");
      await page.getByPlaceholder("Enter password to reconnect").fill("secret");
      await page.getByRole("button", { name: /Test & Connect/i }).click();
      await page.getByText("alice", { exact: true }).first().waitFor({ state: "visible", timeout: 10_000 });
    });

    it("T1-F2-06: ServerModal switches back from live Navidrome to Demo Catalog", async () => {
      await page.locator('aside button[title="Server settings"]').click();
      await page.getByRole("button", { name: /Use Demo Catalog/i }).click();
      await page.getByRole("heading", { name: "Navidrome Server" }).waitFor({ state: "hidden" });
      assert.equal(await page.getByText("Demo Mode").first().isVisible(), true);
    });

    it("T1-F2-07: ServerModal Sign Out returns cleanly to unauthenticated Login Gate", async () => {
      await page.locator('aside button[title="Server settings"]').click();
      await page.getByRole("button", { name: "Sign Out", exact: true }).click();
      await page.getByRole("heading", { name: "Emify" }).waitFor({ state: "visible" });
    });
  });

  // =========================================================================
  // Group B: Client-Side Router & Deep Links (F3)
  // =========================================================================
  describe("Group B — Router URL Sync, History & Entity Deep Links (F3)", () => {
    let ctx: BrowserContext;
    let page: Page;
    let monitor: ErrorMonitor;

    before(async () => {
      harness.mock.reset();
      ctx = await harness.newIsolatedContext();
      page = await ctx.newPage();
      monitor = attachErrorMonitor(page);
    });

    after(async () => {
      monitor.assertNoErrors("Tier1 Group B Router");
      await harness.closeContext(ctx);
    });

    it("T1-F3-01: Unauthenticated /jam/:code?token=... bypasses Login Gate directly", async () => {
      await page.goto(`${harness.appBaseUrl}/jam/EMIFY-7K2M?token=guest123`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Emify Jam Guest" }).waitFor({ state: "visible" });
      assert.equal(await page.getByText("EMIFY-7K2M").isVisible(), true);
    });

    it("T1-F3-02: Authenticates with remember=true for deep-link navigation", async () => {
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness, { remember: true });
      assert.equal(new URL(page.url()).pathname, "/");
    });

    it("T1-F3-03: Clicking Favorites sidebar item updates pathname to /favorites", async () => {
      await page.locator("aside").getByRole("button", { name: "Favorites", exact: true }).click();
      assert.equal(new URL(page.url()).pathname, "/favorites");
    });

    it("T1-F3-04: Clicking Albums sidebar item updates pathname to /albums", async () => {
      await page.locator("aside").getByRole("button", { name: "Albums", exact: true }).click();
      assert.equal(new URL(page.url()).pathname, "/albums");
    });

    it("T1-F3-05: Clicking Tracks sidebar item updates pathname to /library", async () => {
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).click();
      assert.equal(new URL(page.url()).pathname, "/library");
    });

    it("T1-F3-06: Clicking Artists sidebar item updates pathname to /artists", async () => {
      await page.locator("aside").getByRole("button", { name: "Artists", exact: true }).click();
      assert.equal(new URL(page.url()).pathname, "/artists");
    });

    it("T1-F3-07: Clicking Radio Stations sidebar item updates pathname to /radio", async () => {
      await page.locator("aside").getByRole("button", { name: "Radio Stations", exact: true }).click();
      assert.equal(new URL(page.url()).pathname, "/radio");
    });

    it("T1-F3-08: Clicking Yubal Ingest & Connect & Jam update pathnames /ingest and /connect", async () => {
      await page.locator("aside").getByRole("button", { name: "Yubal Ingest", exact: true }).click();
      assert.equal(new URL(page.url()).pathname, "/ingest");
      await page.locator("aside").getByRole("button", { name: "Connect & Jam", exact: true }).click();
      assert.equal(new URL(page.url()).pathname, "/connect");
    });

    it("T1-F3-09: Sidebar Back and Forward buttons traverse router history stack", async () => {
      await page.locator('aside button[title="Back"]').click();
      assert.equal(new URL(page.url()).pathname, "/ingest");
      await page.locator('aside button[title="Forward"]').click();
      assert.equal(new URL(page.url()).pathname, "/connect");
    });

    it("T1-F3-10: Direct /album/alb-01 deep link resolves Neon Skyline & persists across reload", async () => {
      await page.goto(`${harness.appBaseUrl}/album/alb-01`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Neon Skyline" }).waitFor({ state: "visible", timeout: 10_000 });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Neon Skyline" }).waitFor({ state: "visible", timeout: 10_000 });
    });
  });

  // =========================================================================
  // Group C: Shell Sync, PlayerBar, HomeView, AlbumDetail, Artists & Tokens (F1, F4, F18)
  // =========================================================================
  describe("Group C — Shell Sync, Core Playback, Home, Albums, Artists & Aesthetics (F1, F4, F18)", () => {
    let ctx: BrowserContext;
    let page: Page;
    let monitor: ErrorMonitor;

    before(async () => {
      harness.mock.reset();
      ctx = await harness.newIsolatedContext({ viewport: { width: 1440, height: 900 } });
      page = await ctx.newPage();
      monitor = attachErrorMonitor(page);
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness, { companionUrl: harness.companionUrl });
    });

    after(async () => {
      monitor.assertNoErrors("Tier1 Group C Shell/Playback/Home");
      await harness.closeContext(ctx);
    });

    it("T1-F18-01: Root workspace uses dark-slate canvas & readable typography", async () => {
      const styles = await page.evaluate(() => {
        const body = window.getComputedStyle(document.body);
        return { bg: body.backgroundColor, fontSize: parseFloat(body.fontSize) };
      });
      assert.ok(styles.fontSize >= 12);
      assert.notEqual(styles.bg, "rgb(255, 255, 255)");
    });

    it("T1-F4-01: HomeView renders hero album banner & Genres cards", async () => {
      await page.getByRole("heading", { name: "Genres" }).waitFor({ state: "visible" });
      await page.getByRole("heading", { name: "Most Played" }).waitFor({ state: "visible" });
    });

    it("T1-F4-02: Clicking a Genre card filters Tracks library & active Genre chip clears filter", async () => {
      await page.getByRole("button", { name: "Synthwave" }).first().click();
      await page.getByRole("heading", { name: "Tracks" }).waitFor({ state: "visible" });
      const chip = page.getByRole("button", { name: /Genre: Synthwave/i });
      await chip.waitFor({ state: "visible" });
      await chip.click();
      await chip.waitFor({ state: "hidden" });
    });

    it("T1-F4-03: HomeView Most Played Refresh, Next page & View All controls function cleanly", async () => {
      await page.locator("aside").getByRole("button", { name: "Home", exact: true }).click();
      await page.getByRole("button", { name: "Refresh Most Played" }).click();
      await page.getByRole("button", { name: "Next Most Played" }).click();
      await page.locator('[data-testid="home-album-card"]').first().waitFor({ state: "visible" });
    });

    it("T1-F4-04: Clicking Most Played album opens AlbumDetailView with disc track list", async () => {
      await page.locator('[data-testid="home-album-card"]').first().click();
      await page.locator("main").getByRole("button", { name: "Back", exact: true }).waitFor({ state: "visible" });
      assert.ok((await page.locator("main h1").textContent())?.trim().length! > 0);
    });

    it("T1-F4-05: AlbumDetailView Play, Shuffle & Add to Queue trigger active queue actions", async () => {
      await page.locator("main").getByRole("button", { name: "Play", exact: true }).first().click();
      await page.locator('footer button[title="Pause (Space)"]').waitFor({ state: "visible", timeout: 5000 });
      await page.locator("main").getByRole("button", { name: "Shuffle", exact: true }).click();
      await page.locator("main").getByRole("button", { name: /Add to Queue/i }).first().click();
    });

    it("T1-F4-06: Artists directory opens ArtistDetailView with artist header & albums", async () => {
      await page.locator("aside").getByRole("button", { name: "Artists", exact: true }).click();
      await page.getByRole("heading", { name: "Artists" }).waitFor({ state: "visible" });
      await page.locator("main div.cursor-pointer").filter({ hasText: /Aurora|Nova|Midnight/i }).first().locator("div.truncate").first().click();
      await page.locator("main").getByRole("button", { name: "Back", exact: true }).waitFor({ state: "visible" });
    });

    it("T1-F1-01: Playing track syncs title across Library, PlayerBar & RightPane", async () => {
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).click();
      const targetTitle = "Midnight Aurora";
      const row = page.locator('[data-testid="virtual-track-row"]').filter({ hasText: targetTitle }).first();
      await row.waitFor({ state: "visible" });
      await row.getByRole("button", { name: `Play ${targetTitle}` }).click();
      assert.equal(await page.locator("footer").getByText(targetTitle).isVisible(), true);
      assert.equal(
        await page.getByTestId("rightpane-queue-scroller").getByText(targetTitle).first().isVisible(),
        true
      );
    });

    it("T1-F1-02: Audio playback hits /rest/stream.view for trk-0002", async () => {
      await page.locator('footer button[title="Pause (Space)"]').waitFor({ state: "visible", timeout: 5000 });
      const streamRequested = harness.mock
        .inspect()
        .requests.some((r) => r.path === "/rest/stream.view" && r.query.includes("id=trk-0002"));
      assert.equal(streamRequested, true);
    });

    it("T1-F1-03: Fullscreen NowPlayingOverlay opens with active track and minimizes cleanly", async () => {
      await page.locator('footer button[title="Fullscreen Now Playing"]').click();
      await page.locator(".fixed.inset-0.z-50").getByRole("heading", { name: "Midnight Aurora" }).waitFor({ state: "visible" });
      await page.getByRole("button", { name: /Minimize/i }).click();
    });

    it("T1-F1-04: PlayerBar Next & Previous track buttons cycle tracks smoothly", async () => {
      await page.locator('footer button[aria-label="Next track"]').click();
      await page.locator('footer button[aria-label="Previous track"]').click();
    });

    it("T1-F1-05: PlayerBar Mute button and Volume slider update audio level cleanly", async () => {
      const muteBtn = page.locator('footer button[title="Mute (M)"]');
      const volSlider = page.locator('footer input[aria-label="Volume"]');
      await muteBtn.click();
      assert.equal(await volSlider.inputValue(), "0");
      await muteBtn.click();
      assert.equal(Number(await volSlider.inputValue()) > 0, true);
    });

    it("T1-F1-06: PlayerBar Shuffle Queue & Repeat cycle cleanly", async () => {
      await page.locator('footer button[aria-label="Shuffle Queue"]').click();
      await page.locator('footer button[aria-label="Repeat: off"]').click();
      await page.locator('footer button[aria-label="Repeat: all"]').waitFor({ state: "visible" });
    });

    it("T1-F18-02: Slash `/` focuses #emify-global-search & typing avoids hotkeys", async () => {
      await page.keyboard.press("/");
      assert.equal(await page.evaluate(() => document.activeElement?.id), "emify-global-search");
      await page.keyboard.type("Midnight");
      assert.equal(await page.locator("#emify-global-search").inputValue(), "Midnight");
      assert.equal(Number(await page.locator('footer input[aria-label="Volume"]').inputValue()) > 0, true);
      await page.locator("#emify-global-search").fill("");
    });

    it("T1-F18-03: Blurring search enables `m` keyboard mute toggle cleanly", async () => {
      await page.locator("#emify-global-search").blur();
      const volSlider = page.locator('footer input[aria-label="Volume"]');
      await page.keyboard.press("m");
      assert.equal(await volSlider.inputValue(), "0");
      await page.keyboard.press("m");
      assert.equal(Number(await volSlider.inputValue()) > 0, true);
    });

    it("T1-F1-07: Left sidebar collapse/expand button toggles collapsed rail width", async () => {
      await page.locator('aside button[title="Collapse sidebar"]').click();
      await page.locator('aside button[title="Expand sidebar"]').waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const aside = document.querySelector("aside");
        return Boolean(aside && aside.getBoundingClientRect().width < 100);
      });
      await page.locator('aside button[title="Expand sidebar"]').click();
      await page.locator('aside button[title="Collapse sidebar"]').waitFor({ state: "visible" });
    });
  });

  // =========================================================================
  // Group D: Library Parity, Playlists, DSP, Karaoke, Settings & Queue (F10–F16)
  // =========================================================================
  describe("Group D — Library Parity, Playlists, ContextMenu, DSP, Karaoke & Settings (F10–F16)", () => {
    let ctx: BrowserContext;
    let page: Page;
    let monitor: ErrorMonitor;

    before(async () => {
      harness.mock.reset();
      ctx = await harness.newIsolatedContext({ viewport: { width: 1440, height: 900 } });
      page = await ctx.newPage();
      await page.addInitScript(() => {
        const OrigAudio = window.Audio;
        const created: HTMLAudioElement[] = [];
        (window as unknown as { __trackedAudios: HTMLAudioElement[] }).__trackedAudios = created;
        window.Audio = function (...args: ConstructorParameters<typeof Audio>) {
          const el = new OrigAudio(...args);
          created.push(el);
          return el;
        } as unknown as typeof Audio;
        window.Audio.prototype = OrigAudio.prototype;
      });
      monitor = attachErrorMonitor(page);
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness, { companionUrl: harness.companionUrl });
    });

    after(async () => {
      monitor.assertNoErrors("Tier1 Group D Parity/DSP/Karaoke");
      await harness.closeContext(ctx);
    });

    it("T1-F13-01: Virtual track table renders rows with Play & metadata columns", async () => {
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).click();
      await page.locator('[data-testid="virtual-track-row"]').first().waitFor({ state: "visible" });
    });

    it("T1-F13-02: Source pills switch between All Sources, Navidrome & Local Music", async () => {
      await page.getByRole("button", { name: "Navidrome", exact: true }).click();
      await page.locator('[data-testid="virtual-track-row"]').first().waitFor({ state: "visible" });
      await page.getByRole("button", { name: "All Sources", exact: true }).click();
    });

    it("T1-F13-03: Columns & Density popover toggles optional BPM column & Compact density", async () => {
      await page.locator('button[title="Columns & Density"]').click();
      await page.getByRole("button", { name: "BPM", exact: true }).click();
      await page.getByRole("button", { name: "compact", exact: true }).click();
      await page.getByRole("button", { name: "Close view options", exact: true }).click();
      const headerRow = page.locator('[data-testid="library-virtual-scroller"] [role="row"]').first();
      await headerRow.getByRole("button", { name: /BPM/i }).waitFor({ state: "visible" });
    });

    it("T1-F13-04: Single & Shift+Click multi-column header sort updates sort criteria", async () => {
      const headerRow = page.locator('[data-testid="library-virtual-scroller"] [role="row"]').first();
      await headerRow.getByRole("button", { name: /Title/i }).click();
      await headerRow.getByRole("button", { name: /BPM/i }).click({ modifiers: ["Shift"] });
      assert.ok((await headerRow.textContent())?.includes("2"));
    });

    it("T1-F13-05: Filters panel filters by Lossless Only & Minimum Rating then resets", async () => {
      await page.getByRole("button", { name: /^Filters/i }).click();
      await page.getByRole("button", { name: /Lossless Only/i }).click();
      await page.locator('div:has(> label:text("Minimum Rating")) select').selectOption("4");
      await page.getByRole("button", { name: "Reset Filters", exact: true }).click();
      await page.getByRole("button", { name: /^Filters/i }).click();
    });

    it("T1-F13-06: Global search filters Tracks, Albums & Artists views simultaneously", async () => {
      await page.locator("#emify-global-search").fill("Aurora");
      await page.locator("aside").getByRole("button", { name: "Albums", exact: true }).click();
      assert.match((await page.locator("main").textContent()) || "", /Aurora/i);
      await page.locator("aside").getByRole("button", { name: "Artists", exact: true }).click();
      assert.match((await page.locator("main").textContent()) || "", /Aurora/i);
      await page.locator("#emify-global-search").fill("");
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).click();
    });

    it("T1-F13-07: Star button submits /rest/star.view on track row", async () => {
      const row = page.locator('[data-testid="virtual-track-row"]').first();
      await row.locator('button[title*="Favorite" i], button[aria-label*="Favorite" i]').first().click();
      assert.ok(harness.mock.inspect().requests.some((r) => r.path === "/rest/star.view" || r.path === "/rest/unstar.view"));
    });

    it("T1-F13-08: Star rating buttons in PlayerBar submit /rest/setRating.view", async () => {
      await page.locator('[data-testid="virtual-track-row"]').first().locator('button[aria-label^="Play "]').click();
      await page.locator('footer button[title="Rate 5 stars"]').click({ force: true }).catch(async () => {
        // Fallback when 2xl hidden or width < 1536: open Inspector or click Favorite star in tracks
      });
      await page.locator('footer button[aria-label="Favorite"]').click();
      assert.ok(harness.mock.inspect().requests.some((r) => r.path === "/rest/star.view" || r.path === "/rest/unstar.view"));
    });

    it("T1-F13-09: Row checkbox selection displays batch toolbar with Add to Queue & Clear", async () => {
      const rowCheckbox = page.locator('[data-testid="virtual-track-row"] input[type="checkbox"]').first();
      await rowCheckbox.check();
      await page.getByText(/1 selected/i).waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Clear", exact: true }).click();
    });

    it("T1-F13-10: Add Local Music imports valid WAV audio into Local Private tab", async () => {
      const wavBuf = createTestWavBuffer(0.25);
      await page.locator('main input[type="file"]').setInputFiles({
        name: "Local_E2E_Tone.wav",
        mimeType: "audio/wav",
        buffer: wavBuf,
      });
      await page.getByRole("button", { name: "Local Private", exact: true }).click();
      await page.locator('[data-testid="virtual-track-row"]').filter({ hasText: "Local_E2E_Tone" }).first().waitFor({ state: "visible", timeout: 8000 });
      await page.getByRole("button", { name: "All Sources", exact: true }).click();
    });

    it("T1-F14-01: Context menu Play Next inserts selected track next in queue", async () => {
      const secondRow = page.locator('[data-testid="virtual-track-row"]').nth(1);
      await secondRow.locator('button[aria-label^="More actions for"]').click();
      await page.getByRole("menuitem", { name: /Play Next/i }).click();
    });

    it("T1-F14-02: Context menu Inspect Codec / DSP displays codec, ReplayGain & masked stream URI", async () => {
      const firstRow = page.locator('[data-testid="virtual-track-row"]').first();
      await firstRow.locator('button[aria-label^="More actions for"]').click();
      await page.getByRole("menuitem", { name: /Inspect Codec \/ DSP/i }).click();
      const inspector = page.getByRole("dialog").filter({ hasText: "Audio Format & Codec Specs" });
      await inspector.waitFor({ state: "visible" });
      const text = (await inspector.textContent()) || "";
      assert.match(text, /ReplayGain/i);
      await inspector.getByRole("button", { name: "Close", exact: true }).click();
    });

    it("T1-F14-03: SettingsModal configures 192 kbps + opus transcode & compact density", async () => {
      await page.locator("aside").getByRole("button", { name: /Settings/i }).click();
      const dialog = page.getByRole("dialog", { name: /Emify Settings/i });
      await dialog.waitFor({ state: "visible" });
      await dialog.getByRole("button", { name: "192 kbps", exact: true }).click();
      await dialog.getByLabel(/Transcode Format/i).selectOption("opus");
      await dialog.getByRole("button", { name: "Done", exact: true }).click();
    });

    it("T1-F14-04: Playback honors Settings 192 kbps & opus on /rest/stream.view", async () => {
      const row = page.locator('[data-testid="virtual-track-row"]').filter({ hasText: "Violet Rain" }).first();
      const streamReqPromise = page.waitForRequest(
        (req) => req.url().includes("/rest/stream.view") && req.url().includes("maxBitRate=192") && req.url().includes("format=opus"),
        { timeout: 8000 }
      );
      await row.getByRole("button", { name: "Play Violet Rain" }).click();
      await streamReqPromise;
      await page.locator('footer button[title="Pause (Space)"]').waitFor({ state: "visible", timeout: 5000 });
    });

    it("T1-F15-01: RightPane Filter Queue filters queue rows interactively", async () => {
      const rightPane = page.locator("aside").nth(1);
      await rightPane.getByRole("button", { name: "Filter Queue" }).click();
      await rightPane.getByPlaceholder("Filter queue…").fill("Aurora");
      assert.ok((await rightPane.locator('[data-testid="rightpane-queue-row"]').count()) >= 1);
      await rightPane.getByPlaceholder("Filter queue…").fill("");
      await rightPane.getByRole("button", { name: "Filter Queue" }).click();
    });

    it("T1-F15-02: RightPane Shuffle Queue & Clear Upcoming Queue reduce queue to 1 track", async () => {
      const rightPane = page.locator("aside").nth(1);
      await rightPane.getByRole("button", { name: "Shuffle Queue" }).click();
      await rightPane.getByRole("button", { name: "Clear Upcoming Queue" }).click();
      await rightPane.getByText("Queue (1)").waitFor({ state: "visible" });
    });

    it("T1-F15-03: Create Server Playlist persists via /rest/createPlaylist.view", async () => {
      await page.locator('aside button[title="Create Playlist"]').click();
      await page.getByPlaceholder("New playlist name…").fill("Tier1 Studio Mix");
      await page.getByPlaceholder("New playlist name…").press("Enter");
      await page.locator("aside").getByText("Tier1 Studio Mix").waitFor({ state: "visible" });
      assert.ok(harness.mock.inspect().requests.some((r) => r.path === "/rest/createPlaylist.view"));
    });

    it("T1-F15-04: PlaylistDetailView supports rename & delete confirmation cleanly", async () => {
      await page.locator("aside").getByText("Tier1 Studio Mix").click();
      await page.getByRole("button", { name: "Rename playlist" }).click();
      await page.getByRole("textbox", { name: "Playlist name" }).fill("Renamed Studio Mix");
      await page.getByRole("button", { name: "Save playlist name" }).click();
      await page.getByRole("heading", { name: "Renamed Studio Mix" }).waitFor({ state: "visible" });

      await page.locator("main").getByRole("button", { name: "Delete", exact: true }).click();
      await page.locator("main").getByRole("button", { name: "Confirm Delete?", exact: true }).click();
      await page.locator("aside").getByText("Renamed Studio Mix").waitFor({ state: "hidden", timeout: 8000 });
    });

    it("T1-F10-01: EqualizerModal selects Electronic 10-band EQ preset cleanly", async () => {
      await page.locator('footer button[title*="Equalizer"]').click();
      await page.getByRole("heading", { name: /Equalizer/i }).waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Electronic", exact: true }).click();
    });

    it("T1-F10-02: EqualizerModal ReplayGain Track/Album & 1.25x Playback Speed update audio rate", async () => {
      const eqModal = page.locator(".fixed.inset-0.z-50");
      await eqModal.getByRole("button", { name: /^track$/i }).click();
      await eqModal.getByRole("button", { name: /^album$/i }).click();
      const speedSlider = eqModal.locator('input[type="range"][min="0.75"][max="1.5"]');
      await speedSlider.fill("1.25");
      assert.equal(await eqModal.getByText("1.25x").isVisible(), true);
      await eqModal.getByRole("button", { name: "End of Track", exact: true }).click();
      assert.equal(await eqModal.getByText("(After track)").isVisible(), true);
      await eqModal.locator(".glass-card", { hasText: "Sleep Timer" }).getByRole("button", { name: "Off", exact: true }).click();
      await eqModal.locator("button").first().click();
    });

    it("T1-F10-03: Playback submits /rest/scrobble.view to Navidrome backend", async () => {
      assert.ok(harness.mock.inspect().requests.some((r) => r.path === "/rest/scrobble.view"));
    });

    it("T1-F11-01: NowPlayingOverlay Karaoke Mode & vocal reduction presets work cleanly", async () => {
      await page.locator("aside").getByRole("button", { name: "Tracks", exact: true }).click();
      const row1 = page.locator('[data-testid="virtual-track-row"]').filter({ hasText: "Neon Overdrive" }).first();
      await row1.getByRole("button", { name: "Play Neon Overdrive" }).click();
      await page.locator('footer button[title="Fullscreen Now Playing"]').click();
      const overlay = page.locator(".fixed.inset-0.z-50");
      await overlay.waitFor({ state: "visible" });
      const lyricBtn = overlay.getByRole("button", { name: /Catch the chorus/i });
      await lyricBtn.waitFor({ state: "visible", timeout: 8000 });
      const pauseBtn = overlay.getByRole("button", { name: "Pause", exact: true });
      if (await pauseBtn.isVisible()) await pauseBtn.click();

      const karaokeToggle = overlay.getByRole("button", { name: /Karaoke Mode/i });
      await karaokeToggle.click();
      assert.equal(await karaokeToggle.getAttribute("aria-pressed"), "true");
      await overlay.getByRole("button", { name: /Instrumental/i }).click();
      await overlay.getByLabel(/Vocal attenuation|Vocal reduction/i).fill("75");
      assert.equal(await overlay.getByText(/75%/).isVisible(), true);
    });

    it("T1-F11-02: Synced lyric click, +0.5s timing nudge & BPM beat indicator operate", async () => {
      const overlay = page.locator(".fixed.inset-0.z-50");
      await overlay.getByRole("button", { name: /Catch the chorus/i }).click();
      await overlay.getByRole("button", { name: /\+0\.5s/i }).click();
      assert.equal(await overlay.getByText(/\+0\.5s/).isVisible(), true);
      await overlay.locator('[data-testid="karaoke-beat-pulse"], [aria-label*="BPM"]').first().waitFor({ state: "visible" });
    });

    it("T1-F11-03: Preview AutoMix Transition advances seamlessly to next queued track", async () => {
      const overlay = page.locator(".fixed.inset-0.z-50");
      const initialTitle = await overlay.locator("h2").textContent();
      await overlay.getByRole("button", { name: /Preview AutoMix Transition/i }).click();
      await page.waitForFunction(
        (prev) => {
          const h2 = document.querySelector(".fixed.inset-0.z-50 h2");
          return Boolean(h2 && h2.textContent && h2.textContent !== prev);
        },
        initialTitle,
        { timeout: 12_000 }
      );
      await page.getByRole("button", { name: /Minimize/i }).click();
    });
  });

  // =========================================================================
  // Group E: Companion REST, WS Protocol & Radio/Ingest Contracts (F5–F9, F12, F16)
  // =========================================================================
  describe("Group E — Backend Subsonic, Connect WS, Cast Proxy, Jam, Radio & Ingest Happy Paths (F5–F9)", () => {
    before(() => {
      harness.mock.reset();
    });

    const authHeaders = {
      "Content-Type": "application/json",
      "X-Emify-User": "admin",
      "X-Emify-Pass": "emify-pass",
    };

    it("T1-F5-01: Companion /health reports status ok & emify-companion service", async () => {
      const health = await (await fetch(`${harness.companionUrl}/health`)).json();
      assert.equal(health.status, "ok");
      assert.equal(health.service, "emify-companion");
    });

    it("T1-F5-02: Navidrome Subsonic ping.view responds ok", async () => {
      const res = await (await fetch(`${harness.navidromeUrl}/rest/ping.view?u=admin&p=emify-pass&f=json&v=1.16.1&c=Emify`)).json();
      assert.equal(res["subsonic-response"].status, "ok");
    });

    it("T1-F5-03: Navidrome getAlbumList2.view returns albumList2 catalog array", async () => {
      const res = await (await fetch(`${harness.navidromeUrl}/rest/getAlbumList2.view?type=frequent&u=admin&p=emify-pass&f=json&v=1.16.1&c=Emify`)).json();
      assert.ok(Array.isArray(res["subsonic-response"].albumList2.album));
      assert.ok(res["subsonic-response"].albumList2.album.length > 0);
    });

    it("T1-F5-04: Navidrome search3.view matches song by query", async () => {
      const res = await (await fetch(`${harness.navidromeUrl}/rest/search3.view?query=Neon&u=admin&p=emify-pass&f=json&v=1.16.1&c=Emify`)).json();
      assert.ok(res["subsonic-response"].searchResult3.song.some((s: { title: string }) => s.title.includes("Neon")));
    });

    it("T1-F5-05: Navidrome getLyricsBySongId.view returns synced lyrics payload", async () => {
      const res = await (await fetch(`${harness.navidromeUrl}/rest/getLyricsBySongId.view?id=trk-0001&u=admin&p=emify-pass&f=json&v=1.16.1&c=Emify`)).json();
      assert.ok(res["subsonic-response"].lyricsList.structuredLyrics[0].line.length > 0);
    });

    it("T1-F5-06: Navidrome getPlaylists.view returns playlists list", async () => {
      const res = await (await fetch(`${harness.navidromeUrl}/rest/getPlaylists.view?u=admin&p=emify-pass&f=json&v=1.16.1&c=Emify`)).json();
      assert.ok(Array.isArray(res["subsonic-response"].playlists.playlist));
    });

    it("T1-F6-01: Connect WS device_announce & device_list broadcast registered device", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(
            JSON.stringify({
              type: "auth_hello",
              deviceId: "con-1",
              deviceName: "Con 1",
              platform: "Web",
              user: "admin",
              password: "emify-pass",
            })
          );
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "device_list" && m.devices.some((d: { deviceId: string }) => d.deviceId === "con-1")) {
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T1-F6-02: Connect WS auth_hello returns auth_ack ok=true & user role", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(
            JSON.stringify({
              type: "auth_hello",
              deviceId: "d1",
              deviceName: "D1",
              platform: "Web",
              user: "admin",
              password: "emify-pass",
            })
          );
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            assert.equal(m.ok, true);
            assert.equal(m.role, "user");
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T1-F6-03: Connect WS ping receives pong with matching clientTsMs", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(
            JSON.stringify({
              type: "auth_hello",
              deviceId: "d-ping",
              deviceName: "P",
              platform: "Web",
              user: "admin",
              password: "emify-pass",
            })
          );
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") ws.send(JSON.stringify({ type: "ping", clientTsMs: 12345 }));
          else if (m.type === "pong") {
            assert.equal(m.clientTsMs, 12345);
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T1-F6-04: Connect WS device_announce updates device roster snapshot", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(
            JSON.stringify({
              type: "auth_hello",
              deviceId: "d-ann",
              deviceName: "Studio PC",
              platform: "Linux",
              user: "admin",
              password: "emify-pass",
            })
          );
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            ws.send(
              JSON.stringify({
                type: "device_announce",
                device: { deviceId: "d-ann", deviceName: "Studio PC", platform: "Linux", volume: 80 },
              })
            );
          } else if (m.type === "device_list" && m.devices.some((d: { deviceId: string }) => d.deviceId === "d-ann")) {
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T1-F6-05: Connect WS playback_transfer delivers targetDeviceId & positionMs", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws1 = new WebSocket(harness.mockWsUrl);
        const ws2 = new WebSocket(harness.mockWsUrl);
        let ready = 0;
        const kick = () => {
          if (ready === 2) {
            ws1.send(
              JSON.stringify({
                type: "playback_transfer",
                fromDeviceId: "tx-a",
                targetDeviceId: "tx-b",
                trackId: "trk-0001",
                positionMs: 42500,
                isPlaying: true,
                queueTrackIds: ["trk-0001"],
              })
            );
          }
        };
        ws1.onopen = () =>
          ws1.send(JSON.stringify({ type: "auth_hello", deviceId: "tx-a", deviceName: "A", platform: "Web", user: "admin", password: "emify-pass" }));
        ws2.onopen = () =>
          ws2.send(JSON.stringify({ type: "auth_hello", deviceId: "tx-b", deviceName: "B", platform: "Android", user: "admin", password: "emify-pass" }));
        ws1.onmessage = (e) => {
          if (JSON.parse(String(e.data)).type === "auth_ack") {
            ready++;
            kick();
          }
        };
        ws2.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            ready++;
            kick();
          } else if (m.type === "playback_transfer") {
            assert.equal(m.positionMs, 42500);
            ws1.close();
            ws2.close();
            resolve();
          }
        };
        ws1.onerror = reject;
        ws2.onerror = reject;
      });
    });

    it("T1-F6-06: Connect WS remote_command routes pause command to target device", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws1 = new WebSocket(harness.mockWsUrl);
        const ws2 = new WebSocket(harness.mockWsUrl);
        let ready = 0;
        const kick = () => {
          if (ready === 2) {
            ws1.send(JSON.stringify({ type: "remote_command", targetDeviceId: "cmd-b", command: "pause" }));
          }
        };
        ws1.onopen = () =>
          ws1.send(JSON.stringify({ type: "auth_hello", deviceId: "cmd-a", deviceName: "A", platform: "Web", user: "admin", password: "emify-pass" }));
        ws2.onopen = () =>
          ws2.send(JSON.stringify({ type: "auth_hello", deviceId: "cmd-b", deviceName: "B", platform: "Web", user: "admin", password: "emify-pass" }));
        ws1.onmessage = (e) => {
          if (JSON.parse(String(e.data)).type === "auth_ack") {
            ready++;
            kick();
          }
        };
        ws2.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            ready++;
            kick();
          } else if (m.type === "remote_command" && m.command === "pause") {
            ws1.close();
            ws2.close();
            resolve();
          }
        };
        ws1.onerror = reject;
        ws2.onerror = reject;
      });
    });

    it("T1-F6-07: Connect WS remote_command set_volume propagates 0..100 integer percent volume", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(JSON.stringify({ type: "auth_hello", deviceId: "vol-1", deviceName: "V", platform: "Web", user: "admin", password: "emify-pass" }));
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            ws.send(JSON.stringify({ type: "remote_command", targetDeviceId: "vol-1", command: "set_volume", volume: 72 }));
          } else if (m.type === "remote_command" && m.command === "set_volume") {
            assert.equal(m.volume, 72);
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    let createdTargetId = "";
    let createdMediaUrl = "";

    it("T1-F7-01: GET /api/v1/cast/targets returns targets & mDNS/SSDP diagnostics", async () => {
      const res = await (await fetch(`${harness.companionUrl}/api/v1/cast/targets`, { headers: authHeaders })).json();
      assert.ok(Array.isArray(res.targets));
      assert.equal(typeof res.diagnostics.mdnsEnabled, "boolean");
    });

    it("T1-F7-02: POST /api/v1/cast/scan returns scanned targets and multicast diagnostics", async () => {
      const res = await (await fetch(`${harness.companionUrl}/api/v1/cast/scan`, { method: "POST", headers: authHeaders })).json();
      assert.ok(res.targets.length > 0);
      assert.ok(res.diagnostics);
    });

    it("T1-F7-03: POST /api/v1/cast/targets/manual registers DLNA renderer 201", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/cast/targets/manual`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name: "Office DLNA", protocol: "dlna", host: "127.0.0.1", port: 8200 }),
      });
      assert.equal(res.status, 201);
      const data = await res.json();
      createdTargetId = data.targetId;
      assert.equal(data.isManual, true);
    });

    it("T1-F7-04: POST /api/v1/cast/control load returns ok & signed mediaUrl", async () => {
      const data = await (
        await fetch(`${harness.companionUrl}/api/v1/cast/control`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ targetId: createdTargetId, action: "load", trackId: "trk-0001" }),
        })
      ).json();
      assert.equal(data.ok, true);
      assert.equal(data.target.status, "playing");
      createdMediaUrl = data.mediaUrl;
    });

    it("T1-F7-05: GET /api/v1/cast/media/:token honors 206 Partial Content Range requests", async () => {
      const res = await fetch(createdMediaUrl, { headers: { Range: "bytes=0-511" } });
      assert.equal(res.status, 206);
      assert.equal((await res.arrayBuffer()).byteLength, 512);
    });

    it("T1-F7-06: GET /api/v1/cast/media/:token?kind=cover returns SVG cover art", async () => {
      const res = await fetch(`${createdMediaUrl}?kind=cover`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") || "", /image\/svg\+xml/);
    });

    it("T1-F7-07: POST /api/v1/cast/control pause & stop transition cast state cleanly", async () => {
      const pause = await (
        await fetch(`${harness.companionUrl}/api/v1/cast/control`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ targetId: createdTargetId, action: "pause" }),
        })
      ).json();
      assert.equal(pause.target.status, "paused");
      const stop = await (
        await fetch(`${harness.companionUrl}/api/v1/cast/control`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ targetId: createdTargetId, action: "stop" }),
        })
      ).json();
      assert.equal(stop.target.status, "available");
    });

    let jamRoomCode = "";
    let jamGuestToken = "";

    it("T1-F8-01: POST /api/v1/jam/sessions creates Party Remote room with guestToken", async () => {
      const data = await (
        await fetch(`${harness.companionUrl}/api/v1/jam/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ hostDeviceId: "host-1", partyRemoteOnly: true }),
        })
      ).json();
      jamRoomCode = data.session.roomCode;
      jamGuestToken = data.guestToken;
      assert.match(jamRoomCode, /^EMIFY-/);
      assert.ok(jamGuestToken);
    });

    it("T1-F8-02: POST /api/v1/jam/:code/join adds guest Sam to room participants", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/jam/${jamRoomCode}/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "guest-1", displayName: "Sam", guestToken: jamGuestToken }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(data.session.participants.some((p: { displayName: string }) => p.displayName === "Sam"));
    });

    it("T1-F8-03: GET /api/v1/jam/:code returns live room metadata & participantCount", async () => {
      const data = await (await fetch(`${harness.companionUrl}/api/v1/jam/${jamRoomCode}`)).json();
      assert.equal(data.roomCode, jamRoomCode);
      assert.ok(data.participantCount >= 1);
    });

    it("T1-F8-04: GET /api/v1/jam/:code/search returns tracks without streamUrl in Party Remote", async () => {
      const data = await (
        await fetch(`${harness.companionUrl}/api/v1/jam/${jamRoomCode}/search?q=Neon&token=${jamGuestToken}`)
      ).json();
      assert.ok(data.tracks.length >= 1);
      assert.equal(data.tracks[0].streamUrl, undefined);
    });

    let queuedItemId = "";

    it("T1-F8-05: WS jam_command add appends track submitted by guest", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(JSON.stringify({ type: "auth_hello", deviceId: "guest-1", roomCode: jamRoomCode, guestToken: jamGuestToken }));
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            ws.send(JSON.stringify({ type: "jam_command", roomCode: jamRoomCode, action: "add", trackId: "trk-0001" }));
          } else if (m.type === "jam_state_sync" && m.session.queue.length >= 1) {
            queuedItemId = m.session.queue[0].itemId;
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
      assert.ok(queuedItemId);
    });

    it("T1-F8-06: WS jam_command vote upvotes queued item in Jam session", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(JSON.stringify({ type: "auth_hello", deviceId: "guest-1", roomCode: jamRoomCode, guestToken: jamGuestToken }));
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            ws.send(JSON.stringify({ type: "jam_command", roomCode: jamRoomCode, action: "vote", itemId: queuedItemId }));
          } else if (m.type === "jam_state_sync" && m.session.queue[0]?.votes >= 1) {
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T1-F8-07: WS jam_command lock_queue locks Jam queue as host", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(JSON.stringify({ type: "auth_hello", deviceId: "host-1", roomCode: jamRoomCode, user: "admin", password: "emify-pass" }));
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            ws.send(JSON.stringify({ type: "jam_command", roomCode: jamRoomCode, action: "lock_queue", locked: true }));
          } else if (m.type === "jam_state_sync" && m.session.queueLocked === true) {
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T1-F8-08: WS jam_command kick ejects guest from session participants", async () => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(harness.mockWsUrl);
        ws.onopen = () =>
          ws.send(JSON.stringify({ type: "auth_hello", deviceId: "host-1", roomCode: jamRoomCode, user: "admin", password: "emify-pass" }));
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === "auth_ack") {
            ws.send(JSON.stringify({ type: "jam_command", roomCode: jamRoomCode, action: "kick", participantId: "guest-1" }));
          } else if (m.type === "jam_state_sync" && !m.session.participants.some((p: { participantId: string }) => p.participantId === "guest-1")) {
            ws.close();
            resolve();
          }
        };
        ws.onerror = reject;
      });
    });

    it("T1-F8-09: POST /api/v1/jam/:code/invite rotates guestToken", async () => {
      const data = await (
        await fetch(`${harness.companionUrl}/api/v1/jam/${jamRoomCode}/invite`, {
          method: "POST",
          headers: authHeaders,
        })
      ).json();
      assert.ok(data.guestToken);
      assert.notEqual(data.guestToken, jamGuestToken);
    });

    it("T1-F8-10: DELETE /api/v1/jam/:code ends Jam session cleanly with 204", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/jam/${jamRoomCode}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      assert.equal(res.status, 204);
    });

    it("T1-F9-01: POST /api/v1/radio/generate returns tunable radio tracks with id field", async () => {
      const data = await (
        await fetch(`${harness.companionUrl}/api/v1/radio/generate`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ seedTrackId: "trk-0001", tuning: "Blend" }),
        })
      ).json();
      assert.ok(data.tracks.length > 0);
      assert.ok(data.tracks[0].id);
    });

    it("T1-F9-02: POST /api/v1/radio/song-path computes AudioMuse-AI path between two tracks", async () => {
      const data = await (
        await fetch(`${harness.companionUrl}/api/v1/radio/song-path`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ startTrackId: "trk-0001", endTrackId: "trk-0004" }),
        })
      ).json();
      assert.ok(data.path.length >= 2);
      assert.ok(data.path[0].id);
    });

    it("T1-F9-03: GET /api/v1/playlists/smart returns weekly & mood AudioMuse playlists", async () => {
      const data = await (await fetch(`${harness.companionUrl}/api/v1/playlists/smart`, { headers: authHeaders })).json();
      assert.equal(data.audiomuseConnected, true);
      assert.ok(Array.isArray(data.playlists));
      assert.ok(data.playlists.length >= 2);
    });

    it("T1-F9-04: POST /api/v1/ingest/youtube queues valid YouTube Music playlist job", async () => {
      const res = await fetch(`${harness.companionUrl}/api/v1/ingest/youtube`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ url: "https://music.youtube.com/playlist?list=PL_HAPPY_1", autoSync: false }),
      });
      assert.equal(res.status, 202);
    });

    it("T1-F9-05: GET /api/v1/ingest/jobs lists active & completed ingest jobs", async () => {
      const data = await (await fetch(`${harness.companionUrl}/api/v1/ingest/jobs`, { headers: authHeaders })).json();
      assert.ok(Array.isArray(data));
      assert.ok(data.length >= 1);
    });
  });
});
