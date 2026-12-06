// 브라우저·Node·서버리스 함수가 함께 쓰는 정규화·저장·상태 전이 로직. 비밀값 없음.
export const TZ = 'Asia/Seoul';
export const ERROR_CODES = ['timeout', 'auth', 'rate_limit', 'offline', 'schema_error'];
const KEYS = ['signal_id', 'normalized_value', 'unit', 'source_name', 'source_url', 'source_time', 'fetched_at', 'record_timezone', 'record_date'];

export const SOURCE = {
  signal_id: 'seoul-temperature-2m',
  source_name: 'Open-Meteo (서울 37.5665,126.9780 현재 기온)',
  api_url: 'https://api.open-meteo.com/v1/forecast?latitude=37.5665&longitude=126.9780&current=temperature_2m&timezone=Asia%2FSeoul',
  deadline_ms: 4000,
};

export function kstDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new TypeError('invalid date-time');
  const p = Object.fromEntries(new Intl.DateTimeFormat('en', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

export function validateReading(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new TypeError('not an object');
  const k = Object.keys(r).sort();
  const e = [...KEYS].sort();
  if (k.length !== e.length || k.some((x, i) => x !== e[i])) throw new TypeError('keys');
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(r.signal_id)) throw new TypeError('signal_id');
  if (typeof r.normalized_value !== 'number' || !Number.isFinite(r.normalized_value)) throw new TypeError('value');
  for (const f of ['unit', 'source_name']) if (typeof r[f] !== 'string' || !r[f].trim()) throw new TypeError(f);
  if (new URL(r.source_url).protocol !== 'https:') throw new TypeError('https');
  if (r.source_time !== null && Number.isNaN(new Date(r.source_time).getTime())) throw new TypeError('source_time');
  if (Number.isNaN(new Date(r.fetched_at).getTime())) throw new TypeError('fetched_at');
  if (r.record_timezone !== TZ) throw new TypeError('tz');
  if (r.record_date !== kstDate(r.fetched_at)) throw new TypeError('record_date');
  return true;
}

export function emptyState() {
  return { daily_readings: [], current_reading: null, status: null, last_comparison: { state: 'insufficient', direction: null, magnitude: null, unit: null, signed: null }, last_run: null };
}

// 전일 대비: 같은 signal의 직전 날짜 행과 비교. 단위가 다르면 계산하지 않는다.
export function compare(rows, cur) {
  const prev = rows.filter((r) => r.signal_id === cur.signal_id && r.record_date < cur.record_date).sort((a, b) => b.record_date.localeCompare(a.record_date))[0];
  if (!prev) return { state: 'insufficient', direction: null, magnitude: null, unit: null, signed: null };
  if (prev.unit !== cur.unit) return { state: 'unit_mismatch', direction: null, magnitude: null, unit: null, signed: null };
  const s = Math.round((cur.normalized_value - prev.normalized_value) * 1e6) / 1e6;
  return { state: 'comparable', direction: s > 0 ? 'increase' : s < 0 ? 'decrease' : 'unchanged', magnitude: Math.abs(s), unit: cur.unit, signed: s, previous_date: prev.record_date };
}

// signal_id + record_date(KST)가 고유키: 같은 날 재성공은 같은 행을 갱신, 다음 날은 새 행.
export function applySuccess(state, reading, meta = {}) {
  validateReading(reading);
  const s = structuredClone(state);
  const i = s.daily_readings.findIndex((r) => r.signal_id === reading.signal_id && r.record_date === reading.record_date);
  const old = i >= 0 ? s.daily_readings[i] : null;
  const row = {
    record_id: old ? old.record_id : `${reading.signal_id}-${reading.record_date}`,
    signal_id: reading.signal_id, record_date: reading.record_date,
    normalized_value: reading.normalized_value, unit: reading.unit,
    first_fetched_at: old ? old.first_fetched_at : reading.fetched_at,
    last_fetched_at: reading.fetched_at, reading: structuredClone(reading),
  };
  if (meta.raw !== undefined) row.raw = meta.raw;
  else if (old && old.raw !== undefined) row.raw = old.raw;
  if (i >= 0) s.daily_readings[i] = row; else s.daily_readings.push(row);
  s.daily_readings.sort((a, b) => a.record_date.localeCompare(b.record_date));
  s.current_reading = structuredClone(reading);
  s.status = { freshness: 'fresh', error_code: 'none' };
  s.last_comparison = compare(s.daily_readings, row);
  s.last_run = { fixture_id: meta.fixture_id ?? null, at: meta.at ?? reading.fetched_at, outcome: 'success', error_code: 'none', retry_after_seconds: null };
  return s;
}

// 실패는 값·행을 건드리지 않고 상태만 stale로 바꾼다.
export function applyError(state, code, meta = {}) {
  if (!ERROR_CODES.includes(code)) throw new TypeError(`unsupported error code: ${code}`);
  const s = structuredClone(state);
  s.status = { freshness: 'stale', error_code: code };
  s.last_run = { fixture_id: meta.fixture_id ?? null, at: meta.at ?? null, outcome: 'error', error_code: code, retry_after_seconds: meta.retry_after_seconds ?? null };
  return s;
}

// 합성 fixture 재생(모든 실패 유형 분기 포함)
export function runFixture(state, fx) {
  const t = fx.transport;
  const meta = { fixture_id: fx.fixture_id, at: fx.virtual_now, retry_after_seconds: t.headers['retry-after'] ? Number(t.headers['retry-after']) : null };
  if (t.mode === 'timeout' || t.delay_ms > t.deadline_ms) return applyError(state, 'timeout', meta);
  if (t.mode === 'offline') return applyError(state, 'offline', meta);
  if (t.status === 401 || t.status === 403) return applyError(state, 'auth', meta);
  if (t.status === 429) return applyError(state, 'rate_limit', meta);
  if (t.status >= 200 && t.status < 300) {
    try { return applySuccess(state, fx.payload, meta); } catch { return applyError(state, 'schema_error', meta); }
  }
  return applyError(state, 'schema_error', meta);
}

// 오류 유형별 상태 설명과 사용자가 취할 다음 조치(서로 다르게 표시)
export const ERROR_INFO = {
  timeout: { label: '응답 지연', what: '데이터 소스가 제한 시간 안에 응답하지 않았습니다.', next: '잠시 뒤 [다시 시도]를 누르세요. 계속되면 소스 상태 페이지를 확인하세요.' },
  auth: { label: '소스 거부 (401/403)', what: '데이터 소스가 이 요청을 거부했습니다(앱 로그인과 무관).', next: '소스의 접근 조건·주소가 바뀌었는지 확인하고 운영자에게 알려 주세요. 반복 재시도는 도움이 되지 않습니다.' },
  rate_limit: { label: '호출 제한', what: '데이터 소스가 요청 횟수 제한을 알렸습니다.', next: 'Retry-After에 표시된 시간만큼 기다린 뒤 다시 시도하세요.' },
  offline: { label: '오프라인', what: '네트워크에 연결할 수 없습니다.', next: '인터넷 연결을 확인한 뒤 [다시 시도]를 누르세요.' },
  schema_error: { label: '응답 형식 변경', what: '응답은 왔지만 기대한 형식이 아닙니다.', next: '값을 믿지 말고 운영자에게 알려 주세요. 재시도로 해결되지 않을 수 있습니다.' },
};

// 실제 소스 조회(서버리스·GitHub Action 공용). 실패는 error_code로 분류해 돌려준다.
export async function fetchLive(fetchImpl = fetch, now = () => new Date()) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), SOURCE.deadline_ms);
  try {
    let res;
    try { res = await fetchImpl(SOURCE.api_url, { signal: ac.signal, headers: { accept: 'application/json' } }); }
    catch (e) { return { ok: false, error_code: e && e.name === 'AbortError' ? 'timeout' : 'offline' }; }
    if (res.status === 401 || res.status === 403) return { ok: false, error_code: 'auth' };
    if (res.status === 429) return { ok: false, error_code: 'rate_limit', retry_after_seconds: Number(res.headers.get('retry-after')) || null };
    if (!res.ok) return { ok: false, error_code: 'schema_error' };
    let raw;
    try { raw = await res.json(); } catch { return { ok: false, error_code: 'schema_error' }; }
    const fetched_at = now().toISOString();
    const c = raw && raw.current, u = raw && raw.current_units;
    try {
      if (!c || typeof c.temperature_2m !== 'number' || typeof c.time !== 'string' || !u || typeof u.temperature_2m !== 'string') throw new TypeError('shape');
      // current.time은 timezone=Asia/Seoul 기준 오프셋 없는 시각 → +09:00을 붙여 ISO로 정규화
      const source_time = new Date(`${c.time}:00+09:00`).toISOString();
      const reading = { signal_id: SOURCE.signal_id, normalized_value: c.temperature_2m, unit: u.temperature_2m, source_name: SOURCE.source_name, source_url: SOURCE.api_url, source_time, fetched_at, record_timezone: TZ, record_date: kstDate(fetched_at) };
      validateReading(reading);
      return { ok: true, reading, raw };
    } catch { return { ok: false, error_code: 'schema_error' }; }
  } finally { clearTimeout(timer); }
}
