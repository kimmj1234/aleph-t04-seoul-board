// 서버 측 조회 경로. 비밀키 없이 공개 API(Open-Meteo)를 호출하며, 저장은 하지 않는다.
import { fetchLive } from '../public/core.mjs';

export default async function handler(req, res) {
  const r = await fetchLive();
  res.setHeader('cache-control', 'no-store');
  res.status(200).json(r);
}
