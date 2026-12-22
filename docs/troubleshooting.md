# Troubleshooting

| Symptom | Check or action |
|---|---|
| Self-hosted pnpm fails with `listen EINVAL` before installation | Check the byte length of `TMPDIR`. The full Linux Unix-socket pathname includes generated directories and `registry.sock`; a 116-byte pathname failed in testing. Use an ephemeral runner's normal short `/tmp` or a short runner-owned, mode-0700 temporary directory. Do not make socket directories world-writable or grant network access. |
| Nothing starts | The caller must exist on the default branch and listen to `issue_comment: created`. Begin a human-authored comment with a configured exact trigger. Author must have the appropriate repository permission or a trusted allowlist entry. Adding or quoting a command in an issue description isn't a run. |
| Invalid option or model | Put flags before the task. Check the trusted `models` alias and declared effort variants. An unsupported model/effort has no silent fallback. `max` needs an explicit supported mapping. |
| 401/403 from provider | Check the correct secret **name**, base, protocol, key scopes and required headers. Never paste the key or full raw trace into an issue. Reviewer uses a **separate** key. |
| 429/5xx/network timeout | Retries and time are bounded. Reduce work or rate, wait for the provider's limit, then use `retry`. Do not add recursive retries. |
| No PR or GitHub 403 | Allow Actions to create PRs, grant the reusable job ceiling and check required permission pairs for PR conversation comments. Ensure the source branch still exists, is not the protected/default branch and was not moved since planning. A no-op is not a failure or reason to create a PR. |
| CI on the newly created PR waits | GitHub token-triggered workflows have anti-recursion restrictions and some PR events require approval. Check repository Actions policy or configure a short-lived GitHub App installation token. Never work around required review or branch protection. |
| Budget blocked before inference | Supply verified per-million prices or a provider-enforced key cap. The request reserves a conservative upper bound; reducing the context/output budget can allow smaller tasks. Runner time and external storage are not model charges. |
| Missing dependency, no checks, or failing build | Use trusted `checks.commands` and an immutable language toolchain. Require npm lock tarball integrity if installing dependencies. For non-npm or private build dependencies bake them into an approved toolchain; do not grant the worker production tokens. Required verification failures stop publication. |
| Preview missing | Inspect its reason separately from patch status. Check root/page/port/selector, mock external APIs, ensure the baseline can start as well as head. Private artifacts need repository access and expire. FFmpeg is required only for media conversion. |
| PR-Agent unavailable | Confirm review enabled, review credential/model/provider and model compatibility with Chat Completions. A truncated, binary or sensitive diff cannot receive an all-clear review. Unclassified suggestions are reported but not automatic repair instructions. |
| Git conflict/source moved | Inspect the actual branch; do not force-push. Repeat after any human changes are reconciled. A branch collision with a different owner PR is deliberately refused. |
| More than one request in the same issue | `status` shows the tracked run; `stop` cancels it. New code changes to a branch are serialized. Different issues can run independently. |
| Self-hosted or unsupported runtime | Dedicated ephemeral Linux VM with Docker and read-only permissions, `allow_ephemeral_self_hosted` enabled, trusted runner label. Do not use a privileged persistent machine, personal home or shared Docker socket in a child container. |

For a helpful report include the run URL, sanitized stage, immutable version and command. Do not include production keys or unreviewed deployment outputs.
