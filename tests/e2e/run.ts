import fs from "node:fs";
import path from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { fileURLToPath } from "node:url";
import { ensureWebBuild, WEB_DIST_INDEX } from "./harness.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const TIER_FILES: Record<string, string> = {
  "1": path.join(__dirname, "tier1-auth-core.test.ts"),
  "2": path.join(__dirname, "tier2-audio-karaoke-parity.test.ts"),
  "3": path.join(__dirname, "tier3-connect-cast-jam.test.ts"),
  "4": path.join(__dirname, "tier4-responsive-6viewports.test.ts"),
  "5": path.join(__dirname, "tier5-adversarial.test.ts"),
};

function parseArgs(argv: string[]) {
  let tier: string | null = null;
  let skipBuild = process.env.EMIFY_E2E_SKIP_BUILD === "1";
  let forceBuild = false;
  let headed = process.env.EMIFY_E2E_HEADED === "1";

  for (const arg of argv) {
    if (arg.startsWith("--tier=")) {
      tier = arg.slice("--tier=".length);
    } else if (arg === "--skip-build") {
      skipBuild = true;
    } else if (arg === "--build") {
      forceBuild = true;
    } else if (arg === "--headed") {
      headed = true;
    }
  }
  return { tier, skipBuild, forceBuild, headed };
}

async function main() {
  const { tier, skipBuild, forceBuild, headed } = parseArgs(process.argv.slice(2));
  const files = tier
    ? (() => {
        const f = TIER_FILES[tier];
        if (!f) throw new Error(`Invalid --tier=${tier}. Expected 1, 2, 3, 4, or 5.`);
        return [f];
      })()
    : [
        TIER_FILES["1"],
        TIER_FILES["2"],
        TIER_FILES["3"],
        TIER_FILES["4"],
        TIER_FILES["5"],
      ];

  if (forceBuild) {
    ensureWebBuild(false);
  } else if (skipBuild || fs.existsSync(WEB_DIST_INDEX)) {
    ensureWebBuild(true);
  } else {
    ensureWebBuild(false);
  }

  delete process.env.EMIFY_E2E_SHARED;
  if (headed) {
    process.env.EMIFY_E2E_HEADED = "1";
  }

  let failed = 0;
  let passed = 0;

  try {
    const stream = run({
      files,
      isolation: "process",
      concurrency: 1,
      timeout: 240_000,
    });

    stream.on("test:pass", () => {
      passed += 1;
    });
    stream.on("test:fail", () => {
      failed += 1;
    });

    const composed = stream.compose(spec);
    composed.pipe(process.stdout);

    await new Promise<void>((resolve, reject) => {
      composed.on("end", () => resolve());
      composed.on("error", reject);
      stream.on("error", reject);
    });
  } catch (err) {
    console.error("[e2e] Runner error:", err);
    failed += 1;
  }

  const exitCode = failed > 0 || passed === 0 ? 1 : 0;
  process.exit(exitCode);
}

await main();
