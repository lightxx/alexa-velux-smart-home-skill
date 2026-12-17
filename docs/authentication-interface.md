# Authentication interface for Alexa account linking

Alexa opens the skill's German setup page at
`https://velux.t-h.cc/oauth/authorize` with its account-linking parameters.
The hosted flow asks for permission to read the device list. **Weiter zu VELUX**
opens the provider's sign-in page. On return, the skill displays the devices
with **Konto verknüpfen** above the list. There is no separate skill account,
registration, passkey, test code or desktop helper in this flow. Only the
provider receives the VELUX username and password.

This is the target flow for the [standard Lambda](../src/lambda.ts). The
existing [private deployment](../src/development.ts) still uses test invitations.
Its live test established device access for an existing grant. First-time
provider authorization still needs a live test.

## What you need to do for issue #1

[First-time authorization and renewal](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/1)
is the only assigned integration task. The [shared device reader](../src/inventory.ts)
is complete ([#2](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/2)).
No new token database or device client is needed.

1. **Check the provider registration.** Confirm the issuer, authorization and
   token endpoints, client authentication method, S256 PKCE, refresh support
   and permissions for reading homes. Register the exact callback URI for the
   environment under test. For the target domain it is
   `https://velux.t-h.cc/oauth/callback`.
2. **Configure the client privately.** Fill the `provider` section of the
   [standard Lambda secret](#standard-lambda-configuration). If the provider
   supports the contract below, this step requires **no source changes**.
3. **Adapt only confirmed differences.** Use the file map below for any
   provider-specific changes. Keep the three method signatures and return
   types stable. Use synthetic values in the repository and tests.
4. **Verify the grant.** Check that exchange and renewal return a usable
   provider bearer, the effective refresh token and an absolute expiry in
   seconds. The separate [staging check](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/3)
   covers the Alexa app, device access and unlinking.

### File map

| File | Responsibility and when to edit |
| --- | --- |
| [`src/provider.ts`](../src/provider.ts) | Main integration point. `ProviderConfig` and the constructor configure the registered OAuth client. `start`, `exchange`, `tokens` and `refresh` handle redirects, grant validation, normalization and renewal. Change only the operations that differ from the provider contract. Keep `https` and `Relink` available to the rest of the service. |
| [`test/fixture.ts`](../test/fixture.ts) | Simulates the provider. Update its request checks and synthetic responses alongside any protocol change. |
| [`test/auth.test.ts`](../test/auth.test.ts) | Add regression cases for changed grant behavior, rotation, expiry and permanent or temporary errors. |
| [`src/lambda.ts`](../src/lambda.ts) | Creates the provider from the secret, passes it to the broker and supplies it to the HTTP service. Only constructor or dependency changes need wiring here. |
| [`src/pairing-page.ts`](../src/pairing-page.ts) and [`src/forms.ts`](../src/forms.ts) | Existing German setup, device review, cancellation and notice version. If the notice wording or scope changes, update `DEVICE_NOTICE` with it. |
| [`src/http.ts`](../src/http.ts) and [`src/consent.ts`](../src/consent.ts) | Existing Alexa request validation, single-use acceptance, callback, preview and final confirmation. No changes needed for a compatible OAuth client. |
| [`src/store.ts`](../src/store.ts), [`src/aws.ts`](../src/aws.ts) and [`src/broker.ts`](../src/broker.ts) | Existing grant type, KMS encryption, DynamoDB transactions, renewal and revocation. These stay independent of the provider's wire format. |
| [`test/hosted.test.ts`](../test/hosted.test.ts) and [`test/phone.ts`](../test/phone.ts) | Exercise the HTTP flow and mobile screens. Run both after any provider change. |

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
| `start` | Build the provider's HTTPS authorization URL locally without contacting the provider. Return it with the supplied state, callback, client ID, scope, `response_type=code` and S256 challenge. Keep the verifier on the server. |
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

## Deployment status

| Flow | Entry point | Status |
| --- | --- | --- |
| Private German development skill | [Development Lambda](../src/development.ts) | A single-use test invitation reconnects an already authorized account. The private test verified live device retrieval for that grant. |
| First-time provider sign-in | [Standard Lambda](../src/lambda.ts) | Automated tests cover sign-in, preview, confirmation, renewal and gateway discovery with simulated provider responses. A live test with the registered client is pending. |

The [development stack](../scripts/dev-stack.mjs) packages the private entry point
and uses a different secret format. A private invitation cannot create a first
authorization. Keep staging isolated from that deployment. Use the staging
origin consistently for Alexa, the provider callback and the Lambda secret.
Changing the example below does not change the live site's routing.

## First-time sign-in with a registered provider

### Routes and client registrations

| Route | Caller and purpose |
| --- | --- |
| `GET /oauth/authorize` | Configure this authorization URL in Alexa. The request must include the Alexa client ID, exact allowlisted redirect URI, state, `response_type=code`, `scope=devices` and S256 PKCE challenge. |
| `POST /oauth/authorize` | The hosted page submits its opaque state and the current notice version. The service validates them once and returns a 303 redirect to the provider. |
| `GET /oauth/callback` | Register `<alexa.origin>/oauth/callback` with the provider. The same browser returns with the provider state and either a code or an error. |
| `GET /oauth/consent` | Read the authorized account's devices and render the preview or retry page. |
| `POST /oauth/consent` | Confirm the latest successful preview or cancel the pending link. |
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
    "origin": "https://velux.t-h.cc",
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

1. **Start in Alexa.** The linking service validates the request. Alexa and
   the device provider use distinct OAuth registrations, tokens, state values
   and PKCE challenges. The service binds the ten-minute flow to the secure,
   HTTP-only `__Host-link` cookie and encrypts the pending authorization URL.
2. **Accept or cancel.** The [German setup form](../src/pairing-page.ts)
   starts with an unchecked acknowledgment and a link to
   [section 13.2 of the Austrian VELUX ACTIVE terms](https://www.velux.at/rechtliche-informationen/active-nutzungsbedingungen).
   **Weiter zu VELUX** requires the current notice. The server validates the
   origin, browser cookie, state and exact form fields. It replaces the pending
   URL with the accepted notice version before redirecting. A replay or a
   successful callback without acceptance fails. **Abbrechen** works without
   accepting and returns `access_denied` to Alexa.
3. **Sign in with the provider.** The callback verifies the state, cookie,
   deadline and accepted notice. It consumes the flow before exchanging the
   code. On success it redirects to a new review URL. The review expires at
   the original deadline or 60 seconds before provider access expires,
   whichever comes first.
4. **Review and confirm.** The preview loads automatically. The user can retry
   a failed or gateway-free read without signing in again while the session
   is valid. Each preview replaces the previous confirmation value. Only a
   successful preview with a gateway offers **Konto verknüpfen**. Cancellation
   deletes the pending session. The service stores no device names.
5. **Return to Alexa.** Confirmation consumes the pending review and issues
   a single-use broker code in one transaction. Alexa has 120 seconds to submit
   `grant_type=authorization_code`, `code`, `redirect_uri` and `code_verifier`.
   Successful redemption creates the persistent link. Alexa receives a
   one-hour broker bearer token and a separate broker refresh token.

## Where the provider tokens live

The standard Lambda uses [DynamoDB and KMS](../src/aws.ts). Both provider
tokens and their expiry travel together in one encrypted grant. The browser
and Alexa receive none of those fields.

| Stage | DynamoDB record | What happens |
| --- | --- | --- |
| Provider exchange | `consent` | The grant and Alexa return details are encrypted separately. The record holds the notice version and, after a successful preview, the confirmation hash. |
| User confirmation | `code` | The broker seals the grant for the new link ID. The code expires after 120 seconds if Alexa never redeems it. |
| Alexa redemption | `link` | A transaction consumes the code and stores the sealed grant. Separate `access` and `refresh` rows keyed by hashes of the Alexa tokens reference the link. |
| Provider renewal | `link` | The broker encrypts the renewed grant and replaces the previous ciphertext. The next invocation can load the new access token, effective refresh token and expiry from the same link. |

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
  A fresh broker reads the original encrypted grant and two rotations using
  the same store and test encryption key.
- [Hosted linking tests](../test/hosted.test.ts) exercise preview, cancellation,
  confirmation and discovery against memory and DynamoDB Local.
  [Directory tests](../test/velux-directory.test.ts) compare both readers.
- [Mobile browser tests](../test/phone.ts) use Chrome or `CHROME_BIN` and stop
  at the Alexa redirect. The hosted previews are
  `.local/hosted-flow/1-acceptance.png` and `.local/hosted-flow/2-devices.png`.

The separate [staging check](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/3)
will verify that the first-time grant can read the expected homes before and
after renewal, then check unlinking in the Alexa app.
