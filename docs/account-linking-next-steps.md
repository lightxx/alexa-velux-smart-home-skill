# Test first-time account linking in the Alexa app

For staging, use **Velux Smart Home Skill** with ID ending in `aace532`.
It supports English (UK) and German (DE) and opens velux-staging.t-h.cc.
The [production skill](production-handoff.md) has the same name and opens
velux.t-h.cc. The previous invitation deployment has been retired.

## Enable and test the native scenes

1. In VELUX ACTIVE, review **Settings → Scenarios**. Both actions affect all
   shutters and blinds. Abendruhe can also close roof windows. Check the
   [VELUX settings](https://info.velux.ch/de-ch/velux-active-support) before activation.
2. If you already opted in to scenes, keep the link and run discovery again
   to refresh their names. Renaming a scene preserves its ID and permission.
   If Alexa keeps the old names, follow the [rediscovery steps below](#test-individual-shutters-with-an-existing-link).
   For a discovery-only link, disable and re-enable **Velux Smart Home Skill**,
   sign in, check the optional scene permission and confirm. Linking and
   discovery send no movement commands.
3. Check discovery for the individual shutters and the two scenes **Morgenlicht**
   and **Abendruhe**. The names are the same for English and German setup.
   The gateway appears only in the setup preview. You can also search the
   [Alexa developer console device list](https://developer.amazon.com/alexa/console/ask/devices/)
   by scene name without activating a scene.
4. With the devices in view and clear to move, try **„Alexa, aktiviere Morgenlicht“**
   or **„Alexa, aktiviere Abendruhe“**. In English, use **“Alexa, activate Morgenlicht”**
   or **“Alexa, activate Abendruhe”**. Compare the result with the VELUX app.
   For another phrase, assign a voice trigger to the scene
   in an [Alexa routine](https://digprjsurvey.amazon.com/csad/help/node/GJWYQVSUF3W9V7N9).

The hosted Lambda logs `scenesAvailable` and the number of scenes returned during
discovery. A scene requires one home with a timezone, one gateway, at least one
roller shutter and a configured provider app version. A different gateway
requires fresh consent. An accepted command means VELUX accepted the activation.
Only a physical check can confirm the final positions.

## Test individual controls

**Verified locally on December 18, 2026.** A locally generated
`Alexa.RangeController.AdjustRangeValue` with a delta of −20 reached the
real provider through the individual handler. A single write returned HTTP 200
and the tester confirmed the direction. The first status reads showed the
new target of 80% with the old position of 100%. A subsequent read returned
80% for both. The gateway reported `locked: true`, `busy: false` and
`calibrating: false` before movement. The handler left the home mode alone.
This exercise did not go through an Echo, the Alexa service or AWS.

1. **Check the provider first.** On macOS with the [local live test](../README.md#optional-live-check-on-macos)
   installed, run `npm run test:live -- --positions`. Enter test credentials
   only in the native dialog. Confirm the shutter count matches the number
   of readable positions. Stop if the account is ineligible or a read fails.
   The December 18, 2026 check found 11 shutters, 11 valid routes and 11
   positions. It sent zero movement requests.
2. **Verify the deployment.** Hosted Lambda version 14 and portal version 4
   introduced the separate shutter permission on staging. These changes use
   the existing table, routes and Alexa scope. A deployment alone grants no
   movement permissions.
3. **Use a test link.** In the Alexa app, open the development skill and
   link a test account. Leave a working home linked during unrelated tests.
   Compare the list to VELUX ACTIVE. Select the checkbox for individual
   movement and position queries. Leave scenes unchecked to test isolation.
   An existing discovery-only or scene-only link needs a deliberate relink
   for new permissions. Signing in to an already linked account in the portal
   keeps its original grant.
4. **Check discovery and position before moving anything.** Each reviewed
   roller shutter should appear once with a percentage control. The gateway,
   windows and interior blinds must have no individual controls. Check the
   position in Alexa against VELUX ACTIVE and the actual shutter. The scale
   runs from 0% open (closed) to 100% open. Stop on any mismatch.
5. **Only with permission and the shutter in view**, check that its travel
   path is clear and the local control is at hand. Use the name of one
   shutter, choose a small change from its current position and confirm
   that only that shutter moves. Wait for travel to finish before checking
   the position again. If a response is uncertain, check the device before
   repeating a command. To test a [stop scene](../README.md#stop-a-shutter-or-a-group),
   activate the individual scene during travel. Check that the motor stops
   short of the target and that its reported position settles. Only test
   the group on hardware if every included motor is approved for the test.
6. **Verify both locales.** For a shutter named West, try “Alexa, set West
   to 40 percent” or “Alexa, stelle West auf 40 Prozent” if that position
   is appropriate. Check open, close, raise and lower separately. Restore
   the starting position. Record only outcomes and counts. Check another
   state read after renewal and verify revocation on the test link.

The individual checkbox requires a unique route for every listed shutter.
Replacing a motor, changing a gateway assignment, adding or removing a
shutter, or changing the account or home invalidates the reviewed set.
Review the new inventory and grant fresh permission. Renaming and reordering
the same motors preserve permissions.

## Test individual shutters with an existing link

When upgrading to version 12, run discovery once **before unlinking**. The first
discovery records a stable naming seed for each VELUX home with shutters. It
preserves the IDs from the active link. If you have already unlinked, the next
discovery establishes the IDs that future links will reuse. An old gateway
tile may still need to be removed once in the Alexa app.

Ask **“Alexa, discover my devices”** or **“Alexa, suche nach Geräten”**.
[Alexa sends a new Discover request](https://developer.amazon.com/docs/alexaplus/smarthome/discovery)
with the current access token. Check **Devices** for each roller shutter.
The hosted Lambda logs a `hosted.discovery` entry with
counts of published gateways (zero), shutters, scenes and unclassified motors.
`controllable` counts shutters with a range controller. A successful state
query logs `hosted.directive ReportState StateReport` without naming the shutter
or recording its position.
`inventoryGateways` counts gateways found on the VELUX side. `homesReusingIds`
counts homes using a seed from an earlier link. Device names, IDs and credentials
stay out of that entry.

If the list stays stale, check the counts first. Zero shutters in a successful
response warrants checking the provider's device types. If the response includes
the shutters but the app omits them, [Amazon's testing guide](https://developer.amazon.com/docs/alexaplus/smarthome/debug-your-smart-home-addon)
recommends disabling and re-enabling the development skill after discovery code
changes. Relinking issues fresh credentials. Check that the shutters appear
only once and that scenes return only after opting in again.

## 1. Start from Alexa

Sign in to the Alexa app with the Amazon developer account. Under **Skills & Games →
Your Skills → Dev**, choose **Velux Smart Home Skill** and tap **Enable to Use**.
In Alexa+, open **Alexa+ Store → Browse Alexa Skills and Games** first.
[Amazon's testing guide](https://developer.amazon.com/docs/alexaplus/smarthome/debug-your-smart-home-addon)
describes the app flow. Alexa supplies the session parameters when it opens the
page. Opening the authorization URL directly returns an invalid request.

1. Start linking, then tap **Cancel** or **Abbrechen**. Confirm that Alexa leaves the account unlinked.
2. Restart and sign in with the real test account's VELUX credentials. No invitation or desktop helper should appear.
3. Compare the preview with the VELUX app. Check that **Link account** or **Konto verknüpfen** appears above the device list.
4. Confirm the link. Verify that Alexa reports success and discovers the expected roller shutters and any opted-in scenes.
5. After the provider access token expires, run discovery again. Verify renewal without a new sign-in.
6. Unlink the staging skill. Verify that the previous skill authorization no longer grants access.
   Record separately whether the provider authorization remains active.

Record pass or fail for each step in [issue #3](https://github.com/lightxx/alexa-velux-smart-home-skill/issues/3). Omit passwords, tokens, device names
and full callback URLs. Test movement separately using the checklist above.

## 2. Staging checks on December 18, 2026

The developer console showed the bilingual skill in development. Its default and
EU endpoints use the hosted Lambda in Ireland. The deployed bundle matched the
local build. The [stack](../scripts/hosted-stack.mjs) grants the new skill access
through `AdditionalSkillId` and preserves the earlier `SkillId` permission.
The deployment changed no DNS records or existing account links.

- The account linking configuration matched the staging client, including HTTP
  Basic, the `devices` scope and S256 PKCE. The three redirect addresses shown in
  the console matched the configured allowlist.
- Each address passed the English and German sign-in page and cancellation
  checks. The responses preserved state and returned no authorization code.
  The tests stopped at the redirect to Amazon.
- The token endpoint rejected a synthetic code. A direct discovery request
  with an invalid token returned `INVALID_AUTHORIZATION_CREDENTIAL`.
- Staging Lambda version 9 added individual shutters. The new bundle matched
  the deployed checksum. Both localized descriptions were updated without
  changing the Smart Home endpoints or account linking configuration.
- Version 10 added the two native scenes. The published and active checksums
  matched the tested bundle. The development skill retained its endpoints
  and both descriptions were updated. The six sign-in and cancel checks
  passed again. A synthetic scene directive with an invalid token returned
  `INVALID_AUTHORIZATION_CREDENTIAL` without a gateway command.

The automated checks used no VELUX account. In a separate Alexa app test on
December 18, the tester confirmed that first-time account linking succeeded.
Version 9 returned all expected roller shutters and zero unknown motors.
The tester confirmed the inventory. After relinking with permission on version 10,
discovery also returned both scenes. Alexa answered the German greeting itself.
No scene directive reached the skill during that attempt. Version 11 added VELUX
to the scene names. Comparing the two builds with the same simulated link
confirmed that all endpoint IDs remained stable. Staging discovery again
returned both scenes and all expected shutters.

Version 12 removed the gateway from hosted discovery. The active deployment
matched the local bundle. The six sign-in and cancellation checks passed, and
staging rejected a synthetic discovery request with an invalid token. Automated
tests compared the two bundles using simulated VELUX data.

Version 13 uses Morgenlicht and Abendruhe for both setup languages. Tests
compared the version 12 and 13 bundles with simulated English and German
links. All shutter and scene IDs stayed the same. The active staging code
matched the tested build. Both development descriptions were updated, all
six sign-in and cancellation checks passed, and discovery rejected an invalid
token.

After rediscovery on the existing link, Alexa listed each new scene once.
The tester confirmed that **„Alexa, aktiviere Morgenlicht“** worked. Staging
recorded one successful VELUX request. Abendruhe still needs a live test.

Version 14 added individual control and position reports. The active hosted
and portal bundles matched the tested builds. All six sign-in and cancellation
checks passed. Invalid credentials were rejected for discovery, state queries
and both range directives. A request above 100% returned `VALUE_OUT_OF_RANGE`.
The development skill's English and German descriptions changed while its
endpoints and account linking settings stayed the same.

In the live Alexa test, discovery returned 11 controllable shutters and two
scenes. The skill answered 13 `ReportState` requests and VELUX accepted a
`SetRangeValue` command. The tester confirmed individual control by voice and
in the app. The log records the operation and outcome, so it cannot establish
which app interaction triggered a particular status request.

## 3. Implementation and regression tests

| Work | Where to look | How to tell it works |
| --- | --- | --- |
| Collect credentials, consent, cancellation and expiry | [Consent](../src/consent.ts), [HTTP routes](../src/http.ts) and [page rendering](../src/pairing-page.ts) | The setup page takes the VELUX email, password and consent checkbox. Canceling creates no link. Expired or duplicate requests cannot restore one. |
| Exchange credentials and handle renewal | [Provider](../src/provider.ts), [ProviderTokens](../src/store.ts) and [broker](../src/broker.ts) | `signIn` returns an access token, refresh token and expiry; the password is discarded. A later request still works after renewal. |
| Reuse encrypted storage | [AWS storage](../src/aws.ts) | A new service instance can use the saved grant. Alexa receives separate skill tokens. |
| Reuse the device list | [Inventory](../src/inventory.ts) and [hosted endpoints](../src/shutters.ts) | The preview lists the test account's devices. Alexa discovers roller shutters and any enabled scenes. |

See the [deployment runbook](hosted-deployment.md) for the staging stack and
[authentication interface](authentication-interface.md) for the provider settings.
Run `npm run verify` and `npm run test:browser` from the repository root for
automated regression checks.
