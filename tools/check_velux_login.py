"""Verify one VELUX sign-in and a read-only bearer request. Never save tokens."""

import asyncio
from contextlib import asynccontextmanager
import json
import logging
import subprocess
import sys
import time

import aiohttp
from velux_active.api import VeluxActiveAuth


LOGIN_URL = "https://api.netatmo.com/oauth2/token"
HOMES_URL = "https://api.netatmo.com/api/homesdata"
PROMPT = """
const app = Application.currentApplication()
app.includeStandardAdditions = true
const title = 'VELUX ACTIVE • Local login test'
function ask(message, secret) {
    const reply = app.displayDialog(message, {
        withTitle: title, defaultAnswer: '', hiddenAnswer: secret,
        buttons: ['Cancel', secret ? 'Sign in' : 'Next'],
        defaultButton: 2, cancelButton: 1, givingUpAfter: 240
    })
    if (reply.gaveUp || !reply.textReturned) throw new Error('Cancelled')
    return reply.textReturned
}
const email = ask('VELUX account email\\n\\nOne sign-in at api.netatmo.com and a read-only home check. No device commands or saved credentials.', false)
const password = ask('VELUX account password\\n\\nSent over HTTPS to api.netatmo.com. This local test will discard the tokens.', true)
JSON.stringify([email, password])
"""


def prompt(message=PROMPT):
    # Keep both answers inside a private pipe, off the shell command line.
    result = subprocess.run(
        ["/usr/bin/osascript", "-l", "JavaScript", "-e", message],
        capture_output=True, timeout=500,
    )
    if result.returncode:
        raise SystemExit("Mac sign-in canceled or unavailable. No request sent.")
    email, password = json.loads(result.stdout)
    if not email.strip() or not password:
        raise SystemExit("Empty login. No request sent.")
    return email.strip(), password


class LoginOnly:
    """Constrain the upstream client to a single direct login POST."""

    def __init__(self, http, report):
        self.http = http
        self.report = report
        self.used = False

    @asynccontextmanager
    async def post(self, url, *, data, timeout):
        if self.used or url != LOGIN_URL:
            raise ValueError("Unexpected login destination or retry")
        self.used = True
        async with self.http.post(url, data=data, timeout=timeout, allow_redirects=False) as response:
            self.report["login_http"] = response.status
            raw = await response.json(content_type=None)
            if not isinstance(raw, dict):
                raise ValueError("Invalid response")
            error = raw.get("error")
            if error in ("invalid_grant", "invalid_client", "invalid_request", "invalid_scope",
                         "unauthorized_client", "unsupported_grant_type", "temporarily_unavailable"):
                self.report["oauth_error"] = error
            if not 200 <= response.status < 300 or error is not None:
                raise ValueError("Login rejected")
            if not isinstance(raw.get("access_token"), str) or not raw["access_token"].strip():
                raise ValueError("Missing access token")
            if "token_type" in raw and str(raw["token_type"]).lower() != "bearer":
                raise ValueError("Unsupported token type")
            yield response


async def check(http, email, password, report):
    client = VeluxActiveAuth(LoginOnly(http, report), username=email, password=password)
    tokens = await client.async_login()
    report["access_token_received"] = True
    report["refresh_token_received"] = bool(tokens.refresh_token)
    if tokens.expires_at is not None:
        report["expires_in_seconds"] = tokens.expires_at - int(time.time())
    async with http.post(
        HOMES_URL, data={}, headers={"Authorization": f"Bearer {tokens.access_token}"},
        allow_redirects=False,
    ) as response:
        report["homes_http"] = response.status
        if not 200 <= response.status < 300:
            return
        payload = await response.json(content_type=None)
        body = payload.get("body") or {}
        homes = body.get("homes")
        if payload.get("error") or body.get("errors") or not isinstance(homes, list):
            return
        report["bearer_verified"] = True
        report["homes"] = len(homes)
        report["velux_gateways"] = sum(
            module.get("type") == "NXG"
            for home in homes for module in home.get("modules", [])
        )


async def main():
    logging.disable(logging.CRITICAL)
    email, password = prompt()
    report = {"access_token_received": False, "bearer_verified": False}
    try:
        async with aiohttp.ClientSession(
            trust_env=False, cookie_jar=aiohttp.DummyCookieJar(),
            timeout=aiohttp.ClientTimeout(total=20),
        ) as http:
            await check(http, email, password, report)
    except (TimeoutError, aiohttp.ClientError):
        report["failure"] = "transport or timeout"
    except Exception:
        # Upstream exceptions may contain credentials or server-provided text.
        report["failure"] = "rejected or unexpected response"
    print(json.dumps(report, sort_keys=True))
    return 0 if report["bearer_verified"] else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
