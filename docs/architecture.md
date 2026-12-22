# Architecture and upstream decisions

PR-Worker is a GitHub integration, **not an agent framework**. A single bundled Node action exposes stateless phases; the reusable workflow owns the job graph and between-job permissions. GitHub Issues/PRs/refs, authenticated state markers and short-retention Actions artifacts are the only durable state. Runs carry immutable source, run and attempt IDs throughout.

```text
comment on trusted default-branch workflow
  → authorize actor; parse; pin policy and source; update report
  → isolated OpenCode with scoped provider transport
  → fresh checkout, patch policy, isolated checks and optional preview
  → revalidate against GitHub objects, non-forced branch and PR
  → separate PR-Agent + separate provider capability
  ├─ significant structured findings: up to two bounded repairs on the same PR
  └─ finish one status report and release transient resources
```

| Module | Responsibility |
|---|---|
| `src/plan.ts`, `policy.ts` | Event shape, actor permissions, strict config, trigger/flags, trusted instructions, limits, same-repo source and optional immutable preview baseline. |
| `engine.ts`, `broker.ts` | Small `AgentEngine.run` boundary; AbortSignal is the cancellation interface. Acquire pinned OpenCode; isolate tools/config; connect one capability to the chosen upstream, without exposing keys. Stream and tally supported completion events; never relay raw tokens/logs. |
| `files.ts` | Materialize only eligible regular Git blobs, record original hashes, enumerate candidate edits and verify path, mode, size, secret rules and old identity twice. |
| `verify.ts`, `services.ts`, `assets/capture.cjs` | Trusted check selection, networkless disposable checks/optional loopback services, clean browser runs per revision, bounded conversions. |
| `github.ts`, `stages.ts` | GitHub API calls, idempotent scope, checked blob/tree/commit operations, status, manifest identity and transitions. Never execute a project's code in publisher. |
| `review.ts`, `assets/review.py` | Invoke *actual* PR-Agent CLI on a bounded diff, parse machine-readable findings, authenticate the review artifact. |
| `media.ts` | Bounded public attachments and optional private storage with digest/magic/path checks. No unrequested media publication. |

## Why Node/TypeScript?

| Tradeoff | TypeScript + Node | Go | Rust |
|---|---|---|---|
| Distribution | JavaScript Actions get Node from the runner. One committed bundle for both CPU architectures. | Good standalone binaries; provide and pin per architecture or build from source. | Also excellent binary distribution; similar per-target release burden. |
| Startup / resources | Runtime has a baseline memory cost; [actual measurements](verification.md). Actions scheduling, model and browser dominate this workload. | Likely better at process startup and idle RSS; not measured here. | Often excellent here; not measured. |
| Dependencies | Built-in fetch, Git protocol through REST and Node process APIs. One runtime package (YAML), bundled; dev tools not installed by consumers. | Standard lib covers HTTP/processes; external YAML unavoidable. | Larger async/HTTP/serialization ecosystem relative to this integration. |
| Maintenance and risk | Typed contracts, small wire surface, direct async event handling. Patch Node through the runner, pin tool inputs. | Simple binary model and mature GitHub clients; cross-build and artifact provenance cost. | Excellent memory safety but comparatively costly to maintain this I/O-bound glue. |

We chose TypeScript, not because it beats Go in a microbenchmark, but because this is short-lived integration glue with a runtime already supplied by Actions. Octokit, Execa, Zod and a heavyweight plugin host are not required here. Never infer a speedup for languages that were not benchmarked.

## What we reused and what we did not

Sources inspected directly, 2026-12-22. These links identify reproducible snapshots, not floating package recommendations.

| Primary source | Decision |
|---|---|
| [OpenCode V2 source](https://github.com/anomalyco/opencode/tree/e78283a2217c8c7501c5b45a4687ab1781f8e8c2), [2.6.7 release](https://github.com/anomalyco/opencode/releases/tag/v2.6.7) | Use the official noninteractive `run --standalone --format json`, explicit primary agent, `provider/alias#variant` and an explicit title. V2 tool schemas and managed config were tested with the live executable for each wire protocol; avoid assumptions from V1. One CLI subprocess is simpler than running a persistent SDK server for an Actions job. |
| [Original V1 docs](https://opencode.ai/v1/docs/github/), [final implementation before removal](https://github.com/anomalyco/opencode/tree/450e7b92412c780a7b5a75226bb8d49aaca24e22/github), [removal PR #59032](https://github.com/anomalyco/opencode/pull/59032) | Kept the useful human-initiated comment/branch/PR interaction. The V1 implementation and release workflows were removed from trunk. Pin the action **and** the tested CLI checksum; do not install an unbounded latest or copy the V1 provider schema. |
| [dceoy/opencode-action](https://github.com/dceoy/opencode-action/tree/84b0438279e88ad7e32b39557d3ada7064bd4abc) | A focused action can wrap an existing engine. PR-Worker instead splits authority into separate jobs and uses a strictly validated cross-job proposal. |
| [Claude Code Action](https://github.com/anthropics/claude-code-action/tree/42fe31ceb91c00e91831f65c280aa1daebd1b29f) | Model/tool credentials, trigger policy and execution require separate treatment. We expose a bounded alias set and use a separate installation token only for trusted publication. |
| [Codex Action](https://github.com/openai/codex-action/tree/72a8252ca7bc8723ad872daa57b92783c378dc11) | Constrain execution independently of prompt wording. Here only networkless source tools run in the developer process; tests and publisher run elsewhere. |
| [Gemini CLI Action](https://github.com/google-github-actions/run-gemini-cli/tree/9cf9fde495d46c76c738de06b5dcbc322260e65b) | Keep model configuration explicit and separate authentication from user-supplied instructions. Don't pass repository-wide inherited secrets to target commands. |
| [PR-Agent](https://github.com/The-PR-Agent/pr-agent/tree/b35091629675088037e0f8ee1b89d9761ef47162) | The upstream standalone CLI supports local diff and structured JSON review. No privileged comment bot or direct network access to GitHub is necessary inside the reviewer. Validate coverage and actionable findings against touched paths. |
| [Playwright](https://github.com/microsoft/playwright/tree/3e38e4b306c5b944b6efe854ab6c9c9a2f94b52a) | Use a matching digest-pinned Chromium image and integrity-pinned playwright-core; isolated contexts, fixed clock/timezone and declarative actions. Record actual WebM; use FFmpeg for derivative formats. |

See GitHub's [secure use reference](https://docs.github.com/en/actions/reference/security/secure-use), [permissions and tokens](https://docs.github.com/en/actions/how-tos/security-for-github-actions/security-guides/automatic-token-authentication), [workflow events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows), [Git database API](https://docs.github.com/en/rest/git) and [artifact API](https://docs.github.com/en/rest/actions/artifacts). The workflow does not use a privileged `pull_request_target` checkout. It links official Actions artifacts rather than relying on unsupported comment-attachment upload endpoints.

## Costs of isolation

The developer process is capable of making model requests but cannot read the provider credential. A per-task in-process host broker mediates **one** HTTPS base, exact protocol suffix, exact model, known limits and authorization header, across a Unix socket. It is not a general HTTP proxy, does not translate providers, is not reachable outside the job and is removed on exit. This small transport is necessary to separate an actual secret from the child process; exporting a key to another process with the same UID is not a sandbox.

OCI isolation is deliberately required for running the agent, customer code, browser, services and reviewer; preparation, reporting and publication do not require Docker. Isolating new customer code robustly was preferred over a misleading "no Docker" mode. Fresh jobs and room for optional review cost more wall-clock time than running every step in one privileged process. Auto profiles, digest-verified caches and no-op detection target useful savings without abandoning that boundary.

## Extending the engine

Implement the small engine interface in `engine.ts`, honor its `AbortSignal`, never inherit the host environment, return verified completion and observed usage (unknown fields stay missing). Add actual executable tests on an isolated local transport, update the trusted engine allowlist and CI. The branch/PR, evidence, GitHub status and review modules do not import provider SDKs. No unverified Codex, Claude or Gemini runner is presently advertised as an available engine.

The distributed JS bundles the YAML library under its retained [license](../dist/LICENSE-yaml.txt). OpenCode, PR-Agent, Playwright, runtime images and FFmpeg are fetched/run as separate upstream components with their own licenses; this project is MIT. See [Contributing](../CONTRIBUTING.md) for audited pin updates.

The optional encoder uses a checksum-verified [FFmpeg-Builds release](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-12-22-12-44) and a digest-pinned [static-ffmpeg](https://github.com/wader/static-ffmpeg) image fallback if the archived build is unavailable. Neither executes on the host.
