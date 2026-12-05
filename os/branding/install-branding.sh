#!/bin/sh
# Preserve the image builder's shell entry point.
set -eu
exec python3 "$(dirname "$0")/install-branding.py" "$@"
