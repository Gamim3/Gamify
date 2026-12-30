#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

function loadEsbuild() {
  const candidatePaths = [
    __dirname,
    path.resolve(__dirname, "../web"),
    path.resolve(__dirname, "../.."),
    path.resolve(__dirname, "../../node_modules/.pnpm/node_modules"),
  ];
  for (const base of candidatePaths) {
    try {
      const resolved = require.resolve("esbuild", { paths: [base] });
      return require(resolved);
    } catch {
      // try next candidate
    }
  }
  // Fallback scan inside pnpm virtual store
  const pnpmDir = path.resolve(__dirname, "../../node_modules/.pnpm");
  if (fs.existsSync(pnpmDir)) {
    for (const entry of fs.readdirSync(pnpmDir)) {
      if (entry.startsWith("esbuild@")) {
        const candidate = path.join(pnpmDir, entry, "node_modules", "esbuild");
        if (fs.existsSync(candidate)) {
          return require(candidate);
        }
      }
    }
  }
  throw new Error(
    "esbuild not found in workspace node_modules. Run `pnpm install` from the repository root."
  );
}

async function main() {
  const esbuild = loadEsbuild();
  const outDir = path.join(__dirname, "dist-headless");
  const outfile = path.join(outDir, "headlessMyxerFlow.cjs");
  fs.mkdirSync(outDir, { recursive: true });

  const myxerSrc = path.resolve(__dirname, "../web/src/lib/myxerEngine.ts");
  const flowSrc = path.resolve(__dirname, "../web/src/lib/smartQueueFlowEngine.ts");
  if (!fs.existsSync(myxerSrc)) {
    throw new Error(`Missing source file: ${myxerSrc}`);
  }
  if (!fs.existsSync(flowSrc)) {
    throw new Error(`Missing source file: ${flowSrc}`);
  }

  const entrySource = [
    `export { computeMyxerPlan, sanitizeMyxerTuning } from ${JSON.stringify(myxerSrc)};`,
    `export { buildFlowQueueBatch } from ${JSON.stringify(flowSrc)};`,
  ].join("\n");

  await esbuild.build({
    stdin: {
      contents: entrySource,
      resolveDir: path.resolve(__dirname, "../web/src/lib"),
      loader: "ts",
      sourcefile: "headless-myxer-flow-entry.ts",
    },
    outfile,
    platform: "node",
    format: "cjs",
    target: "node20",
    bundle: true,
    minify: true,
    logLevel: "warning",
  });

  const stat = fs.statSync(outfile);
  console.log(
    `[buildHeadlessMyxer] Built ${path.relative(__dirname, outfile)} (${(stat.size / 1024).toFixed(1)} KiB)`
  );
}

main().catch((err) => {
  console.error("[buildHeadlessMyxer] Build failed:", err);
  process.exit(1);
});
