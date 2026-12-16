import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { formatUnits, parseUnits } from "viem";
import z from "zod";
import { authorizeRequest } from "./actionVerification.js";
import { API_TIMEOUT_MS } from "./http.js";
import type { ChainConfigMap, Json, McpConfig, RequestLedger } from "./types.js";

// The wallet pays only in USDC, so the limit is a USDC amount.
const USDC_DECIMALS = 6;
const DEFAULT_PAYMENT_LIMIT = "0.05";
// Settlement failures that mean the payer's USDC could not move. Any other,
// such as a timeout or settlement_pending, may still have charged it.
const NOT_CHARGED_SETTLEMENT_ERRORS = new Set([
  "insufficient_funds",
  "invalid_exact_evm_insufficient_balance",
]);
// The API's mark on a failure of its own, which x402 never settles.
const PAYMENT_STATUS_HEADER = "X-ChainHilt-Payment-Status";
const UNKNOWN_OUTCOME_WARNING =
  "This payment may have been charged and the request processed; check before repeating it";
// The x402 middleware's 502 when the facilitator's reply to settle timed out
// or was unreadable, so the settlement may have gone through.
const facilitatorSettleErrorSchema = z.object({
  error: z.string().startsWith("Facilitator settle "),
});

export function loadPaymentLimit(
  env: Record<string, string | undefined> = process.env,
): bigint {
  const value = env.PAYMENT_LIMIT_PER_CALL_USDC || DEFAULT_PAYMENT_LIMIT;
  if (!/^\d+(\.\d{1,6})?$/.test(value)) {
    throw new Error(
      `PAYMENT_LIMIT_PER_CALL_USDC must be a USDC amount such as ${DEFAULT_PAYMENT_LIMIT}, or 0 to never pay`,
    );
  }
  return parseUnits(value, USDC_DECIMALS);
}

export const formatUsdc = (amount: bigint) => formatUnits(amount, USDC_DECIMALS);

// The x402 terms this wallet can pay: the exact scheme in a supported chain's
// configured USDC.
function isPayable(terms: PaymentRequirements, chainConfigs: ChainConfigMap): boolean {
  const chainId = /^eip155:(\d+)$/.exec(terms.network)?.[1];
  const token = chainConfigs
    .get(Number(chainId))
    ?.tokens.find((entry) => entry.name === "USDC");
  return (
    terms.scheme === "exact" &&
    token?.address.toLowerCase() === terms.asset.toLowerCase()
  );
}

type ApiRequest = {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: Json;
};

export type Payment = {
  amount: string;
  network: string;
  payTo: string;
  outcome: "charged" | "not_charged" | "unknown";
  transaction?: string;
  reason?: string;
  warning?: string;
};

// One API request under this wallet's authorization, paying an x402 charge
// from the same key up to the per-call limit. Once `signal` aborts, nothing
// more is signed or sent.
export async function callApi(
  config: McpConfig,
  ledger: RequestLedger,
  limitPerCall: bigint,
  request: ApiRequest,
  signal: AbortSignal,
): Promise<{ status: number; body: Json; payment?: Payment; authorizationExpiresAt: string }> {
  if (request.method === "GET" && request.body !== undefined) {
    throw new Error("A GET request takes no body; put its parameters in the URL");
  }
  // Also refuses any URL outside the configured API.
  const { headers: authorization, expiresAt } = await authorizeRequest(
    config.account,
    config.apiBaseUrl,
    ledger,
    request,
  );
  const headers: Record<string, string> = {
    ...authorization,
    ...(request.body === undefined ? {} : { "content-type": "application/json" }),
  };
  const send = (extra: Record<string, string> = {}) =>
    fetch(request.url, {
      method: request.method,
      headers: { ...headers, ...extra },
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      // Following a redirect would send the authorization and payment elsewhere.
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(API_TIMEOUT_MS)]),
    });
  const reply = (status: number, body: Json, payment?: Payment) => ({
    status,
    body,
    ...(payment ? { payment } : {}),
    authorizationExpiresAt: expiresAt,
  });

  const unpaid = await send();
  const unpaidBody = await readBody(unpaid);
  if (unpaid.status !== 402) return reply(unpaid.status, unpaidBody);

  const http = new x402HTTPClient(
    registerExactEvmScheme(new x402Client(), { signer: config.account }),
  );
  let required: PaymentRequired;
  try {
    required = http.getPaymentRequiredResponse((name) => unpaid.headers.get(name), unpaidBody);
  } catch {
    // Not an x402 402; returned as it is.
    return reply(unpaid.status, unpaidBody);
  }
  const payable = required.accepts.filter((entry) => isPayable(entry, config.chainConfigs));
  if (payable.length === 0) {
    const offered = required.accepts.map((entry) => `${entry.scheme} ${entry.asset} on ${entry.network}`);
    throw new Error(
      `payment_unsupported: the API asks for ${offered.join(", ") || "nothing payable"}; this wallet pays only USDC with the exact scheme on its supported chains`,
    );
  }
  const terms = payable.find((entry) => BigInt(entry.amount) <= limitPerCall);
  if (!terms) {
    const cheapest = payable.reduce((least, entry) => (BigInt(entry.amount) < BigInt(least.amount) ? entry : least));
    throw new Error(
      `payment_limit: the API asks ${formatUsdc(BigInt(cheapest.amount))} USDC, above this wallet's limit of ${formatUsdc(limitPerCall)} USDC per call (PAYMENT_LIMIT_PER_CALL_USDC)`,
    );
  }
  const amount = BigInt(terms.amount);
  signal.throwIfAborted();
  const payload = await http.createPaymentPayload({ ...required, accepts: [terms] });
  // Checked again, since the call can be canceled while it signs, and a fetch
  // refused for an aborted signal would read as a payment that got no reply.
  signal.throwIfAborted();
  let paid: Response;
  try {
    paid = await send(http.encodePaymentSignatureHeader(payload));
  } catch (error) {
    throw new Error(
      `The paid request got no reply (${error instanceof Error ? error.message : String(error)}); its ${formatUsdc(amount)} USDC payment may have been charged and the request processed, so check before repeating it`,
    );
  }
  const charge = { amount: formatUsdc(amount), network: terms.network, payTo: terms.payTo };
  let body: Json;
  try {
    body = await readBody(paid);
  } catch (error) {
    throw new Error(
      `The API answered ${paid.status} but its response was cut off (${error instanceof Error ? error.message : String(error)}); payment: ${JSON.stringify({ ...charge, ...settlementOf(http, paid, undefined) })}. Check before repeating the request.`,
    );
  }
  return reply(paid.status, body, { ...charge, ...settlementOf(http, paid, body) });
}

const unknownOutcome = (reason: string, transaction?: string) => ({
  outcome: "unknown" as const,
  ...(transaction ? { transaction } : {}),
  reason,
  warning: UNKNOWN_OUTCOME_WARNING,
});

// What became of a payment, from its receipt first: a gateway's error page can
// still carry the API's receipt. `body` is undefined when it was cut off.
function settlementOf(
  http: x402HTTPClient,
  response: Response,
  body: Json | undefined,
): Pick<Payment, "outcome" | "transaction" | "reason" | "warning"> {
  const { status } = response;
  const { header } = http.parsePaymentResult({
    status,
    getHeader: (name) => response.headers.get(name),
    body: undefined,
  });
  if (header && "success" in header) {
    const transaction = header.transaction || undefined;
    if (header.success === true) {
      return { outcome: "charged", ...(transaction ? { transaction } : {}) };
    }
    const reason = header.errorReason || "settlement failed without a reason";
    if (NOT_CHARGED_SETTLEMENT_ERRORS.has(reason)) {
      return { outcome: "not_charged", ...(transaction ? { transaction } : {}), reason };
    }
    return unknownOutcome(reason, transaction);
  }
  if (status >= 400 && response.headers.get(PAYMENT_STATUS_HEADER) === "not_settled") {
    return { outcome: "not_charged" };
  }
  // The API's x402 middleware answers a paid request with a success only
  // after settling it.
  if (status < 300) return { outcome: "charged" };
  if (status === 402) {
    // Refused at verification, before anything was sent on-chain.
    if (header) return { outcome: "not_charged", reason: header.error ?? "payment refused" };
    return unknownOutcome("402 without a payment result");
  }
  // x402 settles none of the API's own errors, and a gateway refuses with a
  // 4xx before the request reaches the API.
  if (status >= 400 && status < 500) return { outcome: "not_charged" };
  // A redirect or a server error without a receipt or the API's mark can be a
  // gateway's, sent after the API settled.
  const facilitatorFailure = facilitatorSettleErrorSchema.safeParse(body);
  return unknownOutcome(
    status === 502 && facilitatorFailure.success
      ? facilitatorFailure.data.error
      : `${status} without a payment result`,
  );
}

async function readBody(response: Response): Promise<Json> {
  const text = await response.text();
  try {
    return text ? (JSON.parse(text) as Json) : "";
  } catch {
    return text;
  }
}
