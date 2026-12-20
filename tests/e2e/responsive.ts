import assert from "node:assert/strict";
import type { Page } from "playwright-core";

export interface ViewportProfile {
  name: string;
  width: number;
  height: number;
  isMobile: boolean;
  hasTouch: boolean;
  enforceTouchTargets: boolean;
}

export const VIEWPORTS: readonly ViewportProfile[] = [
  { name: "phone", width: 390, height: 844, isMobile: true, hasTouch: true, enforceTouchTargets: true },
  { name: "foldable_cover", width: 344, height: 882, isMobile: true, hasTouch: true, enforceTouchTargets: true },
  { name: "foldable_unfolded", width: 768, height: 840, isMobile: true, hasTouch: true, enforceTouchTargets: false },
  { name: "foldable_wide", width: 840, height: 900, isMobile: false, hasTouch: true, enforceTouchTargets: false },
  { name: "tablet", width: 1024, height: 768, isMobile: false, hasTouch: true, enforceTouchTargets: false },
  { name: "desktop", width: 1440, height: 900, isMobile: false, hasTouch: false, enforceTouchTargets: false },
] as const;

export interface LayoutViolationReport {
  rootOverflow: { scrollWidth: number; clientWidth: number } | null;
  containerOverflows: Array<{ selector: string; scrollWidth: number; clientWidth: number }>;
  clippedElements: Array<{ label: string; left: number; right: number; top: number; bottom: number; reason: string }>;
  touchTargetViolations: Array<{ label: string; width: number; height: number }>;
  occludedControls: Array<{ label: string; topHit: string }>;
}

export interface AssertViewportLayoutOptions {
  label?: string;
  enforceTouchTargets?: boolean;
  extraTouchSelectors?: string[];
  skipOcclusion?: boolean;
}

export async function assertViewportLayout(
  page: Page,
  viewport: ViewportProfile,
  options: AssertViewportLayoutOptions = {}
): Promise<void> {
  const enforceTouch = options.enforceTouchTargets ?? viewport.enforceTouchTargets;
  const warnOnlyTouch = process.env.EMIFY_E2E_WARN_TOUCH === "1";

  const report = await page.evaluate(
    ({ vpWidth, vpHeight, checkTouch, checkOcclusion, extraTouch }) => {
      const result: LayoutViolationReport = {
        rootOverflow: null,
        containerOverflows: [],
        clippedElements: [],
        touchTargetViolations: [],
        occludedControls: [],
      };

      const isVisible = (el: Element): boolean => {
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0.5 && rect.height > 0.5;
      };

      const describeEl = (el: Element): string => {
        const tag = el.tagName.toLowerCase();
        const aria = el.getAttribute("aria-label") || el.getAttribute("title") || "";
        const txt = (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 32);
        const id = el.id ? `#${el.id}` : "";
        return `${tag}${id}${aria ? `[${aria}]` : txt ? `("${txt}")` : ""}`;
      };

      // 1. Root overflow
      const docEl = document.documentElement;
      if (docEl.scrollWidth > docEl.clientWidth + 1 || document.body.scrollWidth > document.body.clientWidth + 1) {
        result.rootOverflow = {
          scrollWidth: Math.max(docEl.scrollWidth, document.body.scrollWidth),
          clientWidth: Math.min(docEl.clientWidth, document.body.clientWidth),
        };
      }

      // 2. Container overflow
      const containerSelectors = [
        "main",
        "main > div",
        "header",
        "nav",
        "footer",
        "aside",
        "[role='dialog']",
        "[aria-modal='true']",
        ".fixed.inset-0.z-50 > div",
      ];
      for (const sel of containerSelectors) {
        const nodes = document.querySelectorAll(sel);
        for (const node of nodes) {
          if (!isVisible(node)) continue;
          if (node.getAttribute("data-allow-horizontal-scroll") === "true") continue;
          // Skip overflow-x-auto horizontal scroll containers inside a non-overflowing parent
          const style = window.getComputedStyle(node);
          if (style.overflowX === "auto" || style.overflowX === "scroll") {
            const parent = node.parentElement;
            if (parent && parent.scrollWidth <= parent.clientWidth + 1) continue;
          }
          if (node.scrollWidth > node.clientWidth + 1) {
            result.containerOverflows.push({
              selector: `${sel} -> ${describeEl(node)}`,
              scrollWidth: node.scrollWidth,
              clientWidth: node.clientWidth,
            });
          }
        }
      }

      // 3. Bounding rect & clipping bounds
      const interactiveNodes = Array.from(
        document.querySelectorAll("button, a, input, select, textarea, [role='button'], [role='tab']")
      ).filter(isVisible);

      for (const el of interactiveNodes) {
        const rect = el.getBoundingClientRect();
        // Skip elements intentionally inside a horizontal scroll wrapper
        let insideHScroll = false;
        let anc: Element | null = el.parentElement;
        while (anc && anc !== document.body) {
          const ancStyle = window.getComputedStyle(anc);
          if (
            anc.getAttribute("data-allow-horizontal-scroll") === "true" ||
            ancStyle.overflowX === "auto" ||
            ancStyle.overflowX === "scroll"
          ) {
            insideHScroll = true;
            break;
          }
          anc = anc.parentElement;
        }
        if (insideHScroll) continue;

        if (rect.left < -1.5 || rect.right > vpWidth + 1.5) {
          result.clippedElements.push({
            label: describeEl(el),
            left: Math.round(rect.left),
            right: Math.round(rect.right),
            top: Math.round(rect.top),
            bottom: Math.round(rect.bottom),
            reason: `Horizontal bounds outside [0, ${vpWidth}]`,
          });
        }

        // Fixed header/footer/nav or modal controls must fit vertically inside viewport
        const inFixedChrome = Boolean(el.closest("header, nav, footer, [role='dialog'], [aria-modal='true']"));
        if (inFixedChrome && (rect.top < -1.5 || rect.bottom > vpHeight + 1.5)) {
          // Only flag if not inside an overflowing scrollable dialog body
          const scrollParent = el.closest(".overflow-y-auto");
          if (!scrollParent) {
            result.clippedElements.push({
              label: describeEl(el),
              left: Math.round(rect.left),
              right: Math.round(rect.right),
              top: Math.round(rect.top),
              bottom: Math.round(rect.bottom),
              reason: `Fixed chrome control outside [0, ${vpHeight}]`,
            });
          }
        }
      }

      // 4. Touch target >= 44px on mobile/cover
      if (checkTouch) {
        const touchEls = new Set<Element>(interactiveNodes);
        for (const sel of extraTouch) {
          document.querySelectorAll(sel).forEach((el) => {
            if (isVisible(el)) touchEls.add(el);
          });
        }
        for (const el of touchEls) {
          if (el.getAttribute("data-touch-target") === "inline") continue;
          // Exclude range sliders (usually full-width or wrapped) and inline text links inside table rows/album cards
          const tag = el.tagName.toLowerCase();
          if (tag === "input" && (el as HTMLInputElement).type === "range") continue;

          let measureEl: Element = el;
          if (tag === "input" && ((el as HTMLInputElement).type === "checkbox" || (el as HTMLInputElement).type === "radio")) {
            const label = el.closest("label") || (el.id ? document.querySelector(`label[for="${el.id}"]`) : null);
            if (label && isVisible(label)) measureEl = label;
          }

          // Only strictly enforce >=44px on chrome/form/modal primary controls (Login, GuestGate, Header, Nav, Footer, Modal, Drawer)
          const isPrimaryControl = Boolean(
            el.closest("header, nav, footer, form, [role='dialog'], [aria-modal='true'], .fixed")
          );
          if (!isPrimaryControl) continue;

          const r = measureEl.getBoundingClientRect();
          if (r.width < 43.5 || r.height < 43.5) {
            result.touchTargetViolations.push({
              label: describeEl(el),
              width: Math.round(r.width),
              height: Math.round(r.height),
            });
          }
        }
      }

      // 5. Non-occlusion (elementsFromPoint) on visible primary controls
      if (checkOcclusion) {
        const primaryControls = interactiveNodes.filter((el) =>
          Boolean(el.closest("header, nav, footer, [role='dialog'], [aria-modal='true']"))
        );
        for (const el of primaryControls) {
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          if (cx <= 0 || cx >= vpWidth || cy <= 0 || cy >= vpHeight) continue;
          const hits = document.elementsFromPoint(cx, cy);
          const topHit = hits[0];
          if (!topHit) continue;
          const related =
            topHit === el ||
            el.contains(topHit) ||
            topHit.contains(el) ||
            Boolean(el.closest("label") && el.closest("label")?.contains(topHit));
          if (!related) {
            result.occludedControls.push({
              label: describeEl(el),
              topHit: describeEl(topHit),
            });
          }
        }
      }

      return result;
    },
    {
      vpWidth: viewport.width,
      vpHeight: viewport.height,
      checkTouch: enforceTouch,
      checkOcclusion: !options.skipOcclusion,
      extraTouch: options.extraTouchSelectors ?? [],
    }
  );

  const ctx = `${viewport.name} (${viewport.width}x${viewport.height})${options.label ? ` [${options.label}]` : ""}`;
  assert.equal(
    report.rootOverflow,
    null,
    `Root horizontal overflow at ${ctx}: ${JSON.stringify(report.rootOverflow)}`
  );
  assert.deepEqual(
    report.containerOverflows,
    [],
    `Container horizontal overflow at ${ctx}: ${JSON.stringify(report.containerOverflows)}`
  );
  assert.deepEqual(
    report.clippedElements,
    [],
    `Clipped/out-of-bounds controls at ${ctx}: ${JSON.stringify(report.clippedElements)}`
  );
  assert.deepEqual(
    report.occludedControls,
    [],
    `Occluded primary controls at ${ctx}: ${JSON.stringify(report.occludedControls)}`
  );

  if (report.touchTargetViolations.length > 0) {
    const msg = `Touch target (<44px) violations at ${ctx}: ${JSON.stringify(report.touchTargetViolations)}`;
    if (warnOnlyTouch) {
      console.warn(`[WARN] ${msg}`);
    } else {
      assert.fail(msg);
    }
  }
}

export async function verifyPrimaryPlayInteraction(page: Page): Promise<void> {
  const playBtn = page.locator("footer button[title*='Play'], footer button[title*='Pause']").first();
  if ((await playBtn.count()) > 0 && (await playBtn.isVisible())) {
    const beforeTitle = await playBtn.getAttribute("title");
    await playBtn.click();
    await page.waitForFunction(
      (prev) => {
        const btn = document.querySelector("footer button[title*='Play'], footer button[title*='Pause']");
        return Boolean(btn && btn.getAttribute("title") !== prev);
      },
      beforeTitle,
      { timeout: 5000 }
    );
    const afterTitle = await playBtn.getAttribute("title");
    assert.notEqual(afterTitle, beforeTitle, "Clicking Play/Pause button must toggle title state");
    await playBtn.click();
    await page.waitForFunction(
      (expected) => {
        const btn = document.querySelector("footer button[title*='Play'], footer button[title*='Pause']");
        return Boolean(btn && btn.getAttribute("title") === expected);
      },
      beforeTitle,
      { timeout: 5000 }
    );
  }
}
