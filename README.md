# Alexa Smart Home skill for VELUX ACTIVE

The goal is to let Alexa discover VELUX ACTIVE devices, report their status, and control them by voice.
The TypeScript service currently handles **account linking**. It runs in local tests.
There is no deployed skill to enable yet.

## How account linking works

The service acts as a broker between Alexa and the VELUX account provider. It keeps two
OAuth grants separate so Alexa can call the skill without receiving the provider's tokens.
**The public skill never asks for your VELUX password.**

1. **Start in Alexa.** Alexa opens `GET /oauth/authorize` in a browser. The service checks the
   client and return URL, then shows a page where you can continue to the provider or cancel.
2. **Sign in with the provider.** The provider sends the browser back to `GET /oauth/callback`.
   The service checks that the same browser started the flow, exchanges the provider's code for
   tokens, and redirects to Alexa with a new, single-use code.
3. **Issue Alexa's tokens.** Alexa redeems its code at `POST /oauth/token` for a one-hour access
   token and a refresh token. Each exchange uses its own PKCE challenge to bind the code to
   the client that requested it.
4. **Call the provider.** The skill can pass Alexa's access token to `Broker.withAccess`.
   The broker validates it and supplies the provider token to the function making the API call.
   If the provider token has a minute or less left, the broker refreshes it first.
5. **Unlink.** `POST /oauth/revoke` deletes the link, invalidating all Alexa tokens tied to it.

Follow the flow in the [HTTP routes](src/http.ts), [provider client](src/provider.ts), and
[token broker](src/broker.ts). The [Lambda entry point](src/lambda.ts) reads configuration from
AWS Secrets Manager. The [AWS adapters](src/aws.ts) use DynamoDB for link records and KMS to
encrypt browser session data and provider tokens.

## What has been verified

**Automated tests** passed with both in-memory storage and DynamoDB Local.
The [account-linking suite](test/auth.test.ts) simulates Alexa and the provider, including
browser redirects. It checks code reuse, expiration, concurrent refresh with and without
token rotation, and unlinking.

**Live provider check on December 17, 2026.** A test account signed in through the community
Python client on macOS. The provider issued a bearer token valid for 10,800 seconds. Two
read-only `POST /api/homesdata` requests returned the same set of VELUX gateways. Between
requests, the test advanced only the in-memory TypeScript broker's clock to trigger a real
early refresh. The refresh token stayed the same in this run. Unlinking blocked further
access through the local broker.

**What's next.** Production OAuth approval, a live test of the provider-hosted sign-in page,
AWS deployment, and testing with Alexa are still pending. Alexa device discovery, status
reporting, and control remain to be implemented. No physical device commands have been sent.

## Run the tests

Use Node.js 24 or later. The DynamoDB Local runner also needs Java (21 in CI), `curl`, and
`tar`. It downloads and verifies DynamoDB Local on first use. No AWS or VELUX account is needed.

```sh
npm ci --ignore-scripts
npm run verify
```

For a single pass, run `npm test` for in-memory storage or `npm run test:dynamo` for DynamoDB Local.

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
