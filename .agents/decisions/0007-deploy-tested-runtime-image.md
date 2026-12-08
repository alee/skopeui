# 0007: Deploy the Runtime Image Tested in CI

- Status: Accepted
- Date: 2026-12-04
- Partially supersedes [0003](0003-environment-specific-container-deployment.md)
  and [0004](0004-runtime-api-and-build-metadata.md) for runtime image selection.

## Context

Staging and production rebuilt the UI on the application host. Even with the
same source revision, rebuilding could pick up different base images or OS
packages from those available in CI.

## Decision

Smoke-test one production runtime image in CI and retain it with its source,
run and attempt metadata. Staging and production select the archived image by
Docker image ID. Staging can select an open PR's current tested merge commit and
use its Compose configuration from a detached worktree. Compose supplies the
environment's API endpoint at startup.

Keep separate local tags for development and explicit host builds. Staging
and production require `LOCAL_BUILD=1` to rebuild on the host.
