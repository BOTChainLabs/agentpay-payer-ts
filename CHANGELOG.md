# Changelog

All notable changes to this package are documented here.

## Unreleased

- X402-07: dynamic quote signing injects challenge `extra.permit2Nonce`, echoes `extra.quoteId` plus `X-AgentPay-Quote-Id`, and keeps same-signature retries.
- X402-07: signed `QUOTE_EXPIRED` (HTTP 410, nested error code, or explicit body even on 5xx) surfaces a re-authorizable error before settlement/unknown paths; other post-signature 402s still reject automatic re-signing.
- X402-07: malformed present quote fields no longer fall through to fixed-price random-nonce signing.
- X402-07: `PaymentAuthorizationContext` optionally exposes `amountAtomic`, `resourceURL`, and `quoteId` (adapter always fills the first two).
- Initial public extraction from the AgentPay service repository.
- Renamed the planned npm package to `@botchainlabs/agentpay-payer`.
- No package has been published yet.
