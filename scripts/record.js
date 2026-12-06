// 실제 소스를 한 번 조회해 public/data/state.json에 일별 기록으로 저장한다(GitHub Action·수동 공용).
// 실패하면 값·행은 그대로 두고 status만 stale/<error_code>로 기록한다. 기록을 임의로 만들거나 고치지 않는다.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { fetchLive, applySuccess, applyError, emptyState } from '../public/core.mjs';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'data', 'state.json');
const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : emptyState();
const r = await fetchLive();
const next = r.ok
  ? applySuccess(state, r.reading, { raw: r.raw })
  : applyError(state, r.error_code, { at: new Date().toISOString(), retry_after_seconds: r.retry_after_seconds });
writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
console.log(r.ok ? `saved ${r.reading.record_date} ${r.reading.normalized_value}${r.reading.unit}` : `error ${r.error_code} (last good kept)`);
process.exit(r.ok ? 0 : 1);
