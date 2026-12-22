# Changelog

## Unreleased

- Verify npm or pinned pnpm 10.28.1 projects, including v9 frozen lockfiles and local workspace links. Package fetching, offline installation, checking, and rendering occupy separate trust boundaries. Private or unknown-visibility repositories must approve the exact lockfile before sending package names and versions to the public registry.
- Added private-only opt-in aggregate task diagnostics, opt-in exact-user authorization and an editable-path allowlist. No raw model reasoning or tool transcripts are captured.
- Added a real Next.js workspace fixture, before/after browser checks, and explicit MAX-variant assertions on a local Chat Completions test.

## 0.1.0-alpha.1

First PR-Worker development release. Authorized GitHub Issue or pull-request comments can create, preview, independently review, and repair an isolated change. The tool has nine commands, a bundled Node action and an immutable reusable workflow. This is a staging alpha, not a stable v1 or Marketplace release.
