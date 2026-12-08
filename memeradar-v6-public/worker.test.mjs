import test from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.js";

const MINT = "So11111111111111111111111111111111111111112";
const SPL = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

function req(path) {
  return new Request(`https://api.example.test${path}`);
}
function mintPayload({ mintAuthority = null, freezeAuthority = null } = {}) {
  return {
    jsonrpc: "2.0",
    id: "memeradar-mint-security",
    result: {
      context: { slot: 123456 },
      value: {
        owner: SPL,
        data: { parsed: { type: "mint", info: { mintAuthority, freezeAuthority } } }
      }
    }
  };
}

test("token security endpoint refuses malformed mint addresses", async () => {
  const response = await worker.fetch(req("/token-security?mint=not-a-mint"), {});
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "invalid_solana_mint_address");
});

test("token security endpoint exposes missing RPC configuration as UNKNOWN", async () => {
  const response = await worker.fetch(req(`/token-security?mint=${MINT}`), {});
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.securityVerdict, "UNKNOWN");
  assert.ok(body.checks.every(row => row.status === "UNKNOWN"));
});

test("token security endpoint only reports mint-controls PASS, never overall security PASS", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify(mintPayload()), {
    status: 200, headers: { "Content-Type": "application/json" }
  });
  const response = await worker.fetch(req(`/token-security?mint=${MINT}`), {
    HELIUS_RPC_URL: "https://rpc.example.test"
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.mintControlsVerdict, "PASS");
  assert.equal(body.securityVerdict, "UNKNOWN");
  assert.equal(body.slot, 123456);
  assert.equal(body.coverage.liquidityAndLpControl, "NOT_CHECKED");
  assert.ok(body.checks.every(row => row.evidenceRef.includes("slot:123456")));
});

test("active mint authority is a traced FAIL", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify(mintPayload({
    mintAuthority: "Authority11111111111111111111111111111111"
  })), { status: 200, headers: { "Content-Type": "application/json" } });
  const response = await worker.fetch(req(`/token-security?mint=${MINT}`), {
    HELIUS_RPC_URL: "https://rpc.example.test"
  });
  const body = await response.json();
  assert.equal(body.mintControlsVerdict, "FAIL");
  assert.equal(body.securityVerdict, "UNKNOWN");
  assert.equal(body.checks.find(row => row.check === "mint-authority").status, "FAIL");
});

test("RPC rate limiting is surfaced and never converted into a verdict", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response("rate limited", { status: 429 });
  const response = await worker.fetch(req(`/token-security?mint=${MINT}`), {
    HELIUS_RPC_URL: "https://rpc.example.test"
  });
  const body = await response.json();
  assert.equal(response.status, 429);
  assert.equal(body.error, "solana_rpc_rate_limited");
  assert.equal(body.securityVerdict, "UNKNOWN");
});

test("RPC JSON-RPC errors remain visible and fail closed", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({
    jsonrpc: "2.0", id: "memeradar-mint-security",
    error: { code: -32000, message: "provider unavailable" }
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  const response = await worker.fetch(req(`/token-security?mint=${MINT}`), {
    HELIUS_RPC_URL: "https://rpc.example.test"
  });
  const body = await response.json();
  assert.equal(response.status, 502);
  assert.equal(body.securityVerdict, "UNKNOWN");
  assert.equal(body.error, "solana_rpc_error");
  assert.equal(body.providerError.message, "provider unavailable");
});
