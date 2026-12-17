# Alexa Smart Home skill for VELUX ACTIVE

This TypeScript skill links a VELUX ACTIVE account to Alexa and supports **read-only gateway
discovery**. The setup page can show windows, shutters, blinds, and sensors. Alexa receives
only gateways as hubs. Individual device status and voice control are still pending.

The [private development skill](src/development.ts) is deployed. It uses a single-use invitation
to reconnect an already authorized account. A live test verified device retrieval for that
account. For the remaining work, start with the
[first-time account-linking checklist](docs/account-linking-next-steps.md).

## How the first-time prototype works

The [standard Lambda](src/lambda.ts) is an undeployed prototype from PR #4.
The following steps describe its behavior in tests. First-time authorization
with a real account remains open.

1. **Enter your VELUX credentials.** Alexa opens the German setup page at `GET /oauth/authorize`.
   Check the box to allow the skill to read your device list, enter your VELUX email and password,
   then select **Anmelden**. You can also cancel before signing in.
2. **Sign in with the provider.** The service signs in to VELUX server-side with your credentials,
   keeps the resulting provider tokens on the server, and discards your password. The fifth
   rejection ends the session. Overlapping submissions and service outages cost no extra
   attempts. During an outage, **Zurück zu Alexa** lets you leave without entering anything again.
3. **Review your devices.** The [review page](src/consent.ts) automatically loads the device list.
   If the lookup fails or finds no gateway, you can retry or cancel. A successful preview with
   a gateway lets you select **Konto verknüpfen** to confirm the link.
4. **Return to Alexa.** Alexa redeems a single-use code at `POST /oauth/token` to complete the
   link and receive a one-hour access token and a separate refresh token. Alexa's own exchange
   uses PKCE. The provider tokens stay on the server.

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
The [broker tests](test/auth.test.ts)
check that concurrent requests share a refresh and that a fresh broker can read rotated tokens
from encrypted storage.

**Live provider check on December 17, 2026.** A test account signed in through the community
Python client on macOS. The provider issued a bearer token valid for 10,800 seconds. Two
read-only `POST /api/homesdata` requests returned the same set of VELUX gateways. Between
requests, the test advanced only the in-memory TypeScript broker's clock to trigger a real
early refresh. The refresh token stayed the same in this run. Unlinking blocked further
access through the local broker.

**Still pending.** Verify first-time sign-in and renewal with the registered provider client,
then test device access and unlinking in the Alexa app using that authorization.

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

The [interactive test](test/live.ts) bypasses the public browser flow. It uses macOS dialogs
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
