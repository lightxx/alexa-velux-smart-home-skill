# Deploy the hosted first-time linking flow

This is the staging runbook. The invitation stack has been retired.
For velux.t-h.cc use the [production handoff](production-handoff.md).
The production hostname is managed by its own domain stack.

This runbook deploys the **hosted credential flow** ([`src/lambda.ts`](../src/lambda.ts)):
Alexa opens a setup page where the user signs in with their VELUX email and
password, the service exchanges those for a provider grant server-side (the
password is never stored, logged, or returned to Alexa), previews the account's
devices, and then links Alexa.

Run this from a **local shell or a local Claude Code session** on a machine that
has your AWS credentials — not from a cloud session, which has no usable AWS
credentials. It creates a **separate** CloudFormation stack (`velux-linking`) and
does **not** touch the private invitation skill from
[`scripts/dev-stack.mjs`](../scripts/dev-stack.mjs).

The interface this implements (routes, secret shape, failure behavior) is
specified in [`authentication-interface.md`](authentication-interface.md).

## Prerequisites

- Node.js (the repo targets 24) and the repository checked out. Run `npm ci`
  once to install `esbuild`, used to bundle the handler.
- AWS CLI v2, authenticated for the **target account** (e.g. `export AWS_PROFILE=…`).
  Verify with `aws sts get-caller-identity`.
- A **region** to deploy into. Use the same region as the rest of your setup. For
  a custom domain, the ACM certificate must be **regional** and in this region.

## Inputs you must supply

| Input | What it is |
| --- | --- |
| `SKILL_ID` | The Alexa Smart Home skill id, `amzn1.ask.skill.xxxxxxxx-…`. Authorizes Alexa to invoke the Lambda for discovery and opt-in scenes. |
| `ADDITIONAL_SKILL_ID` | Optional second skill ID for testing against the same hosted stack. Each ID gets a separate Lambda permission. Omit on updates to preserve the value, or set it to an empty string to remove the second permission. |
| `REGION` | AWS region for the stack (e.g. `eu-west-1`). Omit to use the CLI's default. |
| `DOMAIN` + `CERTIFICATE_ARN` | Optional custom hostname (e.g. `velux.t-h.cc`) and its **regional** ACM cert ARN. Omit for a headless first test. |
| `config.json` | The `{ alexa, provider }` secret (see [below](#2-store-the-configuration-secret)). Includes your VELUX/Netatmo client id/secret and scope, and an Alexa OAuth client id/secret you choose. |

## What the stack creates

A DynamoDB table (with TTL), a KMS key, an **empty** Secrets Manager secret, an
API Gateway v2 HTTP API with the eight hosted routes (`GET`/`POST /oauth/authorize`,
`GET /oauth/unavailable`, `GET`/`POST /oauth/consent`, `GET /oauth/callback`,
`POST /oauth/token`, `POST /oauth/revoke`), an optional custom domain + mapping, a
Node.js 24 Lambda, and the Alexa + API Gateway invoke permissions. Its data, key,
and secret are independent of the invitation skill's stack.

## 1. Deploy the infrastructure and code

Headless first test (no custom domain — use the raw API Gateway URL):

```sh
npm ci
SKILL_ID=amzn1.ask.skill.xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx \
  REGION=eu-west-1 \
  scripts/hosted-deploy.sh
```

With the custom domain (only once DNS and a regional ACM cert exist):

```sh
SKILL_ID=amzn1.ask.skill.xxxxxxxx-… \
  REGION=eu-west-1 \
  DOMAIN=velux.t-h.cc \
  CERTIFICATE_ARN=arn:aws:acm:eu-west-1:ACCOUNT:certificate/… \
  scripts/hosted-deploy.sh
```

[`scripts/hosted-deploy.sh`](../scripts/hosted-deploy.sh) regenerates the template
and function zip via [`scripts/hosted-stack.mjs`](../scripts/hosted-stack.mjs),
runs `aws cloudformation deploy`, then pushes the real handler with
`aws lambda update-function-code` (the handler bundle is too large to inline in
the template, so the template ships an inert placeholder; the placeholder never
changes, so re-running the script never reverts the live code).

On success it prints the stack **Outputs**. Note these:

- `Origin` — the API Gateway base URL (e.g. `https://abc123.execute-api.eu-west-1.amazonaws.com`).
- `ConfigSecretArn` — the secret to populate in step 2.
- `FunctionArn` — set this as the Alexa skill's Smart Home **default endpoint**.
- `CnameTarget` — (custom domain only) the target for the `DOMAIN` CNAME record.

Until the secret is populated, the function intentionally returns HTTP 503.

## 2. Store the configuration secret

Create `config.json` locally (keep it out of git). Use the exact origin the
requests arrive on: the custom domain if you set `DOMAIN`, otherwise the `Origin`
output from step 1.

```json
{
  "alexa": {
    "origin": "https://velux.t-h.cc",
    "brand": "VELUX Verbindungstest",
    "clientId": "<Alexa OAuth client id you choose, chars A-Za-z0-9._~->",
    "clientSecret": "<random, at least 32 chars>",
    "redirects": ["<the Alexa Redirect URLs shown in the skill's account linking page>"]
  },
  "provider": {
    "issuer": "https://api.netatmo.com",
    "token": "https://api.netatmo.com/oauth2/token",
    "clientId": "<your VELUX/Netatmo client id>",
    "clientSecret": "<your VELUX/Netatmo client secret>",
    "scope": "<space-separated provider scopes to read the account's homes>",
    "userPrefix": "<optional: user_prefix sent with the password sign-in>",
    "appVersion": "<optional: app_version sent with sign-in and refresh>"
  }
}
```

- `alexa.origin` must be the exact HTTPS origin, no trailing slash.
- `alexa.clientId` / `alexa.clientSecret` are an OAuth client **you define** for
  Alexa↔service linking; the secret should be independent and at least 32 chars.
- `alexa.redirects` are Alexa's callback URLs, copied exactly from the skill's
  account-linking page (regional `layla`/`pitangui`/`alexa.amazon.co.jp` hosts).
- The `provider` values come from your registered VELUX/Netatmo client. Set
  `provider.scope` to the permissions needed to read homes and positions and
  send the selected device commands. This is independent of Alexa's `devices` scope.
- `provider.userPrefix` / `provider.appVersion` are optional extra form fields for
  the Netatmo token endpoint. VELUX ACTIVE accounts sign in with
  `user_prefix=velux` and an `app_version`; omit both for a provider that doesn't
  need them. The hosted scene handler also uses `provider.appVersion` in
  gateway requests. Without it, the review page omits native scenes.
  Individual control has its own [permission and test steps](account-linking-next-steps.md#test-individual-controls).
  A user must explicitly opt in before Alexa can activate either scene.
  Follow the [scene test steps](account-linking-next-steps.md#enable-and-test-the-native-scenes)
  after updating the hosted Lambda and the two development skill descriptions.

Store it:

```sh
aws secretsmanager put-secret-value --region eu-west-1 \
  --secret-id <ConfigSecretArn> \
  --secret-string file://config.json
```

The handler caches configuration for five minutes, so allow up to that long after
a change. Then `curl -i <origin>/oauth/authorize` should return 400
`invalid_request` (it rejects a request without Alexa's parameters) rather than
503 — that confirms the config loaded.

## 3. Configure the Alexa skill

The [base manifest](../skill-package/skill.json) defines the Smart Home v3 model
and English (UK) and German (DE) listings. Use it for creation. For updates,
keep the environment's Lambda endpoints in the manifest sent to Amazon.

In the Alexa developer console for this skill:

- **Account linking** — Authorization Code Grant:
  - Authorization URI: `<origin>/oauth/authorize`
  - Access Token URI: `<origin>/oauth/token`
  - Client ID / Secret: the `alexa.clientId` / `alexa.clientSecret` from `config.json`
  - Client authentication: HTTP Basic. Enable PKCE with S256 and require linking on enablement.
  - Scope: `devices`
  - Confirm the shown Alexa Redirect URLs match `alexa.redirects` exactly.
- **Smart Home** — set both the default and EU endpoints to the Ireland
  `FunctionArn` output for [these two locales](https://developer.amazon.com/docs/alexaplus/smarthome/develop-smart-home-addons-in-multiple-languages).

## 4. Custom domain / DNS (if using `DOMAIN`)

Point the hostname at the stack with a CNAME to the `CnameTarget` output. If
`velux.t-h.cc` currently resolves to the invitation skill, do the headless test
(step 1 without `DOMAIN`) first, then move DNS when you're ready to cut over.
Only one stack can own the hostname at a time.

## 5. Verify

Do a first-time account link in the Alexa app against this skill with a VELUX test
account: sign in on the setup page, confirm the device preview, and check Alexa
reports success and discovers individual shutters and opted-in scenes. Confirm
that the gateway appears only in the setup preview. Then exercise cancellation (no link
created) and an unlinked restart. Record only sanitized outcomes — no passwords,
tokens, device names, or full callback URLs (tracked in
[issue #3](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/3)).

## Updating and tearing down

- **New code**: re-run `scripts/hosted-deploy.sh`. The CloudFormation step reports
  no changes; the code is replaced by `update-function-code`.
- **New config**: re-run the `put-secret-value` command; wait out the five-minute cache.
- **Remove everything**: `aws cloudformation delete-stack --stack-name velux-linking
  --region <region>`. DynamoDB data is lost; the KMS key has a pending-deletion
  window; the secret is deleted with a recovery window. This does not affect the
  invitation skill's stack.

## Security notes

- The VELUX password is sent once to the provider token endpoint and is never
  stored, logged, or returned to Alexa.
- `config.json` holds live credentials — keep it out of git and delete local copies
  when done. The template never carries any credential; the secret is created empty
  and populated out of band.
- Keep tokens, credentials, cookies, callback queries, and device names out of logs.
