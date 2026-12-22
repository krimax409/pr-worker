# Verification

A release is identified by its immutable action and workflow SHAs. Run the independent checks from [CONTRIBUTING](../CONTRIBUTING.md) to reproduce them on Linux. No CI secret or paid model is needed for the deterministic suite. GitHub-hosted and local test outcomes are distinct.

- The unit suite covers command authorization, protected paths, selected models/effort, costs, retries, branch identity, cancellation, mandatory checks and optional previews.
- Real-binary integration tests run pinned OpenCode V2, PR-Agent, Chromium/Playwright and FFmpeg against local deterministic provider responses and a harmless frontend. They validate the API contract, not model quality or commercial billing.
- The demo is restricted to this repository's owner and only changes a public fixture. It must not be used as evidence of a third-party production integration. The underlying action never merges to the default branch.
- Performance is measured separately for the Node orchestrator and its bound executors. See the [startup benchmark](evidence/startup.json); first observations and warm-page-cache distributions must not be called a disk-cold startup guarantee.

Paid providers, production secrets, customer release pipelines, private S3 storage and real arm64 runners are not implied by these checks. Use an ephemeral staging repository first.

## Pinned pnpm workspace rehearsal

The expanded local suite on Node 24.22.3/Linux x64 passed **38 unit tests and 30 full integration/E2E tests**, with no skips in full mode. The additional Next.js 16 fixture runs pinned pnpm 10.28.1, resolves a local workspace importer and a transitive public package, executes its check, lint and production build offline, and renders distinct before/after screenshots in Chromium. A local Chat Completions server verified the exact MAX body emitted by the real OpenCode binary; this is not a paid-provider test. The tests never send customer source to a model.

[Current startup measurements](evidence/pnpm-startup.json): **246,170 bytes bundled** (80,950 gzip); median **35.03 ms** for a fresh Node process with the OS filesystem cache warm. The numbers below are historical reference results, not estimates of application builds.

## Initial alpha: local clean-checkout rehearsal

Node 24.22.3 / Linux x64: **32 unit tests**, **28 full integration and real-binary/fixture E2E tests**, zero skipped in the full mode. The full suite completed in **35.01 s** with pre-fetched, integrity-verified third-party archives. Six workflow files, seven installation recipes and the byte-identical production bundle were checked. The lightweight integration mode deliberately skips tests that need optional executors.

Fresh Node processes with a warm OS file cache: bundle 230,743 bytes (75,641 gzip), median 30.03 ms / p95 32.80 ms, about 10.80 ms and 7.63 MiB RSS above bare Node at startup. Those figures exclude the model, test runner and browser; they are not a paid-provider SLA.

A separate run sampled only containers tagged by this benchmark. OpenCode peaked at **294.3–301.6 MiB**, Chromium at **248.3–255.6 MiB**, and PR-Agent at **304.5 MiB** in cgroup memory (including the runtime/page cache). Conversion helper containers peaked at **82.0–171.1 MiB**; the sampler did not separately observe a reliable FFmpeg process RSS in this run. No tagged container remained. These are separate workloads, not additive. [Raw cgroup observations and method](evidence/components.json).

## Hosted fixture on GitHub

These workflows ran against public fixture source `151c113c5a735c19fc5109faacfd712c39eab498`. The following documentation/media commit does not change its runtime or reusable workflows.

| Evidence | Actual outcome |
|---|---|
| [Node 24/26 distribution](https://github.com/krimax409/pr-worker/actions/runs/51167847770) and [real binary suite](https://github.com/krimax409/pr-worker/actions/runs/51167854695) | Mandatory jobs passed. |
| [Optional cache prime](https://github.com/krimax409/pr-worker/actions/runs/51167860390) | Ran on the trusted default branch without a provider key. |
| [Initial task, finding and repair](https://github.com/krimax409/pr-worker/actions/runs/51167878010) | Succeeded in 363 s; [one PR](https://github.com/krimax409/pr-worker/pull/3) with a first change and automatic correction. |
| [Russian follow-up in the same PR](https://github.com/krimax409/pr-worker/actions/runs/51169235984) | Succeeded in 186 s; third commit `34e7adbd27c8` changes only the footer font from inherited 16px to 15px. The rest of the stylesheet and existing PR description remain unchanged. |
| [Second task triggered by /pr-worker](https://github.com/krimax409/pr-worker/actions/runs/51167912417) | Succeeded in 224 s; [menu motion changes](https://github.com/krimax409/pr-worker/pull/4) from 350ms to 160ms. |
| [GitHub page and browser captures](media/provenance.md) | Signed-out public GitHub capture, immutable before/after site renders and a new recording of the actual animation. |

The shipping runner uses stage-scoped permissions. Separate downstream `pull_request` checks on bot-opened PRs can be marked **action_required** by GitHub without running a job. That is not equivalent to a passed downstream CI; the PR-Worker verification and the linked explicit distribution/E2E runs passed independently. Nothing here was auto-merged. No real model credentials, customer repository, commercial provider or privately funded storage were used.
