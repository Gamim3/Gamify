import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NATIVE_EXTENSION_CAPABILITIES,
  getNativeExtensionHost,
  invokeNativeExtension,
  isNativeExtensionHostSupported,
  isValidNativeExtensionCapability,
  listNativeExtensions,
  nativeExtensionHost,
  type NativeExtensionManifest,
} from "../lib/nativeExtensionHost";

type MutableWindow = Record<string, unknown>;

function clearNativeGlobals(): void {
  const w = window as unknown as MutableWindow;
  delete w.__GAMIFY_NATIVE__;
  delete w.__GAMIFY_NATIVE_EXTENSIONS__;
  delete w.__EMIFY_ELECTRON__;
  delete w.__TAURI__;
  delete w.__TAURI_INTERNALS__;
}

describe("v2.6.0 Native Extension Host IPC seam", () => {
  afterEach(() => {
    clearNativeGlobals();
    vi.restoreAllMocks();
  });

  it("exposes the full typed capability set and validates capabilities", () => {
    expect(NATIVE_EXTENSION_CAPABILITIES).toEqual([
      "rust-dsp",
      "hardware-dac",
      "os-media",
      "local-sidecar",
      "android-auto",
      "wear-os",
    ]);

    for (const cap of NATIVE_EXTENSION_CAPABILITIES) {
      expect(isValidNativeExtensionCapability(cap)).toBe(true);
    }
    expect(isValidNativeExtensionCapability("arbitrary-shell")).toBe(false);
    expect(isValidNativeExtensionCapability(123)).toBe(false);
    expect(isValidNativeExtensionCapability(null)).toBe(false);
  });

  it("gates Web runtime cleanly and returns safe unsupported results", async () => {
    clearNativeGlobals();

    expect(isNativeExtensionHostSupported()).toBe(false);
    expect(nativeExtensionHost.platform).toBe("web");
    expect(nativeExtensionHost.isSupported).toBe(false);

    const list = await listNativeExtensions();
    expect(list).toEqual([]);

    const res = await invokeNativeExtension("rust.autoeq", "applyProfile", {
      profileId: "harman-2019",
    });
    expect(res).toMatchObject({
      ok: false,
      status: "unsupported",
      extensionId: "rust.autoeq",
      method: "applyProfile",
      platform: "web",
    });
    expect(res.error).toBeTruthy();
  });

  it("lists and invokes native extensions over Electron preload bridge", async () => {
    const invokeSpy = vi.fn(async (id: string, method: string, payload?: Record<string, unknown>) => ({
      applied: true,
      id,
      method,
      gainDb: payload?.gainDb,
    }));

    (window as unknown as MutableWindow).__GAMIFY_NATIVE__ = {
      platform: "electron",
      isDesktop: true,
      extensions: {
        list: vi.fn(async () => [
          {
            id: "rust.parametric-eq",
            name: "Native Parametric EQ",
            version: "1.0.0",
            capabilities: ["rust-dsp", "not-a-real-cap"],
            platforms: ["electron", "tauri_desktop"],
            methods: ["setBands", "reset"],
            builtin: true,
          },
          // Duplicate ID should be deduplicated
          {
            id: "rust.parametric-eq",
            name: "Duplicate",
            version: "2.0.0",
            capabilities: ["rust-dsp"],
          },
          // Malformed entry should be ignored
          { id: "", name: "Invalid" },
        ]),
        invoke: invokeSpy,
      },
    };

    const host = getNativeExtensionHost();
    expect(host.platform).toBe("electron");
    expect(host.isSupported).toBe(true);

    const manifests: NativeExtensionManifest[] = await host.listNativeExtensions();
    expect(manifests).toHaveLength(1);
    expect(manifests[0]).toMatchObject({
      id: "rust.parametric-eq",
      name: "Native Parametric EQ",
      version: "1.0.0",
      capabilities: ["rust-dsp"],
      platforms: ["electron", "tauri_desktop"],
      methods: ["setBands", "reset"],
      builtin: true,
      available: true,
    });

    const invokeRes = await host.invokeNativeExtension<{ applied: boolean; gainDb: number }>(
      "rust.parametric-eq",
      "setBands",
      { gainDb: 2.5 }
    );
    expect(invokeSpy).toHaveBeenCalledWith("rust.parametric-eq", "setBands", { gainDb: 2.5 });
    expect(invokeRes).toEqual({
      ok: true,
      status: "ok",
      extensionId: "rust.parametric-eq",
      method: "setBands",
      platform: "electron",
      data: {
        applied: true,
        id: "rust.parametric-eq",
        method: "setBands",
        gainDb: 2.5,
      },
    });
  });

  it("handles missing bridge transport, validation errors, and not_found cleanly on native runtimes", async () => {
    // Electron without extensions transport falls back to unsupported
    (window as unknown as MutableWindow).__GAMIFY_NATIVE__ = {
      platform: "electron",
      isDesktop: true,
    };

    expect(await listNativeExtensions()).toEqual([]);
    const noTransportRes = await invokeNativeExtension("dac.exclusive", "probe");
    expect(noTransportRes.ok).toBe(false);
    expect(noTransportRes.status).toBe("unsupported");

    // Validation error on empty id/method
    const invalidRes = await invokeNativeExtension("   ", "probe");
    expect(invalidRes.ok).toBe(false);
    expect(invalidRes.status).toBe("error");

    // not_found error mapping
    (window as unknown as MutableWindow).__GAMIFY_NATIVE__ = {
      platform: "electron",
      isDesktop: true,
      extensions: {
        invoke: vi.fn(async () => {
          throw new Error("Unknown extension: wear.tile");
        }),
      },
    };
    const missingRes = await invokeNativeExtension("wear.tile", "sync");
    expect(missingRes.ok).toBe(false);
    expect(missingRes.status).toBe("not_found");
  });

  it("routes Tauri desktop/mobile IPC calls through invoke and handles missing commands gracefully", async () => {
    const tauriInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "native_extensions_list") {
        return [
          {
            id: "os.media-controls",
            name: "OS Media Controls",
            version: "2.6.0",
            capabilities: ["os-media", "android-auto", "wear-os"],
          },
        ];
      }
      if (cmd === "native_extensions_invoke") {
        if (args?.id === "unimplemented.cmd") {
          throw new Error("Command native_extensions_invoke not found");
        }
        return { synced: true, method: args?.method };
      }
      return [];
    });

    (window as unknown as MutableWindow).__TAURI__ = {
      core: { invoke: tauriInvoke },
    };

    expect(isNativeExtensionHostSupported()).toBe(true);
    const list = await listNativeExtensions();
    expect(list).toHaveLength(1);
    expect(list[0].capabilities).toEqual(["os-media", "android-auto", "wear-os"]);

    const okRes = await invokeNativeExtension<{ synced: boolean; method: string }>(
      "os.media-controls",
      "updateMetadata",
      { title: "Test Track" }
    );
    expect(tauriInvoke).toHaveBeenCalledWith("native_extensions_invoke", {
      id: "os.media-controls",
      method: "updateMetadata",
      payload: { title: "Test Track" },
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.status).toBe("ok");
    expect(okRes.data).toEqual({ synced: true, method: "updateMetadata" });

    const unsupportedCmdRes = await invokeNativeExtension("unimplemented.cmd", "ping");
    expect(unsupportedCmdRes.ok).toBe(false);
    expect(unsupportedCmdRes.status).toBe("unsupported");
  });
});
