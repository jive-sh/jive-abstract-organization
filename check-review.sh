set -euo pipefail
# CI candidate only. Exercise the unpublished sources without changing the production release pins.
platform=node_modules/@jive-sh/workflow-platform
curl --fail --silent --show-error --location --retry 3 https://codeload.github.com/jive-sh/workflow-platform/tar.gz/b16e98c336fccb025d642bcb5869b0e2a8a7f6c5 |
  tar -xz --strip-components=1 -C "$platform" --wildcards '*/component/*' '*/src/*'
