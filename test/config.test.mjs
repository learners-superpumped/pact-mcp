import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BIN = new URL("../bin/pact-mcp.mjs", import.meta.url).pathname;
const EXPECTED_TOOLS = [
  "bind_rail_address",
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

test("first run creates the public config and exposes exactly 18 English-only tools", async (t) => {
  const home = join(mkdtempSync(join(tmpdir(), "pact-mcp-test-")), "home");
  mkdirSync(home);
  const client = await connect(home);
  t.after(() => client.close());

  const conf = JSON.parse(readFileSync(join(home, "agent.json"), "utf8"));
  assert.equal(conf.server, "https://api.pact.sh");
  assert.match(conf.partyId, /^ed25519:/);

  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 18);
  assert.deepEqual(tools.map(({ name }) => name).sort(), EXPECTED_TOOLS);
  for (const tool of tools) {
    assert.match(tool.description ?? "", /\S/, `${tool.name} needs a description`);
    assert.doesNotMatch(JSON.stringify(tool), /[가-힣]/, `${tool.name} exposes Korean text`);
  }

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
  assert.match(fund.description, /pact fund <id> --rail-address <address> --proof-stdin/);
  assert.match(fund.description, /Never paste a payment proof into MCP or chat/);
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
});
