# @botchainlabs/agentpay-payer

Thin x402 v2 payer adapter for BOT Chain's public `exact + permit2 + upfront` profile.

The package is intentionally a payer-side adapter only. It signs an EOA Permit2 authorization and
retries the original resource request once. Payment orders, Facilitator settlement, confirmation,
UNKNOWN recovery, and fulfillment remain the Provider SDK and AgentPay service's responsibility.

## Installation

Requires Node.js `>=20`.

```bash
npm install @botchainlabs/agentpay-payer@0.1.0-rc.3
```

To pin the version in your own `package.json`:

```json
{
  "dependencies": {
    "@botchainlabs/agentpay-payer": "0.1.0-rc.3"
  }
}
```

## Usage

```ts
import { ThinPayerAdapter } from "@botchainlabs/agentpay-payer";

const payer = new ThinPayerAdapter({
  profile: {
    chainId: 677,
    network: "eip155:677",
    usdtAddress: process.env.BOTCHAIN_USDT as `0x${string}`,
    permit2ProxyAddress: "0x402085c248EeA27D92E8b30b2C58ed07f9E20001",
    facilitatorURL: "https://facilitator.example",
  },
  signer: walletSigner,
  policy: {
    maxAmountAtomic: 1_000_000n,
    authorizePayment: async context => showPaymentConfirmation(context),
  },
});

const result = await payer.fetchWithPayment("https://provider.example/paid-api");
```

`result.kind === "settled"` includes the decoded `PAYMENT-RESPONSE`. `pending` and `unknown`
include an `attempt.retry()` function that re-sends the identical signed payload; it never creates
another Permit2 signature. Configure `HTTPPreflightClient` once B5.4's
`POST /v1/payments:preflight` route is available. Recovery actions are returned to the caller and
are never automatically executed by this package.

### Pay a previously obtained quote

Keep an unread copy of the original request before obtaining its 402. After the
user confirms the quote, pass that request and the original `PAYMENT-REQUIRED`
response header to the adapter. The request retains its original URL, body bytes,
and headers. The adapter signs and submits directly using the same quote.

```ts
const result = await payer.fetchWithPaymentRequired(originalRequest, paymentRequiredHeader, {
  onSigned: attempt => storeSignedAttempt(JSON.stringify(attempt)),
});
```

`onSigned` is optional on both payment methods. The adapter waits for it to
succeed before submitting the signed request. A failure returns
`ON_SIGNED_FAILED` and stops submission. Store the attempt securely because it
contains a reusable payment signature and the original request data.

When the application determines the original attempt can be replayed, load its
trusted saved record and call `payer.retry(attempt)`. Use an adapter configured for
the same EOA and payment profile. Replay sends the stored signature and quote ID
without asking for a new quote or signature. Signed requests do not follow HTTP
redirects.

## Compatibility

This adapter supports x402 v2, BOT Chain's public `exact + permit2 + upfront` profile, and EOA-compatible signers. It intentionally excludes Kernel, Session Key, and every private AgentPay profile.

## Security

Configure an explicit `maxAmountAtomic` and `authorizePayment` callback. The adapter never receives a private key: callers supply only a narrow signing interface. See [SECURITY.md](SECURITY.md) for reporting guidance.

## Development

```bash
npm ci
npm test
npm run check
npm run build
```

## License

Apache-2.0. See [LICENSE](LICENSE).
