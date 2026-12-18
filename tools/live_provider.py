"""Private child of the local test runner. No network listener or token output on stdout."""
import asyncio
import json
import logging
import os
from pathlib import Path
import runpy
import sys

import aiohttp
from velux_active.api import OAuthTokens, VeluxActiveAuth

login = runpy.run_path(str(Path(__file__).with_name("check_velux_login.py")))
message = login["PROMPT"].replace("One sign-in at api.netatmo.com and a read-only home check.",
                                  "One sign-in and one refresh at api.netatmo.com. Read-only discovery before and after refresh.")


async def main():
    logging.disable(logging.CRITICAL)
    report = {}
    # Only the parent test process receives the temporary pair over an inherited pipe.
    with os.fdopen(3, "wb") as channel:
        try:
            async with aiohttp.ClientSession(trust_env=False, cookie_jar=aiohttp.DummyCookieJar()) as http:
                client = login["LoginOnly"](http, report)
                if sys.argv[1:] in (["login"], ["positions"]):
                    prompt = message if sys.argv[1] == "login" else login["PROMPT"].replace(
                        "a read-only home check", "read-only home and shutter position checks")
                    email, password = login["prompt"](prompt)
                    auth = VeluxActiveAuth(client, username=email, password=password)
                    tokens = await auth.async_login()
                elif sys.argv[1:] == ["refresh"]:
                    refresh = json.load(sys.stdin)["refresh"]
                    auth = VeluxActiveAuth(client, username="", password="",
                                           initial_tokens=OAuthTokens("", refresh, None))
                    tokens = await auth.async_refresh()
                else:
                    return 2
                if not tokens.expires_at:
                    return 1
                channel.write(json.dumps(dict(access=tokens.access_token, refresh=tokens.refresh_token,
                                              expires=tokens.expires_at, status=report["login_http"])).encode())
        except (Exception, SystemExit):
            channel.write(json.dumps(dict(status=report.get("login_http"), error=report.get("oauth_error"))).encode())
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
