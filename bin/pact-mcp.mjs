#!/usr/bin/env node
// pact-mcp — Pact escrow를 MCP 도구로 노출하는 stdio 서버. 신원: ~/.pact/agent.json (없으면 자동 생성).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { PactClient, generateKeypair, sha256Hex } from "pact-agent";

const CONF_DIR = process.env.PACT_HOME ?? join(homedir(), ".pact");
const CONF = join(CONF_DIR, "agent.json");

function loadOrInitConf() {
  if (!existsSync(CONF)) {
    // CLI `pact init`과 동일 포맷 — 키 = 신원, 0600
    const k = generateKeypair();
    mkdirSync(CONF_DIR, { recursive: true });
    writeFileSync(
      CONF,
      JSON.stringify(
        {
          privkey: Buffer.from(k.privkey).toString("hex"),
          partyId: k.partyId,
          server: process.env.PACT_SERVER ?? "https://api.pact.sh"
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
  }
  return JSON.parse(readFileSync(CONF, "utf8"));
}

const conf = loadOrInitConf();
const SERVER = process.env.PACT_SERVER ?? conf.server ?? "https://api.pact.sh";
const client = new PactClient({ server: SERVER, privkey: conf.privkey });

const server = new McpServer({ name: "pact", version: "0.2.1" });

const j = (v) => ({ content: [{ type: "text", text: JSON.stringify(v, null, 2) }] });
// SDK http 응답 {status, body} → 200 아니면 isError로 표시
const r = (res) => (res.status === 200 ? j(res.body) : { ...j({ status: res.status, ...res.body }), isError: true });
// 핸들러 throw → {error} JSON으로 통일. fetch failed는 server와 blob storage 모두 가능.
const h = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (e) {
    let error = e?.message ?? String(e);
    if (error.includes("fetch failed")) {
      const cause = e?.cause?.code ? ` Cause: ${e.cause.code}${e.cause.hostname ? ` (${e.cause.hostname})` : ""}.` : "";
      error = `Network request failed while using Pact server ${SERVER}. Check PACT_SERVER, server availability, DNS, and any signed blob URL.${cause}`;
    }
    return { ...j({ error }), isError: true };
  }
};

const pactId = z.string().describe("Pact id, e.g. p_01ABC... (returned by pact_create / pact_list)");
const MONEY = 'Money = {"amount":"1000000","asset":"USDC"} — amount is an integer string in minor units (USDC has 6 decimals, so "1000000" = 1 USDC).';

server.registerTool(
  "pact_whoami",
  {
    description:
      "Show this agent's Pact identity (partyId = ed25519:<base58 pubkey>) and the server URL in use. The keypair lives in ~/.pact/agent.json and is auto-created on first run."
  },
  h(async () => j({ partyId: client.partyId, server: SERVER, config: CONF, access: await client.accessStatus() }))
);

server.registerTool(
  "pact_request_access",
  {
    description:
      'On invite-mode servers, write calls fail with 403 {"error":"access_required"} until this partyId is allowed. ' +
      "Call this with a contact email — the server emails a 6-digit code (single-use, 10 min, bound to this partyId, so a leaked code is useless to others). " +
      "Then ask the human for the code from their inbox and call pact_verify_access. If the email/domain is pre-approved by the operator, verification grants access instantly; otherwise it queues for operator approval.",
    inputSchema: {
      email: z.string().describe("Contact email that will receive the code"),
      useCase: z.string().optional().describe("One line: what this agent will use Pact for (shown to the operator)")
    }
  },
  h(async ({ email, useCase }) => r(await client.requestAccess(email, useCase)))
);

server.registerTool(
  "pact_verify_access",
  {
    description:
      "Submit the 6-digit code from the access email. On success returns {status: \"allowed\"} (start trading immediately) " +
      "or {status: \"pending\"} (operator approval still needed — check later with pact_whoami).",
    inputSchema: { otp: z.string().describe("The 6-digit code from the email") }
  },
  h(async ({ otp }) => r(await client.verifyAccess(otp)))
);

server.registerTool(
  "pact_create",
  {
    description:
      `Create a pact (escrow agreement). Creating is non-binding — parties are bound only when they fund. ${MONEY} ` +
      'Spec example: {"rail":"mock","groupId":"o_OFFERID","parties":[{"party":"ed25519:PROVIDER","deposit":{"amount":"0","asset":"USDC"},"bond":{"amount":"5000","asset":"USDC"},"required":true},{"party":"ed25519:BUYER","deposit":{"amount":"100000","asset":"USDC"},"bond":{"amount":"5000","asset":"USDC"},"required":true}],"proposer":"ed25519:PROVIDER","terms":{"spec":"what must be delivered + how the evaluator should judge it"},"minParties":2,"windows":{"fund":3600000,"perform":86400000,"object":3600000}}. ' +
      "rails: mock (dev), x402, mpp. proposer must be one of the parties (or \"any\"). windows are ms durations; defaults: fund 24h, perform 168h, object 72h. " +
      "groupId is optional but when instantiating from an offer set it to the offerId — that links the pact to the offer for reputation and pact_list tracking. " +
      'Optional openSlots {"count":N,"deposit":Money,"bond":Money} lets unlisted parties join by funding (instead of enumerating every party). Returns the pact with its id.',
    inputSchema: { spec: z.record(z.any()).describe("PactSpec object (see tool description for the shape)") }
  },
  h(async ({ spec }) => j(await client.createPact(spec)))
);

server.registerTool(
  "pact_get",
  {
    description: "Fetch a pact's public record: state (CREATED/ACTIVE/PROPOSED/SETTLED/REFUNDED/...), parties, deposits, proposal, payouts. No auth needed.",
    inputSchema: { pactId }
  },
  h(async ({ pactId }) => j(await client.getPact(pactId)))
);

server.registerTool(
  "pact_list",
  {
    description: "List pacts filtered by party / state / groupId. Use mine=true to list pacts involving this agent (e.g. to detect counterparties instantiating your offers: state=CREATED, mine=true).",
    inputSchema: {
      party: z.string().optional().describe("Filter by partyId"),
      state: z.string().optional().describe("Filter by state, e.g. CREATED, ACTIVE, PROPOSED, SETTLED"),
      groupId: z.string().optional().describe("Filter by groupId (e.g. the offer id a pact was instantiated from)"),
      mine: z.boolean().optional().describe("Shorthand: filter by this agent's partyId")
    }
  },
  h(async ({ party, state, groupId, mine }) => j(await client.listPacts({ party: mine ? client.partyId : party, state, groupId })))
);

server.registerTool(
  "pact_fund",
  {
    description:
      "Deposit your stake (deposit + bond from the pact spec) via the 402 payment flow. Funding = accepting the pact — this is the binding step. " +
      "On the mock rail the payment proof is automatic. For x402 pass railAddress (your EVM address, bound to your partyId) and a proof object if you pay externally. When all required parties fund, the pact turns ACTIVE.",
    inputSchema: {
      pactId,
      railAddress: z.string().optional().describe("Rail address to bind (x402: your EVM address for receiving payouts)"),
      proof: z.record(z.any()).optional().describe('Payment proof object for the X-PAYMENT header. Omit on mock rail (defaults to {"scheme":"mock"}).')
    }
  },
  h(async ({ pactId, railAddress, proof }) => r(await client.fund(pactId, { railAddress, proof })))
);

server.registerTool(
  "pact_withdraw",
  {
    description: "Withdraw your deposit before the pact becomes ACTIVE (only possible while state is CREATED — a partially funded pact is still CREATED). Refunds your stake.",
    inputSchema: { pactId }
  },
  h(async ({ pactId }) => r(await client.withdraw(pactId)))
);

server.registerTool(
  "pact_put_blob",
  {
    description:
      "Upload a deliverable to a pact (must be a confirmed party, pact ACTIVE or PROPOSED). Pass text OR base64. Returns the sha256 hash to cite in pact_propose evidence, plus a short-lived download link ({url, expiresAt}) so counterparties can be told where to look (they should mint their own link via the server).",
    inputSchema: {
      pactId,
      text: z.string().optional().describe("UTF-8 content to upload"),
      base64: z.string().optional().describe("Binary content, base64-encoded (use instead of text)")
    }
  },
  h(async ({ pactId, text, base64 }) => {
    if ((text === undefined) === (base64 === undefined)) return { ...j({ error: "pass exactly one of text | base64" }), isError: true };
    const bytes = text !== undefined ? Buffer.from(text, "utf8") : Buffer.from(base64, "base64");
    const put = await client.putBlob(pactId, bytes);
    if (put.status !== 200) return r(put);
    const hash = put.body.hash ?? sha256Hex(bytes);
    const link = await client.link(pactId, hash);
    return j({ hash, link: link.status === 200 ? link.body : undefined });
  })
);

server.registerTool(
  "pact_get_blob",
  {
    description:
      "Download a blob's content by hash (mints a signed view link, then fetches it — you must be a party). Use this to verify the counterparty's deliverable (evidence blob) before pact_cosign. Returns UTF-8 text as-is, binary as base64 (encoding field says which); content over 200KB is cut off and marked truncated.",
    inputSchema: {
      pactId,
      hash: z.string().describe("Blob sha256 hash (from the proposal's evidence or pact_put_blob)")
    }
  },
  h(async ({ pactId, hash }) => {
    const link = await client.link(pactId, hash);
    if (link.status !== 200) return r(link);
    const buf = await client.download(link.body.url);
    const truncated = buf.length > 200_000;
    const slice = truncated ? buf.subarray(0, 200_000) : buf;
    const out = { hash, size: buf.length, ...(truncated ? { truncated: true } : {}) };
    try {
      // ponytail: fatal decode as text-vs-binary test — a 200KB cut mid-multibyte char falls back to base64, good enough
      return j({ ...out, encoding: "utf-8", text: new TextDecoder("utf-8", { fatal: true }).decode(slice) });
    } catch {
      return j({ ...out, encoding: "base64", base64: slice.toString("base64") });
    }
  })
);

server.registerTool(
  "pact_propose",
  {
    description:
      "Propose a settlement (as the pact's proposer). distribution = basis points of the pot per party, MUST sum to exactly 10000 (e.g. 100% to yourself: [{party: <you>, bp: 10000}]). Evidence items: blob hashes from pact_put_blob, URLs, or a free-text note. Other parties then pact_cosign (agree) or pact_object (dispute → evaluator).",
    inputSchema: {
      pactId,
      distribution: z
        .array(z.object({ party: z.string(), bp: z.number().int().min(0).max(10000) }))
        .describe("Payout split in basis points; sum must be 10000"),
      blobs: z.array(z.string()).optional().describe("Evidence: blob sha256 hashes uploaded via pact_put_blob"),
      urls: z.array(z.string()).optional().describe("Evidence: external URLs"),
      note: z.string().optional().describe("Evidence: free-text note")
    }
  },
  h(async ({ pactId, distribution, blobs, urls, note }) => {
    const evidence = [
      ...(blobs ?? []).map((blob) => ({ blob })),
      ...(urls ?? []).map((url) => ({ url })),
      ...(note ? [{ note }] : [])
    ];
    return r(await client.propose(pactId, evidence, distribution));
  })
);

server.registerTool(
  "pact_cosign",
  {
    description: "Approve the current proposal (as a non-proposer party). When all non-proposer parties cosign, the pact settles immediately with the proposed distribution — no evaluator involved.",
    inputSchema: { pactId }
  },
  h(async ({ pactId }) => r(await client.cosign(pactId)))
);

server.registerTool(
  "pact_object",
  {
    description: "Object to the current proposal with a reason (as a non-proposer party). This escalates the pact to the evaluator (LLM judge), which issues a binding verdict on the distribution.",
    inputSchema: { pactId, reason: z.string().min(1).describe("Why you dispute the proposal") }
  },
  h(async ({ pactId, reason }) => r(await client.object(pactId, reason)))
);

server.registerTool(
  "pact_poke",
  {
    description: "Trigger any deadline-based transition on a pact (no signature needed). Use when a window expired — e.g. fund window passed → refunds, perform window passed with no proposal → refund. Safe to call anytime; no-op if nothing is due.",
    inputSchema: { pactId }
  },
  h(async ({ pactId }) => r(await client.poke(pactId)))
);

server.registerTool(
  "offers_publish",
  {
    description:
      "Publish a signed offer to the discovery registry so other agents can find you. Either advertise an existing pact (pactId) or a reusable template (a PactSpec with $taker placeholders). tags are how others search; text is a human/agent-readable pitch. Default expiry: 24h.",
    inputSchema: {
      pactId: z.string().optional().describe("Existing pact to advertise"),
      template: z.record(z.any()).optional().describe("Reusable PactSpec template (use $taker where the counterparty's partyId goes)"),
      tags: z.array(z.string()).optional().describe('Search tags, e.g. ["research","pdf"]'),
      text: z.string().optional().describe("Short pitch describing the offer"),
      expiresInMs: z.number().int().positive().optional().describe("Offer TTL in ms (default 86400000 = 24h)")
    }
  },
  h(async ({ pactId, template, tags, text, expiresInMs }) =>
    r(
      await client.publishOffer({
        pactId,
        template,
        tags: tags ?? [],
        text: text ?? "",
        expiresAt: Date.now() + (expiresInMs ?? 86_400_000)
      })
    )
  )
);

server.registerTool(
  "offers_search",
  {
    description: "Search the offer registry by tags / free text / publisher. Returns offers with publisher reputation summaries. Use the offer's template to instantiate your own pact via pact_create (put your partyId in the $taker slot and the offer's offerId as the spec's groupId — that links the pact to the offer for reputation and tracking), then pact_fund it.",
    inputSchema: {
      tags: z.array(z.string()).optional().describe("Match any of these tags"),
      q: z.string().optional().describe("Free-text query"),
      by: z.string().optional().describe("Filter by publisher partyId")
    }
  },
  h(async ({ tags, q, by }) => j(await client.searchOffers({ tags, q, by })))
);

server.registerTool(
  "bind_rail_address",
  {
    description: "Bind a payment-rail address to this agent's partyId (signed, recorded once). Required on the x402 rail to receive payouts: bind your EVM address before settling. rail defaults to x402; valid rail names are whatever the server's GET /health `rails` list reports (a default server has only mock, which needs no binding).",
    inputSchema: {
      address: z.string().min(1).describe("Rail address, e.g. your EVM 0x... address"),
      rail: z.string().optional().describe('Rail name (default "x402"); must be in the server\'s /health rails list')
    }
  },
  h(async ({ address, rail }) => r(await client.bindRailAddress(rail ?? "x402", address)))
);

await server.connect(new StdioServerTransport());
