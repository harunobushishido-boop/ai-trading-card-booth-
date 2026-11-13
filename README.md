# AIトレーディングカード制作ブース

文化祭の出し物向け Web アプリです。司会者 **MCルミナ** と3つの質問に答えて会話すると、AIがキャラクター設定とイラストを生成し、750×1050px の高精細トレーディングカードが完成します。

制作ブース端末で作ったカードは、外部モニター端末（別PC / キャスト画面）の **「LEGENDARY CARD GALLERY（ホログラムショーケース）」** にリアルタイムで追加されます。

## 機能

- MCルミナとの1問ずつ進む会話フロー（クイック選択チップ＋「おまかせ」ボタン付き）
- レアリティ自動査定 ★1（N）〜 ★5（LR）：キーワード評価＋ランダム抽選
- レアリティ連動のカード枠・輝き・Web Audio API シンセ効果音・展示台座カラー
- マウス／タッチで傾く 3D チルト＋ホログラム反射演出
- カード画像保存（750×1050px Canvas 合成 PNG）
- 展示モニター用ショーケースモード `?mode=kaiten`（3秒ポーリング＋BroadcastChannel で即時同期、「NEW LEGEND ARRIVED!」演出、クリックで拡大撮影、展示リセット）
- APIキーはサーバー側のみで保持。未設定でも内蔵イラスト生成フォールバックで動作

## 生成フロー

1. 来場者が MCルミナの3つの質問に回答します。
2. サーバーが Gemini テキストモデルへ回答を送り、キャラクター設定（名前・必殺技・プロフィール・バッジ）に加えて、**英語の画像生成プロンプト**（「こんなイラストを作って」という指示文）を返信させます。テキストモデルは `gemini-3.8-flash` → `gemini-3.5-flash` → `gemini-3.5-flash-lite` → `gemini-flash-latest` の順にフォールバックします（2026-11-13 実測で `gemini-2.5-flash` は新規ユーザー向け提供終了のため。先頭は環境変数 `GEMINI_TEXT_MODEL` で変更可能）。
3. サーバーはそのプロンプトをそのまま **Cloudflare Workers AI**（画像生成API）へ送信し、返ってきた画像をカードに合成します。
4. Gemini が使えない場合は回答から組み立てたテンプレートプロンプトを送り、Cloudflare も使えない場合は Gemini 画像生成 → フロント内蔵イラストの順にフォールバックします。生成に使ったプロンプトと出所（`imagePromptSource`: `gemini` / `template`）は `/api/generate-card` のレスポンスに含まれます。

## 技術構成

| 役割 | 使用技術 |
|---|---|
| サーバー | Node.js 20+ / Express |
| テキスト生成（名前・必殺技・プロフィール等） | Gemini `gemini-2.5-flash` |
| 画像生成（優先） | Cloudflare Workers AI（FLUX.1 schnell 等） |
| 画像生成（代替） | Gemini `gemini-2.5-flash-image` |
| 画像生成（最終フォールバック） | フロントエンド内蔵 Canvas イラスト生成 |
| カード保存 | ファイルベース：`/tmp/cards.json` ＋ 生成画像は `/tmp/card-images/` に保存（最大50枚） |
| フロントエンド | Tailwind CSS + Vanilla JS + HTML5 Canvas（単一HTML。Tailwind は事前コンパイルして HTML 内に埋め込み済みのため、CDN 読み込み不要でファイル単体プレビューでもレイアウトが崩れません） |

## ローカルで動かす

```bash
npm install
npm start
# http://localhost:3000        … 制作ブース
# http://localhost:3000/?mode=kaiten  … 展示モニター
```

## Render へのデプロイ手順

1. このプロジェクトを GitHub リポジトリに push します。
2. [Render Dashboard](https://dashboard.render.com/) で **New → Web Service** を選び、GitHub リポジトリを連携します。
3. 設定は以下にします。
   - **Runtime**: Node
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Type**: Free でも動作します（スリープ復帰に少し時間がかかります）
4. **Environment** タブで環境変数を設定します（下記参照）。
5. **Deploy** を押すと、`https://<your-service>.onrender.com` で公開されます。
6. 文化祭当日は下記の2画面を開きます。
   - 制作ブース端末：`https://<your-service>.onrender.com/`
   - 外部モニター端末：`https://<your-service>.onrender.com/?mode=kaiten`（HDMI / Chromecast / AirPlay で投影）

> Render の無料プランではファイルシステムは再デプロイ／再起動で消えることがあります。本アプリはカード保存に `/tmp/cards.json` を使うため、再起動時は初期サンプル3枚から再開します。当日の運用では再デプロイしないようにしてください。

## 環境変数

### `GEMINI_API_KEY`（テキスト生成に使用・推奨）

1. [Google AI Studio](https://aistudio.google.com/apikey) で API キーを発行します。
2. Render Dashboard → 対象サービス → **Environment** → **Add Environment Variable**
   - Key: `GEMINI_API_KEY`
   - Value: 発行したキー
3. 保存すると自動で再デプロイされます。フロントエンドには一切露出せず、サーバー側でのみ読み込まれます。

未設定でもサーバーは起動しますが、カード生成はエラーコード E101 で止まります（簡易カードは作りません）。

なお、無料枠のキーでは Gemini の画像生成はクォータ上限0のため使えません（2026-11-13 実測で 429）。画像生成は Cloudflare Workers AI を使ってください。Gemini はテキスト生成（設定＋画像プロンプト作成）専任です。

### Cloudflare Workers AI（画像生成のメイン・推奨）

画像生成は複数のAPIを順に試し、制限や障害で1つがダメでも次のAPIへ自動で切り替わります。既定の順番は **Cloudflare Workers AI → Pollinations → AI Horde → Gemini画像** で、全て失敗したときだけエラーコード E102 で止まります。Cloudflare を設定すると画面右上のバッジが「Cloudflare AI 画像生成 稼働中」になります。

Cloudflare の無料枠は 10,000ニューロン/日（FLUX.1 schnell で約230枚/日）で、毎日UTC 0時（日本時間 朝9時）にリセットされます。

| Key | Value |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare ダッシュボード右サイドバーの Account ID |
| `CLOUDFLARE_API_TOKEN` | Workers AI の実行権限を持つ API トークン |
| `CLOUDFLARE_AI_MODEL` | 任意。既定は `@cf/black-forest-labs/flux-1-schnell` |

トークン作成：Cloudflare Dashboard → **My Profile → API Tokens → Create Token** で「Workers AI」権限を含むトークンを発行してください。

### Pollinations（画像生成の予備・キー不要）

Cloudflare が制限や障害で使えないときの切替先です。キー不要でそのまま動きます（匿名利用はレート制限があり、画像の右下に小さなロゴが入ることがあります）。auth.pollinations.ai で無料登録してトークンを設定すると制限が緩み、ロゴも消えます。

| Key | Value |
|---|---|
| `POLLINATIONS_TOKEN` | 任意。Pollinations の無料登録トークン |
| `IMAGE_PROVIDER_ORDER` | 任意。画像APIの試行順（カンマ区切り。例：`pollinations,cloudflare,gemini`）。既定は `cloudflare,pollinations,gemini` |

### Filebase（学校利用向け・完成カードの保存先）

学校ではスマホもダウンロードも使えないため、完成したカードは Filebase のバケットへ自動保存します（保存するのはカード全体の750×1050 PNGのみ。イラスト単体は保存しません）。保存先URLは署名付きURL（7日間有効）としてカード情報に付き、Filebaseコンソールからも確認できます。

1. [Filebaseコンソール](https://console.filebase.com/buckets) でバケットを作成します（例：`festival-cards`）。
2. Filebase の Access Keys 画面でアクセスキーとシークレットキーを発行します。
3. Render の Environment に以下を設定します。

| Key | Value |
|---|---|
| `FILEBASE_ACCESS_KEY` | 発行したアクセスキー |
| `FILEBASE_SECRET_KEY` | 発行したシークレットキー |
| `FILEBASE_BUCKET` | 作成したバケット名 |
| `FILEBASE_ENDPOINT` | 任意。既定は `https://s3.filebase.com` |

設定すると `/api/status` の `storage` が `filebase` になり、カード完成時に自動でアップロードされます。未設定の場合は従来どおりサーバーの `/tmp` にのみ保存されます。

## API 一覧

| メソッドとパス | 説明 |
|---|---|
| `GET /api/health` | `{ ok, hasApiKey, hasCloudflare }` を返す |
| `POST /api/generate-card` | `{ role, features, styleAndBg }` を受け取り、カード設定 JSON とイラスト（Base64 データURL、取得できない場合は `null`）を返す |
| `GET /api/cards` | 歴代カード一覧（初回はサンプル3枚） |
| `POST /api/cards` | 完成カードを追加保存（最大50枚、古いものから削除）。画像がデータURLの場合は `/tmp/card-images/` にファイル保存 |
| `POST /api/cards/reset` | `{ withSamples: true }` でサンプル3枚に戻す、`false` で全消去 |

## 追加機能（小学生向け調整・運用チェック）

- **レアリティ配分**：キーワード加点（最大+32）＋ランダムで、ふつうの回答でも SR以上が約4割・UR以上が約3割・LRも出る配分に調整済み（サーバーとフロントで同一ロジック）。
- **おすすめ機能**：チャットで「おすすめ」「おまかせで」「わからない」などと送ると、そのステップのおすすめ候補を3つ提示します（Gemini接続時は Gemini が生成、未接続時は手元の候補から）。候補をタップするとそのまま回答になります。「🎲 ちがう候補」で引き直しもできます。
- **接続確認**：左上ロゴの3回タップで管理画面を開く導線は廃止しました（来場者が誤って開かないため）。接続確認はサーバーの `GET /api/admin/status` / `POST /api/admin/test` で行えます（Filebaseテストは `admin-test/health-check.txt` を実際に書き込みます）。保存処理はエンドポイント（s3.filebase.io / s3.filebase.com）の自動切替と1回リトライを行います。
- **設定画面とサンプル作成**：右上の「⚙️ 設定」からスタッフ用設定が開きます。「管理者モードで続行」を押すと管理者モードになり、その間に作ったカードは「サンプル」として登録され、展示モニターの台座にも「サンプル」と表示されます（本番前にスタッフが作る5枚用）。もう一度押すと通常モードに戻ります。
- **サンプルの自動消去**：お客様（通常モード）のカードが1枚作られるごとに、サンプルは古い順に1枚ずつ自動で消えていきます（例：サンプル3枚なら、お客様のカード3枚でサンプルは全部なくなります）。消えたサンプルのFilebase保存PNGも一緒に削除されます。管理者モードで作ったサンプルは、お客様のカードが増えるまで残ります。
- **PWA対応**：マニフェストとService Workerを同梱し、ブラウザから「アプリとしてインストール」できます（Chromeのメニュー／アドレスバー右側のインストールアイコンから）。ホーム画面やシェルフから全画面のアプリとして起動でき、展示モニター用に `?mode=kaiten` を開いた状態でショートカットを作ることもできます。アプリ本体はネットワーク優先で読み込むため、再デプロイ後の更新もそのまま反映されます（APIはキャッシュしません）。
- **生成に失敗したとき**：簡易イラストのカードでごまかすことはしません。失敗するとカードは作られず、画面にエラーコードが出ます（E101＝カード設定の生成失敗／E102＝画像生成の失敗／E103＝サーバーに接続できない）。「もう一度ためす」ボタンで同じ回答のまま再挑戦できます。
- **展示から取り消す**：完成したカードの下の「🗑️ 展示から取り消す」ボタン（旧「ストレージに保存」の場所。保存自体は完成時に自動で行われます）で、そのカードを展示モニターとサーバーから取り消せます。誤タップ防止のため2回タップで確定し、Filebaseの保存PNGも一緒に削除されます。「次のカードを作る」を押した後は取り消せません。
- **音声入力**：チャットの入力欄の横にある🎤ボタンで音声入力できます。認識した文字は入力欄に入るだけで、**自動では送信されません**。内容を確認してから「決定」ボタンを押してください（Chrome / Chromebook の音声認識を使用します）。
- **AI Horde（無制限無料の最終手段）**：ボランティアGPUで動く無制限無料の画像生成です。順番待ちがあるため遅く（実測で約1〜2分）、匿名利用は512×512まで。それでもエラーで止まるよりは、と Cloudflare と Pollinations が両方ダメなときに自動で使われます。
- **画像の再生成**：完成したカードの下にある「🖼️ 画像を再生成」ボタンで、名前や必殺技はそのままにイラストだけを作り直せます。新しい絵は展示モニターとFilebaseの保存PNGにも反映されます（カードが二重に増えることはありません）。失敗したときはエラーコード（E102など）がトーストで表示され、元の絵のままになります。
- **Filebaseのデータ削除**：設定画面の「Filebaseのデータを全て消す」から、バケット内のカード画像を全削除できます（展示表示は残ります）。また展示のリセット（`POST /api/cards/reset`）でも、Filebase上のカード画像は一緒に削除されます。
- **展示モニターの動き**：全カードを繰り返し並べた無限スクロールです。ループの移動量は「1周分の実測幅」に合わせてあるため、最後のカードの後に最初のカードがつなぎ目なく続き、途中でカクッと戻りません（カード同士の間隔も均一です）。画面を開いたときは組み立てが終わってから必ず1枚目から流れ始め、初回は列が右側から流れ込んできます。

## 運用メモ

- 来場者の入力に不適切な言葉が含まれた場合、フロントエンド側で楽しく平和な表現へ自動アレンジしてから生成します。
- 展示モニターの「展示リセット」は全端末に即時反映されます（ポーリング＋BroadcastChannel）。
- カード拡大モーダルでスマホ撮影しやすい大きさに表示できます。
