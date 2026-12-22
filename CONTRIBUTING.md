# Development and release

Node 24 or 26 on Linux, Git and npm. Docker with non-root-isolated Linux containers, network access to the pinned upstream archives/images, and a pinned FFmpeg container for animated previews. No paid API credential is necessary for tests. Never use a production repository or a real customer dataset while developing.

```sh
npm ci --ignore-scripts
npm run check
node scripts/doclinks.mjs
WORKER_RUN_ENGINE=1 WORKER_RUN_VISUAL=1 WORKER_RUN_REVIEW=1 WORKER_RUN_PNPM=1 npm run test:integration
npm run bench
```

The fast suite intentionally skips actual model binaries/browser/reviewer unless these flags are set; skipped tests do not count as real integration passes. The full command executes actual pinned upstream binaries with local deterministic providers. For CI-sized isolation use `node --test --test-concurrency=2 integration/*.test.ts` with the same variables. Cold images and archives take bandwidth; no paid token is consumed. `scripts/measure-execution.mjs` is optional Linux cgroup instrumentation and does not change consumer workflow defaults. The demo provider is explicitly marked and only used on a trusted selection.

Contributions should be small and reviewable. Add a regression test for behavior or safety changes. Do not add a remote provider call to the test suite. Do not use any existing production endpoint or credentials as test fixtures. Keep trust boundaries separate, protected paths enforced on all publication paths, checked-in metadata and production bundle current, and EN/RU docs truthful. Public fixture comments, screenshots and mock token counters are not evidence of commercial model quality.

## Immutable action/workflow pins

There is a deliberate two-commit dependency chain: a workflow cannot name the SHA of the very commit that contains itself.

1. Change and independently test source, root `action.yml`, assets and `dist/index.cjs`; commit these first. If action metadata changes, update the generator and regenerate before committing.
2. Run `node scripts/workflows.mjs <full-source-commit>`; commit changed runtime workflows and `action-revision.txt`. Third-party actions use full SHAs, executors use image digests, the OpenCode archive has a checked-in per-arch digest.
3. Put the **workflow commit** into `workflow-revision.txt`, run `node scripts/workflows.mjs && node scripts/examples.mjs`, run `node scripts/sync-readme.mjs` to update both READMEs’ minimal snippets and rerun `npm run validate && node scripts/doclinks.mjs`. Publish reviewed commits; verify `git diff --exit-code -- dist` after rebuilding.
4. Verify one completely separate safe repository can use the SHA, test cancellation/merge-base capture/PR continuation and review cycles. Leave marketplace publication or new stable tags to an explicit release decision.

Use SemVer. This line is `0.1.0-alpha.1`; no floating `@v1` or stable `v1.0.0` is promised. Minor releases add compatible functionality, a major breaks workflow or config, patches are bug fixes. For every release repeat actual upstream-CLI compatibility tests, optional provider smoke with explicit bounded spend, asset integrity, benchmark and independent security/code review. Runner marketplace metadata exists in `action.yml`; publishing to Marketplace is a separate manual decision.
