// 事業者サイトへの取得で共通に使う設定
// User-Agent はブラウザを装わず、プロジェクト名と連絡先（公開サイトの URL）を明記する
export const USER_AGENT =
  "hokkaido-delay/0.1 (+https://realryo1.github.io/hokkaido_delay/; unofficial fan project; 5min interval)";

// 1つの事業者が応答しなくても全体が止まらないよう、取得ごとに上限時間を設ける
const TIMEOUT_MS = 8000;

// 日本時間の ISO 文字列（例 2027-02-06T10:30:00+09:00）
export function jstIso(date = new Date()) {
  const t = new Date(date.getTime() + 9 * 3600 * 1000);
  return `${t.toISOString().slice(0, 19)}+09:00`;
}

function parseBody(text, type) {
  // JR北海道の JSON は先頭に BOM が付いている
  return type === "json" ? JSON.parse(text.replace(/^\uFEFF/, "")) : text;
}

function toJstIso(httpDate) {
  const lm = Date.parse(httpDate);
  return Number.isFinite(lm) ? jstIso(new Date(lm)) : null;
}

function buildCache(etag, lastModified) {
  const out = {};
  if (etag) out.etag = etag;
  if (lastModified) out.last_modified = lastModified;
  return Object.keys(out).length ? out : null;
}

// withDate: true で { body, lastModified }（Last-Modified ヘッダーを日本時間の ISO 文字列にしたもの。ないときは null）を返す
export async function get(url, { type = "text", withDate = false } = {}) {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: type === "json" ? "application/json" : "text/html" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  const body = parseBody(await res.text(), type);
  if (!withDate) return body;
  return { body, lastModified: toJstIso(res.headers.get("Last-Modified")) };
}

// 条件付きリクエスト（If-None-Match / If-Modified-Since）付きで取得する
// cache には前回の { etag, last_modified } を渡す（初回は null）
// useEtag: false のときは Last-Modified のみ使う（Apache の -gzip 付き ETag 対策）
// 304 Not Modified のときは { notModified: true, body: null, lastModified, cache } を返す
export async function getConditional(url, { type = "text", cache = null, useEtag = true } = {}) {
  const headers = { "User-Agent": USER_AGENT, Accept: type === "json" ? "application/json" : "text/html" };
  if (useEtag && cache?.etag) headers["If-None-Match"] = cache.etag;
  if (cache?.last_modified) headers["If-Modified-Since"] = cache.last_modified;
  const hasCondition = Boolean((useEtag && cache?.etag) || cache?.last_modified);

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 304 && hasCondition) {
    await res.body?.cancel?.().catch(() => {});
    const rawLm = res.headers.get("Last-Modified") || cache?.last_modified || null;
    const rawEtag = useEtag ? res.headers.get("ETag") || cache?.etag || null : null;
    return { notModified: true, body: null, lastModified: toJstIso(rawLm), cache: buildCache(rawEtag, rawLm) };
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  const rawLm = res.headers.get("Last-Modified");
  const rawEtag = useEtag ? res.headers.get("ETag") : null;
  const body = parseBody(await res.text(), type);
  return { notModified: false, body, lastModified: toJstIso(rawLm), cache: buildCache(rawEtag, rawLm) };
}
