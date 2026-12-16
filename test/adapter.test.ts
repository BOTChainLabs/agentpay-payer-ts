import assert from "node:assert/strict";
import test from "node:test";

import {
  AgentPayPayerError,
  HTTPPreflightClient,
  QuoteIDHeader,
  ThinPayerAdapter,
  type EvmPayerSigner,
  type PaymentAuthorizationContext,
  type PreflightClient,
  type SignedPaymentAttempt,
} from "../src/index.js";

const network = "eip155:968" as const;
const asset = "0x75edC9335175Fc0552D51D48439F229c10420fe3" as const;
const receiver = "0x71d066Eb5C9402BB8bA8ED406D5D51edd320F862" as const;
const proxy = "0x402085c248EeA27D92E8b30b2C58ed07f9E20001" as const;
const payer = "0x1111111111111111111111111111111111111111" as const;
const providerURL = "https://provider.example/weather";
const quoteId = "qt_x40207_test";
const quoteNonce = "10568826815428186288798852844195595740758965268328158855399367220369343004355";

function paymentRequiredHeader(overrides?: {
  readonly amount?: string;
  readonly quoteId?: unknown;
  readonly permit2Nonce?: unknown;
  readonly includeQuoteId?: boolean;
  readonly includePermit2Nonce?: boolean;
}): string {
  const extra: Record<string, unknown> = { assetTransferMethod: "permit2", paymentFlow: "upfront" };
  if (overrides?.includeQuoteId === true || overrides?.quoteId !== undefined) {
    extra.quoteId = overrides?.quoteId;
  }
  if (overrides?.includePermit2Nonce === true || overrides?.permit2Nonce !== undefined) {
    extra.permit2Nonce = overrides?.permit2Nonce;
  }
  return Buffer.from(JSON.stringify({
    x402Version: 2,
    resource: { url: providerURL },
    accepts: [{
      scheme: "exact",
      network,
      asset,
      amount: overrides?.amount ?? "100000",
      payTo: receiver,
      maxTimeoutSeconds: 300,
      extra,
    }],
  })).toString("base64");
}

function dynamicPaymentRequiredHeader(amount = "100000"): string {
  return paymentRequiredHeader({ amount, quoteId, permit2Nonce: quoteNonce });
}

function supportedResponse(): Response {
  return Response.json({
    kinds: [{ x402Version: 2, scheme: "exact", network, extra: { assetTransferMethod: "permit2", paymentFlow: "upfront" } }],
    extensions: [],
    signers: {},
  });
}

function paymentResponseHeader(): string {
  return Buffer.from(JSON.stringify({ success: true, transaction: "0xabc", network, payer, amount: "100000" })).toString("base64");
}

function signer(): { signer: EvmPayerSigner; signed: unknown[] } {
  const signed: unknown[] = [];
  return {
    signed,
    signer: {
      address: payer,
      async signTypedData(message) {
        signed.push(message);
        return "0x" + "11".repeat(65) as `0x${string}`;
      },
    },
  };
}

function adapter(fetchImplementation: typeof fetch, payerSigner: EvmPayerSigner, preflight?: PreflightClient): ThinPayerAdapter {
  return new ThinPayerAdapter({
    profile: {
      chainId: 968,
      network,
      usdtAddress: asset,
      permit2ProxyAddress: proxy,
      facilitatorURL: "https://facilitator.example",
    },
    signer: payerSigner,
    fetch: fetchImplementation,
    preflight,
    policy: { maxAmountAtomic: 100000n },
  });
}

test("signs one Permit2 payload, retries the original request, and parses PAYMENT-RESPONSE", async () => {
  const { signer: payerSigner, signed } = signer();
  const requests: Request[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    if (request.url === providerURL && requests.filter(value => value.url === providerURL).length === 1) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": paymentRequiredHeader() } });
    }
    if (request.url === "https://facilitator.example/supported") {
      return supportedResponse();
    }
    return new Response(JSON.stringify({ weather: "sunny" }), {
      status: 200,
      headers: { "Content-Type": "application/json", "PAYMENT-RESPONSE": paymentResponseHeader() },
    });
  };

  const result = await adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL, { method: "POST", body: "{}" });

  assert.equal(result.kind, "settled");
  assert.equal(signed.length, 1);
  assert.equal((signed[0] as { primaryType: string }).primaryType, "PermitWitnessTransferFrom");
  assert.equal(requests.filter(request => request.url === providerURL).length, 2);
  assert.match(requests[2].headers.get("PAYMENT-SIGNATURE") ?? "", /^[A-Za-z0-9+/]+=*$/);
  assert.equal(result.settlement.transaction, "0xabc");
});

test("default browser fetch retains the global receiver", async t => {
  const originalFetch = globalThis.fetch;
  let receiver: unknown;
  globalThis.fetch = function (this: unknown): Promise<Response> {
    receiver = this;
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  } as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const { signer: payerSigner } = signer();
  const payerAdapter = new ThinPayerAdapter({
    profile: { chainId: 968, network, usdtAddress: asset, permit2ProxyAddress: proxy, facilitatorURL: "https://facilitator.example" },
    signer: payerSigner,
    policy: { maxAmountAtomic: 100000n },
  });

  const result = await payerAdapter.fetchWithPayment(providerURL);
  assert.equal(result.kind, "unpaid");
  assert.equal(receiver, globalThis);
});

test("does not sign when preflight blocks payment", async () => {
  const { signer: payerSigner, signed } = signer();
  const preflight: PreflightClient = {
    async check() {
      return {
        ready: false,
        checks: [{ name: "permit2_allowance", status: "BLOCKED" }],
        recovery_actions: [{ type: "APPROVE_PERMIT2", chain_id: 968, to: asset, selector: "0x095ea7b3" }],
        checked_at: "2026-10-12T00:00:00Z",
        expires_at: "2026-10-12T00:00:30Z",
      };
    },
  };
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === providerURL) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": paymentRequiredHeader() } });
    }
    return supportedResponse();
  };

  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner, preflight).fetchWithPayment(providerURL),
    { name: "PreflightBlockedError", code: "PREFLIGHT_BLOCKED" },
  );
  assert.equal(signed.length, 0);
});

test("agentPayURL enables the B5.4 HTTP preflight route without manual client wiring", async () => {
  const { signer: payerSigner, signed } = signer();
  const requests: Request[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    if (request.url === "https://agentpay.example/v1/payments:preflight") {
      return Response.json({
        data: {
          ready: true,
          checks: ["network", "asset", "balance", "permit2_allowance", "gas_for_first_approval"].map(name => ({ name, status: "PASS" })),
          recovery_actions: [],
          checked_at: "2026-10-13T00:00:00Z",
          expires_at: "2026-10-13T00:00:30Z",
          retryable: false,
        },
      });
    }
    if (request.url === "https://facilitator.example/supported") {
      return supportedResponse();
    }
    if (request.headers.get("PAYMENT-SIGNATURE") === null) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": paymentRequiredHeader() } });
    }
    return new Response(null, { status: 200, headers: { "PAYMENT-RESPONSE": paymentResponseHeader() } });
  };
  const payerAdapter = new ThinPayerAdapter({
    profile: { chainId: 968, network, usdtAddress: asset, permit2ProxyAddress: proxy, facilitatorURL: "https://facilitator.example" },
    signer: payerSigner,
    fetch: fetchImplementation,
    agentPayURL: "https://agentpay.example",
    policy: { maxAmountAtomic: 100000n },
  });

  const result = await payerAdapter.fetchWithPayment(providerURL);

  assert.equal(result.kind, "settled");
  assert.equal(signed.length, 1);
  const preflightRequest = requests.find(request => request.url === "https://agentpay.example/v1/payments:preflight");
  assert.ok(preflightRequest);
  assert.match(await preflightRequest.text(), /"account_type":"EOA"/);
});

test("rejects a retryable or unsafe preflight response before creating a signature", async () => {
  const { signer: payerSigner, signed } = signer();
  const retryablePreflight: PreflightClient = {
    async check() {
      return {
        ready: true,
        retryable: true,
        checks: [{ name: "network", status: "PASS" }],
        recovery_actions: [],
        checked_at: "2026-10-13T00:00:00Z",
        expires_at: "2026-10-13T00:00:30Z",
      };
    },
  };
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": paymentRequiredHeader() } });
  };

  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner, retryablePreflight).fetchWithPayment(providerURL),
    { name: "AgentPayPayerError", code: "PREFLIGHT_INVALID" },
  );
  assert.equal(signed.length, 0);

  const unsafeAction: PreflightClient = {
    async check() {
      return {
        ready: false,
        checks: [{ name: "permit2_allowance", status: "BLOCKED" }],
        recovery_actions: [{ type: "APPROVE_PERMIT2", chain_id: 968, to: receiver, selector: "0x095ea7b3" }],
        checked_at: "2026-10-13T00:00:00Z",
        expires_at: "2026-10-13T00:00:30Z",
      };
    },
  };
  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner, unsafeAction).preflight({ x402Version: 2 }),
    { name: "AgentPayPayerError", code: "PREFLIGHT_INVALID" },
  );
});

test("an indeterminate signed retry can only resend the original payment signature", async () => {
  const { signer: payerSigner, signed } = signer();
  let signedRequestCount = 0;
  const paymentHeaders: string[] = [];
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") {
      return supportedResponse();
    }
    const signature = request.headers.get("PAYMENT-SIGNATURE");
    if (signature === null) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": paymentRequiredHeader() } });
    }
    paymentHeaders.push(signature);
    signedRequestCount += 1;
    if (signedRequestCount === 1) {
      throw new TypeError("connection reset after signed request");
    }
    return new Response(null, { status: 202 });
  };

  const first = await adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL);
  assert.equal(first.kind, "unknown");
  if (first.kind !== "unknown") throw new Error("expected unknown result");
  const retried = await first.attempt.retry();

  assert.equal(retried.kind, "pending");
  assert.equal(signed.length, 1);
  assert.deepEqual(paymentHeaders, [paymentHeaders[0], paymentHeaders[0]]);
});

test("a signed provider 5xx without PAYMENT-RESPONSE retains the original signature for retry", async () => {
  const { signer: payerSigner, signed } = signer();
  const paymentHeaders: string[] = [];
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    const signature = request.headers.get("PAYMENT-SIGNATURE");
    if (signature === null) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": paymentRequiredHeader() } });
    }
    paymentHeaders.push(signature);
    if (paymentHeaders.length === 1) {
      return Response.json({ error: "payment processing did not complete", detail: "provider_error" }, { status: 502 });
    }
    return new Response(null, { status: 200, headers: { "PAYMENT-RESPONSE": paymentResponseHeader() } });
  };

  const first = await adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL);
  assert.equal(first.kind, "unknown");
  if (first.kind !== "unknown") throw new Error("expected unknown result");
  assert.equal(first.response?.status, 502);
  await first.attempt.retry();

  assert.equal(signed.length, 1);
  assert.deepEqual(paymentHeaders, [paymentHeaders[0], paymentHeaders[0]]);
});

test("a signed provider terminal rejection exposes only its safe reason code", async () => {
  const { signer: payerSigner, signed } = signer();
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    if (request.headers.get("PAYMENT-SIGNATURE") === null) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": paymentRequiredHeader() } });
    }
    return Response.json({ error: "payment processing did not complete", detail: "PAYMENT_SETTLEMENT_REJECTED", reason: "permit2_allowance_required" }, { status: 422 });
  };

  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL),
    (error: unknown) => error instanceof AgentPayPayerError && error.code === "PAYMENT_RETRY_REJECTED" &&
      error.status === 422 && error.message.includes("permit2_allowance_required"),
  );
  assert.equal(signed.length, 1);
});

test("HTTP preflight returns audited recovery actions without executing them", async () => {
  let requestBody = "";
  const client = HTTPPreflightClient.fromBaseURL("https://agentpay.example", async (_input, init) => {
    requestBody = String(init?.body);
    return Response.json({
      data: {
        ready: false,
        checks: [{ name: "permit2_allowance", status: "BLOCKED" }],
        recovery_actions: [{ type: "APPROVE_PERMIT2", chain_id: 968, to: asset, selector: "0x095ea7b3" }],
        checked_at: "2026-10-12T00:00:00Z",
        expires_at: "2026-10-12T00:00:30Z",
        retryable: true,
      },
    });
  });

  const result = await client.check({ paymentRequired: { x402Version: 2 }, payerAddress: payer, accountType: "EOA" });

  assert.equal(result.ready, false);
  assert.equal(result.retryable, true);
  assert.equal(result.recovery_actions[0].type, "APPROVE_PERMIT2");
  assert.match(requestBody, /payer_address/);
});

test("dynamic quote injects permit2Nonce, returns quoteId header, and settles once", async () => {
  const { signer: payerSigner, signed } = signer();
  const signedRequests: Request[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    if (request.headers.get("PAYMENT-SIGNATURE") === null) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": dynamicPaymentRequiredHeader() } });
    }
    signedRequests.push(request);
    return new Response(null, { status: 200, headers: { "PAYMENT-RESPONSE": paymentResponseHeader() } });
  };

  const result = await adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL, { method: "POST", body: "{}" });

  assert.equal(result.kind, "settled");
  assert.equal(signed.length, 1);
  const typed = signed[0] as { message: { nonce: bigint } };
  assert.equal(typed.message.nonce, BigInt(quoteNonce));
  assert.equal(signedRequests[0].headers.get(QuoteIDHeader), quoteId);
  const paymentSignature = signedRequests[0].headers.get("PAYMENT-SIGNATURE");
  assert.ok(paymentSignature);
  const payload = JSON.parse(Buffer.from(paymentSignature, "base64").toString("utf8")) as {
    accepted: { extra: Record<string, string> };
    payload: { permit2Authorization: { nonce: string } };
  };
  assert.equal(payload.accepted.extra.quoteId, quoteId);
  assert.equal(payload.accepted.extra.permit2Nonce, quoteNonce);
  assert.equal(payload.payload.permit2Authorization.nonce, quoteNonce);
});

test("authorizePayment sees amount, resource, and quote metadata for dynamic quotes", async () => {
  const { signer: payerSigner } = signer();
  let seen: PaymentAuthorizationContext | undefined;
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    if (request.headers.get("PAYMENT-SIGNATURE") === null) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": dynamicPaymentRequiredHeader("90000") } });
    }
    return new Response(null, { status: 200, headers: { "PAYMENT-RESPONSE": paymentResponseHeader() } });
  };
  const payerAdapter = new ThinPayerAdapter({
    profile: { chainId: 968, network, usdtAddress: asset, permit2ProxyAddress: proxy, facilitatorURL: "https://facilitator.example" },
    signer: payerSigner,
    fetch: fetchImplementation,
    policy: {
      maxAmountAtomic: 100000n,
      authorizePayment: context => {
        seen = context;
        return true;
      },
    },
  });

  await payerAdapter.fetchWithPayment(providerURL);
  assert.ok(seen);
  assert.equal(seen.amountAtomic, 90000n);
  assert.equal(seen.resourceURL?.href, providerURL);
  assert.equal(seen.quoteId, quoteId);
  assert.equal(seen.requirement.amount, "90000");
});

test("dynamic amount above maxAmountAtomic never signs", async () => {
  const { signer: payerSigner, signed } = signer();
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": dynamicPaymentRequiredHeader("100001") } });
  };

  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL),
    { name: "AgentPayPayerError", code: "PAYMENT_NOT_AUTHORIZED" },
  );
  assert.equal(signed.length, 0);
});

test("dynamic pending/unknown retries reuse the same signature and quote header", async () => {
  const { signer: payerSigner, signed } = signer();
  const quoteHeaders: Array<string | null> = [];
  const paymentHeaders: string[] = [];
  let signedCount = 0;
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    const signature = request.headers.get("PAYMENT-SIGNATURE");
    if (signature === null) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": dynamicPaymentRequiredHeader() } });
    }
    paymentHeaders.push(signature);
    quoteHeaders.push(request.headers.get(QuoteIDHeader));
    signedCount += 1;
    if (signedCount === 1) return new Response(null, { status: 202 });
    if (signedCount === 2) throw new TypeError("connection reset");
    return new Response(null, { status: 200, headers: { "PAYMENT-RESPONSE": paymentResponseHeader() } });
  };

  const first = await adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL);
  assert.equal(first.kind, "pending");
  if (first.kind !== "pending") throw new Error("expected pending");
  assert.equal(first.attempt.quoteId, quoteId);

  const second = await first.attempt.retry();
  assert.equal(second.kind, "unknown");
  if (second.kind !== "unknown") throw new Error("expected unknown");
  const settled = await second.attempt.retry();

  assert.equal(settled.kind, "settled");
  assert.equal(signed.length, 1);
  assert.deepEqual(paymentHeaders, [paymentHeaders[0], paymentHeaders[0], paymentHeaders[0]]);
  assert.deepEqual(quoteHeaders, [quoteId, quoteId, quoteId]);
});

test("pays a saved challenge without probing and restores the same signed request from JSON", async () => {
  const { signer: payerSigner, signed } = signer();
  const originalBody = Uint8Array.of(0, 0x80, 0xff, 0x41);
  const url = providerURL + "?format=binary&unit=c";
  const original = new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      Accept: "application/json",
      "Accept-Language": "zh-CN, en;q=0.8",
    },
    body: originalBody,
    credentials: "omit",
  });
  const signatures: string[] = [];
  let serializedAttempt: string | undefined;
  let preflightCalls = 0;
  let capabilityCalls = 0;
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") {
      capabilityCalls++;
      return supportedResponse();
    }
    assert.notEqual(serializedAttempt, undefined);
    assert.equal(request.url, url);
    assert.equal(request.method, "POST");
    assert.equal(request.credentials, "omit");
    assert.equal(request.redirect, "manual");
    assert.equal(request.headers.get("Content-Type"), "application/octet-stream");
    assert.equal(request.headers.get("Accept"), "application/json");
    assert.equal(request.headers.get("Accept-Language"), "zh-CN, en;q=0.8");
    assert.deepEqual(new Uint8Array(await request.arrayBuffer()), originalBody);
    assert.equal(request.headers.get(QuoteIDHeader), quoteId);
    const signature = request.headers.get("PAYMENT-SIGNATURE");
    assert.ok(signature, "the Provider's first request carries the payment signature");
    signatures.push(signature);
    if (signatures.length === 1) {
      return new Response(null, { status: 202, headers: { "Retry-After": "3" } });
    }
    return new Response(null, { status: 200, headers: { "PAYMENT-RESPONSE": paymentResponseHeader() } });
  };
  const preflight: PreflightClient = {
    async check(input) {
      preflightCalls++;
      assert.equal(input.accountType, "EOA");
      const challenge = JSON.parse(Buffer.from(dynamicPaymentRequiredHeader(), "base64").toString());
      assert.deepEqual(input.paymentRequired, challenge);
      return {
        ready: true,
        checks: [],
        recovery_actions: [],
        checked_at: "2026-12-16T00:00:00Z",
        expires_at: "2026-12-16T00:01:00Z",
      };
    },
  };
  const instance = adapter(fetchImplementation, payerSigner, preflight);
  const first = await instance.fetchWithPaymentRequired(original, dynamicPaymentRequiredHeader(), {
    async onSigned(attempt) {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(signed.length, 1);
      assert.equal(signatures.length, 0);
      assert.equal(attempt.quoteId, quoteId);
      assert.equal(attempt.paymentSignature.length > 0, true);
      serializedAttempt = JSON.stringify(attempt);
    },
  });

  assert.equal(first.kind, "pending");
  assert.equal(first.response?.headers.get("Retry-After"), "3");
  assert.equal(signatures.length, 1);
  assert.equal(original.bodyUsed, false);

  const restored = JSON.parse(serializedAttempt!) as SignedPaymentAttempt;
  assert.equal(restored.paymentSignature, signatures[0]);
  const restarted = adapter(fetchImplementation, payerSigner, preflight);
  await assert.rejects(
    () => restarted.retry({ ...restored, quoteId: "other_quote" }),
    { code: "PAYMENT_ATTEMPT_INVALID" },
  );
  assert.equal(signatures.length, 1);
  const settled = await restarted.retry(restored);
  assert.equal(settled.kind, "settled");
  assert.deepEqual(signatures, [restored.paymentSignature, restored.paymentSignature]);
  assert.equal(signed.length, 1);
  assert.equal(preflightCalls, 1);
  assert.equal(capabilityCalls, 1);
});

test("a failure saving an existing challenge's signature prevents any Provider request", async () => {
  const { signer: payerSigner, signed } = signer();
  const calls: string[] = [];
  const instance = adapter(async input => {
    calls.push(new Request(input).url);
    return supportedResponse();
  }, payerSigner);
  const failure = new Error("storage unavailable");
  await assert.rejects(
    () => instance.fetchWithPaymentRequired(new Request(providerURL), dynamicPaymentRequiredHeader(), {
      onSigned(attempt) {
        assert.equal(attempt.bodyBase64, null);
        throw failure;
      },
    }),
    { code: "ON_SIGNED_FAILED", cause: failure },
  );
  assert.equal(signed.length, 1);
  assert.deepEqual(calls, ["https://facilitator.example/supported"]);
});

test("explicit QUOTE_EXPIRED after signing allows the caller to re-authorize", async () => {
  const { signer: payerSigner, signed } = signer();
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    if (request.headers.get("PAYMENT-SIGNATURE") === null) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": dynamicPaymentRequiredHeader() } });
    }
    return Response.json({ error: { code: "QUOTE_EXPIRED", message: "payment quote has expired", retryable: false } }, { status: 400 });
  };

  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL),
    (error: unknown) => error instanceof AgentPayPayerError && error.code === "QUOTE_EXPIRED" && error.status === 400,
  );
  assert.equal(signed.length, 1);
});

test("a generic signed 402 still rejects automatic re-signing", async () => {
  const { signer: payerSigner, signed } = signer();
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    if (request.headers.get("PAYMENT-SIGNATURE") === null) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": dynamicPaymentRequiredHeader() } });
    }
    return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": dynamicPaymentRequiredHeader() } });
  };

  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL),
    { name: "AgentPayPayerError", code: "PAYMENT_RETRY_REJECTED" },
  );
  assert.equal(signed.length, 1);
});

test("incomplete dynamic quote challenge is rejected before signing", async () => {
  const { signer: payerSigner, signed } = signer();
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    return new Response(null, {
      status: 402,
      headers: { "PAYMENT-REQUIRED": paymentRequiredHeader({ quoteId, /* missing permit2Nonce */ }) },
    });
  };

  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL),
    { name: "AgentPayPayerError", code: "PAYMENT_REQUIRED_INVALID" },
  );
  assert.equal(signed.length, 0);
});

test("wrong-typed quote binding fields are rejected instead of fixed-price signing", async () => {
  const { signer: payerSigner, signed } = signer();
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    return new Response(null, {
      status: 402,
      headers: {
        "PAYMENT-REQUIRED": paymentRequiredHeader({
          includeQuoteId: true,
          includePermit2Nonce: true,
          quoteId: null,
          permit2Nonce: 123,
        }),
      },
    });
  };

  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL),
    { name: "AgentPayPayerError", code: "PAYMENT_REQUIRED_INVALID" },
  );
  assert.equal(signed.length, 0);
});

test("permit2Nonce equal to 2^256 is rejected before the signer runs", async () => {
  const { signer: payerSigner, signed } = signer();
  const overflowNonce = (1n << 256n).toString();
  assert.equal(overflowNonce.length, 78);
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    return new Response(null, {
      status: 402,
      headers: {
        "PAYMENT-REQUIRED": paymentRequiredHeader({
          quoteId,
          permit2Nonce: overflowNonce,
        }),
      },
    });
  };

  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL),
    { name: "AgentPayPayerError", code: "PAYMENT_REQUIRED_INVALID" },
  );
  assert.equal(signed.length, 0);
});

test("HTTP 410 with PAYMENT-RESPONSE still surfaces QUOTE_EXPIRED", async () => {
  const { signer: payerSigner, signed } = signer();
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    if (request.headers.get("PAYMENT-SIGNATURE") === null) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": dynamicPaymentRequiredHeader() } });
    }
    return new Response(null, {
      status: 410,
      headers: { "PAYMENT-RESPONSE": paymentResponseHeader() },
    });
  };

  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL),
    (error: unknown) => error instanceof AgentPayPayerError && error.code === "QUOTE_EXPIRED" && error.status === 410,
  );
  assert.equal(signed.length, 1);
});

test("5xx with explicit QUOTE_EXPIRED does not become unknown retry", async () => {
  const { signer: payerSigner, signed } = signer();
  const fetchImplementation: typeof fetch = async input => {
    const request = new Request(input);
    if (request.url === "https://facilitator.example/supported") return supportedResponse();
    if (request.headers.get("PAYMENT-SIGNATURE") === null) {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": dynamicPaymentRequiredHeader() } });
    }
    return Response.json(
      { error: { code: "QUOTE_EXPIRED", message: "payment quote has expired", retryable: false } },
      { status: 503 },
    );
  };

  await assert.rejects(
    () => adapter(fetchImplementation, payerSigner).fetchWithPayment(providerURL),
    (error: unknown) => error instanceof AgentPayPayerError && error.code === "QUOTE_EXPIRED" && error.status === 503,
  );
  assert.equal(signed.length, 1);
});
