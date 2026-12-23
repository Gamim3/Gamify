import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  GamifyPluginRegistry,
  gamifyPluginRegistry,
  resolveCompanionApiBase,
} from "../lib/pluginRegistry";
import {
  fetchLyricsPlusViaSidecar,
  hasPluginExternalService,
  invokePluginSidecar,
  resolveEffectiveCompanionBase,
} from "../lib/pluginSidecarClient";
import type { ServerConfig } from "../types/music";

const BASE_SERVER: ServerConfig = {
  navidromeUrl: "https://music.example.com",
  companionUrl: "same-origin",
  username: "tester",
  password: "secret",
  demoMode: false,
};

describe("Gamify Plugin API v2 — Same-Origin Discovery & External Sidecar Client", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("resolves same-origin and empty companion URLs cleanly instead of fetching 'same-origin/api/v1/plugins'", () => {
    const resolved = resolveCompanionApiBase("same-origin");
    expect(resolved).toBe(window.location.origin);
    expect(resolveEffectiveCompanionBase("", true)).toBe("http://127.0.0.1:4534");
    expect(resolveEffectiveCompanionBase("https://comp.local/", false)).toBe("https://comp.local");
  });

  it("discovers generic API v2 Companion plugins and rejects unsafe plugin IDs", async () => {
    const registry = new GamifyPluginRegistry();
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(`${window.location.origin}/api/v1/plugins`);
      return new Response(
        JSON.stringify({
          plugins: [
            {
              id: "lyricsplus-mirrors",
              name: "LyricsPlus Mirrors (API v2)",
              version: "2.7.1",
              enabled: true,
              installState: "installed",
              source: "companion",
              permissions: ["companion-proxy"],
              capabilities: ["lyrics"],
              externalService: { baseUrl: "https://lyrics.example.com", hasServerAuth: true },
            },
            {
              id: "../evil-traversal",
              name: "Invalid Plugin ID",
              version: "1.0.0",
              enabled: true,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const discovered = await registry.discoverCompanionPlugins("same-origin", {
      fetchImpl: mockFetch,
    });
    expect(discovered).toHaveLength(1);
    expect(discovered[0].id).toBe("lyricsplus-mirrors");
    expect(registry.isPluginEnabled("lyricsplus-mirrors")).toBe(true);
    expect(registry.listPlugins().some((p) => p.id.includes(".."))).toBe(false);
  });

  it("routes generic invoke and lyricsplus requests through POST /api/v1/plugins/{id}/invoke", async () => {
    gamifyPluginRegistry.upsertSyncedPlugin({
      id: "lyricsplus-mirrors",
      name: "LyricsPlus Mirrors",
      version: "2.7.1",
      source: "companion",
      builtin: false,
      permissions: ["companion-proxy"],
      capabilities: ["lyrics"],
      externalService: { baseUrl: "https://lyrics.example.com" },
    });
    expect(hasPluginExternalService("lyricsplus-mirrors")).toBe(true);

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ url: String(input), body });
      if (String(body.path) === "/health") {
        return new Response(
          JSON.stringify({
            pluginId: "lyricsplus-mirrors",
            ok: true,
            status: 200,
            data: { status: "ok" },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          pluginId: "lyricsplus-mirrors",
          ok: true,
          status: 200,
          data: { lyrics: [{ time: 1000, text: "Hello" }] },
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const healthRes = await invokePluginSidecar<{ status: string }>(
      "lyricsplus-mirrors",
      BASE_SERVER,
      false,
      "/health",
      "GET",
      undefined,
      mockFetch
    );
    expect(healthRes.ok).toBe(true);
    expect(healthRes.data?.status).toBe("ok");

    const lyricsRes = await fetchLyricsPlusViaSidecar(
      BASE_SERVER,
      false,
      { title: "Velvet Horizon", artist: "Kaelen Voss", duration: 200 },
      mockFetch
    );
    expect(lyricsRes).toEqual({ lyrics: [{ time: 1000, text: "Hello" }] });
    expect(calls.every((c) => c.url.includes("/api/v1/plugins/") && c.url.endsWith("/invoke"))).toBe(true);
  });
});
