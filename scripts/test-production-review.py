"""Exercise the synthetic home through production HTTPS and Alexa v3 events.
Requires the velux AWS profile. No Alexa user, VELUX account or physical device.
"""
import base64
import hashlib
import http.client
import json
import re
import secrets
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

HOST = "velux.t-h.cc"
ORIGIN = "https://" + HOST
FUNCTION = "velux-production"
USER = "alexa-review@shutters.example"
MOTORS = ["West", "East", "South"]
SCENES = ["Morgenlicht", "Abendruhe"]


def check(ok, label):
    if not ok:
        raise RuntimeError(label)


def aws(*args, body=None):
    with tempfile.TemporaryFile(mode="w+") as stream:
        if body is not None:
            json.dump(body, stream)
            stream.seek(0)
        res = subprocess.run(["aws", "--profile", "velux", "--region", "eu-west-1", "--output", "json",
                              "--no-cli-pager", *args], stdin=stream, capture_output=True, timeout=40)
    check(res.returncode == 0, "AWS call failed: " + args[1])
    return json.loads(res.stdout)


def secret(name):
    return json.loads(aws("secretsmanager", "get-secret-value", "--secret-id", name)["SecretString"])


def digest(value):
    return base64.urlsafe_b64encode(hashlib.sha256(value.encode()).digest()).decode().rstrip("=")


def request(path, lang="en", data=None, cookie="", basic="", status=200):
    check(path.startswith("/") and not path.startswith("//"), "unexpected request path")
    headers = {"Accept-Language": lang, "Origin": ORIGIN}
    if cookie:
        headers["Cookie"] = cookie
    if data is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    if basic:
        headers["Authorization"] = basic
    connection = http.client.HTTPSConnection(HOST, timeout=18)
    try:
        connection.request("POST" if data is not None else "GET", path,
                           urlencode(data) if data is not None else None, headers)
        res = connection.getresponse()
        text = res.read().decode()
        check(res.status == status, "unexpected HTTP " + str(res.status) + " on " + path.partition("?")[0])
        check(res.getheader("cache-control") == "no-store", "unexpected cache policy")
        return text, res.getheader("set-cookie", "").split(";")[0], res.getheader("location", "")
    finally:
        connection.close()


def field(html, key):
    match = re.search('name="' + key + '"[^>]*value="([a-zA-Z0-9_-]+)"', html)
    check(match, "missing " + key)
    return match.group(1)


def invoke(token, name="Discover", endpoint=None, payload=None, message=None):
    scope = dict(type="BearerToken", token=token)
    header = dict(name=name, messageId=message or str(uuid.uuid4()), payloadVersion="3")
    directive = dict(header=header, payload=payload or {})
    if name == "Discover":
        header["namespace"] = "Alexa.Discovery"
        directive["payload"]["scope"] = scope
    else:
        directive["endpoint"] = dict(endpointId=endpoint, scope=scope)
        header["correlationToken"] = str(uuid.uuid4())
        if name == "Activate":
            header["namespace"] = "Alexa.SceneController"
        elif name == "ReportState":
            header["namespace"] = "Alexa"
        else:
            header.update(namespace="Alexa.RangeController", instance="Blind.Lift")
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp, "response")
        result = aws("lambda", "invoke", "--function-name", FUNCTION, "--payload", "fileb:///dev/stdin",
                     str(path), body={"directive": directive})
        check(not result.get("FunctionError"), "invocation failed")
        reply = json.loads(path.read_bytes())
    event = reply["event"]
    check(event["header"].get("correlationToken") == header.get("correlationToken"), "correlation")
    if event["header"]["name"] == "ErrorResponse":
        return event["payload"]["type"]
    if name == "Discover":
        return event["payload"]["endpoints"]
    check(event["endpoint"]["endpointId"] == endpoint, "endpoint mismatch")
    if name == "Activate":
        check(event["header"]["name"] == "ActivationStarted", "scene acknowledgement")
        return event["payload"]["timestamp"]
    properties = reply["context"]["properties"]
    check(properties[1]["value"]["value"] == "OK", "endpoint health")
    return properties[0]["value"]


def run():
    env = aws("lambda", "get-function-configuration", "--function-name", FUNCTION)["Environment"]["Variables"]
    cfg = secret(env["LINKING_SECRET_ARN"])
    user = secret(FUNCTION + "/certification-simulator")
    check(user["username"] == USER and digest(user["password"]) == cfg.get("reviewDigest"), "wrong simulator")
    alexa = cfg["alexa"]
    check(alexa["origin"] == ORIGIN and alexa["clientId"] == "velux-production-alexa", "wrong deployment")
    auth = "Basic " + base64.b64encode((alexa["clientId"] + ":" + alexa["clientSecret"]).encode()).decode()

    def token(data, status=200):
        return json.loads(request("/oauth/token", data=data, basic=auth, status=status)[0])

    def login(lang, controls, scenes, portal=False, redirect=0):
        callback = alexa["redirects"][redirect]
        state, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        query = urlencode(dict(client_id=alexa["clientId"], redirect_uri=callback, response_type="code",
                               scope="devices", state=state, code_challenge_method="S256", code_challenge=digest(verifier)))
        base = "/portal" if portal else "/oauth"
        html, cookie, _ = request("/portal/start" if portal else "/oauth/authorize?" + query, lang)
        check(cookie and 'name="password"' in html, "sign-in page")
        fields = dict(state=field(html, "state"), notice=field(html, "notice"), email=USER)
        if portal:
            bad = request(base + "/authorize", lang, dict(fields, password="invalid"), cookie)[0]
            check('role="alert"' in bad and 'name="password"' in bad, "invalid password")
        _, _, location = request(base + "/authorize", lang, dict(fields, password=user["password"]), cookie, status=303)
        check(location.startswith(base + "/consent?"), "review redirect")
        html = request(location, lang, cookie=cookie)[0]
        check(all(value in html for value in [*MOTORS, "Simulation", "Morgenlicht", "Abendruhe"]), "simulated inventory")
        check(("Alle Geräte sind virtuell" if lang.startswith("de") else "These devices are virtual") in html,
              "Missing simulation disclosure. Refusing to send directives.")
        form = dict(state=field(html, "state"), action="confirm", proof=field(html, "proof"))
        if controls:
            form["shutters"] = field(html, "shutters")
        if scenes:
            form["scenes"] = field(html, "scenes")
        _, _, redirect_url = request(base + "/consent", lang, form, cookie, status=303)
        parsed = urlsplit(redirect_url)
        result = parse_qs(parsed.query)
        if portal:
            check(parsed.hostname == "www.amazon.com" and result["redirect_uri"] == [ORIGIN + "/portal/amazon"],
                  "website handoff")
            cancel = "/portal/amazon?" + urlencode(dict(state=result["state"][0], error="access_denied"))
            check(request(cancel, lang, cookie=cookie, status=303)[2] == "/portal/cancelled", "website cancellation")
            return
        check(redirect_url.partition("?")[0] == callback and result["state"] == [state], "Alexa return")
        body = dict(grant_type="authorization_code", code=result["code"][0], redirect_uri=callback, code_verifier=verifier)
        grant = token(body)
        check(token(body, 400)["error"] == "invalid_grant", "single use")
        return grant

    for lang in ["en-GB", "de-AT"]:
        login(lang, True, True, portal=True)
        print(lang, "portal verified through Amazon handoff and simulated cancellation", flush=True)

    known = {}
    for i, (lang, controls, scenes) in enumerate([("en-GB", True, True), ("de-DE", False, False),
                                               ("fr-FR", False, True), ("it-IT", True, False),
                                               ("es-ES", True, True), ("nl-NL", True, True)]):
        grant = login(lang, controls, scenes, redirect=i % 3)
        access, refresh = grant["access_token"], grant["refresh_token"]
        renewal = dict(grant_type="refresh_token", refresh_token=refresh)
        try:
            endpoints = invoke(access)
            stops = ["Stop " + name for name in MOTORS] + ["Stop shutters"] if controls else []
            expected = MOTORS + (SCENES if scenes else []) + stops
            check(isinstance(endpoints, list) and len(endpoints) == len(expected), "discovery count")
            ids = {e["friendlyName"]: e["endpointId"] for e in endpoints}
            check(set(ids) == set(expected), "unexpected endpoint")
            check(all(known.get(k, v) == v for k, v in ids.items()), "identifier change")
            known.update(ids)
            check(sum(any(c["interface"] == "Alexa.RangeController" for c in e["capabilities"])
                      for e in endpoints) == (3 if controls else 0), "permission advertisement")

            def positions():
                return [invoke(access, "ReportState", ids[k]) for k in MOTORS]

            if controls:
                check(positions() == [20, 50, 80], "fresh virtual home")
                check(invoke(access, "SetRangeValue", ids["West"], dict(rangeValue=40)) == 40, "absolute")
                message = str(uuid.uuid4())
                for _ in range(2):
                    check(invoke(access, "AdjustRangeValue", ids["West"],
                                 dict(rangeValueDelta=10, rangeValueDeltaDefault=False), message) == 50, "relative retry")
                check(invoke(access, "SetRangeValue", ids["West"], dict(rangeValue=101)) == "VALUE_OUT_OF_RANGE", "range")
                check(positions() == [50, 50, 80], "motor isolation")
                for name in ["Stop West", "Stop shutters"]:
                    message = str(uuid.uuid4())
                    stamp = invoke(access, "Activate", ids[name], message=message)
                    check(stamp.endswith("Z") and "T" in stamp, "stop acknowledgement")
                    check(invoke(access, "Activate", ids[name], message=message) == stamp, "stop retry")
                check(positions() == [50, 50, 80], "stop holds stationary virtual motors")
                if i == 0:
                    for target, delta, expected in [(0, -10, 0), (100, 10, 100), (60, -10, 50)]:
                        check(invoke(access, "SetRangeValue", ids["West"], dict(rangeValue=target)) == target,
                              "open / close / set")
                        check(invoke(access, "AdjustRangeValue", ids["West"],
                                     dict(rangeValueDelta=delta, rangeValueDeltaDefault=False)) == expected, "bounds")
                        check(positions() == [expected, 50, 80], "independent position query")
                    check(invoke(access, "SetRangeValue", "shutter-" + secrets.token_urlsafe(32),
                                 dict(rangeValue=10)) == "NO_SUCH_ENDPOINT", "unknown shutter denied")
            else:
                check(invoke(access, "Activate", known["Stop shutters"]) == "NO_SUCH_ENDPOINT", "stop denied")
                check(invoke(access, "ReportState", ids["West"]) == "NO_SUCH_ENDPOINT", "state denied")
                check(invoke(access, "SetRangeValue", ids["West"], dict(rangeValue=40)) == "NO_SUCH_ENDPOINT", "move denied")
            if scenes:
                for scene, value in zip(SCENES, [100, 0]):
                    message = str(uuid.uuid4())
                    stamp = invoke(access, "Activate", ids[scene], message=message)
                    check("T" in stamp and stamp.endswith("Z"), "scene failed")
                    check(invoke(access, "Activate", ids[scene], message=message) == stamp, "scene retry")
                    if controls:
                        check(positions() == [value] * 3, "whole-home change")
            else:
                check(invoke(access, "Activate", known["Morgenlicht"]) == "NO_SUCH_ENDPOINT", "scene denied")
            access = token(renewal)["access_token"]
            check(invoke(access) == endpoints, "renewal discovery")
            if controls:
                check(positions()[0] == (0 if scenes else 50), "renewal state")
        finally:
            request("/oauth/revoke", data={"token": refresh}, basic=auth)
        check(invoke(access) == "INVALID_AUTHORIZATION_CREDENTIAL", "post-revocation access")
        check(token(renewal, 400)["error"] == "invalid_grant", "post-revocation renewal")
        print(lang, "passed. Individual", controls, "scenes", scenes, "renewal and revocation OK", flush=True)
        time.sleep(0.5)


if __name__ == "__main__":
    run()
