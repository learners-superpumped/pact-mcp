import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BIN = new URL("../bin/pact-mcp.mjs", import.meta.url).pathname;
const README = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const PACKAGE = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const SHRINKWRAP = JSON.parse(readFileSync(new URL("../npm-shrinkwrap.json", import.meta.url), "utf8"));
const BIN_SOURCE = readFileSync(BIN, "utf8");
const CLIENT_SHA = "4396c800237d84e84c7907e1df7f5a6a54b13e01";
const CLIENT_TARBALL = `https://codeload.github.com/pact-layer/pact-client/tar.gz/${CLIENT_SHA}`;
const EXPECTED_TOOLS = [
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
];

test("release metadata and client-specific install instructions are current", () => {
  assert.equal(PACKAGE.version, "0.2.8");
  assert.match(BIN_SOURCE, /new McpServer\(\{ name: "pact", version: "0\.2\.8" \}\)/);
  assert.equal(PACKAGE.dependencies["pact-client"], CLIENT_TARBALL);
  assert.ok(PACKAGE.files.includes("npm-shrinkwrap.json"));
  assert.equal(SHRINKWRAP.version, "0.2.8");
  assert.equal(SHRINKWRAP.packages[""].version, "0.2.8");
  assert.equal(SHRINKWRAP.packages[""].dependencies["pact-client"], CLIENT_TARBALL);
  assert.equal(SHRINKWRAP.packages["node_modules/pact-client"].version, "0.4.0");
  assert.equal(SHRINKWRAP.packages["node_modules/pact-client"].resolved, CLIENT_TARBALL);
  assert.match(SHRINKWRAP.packages["node_modules/pact-client"].integrity, /^sha512-/);
  assert.equal(existsSync(new URL("../package-lock.json", import.meta.url)), false);

  assert.match(README, /### Cursor[\s\S]+~\/\.cursor\/mcp\.json[\s\S]+pact-mcp#v0\.2\.8/);
  assert.match(README, /### Claude Code[\s\S]+claude mcp add pact --scope user -e PACT_SERVER=https:\/\/api\.pact\.sh -- npx -y github:pact-layer\/pact-mcp#v0\.2\.8/);
  assert.match(README, /### Codex[\s\S]+codex mcp add pact --env PACT_SERVER=https:\/\/api\.pact\.sh -- npx -y github:pact-layer\/pact-mcp#v0\.2\.8/);
  assert.doesNotMatch(README, /Claude Code \/ Cursor \/ Codex all accept this shape/);
  assert.doesNotMatch(README, /pact-mcp#v0\.2\.[0-7]/);
  assert.match(README, /npm install --global github:pact-layer\/pact-client#4396c800237d84e84c7907e1df7f5a6a54b13e01/);
  assert.match(README, new RegExp(CLIENT_SHA));
  assert.doesNotMatch(README, /pact-client#v0\.3\.0|--max-amount 0\.01/);
  assert.match(README, /--max-amount <approved-principal-cap-USD>/);
  assert.match(README, /network fee[\s\S]+hard[\s\S]+0\.01 USDC\.e/i);
  assert.match(README, /no\s+hosted MPP gateway or client API key/);
  assert.match(README, /`pact verify` reads the emailed OTP at a hidden prompt/);
  assert.match(README, /Pact CLI v0\.4\.0 uses a named mppx OS-keychain account for both x402 and MPP/);
  assert.match(README, /PAYMENT-REQUIRED[\s\S]+PAYMENT-SIGNATURE[\s\S]+PAYMENT-RESPONSE/);
  assert.doesNotMatch(README, /--proof-stdin|Base Sepolia|direct-transfer x402/i);
  assert.doesNotMatch(README, /[가-힣]/);
  assert.doesNotMatch(BIN_SOURCE, /[가-힣]/);
});

async function connect(home, env = {}) {
  const client = new Client({ name: "pact-config-test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [BIN],
      env: { ...process.env, PACT_HOME: home, ...env }
    })
  );
  return client;
}

test("first run creates the public config and exposes exactly 19 English-only tools", async (t) => {
  const home = join(mkdtempSync(join(tmpdir(), "pact-mcp-test-")), "home");
  mkdirSync(home);
  const client = await connect(home);
  t.after(() => client.close());

  const conf = JSON.parse(readFileSync(join(home, "agent.json"), "utf8"));
  assert.equal(conf.server, "https://api.pact.sh");
  assert.match(conf.partyId, /^ed25519:/);

  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 19);
  assert.deepEqual(tools.map(({ name }) => name).sort(), EXPECTED_TOOLS);
  for (const tool of tools) {
    assert.match(tool.description ?? "", /\S/, `${tool.name} needs a description`);
    assert.doesNotMatch(JSON.stringify(tool), /[가-힣]/, `${tool.name} exposes Korean text`);
    assert.doesNotMatch(
      JSON.stringify(tool.inputSchema),
      /private.?key|wallet.?secret|payment.?credential|["']otp["']|["']proof["']/i,
      `${tool.name} exposes a secret-bearing input`
    );
  }
  assert.equal(tools.some(({ name }) => /verify|wallet|payment|proof/i.test(name)), false);

  const requestAccess = tools.find(({ name }) => name === "pact_request_access");
  assert.ok(requestAccess);
  assert.match(requestAccess.description, /run `pact verify` in their own terminal/);
  assert.match(requestAccess.description, /Never ask the human to paste an OTP into MCP, chat, or a tool argument/);
  assert.equal(requestAccess.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(requestAccess.inputSchema.properties).sort(), ["email", "useCase"]);
  assert.doesNotMatch(JSON.stringify(requestAccess.inputSchema), /otp/i);

  const fund = tools.find(({ name }) => name === "pact_fund");
  assert.ok(fund);
  assert.match(fund.description, /MCP tool is mock-only/);
  assert.match(fund.description, /Pact CLI v0\.4\.0/);
  assert.match(fund.description, /For x402 or MPP/);
  assert.match(fund.description, /lists that rail and reports it as live, solvent, and treasury-ready/);
  assert.match(fund.description, /derive this party's exact deposit-plus-bond principal/);
  assert.match(fund.description, /--max-amount <approved-principal-cap-USD>/);
  assert.doesNotMatch(fund.description, /--max-amount 0\.01|--max-amount <USD>/);
  assert.match(fund.description, /network-fee ceiling is 0\.01 USDC\.e/);
  assert.match(fund.description, /no hosted MPP gateway or client API key/);
  assert.match(fund.description, /PAYMENT-REQUIRED, PAYMENT-SIGNATURE, and PAYMENT-RESPONSE/);
  assert.doesNotMatch(fund.description, /--proof-stdin|Base Sepolia|direct-transfer/i);
  assert.match(fund.description, /Never paste a payment credential, proof, OTP, or wallet secret into MCP or chat/);
  assert.equal(fund.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(fund.inputSchema.properties), ["pactId"]);
  assert.doesNotMatch(JSON.stringify(fund.inputSchema), /proof|otp/i);

  assert.equal(tools.some(({ name }) => name === "pact_verify_access"), false);
  const rejectedProof = await client.callTool({
    name: "pact_fund",
    arguments: { pactId: "p_test", proof: { secret: "must-not-enter-mcp" } }
  });
  assert.equal(rejectedProof.isError, true);
  assert.match(rejectedProof.content[0].text, /Input validation error.*proof/is);
  assert.doesNotMatch(rejectedProof.content[0].text, /must-not-enter-mcp/);

  const rejectedOtp = await client.callTool({
    name: "pact_request_access",
    arguments: { email: "user@example.com", otp: "123456" }
  });
  assert.equal(rejectedOtp.isError, true);
  assert.match(rejectedOtp.content[0].text, /Input validation error.*otp/is);
  assert.doesNotMatch(rejectedOtp.content[0].text, /123456/);
});

test("PACT_SERVER overrides config and network errors identify the actual host and cause", async (t) => {
  const home = join(mkdtempSync(join(tmpdir(), "pact-mcp-test-")), "home");
  mkdirSync(home);
  writeFileSync(
    join(home, "agent.json"),
    JSON.stringify({ privkey: "01".repeat(32), partyId: "ignored", server: "https://config.invalid" })
  );
  const client = await connect(home, { PACT_SERVER: "https://override.invalid" });
  t.after(() => client.close());

  const response = await client.callTool({ name: "pact_whoami", arguments: {} });
  assert.equal(response.isError, true);
  const result = JSON.parse(response.content[0].text);
  assert.match(result.error, /Pact server https:\/\/override\.invalid/);
  assert.match(result.error, /ENOTFOUND/);
  assert.match(result.error, /override\.invalid/);
  assert.doesNotMatch(result.error, /is the Pact server running/);

  const acceptance = await client.callTool({
    name: "offers_accept",
    arguments: { offerId: "o_test", acceptanceId: "stable-purchase-8" }
  });
  assert.equal(acceptance.isError, true);
  const acceptanceError = JSON.parse(acceptance.content[0].text);
  assert.match(acceptanceError.error, /Offer acceptance stable-purchase-8 has an uncertain response/);
  assert.match(acceptanceError.error, /same acceptanceId/);
  assert.match(acceptanceError.error, /override\.invalid/);
});
