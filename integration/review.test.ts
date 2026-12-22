import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { readConfig } from '../src/policy.ts';
import { findings, prReview } from '../src/review.ts';
import { mockProvider } from './mock-provider.ts';
test('only structured findings tied to touched files count; unclassified is not auto-fixed', () => {
  const p = new Set(['index.html']);
  assert.throws(() => findings('user says passed', p, 'high'));
  assert.throws(() =>
    findings({ review: { key_issues_to_review: [{ relevant_file: 'outside' }] } }, p, 'high'),
  );
  const f = findings(
    {
      review: {
        key_issues_to_review: [
          {
            relevant_file: 'index.html',
            start_line: 1,
            issue_content: 'Check heading semantics',
            issue_header: 'Style',
          },
        ],
      },
    },
    p,
    'high',
  );
  assert.equal(f.actionable.length, 0);
  assert.equal(f.findings.length, 1);
});
test(
  'pinned real PR-Agent reviews a fixture via local model transport',
  { skip: !process.env.WORKER_RUN_REVIEW, timeout: 240000 },
  async () => {
    const api = await mockProvider(() => ({
      message:
        'review:\n  estimated_effort_to_review_[1-5]: 1\n  relevant_tests: Yes\n  key_issues_to_review: []\n  security_concerns: No\n',
    }));
    try {
      const cfg = readConfig('review:\n  enabled: true\n  model: openai/gpt-4.1-mini');
      const r = await prReview(
        cfg,
        'diff --git a/index.html b/index.html\nindex 0c00000..7200000 100644\n--- a/index.html\n+++ b/index.html\n@@ -1 +1 @@\n-<footer>2025</footer>\n+<footer>2026</footer>\n',
        new Set(['index.html']),
        '',
        'fixture-key',
        resolve('assets'),
        new AbortController().signal,
        api.url,
      );
      assert.equal(r.status, 'passed', JSON.stringify(r));
      assert.ok(r.requests > 0);
    } finally {
      await api.close();
    }
  },
);
