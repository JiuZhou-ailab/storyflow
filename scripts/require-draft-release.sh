#!/usr/bin/env bash
# Full builds may replace draft files only. Platform hotfixes update an existing release.
set -euo pipefail
case "${RELEASE_PROFILE:?}" in
  macos-hotfix|windows-hotfix) exit 0 ;;
  full) ;;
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
