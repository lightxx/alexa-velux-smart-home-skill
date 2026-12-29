# Production handoff · 29 December 2026

[Track the production submission](https://developer.amazon.com/alexa/console/ask/certify/amzn1.ask.skill.1d3399fc-5641-44cb-add6-8a50f047bf18/development/de_DE/submission) · [Version history](https://developer.amazon.com/alexa/console/ask/certify/amzn1.ask.skill.1d3399fc-5641-44cb-add6-8a50f047bf18/development/de_DE/version-history)

**Amazon lists version 1 as Live. The production website also uses the live skill.**
The publisher submitted the skill on December 18 with automatic publication selected.
On December 29, we confirmed publication and verified the website switch.
Two entries in the console have the name **Velux Smart Home Skill**. Use
`amzn1.ask.skill.1d3399fc-5641-44cb-add6-8a50f047bf18` for submission.
The skill ending in `aace532` is staging.

## During review and for future submissions

1. The Amazon username and password fields are filled for the **simulated review account**. The private instructions explicitly disclose virtual devices and explain the expected results. Keep those credentials in Amazon's reviewer fields. [Amazon requires an available device throughout review](https://developer.amazon.com/en-US/docs/alexa/certify-skills/troubleshoot-smart-home-skill-failures.html). Amazon will decide whether the simulation suffices. No personal VELUX account was shared.
2. Check the listing and the [production setup page](https://velux.t-h.cc/). Sign-in and device review are in German or English. Other languages fall back to English. The examples use the virtual shutter **West**. Voice recognition on physical Echo devices remains untested.
3. Before any resubmission, check [Privacy & Compliance](https://developer.amazon.com/alexa/console/ask/publish/alexapublishing/amzn1.ask.skill.1d3399fc-5641-44cb-add6-8a50f047bf18/development/de_DE/privacy). The first submission declares personal information use, no purchases, no shopping actions, no advertising and no child-directed content.
4. If Amazon requests changes, address its feedback and rerun [Validation](https://developer.amazon.com/alexa/console/ask/certify/amzn1.ask.skill.1d3399fc-5641-44cb-add6-8a50f047bf18/development/de_DE/validation) before submitting again.

## Scope and public pages

[Availability](https://developer.amazon.com/alexa/console/ask/publish/alexapublishing/amzn1.ask.skill.1d3399fc-5641-44cb-add6-8a50f047bf18/development/de_DE/availability) is public on release, limited to all 27 EU countries, Switzerland and the UK. Automatic locale distribution is off.
The release has German, UK English, French, Italian, Spanish and Dutch listings. Country selection alone cannot guarantee discoverability for every Amazon account. [Amazon's Smart Home language table](https://developer.amazon.com/docs/alexaplus/smarthome/develop-smart-home-addons-in-multiple-languages) lists German support in Switzerland and US English with a US East endpoint for several fallback markets. All skill infrastructure runs in Ireland. There is no US East endpoint or US English listing. Amazon and Netatmo control processing within their own services.

| Language | Terms | Privacy |
| --- | --- | --- |
| Deutsch | [Nutzungsbedingungen](https://velux.t-h.cc/legal/de/terms) | [Datenschutzhinweise](https://velux.t-h.cc/legal/de/privacy) |
| English | [Terms of use](https://velux.t-h.cc/legal/en/terms) | [Privacy notice](https://velux.t-h.cc/legal/en/privacy) |
| Español | [Condiciones](https://velux.t-h.cc/legal/es/terms) | [Privacidad](https://velux.t-h.cc/legal/es/privacy) |
| Français | [Conditions](https://velux.t-h.cc/legal/fr/terms) | [Confidentialité](https://velux.t-h.cc/legal/fr/privacy) |
| Italiano | [Condizioni](https://velux.t-h.cc/legal/it/terms) | [Privacy](https://velux.t-h.cc/legal/it/privacy) |
| Nederlands | [Voorwaarden](https://velux.t-h.cc/legal/nl/terms) | [Privacy](https://velux.t-h.cc/legal/nl/privacy) |

The public pages name Thomas Heuberger and t-h@t-h.cc. The existing Amazon vendor account is Heuberger IT Consulting GmbH. Review the operator details, processing grounds and international transfers before submission. The pages are linked from the listings. To preserve parity with staging, the app and portal retain the existing independent-test notice, review request and development instructions.

**Why the privacy answer is Yes.** [Amazon includes email addresses](https://developer.amazon.com/en-US/docs/alexa/smapi/skill-manifest.html). The [sign-in handler](../src/consent.ts) receives the VELUX email and password and passes both to the [provider](../src/provider.ts). It neither stores nor logs these sign-in fields. The [home identifier](../src/inventory.ts) hashes the home ID with the account ID, falling back to the email returned by VELUX if the account ID is missing. This [identity record](../src/endpoint-identity.ts) persists across unlinking. Provider tokens are encrypted separately. The privacy pages explain retention and deletion requests.

## Certification account

- The username is `alexa-review@shutters.example`. Its randomly generated password is in the production draft's restricted tester fields and the Ireland Secrets Manager entry `velux-production/certification-simulator`. No password is included in this repository. Only the production linking configuration has the `reviewDigest` verifier. Staging has the same code with the account disabled.
- [Simulation](../src/simulation.ts) is selected at the provider boundary. The review page shows a simulation notice. Each link starts with virtual West at 20%, East at 50% and South at 80%. The gateway is visible only during setup. Morgenlicht sets all three to 100% and Abendruhe to 0%. There are no windows. Positions persist across requests and token renewals, with a 30-day expiry after the last change. A new link starts fresh.
- Recheck the deployed simulation with `python3 scripts/test-production-review.py` using the velux AWS profile. It verifies the simulation banner and all device names before operating any virtual endpoint. It uses real HTTPS, cookies, PKCE, one-time codes, refresh and revocation. It invokes the production Lambda with synthetic Alexa directives and cancels portal handoff without signing into Amazon. Tests cover permissions, individual and grouped changes, retries, stable IDs, bounds, stale access and simulated link isolation.
- When review ends, remove just `reviewDigest` from the production linking configuration, retaining the Alexa and provider sections. Allow up to five minutes for cached configuration. New sign-ins and existing simulated device requests then fail closed. Clear the private testing credentials in future drafts if retiring this account. Keep credentials and complete downloaded Amazon manifests out of logs and Git.

## After Amazon publishes

[Amazon requires the website's enablement stage to change at publication](https://developer.amazon.com/docs/alexaplus/account-linking/your-app-to-alexa-step6).
For a read-only check, run this from the repository root with the `velux` AWS profile and the default ASK profile.

```sh
python3 scripts/activate-production-portal.py
```

If the script reports `Website linking already uses the live production skill.`, no switch is needed.
Only run `python3 scripts/activate-production-portal.py --apply` if the check confirms publication and calls for the switch.
This changes the portal's CloudFormation `SkillStage` and matching secret stage to `live`. Website setup may be briefly unavailable.
The script retries verification reads when AWS still returns the previous settings. If verification times out, check again without `--apply` before making further changes.
Verify **Manage connection** at [velux.t-h.cc](https://velux.t-h.cc/) after the two-minute cache interval.

On December 29, the initial verification returned an error. A read-only check confirmed that CloudFormation, Lambda and the portal secret all used `live`.
The Lambda package matched the release ZIP, encryption remained on `production`, and only the stage changed in the secret.
German and English checks passed for sign-in setup, cancellation, the Amazon redirect and rejection of a repeated callback.
**Manage connection** reached Amazon Sign-In. These checks stopped before signing into a real account.

## What was deployed and verified

The first deployment used `7869874e31cb2ae44a7e63e2ada3c98f347b08bc`. The submitted release adds an isolated reviewer simulation. Both production ZIPs matched the staging ZIPs byte for byte. AWS reported these identical SHA-256 digests.

| Production function | Staging version | Production version | CodeSha256 |
| --- | --- | --- | --- |
| velux-production | 15 | 2 | `G/iEy6OfUYjwYV4fr9nE3s1/T31KkTTumcWwU5dLkoE=` |
| velux-production-portal | 5 | 2 | `vARlKiXKcB/izbI1x/r8HzhBu/BOAJHQ63RTO0Lx0Rw=` |

- [Production](https://velux.t-h.cc/) has separate OAuth credentials, a dedicated KMS key and an empty-at-creation DynamoDB table. Provider client settings match staging. Only the production Alexa skill ID can invoke its Smart Home handler. The app uses S256 PKCE, HTTP Basic and the devices scope. The website callback is registered separately.
- The four production stacks have termination protection. The domain and mapping were transferred to `velux-production-domain` with no DNS or certificate change. CloudFormation reported the imported resources in sync. The independent `velux-production-pages` function serves the legal pages and two icons with no access to the account store.
- The old invitation stack, both old functions, API, log groups, OAuth secret, table and its remaining link records were removed. The old KMS key was disabled pending deletion on 25 December 2026. No provider-side revocation was attempted. [Staging](https://velux-staging.t-h.cc/) remains available.
- All 99 tests passed in memory and again against DynamoDB Local. All four local browser tests passed. One request returned 400 during the domain change. Two subsequent runs passed all three regional callback checks in both languages and both portal cancellation and replay checks. Amazon Sign-In loaded. Invalid codes and unauthorized directives were rejected. Public pages and icons matched their local bytes. Chrome checked the pages at 320, 390 and 1280 pixels.
- The reviewer account passed production testing with all six browser language preferences. No real VELUX credentials were entered. No home equipment moved. End-to-end testing with the Alexa app, a real VELUX account and physical equipment remains separate.

## Release files

Use `node scripts/hosted-stack.mjs --production` for the production template. The existing `hosted-deploy.sh` targets staging. The portal uses the same template as staging with its own stack name and production storage references. The domain template is in [release/domain.json](../release/domain.json). The [public page generator](../scripts/public-pages.mjs) bundles the localized copy and artwork from [release](../release/).

The [manifest generator](../scripts/production-manifest.mjs) takes the production FunctionArn as its only argument. It creates a credential-free starting point for the store entry. Always preserve subsequent publisher edits, reviewer credentials and attestations when updating the Amazon draft.
