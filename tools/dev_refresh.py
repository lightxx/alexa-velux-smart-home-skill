"""Private development Lambda. Accept only a refresh token from the linking service."""
import asyncio
import logging
from contextlib import asynccontextmanager

import aiohttp
from velux_active.api import OAuthTokens, VeluxActiveAuth

logging.disable(logging.CRITICAL)


class RefreshOnly:
    def __init__(self, http):
        self.http = http
        self.invalid = False

    @asynccontextmanager
    async def post(self, url, *, data, timeout):
        if url != "https://api.netatmo.com/oauth2/token" or data.get("grant_type") != "refresh_token":
            raise ValueError()
        async with self.http.post(url, data=data, timeout=aiohttp.ClientTimeout(total=5),
                                  allow_redirects=False) as response:
            result = await response.json(content_type=None)
            self.invalid = response.status in (400, 401) and result.get("error") == "invalid_grant"
            if response.status != 200 or not result.get("access_token"):
                raise ValueError()
            yield response


async def renew(old):
    async with aiohttp.ClientSession(trust_env=False, cookie_jar=aiohttp.DummyCookieJar()) as session:
        transport = RefreshOnly(session)
        auth = VeluxActiveAuth(transport, username="", password="", initial_tokens=OAuthTokens("", old, None))
        try:
            pair = await auth.async_refresh()
        except Exception:
            return {"error": "invalid_grant" if transport.invalid else "unavailable"}
        if not pair.expires_at:
            return {"error": "unavailable"}
        return {"access": pair.access_token, "refresh": pair.refresh_token or old, "expires": pair.expires_at}


def handler(event, context):
    if event == {"check": True}:
        return {"ready": True}
    try:
        if set(event) == {"refresh"} and isinstance(event["refresh"], str) and event["refresh"]:
            return asyncio.run(renew(event["refresh"]))
    except Exception:
        pass
    return {"error": "invalid_request"}
