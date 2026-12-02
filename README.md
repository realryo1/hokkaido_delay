# 北海道運行情報

札幌・新千歳空港・小樽周辺の鉄道・地下鉄・空港・高速道路・バス・フェリーの運行情報を1ページに集約する非公式Webサイトです。欠航時にフェリーで本州へ渡る代替経路の案内も備えています。

- 公開ページ：<https://realryo1.github.io/hokkaido_delay/>（`noindex`）
- 配信API：`https://delay.realryo1.com/status.json`
- 姉妹プロジェクト：[SNOWMIKU2027非公式カレンダー](https://github.com/realryo1/sm27calendar)（<https://realryo1.github.io/sm27calendar/>）

> 本ページは非公式です。各社の公開情報を自動で収集・集約しており、内容の正確性や最新性は保証しません。移動前には必ず各社の公式情報を確認してください。本ページについて交通事業者へ問い合わせないでください。

## アーキテクチャ概要

```
交通事業者11社 ──(5分間隔Cron)──▶ Cloudflare Worker (sm27-delay) ──▶ Workers KV (status)
                                         │                                   │
                           (異常時・本文変更時のみ)                    (isolateメモリ60秒)
                                         ▼                                   ▼
                               Anthropic API (Haiku 5.5)            GET /status.json
                                                                             │
                                                                    (1分間隔ポーリング)
                                                                             ▼
                                                                  GitHub Pages (website/)
```

- **フロントエンド（`website/`）**：ビルド不要の静的サイト（HTML/CSS/ESモジュール）。公開時のみGitHub Actions上でesbuildによりバンドル・圧縮する。古い運行情報の表示を防ぐためService Workerは使用しない。
- **バックエンド（`worker/`）**：Cloudflare Workerが5分ごと（毎時`:02, :07, ...`）に全事業者を並行取得し、Workers KVへ1本のJSONとして保存する。閲覧者数が増えても事業者へのアクセス頻度は増えない。
- **フェリーお知らせの補足**：シルバーフェリー・さんふらわあ・新日本海フェリーは、正規表現で抽出した便情報を正本とし、異常時・本文変更時のみClaude Haiku 5.5（Structured Outputs）で要約・補足・臨時便等を補完する。
- **アクセス制御・監視**：`/status.json`はWAFレート制限（IPごと10秒60回）、Origin/Referer制限、日本国内限定（国外判定時はブラウザの位置情報を約10km単位に丸めて再検証）を適用。外部監視用に`GET /health`を提供する。

詳細なデータフロー・スキーマ・判定ロジックは[document/technicalSpec.md](document/technicalSpec.md)を参照してください。

## 主な機能・対象交通機関

- **対象11事業者**：JR北海道、札幌市営地下鉄、新千歳空港（国内線）、札幌丘珠空港、高速道路（道央道・札樽道／アイハイウェイ）、北海道中央バス、北都交通、フェリー4社（シルバーフェリー・さんふらわあ・新日本海フェリー・太平洋フェリー）。市電は公式リンクのみ掲載。
- **行き先ごとのまとめ**：札幌⇄新千歳空港、札幌⇄小樽、札幌市内、北海道⇄本州の移動手段を縦の路線図に集約。
- **「飛行機が止まったら？」**：札幌・新千歳空港・小樽からのフェリー乗船までの経路と直近2便を樹形図で計算・表示し、リアルタイムの運航状況を重ねる。
- **レスポンシブ・埋め込み対応**：641px以上はリサイズ可能な2カラム（左右独立マルチタッチスクロール対応）、640px以下はタブ切替。`?embed=1`で姉妹カレンダーのiframe埋め込みに対応。

## ディレクトリ構成

| パス | 役割 |
| --- | --- |
| `website/index.html` | ページ本体（`js/main.js`のみをESMで読み込み、`?embed`制御を含む） |
| `website/delay.css` | ページ全体のスタイル（配色・レイアウト・路線図・樹形図） |
| `website/js/` | フロントエンドモジュール群（取得・カード描画・路線図・経路計算・UI操作） |
| `website/js/routemap.js` | 縦路線図の駅・配線定義（`?edit`の配線エディタで編集可能） |
| `website/sample.json` | `?sample`表示用の静的サンプルデータ |
| `worker/` | 収集・配信用Cloudflare Worker（[worker/README.md](worker/README.md)） |
| `tools/deploy-pages.mjs` | `main`のpush・GitHub Actions起動・CDN反映待機を行うデプロイスクリプト |
| `.github/workflows/deploy-pages.yml` | アセットのバージョン付与・esbuildバンドル/圧縮・GitHub Pages公開 |
| `document/` | 技術仕様（`technicalSpec.md`）、実装・進捗メモ（`delayProgress.md`）、調査資料（`tienResearch.md`） |

## ローカル開発

### フロントエンド

`website/`を任意の静的サーバー（VSCodeのLive Serverなど）で配信します。

- `?sample`：`sample.json`を表示
- `?api=http://localhost:8787/status.json`：取得先APIを差し替え（`localhost`・`127.0.0.1`のみ有効）
- `?embed=1`：カレンダー埋め込み時の表示を確認
- `?sample&edit`：路線図の配線エディタを右側に表示（`localhost`・`127.0.0.1`のみ有効。編集内容を`website/js/routemap.js`へ保存可能）

### Worker

```sh
# Cloudflareを使わずに収集処理だけ1回実行（事業者への連続実行は避けること）
node worker/scripts/collect-local.mjs website/_local.json

# ローカルでWorkerを起動し、Cron実行を模擬
cd worker && npm install && npm run dev
curl "http://localhost:8787/__scheduled?cron=2-59/5+*+*+*+*"
```

LLM処理のローカル検証や環境変数の詳細は[worker/README.md](worker/README.md)を参照してください。

## デプロイ

- **フロントエンド（GitHub Pages）**：GitHub Actionsの`deploy-pages.yml`を手動実行するか、VSCodeでF5（「Deploy: push → GitHub Pages」／`tools/deploy-pages.mjs`）を実行します。未コミットの変更がある場合は中断し、デプロイ完了後に公開URLのCDN反映まで待機します。姉妹プロジェクト`sm27calendar`のF5一括デプロイからも同時に実行されます。
- **バックエンド（Cloudflare Worker）**：Cloudflare Workers BuildsのGitHub連携により、`main`へのpushで`worker/`配下の変更が自動デプロイされます。

## ドキュメント

- [document/technicalSpec.md](document/technicalSpec.md)：システム全体・Worker・フロントエンド・デプロイの技術仕様（コード正本）
- [worker/README.md](worker/README.md)：Workerの運用・ローカル実行・`/health`監視・無料枠の目安
- [document/delayProgress.md](document/delayProgress.md)：設計判断の経緯・実装ログ・残タスク
- [document/tienResearch.md](document/tienResearch.md)：初期調査資料

## 注意・問い合わせ

- 本プロジェクトは交通事業者およびSNOWMIKU公式とは無関係です。
- 運行情報の取得について権利者から停止の要望があった場合は即時停止します。
- 連絡先：[@realryo1](https://x.com/realryo1)（XのDM・リプライ）／`realryo1アットマークジーメールドットコム`
