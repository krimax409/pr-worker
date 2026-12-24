import type { Usage } from './engine.ts';
import type { Review } from './review.ts';
import type { Verification } from './verify.ts';
export type PriorPassMetrics = {
  usage: Usage | null;
  review: number;
  reviewMs?: number;
  reviewTokens?: number;
  reviewUsage?: Review['usage'];
  reviewCost?: number | null;
  verifyMs?: number;
  previewMs?: number;
  sha: string;
};
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const sum = (ns: (number | null | undefined)[]): number | null =>
  ns.every(finite) ? ns.reduce<number>((a, n) => a + n!, 0) : null;
const money = (x: number) =>
  '$' + (x === 0 ? '0.00' : x < 0.00001 ? x.toPrecision(3) : x.toFixed(5));
const count = (n: number | null, ru: boolean) =>
  n === null ? (ru ? 'н/д' : 'n/a') : n.toLocaleString(ru ? 'ru-RU' : 'en-US');
export function humanTime(n: number | null | undefined, ru: boolean) {
  if (!finite(n)) return ru ? 'н/д' : 'n/a';
  if (n > 0 && n < 100) return ru ? '<0,1 с' : '<0.1s';
  const rounded = Math.round(n / 100),
    minutes = Math.floor(rounded / 600),
    seconds = (rounded % 600) / 10;
  const s = seconds.toLocaleString(ru ? 'ru-RU' : 'en-US', {
    maximumFractionDigits: 1,
    useGrouping: false,
  });
  return (minutes ? minutes + (ru ? ' мин ' : 'm ') : '') + s + (ru ? ' с' : 's');
}
export function reviewEstimate(
  review: Review,
  prices: { inputPrice?: number; outputPrice?: number },
) {
  if (review.requests === 0) return 0;
  // PR-Agent may return only the final response's usage for a multi-request review.
  // A single billed request with measured token fields is the only complete estimate here.
  if (
    review.requests !== 1 ||
    !review.usage ||
    !finite(review.usage.input) ||
    !finite(review.usage.output) ||
    !finite(prices.inputPrice) ||
    !finite(prices.outputPrice)
  )
    return null;
  return (review.usage.input * prices.inputPrice + review.usage.output * prices.outputPrice) / 1e6;
}
export const previewDuration = (verification: Verification) =>
  verification.preview.ms ?? (verification.preview.status === 'skipped' ? 0 : undefined);
type Cost = {
  value: number | null;
  kind: 'engine' | 'tariff' | 'unknown' | 'none';
  knownEngineCost?: number;
};
function developerCost(u: Usage): Cost {
  if (u.requests === 0) return { value: 0, kind: 'none' };
  const knownEngineCost =
    finite(u.knownEngineCost) && u.knownEngineCost > 0
      ? u.knownEngineCost
      : u.costKind === 'reported' && finite(u.cost) && u.cost > 0
        ? u.cost
        : undefined;
  if (
    !Number.isSafeInteger(u.requests) ||
    u.requests < 0 ||
    !finite(u.cost) ||
    u.costKind === 'unknown' ||
    u.usageCoverage !== 'complete' ||
    (u.costKind === 'reported' && u.cost === 0)
  )
    return { value: null, kind: 'unknown', knownEngineCost };
  return { value: u.cost, kind: u.costKind === 'reported' ? 'engine' : 'tariff' };
}
function showCost(parts: Cost[], ru: boolean) {
  const value = sum(
    parts.flatMap((p) =>
      p.value !== null ? [p.value] : finite(p.knownEngineCost) ? [p.knownEngineCost] : [],
    ),
  );
  if (parts.some((p) => p.value === null))
    return (
      (ru ? 'не определена' : 'unknown') +
      (value && value > 0
        ? (ru ? ' (известная часть ' : ' (known subtotal ') + money(value) + ')'
        : '')
    );
  const kinds = new Set(parts.filter((p) => p.kind !== 'none').map((p) => p.kind));
  const label = !kinds.size
    ? ''
    : kinds.has('engine') && kinds.has('tariff')
      ? ru
        ? ' (данные движка + оценка по тарифу)'
        : ' (engine data + tariff estimate)'
      : kinds.has('engine')
        ? ru
          ? ' (по данным движка)'
          : ' (engine-reported)'
        : ru
          ? ' (оценка по тарифу input/output)'
          : ' (input/output tariff estimate)';
  return money(value ?? 0) + label;
}
export function runMetrics(input: {
  ru: boolean;
  demo: boolean;
  action: string;
  run: string;
  attempt: string;
  requestedAt?: number;
  startedAt?: number;
  now: number;
  model: string;
  effort: string;
  current: Usage | null;
  checks: Verification;
  review: Review;
  previous: PriorPassMetrics[];
  previousReviewReserved?: number;
  reviewerPrices: { inputPrice?: number; outputPrice?: number };
}): string {
  const { ru, previous, review } = input,
    L = (en: string, tr: string) => (ru ? tr : en);
  const u = [...previous.map((p) => p.usage), input.current].filter((v): v is Usage => v !== null);
  const requests = sum(u.map((x) => x.requests)),
    retries = sum(u.map((x) => x.retries));
  const revRequests = sum([...previous.map((x) => x.review), review.requests]);
  const verifyMs = sum([...previous.map((x) => x.verifyMs), input.checks.ms]);
  const previewMs = sum([...previous.map((x) => x.previewMs), previewDuration(input.checks)]);
  const reviewerMs = sum([
    ...previous.map((p) => p.reviewMs ?? (p.review === 0 ? 0 : undefined)),
    review.ms,
  ]);
  const wholeFrom =
    finite(input.requestedAt) && input.requestedAt <= input.now
      ? input.requestedAt
      : finite(input.startedAt) && input.startedAt <= input.now
        ? input.startedAt
        : null;
  const whole = wholeFrom === null ? null : input.now - wholeFrom;
  const coderCosts = u.map(developerCost);
  const reviewCosts: Cost[] = [
    ...previous.map((p) =>
      p.review === 0
        ? ({ value: 0, kind: 'none' } as Cost)
        : ({
            value: p.review === 1 && finite(p.reviewCost) ? p.reviewCost : null,
            kind: p.review === 1 && finite(p.reviewCost) ? 'tariff' : 'unknown',
          } as Cost),
    ),
    review.requests === 0
      ? { value: 0, kind: 'none' }
      : { value: reviewEstimate(review, input.reviewerPrices), kind: 'tariff' },
  ];
  const modelTime = sum(u.map((x) => x.wallMs));
  const hasRequests = (requests ?? 1) > 0 || (revRequests ?? 1) > 0;
  const totalCost = input.demo
    ? money(0) + L(' (fixture, not billed)', ' (тестовый провайдер, без списаний)')
    : !hasRequests
      ? money(0) + L(' (no model requests)', ' (без запросов к моделям)')
      : showCost([...coderCosts, ...reviewCosts], ru);
  const rows = [
    '**' +
      L('Time and model cost', 'Время и расход') +
      ' · ' +
      input.action +
      '** · ' +
      L('run', 'запуск') +
      ' ' +
      input.run +
      '/' +
      input.attempt +
      (previous.length ? L(' · passes: ', ' · итераций: ') + (previous.length + 1) : ''),
    '- ' +
      L('Total elapsed', 'Общее время') +
      ': **' +
      humanTime(whole, ru) +
      '** ' +
      (wholeFrom === input.requestedAt
        ? L('(from command to report, includes queues)', '(от команды до отчёта, включая очередь)')
        : L(
            '(from authorization to report, includes subsequent queues)',
            '(от авторизации до отчёта, включая последующие очереди)',
          )) +
      '.',
    '- ' +
      L('Verification + preview', 'Проверки + превью') +
      ': ' +
      humanTime(verifyMs, ru) +
      (previewMs !== null && previewMs > 0
        ? L(' (preview included: ', ' (из них превью: ') + humanTime(previewMs, ru) + ')'
        : ''),
    '- ' +
      L('Model API cost', 'Расход на модели') +
      ': **' +
      totalCost +
      '**. ' +
      L(
        'Provider debit not verified; GitHub runner costs excluded.',
        'Списания у API-провайдера не сверялись; CI GitHub не включён.',
      ),
  ];
  if (u.length) {
    rows.push(
      '- OpenCode · ' +
        input.model +
        ' · ' +
        input.effort +
        ': ' +
        humanTime(modelTime, ru) +
        L(' (engine stage, includes overhead)', ' (этап движка, с накладными)') +
        ' · ' +
        count(requests, ru) +
        L(' requests, ', ' запросов, ') +
        count(retries, ru) +
        L(' retries', ' повторов') +
        (input.demo ? '' : ' · ' + showCost(coderCosts, ru)),
    );
    const partialIO = sum(
      u.flatMap((x) => (finite(x.inputOutputEstimate) ? [x.inputOutputEstimate] : [])),
    );
    if (!input.demo && u.some((x) => finite(x.inputOutputEstimate)) && partialIO !== null)
      rows.push(
        '- ' +
          L(
            'Observed input/output-only tariff calculation (incomplete, not total): ',
            'Расчёт только наблюдаемых input/output по тарифу (не полный расход): ',
          ) +
          money(partialIO) +
          '.',
      );
    const tokenKeys = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'total'] as const;
    const labels = [
      L('input', 'вход'),
      L('output', 'выход'),
      'reasoning',
      L('cache read', 'кэш чтение'),
      L('cache write', 'кэш запись'),
      L('total', 'всего'),
    ];
    rows.push(
      '- ' +
        L('OpenCode tokens', 'Токены OpenCode') +
        ': ' +
        tokenKeys
          .map((key, i) => labels[i] + ' ' + count(sum(u.map((x) => x[key])), ru))
          .join(' · ') +
        (u.some((x) => x.usageCoverage !== 'complete')
          ? L(' (engine counters may be partial)', ' (счётчики движка могут быть неполными)')
          : '') +
        '.',
    );
  } else
    rows.push(
      '- OpenCode: ' +
        L('not invoked (0 requests, 0 tokens).', 'не вызывался (0 запросов, 0 токенов).'),
    );
  if ((revRequests ?? 1) > 0) {
    const revTokens = sum([
      ...previous.map((x) =>
        x.review === 0 ? 0 : x.review === 1 ? (x.reviewUsage?.total ?? x.reviewTokens) : undefined,
      ),
      review.requests === 0 ? 0 : review.requests === 1 ? review.usage?.total : undefined,
    ]);
    const revInput = sum([
      ...previous.map((x) =>
        x.review === 0 ? 0 : x.review === 1 ? x.reviewUsage?.input : undefined,
      ),
      review.requests === 0 ? 0 : review.requests === 1 ? review.usage?.input : undefined,
    ]);
    const revOutput = sum([
      ...previous.map((x) =>
        x.review === 0 ? 0 : x.review === 1 ? x.reviewUsage?.output : undefined,
      ),
      review.requests === 0 ? 0 : review.requests === 1 ? review.usage?.output : undefined,
    ]);
    rows.push(
      '- PR-Agent: ' +
        humanTime(reviewerMs, ru) +
        ' · ' +
        count(revRequests, ru) +
        L(' requests, ', ' запросов, ') +
        count(revTokens, ru) +
        L(' tokens (input ', ' токенов (вход ') +
        count(revInput, ru) +
        L(', output ', ', выход ') +
        count(revOutput, ru) +
        ')' +
        (input.demo ? '' : ' · ' + showCost(reviewCosts, ru)) +
        ' · ' +
        L(
          'estimate only when complete usage is established',
          'оценка только при подтверждённой полноте usage',
        ) +
        '.',
    );
  } else rows.push('- PR-Agent: ' + L('0 requests.', '0 запросов.'));
  const reserved = sum([
    ...u.map((x) => x.reserved),
    input.previousReviewReserved ?? 0,
    review.reserved,
  ]);
  if (reserved !== null && reserved > 0 && !input.demo)
    rows.push(
      '- ' +
        L('Broker reservation (not a charge)', 'Резерв брокера (не списание)') +
        ': ' +
        money(reserved) +
        '.',
    );
  return rows.join('\n');
}
export function prReportMarker(run: string, attempt: string, event: number) {
  if (!/^\d+$/.test(run) || !/^\d+$/.test(attempt) || !Number.isSafeInteger(event) || event < 1)
    throw Error('Invalid run report identity');
  return `<!-- pr-worker:pr-report;run=${run};attempt=${attempt};event=${event} -->`;
}
