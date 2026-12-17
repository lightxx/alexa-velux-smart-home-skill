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
| Provider-hosted sign-in | [Standard Lambda](../src/lambda.ts) | Test the German sign-in, device review, account linking and gateway discovery with a simulated provider. The live adapter is disabled pending a registered client and a supported device API. |

The [development stack](../scripts/dev-stack.mjs) packages the private entry point.
It remains separate from the first-time flow. Both use the same German device
list and [gateway discovery](../src/discovery.ts). Alexa receives a per-link
identifier for each gateway. Device control is disabled.

The standard Lambda calls `createVeluxDirectory()` before it requests configuration
or starts a sign-in. The current [adapter shells](../src/velux-directory.ts)
throw `DirectoryNotConfigured`. The Lambda returns HTTP 503 or an Alexa error
until an approved implementation is available. Tests inject a synthetic directory
into `hostedService` and exercise the real linking routes.

## First-time sign-in with a registered provider

There are two client registrations. Each has a different callback destination.

| URL | Registered by | Purpose |
| --- | --- | --- |
| `https://<linking-host>/oauth/authorize` | Skill developer in Alexa | Alexa opens this page to start a link. |
| `https://<linking-host>/oauth/token` | Skill developer in Alexa | Alexa exchanges the broker code or renews its own grant here. |
| `https://<linking-host>/oauth/callback` | Linking service with the provider | The provider redirects the same browser here after consent or cancellation. |
| `https://<linking-host>/oauth/consent` | Internal browser route | GET displays the notice. POST previews devices, confirms the link or cancels. No client registration needed. |
| Alexa redirect URI | Linking service in its Alexa allowlist | The service returns a new code and Alexa's original state to this exact URI. |

The provider-facing contract lives in [Provider](../src/provider.ts). The standard
handler reads the `alexa` and `provider` configurations from its Secrets Manager
JSON object. The development stack uses a different secret format.

| Provider configuration | Meaning |
| --- | --- |
| `issuer`, `authorize`, `token` | Provider-issued HTTPS identifiers and endpoints. The client rejects embedded credentials, query strings and fragments. |
| `clientId`, `clientSecret` | A confidential client registered with the provider. The client uses `client_secret_post` at the provider token endpoint. |
| `scope` | Space-separated provider permissions. Alexa's `devices` scope is independent of the provider's scope names. |

For staging, set `STAGE`, `LINKING_TABLE`, `LINKING_KEY_ARN` and
`LINKING_SECRET_ARN` on the standard Lambda. The last variable points to a
Secrets Manager JSON object with the following shape. Empty values deliberately
prevent sign-in. Populate them only in the private staging environment.

```json
{
  "alexa": {
    "origin": "https://link.example",
    "brand": "VELUX Verbindungstest",
    "clientId": "",
    "clientSecret": "",
    "redirects": []
  },
  "provider": {
    "issuer": "",
    "authorize": "",
    "token": "",
    "clientId": "",
    "clientSecret": "",
    "scope": ""
  }
}
```

Use the exact HTTPS origin without a trailing slash. Copy each Alexa return URL
into `alexa.redirects`. Use a separate, randomly generated secret of at least
32 URL-safe characters for the Alexa client.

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
4. **Review.** [HostedConsent](../src/consent.ts) encrypts the provider grant
   and the Alexa return details separately. A 303 redirects to a new random
   review URL. The session ends at the original ten-minute deadline or one minute
   before provider access expires, whichever comes first. The same browser must
   submit the current notice version before the service reads any devices.
5. **Confirm or cancel.** A successful preview with a gateway returns a fresh
   confirmation value. Only its hash and the notice version are recorded alongside
   the encrypted session. Device names stay out of storage. A failed or empty
   preview invalidates the previous confirmation and allows another attempt.
   Canceling deletes the pending session and sends Alexa `access_denied`.
6. **Return to Alexa.** On confirmation the [broker](../src/broker.ts) consumes
   the pending session and creates a single-use code in one transaction. That
   code is valid for 120 seconds. Alexa sends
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

## Device-list acknowledgment

The [German form](../src/pairing-page.ts) asks users to acknowledge a possible
conflict with [section 13.2 of the Austrian VELUX ACTIVE terms](https://www.velux.at/rechtliche-informationen/active-nutzungsbedingungen)
and allow a read of their device list. The checkbox starts unchecked. The server
requires the current notice version before a directory read. The private
[pairing session](../src/pairing.ts) checks it before consuming a test invitation.
The first-time flow checks it after the provider has authorized the account.
Both keep the acknowledgment only for the short-lived session.

**Geräte anzeigen** requests the preview. **Konto verknüpfen** is a separate
confirmation above the device list. Canceling a private relink leaves the original
link intact. In both flows the user can cancel without checking the box.

## Remaining work for the maintainer

1. [Confirm provider access and register a client](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/1).
   Confirm the callback, scopes and token behavior before implementing the API.
2. [Implement the read-only directory](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/2).
   The [TypeScript shells](../src/velux-directory.ts) and [contract tests](../test/velux-directory.test.ts)
   split transport from parsing. Replace each rejection test with synthetic
   success and failure cases as the corresponding operation becomes available.
3. [Run the staging acceptance test](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/3).
   Use an isolated stack and a separate German development skill. Verify
   cancellation, renewal and revocation as well as a successful first link.

| Directory operation | Contract |
| --- | --- |
| `veluxAdapter.read(access)` | Use only the registered read-only API. Return the response as `unknown` for validation. Never log the bearer or response. |
| `veluxAdapter.parse(payload)` | Check the schema, handle partial results and return `DirectoryEntry[]`. Every entry needs a kind and display strings for name, room and home. Gateways also need a stable, unique `gatewayId`. |
| `createVeluxDirectory()` | Supply `directoryFrom(veluxAdapter)` when the registered API is configured. Keep missing configuration closed. Both preview and discovery call the same directory. |

An empty result means the read succeeded with no devices. A missing gateway
prevents confirmation. Throw `InvalidGrant` for rejected authorization and a
generic error for a temporary outage. The browser offers retry or cancellation
after a failed read. Alexa discovery distinguishes invalid credentials from a
service failure. Keep the private test client separate from this contract.

## Verify without a real account

Run `npm run verify` for the [account-linking tests](../test/auth.test.ts), the
[first-time flow](../test/hosted.test.ts) and directory contracts with
in-memory storage and DynamoDB Local. Run `npm run test:browser` with Chrome
installed or `CHROME_BIN` set to a Chromium executable. The [mobile browser
test](../test/phone.ts) uses synthetic data and stops at the Alexa redirect.
It writes German previews to the ignored `.local/hosted-flow/` directory.

For provider interoperability, check that the two states and PKCE challenges
are distinct, cancellation makes no token request, a callback cannot be replayed,
and refresh works both with and without rotation. Browser tests cover both
forms. A live test with the registered provider is still pending.
