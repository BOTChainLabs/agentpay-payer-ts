import { x402Client, x402HTTPClient } from "@x402/fetch";
import { isPermit2Payload, PERMIT2_ADDRESS, x402ExactPermit2ProxyAddress } from "@x402/evm";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { decodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";

import { AgentPayPayerError, PreflightBlockedError } from "./errors.js";
import { HTTPPreflightClient } from "./preflight.js";
import {
  createQuotedPermit2PaymentPayload,
  extractQuoteBinding,
  QuoteIDHeader,
  type QuoteBinding,
} from "./quote.js";
import type {
  BotChainProfile,
  EvmPayerSigner,
  PaymentAttempt,
  PaymentFetchResult,
  PayerPolicy,
  PreflightClient,
  SignedPaymentAttempt,
} from "./types.js";

const supportedCacheTTLMilliseconds = 60_000;
const quoteExpiredCode = "QUOTE_EXPIRED";

// Browser fetch is a Window-bound Web API. Storing window.fetch directly and later invoking it
// as a plain function loses its receiver, producing "Illegal invocation" before the 402 request
// reaches the Provider. Keep this wrapper rather than a captured method reference.
const defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init);

export interface ThinPayerAdapterOptions {
  readonly profile: BotChainProfile;
  readonly signer: EvmPayerSigner;
  readonly policy?: PayerPolicy;
  /** AgentPay public base URL. Creates the B5.4 HTTP client automatically. */
  readonly agentPayURL?: string | URL;
  /** Use for a non-HTTP transport or tests. Cannot be combined with agentPayURL. */
  readonly preflight?: PreflightClient;
  readonly fetch?: typeof globalThis.fetch;
  readonly supportedCacheTTLMilliseconds?: number;
}

export interface PaymentFetchOptions {
  /** Defaults to true when a PreflightClient was configured. */
  readonly preflight?: boolean;
  /** Waits for the caller to persist the signed attempt. A failure stops submission. */
  readonly onSigned?: (attempt: SignedPaymentAttempt) => void | Promise<void>;
}

/**
 * ThinPayerAdapter owns only the payer-side protocol work. It neither creates AgentPay orders
 * nor settles on-chain: the retried request is processed by the Provider SDK and AgentPay.
 */
export class ThinPayerAdapter {
  private readonly profile: BotChainProfile;
  private readonly signer: EvmPayerSigner;
  private readonly policy: PayerPolicy;
  private readonly preflightClient?: PreflightClient;
  private readonly fetchImplementation: typeof fetch;
  private readonly httpClient: x402HTTPClient;
  private readonly supportedCacheTTL: number;
  private supportedAt?: number;

  constructor(options: ThinPayerAdapterOptions) {
    validateProfile(options.profile);
    this.profile = options.profile;
    this.signer = options.signer;
    this.policy = options.policy ?? {};
    this.fetchImplementation = options.fetch ?? defaultFetch;
    if (options.agentPayURL !== undefined && options.preflight !== undefined) {
      throw new AgentPayPayerError("INVALID_CONFIGURATION", "agentPayURL and preflight cannot be configured together");
    }
    this.preflightClient = options.preflight ?? (options.agentPayURL === undefined
      ? undefined
      : HTTPPreflightClient.fromBaseURL(options.agentPayURL, this.fetchImplementation));
    this.supportedCacheTTL = options.supportedCacheTTLMilliseconds ?? supportedCacheTTLMilliseconds;
    if (!Number.isSafeInteger(this.supportedCacheTTL) || this.supportedCacheTTL < 1) {
      throw new AgentPayPayerError("INVALID_CONFIGURATION", "supported capability cache TTL must be positive");
    }

    const client = new x402Client();
    registerExactEvmScheme(client, {
      signer: this.signer,
      networks: [this.profile.network],
      ...(this.profile.rpcUrl === undefined ? {} : { schemeOptions: { [this.profile.chainId]: { rpcUrl: this.profile.rpcUrl } } }),
    });
    // BOT Chain USDT is not in the upstream default-asset table. Register it explicitly so the
    // official client's own spend controls remain active instead of disabling them globally.
    client.setSpendControls({
      allowedAssets: [{
        network: this.profile.network,
        asset: this.profile.usdtAddress,
        ...(this.policy.maxAmountAtomic === undefined ? {} : { maxAmountPerPayment: this.policy.maxAmountAtomic.toString() }),
      }],
    });
    this.httpClient = new x402HTTPClient(client);
  }

  async preflight(paymentRequired: unknown, signal?: AbortSignal) {
    if (this.preflightClient === undefined) {
      throw new AgentPayPayerError("PREFLIGHT_NOT_CONFIGURED", "preflight is not configured for this payer adapter");
    }
    // X402-05: quote binding is embedded in paymentRequired; Preflight reads extra.quoteId server-side.
    const result = await this.preflightClient.check({ paymentRequired, payerAddress: this.signer.address, accountType: "EOA", signal });
    this.assertPreflightResult(result);
    return result;
  }

  /** Sends an unpaid request once, then exactly once more with a signed PAYMENT-SIGNATURE on 402. */
  async fetchWithPayment(
    input: RequestInfo | URL,
    init?: RequestInit,
    options: PaymentFetchOptions = {},
  ): Promise<PaymentFetchResult> {
    const original = new Request(input, init);
    const firstResponse = await this.fetchImplementation(original.clone());
    if (firstResponse.status !== 402) {
      return { kind: "unpaid", response: firstResponse };
    }

    return this.payWithChallenge(original, firstResponse.headers.get("PAYMENT-REQUIRED"), options);
  }

  /** Pays an existing 402 using the original request, with no new unpaid request. */
  async fetchWithPaymentRequired(
    original: Request,
    paymentRequiredHeader: string,
    options: PaymentFetchOptions = {},
  ): Promise<PaymentFetchResult> {
    return this.payWithChallenge(original.clone(), paymentRequiredHeader, options);
  }

  /** Replays an authenticated, previously persisted attempt without requesting a new signature. */
  async retry(attempt: SignedPaymentAttempt, signal?: AbortSignal): Promise<PaymentFetchResult> {
    let original: Request;
    let payload: PaymentPayload;
    try {
      if (attempt.version !== 1 || typeof attempt.paymentSignature !== "string" || attempt.paymentSignature === "" ||
          typeof attempt.method !== "string" || attempt.method === "" || !isHTTPURL(attempt.url) ||
          !isRecord(attempt.headers) || Array.isArray(attempt.headers) ||
          Object.values(attempt.headers).some(value => typeof value !== "string") ||
          !["include", "omit", "same-origin"].includes(attempt.credentials) ||
          (attempt.bodyBase64 !== null && typeof attempt.bodyBase64 !== "string")) {
        throw new Error("invalid saved request");
      }
      payload = decodePaymentSignatureHeader(attempt.paymentSignature);
      const requirement = payload.accepted;
      const quote = extractQuoteBinding(requirement);
      if (payload.resource === undefined || !sameResource(payload.resource.url, attempt.url) ||
          !this.matchesProfile(requirement) || quote?.quoteId !== attempt.quoteId) {
        throw new Error("saved request does not match the signed payment");
      }
      this.assertPayload(payload, requirement, quote);
      original = new Request(attempt.url, {
        method: attempt.method,
        headers: attempt.headers,
        credentials: attempt.credentials,
        body: attempt.bodyBase64 === null ? null : Uint8Array.from(atob(attempt.bodyBase64), byte => byte.charCodeAt(0)),
        signal,
      });
    } catch {
      throw new AgentPayPayerError("PAYMENT_ATTEMPT_INVALID", "saved attempt does not describe a supported signed payment");
    }
    return this.sendSignedRequest(original, payload, attempt.paymentSignature, attempt.quoteId);
  }

  private async payWithChallenge(
    original: Request,
    paymentRequiredHeader: string | null,
    options: PaymentFetchOptions,
  ): Promise<PaymentFetchResult> {
    if (original.mode === "no-cors") {
      throw new AgentPayPayerError("INVALID_CONFIGURATION", "payment requests require a fetch mode that permits payment headers");
    }
    let required: PaymentRequired;
    try {
      if (!paymentRequiredHeader) throw new Error("missing PAYMENT-REQUIRED");
      required = decodePaymentRequiredHeader(paymentRequiredHeader);
    } catch (cause) {
      throw new AgentPayPayerError("PAYMENT_REQUIRED_INVALID", "402 response has no valid PAYMENT-REQUIRED header", { cause });
    }
    const requirement = this.selectRequirement(required, original.url);
    const quote = extractQuoteBinding(requirement);
    await this.ensureFacilitatorSupports(requirement);

    if (options.preflight ?? this.preflightClient !== undefined) {
      const result = await this.preflight(required, original.signal);
      if (!result.ready || result.retryable === true) {
        throw new PreflightBlockedError(result);
      }
    }

    await this.authorizePayment(requirement, original.url, required, quote);
    const payload = await this.createPaymentPayload(required, requirement, quote);
    this.assertPayload(payload, requirement, quote);
    const paymentSignature = encodePaymentSignatureHeader(payload);
    if (options.onSigned !== undefined) {
      try {
        await options.onSigned(await snapshotSignedPayment(original, paymentSignature, quote?.quoteId));
      } catch (cause) {
        throw new AgentPayPayerError("ON_SIGNED_FAILED", "signed attempt could not be saved before submission", { cause });
      }
    }
    return this.sendSignedRequest(original, payload, paymentSignature, quote?.quoteId);
  }

  private async createPaymentPayload(
    required: PaymentRequired,
    requirement: PaymentRequirements,
    quote: QuoteBinding | undefined,
  ): Promise<PaymentPayload> {
    if (quote === undefined) {
      // Fixed-price path keeps the stock official client (random Permit2 nonce).
      return this.httpClient.createPaymentPayload(required);
    }
    // Dynamic quotes must inject the challenge's derived nonce; stock createPaymentPayload cannot.
    return createQuotedPermit2PaymentPayload({
      signer: this.signer,
      paymentRequired: required,
      requirement,
      permit2Nonce: quote.permit2Nonce,
      permit2ProxyAddress: this.profile.permit2ProxyAddress,
    });
  }

  private selectRequirement(required: PaymentRequired, requestURL: string): PaymentRequirements {
    if (!isRecord(required) || required.x402Version !== 2 || !Array.isArray(required.accepts) ||
        !isRecord(required.resource) || typeof required.resource.url !== "string" ||
        !sameResource(required.resource.url, requestURL)) {
      throw new AgentPayPayerError("PAYMENT_PROFILE_UNSUPPORTED", "402 resource does not bind to the requested URL");
    }
    const matching = required.accepts.filter(requirement => this.matchesProfile(requirement));
    if (matching.length !== 1) {
      throw new AgentPayPayerError("PAYMENT_PROFILE_UNSUPPORTED", "402 must offer exactly one supported BOT Chain profile");
    }
    return matching[0];
  }

  private matchesProfile(requirement: PaymentRequirements): boolean {
    return isRecord(requirement) && requirement.scheme === "exact" && requirement.network === this.profile.network &&
      isAddress(requirement.asset) && sameAddress(requirement.asset, this.profile.usdtAddress) &&
      typeof requirement.amount === "string" && isAtomicAmount(requirement.amount) && BigInt(requirement.amount) > 0n &&
      isAddress(requirement.payTo) && isRecord(requirement.extra) &&
      requirement.extra.assetTransferMethod === "permit2" && requirement.extra.paymentFlow === "upfront";
  }

  private async authorizePayment(
    requirement: PaymentRequirements,
    requestURL: string,
    required: PaymentRequired,
    quote: QuoteBinding | undefined,
  ): Promise<void> {
    const amountAtomic = BigInt(requirement.amount);
    if (this.policy.maxAmountAtomic !== undefined && amountAtomic > this.policy.maxAmountAtomic) {
      throw new AgentPayPayerError("PAYMENT_NOT_AUTHORIZED", "payment amount exceeds the configured payer limit");
    }
    if (this.policy.authorizePayment !== undefined) {
      const resourceURL = new URL(required.resource?.url ?? requestURL);
      const approved = await this.policy.authorizePayment({
        requestURL: new URL(requestURL),
        payer: this.signer.address,
        requirement,
        amountAtomic,
        resourceURL,
        ...(quote === undefined ? {} : { quoteId: quote.quoteId }),
      });
      if (!approved) {
        throw new AgentPayPayerError("PAYMENT_NOT_AUTHORIZED", "payment was rejected by the payer policy");
      }
    }
  }

  private assertPreflightResult(result: Awaited<ReturnType<PreflightClient["check"]>>): void {
    const checkedAt = Date.parse(result.checked_at);
    const expiresAt = Date.parse(result.expires_at);
    if (!Number.isFinite(checkedAt) || !Number.isFinite(expiresAt) || expiresAt <= checkedAt) {
      throw new AgentPayPayerError("PREFLIGHT_INVALID", "preflight response contains invalid timestamps");
    }
    for (const check of result.checks) {
      if (!["PASS", "BLOCKED", "FAIL", "UNKNOWN"].includes(check.status)) {
        throw new AgentPayPayerError("PREFLIGHT_INVALID", "preflight response contains an invalid check status");
      }
    }
    for (const action of result.recovery_actions) {
      if (action.type !== "APPROVE_PERMIT2" || action.chain_id !== this.profile.chainId ||
          !sameAddress(action.to, this.profile.usdtAddress) || action.selector.toLowerCase() !== "0x095ea7b3") {
        throw new AgentPayPayerError("PREFLIGHT_INVALID", "preflight response contains an unaudited recovery action");
      }
    }
    if (result.ready && (result.retryable === true || result.checks.some(check => check.status !== "PASS") || result.recovery_actions.length !== 0)) {
      throw new AgentPayPayerError("PREFLIGHT_INVALID", "preflight marked an incomplete result as ready");
    }
  }

  private assertPayload(payload: PaymentPayload, requirement: PaymentRequirements, quote: QuoteBinding | undefined): void {
    // The core wire type intentionally keeps payload as a generic object. The official EVM guard
    // narrows it below; the cast is the protocol boundary, not a hand-written payload parser.
    const evmPayload = payload.payload as Parameters<typeof isPermit2Payload>[0];
    if (payload.x402Version !== 2 || !sameRequirement(payload.accepted, requirement) || !isPermit2Payload(evmPayload)) {
      throw new AgentPayPayerError("PAYMENT_PAYLOAD_INVALID", "official x402 client produced an unexpected payment payload");
    }
    const authorization = evmPayload.permit2Authorization;
    if (!sameAddress(authorization.from, this.signer.address) || !sameAddress(authorization.permitted.token, requirement.asset) ||
        authorization.permitted.amount !== requirement.amount ||
        !sameAddress(authorization.spender, this.profile.permit2ProxyAddress) || !sameAddress(authorization.witness.to, requirement.payTo)) {
      throw new AgentPayPayerError("PAYMENT_PAYLOAD_INVALID", "Permit2 authorization does not match the selected payment requirement");
    }
    if (quote !== undefined) {
      if (authorization.nonce !== quote.permit2Nonce) {
        throw new AgentPayPayerError("PAYMENT_PAYLOAD_INVALID", "Permit2 nonce does not match the quoted permit2Nonce");
      }
      const acceptedQuoteId = extraString(payload.accepted.extra, "quoteId");
      if (acceptedQuoteId !== quote.quoteId) {
        throw new AgentPayPayerError("PAYMENT_PAYLOAD_INVALID", "signed payload is missing the challenge quoteId");
      }
    }
  }

  private async sendSignedRequest(
    original: Request,
    payload: PaymentPayload,
    paymentSignature: string,
    quoteId?: string,
  ): Promise<PaymentFetchResult> {
    const send = async (): Promise<PaymentFetchResult> => {
      let response: Response;
      try {
        response = await this.fetchImplementation(withPaymentHeaders(original, paymentSignature, quoteId));
      } catch (cause) {
        return { kind: "unknown", attempt: this.makeAttempt(original, payload, paymentSignature, quoteId), cause };
      }
      if (response.status === 202) {
        return { kind: "pending", response, attempt: this.makeAttempt(original, payload, paymentSignature, quoteId) };
      }
      if (response.status === 402) {
        await this.throwSignedRetryRejection(response);
      }
      // Protocol may use HTTP 410 for unbuilt-order quote expiry; do not treat any PAYMENT-RESPONSE on 410 as settled.
      if (response.status === 410) {
        throw new AgentPayPayerError(
          quoteExpiredCode,
          "payment quote expired before an order was created; caller may re-authorize with a new fetchWithPayment",
          { status: response.status, retryable: false },
        );
      }
      const header = response.headers.get("PAYMENT-RESPONSE");
      if (header === null) {
        // Explicit expiry in the body (Provider 400 today, or a 5xx that still names QUOTE_EXPIRED)
        // must win over the vague 5xx→unknown same-signature path.
        if (await responseIndicatesQuoteExpired(response.clone())) {
          throw new AgentPayPayerError(
            quoteExpiredCode,
            "payment quote expired before an order was created; caller may re-authorize with a new fetchWithPayment",
            { status: response.status, retryable: false },
          );
        }
        const cause = new AgentPayPayerError(
          "PAYMENT_RESPONSE_MISSING",
          `paid provider response is missing PAYMENT-RESPONSE (HTTP ${response.status})`,
          { status: response.status, retryable: response.status >= 500 },
        );
        // Provider 5xx can occur after an order has been prepared or broadcast. It is not safe
        // to create a second Permit2 signature, but retrying the original signed request is safe.
        if (response.status >= 500) {
          return { kind: "unknown", response, attempt: this.makeAttempt(original, payload, paymentSignature, quoteId), cause };
        }
        await this.throwSignedRetryRejection(response, cause);
      }
      try {
        const result = await this.httpClient.processPaymentResult(payload, name => response.headers.get(name), response.status);
        if (result.settleResponse === undefined || result.recovered) {
          throw new Error("unexpected x402 settlement result");
        }
        return { kind: "settled", response, settlement: result.settleResponse as SettleResponse };
      } catch (cause) {
        throw new AgentPayPayerError("PAYMENT_RESPONSE_INVALID", "provider returned an invalid PAYMENT-RESPONSE", { cause });
      }
    };
    return send();
  }

  /**
   * After a signature has been created, another 402 / clear rejection must not silently re-sign.
   * QUOTE_EXPIRED (unbuilt order) is the only rejection that invites the caller to authorize again.
   */
  private async throwSignedRetryRejection(response: Response, cause?: unknown): Promise<never> {
    const reason = await providerRejectionCode(response.clone());
    if (reason === quoteExpiredCode || response.status === 410) {
      throw new AgentPayPayerError(
        quoteExpiredCode,
        "payment quote expired before an order was created; caller may re-authorize with a new fetchWithPayment",
        { status: response.status, retryable: false, cause },
      );
    }
    throw new AgentPayPayerError(
      "PAYMENT_RETRY_REJECTED",
      reason === undefined
        ? `provider rejected the signed payment retry (HTTP ${response.status})`
        : `provider rejected the signed payment retry: ${reason} (HTTP ${response.status})`,
      { status: response.status, retryable: false, cause },
    );
  }

  private makeAttempt(
    original: Request,
    payload: PaymentPayload,
    paymentSignature: string,
    quoteId?: string,
  ): PaymentAttempt {
    return {
      payload,
      ...(quoteId === undefined ? {} : { quoteId }),
      retry: () => this.sendSignedRequest(original, payload, paymentSignature, quoteId),
    };
  }

  private async ensureFacilitatorSupports(requirement: PaymentRequirements): Promise<void> {
    if (this.supportedAt !== undefined && Date.now() - this.supportedAt < this.supportedCacheTTL) {
      return;
    }
    const response = await this.fetchImplementation(new URL("/supported", this.profile.facilitatorURL), { headers: { Accept: "application/json" } });
    if (!response.ok) {
      throw new AgentPayPayerError("FACILITATOR_UNAVAILABLE", `facilitator capability request failed with HTTP ${response.status}`);
    }
    let supported: unknown;
    try {
      supported = await response.json();
    } catch (cause) {
      throw new AgentPayPayerError("FACILITATOR_INVALID", "facilitator capability response is not JSON", { cause });
    }
    if (!supportsRequirement(supported, requirement)) {
      throw new AgentPayPayerError("PAYMENT_PROFILE_UNSUPPORTED", "facilitator does not support the selected BOT Chain payment profile");
    }
    this.supportedAt = Date.now();
  }
}

function validateProfile(profile: BotChainProfile): void {
  if (!Number.isSafeInteger(profile.chainId) || profile.chainId < 1 || profile.network !== `eip155:${profile.chainId}` ||
      !isAddress(profile.usdtAddress) || !isAddress(profile.permit2ProxyAddress) || !isHTTPURL(profile.facilitatorURL)) {
    throw new AgentPayPayerError("INVALID_CONFIGURATION", "BOT Chain profile is invalid");
  }
  if (!sameAddress(PERMIT2_ADDRESS, "0x000000000022D473030F116dDEE9F6B43aC78BA3") ||
      !sameAddress(profile.permit2ProxyAddress, x402ExactPermit2ProxyAddress)) {
    throw new AgentPayPayerError("INVALID_CONFIGURATION", "installed x402 EVM package has an unexpected Permit2 address");
  }
}

function withPaymentHeaders(original: Request, paymentSignature: string, quoteId?: string): Request {
  const headers = new Headers(original.headers);
  headers.set("PAYMENT-SIGNATURE", paymentSignature);
  if (quoteId !== undefined) {
    headers.set(QuoteIDHeader, quoteId);
  } else {
    headers.delete(QuoteIDHeader);
  }
  // A redirected request could carry the signature to a different resource.
  return new Request(original.clone(), { headers, redirect: "manual" });
}

async function snapshotSignedPayment(original: Request, paymentSignature: string, quoteId?: string): Promise<SignedPaymentAttempt> {
  const headers = new Headers(original.headers);
  headers.delete("PAYMENT-SIGNATURE");
  headers.delete(QuoteIDHeader);
  let bodyBase64: string | null = null;
  if (original.body !== null) {
    const bytes = new Uint8Array(await original.clone().arrayBuffer());
    // Converting in chunks keeps large bodies below the JavaScript argument limit.
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    bodyBase64 = btoa(binary);
  }
  return {
    version: 1,
    url: original.url,
    method: original.method,
    headers: Object.fromEntries(headers.entries()),
    credentials: original.credentials,
    bodyBase64,
    paymentSignature,
    ...(quoteId === undefined ? {} : { quoteId }),
  };
}

function supportsRequirement(value: unknown, requirement: PaymentRequirements): boolean {
  if (!isRecord(value) || !Array.isArray(value.kinds)) {
    return false;
  }
  return value.kinds.some(kind => isRecord(kind) && kind.x402Version === 2 && kind.scheme === requirement.scheme &&
    kind.network === requirement.network && isRecord(kind.extra) && kind.extra.assetTransferMethod === "permit2" && kind.extra.paymentFlow === "upfront");
}

async function responseIndicatesQuoteExpired(response: Response): Promise<boolean> {
  return (await providerRejectionCode(response)) === quoteExpiredCode;
}

// A Provider error body is not protocol data. Surface only a short, machine-readable
// code so browser users can distinguish a terminal validation rejection from an
// UNKNOWN settlement result without rendering arbitrary server diagnostics.
async function providerRejectionCode(response: Response): Promise<string | undefined> {
  try {
    const value: unknown = await response.json();
    if (!isRecord(value)) return undefined;
    if (isRecord(value.error) && typeof value.error.code === "string" && isSafeRejectionCode(value.error.code)) {
      return value.error.code;
    }
    for (const key of ["reason", "detail", "code"]) {
      const code = value[key];
      if (typeof code === "string" && isSafeRejectionCode(code)) return code;
    }
  } catch {
    // A non-JSON rejection remains a terminal provider rejection; its HTTP status is enough.
  }
  return undefined;
}

function isSafeRejectionCode(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(value);
}

function extraString(extra: PaymentRequirements["extra"] | undefined, key: string): string | undefined {
  if (extra === undefined || extra === null || typeof extra !== "object") {
    return undefined;
  }
  const value = (extra as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function sameResource(resourceURL: string, requestURL: string): boolean {
  try {
    const resource = new URL(resourceURL);
    const request = new URL(requestURL);
    return resource.origin === request.origin && resource.pathname === request.pathname;
  } catch {
    return false;
  }
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function sameRequirement(left: PaymentRequirements, right: PaymentRequirements): boolean {
  return left.scheme === right.scheme && left.network === right.network && left.asset === right.asset &&
    left.amount === right.amount && left.payTo === right.payTo &&
    left.extra.assetTransferMethod === right.extra.assetTransferMethod && left.extra.paymentFlow === right.extra.paymentFlow;
}

function isAddress(value: unknown): value is `0x${string}` {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function isAtomicAmount(value: string): boolean {
  return /^\d+$/.test(value);
}

function isHTTPURL(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
