# Configuration reference

Use the [minimal workflow](../examples/minimal/workflow.yml). By design, only the base repository's **default-branch commit** supplies settings and prompts, even for an open PR. Optional files: `.pr-worker/config.yml`, `.pr-worker/prompts/developer.md`, `.pr-worker/prompts/reviewer.md`, and `AGENTS.md`. The latter files are size-limited instructions, not authority to change policy. Unknown YAML fields, duplicate keys and aliases fail validation. Do not put credentials in any of these files.

## Provider and models

```yaml
version: 1
trigger: {mentions: ['@worker', '/pr-worker']}
agent: {engine: opencode, model: coder, effort: high, profile: auto, language: en}
provider:
  name: gateway
  protocol: openai-compatible
  base_url: https://your-gateway.example/providers/openai/v1
  timeout_seconds: 90
models:
  coder:
    id: replace-with-your-actual-model
    efforts: [none, high]
    context: 32768
    output: 4096
    # Optional: trusted provider/body parameters and overrides
    variants: {high: {reasoning_effort: high}}
```

| `provider.protocol` | POST suffix appended once | Effort adaptation |
|---|---|---|
| `openai-compatible` | `/chat/completions` | `reasoning_effort`, or declared variant body |
| `responses` | `/responses` | `reasoning: {effort: …}`, or declared variant body |
| `anthropic` | `/messages` | Declare the model's actual variant body; there is no universal mapping. |

Use an HTTPS **base**, e.g. `https://host.example/api/v1` or `https://host.example/anthropic/v1`. No endpoint suffix, query, embedded credentials, duplicate `/v1/v1`, fragment or redirects. A service whose actual endpoint does not end in a supported suffix needs a compatible provider endpoint. Auth defaults to `Authorization: Bearer …` or `x-api-key` for Messages. Set trusted `auth_header`, `auth_prefix`, and non-secret static `headers` as needed. For private headers pass the JSON object via **secret** `WORKER_PROVIDER_HEADERS`. Host/forwarding/framing/cookie headers cannot be overridden. Never put a private hostname or API key in a public repo.

Aliases are keys under `models` with `id`, optional `provider` binding to the single selected developer provider, `efforts`, `variants`, `body`, `context`, `output`, `input_price` / `output_price` (USD per million tokens) and `images`. They are not arbitrary model IDs supplied in comments. `none` normally chooses the bare model; set a `none` variant if an explicit payload is required. `max` needs an explicit variant; for example `variants: {max: {reasoning_effort: xhigh}}` **only** if your provider documents that setting. The CLI uses `gateway/<alias>#<variant>`, not a guessed model name. Unsupported aliases and efforts fail without an expensive fallback.

For Messages with a custom prefix, adapt the actual model's options:

```yaml
provider: {name: gateway, protocol: anthropic, base_url: https://gateway.example/anthropic/v1}
agent: {model: writer, effort: medium}
models:
  writer:
    id: your-messages-model
    efforts: [none, medium]
    variants:
      medium: {thinking: {type: enabled, budget_tokens: 2048}}
    output: 4096
```

## Context, roles and limits

Precedence: immutable security rules → hard resource limits → allowed comment choices → trusted repo → workflow inputs → built-in defaults. Security/budget variables cannot be set by an issue, a PR, its branch config, or a code comment.

| Group | Defaults and scope |
|---|---|
| `agent` | `engine: opencode`, first declared alias / built-in `coder`, `effort: none`, `language: en` or `ru`, `profile: auto`, optional `image_attachments: false`. |
| `security` | Existing GitHub write/maintain/admin collaborators may run changes. `allowed_users` grants task capability to explicitly trusted users; `read_users` only help/status/ask/plan. Review requester permissions before adding names. `protected_paths` adds globs. `allow_dependency_changes` and `allow_ephemeral_self_hosted` default false. |
| `limits` | Agent task timeout 15 min (1–45); `max_attempts: 2` (1–3); `max_steps: 12` (1–40); `max_changed_files: 15` (1–50); `max_changed_lines: 500` (1–2500); `max_context_chars: 24000` (500–80000); `max_comments: 4` (0–12). One absolute wall deadline starts at authorization and is carried through subsequent job queues, check/preview and repairs. Initial Actions queue and bounded cleanup/reporting are outside it; separate job timeouts also apply. |
| Budget | `limits.max_cost_usd` defaults 0 = no client dollar limit. Use a provider-side hard limited key. With declared prices the broker reserves the configured context+output price (conservative client estimate, not a billing guarantee) before each outbound request, accumulating across repair rounds. It can stop early, intentionally. Without both prices, a configured dollar limit fails closed unless the owner explicitly attests to `provider_hard_cap: true`. This setting does **not** create a cap at your provider. Unknown billing/price changes and cache pricing require provider enforcement; no exact client-side dollar guarantee. |
| `git` | Default base is repo's actual default branch, optional `base_branch`. Default `branch_prefix: pr-worker/`, `draft: false`, `auto_pr: true`, `auto_merge: false`. Direct pushes to default/base and auto-merge are not implemented. Empty, oversized or conflicting changes do not become PRs. |
| Repository size | Each eligible blob ≤1 MiB, sanitized source ≤64 MiB/10,000 files, payload ≤4 MiB plus schema/line limits. Target is small/medium maintenance; large monorepos may stop with an explanatory error. |
| Image inputs | Only opt-in, model must also set `images: true`. At most three bounded GitHub attachment images (PNG, JPEG, WebP); no cookies, credentials, arbitrary URLs or SVG execution. Private attachments that cannot be retrieved anonymously are skipped. Explicitly approve sharing those images with your provider. |

Each manual invocation, including a new `retry` command, starts a **new budget**; automatic repairs share the previous reservation. There is no lifetime-per-issue spending ledger. For strict billing limits, use independently capped keys: `limits.provider_hard_cap` cannot attest `review.provider_hard_cap`. With a text price reservation and no provider cap, the gateway rejects requests where the UTF-8 envelope plus framing allowance exceeds the declared input context. Multimodal requests require provider enforcement when a client dollar limit is set. Tokenization, hidden/system tokens and billing units ultimately belong to the provider.

## Checks and execution profiles

`content`: content, docs, simple markup and static assets; no target package installation by default. `frontend`: CSS/components, responsive UI, frontend checks. `full`: source changes requiring functional tests; optional private-loopback helper services. `auto` is the minimum safe profile from the actual diff; configured higher profiles still run. With no applicable functional check, publication stops. Testing occurs on a **different copy** than the one the publisher validates.

```yaml
checks:
  lint: auto       # also true (require) and false (disabled)
  typecheck: auto
  build: auto
  tests: auto
  commands:
    frontend:
      - [npm, run, test:ui]
    full:
      - [npm, test]
```

Use argv lists from trusted config, never interpolate issue text. `checks.image` can select an immutable `registry/name@sha256:…` toolchain with the required commands already installed, including Go or Rust. Default is a pinned Node image. For npm-based work we accept a verified v2/v3 package-lock, public registry tarballs with SHA-512, no lifecycle scripts during installation; the archive-fetch job receives no source hooks or credential. Pinned pnpm v10 projects use the isolated lockfile pipeline below. Other managers, private registries and arbitrary git dependencies are not silently enabled.

For the `full` profile, `checks.services` maps at most three names to a digest-pinned `image`, unique loopback `port` (1024–65535), optional `argv` list and non-secret `env`. Services start only for full checks, have no disk mounts or external network, share localhost **only** with check containers, pass a bounded TCP readiness probe and are destroyed even on failure. Put disposable test data in `/tmp`. Do not supply production services or credentials.

## Visual evidence

[Complete recipe](../examples/visual-preview/config.yml). `preview.enabled: auto` captures changes to supported visual file types or an explicit `--preview`. Optional `root`, `page`, `port`, `component`, `screenshots`, `before_after`, `gif: auto`, `video`, `webp`, and up to four `viewports`. Use a trusted `command` argv to serve a frontend, otherwise the built-in loopback server serves static files from `root`. The page and all requests must stay same-origin; mock remote resources. Scenarios accept at most twelve `click`, `fill`, `wait` and `screenshot` operations with bounded selectors/values; **no** arbitrary JS. `preview.preview_url` adds an owner-supplied link; PR-Worker does not create external deployments or send cookies to them.

Every capture uses clean browser contexts with common viewport, locale, scale, fixed time, colour scheme and same scenario. For a fix, baseline is the immutable starting tree; for standalone PR preview it is the Git merge base. For an issue with no prior-change baseline, standalone preview only reports the current revision. GIF/MP4/WebP are optional FFmpeg conversions; if unavailable the report says so. Private Actions artifact URLs are archive links, not inline image URLs. Native PR artifacts are now available in GitHub.com's public preview ([GitHub documentation](https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/adding-artifacts-to-a-pull-request)). Enable `preview.pr_artifact: true` in trusted configuration to publish a self-contained PNG comparison to the pull request’s **Artifacts** tab, bound to the exact verified head commit. The user must enable **Pull Request Artifacts** under GitHub's Feature preview settings to view it. This opt-in defaults off because PR artifacts and their versions may persist beyond the ZIP's 14-day retention. Only primary before/after screenshots for configured viewports are embedded; videos, extra scenario captures and originals remain in the ZIP. A bounded HTML document (max 900,000 bytes), digest-bound media manifest, same-repository identity/visibility and immutable revision checks are required. No extra credential, external hosting, HTML from the model or repository, or modifications to the consumer's Git tree. Unavailable, oversized or unsupported previews fall back to the Actions archive. Never commit generated previews to the consumer's default branch.

For screenshots rendered directly in PR **Conversation**, explicitly opt in with `preview.inline_images: true`. GitHub's documented native attachment upload currently [does not accept standard GitHub App installation tokens](https://github.com/cli/cli/issues/14309), including `GITHUB_TOKEN`. PR-Worker instead uses that short-lived repository token in a separate final trusted job to create a fresh root Git commit holding only the primary PNGs (no source, credentials, or scripts) and a reserved `pr-worker-preview-assets/pr-<number>/run-<run>-<attempt>-<round>` ref in the same repository. A digest-checked final report embeds immutable repository-relative PNG links using [GitHub-supported private image syntax](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#images). No external hosting, long-lived token, code branch, tag, or default-branch modification. ZIP and native PR Artifact fallback remain. The job rejects ambiguous visibility, stale PR head/base, cancelled/changed authorization, collisions, tampered files, images over 1 MiB or selected images over 3 MiB. Git storage persists until the owner manages the media refs and may persist in Git history after ref deletion; changing repository visibility may expose retained media. Therefore this setting defaults off, is independent of `pr_artifact`, and must only be enabled for previews suitable for the repository's entire audience and retention policy.

Optional private S3:
```yaml
preview:
  s3:
    bucket: your-private-preview-bucket
    region: us-east-1
    prefix: pr-worker
    # endpoint: https://s3.example.com
    presign_seconds: 0
```
Pass only scoped `WORKER_S3_ACCESS`, `WORKER_S3_SECRET`, optionally `WORKER_S3_SESSION` to the reusable workflow. Optional AWS CLI v2 belongs in the trusted storage job; GitHub artifacts remain primary. Keep bucket public access **blocked**, configure lifecycle expiry, scope writes to the prefix. Source hashes, exact artifact inventory, file types and sizes are checked before upload. No public ACL is set. Positive `presign_seconds` (max 3600) intentionally puts bearer links into the issue/PR visible to everyone with access; do not enable it for sensitive previews. Do not expose secrets through image contents.

## Independent review and publication identity

`review.enabled: false` by default. Set `engine: pr-agent`, `model: openai/<actual-review-id>`, an optional **separate** `provider` (Chat Completions base), `min_severity: high`, `auto_fix: true`, `max_iterations: 2`, optional `max_cost_usd`, `input_price`, `output_price`. Pass `WORKER_REVIEW_KEY`; no automatic reuse of the developer credential. Put extra trusted review instructions in `.pr-worker/prompts/reviewer.md`. A standalone review requires an open non-fork PR. Only bounded structured findings on touched files above threshold trigger repair; unknown severity does not. Missing data, partial review, inaccessible provider or unreviewable diff = unavailable, not passed.

Most installations need the provider key only. To trigger downstream CI predictably on bot-created pushes, prefer an installation token: set secrets `WORKER_APP_ID` and `WORKER_APP_PRIVATE_KEY`, pass them explicitly, and set workflow input `bot_login: your-app[bot]` for ownership. Alternatively provide an unexpired short-lived `WORKER_APP_TOKEN`. The status principal remains `github-actions[bot]`; app credentials are only consumed in trusted publish. Grant the installation only Contents write, Issues write and Pull requests write on the one repository. Ordinary `GITHUB_TOKEN` always remains an option; [GitHub describes exceptions and recursion limits](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).

## Runners and caches

Use a GitHub-hosted Linux runner by default. The binary backend requires Linux x86-64/arm64 and a Docker-compatible daemon; setup scripts, user browser sessions or shell histories are never needed. A self-hosted **disposable single-job VM**, not your workstation, may execute untrusted-work/verify if trusted config enables it. With `with.runner` specify the ephemeral runner label. PR-Worker cannot attest VM destruction; prevent access to other tenants, metadata, saved checkout credentials and long-lived caches outside the VM. Trust/credential jobs stay on hosted runners.

Issue/PR comment jobs **only restore** official, pinned OpenCode and optional Playwright/FFmpeg archives. GitHub [does not ordinarily allow a low-trust `issue_comment` run to write to the default branch cache](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#cache-access-for-low-trust-workflow-triggers). A miss downloads only what the current operation needs; every use checks the release digest. For repeated tasks run the optional manual **Run workflow** on the default branch once (included in the minimal example): `gh workflow run pr-worker.yml --ref <your-default-branch>`. Add `-f warm_visuals=true` only if you want to seed the two visual tool archives too. This isolated GitHub-hosted job uses no checkout, model key or repository token and never executes the downloaded programs. Caches are keyed by version and architecture. The shipped primer targets Linux X64; other worker architectures still verify and fetch their own release. If a custom caller omits `workflow_dispatch` the Action still works without priming. Docker may reuse pinned image layers on the current runner. Chromium browser images/target dependency trees are deliberately not restored from cross-trust caches; no sessions, prompts or keys are cached. For high-throughput isolated runners, warm verified Docker images out-of-band. The regular JavaScript Action (`action.yml`) exposes stage-level inputs/outputs for integrators; do not collapse the jobs in the reusable workflow or give a stage broader credentials.

For a byte-exact replacement add a standalone line in the authenticated fix comment: `asset: 1 -> public/logo.png`. Numbering follows attached GitHub image URLs in the task and comment. Enable `agent.image_attachments`; for this explicit copy no vision-capable model is necessary. A mismatched MIME/extension, rejected path or unavailable attachment fails rather than silently publishing the wrong image. FFmpeg conversion runs inside a networkless pinned image with only its bounded media directory. A specific 9.1 build is checksum-verified; if its upstream archive expires, an immutable encoder image supplies the fallback.

For generated static sites, set `preview.root: dist`. When the output is missing PR-Worker builds each revision independently using its own npm build script; alternatively configure `preview.build` as a trusted argv list. Verification scripts operate on a different copy and cannot mutate the rendered revision.

## Operational checks before enabling writes

- Mandatory `checks.tests/lint/typecheck/build: true` applies in every profile, even beside custom commands. Missing scripts block publication. Plain text with auto checks remains cheap; MDX is executable frontend code. Registry packages are verified against the lockfile. Only the trusted install helper shares its verified tarball cache within a verification job, never a mutable project installation across trust boundaries.
- The model never reads protected paths. Verification also excludes them unless you explicitly add a harmless protected source module to `security.verification_safe_paths` (e.g. `["src/auth/public-labels.ts"]`). Only mark non-confidential code: checks and rendered previews can see such files. Mandatory secret paths and scanning still apply; large/sensitive resources may prevent a representative check. Supply mocks rather than genuine secrets.
- A self-hosted worker needs a single-job ephemeral VM and dedicated scratch filesystem common to `TMPDIR` and `RUNNER_TEMP` (256 MiB free, total ≤8 GiB; separate from root). A normal hosted runner uses its disposable finite disk, not a claimed independent per-process hard disk quota.
- Standard SPAs should explicitly set their built directory and build command (e.g. `root: dist`, `build: [npm, run, build]`) or a trusted server + readiness selector. Missing script entries, failed loads and uncaught page errors do not count as screenshots of a working application. Invalid media never authorizes or blocks a code patch; failed optional uploads are reported separately.
- A closed PR is never reopened automatically. Use a new Issue to authorize a fresh branch. A failed initial PR creation can be retried on the original issue only when its bot-authored pending append-only receipt, exact branch head and base SHA remain intact. Human-edited PR descriptions are never overwritten: later changes update the bot's report.
- Review binds to immutable base and head. Moving either supersedes the verdict. Auto-review follows a verified publication only; `ask/plan/preview` and no-op fixes do not spend reviewer funds. Use `review` to request it deliberately. Control requests share an authenticated task identity for an Issue and its generated PR. The short authorization jobs serialize per repository because an Issue and its bot PR are aliases; heavy work on different branches remains parallel. GitHub queues up to 100 pending authorizations. Explicit cancellation writes its own authenticated receipt and is rechecked just before model work/publishing. A no-change automatic repair retains the bound findings, stops without further inference and reports Needs attention.

## pnpm 10 workspaces

Commit `pnpm-lock.yaml` v9 and optionally set `packageManager: "pnpm@10.28.1"`. Mixed npm/pnpm locks, another pnpm version and unresolved dependencies stop verification. The validated importers must match real workspace manifests. Registry packages require canonical SHA-512; internal `workspace:` dependencies must point to packages actually declared in this workspace. Private/custom registries, Git/file tarballs, patches, hooks, external links, custom resolvers and unsupported workspace settings are rejected. Repository lifecycle scripts never run during fetch/install, including any previous native-build approval.

The action downloads the [pinned pnpm distribution](https://github.com/pnpm/pnpm/releases/tag/v10.28.1) only when needed. The dependency helper exposes only URLs of verified public tarballs from the lock. Both `pnpm fetch` and the subsequent frozen, offline install run in networkless containers without checkout code, credentials or registry hooks. Source verification and preview run **after** installation, on separate networkless mounts. The dependency directories are mounted read-only at their real workspace-relative paths for regular Node resolution. Required user scripts use the selected package manager; URLs, registry credentials and config from Issue text are never accepted. For Next, use an explicit built output/Start command or a local Storybook page. Never point preview at a production API. Optional workspaces are limited to 128 importers and 2,200 resolved registry packages.

**Disclosure:** the public npm registry can see each requested package name and version; a valid integrity hash does not make that information public. For a private repository (or if visibility is unknown), package fetches are refused unless `security.approved_public_pnpm_locks` contains the exact SHA-256 of the reviewed `pnpm-lock.yaml` Git **bytes**. Inspect the full package list first. To obtain the digest for an immutable revision, run `git cat-file blob HEAD:pnpm-lock.yaml | sha256sum`; do not automatically add the hash proposed by a PR. Each distinct before/after lock requires its own approval, max eight. No match means no pnpm distribution/package fetch for that tree. Only an explicit public visibility matching the GitHub private flag bypasses this gate. Enterprise-internal, inconsistent or missing metadata requires fingerprint approval and disables private diagnostics. This opt-in is specific to pnpm; it is not a network policy for other package managers. Do not select this mode for confidential dependency names.

See the [consumer recipe](../examples/pnpm-workspace/config.yml) and [isolated Next workspace](../fixtures/pnpm-site/package.json). Specify the two options below for a pilot if existing writers should **not** automatically authorize spending: `security.only_listed_users: true`, `security.allowed_users: [your-login]`. `security.editable_paths` is an optional additional allowlist for writes; it does not hide legitimate reads or override protected paths.

## What survives a run

The issue/PR and its visible summary, submitted commits, comments and Actions run history remain on GitHub until removed under repository policy. Necessary workflow transfer artifacts (bounded task plan, proposed patch/final summary and usage, checks, review) request **3 days** retention. They can contain task text and actual diff contents, so use a private repository for private code. Preview media request **14 days**. GitHub's job log retention is managed separately by the repository/organization. Model-provider retention is governed by your provider contract, not this Action. No paid integration or provider zero-retention policy is implied.

OpenCode's temporary session is not archived for users. Raw provider streams, original prompts, raw tool arguments/results and hidden model reasoning are **not diagnostic artifacts**. No reasoning text is included in user reports; the optional numeric reasoning-token counter is a usage measurement, not text. The model's short final answer may be retained in the draft; for `ask` and `plan` it may also be reported to the requester. Code modification reports are based on the verified patch and actual verification jobs, not on model claims about checks or publication. Ordinary code or issue text can still contain private information: regex filtering is not infallible.

Final PR comments include a compact **Time and model cost** section. Each run/attempt has its own authenticated report marker; a later preview, retry, or repair task does not overwrite the historical completed report for another run. The ordinary task-status comment remains mutable for coordination. Automatic repair passes within the same invocation are aggregated into its final report. Total wall time is measured from the original authenticated command timestamp to final report assembly (first workflow attempt, including queues); if that timestamp is unavailable or the workflow is rerun, it is measured from authorization instead. OpenCode and PR-Agent times are engine-stage wall durations, not pure model inference time. The actual verification phase elapsed time already includes preview and nested checks, so the preview duration is shown as a subset rather than added again.

USD is model API usage only. A complete engine cost is labeled engine-reported only when every observed billed request supplied a positive numeric cost. A full input/output tariff estimate requires complete measured requests, configured prices and explicitly zero separate cache/reasoning counters. Otherwise, a calculation for observed input/output is labeled incomplete and any observed positive engine-cost subtotal is separate from the unknown total. Multi-request reviewer usage is not assumed to be a complete aggregate. Missing or partially observed billed requests leave their cost unknown; a subtotal never stands in for a total. None of these figures is a provider invoice. The model-free preview path has zero model requests and therefore zero model cost, and fixture runs are explicitly not billed. The broker's reservation is a separate conservative estimate, not money spent. GitHub runner minutes and the provider's actual debit are not verified. Token counters are shown by category; unavailable totals remain unavailable rather than summing overlapping reasoning/cache categories. An incomplete run may have incurred API cost even if its model artifact is missing.

For a **private** test repository, opt in with `diagnostics: {enabled: true}`. The per-round `pr-worker-diagnostics-…/metrics.json` artifact requests **one day** retention and stores only an enum outcome, elapsed milliseconds, completed step/retry counts, counts of allowlisted tools and tool errors. There is no prompt, input, output, path, source code, endpoint, credential, session ID or hidden reasoning. Public repositories and disabled configurations do not produce this extra artifact. Repositories can have stricter effective retention limits.
