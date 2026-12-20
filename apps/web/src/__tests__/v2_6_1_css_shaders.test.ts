import { createElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioVisualizer } from "../components/AudioVisualizer";
import {
  applyCustomCss,
  clearCustomCss,
  CUSTOM_CSS_MAX_BYTES,
  CUSTOM_CSS_PRESETS,
  CUSTOM_CSS_STORAGE_KEY,
  CUSTOM_CSS_STYLE_ID,
  loadCustomCss,
  sanitizeCustomCss,
  saveCustomCss,
} from "../lib/customCssTheme";
import {
  extractAudioUniforms,
  getShaderPreset,
  initWebGL2ShaderRenderer,
  loadSavedShaderPreset,
  SHADER_PRESET_IDS,
  SHADER_PRESETS,
} from "../lib/webglShaders";

afterEach(() => {
  document.getElementById(CUSTOM_CSS_STYLE_ID)?.remove();
});

describe("v2.6.1 Custom CSS Theme sanitizer & persistence", () => {
  it("preserves safe custom CSS rules and custom properties", () => {
    const safeCss = `:root { --gamify-accent: #22d3ee; }
body { background-image: linear-gradient(135deg, #090d16, #131c2e); border-radius: 12px; }`;
    const res = sanitizeCustomCss(safeCss);
    expect(res.css).toBe(safeCss);
    expect(res.strippedReasons).toEqual([]);
    expect(res.truncated).toBe(false);
    expect(res.wasModified).toBe(false);
  });

  it("strips @import and @charset rules", () => {
    const malicious = `@charset "utf-8";
@import url("https://evil.example/track.css");
@import "other.css";
body { color: #fff; }`;
    const res = sanitizeCustomCss(malicious);
    expect(res.css).not.toMatch(/@import/i);
    expect(res.css).not.toMatch(/@charset/i);
    expect(res.css).toContain("body { color: #fff; }");
    expect(res.strippedReasons).toContain("@import");
    expect(res.strippedReasons).toContain("@charset");
  });

  it("strips CSS comments used to hide bypass keywords", () => {
    const obfuscated = `@im/*split*/port "https://evil.example/x.css";
.a { width: exp/*x*/ression(alert(1)); background: u/*y*/rl(https://evil.example/p.png); }
/* unclosed comment tail`;
    const res = sanitizeCustomCss(obfuscated);
    expect(res.css).not.toMatch(/@import/i);
    expect(res.css).not.toMatch(/expression/i);
    expect(res.css).not.toMatch(/https:\/\//i);
    expect(res.css).not.toContain("/*");
    expect(res.strippedReasons).toContain("CSS comments");
  });

  it("blocks url(...) with http:, https:, //, javascript:, and data: schemes", () => {
    const vectors = `
      .a { background: url(https://tracker.example/pixel.gif); }
      .b { background: url('http://tracker.example/pixel.gif'); }
      .c { background: url("//tracker.example/pixel.gif"); }
      .d { background: url(javascript:alert(1)); }
      .e { background: url("DATA:text/html,<script>alert(1)</script>"); }
    `;
    const res = sanitizeCustomCss(vectors);
    expect(res.css).not.toMatch(/url\s*\(/i);
    expect(res.css).not.toMatch(/tracker\.example/i);
    expect(res.css).not.toMatch(/javascript:/i);
    expect(res.css).not.toMatch(/data:/i);
    expect(res.strippedReasons).toContain("blocked url()");
  });

  it("neutralizes hex-escaped and backslash-escaped obfuscations (\\69mport, u\\72l, \\65xpression)", () => {
    const hexBypass = `@\\69mport "https://evil.example/a.css";
@\\000069 mport "https://evil.example/b.css";
.x { background: u\\72l(\\68\\74\\74\\70s://evil.example/p.png); }
.y { width: \\65xpression(alert(1)); }
.z { -moz-\\62inding: url(https://evil.example/xbl.xml); }`;
    const res = sanitizeCustomCss(hexBypass);
    expect(res.css).not.toMatch(/@import/i);
    expect(res.css).not.toMatch(/evil\.example/i);
    expect(res.css).not.toMatch(/expression/i);
    expect(res.css).not.toMatch(/-moz-binding/i);
    expect(res.strippedReasons).toContain("escape obfuscation");
  });

  it("blocks hex-escaped comments inside url() and external URLs inside image-set()", () => {
    const vectors = `
      .a { background: url(\\2f\\2a\\2a\\2f"https://evil.example/x"); }
      .b { background-image: image-set("https://evil.example/a.png" 1x); }
      .c { background-image: -webkit-image-set("//evil.example/b.png" 2x, url("https://evil.example/c.png") 1x); }
    `;
    const res = sanitizeCustomCss(vectors);
    expect(res.css).not.toMatch(/evil\.example/i);
    expect(res.css).not.toMatch(/url\s*\(/i);
    expect(res.css).not.toMatch(/image-set\s*\(/i);
    expect(res.css).not.toContain("/*");
    expect(res.strippedReasons).toContain("CSS comments");
    expect(res.strippedReasons).toContain("blocked url()");
    expect(res.strippedReasons).toContain("blocked image-set()");
  });

  it("strips nested expression(), -moz-binding, behavior, and </style> breakouts", () => {
    const vectors = `.a { width: expression(alert(String.fromCharCode(88))); -moz-binding: url("xbl.xml"); behavior: url("xss.htc"); }
</style><script>alert(1)</script>`;
    const res = sanitizeCustomCss(vectors);
    expect(res.css).not.toMatch(/expression\s*\(/i);
    expect(res.css).not.toMatch(/-moz-binding/i);
    expect(res.css).not.toMatch(/\bbehavior\s*:/i);
    expect(res.css).not.toMatch(/<\/style/i);
    expect(res.strippedReasons).toContain("expression()");
    expect(res.strippedReasons).toContain("-moz-binding");
    expect(res.strippedReasons).toContain("</style> tag");
  });

  it("enforces the 32 KB maximum stylesheet length cap", () => {
    const oversized = `.x { color: red; }\n`.repeat(3000);
    expect(oversized.length).toBeGreaterThan(CUSTOM_CSS_MAX_BYTES);
    const res = sanitizeCustomCss(oversized);
    expect(res.truncated).toBe(true);
    expect(res.byteLength).toBeLessThanOrEqual(CUSTOM_CSS_MAX_BYTES);
    expect(res.strippedReasons).toContain("32 KB limit exceeded (truncated)");
  });

  it("provides 3 built-in starter presets that pass sanitization cleanly", () => {
    expect(CUSTOM_CSS_PRESETS.map((p) => p.name)).toEqual([
      "Cyber Glass",
      "Warm Vinyl",
      "Minimal Mono",
    ]);
    for (const preset of CUSTOM_CSS_PRESETS) {
      const res = sanitizeCustomCss(preset.css);
      expect(res.strippedReasons).toEqual([]);
      expect(res.truncated).toBe(false);
      expect(res.css.trim().length).toBeGreaterThan(20);
    }
  });

  it("saves, loads, applies into <style id='gamify-custom-css'>, and clears cleanly", () => {
    const saved = saveCustomCss(`@import "bad.css";\n:root { --gamify-accent: #10b981; }`);
    expect(saved.css).not.toMatch(/@import/i);
    expect(localStorage.getItem(CUSTOM_CSS_STORAGE_KEY)).toBe(saved.css);

    const styleEl = document.getElementById(CUSTOM_CSS_STYLE_ID);
    expect(styleEl).not.toBeNull();
    expect(styleEl?.tagName.toLowerCase()).toBe("style");
    expect(styleEl?.textContent).toContain("--gamify-accent: #10b981");

    expect(loadCustomCss()).toBe(saved.css);

    clearCustomCss();
    expect(localStorage.getItem(CUSTOM_CSS_STORAGE_KEY)).toBeNull();
    expect(document.getElementById(CUSTOM_CSS_STYLE_ID)).toBeNull();

    // applyCustomCss() with empty storage leaves no style element
    applyCustomCss();
    expect(document.getElementById(CUSTOM_CSS_STYLE_ID)).toBeNull();
  });
});

describe("v2.6.1 WebGL2 audio-reactive shader registry & visualizer fallback", () => {
  it("registers all 6 MilkDrop/Butterchurn-style WebGL2 fragment shaders with required uniforms", () => {
    expect(SHADER_PRESET_IDS).toEqual([
      "plasma-vortex",
      "neon-tunnel",
      "solar-mandala",
      "cyber-grid",
      "liquid-aurora",
      "fractal-pulse",
    ]);
    expect(SHADER_PRESETS).toHaveLength(6);

    const requiredUniforms = [
      "u_time",
      "u_resolution",
      "u_bass",
      "u_mid",
      "u_treble",
      "u_energy",
    ];
    for (const preset of SHADER_PRESETS) {
      expect(preset.fragmentSource).toContain("#version 300 es");
      for (const uniform of requiredUniforms) {
        expect(preset.fragmentSource).toContain(uniform);
      }
    }

    expect(getShaderPreset("cyber-grid").id).toBe("cyber-grid");
    expect(getShaderPreset("non-existent-id").id).toBe("plasma-vortex");
  });

  it("returns null safely from initWebGL2ShaderRenderer when WebGL2 is unavailable or throws", () => {
    const canvas = document.createElement("canvas");
    expect(initWebGL2ShaderRenderer(canvas, "plasma-vortex")).toBeNull();

    vi.spyOn(canvas, "getContext").mockImplementation(() => {
      throw new Error("WebGL2 blocked");
    });
    expect(initWebGL2ShaderRenderer(canvas, "neon-tunnel")).toBeNull();
  });

  it("computes normalized [0..1] audio uniforms for live FFT and synthetic/idle modes", () => {
    const fft = new Uint8Array(64);
    fft.fill(255, 0, 10); // high bass
    fft.fill(128, 10, 32); // medium mid
    fft.fill(64, 32, 64); // low treble

    const live = extractAudioUniforms(fft, true, 1.0);
    expect(live.bass).toBeGreaterThan(0.9);
    expect(live.mid).toBeGreaterThan(0.4);
    expect(live.treble).toBeGreaterThan(0.2);
    expect(live.energy).toBeGreaterThan(0.5);
    expect(live.energy).toBeLessThanOrEqual(1);

    const synthetic = extractAudioUniforms(null, true, 1.5);
    expect(synthetic.energy).toBeGreaterThan(0.15);
    expect(synthetic.energy).toBeLessThanOrEqual(1);

    const idle = extractAudioUniforms(null, false, 0.5);
    expect(idle.energy).toBeGreaterThan(0);
    expect(idle.energy).toBeLessThan(0.25);
  });

  it("renders AudioVisualizer in shader mode with 6 preset buttons and falls back gracefully to 2D canvas", () => {
    const { container } = render(createElement(AudioVisualizer, { mode: "shader", isPlaying: true }));

    const wrapper = container.querySelector('[data-visualizer-mode="shader"]');
    expect(wrapper).not.toBeNull();
    // JSDOM has no WebGL2, so it must fall back cleanly to 2D canvas
    expect(wrapper?.getAttribute("data-visualizer-fallback")).toBe("2d");

    for (const preset of SHADER_PRESETS) {
      expect(screen.getByRole("button", { name: preset.shortName })).toBeInTheDocument();
    }

    const auroraBtn = screen.getByRole("button", { name: "Aurora" });
    fireEvent.click(auroraBtn);
    expect(auroraBtn).toHaveAttribute("aria-pressed", "true");
    expect(loadSavedShaderPreset()).toBe("liquid-aurora");
  });
});
