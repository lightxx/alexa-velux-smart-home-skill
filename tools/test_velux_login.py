"""Offline tests using the real client and a fake HTTP transport."""

from contextlib import asynccontextmanager
import json
import unittest

from check_velux_login import HOMES_URL, LOGIN_URL, LoginOnly, check


class Response:
    def __init__(self, status, payload):
        self.status = status
        self.ok = status < 400
        self.payload = payload

    async def json(self, content_type=None):
        return self.payload

    async def text(self):
        return json.dumps(self.payload)


class HTTP:
    def __init__(self, *responses):
        self.responses = iter(responses)
        self.calls = []

    @asynccontextmanager
    async def post(self, url, **kwargs):
        self.calls.append((url, kwargs))
        yield next(self.responses)


def success():
    return Response(200, {
        "access_token": "private-access", "token_type": "Bearer",
        "refresh_token": "private-refresh", "expires_in": 3600,
    })


class LoginTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.report = {"bearer_verified": False, "access_token_received": False}

    async def run_check(self, http):
        await check(http, "private-email", "private-password", self.report)

    async def asyncTearDown(self):
        self.assertNotIn("private-", json.dumps(self.report))

    async def test_success(self):
        home = {"id": "private-home", "modules": [{"type": "NXG"}, {"type": "NXO"}]}
        http = HTTP(success(), Response(200, {"body": {"homes": [home]}}))
        await self.run_check(http)
        self.assertEqual([url for url, _ in http.calls], [LOGIN_URL, HOMES_URL])
        self.assertTrue(all(call["allow_redirects"] is False for _, call in http.calls))
        self.assertEqual(http.calls[1][1]["headers"], {"Authorization": "Bearer private-access"})
        self.assertTrue(self.report["bearer_verified"])
        self.assertEqual(self.report["velux_gateways"], 1)

    async def test_rejected_login_not_retried(self):
        http = HTTP(Response(401, {"error": "invalid_grant", "message": "private-email"}))
        with self.assertRaises(ValueError):
            await self.run_check(http)
        self.assertEqual(self.report["oauth_error"], "invalid_grant")
        self.assertEqual(len(http.calls), 1)

    async def test_invalid_token_or_redirect(self):
        for reply in [Response(302, {}), Response(200, {"access_token": None}),
                      Response(200, {"access_token": "private-access", "token_type": "MAC"})]:
            http = HTTP(reply)
            with self.assertRaises(ValueError):
                await self.run_check(http)
            self.assertEqual(len(http.calls), 1)
            self.assertFalse(self.report["access_token_received"])

    async def test_issued_but_unverified(self):
        for reply in [Response(403, {}), Response(200, {"body": {"errors": ["private-id"], "homes": []}})]:
            await self.run_check(HTTP(success(), reply))
            self.assertTrue(self.report["access_token_received"])
            self.assertFalse(self.report["bearer_verified"])

    async def test_unexpected_host_blocked(self):
        http = HTTP()
        with self.assertRaises(ValueError):
            async with LoginOnly(http, self.report).post("https://example.org", data={}, timeout=1):
                self.fail("unexpected destination")
        self.assertFalse(http.calls)
