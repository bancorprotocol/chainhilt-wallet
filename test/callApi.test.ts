import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import { createServer } from "node:http";
import { x402HTTPClient } from "@x402/core/client";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentRequirements } from "@x402/core/types";
import { verifyTypedData, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { createRequestLedger, WALLET_AUTHORIZATION_HEADER } from "../src/actionVerification.js";
import { getChainConfig, SUPPORTED_CHAIN_CONFIG_MAP } from "../src/chains.js";
import { callApi, loadPaymentLimit } from "../src/payment.js";
import type { McpConfig } from "../src/types.js";

const account = privateKeyToAccount(`0x${"0".repeat(63)}3`);
const payTo: Address = "0x1111111111111111111111111111111111111111";
// Base Sepolia's USDC, as the wallet configures it.
const baseSepoliaUsdc: Address = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const settlement = `0x${"ab".repeat(32)}`;

const terms = (amount: string, overrides: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
  scheme: "exact",
  network: "eip155:84532",
  asset: baseSepoliaUsdc,
  amount,
  payTo,
  maxTimeoutSeconds: 60,
  extra: { name: "USDC", version: "2" },
  ...overrides,
});

// Each paid route: its terms, and how the API answers once paid.
const paidRoutes: Record<
  string,
  {
    accepts: PaymentRequirements[];
    paidStatus?: number;
    paidError?: string;
    refuse?: string;
    dropPaid?: boolean;
    settleFailure?: { errorReason: string; transaction?: string };
    cutBody?: boolean;
    // Sent instead of the JSON error, as a gateway's page.
    paidPage?: string;
    // Whether the paid response carries a receipt that the payment settled;
    // by default, when its status is below 400.
    receipt?: boolean;
    // The API's mark on a failure of its own, which it did not settle.
    notSettled?: boolean;
    hold?: boolean;
  }
> = {
  "/api/v1/paid": { accepts: [terms("1000")] },
  "/api/v1/expensive": { accepts: [terms("100000")] },
  "/api/v1/two-offers": { accepts: [terms("100000"), terms("1000")] },
  "/api/v1/held": { accepts: [terms("1000")], hold: true },
  "/api/v1/invalid": { accepts: [terms("1000")], paidStatus: 400, notSettled: true },
  // A gateway's rate limit, before the request reaches the API.
  "/api/v1/rate-limited": { accepts: [terms("1000")], paidStatus: 429 },
  "/api/v1/broken": { accepts: [terms("1000")], paidStatus: 500, notSettled: true },
  "/api/v1/upstream": { accepts: [terms("1000")], paidStatus: 502, paidError: "Bad Gateway" },
  "/api/v1/unavailable": { accepts: [terms("1000")], paidStatus: 503 },
  "/api/v1/redirected": { accepts: [terms("1000")], paidStatus: 307, receipt: false },
  "/api/v1/gateway-timeout": { accepts: [terms("1000")], paidStatus: 504 },
  "/api/v1/gateway-page": {
    accepts: [terms("1000")],
    paidStatus: 502,
    paidPage: "<html>502 Bad Gateway</html>",
  },
  "/api/v1/receipt-on-error": { accepts: [terms("1000")], paidStatus: 500, receipt: true },
  // As the x402 middleware answers when the facilitator's settle reply timed out.
  "/api/v1/settle-unanswered": {
    accepts: [terms("1000")],
    paidStatus: 502,
    paidError: "Facilitator settle request timed out after 30000ms",
  },
  "/api/v1/dropped": { accepts: [terms("1000")], dropPaid: true },
  "/api/v1/refused": { accepts: [terms("1000")], refuse: "insufficient_funds" },
  "/api/v1/pending": {
    accepts: [terms("1000")],
    settleFailure: { errorReason: "settlement_pending", transaction: settlement },
  },
  "/api/v1/settle-timeout": {
    accepts: [terms("1000")],
    settleFailure: { errorReason: "facilitator timed out" },
  },
  "/api/v1/settle-unfunded": {
    accepts: [terms("1000")],
    settleFailure: { errorReason: "insufficient_funds" },
  },
  "/api/v1/cut": { accepts: [terms("1000")], cutBody: true },
  "/api/v1/solana": {
    accepts: [
      terms("1000", {
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      }),
    ],
  },
};

type Received = {
  path: string;
  authorization?: string;
  payment?: { from: string; to: string; value: string; verified: boolean };
};
let received: Received[] = [];
// An unpaid request to a held route waits until the test releases it.
let held: { arrived: () => void; release: Promise<void> } | undefined;

const authorizationSchema = z.object({
  from: z.string(),
  to: z.string(),
  value: z.string(),
  validAfter: z.string(),
  validBefore: z.string(),
  nonce: z.string(),
});

// The EIP-3009 transfer the facilitator would submit, checked as it would be.
async function readPayment(header: string) {
  const { accepted, payload } = decodePaymentSignatureHeader(header);
  const authorization = authorizationSchema.parse(payload.authorization);
  const verified = await verifyTypedData({
    address: authorization.from as Address,
    domain: {
      name: String(accepted.extra.name),
      version: String(accepted.extra.version),
      chainId: 84532,
      verifyingContract: accepted.asset as Address,
    },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: authorization.from as Address,
      to: authorization.to as Address,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce as Hex,
    },
    signature: z.string().parse(payload.signature) as Hex,
  });
  return { from: authorization.from, to: authorization.to, value: authorization.value, verified };
}

const api = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const paymentHeader = request.headers["payment-signature"];
  const entry: Received = {
    path: url.pathname,
    authorization: request.headers[WALLET_AUTHORIZATION_HEADER.toLowerCase()] as string | undefined,
    ...(typeof paymentHeader === "string" ? { payment: await readPayment(paymentHeader) } : {}),
  };
  received.push(entry);
  response.setHeader("content-type", "application/json");
  const route = paidRoutes[url.pathname];
  if (!route) {
    response.end(JSON.stringify({ free: true }));
    return;
  }
  const required = (error?: string) =>
    encodePaymentRequiredHeader({
      x402Version: 2,
      ...(error ? { error } : {}),
      resource: { url: url.href },
      accepts: route.accepts,
    });
  if (route.hold && !entry.payment && held) {
    held.arrived();
    await held.release;
  }
  if (!entry.payment || route.refuse) {
    response.statusCode = 402;
    response.setHeader("payment-required", required(entry.payment && route.refuse));
    response.end("{}");
    return;
  }
  if (route.dropPaid) {
    request.socket.destroy();
    return;
  }
  // As the API answers when settlement fails after the handler ran.
  if (route.settleFailure) {
    response.statusCode = 402;
    response.setHeader(
      "payment-response",
      encodePaymentResponseHeader({
        success: false,
        transaction: "",
        network: "eip155:84532",
        ...route.settleFailure,
      }),
    );
    response.end("{}");
    return;
  }
  response.statusCode = route.paidStatus ?? 200;
  if (route.notSettled) {
    response.setHeader("x-chainhilt-payment-status", "not_settled");
  }
  if (route.receipt ?? response.statusCode < 400) {
    response.setHeader(
      "payment-response",
      encodePaymentResponseHeader({
        success: true,
        transaction: settlement,
        network: "eip155:84532",
        payer: account.address,
      }),
    );
  }
  if (route.cutBody) {
    response.write('{"response":', () => request.socket.destroy());
    return;
  }
  if (route.paidPage) {
    response.setHeader("content-type", "text/html");
    response.end(route.paidPage);
    return;
  }
  response.end(JSON.stringify(response.statusCode < 400 ? { response: { ok: true } } : { error: route.paidError ?? "upstream failed" }));
});

let config: McpConfig;

before(async () => {
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const address = api.address();
  assert.ok(address && typeof address !== "string");
  config = {
    apiBaseUrl: `http://127.0.0.1:${address.port}/api/v1`,
    account,
    activeChainConfig: getChainConfig(84532),
    chainConfigs: SUPPORTED_CHAIN_CONFIG_MAP,
  };
});

afterEach(() => {
  received = [];
  held = undefined;
});

after(() => {
  api.closeAllConnections();
  api.close();
});

const defaultLimit = loadPaymentLimit({});

function send(
  path: string,
  { limit = defaultLimit, ledger = createRequestLedger(), signal = new AbortController().signal } = {},
) {
  return callApi(
    config,
    ledger,
    limit,
    {
      method: "POST",
      url: `${config.apiBaseUrl}${path}`,
      body: { amount: "1" },
    },
    signal,
  );
}

test("a free request goes out once, under this wallet's authorization", async () => {
  const ledger = createRequestLedger();
  const result = await callApi(
    config,
    ledger,
    defaultLimit,
    { method: "GET", url: `${config.apiBaseUrl}/free?market=1` },
    new AbortController().signal,
  );

  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { free: true });
  assert.equal(result.payment, undefined);
  assert.equal(received.length, 1);
  // The header's nonce is in the ledger, so process_action accepts the response's actions.
  const [address, nonce] = (received[0].authorization ?? "").split(".");
  assert.equal(address, account.address);
  assert.ok(ledger.isIssued(nonce, Math.floor(Date.now() / 1000)));
});

test("a paid request is paid once from this wallet's key, in the route's USDC", async () => {
  const result = await send("/paid");

  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { response: { ok: true } });
  assert.deepEqual(result.payment, {
    amount: "0.001",
    network: "eip155:84532",
    payTo,
    outcome: "charged",
    transaction: settlement,
  });
  assert.deepEqual(
    received.map(({ payment }) => payment),
    [undefined, { from: account.address, to: payTo, value: "1000", verified: true }],
  );
  // The paid retry carries the same authorization as the first attempt.
  assert.equal(received[1].authorization, received[0].authorization);
});

test("a price above the per-call limit is refused before anything is signed", async () => {
  await assert.rejects(send("/expensive"), /payment_limit: the API asks 0\.1 USDC, above this wallet's limit of 0\.05 USDC per call/);
  assert.deepEqual(received.map(({ payment }) => payment), [undefined]);
});

test("the first offer within the limit is the one paid", async () => {
  const { payment } = await send("/two-offers");

  assert.equal(payment?.amount, "0.001");
  assert.deepEqual(
    received.map(({ payment }) => payment?.value),
    [undefined, "1000"],
  );
});

test("a limit of 0 never pays", async () => {
  await assert.rejects(
    send("/paid", { limit: loadPaymentLimit({ PAYMENT_LIMIT_PER_CALL_USDC: "0" }) }),
    /payment_limit/,
  );
  assert.deepEqual(received.map(({ payment }) => payment), [undefined]);
});

test("a 4xx, or a 5xx the API marks as not settled, is not charged", async () => {
  for (const [path, status] of [
    ["/invalid", 400],
    ["/rate-limited", 429],
    ["/broken", 500],
  ] as const) {
    const result = await send(path);

    assert.equal(result.status, status);
    assert.deepEqual(result.payment, {
      amount: "0.001",
      network: "eip155:84532",
      payTo,
      outcome: "not_charged",
    });
  }
});

// A gateway's can come after the API settled.
test("a redirect or a server error without a receipt or the API's mark leaves the payment unknown, whatever its body", async () => {
  for (const [path, status] of [
    ["/upstream", 502],
    ["/gateway-page", 502],
    ["/unavailable", 503],
    ["/gateway-timeout", 504],
    ["/redirected", 307],
  ] as const) {
    const result = await send(path);

    assert.equal(result.status, status);
    assert.deepEqual(result.payment, {
      amount: "0.001",
      network: "eip155:84532",
      payTo,
      outcome: "unknown",
      reason: `${status} without a payment result`,
      warning: "This payment may have been charged and the request processed; check before repeating it",
    });
  }
});

test("a receipt that the payment settled is believed whatever the status", async () => {
  const result = await send("/receipt-on-error");

  assert.equal(result.status, 500);
  assert.equal(result.payment?.outcome, "charged");
  assert.equal(result.payment?.transaction, settlement);
});

test("a call canceled while its first request is pending signs and sends nothing", async () => {
  const controller = new AbortController();
  let release = () => {};
  const arrived = new Promise<void>((resolve) => {
    held = { arrived: resolve, release: new Promise<void>((done) => (release = done)) };
  });
  const call = send("/held", { signal: controller.signal });
  await arrived;
  controller.abort();
  // The API still answers 402.
  release();

  await assert.rejects(call, { name: "AbortError" });
  assert.deepEqual(received.map(({ payment }) => payment), [undefined]);
});

test("a call canceled after its 402 arrives signs nothing", async (t) => {
  const controller = new AbortController();
  const read = x402HTTPClient.prototype.getPaymentRequiredResponse;
  t.mock.method(
    x402HTTPClient.prototype,
    "getPaymentRequiredResponse",
    function (this: x402HTTPClient, ...args: Parameters<typeof read>) {
      controller.abort();
      return read.apply(this, args);
    },
  );
  const sign = t.mock.method(x402HTTPClient.prototype, "createPaymentPayload");

  await assert.rejects(send("/paid", { signal: controller.signal }), { name: "AbortError" });
  assert.equal(sign.mock.callCount(), 0);
  assert.deepEqual(received.map(({ payment }) => payment), [undefined]);
});

test("a call canceled while it signs sends nothing", async (t) => {
  const controller = new AbortController();
  const sign = x402HTTPClient.prototype.createPaymentPayload;
  t.mock.method(
    x402HTTPClient.prototype,
    "createPaymentPayload",
    function (this: x402HTTPClient, ...args: Parameters<typeof sign>) {
      controller.abort();
      return sign.apply(this, args);
    },
  );

  await assert.rejects(send("/paid", { signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(received.map(({ payment }) => payment), [undefined]);
});

test("a paid request that gets no reply warns that it may have been charged", async () => {
  await assert.rejects(send("/dropped"), /got no reply .* 0\.001 USDC payment may have been charged/);

  assert.equal(received.filter(({ payment }) => payment).length, 1);
});

test("a payment the API refuses reports why", async () => {
  const result = await send("/refused");

  assert.equal(result.status, 402);
  assert.equal(result.payment?.outcome, "not_charged");
  assert.equal(result.payment?.reason, "insufficient_funds");
});

test("a settlement the API cannot confirm is reported as unknown, since it may yet charge", async () => {
  const result = await send("/pending");

  assert.equal(result.status, 402);
  assert.deepEqual(result.payment, {
    amount: "0.001",
    network: "eip155:84532",
    payTo,
    outcome: "unknown",
    transaction: settlement,
    reason: "settlement_pending",
    warning: "This payment may have been charged and the request processed; check before repeating it",
  });
});

test("a settlement that timed out without a transaction is unknown too", async () => {
  const { payment } = await send("/settle-timeout");

  assert.equal(payment?.outcome, "unknown");
  assert.equal(payment?.reason, "facilitator timed out");
  assert.equal(payment?.transaction, undefined);
  assert.match(payment?.warning ?? "", /may have been charged/);
});

test("a settlement refused for too little USDC is not charged", async () => {
  const { payment } = await send("/settle-unfunded");

  assert.equal(payment?.outcome, "not_charged");
  assert.equal(payment?.reason, "insufficient_funds");
  assert.equal(payment?.warning, undefined);
});

test("a settlement whose facilitator reply timed out is unknown, with the middleware's reason", async () => {
  const unanswered = await send("/settle-unanswered");

  assert.equal(unanswered.status, 502);
  assert.equal(unanswered.payment?.outcome, "unknown");
  assert.equal(unanswered.payment?.reason, "Facilitator settle request timed out after 30000ms");
  assert.match(unanswered.payment?.warning ?? "", /may have been charged/);
});

test("a paid response cut off mid-body still reports the payment", async () => {
  await assert.rejects(
    send("/cut"),
    (error: Error) =>
      /answered 200 but its response was cut off/.test(error.message) &&
      error.message.includes(`"outcome":"charged","transaction":"${settlement}"`),
  );
});

test("terms this wallet cannot pay are refused without signing", async () => {
  await assert.rejects(send("/solana"), /payment_unsupported: .* on solana:/);
  assert.equal(received.length, 1);
});

test("a URL outside the configured API is never sent", async () => {
  await assert.rejects(
    callApi(
      config,
      createRequestLedger(),
      defaultLimit,
      { method: "POST", url: "https://example.com/api/v1/paid" },
      new AbortController().signal,
    ),
    /only signs requests to/,
  );
  assert.equal(received.length, 0);
});

test("the limit comes from the environment as a USDC amount", () => {
  assert.equal(defaultLimit, 50_000n);
  assert.equal(loadPaymentLimit({ PAYMENT_LIMIT_PER_CALL_USDC: "0.01" }), 10_000n);
  for (const value of ["-1", "abc", "0.0000001", "1e3"]) {
    assert.throws(
      () => loadPaymentLimit({ PAYMENT_LIMIT_PER_CALL_USDC: value }),
      /PAYMENT_LIMIT_PER_CALL_USDC must be a USDC amount/,
    );
  }
});
