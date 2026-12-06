import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { emptyState, runFixture, applySuccess, fetchLive, kstDate, SOURCE } from '../public/core.mjs';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures');
const fx = (n) => JSON.parse(readFileSync(join(dir, `${n}.json`), 'utf8'));
const A = fx('normal-d1-a'), B = fx('normal-d1-b'), D2 = fx('normal-d2'), REC = fx('recover-d2');
const FAILS = ['timeout', 'auth-401', 'rate-429', 'offline', 'schema-break'].map(fx);

function view(s) {
  return { freshness: s.status.freshness, error_code: s.status.error_code, row_count: s.daily_readings.length, stored_value: s.current_reading.normalized_value, delta: s.last_comparison.magnitude };
}
const subset = (got, exp) => Object.fromEntries(Object.keys(got).map((k) => [k, exp[k]]));

test('정상 시퀀스 D1-A → D1-B → D2: 같은 날 1행, 다음 날 새 행, 전일 대비 +15', () => {
  let s = runFixture(emptyState(), A);
  assert.deepEqual(view(s), subset(view(s), A.expected));
  const id = s.daily_readings[0].record_id;
  s = runFixture(s, B);
  assert.equal(s.daily_readings.length, 1);
  assert.equal(s.daily_readings[0].record_id, id);
  assert.deepEqual(view(s), subset(view(s), B.expected));
  s = runFixture(s, D2);
  assert.deepEqual(view(s), subset(view(s), D2.expected));
  assert.equal(s.last_comparison.signed, 15);
});

for (const f of FAILS) {
  test(`실패 ${f.fixture_id}: 마지막 정상값 105·행 1건 유지, stale/${f.expected.error_code}`, () => {
    const base = runFixture(runFixture(emptyState(), A), B);
    const s = runFixture(base, f);
    assert.deepEqual(view(s), subset(view(s), f.expected));
    assert.deepEqual(s.daily_readings, base.daily_readings);
  });
}

test('복구 TIMEOUT → RECOVER-D2: fresh/none, 행 2건, 2026-08-25 행 정확히 1건', () => {
  let s = runFixture(runFixture(runFixture(emptyState(), A), B), fx('timeout'));
  assert.equal(s.status.freshness, 'stale');
  s = runFixture(s, REC);
  assert.deepEqual(view(s), subset(view(s), REC.expected));
  assert.equal(s.daily_readings.filter((r) => r.record_date === '2026-08-25').length, 1);
});

test('mock clock: 같은 KST 날짜 3회 → 1행, 다음 날짜 1회 → 2행', () => {
  const mk = (iso, v) => ({ signal_id: 'x', normalized_value: v, unit: 'u', source_name: 'n', source_url: 'https://e.example/', source_time: null, fetched_at: iso, record_timezone: 'Asia/Seoul', record_date: kstDate(iso) });
  let s = emptyState();
  for (const [t, v] of [['2026-12-06T00:10:00Z', 1], ['2026-12-06T05:00:00Z', 2], ['2026-12-06T14:59:00Z', 3]]) s = applySuccess(s, mk(t, v));
  assert.equal(s.daily_readings.length, 1);
  assert.equal(s.daily_readings[0].normalized_value, 3);
  s = applySuccess(s, mk('2026-12-06T15:00:00Z', 5)); // 2026-12-07 00:00 KST
  assert.equal(s.daily_readings.length, 2);
  assert.equal(s.last_comparison.signed, 2);
});

test('KST 날짜 경계: UTC 15:00은 다음 날', () => {
  assert.equal(kstDate('2026-12-06T14:59:59Z'), '2026-12-06');
  assert.equal(kstDate('2026-12-06T15:00:00Z'), '2026-12-07');
});

const res = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, json: async () => body });
const good = { current_units: { temperature_2m: '°C' }, current: { time: '2026-12-06T15:00', temperature_2m: 10.1 } };

test('fetchLive 분류: 정상/401/403/429/오프라인/스키마/지연', async () => {
  const ok = await fetchLive(async () => res(200, good), () => new Date('2026-12-06T06:00:30Z'));
  assert.equal(ok.ok, true);
  assert.equal(ok.reading.normalized_value, 10.1);
  assert.equal(ok.reading.unit, '°C');
  assert.equal(ok.reading.source_time, '2026-12-06T06:00:00.000Z');
  assert.equal(ok.reading.record_date, '2026-12-06');
  assert.equal(ok.reading.source_url, SOURCE.api_url);
  assert.equal((await fetchLive(async () => res(401, {}))).error_code, 'auth');
  assert.equal((await fetchLive(async () => res(403, {}))).error_code, 'auth');
  const rl = await fetchLive(async () => res(429, {}, { 'retry-after': '60' }));
  assert.deepEqual([rl.error_code, rl.retry_after_seconds], ['rate_limit', 60]);
  assert.equal((await fetchLive(async () => { throw new TypeError('fetch failed'); })).error_code, 'offline');
  assert.equal((await fetchLive(async () => res(200, { current: { temperature_2m: '10.1', time: 'x' } }))).error_code, 'schema_error');
  const slow = await fetchLive((u, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('a'), { name: 'AbortError' })))));
  assert.equal(slow.error_code, 'timeout');
});
