# First-time Alexa account linking — what to do next

**The hosted sign-in page is the design.** The user enters their VELUX email and
password on the skill's own setup page; the service exchanges them for a provider
grant server-side, discards the password — never stored, logged or returned to
Alexa — previews the account's devices and then links Alexa. This flow is
implemented in [lambda.ts](../src/lambda.ts) and merged into `main`. What remains
is to deploy it as an isolated staging stack and verify first-time linking in the
Alexa app. Leave the working invitation skill running while you do.

## Where we are

| What you see | What it means |
| --- | --- |
| **Einmaliger Testcode** in **VELUX Verbindungstest** | The deployed private skill runs [development.ts](../src/development.ts). An invitation reconnects an account that already granted access. A new user has no invitation. |
| [PR #4](https://github.com/lightxx/alexa-velux-smart-home-skill/pull/4) merged into `main` | [lambda.ts](../src/lambda.ts) is the hosted sign-in flow: credentials in, provider grant out, password discarded. It is implemented and tested, but not yet deployed. The deployed build is still the private invitation skill. |
| A successful live device lookup | The existing authorization worked for that test. First-time linking from the Alexa app still needs a separate live test. |

The private deployment was verified on December 17, 2026 at commit
[`89e6b6d`](https://github.com/lightxx/alexa-velux-smart-home-skill/commit/89e6b6de8e22fd784eefccc0e72b349edddf2c60).
**Keep the current Alexa link.** Unlinking it will not switch the skill to the hosted flow.

## 1. What the hosted flow already does

The credential page is the chosen design — the skill signs in to VELUX with the
user's own credentials and keeps no password. Nothing here moves away from that.
The pieces are in place:

| Work | Where to look | How to tell it works |
| --- | --- | --- |
| Collect credentials, consent, cancellation and expiry | [Consent](../src/consent.ts), [HTTP routes](../src/http.ts) and [page rendering](../src/pairing-page.ts) | The setup page takes the VELUX email, password and consent checkbox. Canceling creates no link. Expired or duplicate requests cannot restore one. |
| Exchange credentials and handle renewal | [Provider](../src/provider.ts), [ProviderTokens](../src/store.ts) and [broker](../src/broker.ts) | `signIn` returns an access token, refresh token and expiry; the password is discarded. A later request still works after renewal. |
| Reuse encrypted storage | [AWS storage](../src/aws.ts) | A new service instance can use the saved grant. Alexa receives separate skill tokens. |
| Reuse the device list | [Inventory](../src/inventory.ts) and [discovery](../src/discovery.ts) | The preview lists the test account's devices. Alexa discovers gateways only. [Issue #2](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/2) is complete. |

Configuring the registered VELUX/Netatmo client is a deployment-time step: its
issuer, token endpoint, client id, secret and scope go in the stack's secret, not
in the repository. See the [authentication interface](authentication-interface.md)
and [issue #1](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/1).

Run `npm run verify` and `npm run test:browser` from the repository root. These
automated checks cover regressions. Reserve the real account for step 3.

## 2. Deploy it as an isolated staging stack

Deploy the hosted flow as a **separate** stack, following
[the deployment runbook](hosted-deployment.md). **Swapping the Lambda file alone
would break the current setup** — the private API Gateway routes and Secrets
Manager configuration belong to the invitation flow. Tracked in
[issue #3](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/3).

- [ ] Deploy `src/lambda.ts` with [`scripts/hosted-deploy.sh`](../scripts/hosted-deploy.sh)
  into its own stack, from a session that has AWS credentials. Keep the private
  secret and routes intact.
- [ ] It provisions separate DynamoDB, KMS, Secrets Manager, API Gateway and Lambda
  resources. Leave the working skill's data, keys, domain and Alexa settings untouched.
- [ ] Do the headless test first (the raw API Gateway origin) and move DNS for the
  hostname only when you cut over. Check that staging can be taken offline without
  affecting the private skill.

## 3. Verify the real account in the Alexa app

Use the **staging skill** for every step below. Start with no existing staging link.

1. Start linking, then tap **Abbrechen**. Confirm that Alexa leaves the account unlinked.
2. Restart and sign in with the real test account's VELUX credentials. No invitation or desktop helper should appear.
3. Compare the preview with the VELUX app. Check that **Konto verknüpfen** appears above the device list.
4. Confirm the link. Verify that Alexa reports success and discovers the expected gateways.
5. After the provider access token expires, run discovery again. Verify renewal without a new sign-in.
6. Unlink the staging skill. Verify that the previous skill authorization no longer grants access.
   Record separately whether the provider authorization remains active.

Record pass or fail for each step in issue #3. Omit passwords, tokens, device names
and full callback URLs. Individual device control is a later milestone.
