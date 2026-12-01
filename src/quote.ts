import { PERMIT2_ADDRESS, permit2WitnessTypes, x402ExactPermit2ProxyAddress } from "@x402/evm";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";

import { AgentPayPayerError } from "./errors.js";
import type { EvmPayerSigner, HexAddress } from "./types.js";

/** X402-01 frozen keys and header for quote-bound Permit2 payments. */
export const QuoteIDExtraKey = "quoteId";
export const Permit2NonceExtraKey = "permit2Nonce";
export const QuoteIDHeader = "X-AgentPay-Quote-Id";

export interface QuoteBinding {
  readonly quoteId: string;
  readonly permit2Nonce: string;
}

/**
 * Reads the frozen quote binding from a PaymentRequirements.extra map.
 * Fixed-price challenges omit both keys. If either key is present (even with a wrong type),
 * treat the challenge as dynamic and reject before falling back to a random-nonce fixed-price sign.
 */
export function extractQuoteBinding(requirement: PaymentRequirements): QuoteBinding | undefined {
  const extra = asExtraRecord(requirement.extra);
  const hasQuoteId = extra !== undefined && Object.prototype.hasOwnProperty.call(extra, QuoteIDExtraKey);
  const hasPermit2Nonce = extra !== undefined && Object.prototype.hasOwnProperty.call(extra, Permit2NonceExtraKey);
  if (!hasQuoteId && !hasPermit2Nonce) {
    return undefined;
  }
  if (!hasQuoteId || !hasPermit2Nonce) {
    throw new AgentPayPayerError(
      "PAYMENT_REQUIRED_INVALID",
      "dynamic quote challenge must include both quoteId and permit2Nonce",
    );
  }
  const quoteId = requireExtraString(extra, QuoteIDExtraKey, "quoteId");
  const permit2Nonce = requireExtraString(extra, Permit2NonceExtraKey, "permit2Nonce");
  if (quoteId.trim() === "" || quoteId !== quoteId.trim()) {
    throw new AgentPayPayerError("PAYMENT_REQUIRED_INVALID", "dynamic quote challenge has an invalid quoteId");
  }
  if (!isCanonicalPositiveUint256(permit2Nonce)) {
    throw new AgentPayPayerError("PAYMENT_REQUIRED_INVALID", "dynamic quote challenge has an invalid permit2Nonce");
  }
  return { quoteId, permit2Nonce };
}

/**
 * Builds a v2 PaymentPayload that signs the challenge's declared Permit2 nonce.
 * Official createPaymentPayload always randomizes nonce; quote binding requires injection.
 */
export async function createQuotedPermit2PaymentPayload(input: {
  readonly signer: EvmPayerSigner;
  readonly paymentRequired: PaymentRequired;
  readonly requirement: PaymentRequirements;
  readonly permit2Nonce: string;
  readonly permit2ProxyAddress: HexAddress;
}): Promise<PaymentPayload> {
  if (!sameAddress(input.permit2ProxyAddress, x402ExactPermit2ProxyAddress)) {
    throw new AgentPayPayerError("INVALID_CONFIGURATION", "Permit2 proxy address does not match the locked x402 exact proxy");
  }
  const now = Math.floor(Date.now() / 1000);
  const chainId = parseEvmChainId(input.requirement.network);
  const permit2Authorization = {
    from: input.signer.address,
    permitted: {
      token: input.requirement.asset,
      amount: input.requirement.amount,
    },
    spender: input.permit2ProxyAddress,
    nonce: input.permit2Nonce,
    deadline: (now + input.requirement.maxTimeoutSeconds).toString(),
    witness: {
      to: input.requirement.payTo,
      validAfter: "0",
    },
  };
  const signature = await input.signer.signTypedData({
    domain: { name: "Permit2", chainId, verifyingContract: PERMIT2_ADDRESS },
    types: permit2WitnessTypes,
    primaryType: "PermitWitnessTransferFrom",
    message: {
      permitted: {
        token: permit2Authorization.permitted.token,
        amount: BigInt(permit2Authorization.permitted.amount),
      },
      spender: permit2Authorization.spender,
      nonce: BigInt(permit2Authorization.nonce),
      deadline: BigInt(permit2Authorization.deadline),
      witness: {
        to: permit2Authorization.witness.to,
        validAfter: BigInt(permit2Authorization.witness.validAfter),
      },
    },
  });
  return {
    x402Version: input.paymentRequired.x402Version,
    resource: input.paymentRequired.resource,
    accepted: input.requirement,
    payload: { signature, permit2Authorization },
  };
}

function asExtraRecord(extra: PaymentRequirements["extra"] | undefined): Record<string, unknown> | undefined {
  if (extra === undefined || extra === null || typeof extra !== "object" || Array.isArray(extra)) {
    return undefined;
  }
  return extra as Record<string, unknown>;
}

function requireExtraString(extra: Record<string, unknown> | undefined, key: string, label: string): string {
  const value = extra?.[key];
  if (typeof value !== "string") {
    throw new AgentPayPayerError("PAYMENT_REQUIRED_INVALID", `dynamic quote challenge has a non-string ${label}`);
  }
  return value;
}

/** Upper bound for Permit2 / EIP-712 uint256 fields (2^256 - 1). */
const maxUint256 = (1n << 256n) - 1n;

function isCanonicalPositiveUint256(value: string): boolean {
  if (value.length === 0 || value.length > 78 || !/^\d+$/.test(value)) {
    return false;
  }
  try {
    const amount = BigInt(value);
    // Align with Go protocol.IsCanonicalPositiveUint256: positive and BitLen <= 256.
    // 2^256 itself is 78 digits and must be rejected before signTypedData.
    return amount > 0n && amount <= maxUint256 && amount.toString() === value;
  } catch {
    return false;
  }
}

function parseEvmChainId(network: string): number {
  const match = /^eip155:(\d+)$/.exec(network);
  if (match === null) {
    throw new AgentPayPayerError("PAYMENT_PROFILE_UNSUPPORTED", "payment requirement network is not an EIP-155 CAIP-2 id");
  }
  const chainId = Number(match[1]);
  if (!Number.isSafeInteger(chainId) || chainId < 1) {
    throw new AgentPayPayerError("PAYMENT_PROFILE_UNSUPPORTED", "payment requirement network has an invalid chain id");
  }
  return chainId;
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}
