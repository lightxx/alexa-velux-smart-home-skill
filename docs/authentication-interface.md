# Authentication interface for Alexa account linking

The skill plays two OAuth roles. Alexa is a client of **our linking service**.
The linking service is a client of **the device provider**. Each relationship has
its own client registration, redirect URI, state, PKCE verifier and tokens.

For a new account, the interface between the provider and this service is an
**OAuth 2.0 authorization code grant with S256 PKCE**. The user signs in on the
provider's site. The browser brings an authorization code back to the linking
service. The service redeems that code at the provider's token endpoint over
HTTPS. The linking service has no endpoint for submitting a VELUX password.

## What is running

| Path | Entry point | What it can do |
| --- | --- | --- |
| Private German development skill | [Development Lambda](../src/development.ts) | Reconnect a previously authorized test account, review devices and let Alexa discover gateways. A single-use test code cannot create a first authorization. |
| Provider-hosted sign-in | [Standard Lambda](../src/lambda.ts) | Handle the authorization code protocol described below. The automated tests use a simulated provider. A registered provider client with device access is still required for live onboarding. |

The [development stack](../scripts/dev-stack.mjs) packages the private entry point.
Its device review and Alexa discovery are specific to that entry point. The standard
HTTP handler currently redirects to Alexa after a successful exchange. It has no
device review screen or Smart Home directive handler of its own.

## First-time sign-in with a registered provider

There are two client registrations. Each has a different callback destination.

| URL | Registered by | Purpose |
| --- | --- | --- |
| `https://<linking-host>/oauth/authorize` | Skill developer in Alexa | Alexa opens this page to start a link. |
| `https://<linking-host>/oauth/token` | Skill developer in Alexa | Alexa exchanges the broker code or renews its own grant here. |
| `https://<linking-host>/oauth/callback` | Linking service with the provider | The provider redirects the same browser here after consent or cancellation. |
| Alexa redirect URI | Linking service in its Alexa allowlist | The service returns a new code and Alexa's original state to this exact URI. |

The provider-facing contract lives in [Provider](../src/provider.ts). The standard
handler reads the `alexa` and `provider` configurations from its Secrets Manager
JSON object. The development stack uses a different secret format.

| Provider configuration | Meaning |
| --- | --- |
| `issuer`, `authorize`, `token` | Provider-issued HTTPS identifiers and endpoints. The client rejects embedded credentials, query strings and fragments. |
| `clientId`, `clientSecret` | A confidential client registered with the provider. The client uses `client_secret_post` at the provider token endpoint. |
| `scope` | Space-separated provider permissions. Alexa's `devices` scope is independent of the provider's scope names. |

### TypeScript reference

The standard handler uses the existing OAuth client for both responsibilities.
[`LinkProvider`](../src/http.ts) describes the two browser-flow operations.
[`Broker`](../src/broker.ts) depends separately on the refresh operation.

| Operation | Inputs | Successful result |
| --- | --- | --- |
| `Provider.start` | Provider state, callback URL and PKCE verifier, all strings | A promise for the HTTPS authorization URL. Only the derived challenge appears in the URL. |
| `Provider.exchange` | Callback query as `URLSearchParams`, the expected state, callback URL and original verifier | A promise for the validated provider grant after server-side code redemption. |
| `Provider.refresh` | Current provider refresh token | A promise for the renewed grant, including the effective refresh token. |

The client normalizes token endpoint responses into the internal
[`ProviderTokens` type](../src/store.ts). This type stays on the server.
The browser never creates a grant. The optional `homePage`, `pairingPage` and
`review` methods serve the private test UI and are outside the provider protocol.

### Browser and server responsibilities

1. **Start.** [Linking](../src/http.ts) validates Alexa's client, exact redirect URI,
   state, scope and S256 challenge. It creates a separate ten-minute browser
   session and binds it to a secure HTTP-only cookie. `Provider.start` builds the
   provider authorization URL with `response_type=code`, the provider client ID,
   callback URI, scope, fresh state and a fresh S256 challenge.
2. **Return.** The provider redirects the browser with a GET to the callback.
   Success includes `code` and the unchanged provider-facing `state`. Cancellation
   includes `error=access_denied` and that same state. The callback rejects duplicate
   fields, a missing or mismatched cookie, an expired flow, and responses with
   both a code and an error. Cancellation skips token exchange.
3. **Exchange.** `Provider.exchange` validates the authorization response and
   redeems the provider code with the original callback URI and PKCE verifier.
   The flow is consumed before exchange. If exchange fails, restart linking
   instead of replaying the callback.
4. **Return to Alexa.** The [broker](../src/broker.ts) encrypts the provider grant
   and issues a separate, single-use code valid for 120 seconds. Alexa sends
   this code, its own verifier and redirect URI to `POST /oauth/token` using
   HTTP Basic client authentication. Only successful redemption creates the
   persistent link. Alexa receives the broker's one-hour bearer token and a
   broker refresh token. Neither provider token goes to Alexa or the browser.

### Provider token responses and renewal

The provider token endpoint must support `authorization_code` and `refresh_token`
grants. [The simulated provider](../test/fixture.ts) exercises both grants.

| OAuth response field | Requirement |
| --- | --- |
| `token_type` | Bearer |
| `access_token` | Nonempty on every successful response |
| `expires_in` | Positive integer lifetime in seconds. The client converts it to an absolute Unix time in seconds. |
| `refresh_token` | Required on first exchange. On renewal, include a replacement if rotated. If omitted, the previous token remains in use. |
| `scope` | If present, include all requested permissions. |

Alexa renewing its own access token does not trigger a provider refresh.
When a skill request needs device access, `Broker.withAccess` checks the link and
calls `Provider.refresh` if the provider token has 60 seconds or less remaining.
Concurrent requests share a refresh. A permanent `invalid_grant` on refresh
requires relinking. A temporary outage preserves the link for a later attempt.
An interrupted refresh that leaves an expired lease fails closed to avoid replaying
a potentially rotated token.

An authenticated `POST /oauth/revoke` invalidates the local link and all broker
tokens tied to it. This route does not revoke the upstream provider's grant.
Keep credentials, tokens, cookies, callback query strings and device names out of logs.

## Private device-list acknowledgment

The [German form](../src/pairing-page.ts) asks users to acknowledge a possible
conflict with [section 13.2 of the Austrian VELUX ACTIVE terms](https://www.velux.at/rechtliche-informationen/active-nutzungsbedingungen)
and allow a read of their device list. The checkbox starts unchecked. The server
requires the current notice version before the test code can be used. The
[pairing session](../src/pairing.ts) retains that version for the short-lived flow.
It is not a permanent consent record or a provider authorization.

**Geräte anzeigen** requests the preview. **Konto verknüpfen** is a separate
confirmation above the device list. Canceling leaves the original link intact.
This acknowledgment applies only to the private test form.

## Verify without a real account

Run `npm run verify` for the [account-linking tests](../test/auth.test.ts) with
in-memory storage and DynamoDB Local. Run `npm run test:browser` with Chrome
installed or `CHROME_BIN` set to a Chromium executable. The [mobile browser
test](../test/phone.ts) uses synthetic data and stops at the Alexa redirect.

For provider interoperability, check that the two states and PKCE challenges
are distinct, cancellation makes no token request, a callback cannot be replayed,
and refresh works both with and without rotation. The browser test covers the
private form separately. Passing it alone cannot establish provider access.
