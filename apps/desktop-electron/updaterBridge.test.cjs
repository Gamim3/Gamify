const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const {
  downloadAndVerifyUpdate,
  verifyEd25519Signature,
} = require("./updaterBridge.cjs");

async function run() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

  const payloadBytes = Buffer.from("gamify-installer-binary-payload-v2.7.1");
  const sha256Hex = crypto.createHash("sha256").update(payloadBytes).digest("hex");
  const validSigB64 = crypto
    .sign(null, Buffer.from(sha256Hex, "utf8"), privateKey)
    .toString("base64");
  const validSigHex = crypto
    .sign(null, Buffer.from(sha256Hex, "utf8"), privateKey)
    .toString("hex");

  // 1. Direct verifyEd25519Signature tests
  assert.equal(
    verifyEd25519Signature({ payload: sha256Hex, signature: validSigB64, publicKeyPem: pubPem }).verified,
    true,
    "Valid base64 Ed25519 signature must pass"
  );
  assert.equal(
    verifyEd25519Signature({ payload: sha256Hex, signature: validSigHex, publicKeyPem: pubPem }).verified,
    true,
    "Valid hex Ed25519 signature must pass"
  );
  assert.equal(
    verifyEd25519Signature({ payload: "tampered-" + sha256Hex, signature: validSigB64, publicKeyPem: pubPem }).verified,
    false,
    "Tampered payload must fail Ed25519 verification"
  );
  assert.equal(
    verifyEd25519Signature({ payload: sha256Hex, signature: "", publicKeyPem: pubPem }).verified,
    false,
    "Missing signature must fail closed"
  );

  // 2. End-to-end downloadAndVerifyUpdate tests against local loopback HTTP server
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.end(payloadBytes);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/Gamify_2.7.1_amd64.deb`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emify-updater-test-"));

  try {
    let openedPath = null;
    const okResult = await downloadAndVerifyUpdate({
      url: baseUrl,
      sha256: sha256Hex,
      filename: "Gamify_2.7.1_amd64.deb",
      signature: validSigB64,
      publicKeyPem: pubPem,
      userDataDir: tmpDir,
      openPath: async (p) => {
        openedPath = p;
      },
    });
    assert.equal(okResult.ok, true);
    assert.equal(okResult.signatureVerified, true);
    assert.equal(openedPath, okResult.filePath);

    // Tampered signature must fail closed, delete file, and NEVER call openPath
    let openedOnBadSig = false;
    await assert.rejects(
      () =>
        downloadAndVerifyUpdate({
          url: baseUrl,
          sha256: sha256Hex,
          filename: "Gamify_2.7.1_bad.deb",
          signature: Buffer.alloc(64, 0xaa).toString("base64"),
          publicKeyPem: pubPem,
          userDataDir: tmpDir,
          openPath: async () => {
            openedOnBadSig = true;
          },
        }),
      /Update signature verification failed/
    );
    assert.equal(openedOnBadSig, false);
    assert.equal(fs.existsSync(path.join(tmpDir, "updates-cache", "Gamify_2.7.1_bad.deb")), false);

    // Missing signature when pubkey is configured must fail closed
    await assert.rejects(
      () =>
        downloadAndVerifyUpdate({
          url: baseUrl,
          sha256: sha256Hex,
          filename: "Gamify_2.7.1_missing.deb",
          publicKeyPem: pubPem,
          userDataDir: tmpDir,
          openPath: async () => {
            openedOnBadSig = true;
          },
        }),
      /Update signature verification failed/
    );
    assert.equal(openedOnBadSig, false);

    // Signed manifest payload (SHA256SUMS.txt style) must pass when digest matches and fail when tampered
    const manifest = `${sha256Hex}  Gamify_2.7.1_amd64.deb\n`;
    const manifestSig = crypto
      .sign(null, Buffer.from(manifest, "utf8"), privateKey)
      .toString("base64");
    const manifestRes = await downloadAndVerifyUpdate({
      url: baseUrl,
      sha256: sha256Hex,
      filename: "Gamify_2.7.1_manifest.deb",
      signature: manifestSig,
      signaturePayload: manifest,
      publicKeyPem: pubPem,
      userDataDir: tmpDir,
      openPath: async () => {},
    });
    assert.equal(manifestRes.ok, true);
    assert.equal(manifestRes.signatureVerified, true);

    await assert.rejects(
      () =>
        downloadAndVerifyUpdate({
          url: baseUrl,
          sha256: sha256Hex,
          filename: "Gamify_2.7.1_tampered_manifest.deb",
          signature: manifestSig,
          signaturePayload: manifest + "# tampered\n",
          publicKeyPem: pubPem,
          userDataDir: tmpDir,
          openPath: async () => {},
        }),
      /Update signature verification failed/
    );

    console.log("updaterBridge Ed25519 smoke test: ALL PASSED");
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
