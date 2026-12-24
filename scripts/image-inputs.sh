#!/bin/sh
# A release pins the image digest after testing it. The installer and docs
# may change in that step, but every input to Docker must stay identical.
set -eu
cd "$(dirname "$0")/.."
inputs=$(git ls-tree -r --full-tree HEAD -- Dockerfile .dockerignore \
  backend-rust frontend-react LICENSE THIRD_PARTY_NOTICES.md \
  docs/DJANGO-LICENSE.txt docs/DEPENDENCY-LICENSES.txt)
test -n "$inputs"
digest=$(printf '%s\n' "$inputs" | sha256sum)
printf '%s\n' "${digest%% *}"
