# First-time Alexa account linking — what to do next

**Start with [issue #1](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/1).**
Confirm how VELUX can authorize this skill to read a new user's devices and
renew that access. Leave the working AWS stack alone while that question is open.

## Where we are

| What you see | What it means |
| --- | --- |
| **Einmaliger Testcode** in **VELUX Verbindungstest** | The private skill runs [development.ts](../src/development.ts). An invitation reconnects an account that already granted access. A new user has no invitation. |
| [PR #4](https://github.com/lightxx/alexa-velux-smart-home-skill/pull/4) merged into `main` | [lambda.ts](../src/lambda.ts) is the entry point for the first-time prototype. It is in the repository. The development build still packages the private skill. |
| A successful live device lookup | The existing authorization worked for that test. First-time linking from the Alexa app still needs a separate live test. |

The private deployment was verified on December 17, 2026 at commit
[`89e6b6d`](https://github.com/lightxx/alexa-velux-smart-home-skill/commit/89e6b6de8e22fd784eefccc0e72b349edddf2c60).
**Keep the current Alexa link.** Unlinking it will not switch the skill to the prototype.

## 1. Confirm a way to authorize a new account

Ask VELUX or Netatmo this specific question.

> Can an independent Alexa skill obtain read-only access to a VELUX ACTIVE
> user's homes and devices, with renewable authorization? We need a way for
> the user to approve access without sharing their password with the skill.
> Is approval in the VELUX app available? How do we register a test client?

- [ ] Record the supported approval method, required permissions, renewal
  behavior and how users can withdraw access. Keep secrets out of the issue.
- [ ] Confirm the test client can use that method with the real test account.

**If no suitable method is available, pause here.** A change to Lambda,
API Gateway or Secrets Manager cannot give the skill permission to read a
new user's home. An invitation, a Mac helper and a simulated provider are
all outside the first-time test.

## 2. Connect that authorization to the existing code

Once a method is confirmed, replace the prototype's password step with the
approved interaction. Keep the German explanation and consent checkbox.
The skill needs the result of the user's approval, never their VELUX password.

| Work | Where to look | How to tell it works |
| --- | --- | --- |
| Handle approval, cancellation and expiry | [Consent](../src/consent.ts) and [page rendering](../src/pairing-page.ts) | Canceling creates no link. Expired or duplicate requests cannot restore one. |
| Accept an authorized grant and handle renewal | [ProviderTokens](../src/store.ts) and [broker](../src/broker.ts) | The server receives an access token, refresh token and expiry. A later request still works after renewal. |
| Reuse encrypted storage | [AWS storage](../src/aws.ts) | A new service instance can use the saved grant. Alexa receives separate skill tokens. |
| Reuse the device list | [Inventory](../src/inventory.ts) and [discovery](../src/discovery.ts) | The preview lists the test account's devices. Alexa discovers gateways only. [Issue #2](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/2) is complete. |

Run `npm run verify` and `npm run test:browser` from the repository root.
These automated checks cover regressions. Reserve the real account for step 4.

## 3. Test the approved design separately from the private skill

Use [issue #3](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/3)
to track a separate staging skill and AWS environment. **Swapping the Lambda
file alone would break the current setup.** The private API Gateway routes
and Secrets Manager configuration belong to the invitation flow.

- [ ] Review the staging Lambda, API Gateway, Secrets Manager and Alexa settings
  together against the approved design. Keep the private secret and routes intact.
- [ ] Reuse the DynamoDB and KMS implementation with separate staging resources.
  Leave the working skill's data, keys, domain and Alexa settings untouched.
- [ ] Check that staging can be taken offline without affecting the private skill.

## 4. Verify the real account in the Alexa app

Use the **staging skill** for every step below. Start with no existing staging link.

1. Start linking, then tap **Abbrechen**. Confirm that Alexa leaves the account unlinked.
2. Restart and approve access with the real test account. No invitation or desktop helper should appear.
3. Compare the preview with the VELUX app. Check that **Konto verknüpfen** appears above the device list.
4. Confirm the link. Verify that Alexa reports success and discovers the expected gateways.
5. After the provider access token expires, run discovery again. Verify renewal without a new sign-in.
6. Unlink the staging skill. Verify that the previous skill authorization no longer grants access.
   Record separately whether the provider authorization remains active.

Record pass or fail for each step in issue #3. Omit passwords, tokens, device names
and full callback URLs. Individual device control is a later milestone.
