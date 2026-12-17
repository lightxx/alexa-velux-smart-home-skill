"""Check the development Lambda contract with a fake provider. No network calls."""
import unittest
from unittest.mock import patch

import dev_refresh


class Response:
    def __init__(self, status, payload):
        self.status = status
        self.ok = 200 <= status < 300
        self.payload = payload

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def json(self, content_type=None):
        return self.payload

    async def text(self):
        import json
        return json.dumps(self.payload)


class RefreshTest(unittest.TestCase):
    def run_refresh(self, status, payload):
        reply = Response(status, payload)

        def post(url, *, data, timeout, allow_redirects):
            self.assertEqual(url, "https://api.netatmo.com/oauth2/token")
            self.assertFalse(allow_redirects)
            self.assertEqual(data["grant_type"], "refresh_token")
            self.assertEqual(data["refresh_token"], "previous")
            self.assertNotIn("password", data)
            self.assertNotIn("username", data)
            return reply

        with patch.object(dev_refresh.aiohttp.ClientSession, "post", side_effect=post) as call:
            result = dev_refresh.handler({"refresh": "previous"}, None)
            self.assertEqual(call.call_count, 1)
        return result

    def test_refuses_password_or_unknown_fields(self):
        with patch.object(dev_refresh.aiohttp.ClientSession, "post") as call:
            for request in [{"password": "forbidden"}, {"refresh": "previous", "url": "bad"}, {}]:
                self.assertEqual(dev_refresh.handler(request, None), {"error": "invalid_request"})
            self.assertFalse(call.called)

    def test_keeps_previous_or_uses_rotated_refresh_token(self):
        for replacement in [None, "rotated"]:
            reply = {"access_token": "new", "expires_in": 10800}
            if replacement:
                reply["refresh_token"] = replacement
            result = self.run_refresh(200, reply)
            self.assertEqual(result["refresh"], replacement or "previous")
            self.assertEqual(result["access"], "new")
            self.assertGreater(result["expires"], 0)

    def test_failure_does_not_echo_provider_errors(self):
        for status, expected in [(400, "invalid_grant"), (503, "unavailable"), (307, "unavailable")]:
            result = self.run_refresh(status, {"error": "invalid_grant", "message": "sensitive"})
            self.assertEqual(result, {"error": expected})
