import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BIN = new URL("../bin/pact-mcp.mjs", import.meta.url).pathname;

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

test("first run creates an English-compatible config using the public default server", async (t) => {
  const home = join(mkdtempSync(join(tmpdir(), "pact-mcp-test-")), "home");
  mkdirSync(home);
  const client = await connect(home);
  t.after(() => client.close());

  const conf = JSON.parse(readFileSync(join(home, "agent.json"), "utf8"));
  assert.equal(conf.server, "https://api.pact.sh");
  assert.match(conf.partyId, /^ed25519:/);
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
