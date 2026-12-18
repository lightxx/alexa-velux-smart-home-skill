# Alexa Smart Home skill for VELUX ACTIVE

This TypeScript skill links a VELUX ACTIVE account to Alexa and supports **read-only gateway
discovery**. The setup page can show windows, shutters, blinds, and sensors. Alexa receives
only gateways as hubs. Individual device status and voice control are still pending.

The deployed [private development skill](src/development.ts) shows **Einmaliger Testcode**
on its German setup page. This single-use invitation can reconnect an already authorized
account. A live test verified device retrieval for that account. Unlinking the private
skill won't switch it to the hosted sign-in flow.

## Website languages and themes

The setup pages share one set of [Mustache templates](src/web) and one
[stylesheet](src/web/style.css). They follow the browser’s light or dark mode.
The server selects English or German from each request’s `Accept-Language`
preferences, including regional tags such as `de-AT` and `en-GB`. English is
the fallback. Both languages use the same URLs and form fields.

Edit the [English](src/web/locales/en.json) and [German](src/web/locales/de.json)
messages together. [Rosetta and Intl.PluralRules](src/web/i18n.ts) handle
substitutions and counts. Device types and generated home labels are translated.
Names that users assign to homes, rooms and devices stay as entered.
[Page rendering](src/pairing-page.ts) supplies data to the templates. Use
escaped Mustache fields for all values. The build embeds the templates and
CSS in each Lambda bundle, so the browser needs no scripts or extra asset requests.

## How first-time account linking works

The [standard Lambda](src/lambda.ts) implements first-time sign-in on **the skill's own setup
page**. It runs in a separate staging environment. End-to-end verification in the Alexa app
is still pending.

1. **Consent.** Alexa opens the localized setup page at `GET /oauth/authorize`. The user allows
   the device lookup and submits their VELUX email and password with **Sign in** or **Anmelden**.
2. **Sign-in.** The skill's [provider client](src/provider.ts) exchanges the credentials for
   tokens on the server. The service discards the password without storing it or sending it
   to Alexa. The fifth rejected sign-in ends the session. Overlapping submissions and service
   outages cost no extra attempts. During an outage, **Back to Alexa** or **Zurück zu Alexa** returns to Alexa.
3. **Device review.** The [review page](src/consent.ts) automatically loads the device list.
   If the lookup fails or finds no gateway, the page offers retry or cancellation. A successful
   preview with a gateway enables **Link account** or **Konto verknüpfen** to confirm the link.
4. **Return to Alexa.** Alexa redeems a single-use code at `POST /oauth/token` using PKCE.
   It receives a one-hour access token and a separate refresh token. The provider tokens
   stay on the server.

## What happens after linking

When Alexa requests [discovery](src/discovery.ts), the [token broker](src/broker.ts) validates
Alexa's access token. The same [inventory reader](src/inventory.ts) used for the preview calls
`POST /api/homesdata` with the provider token. The broker refreshes that token first if it has
a minute or less left. Alexa can renew its own access token independently.

`POST /oauth/revoke` removes the link and invalidates its Alexa tokens. The provider's
authorization remains in place. See the [authentication guide](docs/authentication-interface.md)
for the provider contract, AWS Secrets Manager configuration, and how the service stores
KMS-encrypted grants in DynamoDB.

## What has been verified

**Automated tests** simulate Alexa and the provider. The [hosted flow tests](test/hosted.test.ts)
cover duplicate submissions, outages, consent, preview, cancellation, and gateway discovery.
The [broker tests](test/auth.test.ts) check that concurrent requests share a refresh and
that a fresh broker can read rotated tokens from encrypted storage.

**Hosted staging on December 18, 2026.** Five [sign-in page and cancellation checks](https://github.com/lightxx/alexa-velux-smart-home-skill/pull/8)
passed. They covered English, German, language preferences, and the English fallback.
The checks used no VELUX credentials and stopped before reaching Amazon.

**Local live check on December 17, 2026.** A test account signed in through the community
Python client on macOS. The provider issued a bearer token valid for 10,800 seconds. Two
read-only `POST /api/homesdata` requests returned the same set of VELUX gateways. Between
requests, the test advanced only the in-memory TypeScript broker's clock to trigger a real
early refresh. The refresh token stayed the same in this run. Unlinking blocked further
access through the local broker.

## Staging the hosted flow

The [deployment guide](docs/hosted-deployment.md) explains how to use
[`scripts/hosted-deploy.sh`](scripts/hosted-deploy.sh) to create a separate AWS CloudFormation
stack. It has its own API Gateway routes, Lambda function, DynamoDB table, and KMS key.
The stack creates an empty Secrets Manager secret for the Alexa and provider client settings.
For VELUX ACTIVE on Netatmo, `provider.userPrefix` applies to sign-in and
`provider.appVersion` applies to both sign-in and token renewal. The private invitation
skill keeps its own configuration.

The [staging checklist](docs/account-linking-next-steps.md) covers cancellation, first-time
linking, gateway discovery before and after token renewal, and unlinking in the Alexa app.

## Run the tests

Use Node.js 24 or later. The DynamoDB Local runner also needs Java (21 in CI), `curl`, and
`tar`. It downloads and verifies DynamoDB Local on first use. No AWS or VELUX account is needed.

```sh
npm ci --ignore-scripts
npm run verify
```

`npm run verify` runs the suite in memory (`npm test`) and against DynamoDB Local
(`npm run test:dynamo`). For the separate [mobile browser tests](test/phone.ts), install
Chrome or set `CHROME_BIN` to a compatible browser executable. The hosted test uses OpenSSL
to create a temporary certificate and follows redirects to a simulated Alexa callback on
the same computer. All accounts are synthetic.

```sh
npm run test:browser
```

### Optional live check on macOS

The [interactive test](test/live.ts) runs independently of both Alexa linking flows. It uses macOS dialogs
to collect a test account's credentials and the community `ha-velux-active` Python client to
sign in directly at `api.netatmo.com`. It keeps tokens in memory and sends no device commands.

After installing the Node.js dependencies, set up Python 3.13 and run the offline client tests.

```sh
python3.13 -m venv .venv
.venv/bin/python -m pip install --only-binary=:all: pyatmo==9.9.4 aiohttp==3.14.5 cryptography==51.0.1
.venv/bin/python -I tools/install_velux_client.py
.venv/bin/python -I -m unittest discover -s tools -v
```

Run the live sign-in, discovery, refresh, and local unlink check separately.

```sh
npm run test:live
```

### Check the VELUX ACTIVE Android release

With the Python environment above, `curl`, and a JDK (21 or newer), run
the [release check](tools/check_velux_apk.py) from the project root.

```sh
.venv/bin/python -I tools/check_velux_apk.py
```

The script downloads APKPure's latest VELUX ACTIVE bundle and a checksum-pinned copy
of Google's `apksig` into a temporary directory. The [verifier](tools/VerifyVeluxApk.java)
checks the base APK's package, Netatmo signature and Google Play source stamp before
the comparison. A mirror can lag Google Play. The JSON report includes the signed
version and the base APK's SHA-256. The script removes the downloads on exit and
never installs the app, signs in or contacts the OAuth endpoints.

- `client_id` shows the installed community client's public ID when it matches, or
  `null` otherwise. `client_secret_matches` is a boolean. The secret stays out of the report.
- `oauth_urls` lists complete matches for the authorize, token and revoke endpoints
  on `api.netatmo.com` and `app.velux-active.com`. Separate origins and paths appear
  under `standalone_origins` and `standalone_paths`. The script never guesses which go together.
- Exit code `0` means both client values matched, `1` means at least one was absent,
  and `2` means the check failed. Only literal strings in the base APK's DEX files
  are checked. A missing match can reflect a change in how the app stores a value.
  A match alone cannot establish what the running app sends.
