# Authentication interface for Alexa account linking

**The remaining integration is first-time provider authentication and renewal
([#1](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/1)).**
Start with [`Provider`](../src/provider.ts). It already implements OAuth 2.0
authorization code exchange with S256 PKCE and token refresh. Check the registered
client's endpoints, authentication method, scopes and token responses against
this contract. The [shared device reader](../src/inventory.ts) is complete
([#2](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/2)).

Alexa is a client of the linking service. The linking service is a client of
the device provider. Each relationship has its own client registration, redirect
URI, state, PKCE verifier and tokens. The user signs in on the provider's site.
The linking service has no endpoint for submitting a VELUX password.

## TypeScript reference

In [`src/lambda.ts`](../src/lambda.ts), `configured()` constructs one provider and
passes it to two consumers. `hostedService(config, broker, provider)` uses
[`LinkProvider`](../src/http.ts) for the browser flow. The [`Broker`](../src/broker.ts)
constructor takes a provider with a `refresh` method. The following types show the
combined contract. Reuse [`ProviderTokens`](../src/store.ts) in application code.

```ts
type ProviderTokens = {
  access: string    // Provider bearer token without the "Bearer " prefix
  refresh: string   // Effective provider refresh token, including after rotation
  expires: number   // Absolute Unix time in seconds
}

interface HostedProvider {
  start(state: string, callback: string, verifier: string): Promise<string>
  exchange(
    query: URLSearchParams, state: string, callback: string, verifier: string
  ): Promise<ProviderTokens>
  refresh(previous: string): Promise<ProviderTokens>
}
```

| Method | Responsibility |
| --- | --- |
| `start` | Return the provider's HTTPS authorization URL with the supplied state, callback, client ID, scope, `response_type=code` and S256 challenge. Keep the verifier on the server. |
| `exchange` | Validate the returned query against the expected provider state. Redeem the code server-side with the same callback URI and verifier. Return a normalized grant. |
| `refresh` | Renew the grant using the previous provider refresh token. Return the complete grant, even when the provider omits a new refresh token. |

The standard Lambda supplies [`HostedConsent`](../src/consent.ts) and defaults to
[`createVeluxDirectory()`](../src/velux-directory.ts). Leave `pairingPage` and
`review` off the hosted provider. [`Linking`](../src/http.ts) rejects a missing
review flow or a mix of hosted consent and private pairing.

### Provider token responses and renewal

The current client uses `client_secret_post` at the provider token endpoint for
both `authorization_code` and `refresh_token` grants. It applies a four-second
timeout to each request. The [test provider](../test/fixture.ts) simulates both.

| Provider response | How the client uses it |
| --- | --- |
| `token_type` | Must be Bearer. |
| `access_token` | Required on every success. Becomes `access`. The device reader supplies the authorization header. |
| `expires_in` | Positive integer lifetime in seconds. Set `expires = nowSeconds() + expires_in`. The first preview needs more than 60 seconds of validity remaining. |
| `refresh_token` | Required on first exchange. On renewal use the replacement if present, otherwise keep the previous value. |
| `scope` | If returned, it must include every requested provider permission. |

The provider grant stays on the server. [`KmsVault`](../src/aws.ts) limits each
serialized plaintext record to 4,096 bytes. Keep the grant to the three fields
above. Keep tokens, credentials, cookies, callback queries and device names out
of logs.

### Failure handling

| Event | Service behavior |
| --- | --- |
| User cancels at the provider | The callback returns Alexa's original state and `error=access_denied`. No provider code is redeemed. |
| Code exchange fails | The callback has consumed the browser flow. Start linking again. |
| Provider rejects refresh with `invalid_grant` | `Provider.refresh` throws [`Relink`](../src/provider.ts). The broker removes the link and requires a fresh authorization. Use this same error for an unusable renewed grant. |
| Temporary provider failure during refresh | Throw an error other than `Relink`. The broker releases its refresh lock, retains the encrypted grant and reports temporary unavailability. |
| Device API returns HTTP 401 or 403 | The reader throws `InvalidGrant`. Preview offers retry or cancellation. Discovery reports `INVALID_AUTHORIZATION_CREDENTIAL`. The read alone leaves the stored link in place. |

## What is running

| Flow | Entry point | Status |
| --- | --- | --- |
| Private German development skill | [Development Lambda](../src/development.ts) | A single-use test invitation reconnects an already authorized account. The private test verified live device retrieval for that grant. |
| First-time provider sign-in | [Standard Lambda](../src/lambda.ts) | Automated tests cover sign-in, preview, confirmation, renewal and gateway discovery with simulated provider responses. A live test with the registered client is pending. |

The [development stack](../scripts/dev-stack.mjs) packages the private entry point
and uses a different secret format. A private invitation cannot create a first
authorization. The hosted flow needs neither an invitation nor a desktop helper.

## First-time sign-in with a registered provider

### Routes and client registrations

| Route | Caller and purpose |
| --- | --- |
| `GET /oauth/authorize` | Configure this authorization URL in Alexa. The request must include the Alexa client ID, exact allowlisted redirect URI, state, `response_type=code`, `scope=devices` and S256 PKCE challenge. |
| `GET /oauth/callback` | Register `<alexa.origin>/oauth/callback` with the provider. The same browser returns with the provider state and either a code or an error. |
| `GET /oauth/consent` and `POST /oauth/consent` | Internal hosted review page and form submissions. These routes need no client registration. |
| Alexa return URI | Store the exact Alexa-provided URLs in `alexa.redirects`. The service returns Alexa's original state and a new broker code or an error. |
| `POST /oauth/token` | Configure this token URL in Alexa. The client exchanges a broker code or renews its own grant using HTTP Basic authentication and a form-encoded body. |
| `POST /oauth/revoke` | An authenticated client submits a broker access or refresh token in the `token` form field to invalidate the local link. This route uses the same HTTP Basic authentication. |

### Standard Lambda configuration

Set `STAGE`, `LINKING_TABLE`, `LINKING_KEY_ARN` and `LINKING_SECRET_ARN`.
The last variable identifies a Secrets Manager JSON object with the following
shape. The placeholders deliberately prevent sign-in. Populate them only in
private configuration.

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

- Set `alexa.origin` to the exact HTTPS origin without a trailing slash. The
  service accepts letters, digits and `._~-` in the Alexa client ID and secret.
  Use an independent random secret of at least 32 characters.
- Set `provider.issuer`, `provider.authorize` and `provider.token` to the registered
  HTTPS values without embedded credentials, query strings or fragments.
  Use the provider's client ID and secret. Set `provider.scope` to the
  space-separated permissions needed to read the account's homes. Alexa's
  `devices` scope is independent of those permissions.
- The standard handler caches its configured service for five minutes. Missing
  configuration returns HTTP 503 or a generic Alexa error.

### Browser and server responsibilities

1. **Start in Alexa.** The linking service validates the request. It generates
   a separate state and verifier for the provider and binds the ten-minute
   session to the secure, HTTP-only `__Host-link` cookie.
2. **Sign in with the provider.** The callback checks the cookie, state and
   deadline and rejects duplicate fields. It consumes the flow before exchange.
   On success the service encrypts the provider grant and Alexa return details
   separately and redirects the browser to a fresh review URL with HTTP 303.
3. **Acknowledge the device read.** The [German form](../src/pairing-page.ts)
   starts with an unchecked notice linking to
   [section 13.2 of the Austrian VELUX ACTIVE terms](https://www.velux.at/rechtliche-informationen/active-nutzungsbedingungen).
   **Geräte anzeigen** submits the current [notice version](../src/forms.ts).
   The server checks the browser cookie and exact origin before reading devices.
   The review expires at the original session deadline or 60 seconds before
   provider access expires, whichever comes first.
4. **Review and confirm.** A preview with at least one gateway shows **Konto
   verknüpfen** above the list. The session stores the notice version and a hash
   of the confirmation value. Device names stay out of storage. Each new preview
   replaces the previous confirmation. A failed or gateway-free read allows
   retry or cancellation. Cancellation deletes the pending session and returns
   `access_denied` to Alexa, even if the user never checked the box.
5. **Return to Alexa.** Confirmation consumes the pending session and creates
   a single-use broker code in one transaction. Alexa has 120 seconds to submit
   `grant_type=authorization_code`, `code`, `redirect_uri` and `code_verifier`.
   Successful redemption creates the persistent link. Alexa receives a
   one-hour broker bearer token and a separate broker refresh token.

## Where authentication ends and device retrieval begins

The provider client's job ends when it returns `ProviderTokens`. Both flows
use [the same inventory implementation](../src/inventory.ts). Preview passes
`access` to the reader. Later, [Alexa discovery](../src/discovery.ts) uses
`Broker.withAccess` to obtain the current provider bearer. The reader sends it
only to the fixed HTTPS homesdata endpoint and rejects redirects. It separates
display labels from raw IDs. Alexa receives opaque, per-link gateway IDs.
Device control is disabled.

- **Alexa renewal** uses `grant_type=refresh_token` and `refresh_token` at
  `/oauth/token`. The broker keeps its refresh token stable and extends its
  365-day lifetime on successful renewal. This operation makes no provider call.
- **Provider renewal** runs on device access when 60 seconds or less remain.
  Concurrent requests share a refresh. If a refresh is interrupted and its
  15-second lock expires, the broker requires relinking to avoid reusing a
  potentially rotated token.
- **Local revocation** invalidates the link and all associated broker tokens.
  It leaves the provider grant upstream. The private [pairing flow](../src/pairing.ts)
  transfers a previous link only on successful code redemption, so canceling a
  private relink preserves the original link.

## Verification

Run the following commands from the repository root with dependencies installed.
The suites use synthetic accounts and require no live credentials.

```sh
npm run verify
npm run test:browser
```

- [Broker and OAuth tests](../test/auth.test.ts) cover single-use codes,
  refresh with and without rotation, concurrency, outages and revocation.
- [Hosted linking tests](../test/hosted.test.ts) exercise preview, cancellation,
  confirmation and discovery against memory and DynamoDB Local.
  [Directory tests](../test/velux-directory.test.ts) compare both readers.
- [Mobile browser tests](../test/phone.ts) use Chrome or `CHROME_BIN` and stop
  at the Alexa redirect. Local screenshots go to `.local/hosted-flow/`.

The separate [staging check](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/3)
will verify that the first-time grant can read the expected homes before and
after renewal, then check unlinking in the Alexa app.
