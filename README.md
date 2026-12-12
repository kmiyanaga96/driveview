# DriveView (Google Apps Script WebApp)

Google Drive内の動画ファイルや漫画フォルダを検知し、Googleスプレッドシートをデータベースとして活用して一覧表示・再生・閲覧を行うためのレスポンスの早いシングルページアプリケーション（SPA）です。

---

## 🚀 AI Agent Quick Start (省トークン設計)

このプロジェクトを編集するAIエージェントは、本セクションを読むだけで全体像を把握できます。

### 1. システムアーキテクチャ
```
[Google Drive] ─(差分同期+削除検知:1時間ごと)─> [DriveSync.js] ─(UPSERT)─> [Google Spreadsheet]
                                     │                                  │ (DB)
                                     └─(サムネイルの署名付きリンク)─> [CacheService]
                                                                        │
[Client Browser] <─(HTML / SPA)─ [WebApp.js] <─(google.script.run)──────┘
```

### 2. データベーススキーマ (Google Spreadsheet)
スプレッドシートIDはスクリプトのプロパティ `SPREADSHEET_ID` に保存されます。

#### `Main` シート (コンテンツ一覧)
- **Target_ID** (文字列): 動画のFile ID、または漫画のFolder ID (主キー)
- **Type** (文字列): `Video` または `Manga`
- **Title** (文字列): ファイル名/フォルダ名 (拡張子自動除去)
- **Tags** (文字列): カンマ区切りのタグ文字列。種別付きタグは `種別:名前`（例: `作者:山田`）で、種別は `JsCore.html` の `TAG_KINDS` で定義（動画: 作者/キャラ、漫画: 作者/登場キャラ/シチュエーション）。全角コロン・前後の空白・種別名の別表記（`TAG_KIND_ALIASES`: キャラ⇔登場キャラ、シチュ等）も認識し、区切りはカンマ・全角カンマ・読点を許容する。未定義の接頭辞や接頭辞なしは「その他」扱い（初回同期時のみ Drive の説明欄で初期化。以後はアプリでの編集が優先され、同期で上書きされない）
- **Thumbnail_URL** (文字列): `https://drive.google.com/thumbnail?id=<ファイルID>&sz=w400` 形式の失効しないURL、または直接埋め込まれた **超圧縮Base64データURL**。Drive API の `thumbnailLink` は数時間で失効するため保存しない（表示用には `ThumbnailService.js` が CacheService に別途用意する）
- **WebView_URL** (文字列): 動画プレビュー用のWebView URL

#### `Chapters` シート (漫画のしおり/目次)
- **Chapter_ID** (文字列): `ch_` から始まるユニークID (主キー)
- **Target_ID** (文字列): 対象漫画の `Target_ID` (外部キー)
- **Position** (数値): ページインデックス (0-indexed)
- **Label** (文字列): チャプター名

### 3. ソースファイル構成と役割
全てのソースは `src/` ディレクトリにあります。

- **`appsscript.json`**: マニフェストファイル。Webアプリの実行権限 (`USER_DEPLOYING` = デプロイユーザー権限、アクセスは `MYSELF` のみ) および OAuthスコープを設定。Drive は読み取り専用 (`drive.readonly`) で、書き込みはスプレッドシートのみ。
- **`Config.js`**: 設定定数。動画/漫画の巡回ルートフォルダID、シート名、サムネイル圧縮サイズを定義。
- **`SpreadsheetDB.js`**: スプレッドシートDBアクセス層。
  - `dbBatchUpsertContent`: 既存行を1回で読み出し、差分のある行のみ更新・新規行は末尾に一括追加。ユーザーが編集したタグとBase64サムネイルは保持する。
  - `dbDeleteContentNotIn_`: Drive から消えたコンテンツの行を削除する（同期から呼ばれる）。
- **`DriveSync.js`**: 定期同期バッチ。
  - `syncDriveContent`: ルートフォルダごとの同期位置 (`LAST_SYNC_TIME:<folderId>`) を使った差分同期。`modifiedTime` 昇順で処理し、6分制限で中断しても次回は続きから再開する。完走時は ID のみの全件列挙で削除されたコンテンツを掃除する（列挙 0 件の種別は誤削除防止のためスキップ）。
  - `forceFullSync`: 全ルートの同期位置をリセットして再同期する（タグ・カスタムサムネイルは保持）。
  - 同期の最後に `refreshThumbnailLinksForSync_`（`ThumbnailService.js`）で一覧サムネイルの署名付きリンクを取り直す。
- **`ThumbnailService.js`**: 一覧サムネイル用の署名付き `thumbnailLink`（lh3、Cookie 不要、数時間で失効）を CacheService に用意する。
  - `drive.google.com/thumbnail` はブラウザの Google ログイン Cookie で認可されるため、Cookie が届かない環境（スマホの Safari など）では表示できない。その対策。
  - 動画はルート直下の一覧1回でまとめて、漫画の表紙などは1件ずつ取得する。90分より古いものを同期のたびに取り直す（各リンクは同期2回に1回の更新になる）。3時間より古いものは返さない。
  - `getThumbnailLinks()`: クライアントが起動時に全件を1回で受け取る。キャッシュが空なら8秒以内で作れる分だけその場で作る。
- **`MangaService.js`**: 漫画リーダー処理。
  - `getMangaPages`: 指定フォルダ内の画像を名前順（自然順ソート）で取得する。各ページに CDN 直の `thumb`（`thumbnailLink` のサイズ指定を除いたもの。クライアントが `=s<px>-rw` を付ける）と、失効時のフォールバック用の安定URL `url` を返す。ページ一覧は `CacheService` にフォルダ単位で30分キャッシュし（`thumbnailLink` を含むため短め）、同期でそのフォルダの変更を検知したら破棄する。
- **`ChapterService.js`**: `Chapters` シートのCRUD処理。`getChapters` は `CacheService` に保持し、追加・削除時に破棄する。
- **`WebApp.js`**: `doGet` エントリポイントおよびフロントエンド公開API。
  - `getAllContent(clientVersion)`: スクリプトプロパティ `CONTENT_VERSION` (Main シートへの書き込みごとに更新) とクライアントのキャッシュ版数が一致すれば `notModified` のみ返し、全件転送を省く。スプレッドシートを手動編集した場合は `refreshContentVersion()` を実行する。
- **`index.html`**: アプリケーションシェル。フロントエンドの部分ファイルを `include()` で読み込む。欧文フォント (Inter) は描画を止めないよう非同期で適用し、和文は端末のフォントを使う。
- **`Stylesheet.html`**: UIデザイン（Google Material 3 Light Theme風の白基調フラットデザイン、簡素なフェードアニメーション）。
- **フロントエンド SPA ロジック**: 機能ごとの部分ファイルに分かれ、`index.html` でこの順に読み込む（それぞれ独立した `<script>`。読み込み時に後のファイルの関数を呼ばないこと）。
  - **`JsCore.html`**: 状態・タグの種別・初期化・IndexedDB キャッシュ・API 呼び出し・検索と絞り込み・イベント・共通関数
  - **`JsThumbs.html`**: サムネイルの読み込みと失敗時の回復
  - **`JsGallery.html`**: 一覧（カード・シリーズの束・タグバー）
  - **`JsViewer.html`**: 動画モーダル・漫画リーダー・チャプター
  - **`JsTagEditor.html`**: タグ編集
  - **`JsThumbEditor.html`**: サムネイル編集・動画フレームキャプチャ

  主な振る舞い:
  - タグは種別ごとに色分けし、タグバーは種別ごとにグループ表示。タグ編集では種別を選んで追加でき、「作者:名前」の直接入力も可。候補リストは常に表示（高さ固定・パネル上寄せでレイアウトが動かない）し、未入力でも既存タグを全件サジェスト（種別ボタンで絞り込み）、スクロールして連続で選べる。タッチ端末では自動フォーカスしない。
  - 一覧は作者の五十音順で固定（同じ作者内はタイトルの自然順、作者なしは最後）。漢字名は読みが分からないため、作者タグに `作者:諫山創(いさやま)` のように読みを添える（読みは表示せず並び替えと検索にだけ使う。1作品に付ければ同名の作者全体に適用される）。
  - 漫画は「シリーズ」種別のタグ (`シリーズ:名前`) が同じ巻を一覧で1枚の束カードにまとめる。束を開くと巻を次の優先順で並べる: ① タグの巻番号 (`シリーズ:名前(3)`。番号は表示・絞り込みには使わない) ② タイトルから読み取った順番 (上・中・下、前編・後編、序・破・急、漢数字、ローマ数字、数字) ③ タイトルの自然順 (2巻 < 10巻)。リーダーの最終ページから「次の巻へ」（または最終ページで次へ操作）で続きの巻を開ける。
  - 検索バーはタイトルとタグ（種別付き表記を含む）を対象に、空白区切りの AND 検索。全角半角・大文字小文字は無視。
  - 一覧は40件ずつ描画し、末尾が近づいたら続きを追加する（IntersectionObserver）。
  - 漫画リーダーは `MangaLoader` で2段階の解像度を先読みする（先10ページを低解像度 `=s480`、現在と次3ページを表示サイズの高解像度。進行方向優先・同時3本・めくり過ぎた高解像度は中断）。高解像度が間に合わない時は低解像度を表示して差し替える。漫画カードへのホバー/タッチでリーダーのデータを先読みし、開いた直後は一覧の表紙を表示する。
  - 一覧データは IndexedDB (`driveview` DB) にキャッシュし、起動時に即描画してから版数付きでサーバへ問い合わせる (Stale-While-Revalidate)。
  - サムネイルは、起動時に `getThumbnailLinks()` で受け取った署名付きリンクを優先して表示する（IndexedDB に30分保持）。失敗したら「一覧のリンク → シートのURL → Drive API で個別に取り直し (429/5xx は再試行) → サーバーで作り直し (`repairThumbnail`)」の順に試す。失敗は記憶せず、全部だめなら「画像なし」を表示し、オンライン復帰・画面復帰時に再挑戦する。シートのURLで表示できない端末は localStorage に記録し、以後そのURLを試さない。
  - ビデオから canvas を使って320px幅・品質0.6（約10KB・15,000文字以下）の美麗なBase64サムネイルを切り出し、直接スプレッドシートに保存する機能を内蔵。
  - フレームキャプチャは既定で動画の先頭32MBだけを Range 取得して冒頭から切り出す（取得済みデータはエディタを閉じるまで再利用）。先頭だけで再生できない動画（moov が末尾の MP4 等）は自動で全体取得にフォールバックし、「動画全体から選ぶ」で全体からも選べる。

### 4. 開発方針とバックログ
- **方針**: 「シンプルな動画・漫画閲覧ツール」「モダンでシンプルなUI」を維持し、UX のための地道な性能改善を続ける。
- **見送り**: Gemini 等の AI 機能（自動タグ付け・自然文検索など）は目的に対して規模が大きすぎるため導入しない (2026-10 決定)。
- **改善候補** (優先度順。着手・完了したらここを更新する):
  1. ~~サムネイルの期限切れ対策~~ (完了: シートには失効しないURLを保存。旧形式URLは `repairThumbnail` でサーバー側に作り直させる)
  2. ~~初期ロードの転送量削減~~ (完了: データ版数 `CONTENT_VERSION` による条件付き取得)
  3. ~~クライアントキャッシュの容量対策~~ (完了: IndexedDB へ移行)
  4. ~~漫画ページ一覧のサーバキャッシュ~~ (完了: `CacheService` に30分保持、同期で変更検知時に破棄)
  5. ~~フレームキャプチャの軽量化~~ (完了: 先頭32MBの Range 取得 + 取得済みデータの再利用)
  6. ~~サムネイルが作品によって表示されない（リロードで直る）~~ (完了: 一時的な失敗が記憶されて以後ずっと再取得されない問題を解消。署名付きリンクを同期でまとめて用意し、画像ごとの Drive API 呼び出しを不要にした)
  7. ~~初回表示を止める Web フォント~~ (完了: Noto Sans JP をやめ、Inter を非同期読み込みに)
  8. GAS の外へ画面を移す（GitHub Pages 等 + Google Identity Services で Sheets/Drive API を直接呼ぶ）: `doGet` と HtmlService の iframe による初回表示の固定コスト（1〜3秒）を無くせるが、OAuth クライアントの設定が要る。体感を見て判断する (保留)

---

## 🛠 開発とデプロイ手順

### 自動デプロイ (GitHub Actions)
デプロイ中のバージョンは、一覧の最下部（とロゴのツールチップ）に `build main@<コミット> <日時(JST)>` として表示される（ワークフローが push 直前に `src/Build.js` の `BUILD_INFO` を書き換える。手動 push では `build dev`）。

`main` に `src/` の変更が push されると、`.github/workflows/deploy-gas.yml` が `clasp push --force` で Apps Script プロジェクトへ反映し、`GAS_DEPLOYMENT_ID` のデプロイを新しいバージョンに更新する（Web アプリの URL は変わらない）。Actions タブの「Run workflow」から手動実行もできる。

#### 初回セットアップ（1回だけ）
1. https://script.google.com/home/usersettings で **Google Apps Script API を ON** にする。
2. Node.js 20 以上がある環境で clasp にログインする。手元に環境が無ければ、ブラウザで使える [Google Cloud Shell](https://shell.cloud.google.com/) でよい。
   ```bash
   npx @google/clasp@3 login --no-localhost
   # 表示されたURLをブラウザで開いて許可する。最後に「localhost に接続できません」の
   # ページになるが正常。そのアドレスバーのURL（http://localhost:8888/?code=... 全体）を貼り付ける
   cat ~/.clasprc.json                        # 中身をコピー
   ```
3. GitHub リポジトリの Settings → Secrets and variables → Actions で以下を登録する。
   - **Secrets** `CLASPRC_JSON`: 手順2でコピーした JSON 全体（Google アカウントの認証情報なので他所に貼らないこと）
   - **Variables** `GAS_DEPLOYMENT_ID`: GAS エディタの「デプロイ」→「デプロイを管理」に表示される Web アプリのデプロイ ID（`AKfycb...`）
4. Actions タブから「Deploy to Apps Script」を手動実行して成功を確認する。

#### 注意
- **型チェック**: `npm run check`（`tsc --checkJs`。GAS のグローバルを `@types/google-apps-script` で検査する。フロントエンドの `.html` は対象外）。main 以外への push と PR で `check.yml` が、main へのデプロイ前に `deploy-gas.yml` が実行する。
- **OAuth スコープを変更した場合** (`appsscript.json` の `oauthScopes`)、自動デプロイ後に GAS エディタで任意の関数（例: `syncDriveContent`）を一度手動実行して再承認する。再承認するまで Web アプリはエラーになる。
- **バージョン数の上限**: Apps Script は1プロジェクトあたり最大200バージョン。デプロイのたびに1つ増えるため、上限に近づいたら GAS エディタの「プロジェクトの履歴」から古いバージョンを削除する。
- `CLASPRC_JSON` のトークンが失効した（パスワード変更・アクセス取り消し等）場合は、初回セットアップの手順2〜3をやり直す。

### 手動デプロイ（ローカル環境がある場合）
`clasp deploy` は新しいデプロイ（= 新しい URL）を作るので使わない。既存デプロイの更新は `update-deployment` で行う。
```bash
npm ci
npm run check
npx clasp login
npx clasp push --force
npx clasp update-deployment <デプロイID>   # 新バージョンを作成して既存デプロイを更新
```
