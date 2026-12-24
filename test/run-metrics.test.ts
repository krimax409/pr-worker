import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runMetrics,
  reviewEstimate,
  previewDuration,
  prReportMarker,
  humanTime,
} from '../src/run-metrics.ts';
import { measuredCost } from '../src/engine.ts';
import type { Usage } from '../src/engine.ts';
import type { Review } from '../src/review.ts';
import type { Verification } from '../src/verify.ts';
const checks: Verification = {
  profile: 'content',
  checks: [
    { name: 'Install', status: 'passed', detail: '', ms: 48000 },
    { name: 'Build', status: 'passed', detail: '', ms: 30000 },
    { name: 'Nested container', status: 'passed', detail: '', ms: 40000 },
  ],
  preview: { status: 'created', files: [], ms: 44500 },
  ms: 132500,
};
const review: Review = {
  requests: 0,
  reserved: 0,
  ms: 0,
  status: 'skipped',
  findings: [],
  actionable: [],
};
const agent: Usage = {
  requests: 5,
  retries: 0,
  input: 2400,
  output: 350,
  reasoning: 120,
  cacheRead: 6400,
  cacheWrite: 30,
  total: null,
  cost: 0.00234,
  costKind: 'reported',
  usageCoverage: 'complete',
  wallMs: 35500,
  reserved: 0.04567,
  cacheHit: false,
};
const args = {
  ru: false,
  demo: false,
  action: 'fix',
  run: '42',
  attempt: '1',
  requestedAt: 1000,
  startedAt: 11000,
  now: 201000,
  model: 'fixture',
  effort: 'max',
  current: agent,
  checks,
  review,
  previous: [],
  reviewerPrices: { inputPrice: 1, outputPrice: 2 },
};
test('metrics summarize workflow wall, engine stage, actual verification wall and engine-reported amount without double-counting preview/children', () => {
  const s = runMetrics(args);
  assert.match(s, /Total elapsed: \*\*3m 20s\*\*/);
  assert.match(s, /from command to report, includes queues/);
  assert.match(s, /Verification \+ preview: 2m 12\.5s \(preview included: 44\.5s\)/);
  assert.match(s, /Model API cost: \*\*\$0\.00234 \(engine-reported\)\*\*/);
  assert.match(s, /35\.5s \(engine stage, includes overhead\) · 5 requests, 0 retries/);
  assert.match(
    s,
    /input 2,400 · output 350 · reasoning 120 · cache read 6,400 · cache write 30 · total n\/a/,
  );
  assert.match(s, /Broker reservation \(not a charge\): \$0\.04567/);
  assert.match(s, /Provider debit not verified/);
  assert.doesNotMatch(s, /\$0\.04567 \(engine-reported\)/);
  const ru = runMetrics({ ...args, ru: true });
  assert.match(ru, /Общее время: \*\*3 мин 20 с\*\*/);
  assert.match(ru, /Расход на модели: \*\*\$0\.00234 \(по данным движка\)\*\*/);
});
test('a free preview is explicit zero; a zero-reported paid request and unknown partial cost are not treated as free', () => {
  const free = runMetrics({ ...args, action: 'preview', current: null });
  assert.match(free, /\$0\.00 \(no model requests\)/);
  assert.match(free, /not invoked \(0 requests, 0 tokens\)/);
  assert.doesNotMatch(free, /Broker reservation/);
  const partial = runMetrics({
    ...args,
    current: { ...agent, cost: 0.00001, usageCoverage: 'partial' },
  });
  assert.match(partial, /Model API cost: \*\*unknown \(known subtotal \$0\.00001\)\*\*/);
  assert.match(partial, /counters may be partial/);
  assert.match(partial, /reservation \(not a charge\)/);
  const zero = runMetrics({ ...args, current: { ...agent, cost: 0, costKind: 'reported' } });
  assert.match(zero, /Model API cost: \*\*unknown\*\*/);
  assert.doesNotMatch(zero, /no model requests/);
  const estimate = runMetrics({ ...args, current: { ...agent, cost: 0, costKind: 'estimate' } });
  assert.match(estimate, /\$0\.00 \(input\/output tariff estimate\)/);
  assert.doesNotMatch(estimate, /no model requests/);
  const fixture = runMetrics({ ...args, demo: true });
  assert.match(fixture, /\$0\.00 \(fixture, not billed\)/);
  assert.doesNotMatch(fixture, /\$0\.00234/);
});
test('repair passes aggregate known durations/usage, distinguish mixed costs and do not invent missing elapsed/cost/usage', () => {
  const prior = {
    usage: agent,
    review: 1,
    reviewMs: 20000,
    reviewUsage: { input: 100, output: 50, total: 150 },
    reviewTokens: 150,
    reviewCost: 0.0002,
    verifyMs: 100000,
    previewMs: 40000,
    sha: 'a'.repeat(40),
  };
  const nowReview = {
    ...review,
    status: 'passed' as const,
    requests: 1,
    reserved: 0.001,
    ms: 1000,
    usage: { input: 100, output: 50, total: 150 },
  };
  const s = runMetrics({
    ...args,
    previous: [prior],
    previousReviewReserved: 0.002,
    current: { ...agent, cost: 0.0001, costKind: 'estimate' },
    review: nowReview,
  });
  assert.match(s, /passes: 2/);
  assert.match(s, /Verification \+ preview: 3m 52\.5s \(preview included: 1m 24\.5s\)/);
  assert.match(s, /engine data \+ tariff estimate/);
  assert.match(s, /10 requests, 0 retries/);
  assert.match(s, /PR-Agent: 21s · 2 requests, 300 tokens \(input 200, output 100\)/);
  const missing = runMetrics({
    ...args,
    previous: [
      { ...prior, verifyMs: undefined, review: 2, reviewCost: 0.0009, reviewUsage: undefined },
    ],
    current: { ...agent, cost: null, costKind: 'unknown' },
    review: nowReview,
  });
  assert.match(missing, /Verification \+ preview: n\/a/);
  assert.match(missing, /Model API cost: \*\*unknown \(known subtotal/);
  assert.doesNotMatch(missing, /\$0\.00090/);
  assert.equal(reviewEstimate({ ...nowReview, requests: 2 }, args.reviewerPrices), null);
  assert.equal(reviewEstimate(review, args.reviewerPrices), 0);
  assert.equal(reviewEstimate(nowReview, args.reviewerPrices), 0.0002);
});
test('run report identity is unique and valid; unknown elapsed fields do not become zero', () => {
  assert.notEqual(prReportMarker('7', '1', 123), prReportMarker('8', '1', 124));
  assert.notEqual(prReportMarker('7', '1', 123), prReportMarker('7', '2', 123));
  assert.throws(() => prReportMarker('x', '1', 123));
  assert.throws(() => prReportMarker('7', '1', 0));
  assert.equal(humanTime(undefined, false), 'n/a');
  assert.equal(previewDuration({ ...checks, preview: { status: 'skipped', files: [] } }), 0);
  assert.equal(previewDuration({ ...checks, preview: { status: 'failed', files: [] } }), undefined);
  const s = runMetrics({ ...args, requestedAt: undefined, startedAt: undefined });
  assert.match(s, /Total elapsed: \*\*n\/a\*\*/);
});

test('engine cost completeness and ambiguous priced token classes fail closed', () => {
  const raw = {
    complete: true,
    measured: true,
    allPositiveEngineCosts: true,
    engineCost: 0.00234,
    input: 2400,
    output: 350,
    reasoning: 120,
    cacheRead: 6400,
    cacheWrite: 30,
    inputPrice: 0.9,
    outputPrice: 1.6,
  };
  assert.deepEqual(measuredCost(raw), { cost: 0.00234, costKind: 'reported' });
  const mixed = measuredCost({ ...raw, allPositiveEngineCosts: false });
  assert.equal(mixed.cost, null);
  assert.equal(mixed.costKind, 'unknown');
  assert.equal(mixed.knownEngineCost, 0.00234);
  assert.ok(mixed.inputOutputEstimate! > 0);
  const noExtras = measuredCost({
    ...raw,
    engineCost: 0,
    allPositiveEngineCosts: false,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
  assert.equal(noExtras.costKind, 'estimate');
  assert.ok(noExtras.cost! > 0);
  for (const field of ['reasoning', 'cacheRead', 'cacheWrite'] as const) {
    assert.equal(
      measuredCost({
        ...raw,
        allPositiveEngineCosts: false,
        engineCost: 0,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        [field]: null,
      }).cost,
      null,
    );
  }
  assert.equal(measuredCost({ ...raw, complete: false }).cost, null);
  const text = runMetrics({ ...args, current: { ...agent, ...mixed } });
  assert.match(text, /unknown \(known subtotal \$0\.00234\)/);
  assert.match(text, /input\/output-only tariff calculation \(incomplete, not total\)/);
  const legacy = runMetrics({ ...args, current: { ...agent, usageCoverage: undefined } });
  assert.match(legacy, /unknown \(known subtotal \$0\.00234\)/);
  const multi = runMetrics({
    ...args,
    review: {
      ...review,
      requests: 2,
      status: 'passed',
      usage: { input: 120, output: 60, total: 180 },
    },
  });
  assert.match(multi, /2 requests, n\/a tokens \(input n\/a, output n\/a\)/);
  assert.match(multi, /Model API cost: \*\*unknown/);
  assert.equal(humanTime(5, false), '<0.1s');
  assert.equal(humanTime(5, true), '<0,1 с');
});
