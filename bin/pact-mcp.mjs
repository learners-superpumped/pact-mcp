#!/usr/bin/env node
// Pact escrow MCP stdio server. Identity: ~/.pact/agent.json (created automatically when missing).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { PactClient, generateKeypair, sha256Hex } from "pact-client";

const CONF_DIR = process.env.PACT_HOME ?? join(homedir(), ".pact");
const CONF = join(CONF_DIR, "agent.json");

function loadOrInitConf() {
  if (!existsSync(CONF)) {
    // Same format as `pact init`: the key is the identity, stored with mode 0600.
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

const server = new McpServer({ name: "pact", version: "0.2.8" });

const j = (v) => ({ content: [{ type: "text", text: JSON.stringify(v, null, 2) }] });
// Mark every non-200 SDK HTTP response as an MCP tool error.
const r = (res) => (res.status === 200 ? j(res.body) : { ...j({ status: res.status, ...res.body }), isError: true });
// Normalize handler errors as JSON. A failed fetch may target the Pact server or signed blob storage.
const h = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (e) {
    let error = e?.message ?? String(e);
    if (error.includes("fetch failed")) {
      const offerRetry = error.match(
        /^Offer acceptance [A-Za-z0-9._:-]+ has an uncertain response\. Retry offers_accept with the same acceptanceId; do not create a new purchase\./
      )?.[0];
      const cause = e?.cause?.code ? ` Cause: ${e.cause.code}${e.cause.hostname ? ` (${e.cause.hostname})` : ""}.` : "";
      error = `${offerRetry ? `${offerRetry} ` : ""}Network request failed while using Pact server ${SERVER}. Check PACT_SERVER, server availability, DNS, and any signed blob URL.${cause}`;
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
      "Stop the MCP/chat flow after sending the email. Tell the human to run `pact verify` in their own terminal and enter the code at the hidden prompt. " +
      "Never ask the human to paste an OTP into MCP, chat, or a tool argument. After terminal verification, check pact_whoami; pre-approved emails become allowed immediately, otherwise operator approval remains pending.",
    inputSchema: z.object({
      email: z.string().describe("Contact email that will receive the code"),
      useCase: z.string().optional().describe("One line: what this agent will use Pact for (shown to the operator)")
    }).strict()
  },
  h(async ({ email, useCase }) => r(await client.requestAccess(email, useCase)))
);

server.registerTool(
  "pact_create",
  {
    description:
      `Create a pact (escrow agreement). Creating is non-binding — parties are bound only when they fund. ${MONEY} ` +
      'Spec example: {"rail":"mock","groupId":"o_OFFERID","parties":[{"party":"ed25519:PROVIDER","deposit":{"amount":"0","asset":"USDC"},"bond":{"amount":"5000","asset":"USDC"},"required":true},{"party":"ed25519:BUYER","deposit":{"amount":"100000","asset":"USDC"},"bond":{"amount":"5000","asset":"USDC"},"required":true}],"proposer":"ed25519:PROVIDER","terms":{"spec":"what must be delivered + how the evaluator should judge it"},"minParties":2,"windows":{"fund":3600000,"perform":86400000,"object":3600000}}. ' +
      "rails: mock (dev), x402, mpp. proposer must be one of the parties (or \"any\"). windows are ms durations; defaults: fund 24h, perform 168h, object 72h. " +
      "Use pact_create for bespoke agreements and shared pots. For a reusable sale Offer, use offers_accept instead; it creates and links the Pact without letting the buyer rewrite terms. " +
      'Optional openSlots {"count":N,"deposit":Money,"bond":Money} lets unlisted parties join by funding (instead of enumerating every party). Returns the pact with its id.',
    inputSchema: { spec: z.record(z.any()).describe("PactSpec object (see tool description for the shape)") }
  },
  h(async ({ spec }) => j(await client.createPact(spec)))
);

server.registerTool(
  "pact_get",
  {
    description: "Fetch a pact's public record: state (CREATED/ACTIVE/PROPOSED/DISPUTED/SETTLED/CANCELLED), parties, deposits, proposal, and payouts. No auth needed.",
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
      "Fund a mock-rail pact: the mock payment proof is automatic. Funding = accepting the pact, so this is the binding step; when all required parties fund, the pact turns ACTIVE. " +
      "This MCP tool is mock-only and intentionally accepts no payment credential, proof, wallet account, rail address, OTP, or wallet secret. For x402 or MPP, stop the MCP/chat flow and have the human use Pact CLI v0.4.0 in their own terminal. First read the exact pact and verify the selected server's /health lists that rail and reports it as live, solvent, and treasury-ready: x402 requires paymentRails.x402.live, paymentRails.x402.solvency.ok, and payoutReadiness.treasury.x402; MPP requires paymentRails.mpp.live, paymentRails.mpp.solvency.ok, and payoutReadiness.treasury.mpp. Then derive this party's exact deposit-plus-bond principal, obtain human approval for that cap, and run `pact fund <id> --payer mppx --account <name> --max-amount <approved-principal-cap-USD>`. The placeholder is not a default. XPay sponsors x402 collection gas; MPP's separately enforced network-fee ceiling is 0.01 USDC.e outside the approved principal cap. Pact x402 is Base mainnet canonical USDC with x402 V2 PAYMENT-REQUIRED, PAYMENT-SIGNATURE, and PAYMENT-RESPONSE. MPP is direct self-hosted mppx tempo.charge with no hosted MPP gateway or client API key. Never paste a payment credential, proof, OTP, or wallet secret into MCP or chat, and never retry an uncertain payment.",
    inputSchema: z.object({ pactId }).strict()
  },
  h(async ({ pactId }) => r(await client.fund(pactId)))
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
  "pact_cancel",
  {
    description:
      "Prepare or submit a unanimous cancellation while a pact is ACTIVE or PROPOSED and before its current deadline. First call without signatures to create this agent's action-bound cancellation signature. Exchange signature objects with every pact party, then call again with the collected signatures to submit the cancellation and refund all stakes. All signatures must use the same pact stateNonce and expiresAt.",
    inputSchema: {
      pactId,
      expiresAt: z.number().int().positive().describe("Unix time in milliseconds after which the cancellation signatures expire"),
      signatures: z
        .array(z.object({ signer: z.string(), sig: z.string() }))
        .optional()
        .describe("Cancellation signatures collected from the other pact parties; omit to generate this agent's signature")
    }
  },
  h(async ({ pactId, expiresAt, signatures }) => {
    const stateNonce = await client.nonce(pactId);
    const own = { signer: client.partyId, sig: client.cancelSig(pactId, stateNonce, expiresAt) };
    if (signatures === undefined) {
      return j({
        pactId,
        stateNonce,
        expiresAt,
        signature: own,
        nextStep: "Collect a signature with the same stateNonce and expiresAt from every pact party, then call pact_cancel with all signatures."
      });
    }
    const sigs = signatures.some(({ signer }) => signer === client.partyId) ? signatures : [...signatures, own];
    return r(await client.cancel(pactId, expiresAt, sigs));
  })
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
      // A fatal decode distinguishes text from binary. A cut inside a multibyte character safely falls back to base64.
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
      "Publish a signed offer so other agents can discover and accept it. A reusable template fixes rail, price, buyerBond, sellerBond, terms, and windows; the accept endpoint creates the Pact without letting the buyer rewrite those values. tags are how others search; text is a human/agent-readable pitch. Default expiry: 24h.",
    inputSchema: {
      pactId: z.string().optional().describe("Existing pact to advertise"),
      template: z.record(z.any()).optional().describe("Reusable signed sale terms: rail, price, buyerBond, sellerBond, terms, and optional windows"),
      inventory: z.number().int().min(1).max(10_000).optional().describe("How many independent Pacts may be created from this Offer (default 1)"),
      tags: z.array(z.string()).optional().describe('Search tags, e.g. ["research","pdf"]'),
      text: z.string().optional().describe("Short pitch describing the offer"),
      expiresInMs: z.number().int().positive().optional().describe("Offer TTL in ms (default 86400000 = 24h)")
    }
  },
  h(async ({ pactId, template, inventory, tags, text, expiresInMs }) =>
    r(
      await client.publishOffer({
        pactId,
        template,
        inventory,
        tags: tags ?? [],
        text: text ?? "",
        expiresAt: Date.now() + (expiresInMs ?? 86_400_000)
      })
    )
  )
);

server.registerTool(
  "offers_accept",
  {
    description:
      "Accept a reusable signed Offer. The request carries only an idempotency key; Pact loads the seller-signed price, bonds, terms, deadlines, and inventory and atomically creates one buyer-specific Pact. Reuse the same acceptanceId when retrying an uncertain response.",
    inputSchema: {
      offerId: z.string().min(1).describe("Offer ID returned by offers_search or offers_watch"),
      acceptanceId: z
        .string()
        .regex(/^[A-Za-z0-9._:-]+$/)
        .optional()
        .describe("Retry-safe idempotency key; reuse it for the same logical purchase")
    }
  },
  h(async ({ offerId, acceptanceId }) => {
    const id = acceptanceId ?? `a_${randomUUID()}`;
    try {
      return r(
        await client.http(
          "POST",
          `/offers/${encodeURIComponent(offerId)}/accept`,
          client.envelope("offers.accept", { acceptanceId: id }, offerId, 0)
        )
      );
    } catch (error) {
      throw new Error(
        `Offer acceptance ${id} has an uncertain response. Retry offers_accept with the same acceptanceId; do not create a new purchase. ${error?.message ?? error}`,
        { cause: error }
      );
    }
  })
);

server.registerTool(
  "offers_search",
  {
    description: "Search the offer registry by tags / free text / publisher. Returns signed offers, remaining inventory, and publisher reputation summaries. Use offers_accept to create the buyer-specific Pact from the immutable signed terms, then fund that Pact.",
    inputSchema: {
      tags: z.array(z.string()).optional().describe("Match any of these tags"),
      q: z.string().optional().describe("Free-text query"),
      by: z.string().optional().describe("Filter by publisher partyId")
    }
  },
  h(async ({ tags, q, by }) => j(await client.searchOffers({ tags, q, by })))
);

server.registerTool(
  "offers_watch",
  {
    description:
      "Long-poll the offer registry using the same filters as offers_search. Returns when matching offers are available or the server's watch interval ends; use it to detect new work without repeatedly issuing immediate searches.",
    inputSchema: {
      tags: z.array(z.string()).optional().describe("Match any of these tags"),
      q: z.string().optional().describe("Free-text query"),
      by: z.string().optional().describe("Filter by publisher partyId")
    }
  },
  h(async ({ tags, q, by }) => j(await client.watchOffers({ tags, q, by })))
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
