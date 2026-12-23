#!/bin/sh
# A release pins the image digest after testing it. The installer and docs
# may change in that step, but every input to Docker must stay identical.
set -eu
cd "$(dirname "$0")/.."
git ls-tree -r --full-tree HEAD -- Dockerfile .dockerignore \
  backend-rust frontend-react LICENSE THIRD_PARTY_NOTICES.md \
  docs/DJANGO-LICENSE.txt docs/DEPENDENCY-LICENSES.txt |
  sha256sum | cut -d' ' -f1
