"""Verify APKPure's latest VELUX ACTIVE release and check known OAuth literals offline."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import TypedDict
from zipfile import BadZipFile, ZipFile

from velux_active import api


LATEST = "https://d.apkpure.net/b/XAPK/com.velux.active?version=latest"
APKSIG = "https://dl.google.com/dl/android/maven2/com/android/tools/build/apksig/9.5.3/apksig-9.5.3.jar"
APKSIG_SHA256 = "7ae2e5980c77d853e3513074ee7c822bbdcdcde1668889d17faa7fe8bc8aa821"
ORIGINS = ("https://api.netatmo.com", "https://app.velux-active.com")
ROUTES = ("/oauth2/token", "/oauth2/authorize", "/oauth2/revoke")
MIB = 1024 * 1024


class CheckError(Exception):
    pass


class OAuthCheck(TypedDict):
    client_id: str | None
    client_secret: str | None
    oauth_urls: list[str]
    standalone_origins: list[str]
    standalone_paths: list[str]


def download(url: str, target: Path, limit: int) -> None:
    result = subprocess.run([
        "curl", "--disable", "--silent", "--fail", "--location", "--proto", "=https",
        "--max-filesize", str(limit), "--max-time", "180", "--output", str(target),
        "--write-out", "%{response_code}", url,
    ], capture_output=True, text=True)
    if result.returncode or result.stdout != "200":
        raise CheckError(f"Could not download {target.name} (curl {result.returncode}, HTTP {result.stdout})")


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verified_release(folder: Path, apk: Path) -> dict[str, str | int | bool]:
    jar = folder / "apksig.jar"
    download(APKSIG, jar, 4 * MIB)
    if sha256(jar) != APKSIG_SHA256:
        raise CheckError("Google apksig checksum mismatch")
    bundle = folder / "release.xapk"
    download(LATEST, bundle, 160 * MIB)
    with ZipFile(bundle) as archive:
        base = "com.velux.active.apk"
        if archive.namelist().count(base) != 1 or archive.getinfo(base).file_size > 128 * MIB:
            raise CheckError("Expected one VELUX ACTIVE base APK within the size limit")
        apk.write_bytes(archive.read(base))

    verifier = Path(__file__).with_name("VerifyVeluxApk.java").resolve()
    result = subprocess.run(
        ["java", "-Xmx384m", "--class-path", str(jar), str(verifier), str(apk)],
        capture_output=True, text=True, timeout=60, cwd=folder,
    )
    if result.returncode:
        raise CheckError("APK verification failed. Check the JDK, signer, Play stamp and package.")
    version, code, timestamp = result.stdout.splitlines()
    if int(code) < 791304200:
        raise CheckError("Mirror returned a version older than 3.4.2.0")
    return {
        "source": "APKPure latest", "package": "com.velux.active",
        "version": version, "version_code": int(code), "base_apk_sha256": sha256(apk),
        "netatmo_signature_verified": True, "play_stamp_utc": timestamp,
    }


def contains(data: bytes, value: str) -> bool:
    # Exact short ASCII string in DEX, including its length and terminator.
    encoded = value.encode("ascii")
    if not 0 < len(encoded) < 128:
        raise CheckError("Unsupported reference literal")
    return bytes([len(encoded)]) + encoded + b"\0" in data


def compare(apk: Path) -> OAuthCheck:
    # Check only existing reference values. No APK-supplied strings enter the report.
    id_match = secret_match = False
    urls: set[str] = set()
    origins: set[str] = set()
    paths: set[str] = set()
    with ZipFile(apk) as archive:
        dex = [entry for entry in archive.infolist() if entry.filename.endswith(".dex")]
        if not dex or sum(entry.file_size for entry in dex) > 256 * MIB:
            raise CheckError("Missing or oversized app bytecode")
        for entry in dex:
            data = archive.read(entry)
            id_match |= contains(data, api.DEFAULT_CLIENT_ID)
            secret_match |= contains(data, api.DEFAULT_CLIENT_SECRET)
            for origin in ORIGINS:
                if contains(data, origin) or contains(data, origin + "/"):
                    origins.add(origin)
                for route in ROUTES:
                    if contains(data, origin + route):
                        urls.add(origin + route)
            for route in ROUTES:
                if contains(data, route) or contains(data, route.lstrip("/")):
                    paths.add(route)
    return {
        "client_id": api.DEFAULT_CLIENT_ID if id_match else None,
        "client_secret": api.DEFAULT_CLIENT_SECRET if secret_match else None,
        "oauth_urls": sorted(urls),
        "standalone_origins": sorted(origins),
        "standalone_paths": sorted(paths),
    }


def main() -> int:
    try:
        with tempfile.TemporaryDirectory(prefix="velux-check-") as directory:
            folder = Path(directory)
            apk = folder / "base.apk"
            release = verified_release(folder, apk)
            comparison = compare(apk)
    except CheckError as error:
        print(error, file=sys.stderr)
        return 2
    except (OSError, ValueError, BadZipFile, subprocess.TimeoutExpired) as error:
        print(f"Check failed ({type(error).__name__}). Check curl, the archive and JDK.", file=sys.stderr)
        return 2
    print(json.dumps({**release, **comparison}, indent=2))
    return 0 if comparison["client_id"] and comparison["client_secret"] else 1


if __name__ == "__main__":
    sys.exit(main())
