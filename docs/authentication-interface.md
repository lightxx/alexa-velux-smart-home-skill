# Authentication interface for Alexa account linking

Alexa opens the skill's [localized setup page](../README.md#website-languages-and-themes) at
`<origin>/oauth/authorize` with its account-linking parameters.
The page asks for permission to read the device list and collects the VELUX
email and password. **Anmelden** signs in to VELUX server-side with those
credentials and then displays the devices with **Konto verknüpfen** above the
list. The password is sent once to the provider's token endpoint, is never
stored, logged or returned to Alexa, and appears only on this page. There is no
separate skill account, registration, passkey, test code or desktop helper in
this flow.

The [standard Lambda](../src/lambda.ts) supports this flow. The
[staging test](account-linking-next-steps.md#2-staging-checks-on-december-18-2026)
confirmed first-time linking, discovery and individual shutter controls.
The [private deployment](../src/development.ts) still uses test invitations
for an existing grant.

## What you need to do for issue #1

[First-time authorization and renewal](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/1)
is the only assigned integration task. The [shared device reader](../src/inventory.ts)
is complete ([#2](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/2)).
No new token database or device client is needed.

1. **Check the provider registration.** Confirm the issuer and token endpoint,
   the client authentication method, support for the resource-owner password
   grant and the `refresh_token` grant, and the permissions for reading homes.
   Sign-in happens entirely at the token endpoint, so no redirect URI,
   authorization endpoint or PKCE is registered with the provider.
2. **Configure the client privately.** Fill the `provider` section of the
   [standard Lambda secret](#standard-lambda-configuration). If the provider
   supports the contract below, this step requires **no source changes**.
3. **Adapt only confirmed differences.** Use the file map below for any
   provider-specific changes. Keep the method signatures and return types
   stable. Use synthetic values in the repository and tests.
4. **Verify the grant.** Check that sign-in and renewal return a usable
   provider bearer, the effective refresh token and an absolute expiry in
   seconds. The separate [staging check](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/3)
   covers the Alexa app, device access and unlinking.

### File map

| File | Responsibility and when to edit |
| --- | --- |
| [`src/provider.ts`](../src/provider.ts) | Main integration point. `ProviderConfig` and the constructor configure the registered OAuth client. `signIn` exchanges the VELUX credentials, `tokens` validates and normalizes a grant, and `refresh` renews one. Change only the operations that differ from the provider contract. Keep `https`, `Relink` and `SignInRejected` available to the rest of the service. |
| [`test/fixture.ts`](../test/fixture.ts) | Simulates the provider. Update its request checks and synthetic responses alongside any protocol change. |
| [`test/auth.test.ts`](../test/auth.test.ts) | Add regression cases for changed grant behavior, rotation, expiry and permanent or temporary errors. |
| [`src/lambda.ts`](../src/lambda.ts) | Creates the provider from the secret, passes it to the broker and supplies it to the HTTP service. Only constructor or dependency changes need wiring here. |
| [Templates and translations](../src/web), [page data](../src/pairing-page.ts) and [form definitions](../src/forms.ts) | Shared English and German setup, device review, cancellation and notice version. If the notice wording or scope changes, update `DEVICE_NOTICE` with it. |
| [`src/http.ts`](../src/http.ts) and [`src/consent.ts`](../src/consent.ts) | Alexa request validation, the sign-in form submission, the per-session attempt limit, preview and final confirmation. No changes needed for a provider that matches the contract below. |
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
  signIn(username: string, password: string): Promise<ProviderTokens>
  refresh(previous: string): Promise<ProviderTokens>
}
```

| Method | Responsibility |
| --- | --- |
| `signIn` | Exchange the VELUX username and password for a normalized grant at the token endpoint. Throw `SignInRejected` when the provider rejects the credentials; let other failures surface as temporary. Discard the credentials once the grant is returned. |
| `refresh` | Renew the grant using the previous provider refresh token. Return the complete grant, even when the provider omits a new refresh token. |

The standard Lambda supplies [`HostedConsent`](../src/consent.ts) and defaults to
[`createVeluxDirectory()`](../src/velux-directory.ts). Leave `pairingPage` and
`review` off the hosted provider. [`Linking`](../src/http.ts) rejects a missing
review flow or a mix of hosted consent and private pairing.

### Provider token responses and renewal

The current client uses `client_secret_post` at the provider token endpoint for
both the `password` and `refresh_token` grants. It applies a four-second
timeout to each request. The [test provider](../test/fixture.ts) simulates both.
If configured, `provider.userPrefix` is sent as `user_prefix` with the
`password` grant, and `provider.appVersion` as `app_version` with both grants.
VELUX ACTIVE accounts on the Netatmo token endpoint expect both fields.

| Provider response | How the client uses it |
| --- | --- |
| `token_type` | Bearer if present. Netatmo may omit it; its tokens are bearer tokens. |
| `access_token` | Required on every success. Becomes `access`. The device reader supplies the authorization header. |
| `expires_in` | Positive integer lifetime in seconds, as a number or digit string; `expire_in` is accepted when `expires_in` is absent. Set `expires = nowSeconds() + expires_in`. The first preview needs more than 60 seconds of validity remaining. |
| `refresh_token` | Required on first sign-in. On renewal use the replacement if present, otherwise keep the previous value. |
| `scope` | If returned, as a space-separated string or a JSON array of strings (as Netatmo may return it), it must include every requested provider permission. |

The client validates these fields itself rather than through `oauth4webapi`'s strict
RFC 6749 response checks, which reject Netatmo's departures from that format. If the token endpoint
answers with anything but a usable grant or `invalid_grant`, the service logs one
`provider.token.failed` line: the grant type, HTTP status, failed check, response
field names and JSON types, the OAuth `error` code and granted scope names. It
never logs token, credential or other response values.

The provider grant stays on the server. [`KmsVault`](../src/aws.ts) limits each
serialized plaintext record to 4,096 bytes. Keep the grant to the three fields
above. Keep tokens, credentials, cookies, callback queries and device names out
of logs.

### Failure handling

| Event | Service behavior |
| --- | --- |
| User cancels on the setup page | **Abbrechen** returns through the callback with Alexa's original state and `error=access_denied`. No sign-in is attempted. |
| Another submission arrives while one is pending | The service rejects the duplicate without contacting the provider, changing the attempt count, clearing the browser cookie or returning a denial to Alexa. |
| Provider rejects the credentials | Each [`SignInRejected`](../src/provider.ts) counts once. The first four rejections show a generic error. The fifth ends the session and returns `access_denied` to Alexa. |
| Temporary sign-in failure | The session keeps its original attempt count and deadline. The outage page contains no form and offers **Zurück zu Alexa** to cancel. No credentials or partial grant are retained. |
| Cancellation or expiry while a request is pending | A late response cannot reopen the session, display a retry form or create a review. If the process stops mid-request, the session stays reserved until cancellation or expiry. |
| Provider rejects refresh with `invalid_grant` | `Provider.refresh` throws [`Relink`](../src/provider.ts). The broker removes the link and requires a fresh authorization. Use this same error for an unusable renewed grant. |
| Temporary provider failure during refresh | Throw an error other than `Relink`. The broker releases its refresh lock, retains the encrypted grant and reports temporary unavailability. |
| Device API returns HTTP 401 or 403 | The reader throws `InvalidGrant`. Preview offers retry or cancellation. Discovery reports `INVALID_AUTHORIZATION_CREDENTIAL`. The read alone leaves the stored link in place. |

## Deployment status

| Flow | Entry point | Status |
| --- | --- | --- |
| Private German development skill | [Development Lambda](../src/development.ts) | A single-use test invitation reconnects an already authorized account. The private test verified live device retrieval for that grant. |
| First-time provider sign-in | [Standard Lambda](../src/lambda.ts) | The tester confirmed account linking in the Alexa app. Automated tests cover sign-in, preview, confirmation, renewal and discovery of shutters and opted-in scenes across relinking. |

The [development stack](../scripts/dev-stack.mjs) packages the private entry point
and uses a different secret format. A private invitation cannot create a first
authorization. Keep staging isolated from that deployment. Use the staging
origin consistently for Alexa, the setup page and the Lambda secret.
Changing the example below does not change the live site's routing.

## First-time sign-in with a registered provider

### Routes and client registrations

| Route | Caller and purpose |
| --- | --- |
| `GET /oauth/authorize` | Configure this authorization URL in Alexa. The request must include the Alexa client ID, exact allowlisted redirect URI, state, `response_type=code`, `scope=devices` and S256 PKCE challenge. |
| `POST /oauth/authorize` | The service validates the setup form. Success redirects to device review. A service failure redirects to the outage notice. |
| `GET /oauth/unavailable` | Shows a read-only notice bound to the original browser and session. Reloading this page never repeats the form submission. |
| `GET /oauth/callback` | The setup page's **Abbrechen** link returns here with the session state and `error=access_denied`. The hosted flow redeems no code at this route; it is also the private pairing flow's review entry. |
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
    "token": "",
    "clientId": "",
    "clientSecret": "",
    "scope": "",
    "userPrefix": "",
    "appVersion": ""
  }
}
```

- Set `alexa.origin` to the exact HTTPS origin without a trailing slash. The
  service accepts letters, digits and `._~-` in the Alexa client ID and secret.
  Use an independent random secret of at least 32 characters.
- Set `provider.issuer` and `provider.token` to the registered HTTPS values
  without embedded credentials, query strings or fragments. Use the provider's
  client ID and secret. Set `provider.scope` to the space-separated permissions
  needed to read homes, read positions and operate the selected devices.
  Alexa's `devices` scope is independent of those permissions.
- `provider.userPrefix` and `provider.appVersion` are optional. Leave them empty
  or omit them for a provider that does not need them. When set, each may contain
  up to 64 letters, digits and `._-`.
- The standard handler caches its configured service for five minutes. Missing
  configuration returns HTTP 503 or a generic Alexa error.

### Browser and server responsibilities

1. **Start in Alexa.** The linking service validates the request. Alexa and
   the device provider use distinct OAuth registrations and tokens; Alexa's
   own `authorization_code` exchange keeps its PKCE challenge. The service binds
   the ten-minute flow to the secure, HTTP-only `__Host-link` cookie.
2. **Enter credentials or cancel.** The [setup form](../src/web/sign-in.html)
   includes VELUX email and password fields and the same unchecked acknowledgment
   as the invitation form. It covers the device lookup and the developer’s
   [disclaimer](../src/web/disclaimer.html). The link to the disclaimer stays
   on the page and leaves the checkbox unchanged. A separate link opens
   [section 13.2 of the Austrian VELUX ACTIVE terms](https://www.velux.at/rechtliche-informationen/active-nutzungsbedingungen).
   **Anmelden** requires the current
   notice. The server validates the origin, browser cookie, state and exact form
   fields, then signs in to the provider's token endpoint with the credentials.
   **Abbrechen** works without entering credentials and returns `access_denied`
   to Alexa.
3. **Sign in with the provider.** A conditional write reserves the session for
   one request across Lambda instances. Only the request holding that record
   version can complete the attempt. The service discards the password and
   counts only explicit rejections. Success consumes the session and redirects
   to a new review URL that expires at the original deadline or 60 seconds
   before provider access expires, whichever comes first.
4. **Review and confirm.** The preview loads automatically. The user can retry
   a failed or gateway-free read without signing in again while the session
   is valid. Each preview replaces the previous confirmation value. Only a
   successful preview with a gateway offers **Konto verknüpfen**. Cancellation
   deletes the pending session. The service stores no device names. An eligible
   preview offers independent options for individual shutter control and
   the two native scenes. The pending review holds separate hashes of the
   shutter routes and the scene gateway. Only explicit opt-in with the
   latest proof adds the corresponding hash to the encrypted grant.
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
| Credential exchange | `consent` | After the server signs in, the grant and Alexa return details are encrypted separately. The record holds the notice version and, after a successful preview, the confirmation hash. |
| User confirmation | `code` | The broker seals the grant and the hosted confirmation language for the new link ID. The code expires after 120 seconds if Alexa never redeems it. |
| Alexa redemption | `link` | A transaction consumes the code and stores the sealed grant. Separate `access` and `refresh` rows keyed by hashes of the Alexa tokens reference the link. |
| Provider renewal | `link` | The broker encrypts the renewed grant and replaces the previous ciphertext. The next invocation can load the new access token, effective refresh token and expiry from the same link. |
| Native scene command | `activation` | A hash of link, scene endpoint and Alexa message ID suppresses duplicate commands. The record expires after five minutes and contains only an optional acceptance timestamp. |
| Individual shutter command | `movement` | A hash of link and message ID suppresses retries for five minutes. The record contains a command digest and, on success, the requested percentage and acknowledgement time. |
| Concurrent motor requests | `motorLock` | A conditional reservation keyed by a home and motor digest serializes commands. It is released after the request and expires after ten seconds if interrupted. |
| Hosted endpoint naming | `identity` | An opaque seed persists across unlinking. Its key is a digest of the VELUX home ID and the available provider account identity. It carries no credentials or permissions. |

## Where authentication ends and device retrieval begins

The provider client's job ends when it returns `ProviderTokens`. Both flows
use [the same inventory implementation](../src/inventory.ts). Preview passes
`access` to the reader. Later, [Alexa discovery](../src/discovery.ts) uses
`Broker.withAccess` to obtain the current provider bearer. The reader sends it
only to the fixed HTTPS homesdata endpoint and rejects redirects. It separates
display labels from raw IDs. The private invitation skill returns gateway IDs.
The hosted skill keeps the gateway internal and returns an opaque ID and
display name for each roller shutter. Duplicate names can include a room label. The confirmation
language supplies the fallback for unnamed shutters. Older grants without a
language use English and remain valid. Grants without either opt-in retain
discovery only. Provider token renewal preserves both choices and the language.

The [naming code](../src/endpoint-identity.ts) uses the home ID plus the
provider user ID from `homesdata`, falling back to the normalized provider email
or the home ID alone when those fields are absent. Only the digest is stored as
the key. The first authenticated discovery adopts the existing random link ID as
the naming seed to preserve version 11 endpoints. Conditional creation prevents
concurrent discoveries from replacing the seed. The seed has no expiration.
Revocation deletes the authorization independently. A later link for the same
identity uses the seed to reconstruct endpoint IDs and must grant its own
permissions. Preserve these records when migrating the table.

For [individual control](../src/shutter-control.ts), discovery and every
directive compare the signed-in inventory against the approved set of account,
home, gateway and shutter bindings. The provider's `bridge` must identify a
gateway in that home. If the field is absent, only a single gateway in the
home qualifies. The [provider adapter](../src/shutter-api.ts) posts the home
ID to `https://api.netatmo.com/api/homestatus` and reads the selected motor's
`current_position`. A command sends only that motor's ID, bridge and integer
`target_position` under its home to `https://api.netatmo.com/api/setstate`.
This follows the [community shutter implementation](https://github.com/Niek/ha-velux-active/blob/5c91f6db0b5097104e4b436f27f4f3ae320d0309/custom_components/velux_active/cover.py#L148-L208)
and pyatmo 9.9.4. No gateway-wide fallback is attempted. The gateway's
`locked` flag represents home mode. The handler never changes it. A busy
or calibrating device, a gateway in transition, an explicit motor lock or
an unreachable motor prevents the command. The provider can reject a request.

For a [scene activation](../src/scenes.ts), the broker validates the Alexa
endpoint bearer. The handler checks that the current link permits scenes,
refreshes the inventory and checks the home and gateway against the consent
hash. It verifies the scene ID using the persistent seed for that home.
Only `wake_up` and `bedtime` can be submitted to the fixed
`https://app.velux-active.com/syncapi/v1/setstate` endpoint. A timeout or
provider error never triggers an automatic resend. The response to Alexa
contains no provider credentials or raw device IDs.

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
- [Hosted linking tests](../test/hosted.test.ts) exercise overlaps at the retry limit,
  outages, cancellation, expiry, preview, confirmation and discovery against memory
  and DynamoDB Local.
  [Directory tests](../test/velux-directory.test.ts) compare both readers.
- [Mobile browser tests](../test/phone.ts) use Chrome or `CHROME_BIN` and OpenSSL.
  The hosted test follows confirmation, cancellation and outage returns to a
  separate local HTTPS origin simulating Alexa. The hosted previews are
  `.local/hosted-flow/1-acceptance.png` and `.local/hosted-flow/2-devices.png`.

The separate [staging check](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/3)
will verify that the first-time grant can read the expected homes before and
after renewal, then check unlinking in the Alexa app.
