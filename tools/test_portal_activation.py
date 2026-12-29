"""Check post-activation reads without touching AWS or Amazon."""
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import call, patch


script = Path(__file__).resolve().parents[1] / "scripts" / "activate-production-portal.py"
spec = importlib.util.spec_from_file_location("portal_activation", script)
portal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(portal)


def function(stage, digest="release", **changes):
    env = dict(PORTAL_STAGE=stage, PORTAL_SECRET_ARN="portal", STAGE="production")
    return {"CodeSha256": digest, "Environment": {"Variables": {**env, **changes}}}


class PortalActivationTest(unittest.TestCase):
    def setUp(self):
        self.aws = self.enterContext(patch.object(portal, "aws"))
        self.sleep = self.enterContext(patch.object(portal.time, "sleep"))
        self.original = {"stage": "development", "clientSecret": "test-only"}

    def secret(self, stage, **changes):
        return {"SecretString": json.dumps({**self.original, "stage": stage, **changes})}

    def verify(self):
        portal.verify_activation(function("development"), self.original)

    def test_delayed_reads_never_repeat_writes(self):
        self.aws.side_effect = [
            function("development"), self.secret("development"),
            function("live"), self.secret("development"),
            function("live"), self.secret("live"),
        ]
        self.verify()
        self.assertEqual(self.sleep.call_args_list, [call(1), call(2)])
        self.assertEqual(self.aws.call_args_list, [
            call("lambda", "get-function-configuration", "--function-name", portal.STACK),
            call("secretsmanager", "get-secret-value", "--secret-id", "portal"),
        ] * 3)

    def test_unrelated_changes_fail_immediately_without_printing_values(self):
        for replies, message in [
            ([function("live", digest="other")], "code changed"),
            ([function("live", STAGE="staging")], "environment changed"),
            ([function("live"), self.secret("live", clientSecret="private")], "secret changed"),
        ]:
            with self.subTest(message=message):
                self.aws.side_effect = replies
                with self.assertRaisesRegex(SystemExit, message) as error:
                    self.verify()
                self.assertNotIn("private", str(error.exception))
                self.sleep.assert_not_called()

    def test_timeout_identifies_the_stale_component(self):
        for env, secret, message in [
            ("development", "live", "Lambda PORTAL_STAGE"),
            ("live", "development", "portal secret stage"),
            ("development", "development", "Lambda PORTAL_STAGE and portal secret stage"),
        ]:
            with self.subTest(message=message):
                self.aws.side_effect = [function(env), self.secret(secret)] * 5
                with self.assertRaisesRegex(SystemExit, message + r"\. Recheck without --apply"):
                    self.verify()
