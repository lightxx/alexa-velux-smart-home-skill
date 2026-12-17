#!/bin/bash
set -euo pipefail
umask 077
mkdir -p .local/deploy
work=$(mktemp -d .local/deploy/helper.XXXXXXXX)
.venv/bin/python -m pip install --only-binary=:all: --platform manylinux2014_x86_64 \
  --platform manylinux_2_28_x86_64 --python-version 3.13 --implementation cp \
  --target "$work" --no-compile pyatmo==9.9.4 aiohttp==3.14.5
cp -R .venv/lib/python3.13/site-packages/velux_active "$work/"
cp tools/dev_refresh.py "$work/index.py"
(cd "$work" && zip -qr ../"$(basename "$work")".zip . -x '*/__pycache__/*' 'bin/*')
mv "$work.zip" .local/deploy/refresh-build.zip
