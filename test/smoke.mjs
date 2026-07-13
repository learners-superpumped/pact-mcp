// smoke: 스텁 pact 서버 + MCP stdio 클라이언트 2명(P/B)으로 create→fund×2→put→propose→cosign→SETTLED.
// 실행: cd packages/pact-mcp && npm i --no-save ../pact-cli && node test/smoke.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const SERVER_DIR = process.env.PACT_SERVER_DIR ?? join(PKG, "../..");
const PORT = 8480 + Math.floor(Math.random() * 20);
const URL_ = `http://localhost:${PORT}`;

// 1) 던져버릴 스텁 서버
const srv = spawn("npx", ["tsx", "src/index.ts"], {
  cwd: SERVER_DIR,
  env: { ...process.env, PORT: String(PORT), PACT_DB: join(mkdtempSync(join(tmpdir(), "pact-smoke-")), "pact.db"), PACT_EVALUATOR_MODE: "stub" },
  stdio: "ignore"
});
for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${URL_}/health`)).ok) break;
  } catch {
    if (i > 100) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 200));
  }
}

// 2) MCP 클라이언트 — 신원별 임시 PACT_HOME (agent.json 자동 생성 경로 검증)
async function mcpClient(name) {
  const home = join(mkdtempSync(join(tmpdir(), "pact-mcp-")), "home");
  mkdirSync(home);
  const client = new Client({ name, version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(PKG, "bin/pact-mcp.mjs")],
      env: { ...process.env, PACT_HOME: home, PACT_SERVER: URL_ }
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

// initialize는 connect가 수행 — tools/list 확인
const tools = (await P.listTools()).tools.map((t) => t.name);
for (const t of ["pact_whoami", "pact_create", "pact_get", "pact_list", "pact_fund", "pact_withdraw", "pact_put_blob", "pact_get_blob", "pact_propose", "pact_cosign", "pact_object", "pact_poke", "offers_publish", "offers_search", "bind_rail_address", "pact_request_access", "pact_verify_access"]) {
  assert(tools.includes(t), `missing tool ${t}`);
}

const pid = (await call(P, "pact_whoami")).partyId;
const bid = (await call(B, "pact_whoami")).partyId;
assert(pid.startsWith("ed25519:") && pid !== bid);

// 3) B가 생성 + 펀딩, P가 카운터펀딩 → ACTIVE
const usdc = (n) => ({ amount: String(n), asset: "USDC" });
const pact = await call(B, "pact_create", {
  spec: {
    rail: "mock",
    parties: [
      { party: pid, deposit: usdc(0), bond: usdc(5000), required: true },
      { party: bid, deposit: usdc(100000), bond: usdc(5000), required: true }
    ],
    proposer: pid,
    terms: { spec: "smoke: deliver a text blob" },
    minParties: 2,
    windows: { fund: 3600000, perform: 86400000, object: 3600000 }
  }
});
await call(B, "pact_fund", { pactId: pact.id });
await call(P, "pact_fund", { pactId: pact.id });
assert.equal((await call(P, "pact_get", { pactId: pact.id })).pact.state, "ACTIVE");

// 4) P 납품 → B가 cosign 전에 blob 내용 검증(pact_get_blob) → propose 100% → B cosign → SETTLED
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
