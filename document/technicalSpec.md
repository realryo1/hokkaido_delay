# 北海道運行情報技術仕様書

本仕様書は、`hokkaido_delay`リポジトリの実装コード（`website/`・`worker/`・`tools/`・`.github/workflows/`）を正本として、システム全体のアーキテクチャ、データフロー、収集・判定・描画ロジック、デプロイ手順を記述したものです。

---

## 1. システム全体構成とデータフロー

ブラウザから交通事業者のサイトへ直接アクセスせず、Cloudflare WorkerのCronで5分ごとに収集した結果をWorkers KVへ1本のJSONとして保存し、静的サイトから配信API経由で読み込む構成です。

```
[交通事業者11社]
   ▲  5分ごと（毎時 :02, :07, ...）並行fetch（タイムアウト8秒）
   │
[Cloudflare Worker: sm27-delay] ──(フェリー異常時・本文変更時のみ)──▶ [Anthropic API: claude-haiku-5-5]
   │  scheduled() → collect() → addNotes() → KV put("status")
   ▼
[Workers KV: DELAY_KV (key: "status")]
   │  isolateメモリキャッシュ（60秒）
   ▼
[Cloudflare WAF (Rate Limiting: 10秒60回/IP)]
   │  GET https://delay.realryo1.com/status.json
   │  GET https://delay.realryo1.com/health（外部監視用）
   ▼
[静的フロントエンド: https://realryo1.github.io/hokkaido_delay/]
   └─ 1分間隔ポーリング（タブ表示中のみ）＋ visibilitychange復帰時再取得
```

### 設計原則

- **事業者への負荷固定**：閲覧者数にかかわらず、事業者サイトへのアクセスはCronの5分間隔のみ。
- **著作権・利用規約への配慮**：事業者の自由記述文（遅延理由の長文や案内文）は配信JSONおよび画面に出さず、状態・便名・時刻・区間などの事実のみを扱う。企業ロゴ画像は使用せず、配色のみで識別する。
- **オフラインキャッシュ禁止**：古い運行情報の表示を防ぐため、Service Workerは導入しない。
- **対応ブラウザ**：最新のSafari（iOS含む）とChromeを対象とし、npmポリフィルは読み込まない。

---

## 2. バックエンド仕様（`worker/`）

エントリポイントは`worker/src/index.js`、設定は`worker/wrangler.toml`。

### 2.1 Cron収集フロー（`scheduled`）

- スケジュール：`2-59/5 * * * *`（毎時`:02, :07, :12, ...`）。新千歳空港FISの更新（`:01, :06, ...`）直後を狙う。
- `worker/src/index.js`の`INTERVAL_MIN = 5`と同期させる必要がある。

処理手順：

1. `DELAY_KV.get("status", "json")`で前回のJSONを取得（取得失敗時は`null`）。
2. `collect(prev)`（`worker/src/collect.js`）で11事業者を`Promise.allSettled`により並行取得。
   - 前回成功時のデータ（`last_success_at`）があり、かつ前回の`meta.source_warnings`に該当しない事業者は、`prev.services[id].http_cache`（`etag`・`last_modified`）をソースへ渡す。
   - 成功時（200）：`ok: true`、`fetched_at: now`、`last_success_at: now`、`fail_count: 0`を設定。ソースが返した`warnings`は`meta.source_warnings`へ集約。
   - 未更新時（304 Not Modified）：前回のサービスデータを維持したまま`ok: true`、`fetched_at: now`、`last_success_at: now`、`fail_count: 0`とし、`http_cache`を更新。
   - 失敗時：`meta.source_errors`へ記録（メッセージ最大200文字）し、前回のサービスデータを維持したまま`ok: false`、`fetched_at: now`、`fail_count: prev + 1`とする（段階的縮退）。前回データがない場合は`last_success_at: null`。
3. `addNotes(env, next.services, prev?.services)`（`worker/src/notes.js`）を実行し、フェリー3社のお知らせに対するLLM要約・補足を付与。
   - 予期せぬ例外が発生した場合は`meta.source_errors`に`{ id: "llm", message }`を追加し、`meta.fallback_active = true`にして収集結果自体は保存する。
4. `next.next_update_at`に`event.scheduledTime + INTERVAL_MIN * 60000`のJST ISO文字列を設定。
5. `DELAY_KV.put("status", JSON.stringify(next))`で保存。

### 2.2 HTTPエンドポイント仕様（`fetch`）

公開ドメインは`delay.realryo1.com`（`workers_dev = false`）。WAFのRate Limitingルール（URI Pathが`/`・`/status.json`・`/health`に対し、IPごとに10秒間60回超過で10秒ブロック）がWorkerの手前で適用される。

| メソッド    | パス                        | 挙動                                                                                                                                |
| ----------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `OPTIONS` | 任意                        | 許可オリジンなら`204`＋CORSヘッダー、それ以外は`403`                                                                            |
| `GET`以外 | 任意                        | `405`（`{"error":"method not allowed"}`、`Cache-Control: no-store`）                                                          |
| `GET`     | `/health`                 | Origin・地域制限なし、CORSヘッダーなし。KVから状態を読み、正常なら`200`、異常またはKV空なら`503`                                |
| `GET`     | `/`または`/status.json` | 認証・地域判定のうえ、KVのJSONを返す（`200`、`Cache-Control: public, max-age=60, stale-while-revalidate=300`）。KV空なら`503` |
| `GET`     | その他                      | `404`（`{"error":"not found"}`、`Cache-Control: no-store`）                                                                   |

#### KV読み取りとメモリキャッシュ（`readStatus`）

- isolateメモリ上に`MEMO_MS = 60000`（60秒）キャッシュを保持する。
- KV読み取り失敗時はメモリ上の前回値へフォールバックする。

#### オリジン制限と地域制限

1. **ローカル判定**：リクエストURLのオリジンが`http(s)://(localhost|127.0.0.1)(:port)?`なら`local = true`とし、Origin制限・地域制限をバイパスする。
2. **許可オリジン（`allowedOrigin`）**：`Origin`ヘッダー（なければ`Referer`のオリジン）が`https://realryo1.github.io`またはローカルオリジンと一致すること。
3. **管理者IPバイパス（`ALLOW_IPS`）**：環境変数`ALLOW_IPS`（カンマ区切り）に`CF-Connecting-IP`が含まれ、かつ`!origin`（ブラウザ直接アクセス等）のときは、オリジン制限・地域制限をスキップして`200`（`Cache-Control: no-store`）でJSONを返す。
4. **地域判定（`inJapan`）**：
   - `request.cf?.country === "JP"`なら許可。
   - 国外判定時、クエリ`?lat=&lon=`が`JAPAN`矩形配列（北海道・本州/四国/小笠原・山口/島根西部・九州/五島/壱岐・対馬・沖縄/奄美/先島/大東の6矩形）のいずれかに含まれれば許可。
   - いずれも満たさない場合、CORSヘッダー付きで`403`（`{"error":"region"}`）を返す。

### 2.3 ヘルスチェック仕様（`/health`）

`health(data)`は以下の条件を評価し、`{ ok, updated_at, problems, notes }`を返す。`problems.length === 0`なら`200`、1件以上なら`503`。

- **503（`problems`）となる条件**：
  1. KVにデータが存在しない。
  2. `updated_at`からの経過時間が`HEALTH_STALE_MIN`（`INTERVAL_MIN * 3 + 2`＝17分）以上、またはパース不能。
  3. `meta.source_errors`に`services`外のID（例：`id: "llm"`）が含まれる（1回目から即異常）。
  4. 同一事業者で`fail_count >= 3`（`HEALTH_FAIL_COUNT`）。
  5. `meta.source_warnings`が1件以上ある（事業者サイト構造変更の疑い）。
  6. フェリーLLM結果で`nokey === true`（`ANT_API_TOKEN`未設定）または`fails >= 3`（`LLM_MAX_FAILS`）。
- **200のまま`notes`に記録する条件**：
  - 事業者の連続失敗が1〜2回。
  - フェリーLLMの連続失敗が1〜2回。

### 2.4 共通HTTP取得仕様（`worker/src/http.js`）

- `User-Agent`：`hokkaido-delay/0.1 (+https://realryo1.github.io/hokkaido_delay/; unofficial fan project; 5min interval)`
- タイムアウト：`TIMEOUT_MS = 8000`（`AbortSignal.timeout`）
- JSON取得時は先頭BOM（`\uFEFF`）を除去してからパース（JR北海道対策）。
- `withDate: true`指定時は`Last-Modified`ヘッダーをJST ISO文字列へ変換して返す。
- `getConditional(url, { type, cache, useEtag = true })`：前回の`cache`（`{ etag, last_modified }`）があれば`If-None-Match`・`If-Modified-Since`を付与して取得する（`useEtag: false`時は`Last-Modified`のみ使用）。`304 Not Modified`時はボディを読まず`{ notModified: true, body: null, lastModified, cache }`を返し、`200`時はパース結果と新しい`cache`を返す。

### 2.5 `status.json`スキーマ概要

```jsonc
{
  "version": 1,
  "updated_at": "2026-12-02T14:57:05+09:00",
  "next_update_at": "2026-12-02T15:02:00+09:00",
  "services": {
    "<service_id>": {
      "name": "表示名",
      "url": "公式URL（記録用。フロントエンドはofficial.jsの直書きを使用）",
      "ok": true,
      "fetched_at": "2026-12-02T14:57:05+09:00",
      "last_success_at": "2026-12-02T14:57:05+09:00",
      "fail_count": 0,
      "source_time": "事業者側の更新時刻（ISOまたは文字列、なければnull）",
      "http_cache": { "etag": "任意", "last_modified": "任意（条件付きリクエスト対応ソースのみ）" }
      // 以下、事業者固有フィールド
    }
  },
  "meta": {
    "source_errors": [{ "id": "jr", "message": "..." }],
    "source_warnings": [{ "id": "expressway", "message": "..." }],
    "fallback_active": false
  }
}
```

### 2.6 各事業者の収集・判定仕様（`worker/src/sources/`）

| ID              | ソース             | 取得先・形式                                                                        | 抽出内容・状態判定                                                                                                                                                                                                                                                                                                                                          | 失敗・警告条件                                                                                      |
| --------------- | ------------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `jr`          | `jr.js`          | `www3.jrhokkaido.co.jp/webunkou/json/area/area_01.json`（JSON・BOM付・条件付きGET）＋主要3駅`json/timetable/now/{091,246,076}_now.json`（並列・条件付きGET）            | 5線区（`airport`, `hakochise`, `gakuen`, `express`, `shinkansen`）の本日・明日状態（`0`→`normal`、`1`→`delay`、`2`→`offhours`、他→`unknown`）。在来線4線区は3駅の`*_now.json`を`cbango`で重複排除し、走行中・発車前の5分以上遅れ本数・最大遅れ分数・当日運休本数を`live`に補足（信号色は`area_01.json`のまま）                                                                                                                                                                                     | `area_01.json`の`today`/`tomorrow`欠落または全線区の本日が`unknown`で失敗。一部（明日含む）が`unknown`で警告。駅`*_now.json`の個別失敗は段階的縮退として継続                      |
| `subway`      | `subway.js`      | `operationstatus.city.sapporo.jp/unkojoho/top.html`（HTML・条件付きGET/`Last-Modified`のみ）                       | 3路線（`nanboku`, `tozai`, `toho`）。「見合/運休/運転を中止」→`suspended`、`status_o`または「平常」→`normal`、他→`delay`                                                                                                                                                                                                                   | 3路線とも未検出で失敗。一部未検出で警告                                                             |
| `airport`     | `airport.js`     | `hokkaido-airports.com/api/v1/new-chitose/static/fis/domestic/today.json`（JSON・条件付きGET） | `Airline[0]`（運航会社）で3系列（`ana`, `jal`, `other`）に集計。`RemarkID`/文言で`cancelled`/`diverted`/`delayed`/`done`/`normal`分類。`(cancelled+diverted)/total >= 0.3`→`suspended`、欠航・引き返し等または30分以上遅れあり→`delay`、他→`normal`。`flights`には欠航・遅れ・引き返し等と30分以上遅延済（`done`）を格納 | `status !== "success"`、`items`非配列、全便0件で失敗                                            |
| `okadama`     | `okadama.js`     | `okadama-airport.co.jp/flight/`（HTML `#dep_table`/`#arr_table`）             | ロゴ画像名（`jal`/`tok`/`fda`、他は`other`）で系列化。備考の「欠航」→`cancelled`、「天候不良/引き返し/ダイバート/目的地変更」→`diverted`、「遅れ/遅延」または変更時刻＞定刻→`delayed`、「出発済/到着済」→`done`。系列状態判定は`airport`と同一。便のある系列のみ出力                                                                  | `#dep_table`または`#arr_table`欠落で失敗（便0件は正常扱い）                                     |
| `expressway`  | `expressway.js`  | `ihighway.jp/datas/json/traffic.json`（JSON＋`Last-Modified`・条件付きGET）                  | `area01`の`trafficInfo`/`otherTrafficInfo`から道央道（道路名`道央道`・`道央自動車道`。`near`キーワード9語に一致する区間）と札樽道（`札樽道`・`札樽自動車道`）を抽出。`closed`あり→`suspended`、`MAJOR`9種あり→`delay`、他→`normal`                                                                                                                                                                 | `area01`構造欠落で失敗。未知の規制種別と、道央（道央圏を除く）・札樽を含むのに拾えない道路名は警告                                                      |
| `chuobus`     | `chuobus.js`     | `chuo-bus.co.jp/support/stop/?ope=feed&topic=stop_list`（RSS）                    | 空港連絡バス（`airport`）・高速おたる号（`otaru`）・高速とまこまい号（`tomakomai`）を抽出。項目が1件以上あればグループ`delay`。個別項目は「運休中」→`suspended`、一部運休系→`delay`                                                                                                                                                           | `<channel>`欠落またはチャンネル題名に`中央バス`が入っていないと失敗。状態語未検出は警告 |
| `hokto`       | `hokto.js`       | `www.hokto.co.jp/`（HTML `airport-area`）                                       | 系統ごとのアイコン番号（`01`→`normal`, `02`→`delay`, `03`→`suspended`）と文言を抽出                                                                                                                                                                                                                                                          | `airport-area`欠落または系統0件で失敗。未知アイコンは警告                                         |
| `silverferry` | `silverferry.js` | `www.silverferry.jp/`（HTML）＋異常時のみお知らせHTML                             | トップの`status normal`/`delay`と定型文を取得。`status !== "normal"`かつ自社お知らせURLありのときのみお知らせを取得し、正規表現で`sailings`と`unread`を抽出し、本文を`noticeTexts`へ格納（最大6000字）                                                                                                                                          | トップ欄欠落で失敗。未知クラスは警告。お知らせ取得失敗時は`sailings: null`で継続                  |
| `sunflower`   | `sunflower.js`   | `www.sunflower.co.jp/`（HTML）                                                    | トップの「運航状況」欄（見出しに「運航」を含む`top-hdg-02`）から状態判定（冒頭平常文言→`normal`、「欠航」→`suspended`、「遅」→`delay`、「通常/平常」→`normal`、他→`delay`）。平常時以外は`parseBox`で`sailings`・`unread`を抽出し、本文を`noticeTexts`へ格納                                                                                                                                          | 欄欠落または空で失敗                                                                                |
| `snf`         | `snf.js`         | `www.snf.jp/`（HTML）＋お知らせHTML（最大`MAX_NOTICES = 3`件・並列取得）                  | ヘッダー`#header_info_isopen`の欄の日付付きリンクをすべてお知らせとして抽出（分類の札「運航状況」では絞らない）。お知らせがあれば`status: "delay"`。自社URLのお知らせ最大3件を`Promise.all`で並列取得し、欠航・遅れ見出し配下の便を正規表現で抽出（`via`含む）、本文（日本語行のみ、手続・問合せ見出し以前）を`noticeTexts`へ格納                                                                                            | ヘッダー欄欠落で失敗。欄にリンクがあるのに0件パース時は警告                                     |
| `taiheiyo`    | `taiheiyo.js`    | `www.taiheiyo-ferry.co.jp/`（HTML）                                               | トップの「運航状況」欄（見出しに「運航」を含む`p-infoBlock_title`）から状態のみ判定（「欠航/運休/見合わせ」→`suspended`、「遅/条件付」→`delay`、「通常/平常」→`normal`、他→`delay`）。便別抽出・LLMは未対応                                                                                                                                                                         | 欄欠落または空で失敗                                                                                |

### 2.7 フェリーお知らせのLLM補足仕様（`worker/src/notes.js`）

対象は`snf`（お知らせ単位：`notices[].llm`）、`silverferry`（サービス単位：`services.silverferry.llm`）、`sunflower`（サービス単位：`services.sunflower.llm`）。お知らせ本文自体は`noticeTexts`（インメモリ`Map`）経由で渡し、配信JSONには含めない。

- **モデル設定**：`claude-haiku-5-5`、`max_tokens: 8000`、`output_config: { effort: "low", format: { type: "json_schema", schema } }`（Structured Outputs）。クライアントは`timeout: 60000`、`maxRetries: 1`。
- **キャッシュと再試行**：
  - `hash = SHA-256("${PROMPT_VERSION}\n${text}")`（現在`PROMPT_VERSION = 2`）。
  - 前回の`llm.hash`と一致し`ok: true`ならAPIを呼ばず前回結果を再利用する。
  - 失敗時は`fails`をインクリメントし、`fails < 3`の間は次回Cronで再試行。3回連続失敗後は`RETRY_MS = 60分`ごとに再試行する。
  - `ANT_API_TOKEN`未設定時は`{ hash, ok: false, nokey: true, ... }`を記録し、キー設定後の次回Cronで即時実行する。
- **検証（`validate`）**：
  - 正規表現で抽出した便一覧を番号付きでプロンプトへ渡し、番号対応の補足（`known`）と一覧外の便（`sailings`）を受け取る。
  - `known`は番号から`date`/`from`/`time`/`to`へ紐づけ直して保持する（正規表現変更時の順序変動耐性）。`mismatch`はデバッグ用に`llm.known`へ残すが、画面・`/health`には出さない。
  - `sailings`（LLM追加便）は、本文に日付（`${d}日`）・時刻（`snf`は`${from}港?`直後）・時刻直後の`発`/`便発`が存在するもののみ採用し、到着時刻の誤認やハルシネーションを排除する。
  - `depart_at`・`arrive_at`は本文に該当時刻が存在し、かつ定刻出港と異なる場合のみ採用する。
  - `ship`は12文字以内で本文に含まれる場合のみ採用する。
- **マージ（`merge`）**：
  - 正規表現で抽出した便の`status`はLLMで変更しない。
  - `status === "suspended"`（欠航・運休）の便には`depart`/`depart_at`/`arrive`/`arrive_at`を重ねない。
  - `runs_to`（一部区間運航）が本来の行き先・経由地すべてを含む場合は矛盾とみなして破棄する。
  - 正規表現の便と同一日・港・時刻のLLM便は、`kind`が`SEPARATE`（代替便・振替・船舶変更・出発港変更）でなければ補足のみ重ね、別便として重複追加しない。
  - 新規追加された便には`source: "llm"`を付与する。

---

## 3. フロントエンド仕様（`website/`）

### 3.1 モジュール構成

`website/index.html`から`js/main.js`のみを`type="module"`で読み込む。公開ビルド時はesbuildで1本にバンドルされる（`routemap-editor.js`を除く）。

| モジュール                | 責務                                                                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `js/main.js`            | エントリポイント。データ取得、1分ポーリング、`visibilitychange`再取得、地域制限403時のGeolocation再取得、バナー差分更新、イベント委譲、配線エディタ動的ロード |
| `js/cards.js`           | 各事業者カード・フェリー統合カード・備考枠のHTML生成。アコーディオン開閉・チェックボックス状態（`ui`）の保持                                                  |
| `js/summary.js`         | 行き先別集約（`SUMMARY`）、縦路線図CSS Grid描画（`renderMap`）、破線位相補正（`alignMap`）                                                                |
| `js/routemap.js`        | 路線図の駅・線・補助線の配置定義（`ROUTEMAP`）                                                                                                                |
| `js/routemap-editor.js` | ローカル専用（`?edit`）の路線図配線エディタ。File System Access APIまたはダウンロードで`routemap.js`を出力                                                  |
| `js/ferry.js`           | フェリー3社の便別欠航数に基づく「大幅欠航」「一部欠航」等の判定（`judgeFerry`）                                                                               |
| `js/plan.js`            | 「飛行機が止まったら？」の樹形図描画、固定時刻表とリアルタイム状態の重ね合わせ                                                                                  |
| `js/ask.js`             | 「AIに聞く」：運行状況・選んだ便・時刻表から質問文を組み、ChatGPT・Claudeを`?q=`で開く・コピーする                                                               |
| `js/layout.js`          | 2カラム幅リサイズ（`initSplit`）、モバイルタブ切替とスライドグライダー（`initTabs`）、ページ内アンカー遷移                                                  |
| `js/touchpan.js`        | 2カラム表示時の左右独立マルチタッチスクロール（慣性・クリック抑止付き）                                                                                         |
| `js/tabs.js`            | `role="tablist"`のキーボード操作（`focusgroup`ネイティブ判定＋フォールバック）                                                                              |
| `js/official.js`        | 事業者公式URLの直書き定義（`OFFICIAL`・`JR_SENKU`）と動的URL検証（`LINK`・`linkOr`）                                                                    |
| `js/util.js`            | HTMLエスケープ（`esc`）、時刻フォーマット（`hhmm`/`md`）、状態SVGマーク（`mark`）・バッジ（`badge`）、`prefers-reduced-motion`判定                  |

### 3.2 データ取得・更新・エラー制御フロー（`js/main.js`）

- **取得先解決**：
  - `?sample`指定時または`ENDPOINT`空文字：`sample.json`
  - ローカル環境（`localhost`/`127.0.0.1`）かつ`?api=<url>`指定時：指定URL
  - 上記以外：`https://delay.realryo1.com/status.json`
- **自動更新**：`REFRESH_MS = 60000`（1分）ごとに`document.visibilityState === "visible"`のときのみ`load()`を実行。タブ復帰時（`visibilitychange`）も即実行。
- **鮮度警告**：`!data.sample`かつ`(Date.now() - Date.parse(data.updated_at)) / 60000 >= 20`（`STALE_MIN`）のとき「情報の更新が止まっています」バナーを表示。
- **バナー更新（`setBanners`）**：`#banners`は`role="status"`のため、前回とHTML文字列が変化したときのみDOMを書き換える（スクリーンリーダーの重複読み上げ防止）。
- **地域制限（403 `{"error":"region"}`）フロー**：
  1. 座標未取得の場合、「現在地で確かめる」ボタン付きバナーを表示。`navigator.permissions.query({ name: "geolocation" })`がすでに`granted`なら自動取得。
  2. `navigator.geolocation.getCurrentPosition`（`enableHighAccuracy: false`, `timeout: 15000`, `maximumAge: 600000`）で取得した緯度・経度を小数1桁（約10km単位）に丸め、`?lat=&lon=`を付与して再取得。
  3. 座標付与後も403の場合は国外判定バナーを表示。初回取得前（`!last`）なら公式リンク一覧を表示。
- **ネットワークエラー時**：前回データ（`last`）があれば画面内容を維持し、取得失敗バナーのみ表示。`!last`なら公式リンク一覧を表示。

### 3.3 行き先別まとめ・縦路線図仕様（`js/summary.js`・`js/routemap.js`）

- **集約ルール（`SUMMARY`）**：
  - 札幌⇄新千歳空港：JR快速エアポート、中央バス空港連絡バス、北都交通（都心線`sapporo-chitose`・大谷地線`oyachi-chitose`のみの最悪値）、道央道。
  - 札幌⇄小樽：JR函館線（`hakochise`）、高速おたる号、札樽道。
  - 札幌市内（地下鉄）：南北線・東西線・東豊線（札幌駅の横枝`branch`として表示）。
  - 北海道⇄本州：新千歳空港（全系列の最悪値）、丘珠空港（全系列の最悪値。`groups`空なら`offhours`）、JR特急・新幹線（`express`/`shinkansen`の最悪値）、フェリー4社。
  - `svc.ok === false`の事業者は前回データを使わず`unknown`（取得できず）とする。
- **Grid配置とラベル最適化**：
  - 1行目は上方向へ消える線（`up: true`、新日本海フェリー）、駅`i`は`2i + 2`行目、駅間`i`は`2i + 3`行目に配置。
  - 縦書き路線名（`labelAt`）は通過区間が短い線から順に配置を決め、複数区間をまたぐ線はすでに縦幅が確保されている区間へ寄せることで全体の縦長を抑制する。さらに開始駅直後からラベル区間まで全中間駅が非停車かつカプセル外なら、`--row-end`で1セルに結合して上寄せする。
- **破線位相合わせ（`alignMap`）**：
  - 路線図の破線・点線は行ごとの要素に分割されているため、描画後・`ResizeObserver`・`document.fonts.ready`のタイミングで各要素の路線図上端からのYオフセットを`--dash-y`に設定し、CSSマスクの起点を路線図全体の上端に揃える。

### 3.4 フェリーのページ側状態判定（`js/ferry.js`）

対象は`silverferry`・`sunflower`・`snf`（`taiheiyo`は対象外）。カードと路線図の両方が`judgeFerry(id, svc)`の結果を使用する。

1. `svc.ok`が真のとき、正規表現で抽出された便のみを対象とする（`source !== "llm"`）。
2. 日本時間の今日・明日（`?sample`時は`setNow(data.updated_at)`でサンプル更新時刻基準）に出港する便のうち、`label === "欠航"`を数える（定期検査の`運休`は数えない）。
3. 判定優先順位：
   - 今日・明日のいずれかに欠航あり → `status: "suspended"`。いずれかの日で`欠航数 * 2 >= その日の1日便数`なら「大幅欠航」、それ以外は「一部欠航」。
     - 1日便数（`PER_DAY`）：シルバーフェリーは`8 - その日の運休数`、さんふらわあは`4`、新日本海フェリーは曜日別配列（通常`[8,6,9,9,9,9,8]`、`2027-01-12`以降のドック期間ダイヤ`[8,8,10,10,10,10,10]`）。
   - 欠航がなく、今日・明日に`status === "delay"`の便あり → `status: "delay"`、「遅れあり」。
   - 明後日以降に`label === "欠航"`の便あり → `status: "delay"`、「`M/D`〜欠航あり」。
   - いずれにも該当しない → `null`（事業者トップの状態へフォールバック）。

### 3.5 「飛行機が止まったら？」経路計算仕様（`js/plan.js`）

- **出発地タブ**：`sapporo`（札幌）・`chitose`（新千歳空港）・`otaru`（小樽・小樽築港・ウイングベイ）。選択値は`localStorage`（キー`hokkaido-delay-plan-from`）に保存。
- **時刻表定数**：シルバーフェリー苫小牧発4便（`SILVER`）、高速とまこまい号フェリーターミナル行き5便（`BUSES`、2026年7月1日夏ダイヤ）、新日本海フェリー小樽発2便（`SNF`、新潟行き月〜土16:45・舞鶴行き毎日23:30）。
- **直近便抽出（`upcoming`）**：入力時刻（未入力時はJST現在時刻、`?sample`時はサンプルの`updated_at`基準）より後に出港する便を今日〜明後日の3日分から時刻順に最大2便抽出。
- **間に合い判定**：
  - 札幌→苫小牧西港：出港60分前〜180分前にターミナル着かつ出発時刻以降に乗れる最も遅い高速とまこまい号（`lastBus`）を提示。
  - 新千歳空港→苫小牧西港：`CHITOSE_TRAVEL = 75分`（JR30分＋待ち余裕30分＋タクシー15分）＋乗船開始前`60分`＝出港135分前を締切目安とし、苫小牧駅前発の高速とまこまい号も併記。締切が23:00〜05:59の場合は深夜・早朝JR注意を表示。
  - 小樽→小樽港：タクシー10分＋出港前60分＝出港70分前を締切目安とし、連絡バス時刻を併記。
- **リアルタイム状態重畳**：`main.js`から受け取った`silverferry`・`snf`・`chuobus`（`tomakomai`グループ）を便・バスに重ねる。便別一致時は正規表現由来（`source !== "llm"`）を優先し、なければLLM由来、さらに一致しなければ事業者トップ状態を表示する。
- **AIに聞く（`js/ask.js`）**：
  - ボタンは3つ。ChatGPT（`https://chatgpt.com/?q=`）・Claude（`https://claude.ai/new?q=`）は質問文をURLに載せて入力欄に入れる（送信はしない。各社とも非公式の仕様なので、変わったら`TARGETS`を直す）。「質問文をコピー」はGemini等の`?q=`が効かないAI向け。
  - URLが`MAX_URL`（12000文字。各社の上限は未確認）を超えたら、質問文をコピーしてから質問文なしで開く。コピーできないとき（iframeでクリップボードが許されていない等）は、折りたたんだ質問文を開いて手で選んでもらう。カレンダーのiframeは`allow="geolocation; clipboard-write"`。
  - リンクの`href`は描き直すたび・便を選ぶたびに作り、押したときにも今の時刻で作り直す（`click`の中で`href`を変えればその行き先へ移る）。
  - 「乗る予定だった便」：新千歳・丘珠の出発便のうち欠航・遅れ・引き返し等（出発済みは除く）を取得のたびに作り直す。値は`空港:便名:定刻`で、まだ一覧にあれば選んだままにする。端末には覚えない。初めは「一覧にない」（質問文は「未選択」になり、AIに聞き返してもらう）。
  - 質問文の中身：今（日本時間の日付・曜日・時刻）、今いる場所（「出る時刻」を入力したときは出られる時刻）、選んだ便／運行状況（空港の便数、行き先ごとのまとめ（`summary.js`の`judgeAll`。地下鉄は除く）の平常でないもの、高速道路の大きな規制、フェリー北海道発の欠航・遅れの便、平常・取得できずは1行ずつ。サンプル・更新停止はその旨）／手元の時刻表（フェリー両港の直近2便と状況、港への行き方）／お願い（航空会社への連絡、選択肢の比較、宿、推測しない、足りない情報は聞き返す）／出典（公開ページのURL）。配信APIのURLは入れない（地域制限で外から読めないため）。
  - 便と空港の便数は日付つきで書く（新千歳の`flights[].date`。Workerが`SYMD`から入れる）。日付が変わってもしばらく前日の一覧が出るため、夜中に「18:00発」とだけ書くとAIが今日の夕方の便と取り違える。丘珠は日付がないので時刻だけ。
  - 21時〜5時は「夜中です」と書き、お願いの先頭を「今夜どこで過ごすか」にする（「宿が要るか」の項目は外す）。日中は最後に「宿を取る必要があるか」。

### 3.6 レイアウト・操作・iframe埋め込み仕様

- **レスポンシブ切替**：`641px`以上は2カラム（左：`運行状況`パネル、中央：リサイズ持ち手`.dl-split`、右：`飛行機が止まったら？`＋フッター）、`640px`以下は下端のガラス風タブバーによる1カラム切替。
- **2カラム幅リサイズ（`layout.js` `initSplit`）**：
  - ドラッグ・ダブルクリック（50%リセット）・キーボード（`←`/`→`で±2%）対応。幅（%）を`localStorage`（キー`hokkaido-delay-board-w`）に保存。
  - 左列の下限は`Math.max(300px, 7.5rem×3 + 17px + タイル外側余白, --lead + --n * --pitch + 列余白) + 6px`（タイル3並びが最大幅`7.5rem`のまま余白なく収まり、路線図も縮まない幅）、右列の下限は`260px + --gap`。画面リサイズ・路線図再描画時に`ResizeObserver`で再適用。
- **独立マルチタッチスクロール（`touchpan.js`）**：
  - `min-width: 641px`のとき、左右列はそれぞれ`touch-action: none`で独自のスクロール枠を持つ。
  - 各列に1本目のタッチ指が置かれたときに`pointermove`で`scrollTop`を直接操作し、慣性減衰（`FRICTION = 0.995`）を`requestAnimationFrame`で実行する。ドラッグ（移動量`>= 8px`）直後の`click`は捕捉段階で抑止する。
- **タブのキーボード操作（`tabs.js`）**：
  - `HTMLElement.prototype`に`focusGroup`が存在すればネイティブの`focusgroup="tablist nomemory"`に委譲し、未対応ブラウザのみ`keydown`（`ArrowLeft`/`ArrowRight`/`Home`/`End`）とroving `tabIndex`で補完する。
  - 画面切替タブはフォーカス移動で即時切替、出発地タブ（`localStorage`書き込みを伴う）は`Enter`/`Space`で確定する。
- **ダークモード対応（`index.html`・`delay.css`）**：
  - `<meta name="color-scheme" content="light dark">`と`:root`の`color-scheme: light dark`およびCSS`light-dark()`により、OSの`prefers-color-scheme`に自動追従する（ダーク時は深い紺紫基調）。
  - `index.html`の先頭インラインスクリプトで`html[data-theme]`・`html[data-theme-mode]`・`<meta name="color-scheme">`・`<meta name="theme-color">`（ライト`#ffffff`／ダーク`#1c1830`、iOS Safariの再描画対策で要素ごと差し替え）を初期描画前に同期し、`matchMedia("(prefers-color-scheme: dark)")`の`change`・`visibilitychange`・`pageshow`にも追従する。
- **iframe埋め込み（`?embed`）**：
  - `index.html`のインラインスクリプトでURLに`embed`パラメータがあれば`<html>`に`.is-embed`を付与（カレンダーへの戻りリンクを非表示）。
  - 親ウィンドウからの`postMessage`（`{ sm27: "embed", navH: number, theme?: "system" | "light" | "dark", frame?: { t, r, l }, padT?: number }`）を受信し、CSS変数`--embed-nav-h`（下部タブバーの沈み込み防止）、テーマ設定（Safariでiframe内の`prefers-color-scheme`が親に従わない仕様への対策）、親枠の中でのiframeのずれ`--frame-t/r/l`、2カラムの上の隙間`--embed-pad-t`を同期する。2カラム（幅641px以上）の上の隙間は`--pad-t`（埋め込み時は`--embed-pad-t`、単独では`--gap`と`env(safe-area-inset-top)`の大きいほう）で、左のパネルと持ち手の上端に使う。右の列（`.dl-right`）は画面の上下の端まで広げ、上の隙間は中の余白（`.dl-side`の`padding-top`・`scroll-padding-top`）にして、スクロールした内容が画面の端まで流れるようにする。背景のぼかし（`body::before`）は`--frame-t/r/l`だけ外へ広げ、親枠の背景と位置・大きさをそろえて境目に段差を出さない。地の色は`html`が持ち、`body`は透明にする（`html`に背景があると`body`の背景が`body::before`の上に塗られてぼかしが消えるため）。
  - 送信元検証は`ev.source === parent`かつ`ev.origin`が`https://realryo1.github.io`・`__APP_ORIGIN__`（デプロイ時に`https://sm27app.realryo1.jp`へ置換）・ローカルオリジンのいずれか。
- **末尾スラッシュ強制**：`index.html`先頭で`/\/[^/.]+$/.test(location.pathname)`に該当するパスは末尾`/`付きへ`location.replace`する（相対パス破綻防止）。

### 3.7 セキュリティ（XSS・リンク検証）

- テンプレート文字列で`innerHTML`へ挿入するデータ由来値はすべて`util.js`の`esc()`を通す。
- 事業者トップおよびJR線区URLは`official.js`に直書きしたもののみ使用し、JSONの`url`フィールドは使用しない。
- 事業者ページから動的に取得するURL（中央バス系統・北都交通系統・シルバーフェリーお知らせ・新日本海フェリーお知らせ）は、`official.js`の`LINK`正規表現（`https://`＋固定ホスト＋許可パス文字）に一致しない場合フォールバックURLへ差し替える。

---

## 4. ビルド・デプロイ・開発ツール仕様

### 4.1 GitHub Pagesデプロイ（`.github/workflows/deploy-pages.yml`）

トリガーは`workflow_dispatch`（手動または`tools/deploy-pages.mjs`から起動）。

1. **アセットキャッシュバスター付与**：`website/index.html`の自サイトJS/CSS参照に`?v=YYYYMMDDHHMMSS`（UTC）を付与。
2. **親オリジン注入**：`website/index.html`の`__APP_ORIGIN__`を環境変数`APP_ORIGIN`（`https://sm27app.realryo1.jp`）へ置換。
3. **バンドル・圧縮**：`esbuild@0.25.10`で以下を実行（リポジトリ上のソースは非ビルドのまま維持）。
   - `website/js/main.js`を`--bundle --format=esm --minify --charset=utf8`で1本化（`routemap-editor.js`は変数経由の動的`import()`のためバンドル対象外）。
   - `website/*.css`を`--minify --charset=utf8`で圧縮。
4. `website/`をGitHub Pagesへアップロード・デプロイ。

### 4.2 ローカル一括デプロイスクリプト（`tools/deploy-pages.mjs`）

VSCodeのF5（`.vscode/launch.json`「Deploy: push → GitHub Pages」）から実行する。姉妹リポジトリ`sm27calendar`の一括デプロイからも呼ばれる。

1. `main`ブランチであること・`git status --porcelain`が空であることを検証。
2. `git credential fill`からGitHub認証トークンを取得（`gh`CLI不要）。
3. 公開中`index.html`の`?v=`版を取得。
4. `git push origin main`を実行（`--dry-run`時はスキップして終了）。
5. GitHub REST APIで`deploy-pages.yml`をdispatchし、ワークフロー完了まで10秒間隔でポーリング（最大30分）。
6. 公開URLの`index.html`の`?v=`版が更新されるまで5秒間隔でポーリング（最大10分、CDN反映待ち）。

### 4.3 Cloudflare Workerデプロイ

- Cloudflare Workers BuildsのGitHub連携により、`main`へのpushで自動デプロイ。
- 対象リポジトリ：`realryo1/hokkaido_delay`、Project名：`sm27-delay`、Root directory：`worker`、Deploy command：`npx wrangler deploy`、Build watch paths：`worker/*`。
- 環境変数・シークレット（ダッシュボード管理、Git非追跡）：
  - `ANT_API_TOKEN`：Anthropic APIキー（ローカルは`worker/.env`）。
  - `ALLOW_IPS`：直接アクセスを許可するIPアドレス一覧（カンマ区切り）。

### 4.4 ローカル開発・検証用パラメータとスクリプト

- **フロントエンドクエリ**：
  - `?sample`：`website/sample.json`を表示。
  - `?api=<URL>`：取得先APIを差し替え（`localhost`/`127.0.0.1`のみ有効）。
  - `?embed=1`：iframe埋め込み表示の確認。
  - `?edit`：路線図配線エディタを起動（`localhost`/`127.0.0.1`のみ有効。`?sample&edit`で併用可能）。
- **Workerスクリプト**：
  - `node worker/scripts/collect-local.mjs [出力ファイル]`：Cloudflareを使わず11事業者の収集を1回実行（事業者への連続実行禁止）。
  - `cd worker && npm run dev`：`wrangler dev --test-scheduled`でローカル起動。`curl "http://localhost:8787/__scheduled?cron=2-59/5+*+*+*+*"`でCron実行を模擬。
  - `node worker/scripts/llm-local.mjs <snf 日付 HTML | silverferry HTML | sunflower HTML>...`：保存済みHTMLに対してLLM処理のみを手元で検証（`SNF_MODEL`・`SNF_EFFORT`環境変数でモデル・effortを上書き可能）。
