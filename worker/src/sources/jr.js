// JR北海道：運行情報サイト（webunkou）が画面描画に使っている JSON
// area_01.json（札幌近郊エリア）1本に、全エリア・全線区の「本日／明日」の状態が入っている。
// 状態は 0：運休・遅延に関する情報なし、1：運休・30分以上の遅延・運転見合わせが発生、2：サービス時間外（深夜）。
// 遅れと運休の区別はない（値の意味は webunkou の js/common_area_operation.js と同じ）。
// あわせて主要3駅（札幌 091・新千歳空港 246・小樽 076）の時刻表リアルタイム JSON（*_now.json）を取得し、
// 線区ごとの5分以上の遅れ本数・最大遅れ分数・運休本数を補足する（信号色は area_01.json のまま）。
import { getConditional } from "../http.js";

const BASE = "https://www3.jrhokkaido.co.jp/webunkou/";

// 来訪者の移動に関わる線区だけを載せる。key は senkuStatus / areaStatus のキー、id は webunkou の線区番号
const LINES = [
  { id: "airport", name: "快速エアポート", key: "airport", from: "senkuStatus", senku: "02" },
  { id: "hakochise", name: "函館線・千歳線（札幌近郊）", key: "hakochise", from: "senkuStatus", senku: "03" },
  { id: "gakuen", name: "学園都市線", key: "gakuen", from: "senkuStatus", senku: "04" },
  { id: "express", name: "特急列車（北斗・カムイ など）", key: "express", from: "senkuStatus", senku: "01" },
  { id: "shinkansen", name: "北海道新幹線", key: "shin", from: "areaStatus", senku: "24" },
];

// 30分未満の遅れ・運休を補足する主要3駅（札幌・新千歳空港・小樽）
const STATIONS = ["091", "246", "076"];
const AIRPORT_TRAIN = /^[345][89]\d{2}M$/;
const MIN_DELAY = 5; // 公式時刻表と同じ5分以上を遅れとして数える

const toStatus = (v) => ({ 0: "normal", 1: "delay", 2: "offhours" })[v] || "unknown";

// *_now.json の1列車を LINES の id に対応付ける
function lineOf(stationKey, train) {
  if (train.senku === "00") return "express";
  if (train.senku === "12") return "gakuen";
  if (train.senku === "06") return "hakochise";
  if (train.senku === "05") {
    return stationKey === "246" || AIRPORT_TRAIN.test(String(train.cbango || "")) ? "airport" : "hakochise";
  }
  return null;
}

// 3駅の *_now.json から線区ごとの { delayed, max_delay, cancelled } を集計する
// 複数駅を直通する列車は列車番号（cbango）で重複を除く
function summarizeStations(stationBodies) {
  const byLine = new Map();
  for (const id of ["airport", "hakochise", "gakuen", "express"]) {
    byLine.set(id, { delayed: new Map(), cancelled: new Set() });
  }
  for (const { key, body } of stationBodies) {
    for (const t of Array.isArray(body?.today) ? body.today : []) {
      const id = lineOf(key, t);
      if (!id || !t.cbango) continue;
      const bucket = byLine.get(id);
      if (t.status === 0 || t.status === 2) {
        bucket.cancelled.add(t.cbango);
      } else if (t.status === 1 && t.runStatus !== 0 && Number(t.chien) >= MIN_DELAY) {
        const prev = bucket.delayed.get(t.cbango) || 0;
        if (t.chien > prev) bucket.delayed.set(t.cbango, Number(t.chien));
      }
    }
  }
  const out = {};
  for (const [id, b] of byLine) {
    const delays = [...b.delayed.values()];
    out[id] = {
      delayed: delays.length,
      max_delay: delays.length ? Math.max(...delays) : 0,
      cancelled: b.cancelled.size,
    };
  }
  return out;
}

export async function fetchJr({ cache = null, prev = null } = {}) {
  // 旧形式の http_cache（直下に etag/last_modified）も area 用として受け入れる
  const areaCache = cache?.area || (cache?.etag || cache?.last_modified ? cache : null);
  const stCaches = cache?.stations || {};

  const areaPromise = getConditional(`${BASE}json/area/area_01.json`, { type: "json", cache: areaCache });
  // 駅 *_now.json は補足情報なので、個別失敗しても area_01.json の取得全体は落とさない
  const stationPromises = STATIONS.map((key) =>
    getConditional(`${BASE}json/timetable/now/${key}_now.json`, { type: "json", cache: stCaches[key] || null })
      .then((res) => ({ key, ok: true, res }))
      .catch(() => ({ key, ok: false, res: null }))
  );

  const [areaRes, ...stResults] = await Promise.all([areaPromise, ...stationPromises]);

  const allStationsNotMod = stResults.every((s) => s.ok && s.res.notModified);
  const nextStCaches = {};
  for (const s of stResults) {
    if (s.ok && s.res.cache) nextStCaches[s.key] = s.res.cache;
    else if (stCaches[s.key]) nextStCaches[s.key] = stCaches[s.key];
  }
  const nextCache = {};
  if (areaRes.cache) nextCache.area = areaRes.cache;
  if (Object.keys(nextStCaches).length) nextCache.stations = nextStCaches;
  const http_cache = Object.keys(nextCache).length ? nextCache : null;

  // area_01.json も3駅もすべて 304 なら前回データを丸ごと再利用
  if (areaRes.notModified && allStationsNotMod) {
    return { notModified: true, ...(http_cache ? { http_cache } : {}) };
  }

  let source_time;
  let items;
  let warnings = [];
  if (areaRes.notModified && Array.isArray(prev?.items)) {
    source_time = prev.source_time ?? null;
    items = prev.items.map(({ live: _oldLive, ...rest }) => ({ ...rest }));
  } else {
    const data = areaRes.notModified
      ? (await getConditional(`${BASE}json/area/area_01.json`, { type: "json" })).body
      : areaRes.body;
    if (!data.today || !data.tomorrow) throw new Error("JR: 想定外の形式");
    items = LINES.map((l) => ({
      id: l.id,
      name: l.name,
      status: toStatus(data.today[l.from]?.[l.key]),
      tomorrow: toStatus(data.tomorrow[l.from]?.[l.key]),
      url: `${BASE}senku.html?id=${l.senku}`,
    }));
    // キー名が変わると unknown になる。全線区の本日の状態が読めなければ失敗扱い（前回のデータを残す）、一部（明日を含む）が読めなければ警告だけ出す
    const unknown = items.filter((i) => i.status === "unknown" || i.tomorrow === "unknown");
    if (items.every((i) => i.status === "unknown")) throw new Error("JR: 線区の状態が1つも読めない");
    source_time = data.time || null; // 例「2026年10月25日 19時56分現在」
    warnings = unknown.map((i) => `JR: ${i.name} の状態が読めない`);
  }

  // 3駅の集計：全駅 304 なら前回の live を引き継ぐ。一部だけ 304・他が 200 のときは 304 の駅だけ取り直して3駅合算する
  let liveByLine = null;
  if (allStationsNotMod) {
    liveByLine = Object.fromEntries((prev?.items || []).filter((i) => i.live).map((i) => [i.id, i.live]));
  } else {
    const stationBodies = await Promise.all(
      stResults.map(async (s) => {
        if (!s.ok) return null;
        if (!s.res.notModified) return { key: s.key, body: s.res.body };
        try {
          const fresh = await getConditional(`${BASE}json/timetable/now/${s.key}_now.json`, { type: "json" });
          if (fresh.cache) nextStCaches[s.key] = fresh.cache;
          return { key: s.key, body: fresh.body };
        } catch {
          return null;
        }
      })
    );
    const valid = stationBodies.filter(Boolean);
    if (valid.length) liveByLine = summarizeStations(valid);
  }

  if (liveByLine) {
    items = items.map((i) => (liveByLine[i.id] ? { ...i, live: liveByLine[i.id] } : i));
  }

  return {
    source_time,
    items,
    warnings,
    ...(http_cache ? { http_cache } : {}),
  };
}
