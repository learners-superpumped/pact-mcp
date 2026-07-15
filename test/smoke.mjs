// Smoke: stub Pact server + two MCP stdio clients (P/B): create→fund×2→put→propose→cosign→SETTLED.
// Run: cd packages/pact-mcp && npm i --no-save ../pact-cli && node test/smoke.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { generateKeypair } from "pact-client";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const SERVER_DIR = process.env.PACT_SERVER_DIR ?? join(PKG, "../..");
const PORT = 8480 + Math.floor(Math.random() * 20);
const URL_ = `http://localhost:${PORT}`;
const TREASURY_PARTY = generateKeypair(Buffer.alloc(32, 0x22)).partyId;
const BASE_ENV = Object.fromEntries(
  ["PATH", "HOME", "TMPDIR", "SystemRoot"].flatMap((name) =>
    process.env[name] === undefined ? [] : [[name, process.env[name]]]
  )
);

// 1) Disposable stub server.
const srv = spawn("npx", ["tsx", "src/index.ts"], {
  cwd: SERVER_DIR,
  env: {
    ...BASE_ENV,
    NODE_ENV: "test",
    PACT_ENV: "test",
    RAIL: "mock",
    PACT_ACCESS_MODE: "open",
    PORT: String(PORT),
    PACT_DB: join(mkdtempSync(join(tmpdir(), "pact-smoke-")), "pact.db"),
    PACT_EVALUATOR_MODE: "stub",
    PACT_EVALUATOR_SK: "11".repeat(32),
    PACT_TREASURY_PARTY: TREASURY_PARTY
  },
  stdio: ["ignore", "pipe", "pipe"]
});
let serverLogs = "";
for (const stream of [srv.stdout, srv.stderr]) {
  stream.on("data", (chunk) => {
    serverLogs = (serverLogs + chunk.toString()).slice(-8000);
  });
}
for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${URL_}/health`)).ok) break;
  } catch {
    if (srv.exitCode !== null) throw new Error(`server exited ${srv.exitCode}: ${serverLogs}`);
    if (i > 100) throw new Error(`server did not start: ${serverLogs}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

// 2) One temporary PACT_HOME per MCP identity, exercising automatic agent.json creation.
async function mcpClient(name) {
  const home = join(mkdtempSync(join(tmpdir(), "pact-mcp-")), "home");
  mkdirSync(home);
  const client = new Client({ name, version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(PKG, "bin/pact-mcp.mjs")],
      env: { ...BASE_ENV, PACT_HOME: home, PACT_SERVER: URL_ }
    })
  );
  return client;
}
const call = async (c, name, args = {}) => {
  const res = await c.callTool({ name, arguments: args });
  const out = JSON.parse(res.content[0].text);
  assert(!res.isError, `${name} failed: ${res.content[0].text}`);
  return out;
};

const P = await mcpClient("provider");
const B = await mcpClient("buyer");

// connect performs initialize; verify the advertised tool list.
const tools = (await P.listTools()).tools.map((t) => t.name).sort();
assert.equal(tools.length, 19);
assert.deepEqual(tools, [
  "bind_rail_address",
  "offers_accept",
  "offers_publish",
  "offers_search",
  "offers_watch",
  "pact_cancel",
  "pact_cosign",
  "pact_create",
  "pact_fund",
  "pact_get",
  "pact_get_blob",
  "pact_list",
  "pact_object",
  "pact_poke",
  "pact_propose",
  "pact_put_blob",
  "pact_request_access",
  "pact_whoami",
  "pact_withdraw"
]);

const pid = (await call(P, "pact_whoami")).partyId;
const bid = (await call(B, "pact_whoami")).partyId;
assert(pid.startsWith("ed25519:") && pid !== bid);

// Unanimous cancellation uses one route-bound signature from every party.
const cancelExpiresAt = Date.now() + 60_000;
const cancelPact = await call(B, "pact_create", {
  spec: {
    rail: "mock",
    parties: [
      { party: pid, deposit: { amount: "0", asset: "USDC" }, bond: { amount: "5000", asset: "USDC" }, required: true },
      { party: bid, deposit: { amount: "100000", asset: "USDC" }, bond: { amount: "5000", asset: "USDC" }, required: true }
    ],
    proposer: pid,
    terms: { spec: "smoke: cancel unanimously" },
    minParties: 2,
    windows: { fund: 3600000, perform: 86400000, object: 3600000 }
  }
});
await call(B, "pact_fund", { pactId: cancelPact.id });
await call(P, "pact_fund", { pactId: cancelPact.id });
assert.equal((await call(P, "pact_get", { pactId: cancelPact.id })).pact.state, "ACTIVE");
const pCancel = await call(P, "pact_cancel", { pactId: cancelPact.id, expiresAt: cancelExpiresAt });
const bCancel = await call(B, "pact_cancel", { pactId: cancelPact.id, expiresAt: cancelExpiresAt });
assert.equal(pCancel.stateNonce, bCancel.stateNonce);
const cancelled = await call(B, "pact_cancel", {
  pactId: cancelPact.id,
  expiresAt: cancelExpiresAt,
  signatures: [pCancel.signature, bCancel.signature]
});
assert.equal(cancelled.pact.state, "CANCELLED");

// 3) P publishes fixed sale terms; B discovers and accepts without copying them.
const usdc = (n) => ({ amount: String(n), asset: "USDC" });
const published = await call(P, "offers_publish", {
  template: {
    rail: "mock",
    price: usdc(100000),
    buyerBond: usdc(5000),
    sellerBond: usdc(5000),
    terms: { spec: "smoke: deliver a text blob" },
    windows: { fund: 3600000, perform: 86400000, object: 3600000 }
  },
  inventory: 1,
  tags: ["smoke", "text"],
  text: "One text deliverable"
});
const offers = await call(B, "offers_search", { tags: ["smoke"] });
assert.equal(offers.length, 1);
assert.equal(offers[0].offerId, published.offer.offerId);
const accepted = await call(B, "offers_accept", {
  offerId: offers[0].offerId,
  acceptanceId: "mcp-smoke"
});
const pact = accepted.pact;
assert.equal(pact.sourceOffer.id, offers[0].offerId);
assert.equal(pact.sourceOffer.hash, offers[0].offerHash);
assert.equal(pact.parties.find((party) => party.party === bid).deposit.amount, "100000");
assert.equal(pact.terms.spec, "smoke: deliver a text blob");
await call(B, "pact_fund", { pactId: pact.id });
await call(P, "pact_fund", { pactId: pact.id });
assert.equal((await call(P, "pact_get", { pactId: pact.id })).pact.state, "ACTIVE");

// 4) P delivers; B verifies the blob before cosigning → SETTLED.
const { hash } = await call(P, "pact_put_blob", { pactId: pact.id, text: "deliverable v1" });
await call(P, "pact_propose", { pactId: pact.id, distribution: [{ party: pid, bp: 10000 }], blobs: [hash], note: "done" });
const blob = await call(B, "pact_get_blob", { pactId: pact.id, hash });
assert.equal(blob.text, "deliverable v1");
assert.equal(blob.encoding, "utf-8");
assert.equal(blob.size, "deliverable v1".length);
assert(!blob.truncated);
await call(B, "pact_cosign", { pactId: pact.id });

const fin = await call(B, "pact_get", { pactId: pact.id });
assert.equal(fin.pact.state, "SETTLED");
assert.equal(fin.pact.settlement.path, "cosign");
console.log("SMOKE OK —", pact.id, fin.pact.state, JSON.stringify(fin.payouts));

await P.close();
await B.close();
srv.kill();
process.exit(0);
