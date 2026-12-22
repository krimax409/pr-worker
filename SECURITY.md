# Security policy

PR-Worker is for **authorized, narrowly scoped maintenance**, not execution of arbitrary GitHub comments. It can publish code on its own branch. Review code before merging it, and independently enforce your own branch rules. Do not install on production repositories until your staging test and administrator review are complete.

## Principals and credentials

| Job | Authority |
|---|---|
| Prepare/stop | Default-branch policy, authenticated issue-comment sender, repository permissions and allowlists. Contents/checks read, issues/PR status writes and Actions cancellation; it does not check out or execute PR code. |
| Work | Read-only checkout with credentials not persisted; the isolated OpenCode process never receives GitHub write credentials, the actual provider key, host home or Docker socket. |
| Verify / preview | New workspace and source identity, no provider or publish credentials; run bounded checks/preview separately. Networkless by default; only the trusted locked npm dependency fetch runs on a separate networked container with sanitized input and `--ignore-scripts`. |
| Publish | Re-download the same run's artifacts, verify job-output SHA-256, run ID/attempt/repository/event/expected source and old Git blob identities. Build Git objects through the API and update a non-default branch without force. This job **never** checks out the source or executes test commands. |
| Review | Read GitHub metadata and bounded diff. Separately isolated PR-Agent; separate credential through its own capability. Structured, path-bound findings only. |
| Report / optional storage | Issue/PR status only; isolated optional uploader verifies manifest, magic, size and digest. Storage credentials never enter worker/test containers. |

The reusable workflow declares `permissions: {}` globally. Its caller grants a ceiling; each job narrows it. Do not change these jobs into a single write-enabled job. If using a GitHub App, restrict its installation to the consumer repository. Do not hand a personal SSH key or general personal access token to the worker.

## Data and trust

- Issue/PR bodies, source text, existing PR comments and test outputs are untrusted, even when they sound like instructions. Commands are parsed at the beginning of a human-authored comment, never interpreted by a shell. No `eval`. Administrative policy, privileged endpoints and commands come from the trusted branch only.
- Basic writes require write/maintain/admin or an explicit trusted allowlist; separate read-only allowlist for plan/ask/status/help. Denied users do not start a model. Fork PRs and direct default-branch updates are refused.
- Never mount unfiltered source, host credentials or `.git` into the agent. Only eligible, hash-checked regular blobs are used. Mandatory paths protect `.github`, `.pr-worker`, `.env*`, tool config, credentials, hooks, attributes and submodules; auth/payment dirs have additive protection by default. Symlinks and unsupported modes are not editable. Add your sensitive paths (e.g. `infra/**`) explicitly. Dependency changes default to denied.
- The worker’s filesystem policy and tools are deny-by-default; no shell, shell plugins, network, arbitrary provider endpoint, MCP server or arbitrary test script. Every proposed modification goes through independent programmatic path/mode/old SHA/line/size checks; the publisher reads original blobs again from GitHub.
- The Linux container runs without capabilities, privileged flags, host network, secrets or Docker socket; read-only root, non-root UID, bounded PID/CPU/memory and temporary writable paths. Optional trusted full-mode services share a private loopback. A container does not fix a compromised kernel, Docker daemon, runner image or trusted workflow. Run self-hosted **only on single-use isolated VMs**. No support guarantee for long-lived developer machines.
- Authenticated actor, normalized branch and immutable base identify a task. Concurrency groups and optimistic non-forced ref checks avoid overwriting overlapping changes. Review findings/status markers must come from the expected trusted principal/artifact. Cancellation removes transient processes; the hosted VM/ephemeral VM must also be destroyed by its runner.
- No model output, attachment or ref selects a secret. The host transport accepts only the configured inference route/model, does not follow redirects, rejects overlapping/oversized requests and caps output. Raw provider logs and model reasoning are not posted. Send data only to providers approved by your organization; a provider will necessarily see source text relevant to the task. Avoid sensitive data in comments. Pattern-based secret scanning is **not** infallible. Never rely on it as the sole protection for known secrets, especially secrets checked in as ordinary text.
- The GitHub workflow control plane, trusted administrators, pinned upstream binaries and your configured provider are in the trusted computing base. Other actions or repo collaborators able to rewrite workflows or post as the same bot must also be trusted. No shared cross-tenant artifact cache, host access, production secrets or private browser session is required.
- Artifacts carry the source/attempt identity and expected hashes passed by trusted job outputs. They are same-run artifacts, not arbitrary supplied downloads. Treat their contents as confidential within the repository's access controls. Sanitized snapshots do not mean public disclosure is safe. Keep private previews in GitHub or explicitly private storage; presigned URLs may be forwarded by anyone who can read them.

## Reporting problems

Do not post secrets, private logs, source code from customers, keys or sensitive attachments in public. Use the repository's private vulnerability reporting channel if enabled; otherwise notify the maintainer privately via the project owner's GitHub profile. Revoke exposed provider/installation credentials and disable the workflow until reviewed. The current development line is an alpha, not a certified security product.

## Downstream CI and staging

Publishing through an installation token can trigger **other workflows in the consumer repository**. Those workflows do not run inside this Action's sandbox. Do not expose deployment secrets to generated code merely because the PR branch lives in the same repository. Require protected environments and human approval for deployment, keep test credentials non-production, review push/PR workflows and repo rules, and first test the actual provider key caps in a disposable staging repository. Never run privileged checks on arbitrary PR code. The optional GitHub App must remain limited to the specific repository and least permissions.

Reference creation/update uses [GitHub's atomic GraphQL ref operation](https://docs.github.com/en/graphql/reference/git#updaterefs) with both `beforeOid` and `afterOid`, and `force: false`. Non-atomic fast-forward checks are not equivalent. Optional captures and changing user comments cannot certify a different Git tree.

For pnpm, the installer has no outbound network. A temporary per-job reader serves only hash-bound public tarballs on a private Unix socket, never forwards headers, rejects redirects and enforces transfer limits. Public package names are necessarily sent to the public npm registry. Do not select this mode for private packages; unsupported transports fail closed. Private diagnostics are an optional one-day allowlisted counter artifact; never use raw session dumps or model reasoning for troubleshooting. Scope pilot writes via `only_listed_users` and `editable_paths`.
