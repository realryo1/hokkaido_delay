// 飛行機が止まったら？：フェリーで本州へ渡る経路の案内（札幌・新千歳・小樽にいる場合に分ける）
// 時刻表と所要時間は公式の案内（index.html の出典）から手で写したもの。事業者サイトへは取りに行かない。
// 運行情報（main.js が取得した JSON）が届いたら、フェリー・バスの今の状況を重ねる。
// 「AIに聞く」（ask.js）には、今いる場所・出る時刻・時刻表を質問文の材料として渡す。
import { esc, md, badge, scrollBehavior } from "./util.js";
import { initTablist, selectTab } from "./tabs.js";
import { initAsk } from "./ask.js";

// 時刻表と計算・描画を用意し、運行情報を重ねる関数を返す（main.js が JSON を取得するたびに呼ぶ）
export function initPlan() {
  // シルバーフェリー 苫小牧発 → 八戸着（公式「航路・時刻」2026-10-26 確認）。定期検査・代船の期間は変わることがある
  // shuttle：八戸港フェリーターミナル → 本八戸駅のシャトルバス（南部バス）。朝の2本だけ
  const SILVER = [
    { time: "05:00", ship: "シルバーブリーズ", arrive: "13:30", nextDay: false, shuttle: null },
    { time: "09:30", ship: "シルバーエイト", arrive: "18:00", nextDay: false, shuttle: null },
    { time: "21:15", ship: "シルバープリンセス", arrive: "04:45", nextDay: true, shuttle: "05:40発 → 本八戸駅 05:55着" },
    { time: "23:59", ship: "シルバーティアラ", arrive: "07:30", nextDay: true, shuttle: "08:05発 → 本八戸駅 08:25着" },
  ];
  // 高速とまこまい号（北海道中央バス）のフェリーターミナル行き（2026年7月1日更新の夏ダイヤ）。
  // 苫小牧駅前からも乗れる（中央バスの時刻表の注意書き※1）。冬ダイヤで変わることがある
  const BUSES = [
    { sapporo: "15:00", station: "16:41", terminal: "16:55" },
    { sapporo: "16:00", station: "17:41", terminal: "17:55" },
    { sapporo: "17:50", station: "19:31", terminal: "19:45" },
    { sapporo: "20:15", station: "21:56", terminal: "22:10" },
    { sapporo: "21:15", station: "22:56", terminal: "23:10" },
  ];
  // 新日本海フェリー 小樽発（公式「時刻表・運航スケジュール」2026-10-26 確認）。days は運航する曜日（0 = 日曜）。
  // 運航日が変則になることがある。bus：小樽駅前・小樽築港駅北口からの連絡バス（中央バス ぱるて築港線、公式「のりば・アクセス」）
  const SNF = [
    {
      time: "16:45",
      to: "新潟",
      arrive: "09:15",
      days: [1, 2, 3, 4, 5, 6],
      bus: "小樽駅前 15:29発（約30分）／小樽築港駅北口 15:52発（平日）・15:47発（土日祝）",
    },
    { time: "23:30", to: "舞鶴", arrive: "21:15", days: [0, 1, 2, 3, 4, 5, 6], bus: "小樽駅前 21:00発（約30分）／小樽築港駅北口 21:20発" },
  ];

  // 行の色（delay.css の .dl-ship--*）。シルバーフェリーは船ごと、新日本海フェリーは船が日によって違うので行き先ごと
  const SHIP_CLASS = {
    シルバープリンセス: "princess",
    シルバーティアラ: "tiara",
    シルバーブリーズ: "breeze",
    シルバーエイト: "eight",
    新潟: "snf-niigata",
    舞鶴: "snf-maizuru",
  };

  // 新千歳空港 → 苫小牧西港フェリーターミナルの目安（分）
  const JR_MIN = 30; // JR 新千歳空港 →（南千歳で乗り継ぎ）→ 苫小牧（新千歳空港の公式「約30分」）
  const WAIT_MIN = 30; // 列車の待ち時間の余裕（JR の時刻は見ていないため）
  const TAXI_MIN = 15; // 苫小牧駅 → フェリーターミナル タクシー（シルバーフェリー公式「約15分」）
  const SILVER_BEFORE = 60; // 乗船開始は出港の約1時間前（シルバーフェリー公式 FAQ）。それまでにターミナルに着く
  const CHITOSE_TRAVEL = JR_MIN + WAIT_MIN + TAXI_MIN;
  const OTARU_TAXI = 10; // 小樽駅 → 小樽フェリーターミナル タクシー（新日本海フェリー公式「約10分」）
  const SNF_BEFORE = 60; // 出港の60分前までにターミナルへ（新日本海フェリー公式。繁忙期は90分前）
  const SHOW = 2; // 表示する便の数（直近の2便）

  // 港までの行き方（HTML。手で書いた定数なのでエスケープしない）
  const WAYS = {
    sapporoSilver: [
      "北海道中央バス 高速とまこまい号（フェリーターミナル行きの便）札幌駅前 → フェリーターミナル 約1時間51分",
      "JR 札幌駅 → 苫小牧駅 → タクシー約15分／道南バス約20分",
    ],
    sapporoSnf: ["JR か高速おたる号で小樽へ"],
    chitose: [
      "JR 新千歳空港 →（南千歳で乗り継ぎ・約30分）→ 苫小牧駅 → タクシー約15分／道南バス約20分",
      "苫小牧駅前からは、高速とまこまい号のフェリーターミナル行きにも乗れます（約14分・280円、1日5本）",
    ],
    otaru: [
      "<b>JR小樽駅から</b><br>タクシー約10分／連絡バス（中央バス ぱるて築港線、小樽駅前 4番のりば、約30分・240円）",
      "<b>JR小樽築港駅・ウイングベイから</b><br>徒歩約20分／タクシー約5分／連絡バス（北口、約10分）",
    ],
  };
  // 作者の経験からの参考情報（公式の案内ではない）
  const OTARU_TIP =
    "小樽築港周辺にいる場合、徒歩で良いと思います。雪ミク会場側から出て北に歩くだけ。道中はめっちゃ倉庫・工場という感じ。ただ、足元は正直悪いのでキャリーケースでは微妙かも。";
  const PLACE = { sapporo: "札幌", chitose: "新千歳空港", otaru: "小樽・小樽築港・ウイングベイ" };

  const $time = document.getElementById("plan-time");
  const $now = document.getElementById("plan-now");
  const $tree = document.getElementById("plan-tree");
  const $from = document.querySelector(".dl-plan__from");
  const $origins = [...$from.querySelectorAll(".dl-plan__origin")];
  if (!$time || !$tree) return () => {};
  // 選ぶとこの端末に覚えるので、←→ で移るだけでは選ばない（tabs.js）
  initTablist($from);

  const pad = (n) => String(n).padStart(2, "0");
  const toMin = (hhmm) => +hhmm.slice(0, 2) * 60 + +hhmm.slice(3, 5);
  const fmt = (min) => {
    const m = ((min % 1440) + 1440) % 1440;
    return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
  };
  // 日本時間の「今日」の日付と、0時からの分（?sample 時はサンプルの更新時刻を基準にする）
  let fixedNow = null;
  let userEditedTime = false;
  const jstNow = () => {
    const t = new Date((fixedNow ?? Date.now()) + 9 * 3600 * 1000);
    return { date: t.toISOString().slice(0, 10), min: t.getUTCHours() * 60 + t.getUTCMinutes() };
  };
  const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const weekday = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay();
  const span = (min) => (min >= 60 ? `${Math.floor(min / 60)}時間${min % 60 ? `${min % 60}分` : ""}` : `${min}分`);
  const DAY = ["今日", "明日", "明後日", "3日後"];

  // ---------- 運行情報（main.js から） ----------
  let silver = null; // services.silverferry
  let snf = null; // services.snf
  let tomakomai = null; // services.chuobus.groups の tomakomai

  // シルバーフェリーの便の今の状況。お知らせから読んだ便ごとの状況があればそれを、なければトップの状態を使う
  // 正規表現で読んだ便（確かな情報）を優先し、なければ LLM が読んだ便
  // 状況は { status, label }（まだ届いていなければ null）。バッジと「AIに聞く」の質問文の両方で使う
  function silverState(s) {
    if (!silver) return null;
    if (!silver.ok) return { status: "unknown", label: "状況を取得できず" };
    const same = (silver.sailings || []).filter((x) => x.date === s.date && x.from === "苫小牧" && x.time === s.time);
    const hit = same.find((x) => x.source !== "llm") || same[0];
    if (hit) return { status: hit.status, label: hit.label };
    if (silver.status === "normal") return { status: "normal", label: "通常運航" };
    return { status: "delay", label: "欠航・遅延あり（公式で確認）" };
  }
  // 新日本海フェリーの小樽発の便の今の状況。お知らせから読んだ便にあればそれを、なければお知らせの有無を使う
  // 正規表現で読んだ便（確かな情報）を優先し、なければ LLM が読んだ便（出発港変更・正規表現で読めない書き方の欠航など）
  function snfState(s) {
    if (!snf) return null;
    if (!snf.ok) return { status: "unknown", label: "状況を取得できず" };
    const same = (snf.notices || [])
      .flatMap((n) => n.sailings || [])
      .filter((x) => x.date === s.date && x.from === "小樽" && x.time === s.time);
    const hit = same.find((x) => x.source !== "llm") || same[0];
    if (hit) return { status: hit.status, label: hit.label };
    return snf.status === "normal" ? { status: "normal", label: "お知らせなし" } : { status: "delay", label: "運航のお知らせあり（公式で確認）" };
  }
  const toBadge = (st) => (st ? badge(st.status, st.label) : "");
  const silverBadge = (s) => toBadge(silverState(s));
  const snfBadge = (s) => toBadge(snfState(s));
  // 高速とまこまい号の運休の有無（中央バスの RSS。どの便かまでは見ない）
  function busBadge() {
    if (!tomakomai) return "";
    if (!tomakomai.ok) return ` ${badge("unknown", "運休情報を取得できず")}`;
    return tomakomai.status === "normal" ? ` ${badge("normal", "運休情報なし")}` : ` ${badge("delay", "運休あり（中央バスで確認）")}`;
  }

  // ---------- 計算 ----------
  // base（出る時刻、今日の0時からの分）より後に出港する便を、今日から3日分の中から時刻順に SHOW 便
  function upcoming(list, base, today) {
    return [0, 1, 2]
      .flatMap((d) => {
        const date = addDays(today, d);
        return list
          .filter((s) => !s.days || s.days.includes(weekday(date)))
          .map((s) => ({ ...s, d, date, dep: d * 1440 + toMin(s.time) }));
      })
      .filter((s) => s.dep > base)
      .sort((a, b) => a.dep - b.dep)
      .slice(0, SHOW);
  }
  // 乗船開始までにターミナルに着く、いちばん遅い高速とまこまい号（出港の3時間前より前に着く便は出さない）。
  // from：何時以降に乗れるか（今日の0時からの分）。key：乗る停留所（sapporo＝札幌駅前、station＝苫小牧駅前）
  function lastBus(s, from, key) {
    return BUSES.filter((b) => {
      const t = s.d * 1440 + toMin(b.terminal);
      return t <= s.dep - SILVER_BEFORE && t >= s.dep - 180 && s.d * 1440 + toMin(b[key]) >= from;
    }).pop();
  }
  // 会社名と行き先は上の港の枝にあるので、便は日時と船の名前（新日本海フェリーは行き先）だけ
  const silverTitle = (s) => `${DAY[s.d]}（${md(s.date)}）${s.time}発 ${s.ship}`;
  const silverArrive = (s) =>
    `八戸港 ${DAY[s.d + (s.nextDay ? 1 : 0)]} ${s.arrive}着／${s.shuttle ? `シャトルバス ${s.shuttle}` : "八戸駅へはタクシー約20分"}`;
  const snfTitle = (s) => `${DAY[s.d]}（${md(s.date)}）${s.time}発 ${s.to}行き`;
  const snfArrive = (s) => `${s.to}港 ${DAY[s.d + 1]} ${s.arrive}着`;

  // ---------- 樹形図（delay.css の .dl-tree） ----------
  // 今いる場所 → 港（行き方つき） → 便 → 着く港 の4段。枝は li の入れ子で、つなぐ線は CSS で描く
  const branch = (box, children = [], cls = "") =>
    `<li${cls ? ` class="${cls}"` : ""}>${box}${children.length ? `<ul>${children.join("")}</ul>` : ""}</li>`;
  // ways・extra は HTML（呼ぶ側でエスケープ済み）
  const port = ({ name, warn, ferry, ways, extra }, sailings) =>
    branch(
      `<div class="dl-tree__box dl-tree__box--port">
        <span class="dl-tree__name">${esc(name)}へ</span>${warn ? `<span class="dl-plan__warn">（${esc(warn)}）</span>` : ""}
        <span class="dl-tree__sub">${esc(ferry)}</span>
        <ul class="dl-tree__ways">${ways.map((w) => `<li>${w}</li>`).join("")}</ul>${extra || ""}
      </div>`,
      sailings
    );
  // 便の枝：便の色（船ごと・行き先ごと）で塗り、子の枝に着く港を出す。間に合わない便は薄くする。lines は HTML（呼ぶ側でエスケープ済み）
  const sailing = ({ title, live, lines, late, ship, arrive }) =>
    branch(
      `<div class="dl-tree__box dl-tree__ship">
        <span class="dl-tree__name">${esc(title)}</span>${live || ""}
        ${lines
          .filter(Boolean)
          .map((l) => `<span class="dl-tree__line">${l}</span>`)
          .join("")}
      </div>`,
      [branch(`<div class="dl-tree__box dl-tree__box--arrive">${esc(arrive)}</div>`)],
      `dl-ship dl-ship--${esc(SHIP_CLASS[ship] || "other")}${late ? " is-late" : ""}`
    );
  const verdict = (leaveBy, base, where) =>
    leaveBy >= base
      ? `<strong>間に合う目安</strong>：${esc(where)}を ${esc(fmt(leaveBy))} までに出発（あと ${esc(span(leaveBy - base))}）`
      : `<strong>間に合わない目安</strong>：${esc(where)}を ${esc(fmt(leaveBy))} までに出る必要があります`;
  // 深夜・早朝は JR が走っていない時間帯がある（JR の時刻は見ていないので、幅を広めにとって注意だけ出す）
  const nightNote = (leaveBy) => {
    const m = ((leaveBy % 1440) + 1440) % 1440;
    return m >= 23 * 60 || m < 6 * 60
      ? `<span class="dl-plan__night">深夜・早朝は JR が走っていない時間帯があります。始発・終電を確かめるか、タクシーなどを考えてください。</span>`
      : "";
  };

  function sapporo(base, today) {
    const silverRows = upcoming(SILVER, base, today).map((s) => {
      const bus = lastBus(s, base, "sapporo");
      return sailing({
        title: silverTitle(s),
        ship: s.ship,
        live: silverBadge(s),
        late: !bus,
        lines: [
          bus
            ? `<strong>間に合う目安</strong>：札幌駅前 ${esc(bus.sapporo)}発の高速とまこまい号（フェリーターミナル ${esc(bus.terminal)}着）${busBadge()}`
            : "高速とまこまい号では間に合いません（JR で苫小牧駅へ行き、タクシーなど）",
        ],
        arrive: silverArrive(s),
      });
    });
    // 札幌〜小樽の所要時間は公式の数字がないので、計算はせずに小樽からの行き方を示す
    const snfRows = upcoming(SNF, base, today).map((s) =>
      sailing({
        title: snfTitle(s),
        ship: s.to,
        live: snfBadge(s),
        lines: [`小樽へ移動し、連絡バス（${esc(s.bus)}）かタクシーでターミナルへ。出港の60分前まで`],
        arrive: snfArrive(s),
      })
    );
    return [
      port({ name: "苫小牧西港", warn: "東港ではない！", ferry: "シルバーフェリー（八戸行き）", ways: WAYS.sapporoSilver }, silverRows),
      port(
        {
          name: "小樽港",
          ferry: "新日本海フェリー（新潟・舞鶴行き）",
          ways: WAYS.sapporoSnf,
          extra: `<button type="button" class="dl-plan__jump" data-plan-go="otaru">小樽・小樽築港・ウイングベイからの行き方</button>`,
        },
        snfRows
      ),
    ];
  }

  function chitose(base, today) {
    const rows = upcoming(SILVER, base, today).map((s) => {
      const leaveBy = s.dep - SILVER_BEFORE - CHITOSE_TRAVEL; // 新千歳空港をこの時刻までに出れば間に合う
      const ok = leaveBy >= base;
      // 苫小牧駅に着いてから乗れるバス（JR と待ち時間の分だけ後）
      const bus = lastBus(s, base + JR_MIN + WAIT_MIN, "station");
      return sailing({
        title: silverTitle(s),
        ship: s.ship,
        live: silverBadge(s),
        late: !ok,
        lines: [
          verdict(leaveBy, base, "新千歳空港"),
          bus
            ? `バスなら：高速とまこまい号 苫小牧駅前 ${esc(bus.station)}発 → フェリーターミナル ${esc(bus.terminal)}着${busBadge()}`
            : "",
          ok ? nightNote(leaveBy) : "",
        ],
        arrive: silverArrive(s),
      });
    });
    return [port({ name: "苫小牧西港", warn: "東港ではない！", ferry: "シルバーフェリー（八戸行き）", ways: WAYS.chitose }, rows)];
  }

  function otaru(base, today) {
    const rows = upcoming(SNF, base, today).map((s) => {
      const leaveBy = s.dep - SNF_BEFORE - OTARU_TAXI; // 小樽駅をこの時刻までにタクシーで出れば間に合う
      return sailing({
        title: snfTitle(s),
        ship: s.to,
        live: snfBadge(s),
        late: leaveBy < base,
        lines: [verdict(leaveBy, base, "小樽駅（タクシー）"), `連絡バス：${esc(s.bus)}`],
        arrive: snfArrive(s),
      });
    });
    return [
      port(
        {
          name: "小樽港",
          ferry: "新日本海フェリー（新潟・舞鶴行き）",
          ways: WAYS.otaru,
          extra: `<p class="dl-plan__tip">${esc(OTARU_TIP)}</p>`,
        },
        rows
      ),
    ];
  }

  const PORTS = { sapporo, chitose, otaru };

  // ---------- 「AIに聞く」の質問文の材料（js/ask.js） ----------
  // フェリーは今いる場所によらず、両方の港の直近の便を渡す（行き方と合わせて AI が比べる）。状況は平常でないときだけ書く
  const askState = (st) => (st && st.status !== "normal" ? `【${st.label}】` : "");
  function askFerries(base, today) {
    const silverList = upcoming(SILVER, base, today).map(
      (s) => `${md(s.date)} ${s.time}発（八戸港 ${md(addDays(s.date, s.nextDay ? 1 : 0))} ${s.arrive}着）${askState(silverState(s))}`
    );
    const snfList = upcoming(SNF, base, today).map(
      (s) => `${md(s.date)} ${s.time}発 ${s.to}行き（${md(addDays(s.date, 1))} ${s.arrive}着）${askState(snfState(s))}`
    );
    return [
      `シルバーフェリー 苫小牧西港（東港ではない）発 八戸行き：${silverList.join("、")}。乗船開始は出港の約1時間前`,
      `新日本海フェリー 小樽港発：${snfList.join("、")}。出港の60分前までにターミナルへ`,
    ];
  }
  const ASK_ACCESS = [
    `札幌駅前→苫小牧西港フェリーターミナル：高速とまこまい号（フェリーターミナル行き）約1時間51分。札幌駅前発 ${BUSES.map((b) => b.sapporo).join("・")}`,
    `新千歳空港→苫小牧西港：JR（南千歳で乗り継ぎ）約${JR_MIN}分で苫小牧駅、タクシー約${TAXI_MIN}分`,
    `小樽駅→小樽港フェリーターミナル：タクシー約${OTARU_TAXI}分、連絡バス約30分`,
  ];
  const ask = initAsk(() => {
    const now = jstNow();
    const leave = userEditedTime && $time.value ? $time.value : null;
    return {
      now: { ...now, ms: fixedNow ?? Date.now() },
      place: PLACE[from],
      leave,
      ferries: askFerries(leave ? toMin(leave) : now.min, now.date),
      access: ASK_ACCESS,
    };
  });

  // ---------- 今いる場所（この端末に覚える） ----------
  const KEY = "hokkaido-delay-plan-from";
  let from = "sapporo";
  try {
    from = PORTS[localStorage.getItem(KEY)] ? localStorage.getItem(KEY) : from;
  } catch {
    // 読めなければ札幌から
  }
  function choose(id) {
    from = id;
    try {
      localStorage.setItem(KEY, id);
    } catch {
      // 保存できなくても、切り替えはできる
    }
    render();
  }

  function render() {
    const now = jstNow();
    const base = $time.value ? toMin($time.value) : now.min;
    if (!$time.value) $time.value = fmt(base);
    const $selected = $origins.find(($o) => $o.dataset.plan === from);
    selectTab($from, $selected);
    $tree.setAttribute("aria-labelledby", $selected.id);
    $tree.innerHTML = `<ul>${branch(
      `<div class="dl-tree__box dl-tree__box--from"><span class="dl-tree__name">${esc(PLACE[from])}</span><span class="dl-tree__sub">${esc(fmt(base))}に出る</span></div>`,
      PORTS[from](base, now.date)
    )}</ul>`;
    ask.refresh();
  }

  for (const $o of $origins) $o.addEventListener("click", () => choose($o.dataset.plan));
  // 札幌の枝の「小樽・小樽築港・ウイングベイからの行き方」は、小樽を選び直して木の先頭へ戻る（木は描き直すので外側で受ける）
  $tree.addEventListener("click", (ev) => {
    const $b = ev.target.closest("[data-plan-go]");
    if (!$b) return;
    choose($b.dataset.planGo);
    $tree.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
  });

  $time.addEventListener("input", () => {
    userEditedTime = true;
    render();
  });
  $now?.addEventListener("click", () => {
    userEditedTime = false;
    $time.value = "";
    render();
  });
  render();
  // main.js が運行情報を取得するたびに呼ぶ
  return (data) => {
    const nextFixed = data?.sample && data.updated_at ? Date.parse(data.updated_at) : null;
    if (nextFixed !== fixedNow) {
      fixedNow = Number.isFinite(nextFixed) ? nextFixed : null;
      if (!userEditedTime) $time.value = "";
    }
    const sv = data?.services || {};
    silver = sv.silverferry || null;
    snf = sv.snf || null;
    const g = sv.chuobus?.groups?.find((x) => x.id === "tomakomai");
    tomakomai = sv.chuobus ? { ok: sv.chuobus.ok && !!g, status: g?.status } : null;
    render();
    ask.setData(data);
  };
}
