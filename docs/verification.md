# Verification

A release is identified by its immutable action and workflow SHAs. Run the independent checks from [CONTRIBUTING](../CONTRIBUTING.md) to reproduce them on Linux. No CI secret or paid model is needed for the deterministic suite. GitHub-hosted and local test outcomes are distinct.

- The unit suite covers command authorization, protected paths, selected models/effort, costs, retries, branch identity, cancellation, mandatory checks and optional previews.
- Real-binary integration tests run pinned OpenCode V2, PR-Agent, Chromium/Playwright and FFmpeg against local deterministic provider responses and a harmless frontend. They validate the API contract, not model quality or commercial billing.
- The demo is restricted to this repository's owner and only changes a public fixture. It must not be used as evidence of a third-party production integration. The underlying action never merges to the default branch.
- Performance is measured separately for the Node orchestrator and its bound executors. See the [startup benchmark](evidence/startup.json); first observations and warm-page-cache distributions must not be called a disk-cold startup guarantee.

Paid providers, production secrets, customer release pipelines, private S3 storage and real arm64 runners are not implied by these checks. Use an ephemeral staging repository first.

## Local, clean-checkout rehearsal

Node 24.22.3 / Linux x64: **32 unit tests**, **28 full integration and real-binary/fixture E2E tests**, zero skipped in the full mode. The full suite completed in **35.01 s** with pre-fetched, integrity-verified third-party archives. Six workflow files, seven installation recipes and the byte-identical production bundle were checked. The lightweight integration mode deliberately skips tests that need optional executors.

Fresh Node processes with a warm OS file cache: bundle 230,743 bytes (75,641 gzip), median 30.03 ms / p95 32.80 ms, about 10.80 ms and 7.63 MiB RSS above bare Node at startup. Those figures exclude the model, test runner and browser; they are not a paid-provider SLA.
