# PR-Worker

Turn an authorized GitHub comment into a **reviewable pull request**. OpenCode reads and edits a bounded copy of the repository; separate jobs test, preview, publish and optionally review the change. There is no PR-Worker server, database or background worker to deploy.

[Русский](README.ru.md) · [Configuration](docs/configuration.md) · [Security](SECURITY.md) · [Measured results](docs/verification.md) · [Examples](examples)

## See it work

[Footer issue](https://github.com/krimax409/pr-worker/issues/1) → [real GitHub Actions run](https://github.com/krimax409/pr-worker/actions/runs/51167878010) → [the resulting PR](https://github.com/krimax409/pr-worker/pull/3). The reviewer found a draft credit; the coding engine corrected it and the same PR subsequently received a smaller footer after [a new comment](https://github.com/krimax409/pr-worker/pull/3#issuecomment-7967599846). A [second change](https://github.com/krimax409/pr-worker/pull/4) sped up the menu transition. GitHub, OpenCode, PR-Agent and Chromium were real; both models used a deterministic fixture, with no paid inference.

![Field Notes after the reviewed footer change](docs/media/after-desktop.png)

[Before](docs/media/before-desktop.png) · [Mobile after](docs/media/after-mobile.png) · [Review result](docs/media/final-report.png) · [Walkthrough (MP4)](docs/media/scenario.mp4) · [Menu animation (GIF)](docs/media/menu-comparison.gif) · [Capture records](docs/media/provenance.md)

## Quick start

1. In a **test repository** first, enable Actions and its ability to create pull requests in **Settings → Actions → General → Workflow permissions**. Keep the default token read-only; the workflow grants permissions per job. If using a GitHub App, install it only on intended repositories.
2. Add the coding-provider credential as the Actions secret `WORKER_API_KEY`. Authorize the chosen provider to receive the relevant repository content. Set a limit on the provider key, especially on private repositories.
3. Put the following in `.github/workflows/pr-worker.yml` on your default branch. The SHA pins a published revision of the **reusable workflow**; tags and `main` are not required.

<!-- minimal:begin -->
```yaml
name: PR-Worker
on:
  issue_comment:
    types:
      - created
  workflow_dispatch:
    inputs:
      warm_visuals:
        type: boolean
        description: Also seed verified Playwright and FFmpeg archives
        required: false
        default: false
permissions: {}
jobs:
  agent:
    permissions:
      actions: write
      contents: write
      issues: write
      pull-requests: write
      checks: read
    uses: krimax409/pr-worker/.github/workflows/agent.yml@2d29b5f6fbc75075122109571cd78bf9759eb38e
    secrets:
      WORKER_API_KEY: ${{ secrets.WORKER_API_KEY }}
```
<!-- minimal:end -->

Without another file the Action targets the OpenAI-compatible Chat Completions endpoint at api.openai.com/v1, alias `coder`, model ID `gpt-4.1-mini`, effort `none`. To use **your own model gateway**, configure your own actual base URL, model ID and compatible protocol. The project includes no provider subscription, universal credentials, or built-in access to a private model gateway. For a one-workflow-only install, add `with: {base_url: "https://gateway.example.com/api/v1", model_id: "your-model", protocol: "responses"}` to the calling job. No background costs accrue from the Action when no authorized task runs.

4. Create an issue with one clear change; comment `@worker fix`. With a configured alias that allows high effort, try:

```text
@worker fix --model coder --effort high --preview
Replace the obsolete footer text. Preserve the contact link and the mobile layout.
```

A reaction acknowledges an accepted command. Follow the single edited status comment. Only the publisher can update a branch. **Nothing automatically merges.** Follow up on the same PR, for example `@worker fix Make the footer text a little smaller.`

## Commands

| Comment | Result |
|---|---|
| `@worker fix` | Implement the issue or update an eligible existing PR. |
| `@worker plan`, `@worker ask` | Analyze or answer with a read-only workspace. |
| `@worker review` | Run PR-Agent on an open same-repository PR; report missing coverage or credentials. |
| `@worker retry` | Retry the previous request against the current branch; respect the same limits. |
| `@worker preview` | Capture the current revision; a PR compares its merge base with its head. |
| `@worker stop`, `@worker status` | Cancel or inspect the authenticated Actions run for this issue. |
| `@worker help` | Show the supported commands and options. |

The trigger must start the comment; quotes, code fences and casual mentions do not trigger it. Text may span several lines. Use flags before the task, or `@worker fix coder high`. Model aliases and available efforts are allowlisted, not arbitrary provider IDs. A command cannot change the URL, provider key, policy, budget or executable. Both `@worker` and `/pr-worker` are enabled by default. Override them in trusted configuration if needed.

## What runs

- **Coding:** OpenCode **2.6.7**, checksum-pinned Linux x64 and arm64 release archives. No engine-specific GitHub code. Chat Completions, Responses and Anthropic Messages support custom HTTPS path prefixes; text, tool calls and optional compatible image inputs are handled by the selected adapter.
- **Scope:** Content tasks skip package installs by default; frontend and full tasks run applicable checks. Actual changes can raise the profile but never lower a mandatory check. Declare trusted argv commands and optional digest-pinned toolchains or private-loopback test services when needed.
- **Previews:** Separate snapshots, matched browser settings and desktop/mobile/tablet viewports; full page, component and declarative interactions. Chromium is fetched only for visual tasks; FFmpeg is used only for conversions. Artifacts remain subject to the source repository's access controls. A failed optional preview does not turn a verified patch into a missing PR.
- **Review:** Optionally give PR-Agent its own model, endpoint, credential, prompt, severity threshold, budget and up to two repair iterations. Feedback is bound to the diff, not copied from arbitrary PR comments. A skipped or unavailable review is never reported as passed.
- **Reporting:** An English or Russian task comment links the PR, run, checks and artifacts. Token and cost fields are populated only when available; estimated costs are labeled. No chain of thought or raw provider logs are posted.

**Package managers:** npm lock v2/v3 and [pinned pnpm 10 workspaces](docs/configuration.md#pnpm-10-workspaces), including isolated Next build/preview. Private repositories explicitly approve the reviewed lockfile before any pnpm dependency names are sent to the public registry. [Run data and private diagnostics](docs/configuration.md#what-survives-a-run).

## Choose a recipe

| Recipe | Start here |
|---|---|
| One workflow, no config | [Minimal workflow](examples/minimal/workflow.yml) |
| A pnpm-based Next workspace | [Pinned workspace recipe](examples/pnpm-workspace/config.yml) |
| Use an OpenAI-compatible gateway | [Gateway configuration](examples/compatible-gateway/config.yml) |
| Use another model protocol/prefix | [Custom provider](examples/custom-provider/config.yml) |
| Test a frontend | [Frontend profile](examples/frontend/config.yml) |
| Show a component and interaction | [Visual preview](examples/visual-preview/config.yml) |
| Independent review and repair | [Review configuration](examples/automatic-review/config.yml) and [workflow with secret](examples/automatic-review/workflow.yml) |
| Ephemeral runner | [Self-hosted recipe](examples/self-hosted/config.yml) |

Copy a recipe's `workflow.yml` to `.github/workflows/pr-worker.yml`; copy optional `config.yml` to `.pr-worker/config.yml`. Replace illustrative IDs/endpoints before running. For the advanced GitHub App, storage secrets and isolated service setup see the [configuration reference](docs/configuration.md).

## Operations

Start with the [security boundary and permissions](SECURITY.md) before enabling writes. [Architecture and upstream decisions](docs/architecture.md) explain why the model has no shell or Git token. [Troubleshooting](docs/troubleshooting.md) covers missing PRs, shape mismatches, costs and preview failures. [Verification and limitations](docs/verification.md) distinguish real GitHub evidence, deterministic tests and untested environments.

Development: Node 24+, Docker on Linux for isolation tests. Run `npm ci && npm run check`. Full real-binary tests: `WORKER_RUN_ENGINE=1 WORKER_RUN_VISUAL=1 WORKER_RUN_REVIEW=1 WORKER_RUN_PNPM=1 npm run test:integration`. See [contributing and releases](CONTRIBUTING.md) and [changelog](CHANGELOG.md). MIT licensed; [third-party components](docs/architecture.md) retain their licenses.
