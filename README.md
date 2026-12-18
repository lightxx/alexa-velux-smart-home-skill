# Alexa Smart Home skill for VELUX ACTIVE

The [production handoff](docs/production-handoff.md) covers Amazon certification,
the simulated certification account, verification and the website stage switch
after publication. [Production](https://velux.t-h.cc/) and
[staging](https://velux-staging.t-h.cc/) run the same application packages
with independent account stores. The invitation-only deployment was retired.

This TypeScript skill links VELUX ACTIVE to Alexa. The hosted code supports
individual roller shutter controls and two native VELUX scenes, **Morgenlicht**
and **Abendruhe**. Each option needs its own permission during account linking.
The [verification record](#what-has-been-verified) distinguishes local tests from staging.

For staging tests, use **Velux Smart Home Skill** under **Your Skills → Dev**
in the Alexa app. The [development manifest](skill-package/skill.json) uses the same
display name in UK English and German. The [staging test](docs/account-linking-next-steps.md)
opens the hosted staging sign-in page. An **Einmaliger Testcode** prompt
belongs to the separate [invitation flow](src/development.ts).

## Optional website setup

[Open the development portal](https://velux-staging.t-h.cc/) in English or German.
Choose **Manage connection** to check an existing link using the Amazon account
you use for Alexa. Choose **End website session** to leave the link in place.

For a new link, [Connect with Alexa](docs/connect-with-alexa.md) uses existing
VELUX and Amazon accounts. You can read the instructions without signing in.
There is no separate skill registration. Setup from the Alexa app still works
independently of the portal.

Run `npm run preview:portal` for a [local walkthrough with sample devices](docs/connect-with-alexa.md#try-it-locally).

## Individual shutter controls

The [Alexa handler](src/shutter-control.ts) uses
[Alexa.RangeController](https://developer.amazon.com/docs/alexaplus/device-apis/alexa-rangecontroller)
with the `Blind.Lift` instance. Select the individual shutter checkbox on the
device review page. Existing links keep their original permissions. To add
controls, relink the development skill and grant permission before rediscovery.

| Request for an example shutter named West | Result |
| --- | --- |
| “Alexa, open West” or “Alexa, close West” | Set 100% open or 0% open |
| “Alexa, set West to 40 percent” | Request 40% open |
| “Alexa, raise West” or “Alexa, lower West” | Adjust by 10 percentage points, bounded at 0 and 100 |
| Alexa requests the current state | Read the reported position and connectivity on demand |

These are intended phrases for testing. The skill confirms a set point when
the provider accepts the request. A later state query reads `current_position`
from the provider. No whole-home scene is used for individual movement.
See the [staging checklist](docs/account-linking-next-steps.md#test-individual-controls)
before testing on real hardware.

## Shutter discovery

The [hosted discovery handler](src/shutters.ts) maps each `NXO` module explicitly identified
as `shutter` to an [exterior blind](https://developer.amazon.com/docs/alexaplus/device-apis/alexa-discovery).
It keeps the device name when possible, disambiguates duplicates with room names
and numbers, and derives an opaque ID from a [persistent seed](src/endpoint-identity.ts)
and the VELUX module ID. The gateway stays visible in the account review and
is used internally for scenes. Hosted discovery omits it.

**Upgrading from version 11** requires one discovery on the current link to
preserve the existing IDs before unlinking. After that, signing in again to
the same VELUX account and home preserves shutter and scene IDs. Each new
link still requires its own permissions for individual control and scenes.
The optional live check below compares shutter IDs across renewal and prints counts.
Unnamed shutters use the language of the hosted confirmation page. Existing
links without a stored language use English for these fallback labels.
The historical invitation code discovers gateways only.

## Native VELUX scenes

The [scene handler](src/scenes.ts) exposes two activation-only
[Alexa scenes](https://developer.amazon.com/docs/alexaplus/device-apis/alexa-scenecontroller).
Each activation sends one command to the gateway. No Alexa group is needed.
The [scene names](src/web/i18n.ts) stay the same in English and German
because the linking browser and the Echo can use different languages.

| Alexa scene | Gateway scenario | Effect |
| --- | --- | --- |
| Morgenlicht | `wake_up` | Raise all shutters and blinds |
| Abendruhe | `bedtime` | Lower all shutters and blinds and optionally close windows |

The gateway follows its current [VELUX scenario settings](https://info.velux.ch/de-ch/velux-active-support).
Review them before testing, especially the window option. **Linking and discovery
send no movement commands.** To enable scenes, check the optional box on the device
review page when linking. If you skipped it, relink to opt in. If you already
enabled scenes, run discovery again to refresh the names.

The scene checkbox appears only when the skill can identify the home and gateway
unambiguously. It also requires a home time zone, a roller shutter, and a configured
`provider.appVersion`.
Before each activation, the skill checks that the home and gateway still match
what you approved. Replacing the gateway requires fresh consent. See the
[scene setup checklist](docs/account-linking-next-steps.md#enable-and-test-the-native-scenes).

On December 18, 2026, offline inspection of the [verified Android release](#check-the-velux-active-android-release)
3.4.2.0 (791304200) traced the two dashboard actions through `ApplyScenarioAction`
to the gateway's `scenario` field. The request uses the
[community client's sync request format](https://github.com/Niek/ha-velux-active/blob/5c91f6db0b5097104e4b436f27f4f3ae320d0309/custom_components/velux_active/signing.py#L53-L71).

The skill sends `ActivationStarted` to Alexa when VELUX accepts the command.
It cannot confirm the final position of each shutter.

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
page**. On December 18, 2026, the tester confirmed successful first-time linking
in the Alexa app on staging. Discovery and renewal are separate checks.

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
cover duplicate submissions, outages, consent, preview, cancellation, and rediscovery
of shutters and scenes after a complete unlink and relink.
The [broker tests](test/auth.test.ts) check that concurrent requests share a refresh and
that a fresh broker can read rotated tokens from encrypted storage.

The [individual shutter tests](test/shutter-control.test.ts) exercise position queries,
single-motor commands, relative adjustments, simultaneous requests and retries.
They also check that permissions survive provider renewal and reject changes to
the reviewed motors or gateways.

The [scene tests](test/scenes.test.ts) cover eligibility and duplicate requests.
In a simulated upgrade from version 11 to 12, shutter and scene IDs stayed
stable through three complete unlink and relink cycles.

**Local read-only check on December 18, 2026.** The real VELUX test account
returned 11 roller shutters. All 11 resolved to a gateway and returned valid
positions through the new adapter. No movement requests were sent. This check
ran outside Alexa and did not verify physical positions.

**Local live movement on December 18, 2026.** A separate, explicitly authorized
test passed a single relative adjustment through the local directive handler
and real provider. VELUX accepted one request. The target changed first,
then the reported opening fell from 100% to 80%. The tester confirmed downward
movement. The gateway reported a locked home before the command. The request
addressed only the shutter and did not change the home mode.

**[Hosted staging on December 18, 2026](docs/account-linking-next-steps.md#2-staging-checks-on-december-18-2026).**
The tester confirmed first-time linking and discovery of all expected shutters.
After rediscovery on version 13, Alexa listed Morgenlicht and Abendruhe once
each. VELUX accepted the German voice command for **Morgenlicht**.
**Abendruhe still needs a live test.**

Version 14 and setup portal version 4 added separate permission for individual
control. Alexa discovered 11 controllable shutters and two scenes. The skill
answered live position queries, and the tester confirmed individual shutter
control by voice and in the Alexa app.

Separate staging checks rejected an invalid scene token and verified sign-in
page loading and cancellation for all three Alexa callback addresses in English
and German. These checks used no VELUX credentials or movement commands.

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
`provider.appVersion` applies to sign-in, token renewal and native scenes. The private invitation
skill keeps its own configuration.

The [staging checklist](docs/account-linking-next-steps.md) covers cancellation, first-time
linking, device discovery before and after token renewal, and unlinking in the Alexa app.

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

For a separate read-only position check, run `npm run test:live -- --positions`.
This signs in once, reads the inventory and requests one status snapshot per
home with shutters. It prints counts and sends no movement commands. It skips
the refresh and local linking exercise.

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

## License

The [MIT License](LICENSE) allows commercial use, modification, and redistribution.
Keep the copyright and permission notices in all copies or substantial portions
of the software. The copyright notice includes the link to this repository.
