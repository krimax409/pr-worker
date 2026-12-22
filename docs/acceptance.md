# Acceptance checklist

Run `npm run check`, execute the [full real-binary suite](../CONTRIBUTING.md), verify the checked-in action and workflow pins, and compare the build bundle with Git. One accepted command must produce at most one PR; follow-up commands modify that same PR, not the default branch. The bot must report unavailable verification or previews without inventing success.

An end-to-end rehearsal uses a public test fixture, a deterministic upstream endpoint, and the actual GitHub runner and real coding/review binaries. External services require their own authorized staging smoke before deployment. Consult the [verification report](verification.md) and [boundary/policy](../SECURITY.md).
