#!/usr/bin/env bash
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != "true" || "${RUNNER_ENVIRONMENT:-}" != "github-hosted" || "${RUNNER_OS:-}" != "Linux" ]]; then
  echo "Browser sandbox configuration is restricted to GitHub-hosted Linux runners." >&2
  exit 1
fi

test -x /opt/hostedtoolcache/setup-chrome/chrome/stable/x64/chrome
test -x /opt/hostedtoolcache/msedge/stable/x64/msedge

sudo tee /etc/apparmor.d/browser-cpp-ci-browsers >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile browser-cpp-ci-chrome /opt/hostedtoolcache/setup-chrome/chrome/stable/x64/chrome flags=(unconfined) {
  userns,
}

profile browser-cpp-ci-edge /opt/hostedtoolcache/msedge/stable/x64/msedge flags=(unconfined) {
  userns,
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/browser-cpp-ci-browsers
