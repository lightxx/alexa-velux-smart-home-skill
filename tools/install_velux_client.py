"""Install the standalone API modules of ha-velux-active v0.1.45 into a venv."""

import hashlib
import io
from pathlib import Path
import sys
import sysconfig
import tarfile
from urllib.request import urlopen

REV = "5c91f6db0b5097104e4b436f27f4f3ae320d0309"
SHA256 = "136101e50a4da4c22606a78c053066f1877dc1879f7f899c710b6bf9c9f14b84"
URL = f"https://codeload.github.com/Niek/ha-velux-active/tar.gz/{REV}"


def main() -> None:
    if sys.prefix == sys.base_prefix:
        raise SystemExit("Run in a virtual environment.")
    with urlopen(URL, timeout=30) as response:
        data = response.read(2_000_000)
    if hashlib.sha256(data).hexdigest() != SHA256:
        raise SystemExit("The upstream archive checksum did not match.")
    target = Path(sysconfig.get_path("purelib")) / "velux_active"
    target.mkdir(exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for name in ("api.py", "connectivity.py", "const.py", "realtime.py", "signing.py", "LICENSE"):
            member = name if name == "LICENSE" else "custom_components/velux_active/" + name
            source = archive.extractfile(f"ha-velux-active-{REV}/{member}")
            if source is None:
                raise SystemExit(f"Expected a file in the upstream archive for {member}")
            with source:
                (target / name).write_bytes(source.read())
    # Do not import the Home Assistant entry point in a standalone process.
    (target / "__init__.py").write_text("")
    # Expose the standalone modules' existing inline annotations to type checkers.
    (target / "py.typed").touch()
    print("Verified and installed ha-velux-active v0.1.45 API modules.")


if __name__ == "__main__":
    main()
