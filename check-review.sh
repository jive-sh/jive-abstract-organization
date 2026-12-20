set -euo pipefail
# CI candidate only. Exercise the unpublished sources without changing the production release pins.
platform=node_modules/@jive-sh/workflow-platform
curl --fail --silent --show-error --location --retry 3 https://codeload.github.com/jive-sh/workflow-platform/tar.gz/7b55bb4aba13f822bc72bf04d1fffc81a5a7864c |
  tar -xz --strip-components=1 -C "$platform" --wildcards '*/component/*' '*/src/*'
