#!/usr/bin/env bash
# Builds that include macOS may replace draft files only: arm64 is checked after its upload.
# A Windows hotfix is checked before its upload and may update a published release.
set -euo pipefail
case "${RELEASE_PROFILE:?}" in
  windows-hotfix) exit 0 ;;
  full|macos-hotfix) ;;
  *) exit 1 ;;
esac
if ! draft=$(gh release view "$RELEASE_TAG" --json isDraft --jq '.isDraft'); then
  echo "::error::Cannot confirm draft status for $RELEASE_TAG. Refusing to write."
  exit 1
fi
if [[ "$draft" != true ]]; then
  echo "::error::$RELEASE_TAG is not a draft. Do not rebuild. For incomplete publication, re-run only publish-r2 from the verified run."
  exit 1
fi
