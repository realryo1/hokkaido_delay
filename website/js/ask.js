// AIに聞く：今の運行状況・選んだ便・手元の時刻表から質問文を組み、ChatGPT・Claude を開くか、質問文をコピーする（plan.js が呼ぶ）
// ChatGPT・Claude は URL の ?q= で質問文を入力欄に入れる（各社とも非公式の仕様で、変わったらここの TARGETS を直す）。
// Gemini などは ?q= が効かないので、コピーして貼ってもらう
import { esc, md } from "./util.js";
import { judgeAll } from "./summary.js";

const TARGETS = { chatgpt: "https://chatgpt.com/?q=", claude: "https://claude.ai/new?q=" };
// ?q= に載せる URL の長さの上限の目安（各社の上限は確かめていない）。超えたらコピーしてから、質問文なしで開く
const MAX_URL = 12000;
const SITE = "https://realryo1.github.io/hokkaido_delay/";
const STALE_MIN = 20; // main.js と同じ。これより古ければ「更新が止まっている可能性」と書く
const WEEK = "日月火水木金土";
const KIND = { cancelled: "欠航", delayed: "遅れ", diverted: "引き返し等" };
const AIRPORTS = { airport: "新千歳空港", okadama: "丘珠空港" };
const FERRY = { silverferry: "シルバーフェリー", sunflower: "さんふらわあ", snf: "新日本海フェリー" };
const HOKKAIDO_PORTS = ["苫小牧", "苫小牧東", "小樽"];

const $flight = document.getElementById("plan-flight");
const $ask = document.getElementById("plan-ask");
const $msg = document.getElementById("plan-ask-msg");
const $preview = document.getElementById("plan-ask-text");

const pad = (n) => String(n).padStart(2, "0");
const clock = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

// 選べる便：新千歳・丘珠の出発便のうち、欠航・遅れ・引き返し等（出発済みは除く）。value は「空港:便名:定刻」
function flightsOf(data) {
  const sv = data?.services || {};
  return Object.keys(AIRPORTS).flatMap((id) =>
    sv[id]?.ok
      ? (sv[id].flights || [])
          .filter((f) => f.dir === "departure" && KIND[f.kind])
          .map((f) => ({ ...f, airport: id, key: `${id}:${f.flight}:${f.scheduled}` }))
      : []
  );
}
const flightLabel = (f) => `${f.scheduled} ${f.flight} ${f.place}行き ${KIND[f.kind]}`;
// 便は日付つきで書く（夜中に「18:00発」とだけ書くと、AI が今日の夕方の便と取り違える）。日付のない丘珠は時刻だけ
function flightText(f) {
  if (!f) return "乗る予定だった便：未選択";
  const late = f.kind === "delayed" && f.estimated ? `（見込み ${f.estimated}発${f.delay_min ? `、${f.delay_min}分遅れ` : ""}）` : "";
  const when = f.date ? `${md(f.date)} ${f.scheduled}` : f.scheduled;
  return `乗る予定だった便：${AIRPORTS[f.airport]} ${when}発 ${f.flight}（${f.airline}）${f.place}行き：${KIND[f.kind]}${late}`;
}
// 夜（21時〜5時）は、移動より先に今夜どこで過ごすかを決める必要がある
const isNight = (min) => min >= 21 * 60 || min < 5 * 60;

// 空港の便の数（平常でないときだけ）
function airportLines(sv) {
  return Object.entries(AIRPORTS).flatMap(([id, name]) => {
    const s = sv[id];
    if (!s?.ok) return [];
    const parts = (s.groups || [])
      .filter((g) => g.status !== "normal")
      .map((g) => {
        const n = [g.cancelled && `欠航${g.cancelled}`, g.diverted && `引き返し等${g.diverted}`, g.delayed_30 && `30分以上の遅れ${g.delayed_30}`];
        return `${g.name} ${g.total}便中 ${n.filter(Boolean).join("・") || "遅れあり"}`;
      });
    // 日付が変わってもしばらく前日の一覧が出るので、便の日付があればそれを書く
    const date = (s.flights || []).find((f) => f.date)?.date;
    return parts.length ? [`${name}（${date ? `${md(date)}の` : ""}発着便）：${parts.join("／")}`] : [];
  });
}
// 高速道路の大きな規制（通行止・チェーン規制など）
function roadLines(sv) {
  const s = sv.expressway;
  if (!s?.ok) return [];
  return (s.roads || []).flatMap((r) =>
    (r.items || []).filter((i) => i.major).map((i) => `${r.name}：${i.section || ""} ${i.label}${i.reason ? `（${i.reason}）` : ""}`)
  );
}
// フェリーの北海道発の便で、お知らせに出ている欠航・遅れ（今日のもう出た時刻の便は除く）
function ferryNoticeLines(sv, today, now) {
  return Object.entries(FERRY).flatMap(([id, name]) => {
    const s = sv[id];
    if (!s?.ok) return [];
    const list = id === "snf" ? (s.notices || []).flatMap((n) => n.sailings || []) : s.sailings || [];
    return list
      .filter((x) => HOKKAIDO_PORTS.includes(x.from) && x.status !== "normal" && (x.date > today || (x.date === today && x.time >= now)))
      .map((x) => `${name} ${md(x.date)} ${x.time} ${x.from}発 ${x.to}行き：${x.label}${x.source === "llm" ? "（AIが読んだお知らせ）" : ""}`);
  });
}

// 行き先ごとのまとめ（summary.js）から、平常でないものを行き先ごとに（bad）、平常・取得できずは1行ずつに（rest）まとめる。
// 札幌市内（地下鉄）は帰り方にほとんど関わらないので入れない
function statusLines(sv) {
  const out = [];
  const normal = [];
  const unknown = [];
  for (const g of judgeAll(sv).filter((g) => g.id !== "subway")) {
    const bad = [];
    for (const c of g.chips) {
      if (c.st === "normal" || c.st === "offhours") normal.push(c.name);
      else if (c.st === "unknown") unknown.push(c.name);
      else bad.push(`${c.name} ${c.text}`);
    }
    if (bad.length) out.push(`${g.name}：${bad.join("、")}`);
  }
  const rest = [];
  if (normal.length) rest.push(`平常（または時間外）：${[...new Set(normal)].join("、")}`);
  if (unknown.length) rest.push(`取得できず：${[...new Set(unknown)].join("、")}`);
  return { bad: out, rest };
}

// 質問文。ctx は plan.js から（now：{ date, min, ms }、place：今いる場所、leave：出られる時刻（入力したときだけ）、ferries・access：手元の時刻表と行き方）
function buildPrompt(data, flight, ctx) {
  const { date, min } = ctx.now;
  const wd = WEEK[new Date(`${date}T12:00:00Z`).getUTCDay()];
  const L = [];
  L.push("北海道で飛行機が欠航・遅延しました。本州へ帰る方法を一緒に考えてください。", "");
  L.push("# 今");
  L.push(`${+date.slice(0, 4)}年${md(date).replace("/", "月")}日（${wd}）${clock(min)}（日本時間）${isNight(min) ? "。夜中です" : ""}`);
  L.push(`今いる場所：${ctx.place}${ctx.leave ? `（${ctx.leave}に出られる）` : ""}`);
  L.push(flightText(flight));
  L.push("");

  const sv = data?.services;
  if (sv) {
    const t = data.updated_at?.slice(11, 16) || "";
    const age = (ctx.now.ms - Date.parse(data.updated_at)) / 60000;
    const note = data.sample ? "。※サンプルデータで、実際の状況ではありません" : age < STALE_MIN ? "" : "。更新が止まっている可能性があります";
    L.push(`# 運行状況（非公式のまとめサイト、${t}時点${note}）`);
    const { bad, rest } = statusLines(sv);
    for (const line of [...airportLines(sv), ...bad, ...roadLines(sv), ...ferryNoticeLines(sv, date, clock(min)), ...rest]) L.push(`- ${line}`);
  } else {
    L.push("# 運行状況", "- 取得できませんでした。各社の公式サイトで確かめる必要があります");
  }
  L.push("");

  L.push("# 手元の時刻表（公式から写したもの。2026-10-26確認。冬ダイヤ・定期検査で変わることがある）");
  for (const line of [...ctx.ferries, ...ctx.access]) L.push(`- ${line}`);
  L.push("");

  // 夜は今夜の過ごし方を先頭に。昼は最後に宿が要るかを聞く
  const asks = [
    "航空会社への連絡（振替・払い戻し）で、まず何をすればよいか",
    "翌日以降の便、別の空港（函館・旭川など）、JRと新幹線（新函館北斗から）、フェリーを、「何時までに何をすれば間に合うか」とおおよその費用・リスクで比べて",
    "宿を取る必要があるか",
  ];
  if (isNight(min)) {
    asks.splice(2, 1);
    asks.unshift("今夜どこで過ごすか（まだ決まっていなければ、宿の取り方、空港や駅で夜を明かせるか、この時間に動けるか）を最初に");
  }
  asks.push("ここにない時刻や運行状況は推測で書かず、公式サイトで確かめるよう案内して");
  L.push("# お願い", ...asks.map((s, i) => `${i + 1}. ${s}`));
  L.push("答える前に、帰る先・人数・荷物・予算など、足りない情報を私に聞いてください。");
  L.push("");
  L.push(`出典：${SITE}`);
  return L.join("\n");
}

// getContext は plan.js が今の入力から質問文の材料を返す関数。返す関数（refresh）は描き直すたびに呼ぶ
export function initAsk(getContext) {
  if (!$flight || !$ask) return { setData() {}, refresh() {} };
  let data = null;
  let flights = [];
  const prompt = () => buildPrompt(data, flights.find((f) => f.key === $flight.value), getContext());

  // 便の一覧。取得のたびに作り直し、選んでいた便がまだあれば選んだままにする
  function fillFlights() {
    const keep = $flight.value;
    flights = flightsOf(data);
    const opts = Object.entries(AIRPORTS)
      .map(([id, name]) => {
        const list = flights.filter((f) => f.airport === id);
        return list.length
          ? `<optgroup label="${esc(name)}">${list.map((f) => `<option value="${esc(f.key)}">${esc(flightLabel(f))}</option>`).join("")}</optgroup>`
          : "";
      })
      .join("");
    $flight.innerHTML = `<option value="">一覧にない</option>${opts}`;
    $flight.value = flights.some((f) => f.key === keep) ? keep : "";
  }

  // リンクの行き先と、見せる質問文を今の内容にする
  function refresh() {
    const text = prompt();
    $preview.textContent = text;
    for (const $a of $ask.querySelectorAll("a[data-ask]")) {
      const url = TARGETS[$a.dataset.ask] + encodeURIComponent(text);
      $a.href = url.length <= MAX_URL ? url : TARGETS[$a.dataset.ask].replace(/\/?\?q=$/, "/");
      $a.dataset.long = url.length > MAX_URL ? "1" : "";
    }
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  const say = (s) => ($msg.textContent = s);

  // 押した時点の時刻で作り直してから開く（click の中で href を変えれば、その行き先へ移る）。
  // 長すぎて ?q= に載せられないときは、コピーしてから質問文なしで開く
  $ask.addEventListener("click", async (ev) => {
    const $b = ev.target.closest("[data-ask]");
    if (!$b) return;
    refresh();
    const isCopy = $b.dataset.ask === "copy";
    if (!isCopy && !$b.dataset.long) return;
    const ok = await copy(prompt());
    // コピーできなければ、質問文を開いて手で選んでもらう（iframe でクリップボードが許されていないときなど）
    if (!ok) $preview.closest("details").open = true;
    if (isCopy) say(ok ? "コピーしました。使うAIに貼り付けてください。" : "コピーできませんでした。下の質問文を選んでコピーしてください。");
    else say(ok ? "質問文が長いのでコピーしました。開いた画面に貼り付けてください。" : "質問文が長いので、下の質問文をコピーして貼り付けてください。");
  });
  $flight.addEventListener("change", refresh);

  return {
    setData(d) {
      data = d;
      fillFlights();
      refresh();
    },
    refresh,
  };
}
