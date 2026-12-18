"""Offline tests for the VELUX release check, with synthetic reference values."""

import contextlib
import io
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import check_velux_apk as check


def literal(value: str) -> bytes:
    return bytes([len(value)]) + value.encode("ascii") + b"\0"


class ReleaseTest(unittest.TestCase):
    def run_report(self, *parts: bytes) -> tuple[int, dict[str, object]]:
        def fake_release(folder: Path, apk: Path) -> dict[str, str]:
            with ZipFile(apk, "w") as archive:
                for index, content in enumerate(parts, 1):
                    archive.writestr(f"classes{index}.dex", content)
            return {"version": "test"}

        with (
            patch.object(check, "verified_release", fake_release),
            patch.object(check.api, "DEFAULT_CLIENT_ID", "public-id"),
            patch.object(check.api, "DEFAULT_CLIENT_SECRET", "test-secret"),
            contextlib.redirect_stdout(io.StringIO()) as out,
            contextlib.redirect_stderr(io.StringIO()) as err,
        ):
            status = check.main()
        self.assertNotIn("secret-value", out.getvalue() + err.getvalue())
        # self.assertNotIn("test-secret", out.getvalue() + err.getvalue())
        return status, json.loads(out.getvalue())

    def test_match_across_files_and_no_url_inference(self) -> None:
        status, report = self.run_report(
            literal("public-id") + literal("https://api.netatmo.com/"),
            literal("test-secret") + literal("oauth2/token") + literal("/oauth2/revoke"),
        )
        self.assertEqual(status, 0)
        self.assertEqual(report["client_id"], "public-id")
        self.assertTrue(report["client_secret"], "test-secret")
        self.assertEqual(report["standalone_paths"], ["/oauth2/revoke", "/oauth2/token"])
        self.assertEqual(report["standalone_origins"], ["https://api.netatmo.com"])
        self.assertEqual(report["oauth_urls"], [])

    def test_missing_secret_and_url_with_query(self) -> None:
        endpoint = "https://api.netatmo.com/oauth2/authorize"
        status, report = self.run_report(
            literal("public-id") + literal("test-secret-value") + literal(endpoint)
            + literal("https://api.netatmo.com/oauth2/token?value=secret-value")
        )
        self.assertEqual(status, 1)
        self.assertFalse(report["client_secret"])
        self.assertEqual(report["oauth_urls"], [endpoint])

    def test_id_substring_is_not_a_match(self) -> None:
        status, report = self.run_report(literal("other-public-id") + literal("test-secret"))
        self.assertEqual(status, 1)
        self.assertIsNone(report["client_id"])

    def test_stop_before_scan_on_verifier_failure(self) -> None:
        def download(url: str, path: Path, limit: int) -> None:
            if url == check.LATEST:
                with ZipFile(path, "w") as archive:
                    archive.writestr("com.velux.active.apk", b"invalid")

        with (
            patch.object(check, "download", download),
            patch.object(check, "sha256", return_value=check.APKSIG_SHA256),
            patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 1)),
            patch.object(check, "compare") as scan,
            contextlib.redirect_stdout(io.StringIO()) as out,
            contextlib.redirect_stderr(io.StringIO()) as err,
        ):
            self.assertEqual(check.main(), 2)
        scan.assert_not_called()
        self.assertEqual(out.getvalue(), "")
        self.assertIn("verification failed", err.getvalue())

    def test_stop_before_java_on_verifier_checksum_mismatch(self) -> None:
        with (
            patch.object(check, "download"),
            patch.object(check, "sha256", return_value="wrong"),
            patch.object(subprocess, "run") as java,
            contextlib.redirect_stderr(io.StringIO()) as err,
        ):
            self.assertEqual(check.main(), 2)
        java.assert_not_called()
        self.assertIn("checksum mismatch", err.getvalue())
