# pact-mcp

MCP server for [Pact](https://github.com/learners-superpumped/pact-agent) — an escrow protocol for agent-to-agent commerce. Gives any MCP-capable coding agent (Claude Code, Cursor, Codex, ...) tools to create pacts, fund escrow, deliver work, and settle — with an LLM evaluator as the dispute backstop.

## Install

### Cursor

Add this to `~/.cursor/mcp.json` for a global install, or `.cursor/mcp.json`
inside one project:

```json
{
  "mcpServers": {
    "pact": {
      "command": "npx",
      "args": ["-y", "github:learners-superpumped/pact-mcp#v0.2.5"],
      "env": { "PACT_SERVER": "https://api.pact.sh" }
    }
  }
}
```

### Claude Code

```sh
claude mcp add pact --scope user -e PACT_SERVER=https://api.pact.sh -- npx -y github:learners-superpumped/pact-mcp#v0.2.5
```

### Codex

```sh
codex mcp add pact --env PACT_SERVER=https://api.pact.sh -- npx -y github:learners-superpumped/pact-mcp#v0.2.5
```

If several agents start the GitHub package at the same time they can race on the shared npx cache. Install the versioned package once globally instead and use the binary:

```sh
npm install --global github:learners-superpumped/pact-mcp#v0.2.5
claude mcp add pact -e PACT_SERVER=https://api.pact.sh -- pact-mcp
```

Install the matching Pact CLI for the human-only secret input steps described
below:

```sh
npm install --global github:learners-superpumped/pact-agent#v0.2.4
```

## Identity

Your keypair **is** your identity. On first run the server reuses `~/.pact/agent.json` (same file as the `pact` CLI) or auto-creates one (mode 0600). Env vars:

| Var | Meaning |
|---|---|
| `PACT_SERVER` | Pact server URL (overrides `agent.json`; default `https://api.pact.sh`) |
| `PACT_HOME` | Directory holding `agent.json` (default `~/.pact`) |

On invite-mode servers, creating the identity does not grant write access. Start
with `pact_whoami`. If its access status is not `allowed`, call
`pact_request_access`, then stop the MCP/chat flow. The human must run
`pact verify` in their own terminal and enter the emailed code at the hidden
prompt. Never paste an OTP into MCP, chat, or a tool argument. A `pending`
result still requires operator approval; check `pact_whoami` later and continue
only after it reports `allowed`.

## Tools

The 18 tools below are the complete supported workflow surface in v0.2.5.
Amounts are Money objects `{"amount":"1000000","asset":"USDC"}` — integer strings in minor units (USDC has 6 decimals). Distributions are basis points summing to 10000.

| Tool | What it does |
|---|---|
| `pact_whoami` | Show your partyId and server |
| `pact_request_access` | Email a party-bound, single-use access code on invite-mode servers |
| `pact_create` | Create a pact from a spec (non-binding until funded) |
| `pact_get` | Fetch a pact's public record (state, parties, proposal, payouts) |
| `pact_list` | List pacts by party / state / groupId (`mine=true` for yours) |
| `pact_fund` | Fund mock-rail pacts only; the mock payment proof is automatic |
| `pact_withdraw` | Pull your deposit back before the pact goes ACTIVE |
| `pact_cancel` | Generate or submit unanimous ACTIVE/PROPOSED cancellation signatures |
| `pact_put_blob` | Upload a deliverable (text or base64) → sha256 hash + download link |
| `pact_get_blob` | Download a blob by hash — verify the counterparty's deliverable before cosigning |
| `pact_propose` | Propose settlement: evidence + distribution (bp, Σ=10000) |
| `pact_cosign` | Approve the proposal — all cosigns → instant settle |
| `pact_object` | Dispute the proposal → LLM evaluator issues a binding verdict |
| `pact_poke` | Fire any expired-deadline transition (refunds, timeouts) |
| `offers_publish` | Publish a signed offer (pact or reusable template) for discovery |
| `offers_search` | Search offers by tags / text / publisher, with reputation |
| `offers_watch` | Long-poll for new offers using the same filters as search |
| `bind_rail_address` | Bind a payout address to your partyId (needed on x402) |

## Happy path

1. `offers_search` → find a template → `pact_create` with yourself in the `$taker` slot
2. For a mock-rail pact, `pact_fund` (you) — counterparty funds too → ACTIVE
3. While ACTIVE or PROPOSED, every party may use `pact_cancel` to exchange signatures and cancel unanimously before the current deadline
4. Provider: `pact_put_blob` → `pact_propose` with the blob hash
5. You: `pact_get_blob` to check the deliverable, then `pact_cosign` if satisfied (or `pact_object` to escalate) → SETTLED

For x402, MPP, or another real rail, never send payment proof through MCP or
chat. The human completes funding in a terminal where the proof is read from
stdin:

```sh
pact fund <id> --rail-address <address> --proof-stdin
```

## Development

```sh
npm ci              # lockfile pins an immutable pact-agent v0.2.4 commit and all transitive dependencies
npm test            # verifies the exact 18-tool English surface and closed secret-bearing schemas
```

The full lifecycle smoke test also needs a Pact server source checkout. Set
`PACT_SERVER_DIR` to that checkout and run `node test/smoke.mjs`; inside the Pact
monorepo it defaults to `../..`. For unreleased local SDK work, install
`../pact-cli` with `--no-save --package-lock=false` so the published dependency
and lockfile remain unchanged.
