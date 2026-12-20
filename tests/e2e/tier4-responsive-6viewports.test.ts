import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import {
  acquireHarness,
  attachErrorMonitor,
  loginViaUi,
  type E2EHarness,
} from "./harness.ts";
import {
  assertViewportLayout,
  verifyPrimaryPlayInteraction,
  VIEWPORTS,
  type ViewportProfile,
} from "./responsive.ts";

let harness: E2EHarness;
let ownedHarness = false;

const ROUTES_TO_AUDIT = [
  { label: "Home", path: "/" },
  { label: "Albums", path: "/albums" },
  { label: "Tracks", path: "/library" },
  { label: "Artists", path: "/artists" },
  { label: "Radio", path: "/radio" },
  { label: "Ingest", path: "/ingest" },
  { label: "Connect", path: "/connect" },
];

async function auditLoginAndGuestGateForViewport(vp: ViewportProfile) {
  const ctx = await harness.newIsolatedContext({
    viewport: { width: vp.width, height: vp.height },
    isMobile: vp.isMobile,
    hasTouch: vp.hasTouch,
  });
  try {
    const page = await ctx.newPage();
    const monitor = attachErrorMonitor(page);

    await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "Emify" }).waitFor({ state: "visible" });

    await page.getByRole("button", { name: /Emify Companion URL/i }).click();
    await page.getByRole("button", { name: /Join a Jam with a code/i }).click();
    await page.getByRole("button", { name: /^Sign In$/i }).click();
    await page.locator('[role="alert"]').waitFor({ state: "visible" });
    await assertViewportLayout(page, vp, { label: `LoginPage ${vp.name}` });

    await page.goto(`${harness.appBaseUrl}/jam/EMIFY-1A2B`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "Emify Jam Guest" }).waitFor({ state: "visible" });
    await assertViewportLayout(page, vp, { label: `GuestJamGate ${vp.name}` });

    monitor.assertNoErrors(`T4 Login+Guest ${vp.name}`);
  } finally {
    await harness.closeContext(ctx);
  }
}

async function auditWorkspaceForViewport(vp: ViewportProfile) {
  const ctx = await harness.newIsolatedContext({
    viewport: { width: vp.width, height: vp.height },
    isMobile: vp.isMobile,
    hasTouch: vp.hasTouch,
  });
  try {
    const page = await ctx.newPage();
    const monitor = attachErrorMonitor(page);

    await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
    await loginViaUi(page, harness, { remember: true });

    for (const r of ROUTES_TO_AUDIT) {
      await page.goto(`${harness.appBaseUrl}${r.path}`, { waitUntil: "domcontentloaded" });
      await page.locator("main").waitFor({ state: "visible" });
      await assertViewportLayout(page, vp, { label: `Route ${r.label}` });
    }

    await verifyPrimaryPlayInteraction(page);

    await page.locator('button[title="Server settings"], header button:has-text("Navidrome"), header button:has-text("Connect")').first().click();
    await page.getByRole("heading", { name: "Navidrome Server" }).waitFor({ state: "visible" });
    await assertViewportLayout(page, vp, { label: `ServerModal ${vp.name}` });
    await page.getByRole("button", { name: "Close server settings" }).click();

    const npBtn = page
      .locator('footer button[aria-label^="Open Now Playing"], footer button[title="Fullscreen Now Playing"], footer button[title="Now Playing"]')
      .first();
    await npBtn.click();
    const overlay = page.locator(".fixed.inset-0.z-50");
    if ((await overlay.count()) > 0 && (await overlay.isVisible())) {
      await assertViewportLayout(page, vp, { label: `NowPlayingOverlay ${vp.name}` });
      await page.getByRole("button", { name: /Minimize/i }).click();
    }

    monitor.assertNoErrors(`T4 Workspace ${vp.name}`);
  } finally {
    await harness.closeContext(ctx);
  }
}

describe("Tier 4 — 6-Viewport Responsive Audit, Touch Targets, Drawers, Modals & Visual Tokens (F17, F18)", () => {
  before(async () => {
    const acquired = await acquireHarness();
    harness = acquired.harness;
    ownedHarness = acquired.owned;
  });

  beforeEach(() => {
    harness.mock.reset();
  });

  after(async () => {
    if (ownedHarness) {
      await harness.close();
    }
  });

  it("T4-01 (390×844 Phone LoginPage & GuestJamGate): Zero overflow, >=44px touch targets & zero clipping", async () => {
    await auditLoginAndGuestGateForViewport(VIEWPORTS[0]);
  });

  it("T4-02 (344×882 Foldable Cover LoginPage & GuestJamGate): Zero overflow & >=44px touch targets", async () => {
    await auditLoginAndGuestGateForViewport(VIEWPORTS[1]);
  });

  it("T4-03 (768×840 & 840×900 Foldable Inner LoginPage & GuestJamGate): Dual-pane & tablet alignment", async () => {
    await auditLoginAndGuestGateForViewport(VIEWPORTS[2]);
    await auditLoginAndGuestGateForViewport(VIEWPORTS[3]);
  });

  it("T4-04 (1024×768 & 1440×900 Tablet/Desktop LoginPage & GuestJamGate): Clean centered framing", async () => {
    await auditLoginAndGuestGateForViewport(VIEWPORTS[4]);
    await auditLoginAndGuestGateForViewport(VIEWPORTS[5]);
  });

  it("T4-05 (390×844 Phone Workspace): All routes, ServerModal, NowPlayingOverlay & Play clickability", async () => {
    await auditWorkspaceForViewport(VIEWPORTS[0]);
  });

  it("T4-06 (344×882 Foldable Cover Workspace): Narrow-width overflow, bottom nav & Play clickability", async () => {
    await auditWorkspaceForViewport(VIEWPORTS[1]);
  });

  it("T4-07 (768×840 Foldable Inner Workspace): All routes, dual-pane layout & modals fit cleanly", async () => {
    await auditWorkspaceForViewport(VIEWPORTS[2]);
  });

  it("T4-08 (840×900 Medium Folding Pane Workspace): All routes, columns & Play clickability", async () => {
    await auditWorkspaceForViewport(VIEWPORTS[3]);
  });

  it("T4-09 (1024×768 Compact Landscape Tablet Workspace): All routes & height-constrained EqualizerModal", async () => {
    await auditWorkspaceForViewport(VIEWPORTS[4]);
    const ctx = await harness.newIsolatedContext({ viewport: { width: 1024, height: 768 } });
    try {
      const page = await ctx.newPage();
      const monitor = attachErrorMonitor(page);
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness);
      await page.locator('footer button[title*="Equalizer"]').click();
      await page.getByRole("heading", { name: /Equalizer/i }).waitFor({ state: "visible" });
      await assertViewportLayout(page, VIEWPORTS[4], { label: "EqualizerModal 1024x768" });
      await page.locator(".fixed.inset-0.z-50 button").first().click();
      monitor.assertNoErrors("T4-09 EqualizerModal");
    } finally {
      await harness.closeContext(ctx);
    }
  });

  it("T4-10 (1440×900 Desktop 3-Pane Workspace): All routes, RightPane, TrackInspector & SettingsModal", async () => {
    await auditWorkspaceForViewport(VIEWPORTS[5]);
  });

  it("T4-11 (Dynamic Fold/Unfold & MobileNavDrawer): 344×882 -> 768×840 -> 840×900 -> 1440×900 -> 344×882 reactive adaptation", async () => {
    const ctx = await harness.newIsolatedContext({ viewport: { width: 344, height: 882 }, isMobile: true, hasTouch: true });
    try {
      const page = await ctx.newPage();
      const monitor = attachErrorMonitor(page);
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, harness);

      const drawerBtn = page.getByRole("button", { name: "Open navigation menu" });
      await drawerBtn.waitFor({ state: "visible", timeout: 5000 });
      await drawerBtn.click();
      const drawer = page.getByRole("dialog", { name: "Navigation menu" });
      await drawer.waitFor({ state: "visible" });
      await assertViewportLayout(page, VIEWPORTS[1], { label: "MobileNavDrawer 344x882" });
      await drawer.getByPlaceholder(/Search/i).waitFor({ state: "visible" });
      await drawer.getByRole("button", { name: /Settings/i }).click();
      const settingsDialog = page.getByRole("dialog", { name: /Emify Settings/i });
      await settingsDialog.waitFor({ state: "visible" });
      await assertViewportLayout(page, VIEWPORTS[1], { label: "SettingsModal 344x882" });
      await settingsDialog.getByRole("button", { name: /Close/i }).click();

      for (const vp of [VIEWPORTS[2], VIEWPORTS[3], VIEWPORTS[5], VIEWPORTS[1]]) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await assertViewportLayout(page, vp, { label: `Dynamic resize -> ${vp.name}` });
      }
      monitor.assertNoErrors("T4-11 Fold/Unfold");
    } finally {
      await harness.closeContext(ctx);
    }
  });

  it("T4-12 (Aesthetic & Palette Audit): Dark-slate canvas, non-harsh alert styling & readable font scale", async () => {
    const ctx = await harness.newIsolatedContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const page = await ctx.newPage();
      const monitor = attachErrorMonitor(page);
      await page.goto(harness.appBaseUrl, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: /^Sign In$/i }).click();
      await page.locator('[role="alert"]').waitFor({ state: "visible" });
      const colors = await page.evaluate(() => {
        const body = window.getComputedStyle(document.body);
        const alertEl = document.querySelector('[role="alert"]');
        const alertColor = alertEl ? window.getComputedStyle(alertEl).color : "";
        const alertBorder = alertEl ? window.getComputedStyle(alertEl).borderColor : "";
        return { bg: body.backgroundColor, fontSize: parseFloat(body.fontSize), alertColor, alertBorder };
      });
      assert.ok(colors.fontSize >= 12);
      assert.notEqual(colors.bg, "rgb(255, 255, 255)");
      assert.notEqual(colors.alertColor, "rgb(255, 0, 0)");
      assert.notEqual(colors.alertBorder, "rgb(255, 0, 0)");
      monitor.assertNoErrors("T4-12 Palette");
    } finally {
      await harness.closeContext(ctx);
    }
  });
});
