# デプロイ

最終更新: 2026-12-06。

このリポジトリは特定の環境を持たない。`apps/*/cloudflare.config.ts` はローカル開発とテストのための参照設定で、名前・ID・アドレスはすべてプレースホルダ。自分の Cloudflare アカウントに立てるときは、実際の値を持った設定を**自分のリポジトリ**に置き、release tag を固定してこのリポジトリをデプロイする。

## 1. デプロイ側に置くもの

```text
<deployment-dir>/
  api.config.ts           Core（apps/api）の cf 設定
  admin.config.ts         API gateway（apps/admin）の cf 設定
  mail-ingress.config.ts  任意。受信メール（apps/mail-ingress）の cf 設定
  share-mcp.config.ts     任意。AI への共有の共通 MCP（apps/share-mcp）の cf 設定
  seed.ts             任意。初期データ（DeploymentSeed、apps/api/seed/types.ts）
```

`*.config.ts` は `apps/*/cloudflare.config.ts` の `defineConfig({...})` 部分を写して値を埋め、cf の設定ヘルパーを受け取る関数として default export する。依存パッケージは要らない。

```ts
// api.config.ts
export default ({ bindings, defineConfig, triggers }) =>
  defineConfig({
    worker: {
      name: "my-inquiry-core",
      compatibilityDate: "2026-07-23",
      entrypoint: "src/index.ts",
      env: {
        DB: bindings.d1({ name: "my-inquiry", id: "<cf d1 create が表示した UUID>" }),
        // …
      },
    },
  });
```

`deploy.mjs` は `INQUIRY_DEPLOYMENT_DIR` を設定して `apps/<app>/` で cf を実行し、各アプリの `cloudflare.config.ts` がこのファイルを読み込む（`scripts/deployment-config.mts`）。`entrypoint` などのパスは参照設定と同じまま（`apps/<app>/` からの相対）にする。v0.20.1 以前の `*.jsonc`（Wrangler 設定）は使えない。置いてあると `deploy.mjs` が移行を促して止まる。

| 設定 | 何を入れるか |
|---|---|
| `worker.name` | Worker 名。`admin.config.ts` と `mail-ingress.config.ts` の `bindings.worker({ worker })` は Core の Worker 名に合わせる。`mail-ingress` の binding は `MAIL_CORE`（`exportName: "MailIngress"`） |
| `api.config.ts` の `bindings.d1` / `bindings.r2` | `cf d1 create --name <name>` / `cf r2 buckets create` で作った資源 |
| `api.config.ts` の `bindings.text` / `bindings.json` | 送受信アドレス、`ADMIN_ORIGIN`（旧互換の origin）、`OPERATOR_TICKET_URL_TEMPLATE`、`BRANDING`、`SIGNED_MODERATION` |
| `api.config.ts` の `bindings.worker` | Moderation adapter を実装した Project の Worker（`SIGNED_MODERATION` の値と同じ binding 名） |
| `admin.config.ts` の `domains` | API gateway のホスト名（custom domain） |
| `admin.config.ts` の `bindings.text` | `ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`、`ADMIN_ORIGIN`（cookie 認証する利用者クライアントの Origin）、`DEFAULT_ADMIN_ROLE`（任意で `ADMIN_ROLES`） |

`seed.ts` の `mailSettings` で Project ごとの `supportEmail` / `noreplyEmail` /
`notificationEmail` / `fromName` / `ticketUrlTemplate`（通知リンクの行き先、v0.3.1+）/
`notifyByEmail`（`false` でその Project の新着通知メールを止める。Push は届く。v0.3.3+、migration
`0013`）を指定できます。未設定の項目は `api.config.ts` の既存値へ
フォールバックします。`mail-ingress.config.ts` の `APP_MAIL_ROUTES` は受信アドレスから
Project slug と転送先を解決する JSON 配列です。

`BRANDING` の項目は `packages/core/src/branding.ts` を参照（すべて任意。未設定なら中立な既定値）。UI のアイコンや画面は設定しない。利用者の UI は別途用意する。

### サイトごとの機能選択

Core の `vars.PROJECT_FEATURES` は、Project の不変 ID をキーにして `inquiry`（問い合わせ）と `report`（通報）を設定する。設定を追加する前に migration `0022_intake_verifications.sql` を適用する。既存サイトは設定を省略して従来の動作を維持できる。種別の設定を明示すると、基本操作が有効になり、追加機能は `true` を指定したものだけが有効になる。以下はメールと通知を使わず通報だけを受け付ける構成。

```json
{
  "example-project-id": {
    "inquiry": { "enabled": false },
    "report": {}
  }
}
```

- `enabled` は新規受付を制御する。既存チケットは権限に従って引き続き閲覧・管理できる。明示設定した通報は最初から通報チケットとして保存し、自動受付メールや最初の手動返信で必要になる時点で連絡用の会話を作る。
- `reply`、`receipt`、`inbound`、`notifyEmail`、`notifyPush` は手動返信、自動受付メール、受信メール、運用者通知をそれぞれ制御する。`receipt: true` の場合も既存のメール設定による無効化は有効。明示設定した問い合わせでメールからの新規起票を使うには `newFromEmail: true` を指定する。
- `attachments`、`drafts`、`templates`、`signature` は添付・証跡、下書き、テンプレートの適用、署名を制御する。`receiptSignature` と `replySignature` で署名を使う操作を絞れる。文面やブランド、配送先は既存の Project 設定を使う。
- `sla`、`assignment`、`classification`、`relations` は SLA 評価、担当割り当て、分類、関連付け・統合を制御する。全体のダッシュボードは Core の `ENABLE_DASHBOARD: "false"` で停止できる。
- 運用クライアントは `GET /api/apps/{id}/features` で Project の設定と送信設定の有無を取得できる。通報への返信は `POST /api/reports/{id}/reply` に `bodyText` と `idempotencyKey` を送る。添付・証跡と受信メールを使わない新規デプロイでは R2 binding を省ける。

### 管理画面の問い合わせ返信

- Gateway の `ALLOW_INQUIRY_REPLY_SUBJECT: "true"` を指定すると、返信権限のある運用者は `POST /api/support/threads/{id}/reply` に任意の `subject`（1 行、最大 200 文字）を指定できる。宛先は引き続き Core が決める。`GET /api/support/threads/{id}/reply-preview` は宛先・CC・差出人・件名と、返信・下書き・定型文・署名・件名編集の可否を返す。
- Core の `PROJECT_MAIL_PROVIDERS` で `apiKeyBinding: "MAIL_API_KEY"` を指定したルートはデプロイの既定のメールプロバイダーと既定の署名を使う。アプリを指定しない問い合わせでは、`DEFAULT_MAIL_PROJECT_ID` を設定するとそのルートが適用される。
- `replyCcSupport: "inquiry"` は問い合わせの受付メールと返信に受付用アドレスを CC する。`replyTicketNumberAt: "start"` または `"end"` は手動返信の件名にチケット番号を付ける。受付メールには `ticketNumberReceipt` と `inquiryReceiptNumberAt` を使う。 Project の管理画面は `setSender` で差出人の表示名と署名を保存できる。保存した表示名・署名は返信と対外メール（受付用アドレスの送信元）の両方に使われ、未保存なら `EXTERNAL_MAIL_IDENTITIES` と既定の値を使う。個人のメールアドレスなど公開設定に書けない送信者は、Worker Secret に JSON 配列（またはカンマ区切り）で置き、`senderAddressesBinding` にその Secret 名を書く。`senderAddresses` と同じ扱いになる。`outboundTicketNumberAt: "start"` または `"end"` は対外メール（新規送信と会話からの返信）の件名にチケット番号を付ける。新規送信は送信前に番号を確保し、再試行でも同じ番号になる。

ブラウザの受付に Turnstile を要求する場合は、対象の `inquiry` または `report` に次の項目を追加する。

```json
{
  "turnstile": {
    "secretBinding": "TURNSTILE_SECRET_EXAMPLE",
    "hostnames": ["form.example.com"],
    "action": "inquiry"
  }
}
```

Secret は Core に登録する。Project の画面は公開 sitekey と同じ action を使い、バックエンドから SDK の `turnstileToken` を添えて送る。サーバー間受付を許可するときは専用 binding を作り、その `caller` を `trustedCallers` に指定する。公開フォームと共有する binding の caller は指定しない。

問い合わせの専用 MCP は、migration `0023_inquiry_mcp_shares.sql` の適用後、Gateway に `ENABLE_INQUIRY_MCP: "true"` を設定すると `/inquiry-mcp` で利用できる。Core の個人情報保護用暗号化キーが必要。管理画面を別 Worker で運用している場合はこのパスも Gateway に転送する。Access で管理画面と同じ操作者として認証できる Streamable HTTP クライアントを使う。 [MCP のトランスポート仕様](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

Core の `PROJECT_FEATURES` で Project ID ごとに `inquiryShare: true`（`inquiry` と同じ階層）を指定する。既定はオフで、オフにすると新規発行と既存コードの引き換えを拒否する。

Project 自身の管理画面からは、`ProjectOperator` の `shareSource`（共有のもとになるやり取り）、`createShare`（確認した文章をコードにする）、`takeShare`（コードを1回だけ引き換える）を使う。`takeShare` は、Project 自身の MCP サーバーが接続元の本人を認証してから呼ぶ。コードはその Project の binding からしか引き換えられない。MCP の応答は SDK の `inquiryShareMcp` で作れる。Gateway の `/inquiry-mcp` は Gateway の scope の Project だけを扱う。

**全 Project で1つの入口にする場合は `apps/share-mcp` を使う。** 各管理画面はコードの発行だけを担当し、AI は1つの MCP（`/mcp`）でどの Project のコードも読める。`share-mcp.config.ts` に custom domain、`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`、Core の `InquiryShares` への binding を書く。Access アプリは MCP 専用に作り、Managed OAuth を有効にして、許可する人だけをポリシーに入れる。Worker も Access の JWT を検証し、設定が無い間と service token はすべて拒否する。`InquiryShares` ができるのは引き換えだけで、一覧も検索も無い。ここを通れる人は全 Project のコードを引き換えられるので、Project ごとに担当者が分かれる運用では使わない。監査ログの `inquiry_share.redeemed` には Access の subject が残る。

対外メールも `ProjectOperator` の `externalMail` で扱う。渡す `operator.id` は、`EXTERNAL_MAIL_OPERATORS` に登録した ID と一致させる。登録の無い人には「Projectが見つかりませんでした」を返す。

管理画面で問い合わせを1件開き、共有用に書き直したやり取りだけを確認して共有コードを発行する。氏名・連絡先・住所・識別番号や第三者を特定できる情報は操作者が取り除く。基盤は記録済みの氏名とメールアドレス、典型的なメールアドレスや電話番号を追加で検出する。入力文に残るあらゆる個人情報を自動で判定することはできない。

`read_approved_inquiry` はその操作者の10分間・1回限りのコードで確認済みの発言だけを返す。新しいコードを作ると前のコードは無効になる。受け取った文章で返信案を作り、`{{userName}}` のような箇所は管理画面に戻って差し替える。専用 MCP が持つツールはこの読み取り操作のみ。

発行と引き換えは監査ログに `inquiry_share.created` と `inquiry_share.redeemed` として残る。両者は `shareId`（コードのハッシュの先頭）で対応づく。コードと文章は記録しない。拒否した引き換えは記録しない。

### Project ごとの送信キーとブランド（v0.3.2+）

共通 API を使いながら送信契約を分けるには、Core の `vars.PROJECT_MAIL_PROVIDERS`
に **Project id** をキーとする設定を追加する。slug やブラウザ入力で Secret を
選ばせない。例:

```json
{
  "project-id": {
    "apiKeyBinding": "MAIL_API_KEY_PROJECT",
    "defaultSignature": "Example Support\nhttps://project.example.com",
    "supportUrl": "https://project.example.com/contact",
    "logo": { "url": "https://project.example.com/logo.png", "alt": "Example" }
  }
}
```

`MAIL_API_KEY_PROJECT` は Core の Worker Secret に登録する。キーを vars、D1、
seed、SDK、リポジトリへ保存しない。設定した Project は専用キーが未登録でも
共有 `MAIL_API_KEY` や共有ロゴへ戻らず、送信だけを拒否して下書きを残す。
設定のない Project は従来どおり。送信元・通知先は引き続き `app_mail_settings`
から解決し、既存の Ticket と返信履歴を移動する必要はない。

送信専用キーではメールの取得 API を呼べないため、Project のバックエンドで
署名検証した `email.sent` の `email_id` と `message_id` だけを、既存の Intake
binding の `fetch` で `POST /internal/projects/<slug>/mail-receipts` へ渡す。
binding の `props.projects` と保存済みの outbound message の Project が一致する
場合だけ記録する。本文・宛先は渡さない。送信確定より receipt が先に届く場合は
404 になるので、バックエンドは webhook を再試行させる。重複は成功、異なる
Message-ID による上書きは 409。これで受信返信のスレッド照合を維持する。
メール取得も許可されたキーを使う場合だけ `lookupMessageIds: true` を設定できる。
共有の `MAIL_API_KEY` を使うルートも同じで、未設定なら取得しない。

`reportReceiptTemplate` に、その Project の返信テンプレートの key を指定すると、
通報の受付メールをそのテンプレートで書く（指定しなければ基盤の汎用文面）。
`{{reportId}}` は受付ID、`{{appName}}`・`{{userName}}`・`{{supportUrl}}` は通常の
テンプレートと同じ。返信の照合に使うので本文に `受付ID: {{reportId}}` の行を残す
（無ければ基盤が末尾に足す）。テンプレートが無い・無効・他 Project のもの・未置換の
項目が残る場合は汎用文面で送る（受付メールは文面を理由に止めない）。

### 返信のスレッドと結び

返信は毎回、送信側で決めた `Message-ID`（`<uuid@supportアドレスのドメイン>`）で送り、
保存する（プロバイダが自分の Message-ID を返した場合はそちらを優先）。次の返信は
`In-Reply-To` / `References` でそれに答え、件名は最初の送信の件名に `Re:` を付けたものに
揃うので、1件の問い合わせ・通報のメールは相手のメールソフトで1つの会話にまとまる。
相手がそれに返信すると、同じチケットに入る。

返信は全員に返信する。宛先はチケットの差出人、CC は相手の最新メールの差出人と To/Cc の
全員（差出人本人・このデプロイのアドレス・送信元と同じドメインのアドレスを除き最大10件）。
宛先は保存済みのメールから決め、リクエストからは指定できない。自動受付メールは差出人だけに送る。

`BRANDING.replyClosing` を設定すると、顧客へのすべてのメール（返信・受付メール）の
署名の直前にその1行を付ける。本文がすでにその文で終わっていれば重ねない。
ルート設定の `replyClosing` で Project ごとに上書きでき、空文字なら付けない。
受付メールなどの自動送信だけ外すときは、ルート設定に `receiptClosing: false` を指定する（運用者の返信には付く。v0.24.0 から）。

### 問い合わせの受付メール

送るかどうかと文面は Project ごとの設定（seed の `mailSettings[]`、D1 の `app_mail_settings`）で決める。
送信そのもの（いつ・誰に・1回だけ・再送）は基盤が行い、Project 側に送信処理を実装しない。

- `inquiryReceipt: false` — その Project には送らない。`appSlug` を省いた行はデプロイ全体の既定で、
  Project の行が優先する。未設定ならメールルート（`PROJECT_MAIL_PROVIDERS`）の同名項目、それも無ければ送る。
  メールルートの `inquiryReceipt` / `inquiryReceiptTemplate` は v0.10.0 の置き場所で、互換のために残している。
- `inquiryReceiptTemplate` — 文面に使う、その Project の返信テンプレートの key。

人が新しく問い合わせた時（Web フォーム、または既存スレッドに繋がらない新しいメール）に、
受付番号つきの自動受付メールを1回だけ送る。`Auto-Submitted: auto-replied` を付け、
タイムラインでは自動受付として表示し、初回返信（対応期限）には数えない。
送らないもの: 運営が作ったチケット、返信先の無いフォーム、既存スレッドへの追記、
通報（通報の受付メールがある）、このデプロイ自身の support アドレス、自動送信メール
（`Auto-Submitted`・`Precedence: bulk/list/junk`・`List-Id`・`Return-Path: <>`・
mailer-daemon / no-reply 等の差出人）。Web フォーム分は送信失敗を cron が24時間以内に再送する。

文面は次の順で最初に使えるテンプレート、無ければ基盤の汎用文面。
`inquiryReceiptTemplate`（Project 設定、無ければルート設定の key）→ `inquiry_receipt_<project slug の - を _ に>`
→ 共通の `inquiry_receipt`。有効で、その Project か共通のもので、未置換項目が残らないこと。
受付メールで使える置換: `{{appName}}`・`{{userName}}`・`{{supportUrl}}`・`{{ticketNumber}}`（受付番号）・
`{{receiptId}}`（会話の不透明ID）。`{{userName|お客様}}` のように `|` の後に書いた語は、値が無いときに使われる。
返信の照合には `受付番号: {{ticketNumber}}` か `受付ID: {{receiptId}}` の行を残す。
メールルートで `ticketNumberReceipt: true` の場合、返信を元のチケットに照合できたら、受信した件名を最後に送信した件名に戻して記録する。運営が返信時に変更した件名も、送信後は復元の基準になる。
テンプレートに件名があれば、Web フォームの受付メールはその件名で送る（無ければ `[受付番号] お問い合わせを受け付けました: 件名`）。
メールで届いた問い合わせへの受付は、元のメールへの返信（`Re:`）のまま。

## 2. コマンド

v0.8.0以降はmail-ingressにもCoreと同じprivate bucketを`PRIVATE_FILES`でbindする。D1はCoreだけが保持する。[配送・受信処理の復旧](delivery-jobs.md)を参照。

固定した tag を clone して依存を入れ、`scripts/deploy.mjs` にデプロイ側のディレクトリを渡す。

```bash
git clone --depth 1 --branch v0.3.1 https://github.com/example-org/inquiry-platform.git
cd inquiry-platform
pnpm install --frozen-lockfile
```

```bash
node scripts/deploy.mjs <deployment-dir> check
```

| コマンド | 何をするか |
|---|---|
| `check` | 設定済み Worker の `cf deploy --dry-run`。bindings と vars を目で確認する |
| `migrate` | `cf d1 migrations apply <api.config.ts の D1 id> --dir migrations` |
| `seed [--dry-run]` | `seed.ts` を SQL にして `cf d1 raw <id> --batch`（1 トランザクション）。`--dry-run` は SQL を表示するだけ |
| `deploy <api\|gateway\|mail-ingress\|share-mcp\|all> [--dry-run]` | デプロイ。`all` は api → gateway → 設定がある場合は mail-ingress、share-mcp の順 |

cf の認証は `cf auth login`、または CI では `CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID`。設定ファイルはコピーされず、デプロイ側のディレクトリから直接読まれる。

## 3. 初回セットアップ

Service Binding は相手の Worker が存在しないと作れないので、この順に行う。

1. **D1 と R2**。D1 は `cf d1 create --name <name>` で作り、ID を `api.config.ts` に入れる。添付・証跡や受信メールを使う場合は非公開の R2 を作って bind する。
2. **Migration**: `deploy.mjs <dir> migrate`。
3. **Secret**（Core。`cf workers secrets update <NAME> --worker <Core の Worker 名> --type secret_text`、または Cloudflare のダッシュボード）:
   - `HASH_PEPPER`（必須。`openssl rand -hex 32`。通報が入った後に変えると仮名 ID が繋がらなくなる）
   - `MAIL_API_KEY`（任意。無ければ返信の送信ボタンだけが無効）
   - `NOTIFICATION_EMAIL`（任意。[通知](notifications.md)）
4. **Core をデプロイ**して seed: `deploy.mjs <dir> deploy api`、`deploy.mjs <dir> seed`。`0011_project_mail_settings.sql` 適用後、seed の `mailSettings` は指定した Project のメール設定を同期します。未指定の Project は従来の環境変数へフォールバックします。
5. **API gateway をデプロイ**: `deploy.mjs <dir> deploy gateway`（従来の `admin` も互換で利用可能）。
6. **Cloudflare Access**: Zero Trust → Access → Applications で API gateway のホスト名に Self-hosted の Application を作り、AUD tag とチームドメインを `admin.config.ts` に入れて再デプロイ。未設定の間、gateway は**すべての**リクエストを拒否する（意図した失敗モード）。
7. **受信メール**: `apps/mail-ingress` に Secret `SUPPORT_FORWARD_EMAIL` を入れて `deploy.mjs <dir> deploy mail-ingress`。Email Routing は、新しいテスト用アドレスで往復を確認してから本来のアドレスを Worker に向ける。
8. **Project を繋ぐ**: Project の Worker に `@inquiry-platform/sdk` を入れ、`Intake` に Service Binding する（[packages/sdk/README.md](../../packages/sdk/README.md)）。運用者向けの画面、CLI、自動化は利用者が用意し、同 SDK の Operator API client を使う。標準機能を複製しない。ブラウザから別 Origin へ直接呼ぶ構成は CORS を提供しないため、同一 Origin または利用者側の BFF を使う。

## 4. バージョンを上げる

1. 新しい tag の変更点、特に `apps/api/migrations` の追加を確認する。
2. D1 を private にバックアップ（`wrangler d1 export <name> --remote --output <file>`。cf に D1 export が無いため、ここだけ Wrangler を直接使う）し、現在の Worker version を控える。
3. 新しい tag を clone して `check`。
4. `migrate` → `deploy all`。
5. Project 側の `@inquiry-platform/sdk` の tag も同じものに上げる。

ロールバックは直前の tag で `deploy all`。migration は forward-only で、古いコードは新しい列・表を無視するので D1 は戻さない。

## 通報を別の通報基盤で審査する

Project ごとに、新しい通報を独立した通報基盤へ渡せる。Project 側の変更は要らない（`Intake.submitReport` と証拠の送り方は同じ）。

| 設定 | 値 |
|---|---|
| `MODERATION`（`bindings.worker`） | 通報基盤の Worker。`props` は受付だけを許す |
| `PROJECT_FEATURES.<service id>.moderationPlatform` | `true` で、その Project の新しい通報を渡す。既定は `false` |
| 通報基盤側の binding | この Worker の `ReporterMail`。`props` は `{ caller, projects }` |

- この基盤に残るのは、通報者のアドレスとメールだけ（`forwarded_reports` / `reporter_messages`）。通報の内容・証拠・審査・受付番号は通報基盤とチケット基盤が持つ
- 渡す前に `delivery_jobs` へ残すので、通報基盤が止まっていても受け付ける。`report_forward` / `report_receipt` / `report_reply` は届くまで再試行する
- 証拠は預からない。通報基盤が受け取れないときは 503 を返すので、呼び出し側が送り直す
- 通報者の返信と添付は、送信者が通報者本人と一致したものだけを通報基盤に伝える
- 切り替え前の通報は、この基盤で最後まで扱う。設定を戻しても、渡した通報は通報基盤に残る
- `ProjectOperator` と `AdminCore` には、渡した通報は出ない。**審査する画面を用意してから切り替える**

有効にする前に migration `0032_moderation_platform.sql` を適用する。適用前にこの版の Worker を出すと、通報の受付が失敗する。

## チケットを別のチケット基盤へ写す

Project ごとに、チケットを独立したチケット基盤へ写せる。**この基盤のチケットが正のまま**で、画面・API・`ProjectOperator` の動きは変わらない。

| 設定 | 値 |
|---|---|
| `TICKET_PROJECTS` | `{ "<service id>": { "project": "my-app", "name": "My App" } }`。書いた Project だけを写す |
| `TICKET_PLATFORM`（`bindings.worker`、`Tickets`） | `props` は写す Project だけ、`can` は `read` / `import` / `admin` |
| `TICKET_PLATFORM_V1`（`bindings.worker`、`TicketsV1`） | 比較に使う。`can` は `read` だけ |

- 定期実行（5 分ごと）が、前回から変わったチケットを 1 回 8 件まで送る。相手が止まっていても受付には影響せず、復旧後に追いつく。送った時点の状態は `ticket_mirrors` に残る
- 送るのは件名・状態・優先度・期限・履歴の種類・内部メモ・関連付け。メッセージ本文とメールアドレスは送らない
- 相手に Project や種類が無ければ、閲覧専用（`copied`）で登録する。すでにある設定は変えない
- 1 時間に 1 回、送り残しがないときに両方の一覧を突き合わせて `ticket_mirror.compared` をログに出す。`differing` が 0 なら、件数・番号・状態・優先度・SLA が一致している。直前の変更がまだ届いていないと一時的に出る
- `ticket_mirrors.outcome`: `imported`＝写した、`waiting`＝次回もう一度送る、`refused`＝相手が受け付けない内容、`diverged`＝相手側で先に変更された。後の 2 つは人が確認する

有効にする前に migration `0033_ticket_mirrors.sql` を適用する。やめるときは `TICKET_PROJECTS` から外す。

## Held contacts

D1 が書き込めない間も、`Intake.submitContact` は問い合わせを受け付ける。Core の Durable Object `HeldContacts` が暗号化して保存し（鍵は `PII_ENCRYPTION_KEYS`）、復旧後に同じ `idempotencyKey` で登録し直す。二重の Ticket にはならない。Project 側の実装は要らない。

- 再試行は 1 分後、その後 5 分おき、1 時間を過ぎたら 30 分おき。登録できたら消し、登録できない間は消さない
- 待っている間は、通知基盤へ `contact.waiting` を Project ごとに最初と 1 日 1 回送る。本文・件名・氏名・メールアドレスは載せない
- 呼び出し元への返事は成功で、`ticketNumber` は `null`、`receiptId` は空文字になる。受付メールは登録できたときに送る
- 対象は基盤側の失敗だけ。入力の誤りや権限のない Project は、そのまま断る。`turnstileToken` を基盤で検証する受付と、通報・添付は保存しない
- Core の Worker 自体が応答しないときは保存できない。呼び出し元には失敗が返る

設定は `api.config.ts` の `exports` と `env` の 2 か所。`env` の `HELD_CONTACTS` が無ければ保存せず、これまでどおり失敗を返す。

```ts
exports: { HeldContacts: exports.durableObject({ storage: "sqlite" }) },
env: {
  HELD_CONTACTS: bindings.durableObject({ worker: "<Core の Worker 名>", exportName: "HeldContacts" }),
}
```

**初回のデプロイのあとは、それより前の version や tag に戻せない**（Durable Object の追加をまたぐ rollback は Cloudflare が拒否する）。止めるときは `env` の `HELD_CONTACTS` だけを外してデプロイする。`exports` は残す。保存済みの分の再試行は続く。`exports` を `deleted` にすると、保存済みの問い合わせも消える。

## Project専用ストレージのrelease

0015〜0019は共通schemaの準備。Projectごとの実名・prefix・生成migrationはデプロイ側に置く。
[Project storage移行](project-storage.md)の順で、対応Worker検証 → prepare → copy → verify → cutover → sealを実施する。
本番変更にはバックアップ、previewでの復元・照合、明示的承認が必要。既存D1・R2・3 Workerの構成は変わらない。

同じgatewayで担当Projectを分けるときは、複数のscope付きCore Service Bindingを宣言し、
`ADMIN_CORE_ROUTES`（Access subject → binding名）で選ぶ。値は実デプロイ設定だけに置く。
設定を省略した既存gatewayは従来のADMIN_COREを使う。設定した場合は未登録subjectを拒否する。
roleに `support` / `moderator` を追加。従来operatorからModeration判定権限を外したため、既存判定担当は
adminまたはmoderatorへ明示的に割り当てる。Support担当に署名権限を追加しない。

### Receipt quote and operator reply-all

A project mail route can opt into `inquiryReceiptQuoteBody: true` to append the first inbound message body to its customer receipt. Names, addresses, metadata and attachments are not appended. `inquiryReceiptCopyToNotification: true` copies that receipt to the project’s private notification address; this exposes the operator address to the requester and shares the quoted inquiry with the operator. Enable only when that email workflow is intended. The receipt uses the support address as Reply-To and records its Message-ID, so requester and operator reply-all messages join the original conversation. These options default to false; ordinary operator notifications remain body-free. `inquiryReceiptNumberAt: "end"` moves the ticket number of a form's generic receipt subject to the end (`お問い合わせを受け付けました: … [TK-000123]`); the default `"start"` keeps `[TK-000123] お問い合わせを受け付けました: …`. A reply naming the number anywhere in its subject is filed under the ticket either way. A project receipt template's own subject is unaffected.

`replyCcSupport: true` puts the project's `supportEmail` on the Cc of every operator reply and automatic receipt, so the support mailbox — and wherever mail-ingress forwards it — keeps the whole conversation. Previews show it; an operator's own Cc keeps it, and so does a receipt copied to the notification address (`inquiryReceiptCopyToNotification`); and handing it back in that Cc is accepted. The copy comes back through mail-ingress and is never filed: mail whose sender is one of this deployment's own addresses (`SUPPORT_EMAIL`, `NOREPLY_EMAIL`, `REPORT_EMAIL`, any route's `supportEmail`, `senderAddresses` or `senderDomains`, a project's mail-settings `supportEmail`) opens no inquiry and is added to none. Defaults to false.

A Project console's binding may also set `allowReplyOverrides: true` in its `ProjectOperator` binding `props`. Its replies may then name their own To, Cc and subject (`previewReply` shows the platform's choice first). It is off by default. Grant it only to a console whose users are trusted to send mail from the project's support address to any address; the support address itself is never accepted as a recipient, and the audit log records only that an override was used and how many addresses.

The same binding may also choose who a reply is from (`OperatorReply.from: { address, name? }`) and its signature (`OperatorReply.signature`, at most 2000 characters, sent where the project's signature would be, logo included). The address must be one the project's mail route lists: `senderAddresses` (exact addresses, up to 50) or any address at one of its `senderDomains` (up to 5, exact domain, no subdomains). Anything else is `FORBIDDEN`; a route that lists none allows none, so nothing changes for a project until it is configured. Reply-To and the Message-ID domain follow the chosen address, and the timeline records it as the sender. Every listed address, and every address at a listed domain, counts as this deployment's own in mail-ingress: mail from them opens no inquiry and is added to none, so staff writing to the support address from such an address do not create tickets. Replies *to* those addresses reach a ticket only if mail-ingress receives them (`APP_MAIL_ROUTES` route for each address). The audit log records `from` / `signature` among the overridden parts, never the address. The sending domain must be verified at the mail provider.

Project mail routes may set `signatureAccentColor` to a six-digit hex colour (for example `#995544`) for the signature’s left border. Other routes retain the default colour. Signature text remains plain text and cannot supply CSS.

A project route may pin `supportEmail` so the sender never falls back to a shared address. `requireVerifiedReplyParent: true` blocks a manual follow-up until a real provider Message-ID is known. Delivery webhooks should be signature-verified by the project API, which posts only `{transportId,messageId}` through its granted Intake route `/internal/projects/<slug>/mail-receipts`. Receipt processing is idempotent and may replace a legacy unconfirmed placeholder, but never a confirmed provider ID. Generated IDs are not treated as provider-confirmed when a transport ID exists.
