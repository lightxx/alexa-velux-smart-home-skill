# Connect with Alexa from the website

## Try it on staging

1. Open the [development portal](https://velux-staging.t-h.cc/). Select
   **Manage connection** (**Verbindung verwalten**) to check an existing link.
2. Sign in with the Amazon account you use for Alexa and approve access if
   prompted. This check needs no VELUX password and cannot create a link.
3. Check the status, then choose **End website session** (**Website-Sitzung
   beenden**). Your Alexa connection stays in place. **Disconnect Alexa**
   starts a separate confirmation to disable the skill.

For a new link, choose **Connect with Alexa** (**Mit Alexa verbinden**).
Sign in to VELUX ACTIVE and review the gateway and shutters. In the new build,
individual controls and native scenes have separate, optional checkboxes.
Choose **Continue to Amazon** and approve with the Alexa
account that has access to the development skill. Check **Devices** in Alexa.
The existing Alexa app setup remains available.

A separate Lambda serves `/` and `/portal/*`. All eight `/oauth/*` routes still
point at the original Lambda. [Production](production-handoff.md) now owns
the former invitation hostname and uses a separate API and data store.

## Try it locally

Run `npm run preview:portal` from the repository root with dependencies installed.
Open [English](http://127.0.0.1:4178/?lang=en) or [German](http://127.0.0.1:4178/?lang=de)
on the same computer. The yellow banner identifies the local preview. Only
the loopback interface listens. Stop the preview with Ctrl+C.

1. Choose **Connect with Alexa**, check **Show me the sample devices** and select
   **Show devices**. The walkthrough replaces VELUX sign-in with a sample home.
2. Review the gateway and shutter. Choose individual controls, scenes, both or neither. Choose
   **Continue to Amazon**, then **Approve** on the local approval page.
3. Choose **End website session**, then **Manage connection** and **Approve**.
   The sample link survives ending the website session.
4. Choose **Disconnect Alexa**. Try **Keep connection** or confirm with
   **Disable skill and disconnect**. You can start again from the home page.

The [preview server](../test/preview.ts) uses the test service entirely in
memory and expires inactive samples after 30 minutes. It has no password
fields and contacts neither Amazon nor VELUX. The two preview-only steps
are excluded from the Lambda bundles.

## What requires a sign-in?

| Task | What the user needs |
| --- | --- |
| Read setup instructions or check compatibility | No sign-in |
| Start in the Alexa app | Existing Alexa flow with VELUX sign-in and device review |
| Start on the website | VELUX sign-in, device review, then approval with the Amazon account used for Alexa |
| Check an existing connection or disconnect | Amazon approval or a current management session |
| End the website session | No change to the Alexa link |

There is no registration, separate skill password or persistent portal login.
[Amazon requires account linking for Smart Home](https://developer.amazon.com/en-US/docs/alexa/devconsole/build-your-skill.html).
Website setup uses [Login with Amazon for websites](https://developer.amazon.com/docs/alexaplus/account-linking/app-to-app-account-linking-starting-from-your-app).
Both optional permissions start unchecked. The website stops before Amazon approval
if the review finds no gateway or no compatible roller shutters.

## Enable on the hosted development skill

1. Build with `node scripts/portal-stack.mjs` after installing the Node dependencies.
   The [stack generator](../scripts/portal-stack.mjs) writes a template and a ZIP
   to `.local/portal-release/`. Deploy the template to a **separate** CloudFormation
   stack, `velux-linking-portal`, in the same region as the hosted API. Use
   `CAPABILITY_IAM`. Set `HttpApi` to the existing HTTP API ID. Map `TableName`,
   `KeyArn`, `ConfigArn` and `EncryptionStage` to the hosted function's existing
   `LINKING_TABLE`, `LINKING_KEY_ARN`, `LINKING_SECRET_ARN` and `STAGE` respectively.
   Set `SkillId` to the development skill and `SkillStage` to `development`.
   Confirm all 13 new routes are free before first deployment. Publish
   `portal-function.zip` to **velux-linking-portal** only. The template creates
   an inert function until the code is uploaded. No DNS change is needed.
2. In Alexa Developer Console, open **Build → Account Linking** for **Velux Smart
   Home Skill**. Enable the first option under Settings for linking from the
   website. Leave mobile app authentication off. In **Your Redirect URLs**, add
   exactly `<alexa.origin>/portal/amazon`, with no trailing slash. Keep the existing
   Alexa redirect allowlist, authorization and token URLs, Basic client, S256
   PKCE and device scope. [Amazon's console instructions](https://developer.amazon.com/docs/alexaplus/account-linking/your-app-to-alexa-step3)
   describe the return address. The portal requests `alexa::skills:account_linking`
   from Amazon. The existing skill grants `devices` to Alexa.
3. Store the [Amazon-issued credentials](https://developer.amazon.com/en-US/docs/alexa/smapi/skill-credentials-api.html)
   for that skill in the new stack's `PortalSecretArn` secret. Use this JSON
   shape and keep the values out of the repository, shell history and logs.

```json
{
  "skillId": "amzn1.ask.skill.<development-skill-uuid>",
  "stage": "development",
  "clientId": "amzn1.application-oa2-client.<amazon-issued-id>",
  "clientSecret": "<amazon-issued-client-secret>"
}
```

The [portal Lambda](../src/portal-lambda.ts) has read-only access to the existing
configuration and uses the same provider client, table and KMS encryption context
as the original code. Its separate credential lets the website call Amazon.
Only the existing Alexa token endpoint redeems the skill's code. The portal has
no device command or discovery routes. Allow up to two minutes for its settings
cache to refresh. Missing portal credentials leave the Alexa app flow available.
To suspend the portal independently, set the portal Lambda's reserved concurrency
to zero. Remove the reservation to resume.

## Staging verification

On December 18, 2026, portal version 3 served both languages and **Manage
connection** reached Amazon Sign-In in a browser. The development skill gained
one website callback. All previous account-linking settings, the original
Lambda code and its eight route targets matched the pre-deployment checks.
Sign-in and cancellation matched the baseline for all three Alexa return URLs
in English and German. No real customer signed in during these checks.

Portal version 4 added a separate permission for individual shutter controls
alongside hosted version 14. Both languages passed the home page, sign-in,
cancellation, Amazon handoff and callback replay checks. These portal checks
used a simulated cancellation at the Amazon approval step.

### Checks for future deployments and signed-in testing

- Visit the hosted root in English and German. Opening the page should create
  no account or cookie. Check that the existing Alexa app still opens the
  original sign-in URL and can cancel back to Alexa.
- Start with **Manage connection** on an already linked test account. Confirm
  that Amazon reports the expected status. **End website session** must leave
  the skill enabled. Do not disconnect a working home to test this.
- On a separate eligible unlinked development account, try canceling before
  approval and again at Amazon. Start again, review the devices and confirm
  the link. Verify discovery separately in Alexa. Repeat with explicit scene
  consent if needed. Linking and discovery send no movement commands.
- On that test connection, open management again. Review the disconnect
  prompt, keep the connection, then test an intentional disconnect and
  reconnect. Check Amazon's status and the local grant separately. Record
  sanitized outcomes only. Do not capture full callbacks, names, IDs or secrets.

## Implementation and limits

- [Portal](../src/portal.ts) shares [hosted sign-in and consent](../src/consent.ts)
  with the app. A separate secure, HTTP-only cookie binds website setup to
  the browser. The device review and permission choices must precede
  a linking request. Management creates no VELUX grant.
- The Amazon callback consumes encrypted state once, within five minutes
  and before the original review expires. [The Amazon client](../src/amazon.ts)
  exchanges the Amazon code with S256 PKCE, looks up the customer's regional
  API endpoint and checks for existing links. A separate code and PKCE pair
  let Alexa redeem the reviewed grant at the normal token endpoint.
  An already linked account keeps its existing connection. A different
  stage or pending change blocks a new enablement.
- [Amazon's Skill Enablement API](https://developer.amazon.com/en-US/docs/alexa/smapi/skill-enablement.html)
  supplies the displayed status. Enablement needs a successful API response
  and local code redemption. If the result is uncertain, check the Alexa app
  before retrying. The portal never retries a write automatically.
- The dashboard keeps an encrypted Amazon access token for up to ten minutes
  and discards Amazon refresh tokens. It checks expiry on every request.
  DynamoDB TTL cleanup is asynchronous. Ending the session deletes its record.
  An active website session is independent of the longer-lived Alexa grant.
- Disconnect requires a separate confirmation bound to the session and
  Amazon customer. The server rechecks status and stage before disabling the
  skill. Website-created links have a hashed customer mapping so the service
  can also invalidate the matching local grant. The mapping expires at the
  grant’s original deadline. The independent app handler can extend its own
  grant on renewal. Older app links and expired mappings lack this association.
  For those, the website can request Amazon disablement but
  cannot independently identify the local grant for deletion. Normal broker
  revocation and expiry still apply. No VELUX account is deleted.

## Local verification

`npm run verify` runs the service tests in memory and against DynamoDB Local.
`npm run test:browser` checks the existing setup and both portal languages in
Chrome, including local HTTPS navigation across origins. Screenshots go to
`.local/portal/`. The tests use synthetic accounts and local responses.
A real Amazon approval and live device discovery remain separate staging checks.
