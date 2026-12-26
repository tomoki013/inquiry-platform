# Support 通知

最終更新: 2026-12-07。Core が送る運用者向けの通知は 2 つだけになった。運用者へのメールと、通知基盤（tomokichi-notification）へのイベント（新着と返信）である。Telegram・Discord などの配信先は通知基盤が持つ。Web Push は v0.22.0 で削除した。

## 責務分離

```text
Support DB (Core D1) = 問い合わせ・通報の唯一の正本
API gateway          = 認証・認可済みの標準 API
Core → Email         = 運用者へのメール（番号だけ）
Core → NOTIFICATION_HUB = 新着イベント。配信先は通知基盤が決める
```

`TicketNotificationEvent`（`packages/core/src/notifications.ts`）は `ticketId / ticketNumber / category / app` だけを持つ。本文、件名、氏名、メールアドレス、時刻は通知に入らない。

## フロー

```text
Project → Intake.submitContact / Intake.submitReport
  → Core: D1 batch (ticket + message + audit + 配送ジョブ)
      ├─ notification_email : 番号 + 種別 + Project 名 + リンク
      └─ notification_hub   : contact.received / contact.received_by_mail / report.received（番号と HTTPS リンク）

配送ジョブの失敗
      └─ メール、または notification_hub の delivery.failed（処理の種類と管理画面のリンク）

D1 が書き込めない間の問い合わせ → HeldContacts
      └─ notification_hub   : contact.waiting（Project だけ。[Held contacts](deployment.md#held-contacts)）

既存の会話へのメール返信 → Core: D1 batch (message + 配送ジョブ)
      └─ notification_hub   : mail.reply_received「返信が届きました」（番号と HTTPS リンク）
```

題名は `【Project 名】新しいお問い合わせ` のように、どの Project の何かを先に書く。同じ内容を表とボタンにした `card` も付け、対応する配信先（Telegram）ではカードで表示する。カードに載せるのも Project 名・受付番号・リンクだけ。`card` を知らない古い通知基盤には、文字だけで送り直す。絵文字は送信失敗・不達の `⚠️` だけに使う。

配送を確かめるときは、テスト通知の配送ジョブを Core の D1 に入れる。次の Cron（5 分ごと）が通常と同じ経路で送る。Ticket は作らず、`notification.test` として届く（`event: "*"` の経路だけが受け取る）。同じ `id` は 1 回だけなので、送り直すときは `id` と `ticketId` の日付を変える。

```sql
INSERT INTO delivery_jobs(id,service_id,kind,payload,next_attempt_at,created_at,updated_at)
SELECT 'notify-hub-test-2026-01-01-'||s.slug,s.id,'notification_hub',json_object(
  'event','test','ticketId','2026-01-01-'||s.slug,'category','inquiry',
  'project',s.slug,'projectName',s.name,'ticketNumber','TEST',
  'ticketUrlTemplate',COALESCE(NULLIF(m.ticket_url_template,''),'https://operator.example.com/tickets/{ticketNumber}')
),strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM services s LEFT JOIN app_mail_settings m ON m.app_id=s.id WHERE s.slug IN ('my-app');
```

返信の通知は v0.23.0 から。メッセージごとに 1 回で、自動応答（不在通知など）は送らない。外部メールを使う Project（`EXTERNAL_MAIL_OPERATORS`）は、これまでどおり外部メールのイベントとして同じ `mail.reply_received` を送る。通知基盤では `mail.reply_received` の経路を設定すれば受け取れる（`event: "*"` なら設定不要）。

通知失敗は Ticket 作成を失敗させない。配送ジョブは Ticket と同じ batch で積み、失敗したら再試行する（[配送・受信処理の復旧](delivery-jobs.md)）。再送された受付は既存 Ticket を返し、通知も 1 回だけ送る。

### 運用者メールを通知基盤へ移す

`PROJECT_FEATURES` の `notifyEmail` が、Project ごとの切り替え。`inquiry` と `report` の両方を `false` にすると、Core はその Project の運用者へメールを送らない。新着は通知基盤のイベントだけになり、処理の失敗も `delivery.failed` として通知基盤へ送る。

1. 通知基盤に、その Project の `contact.received`・`report.received`・`delivery.failed` をメールの配信先へ送る経路を作る
2. すぐに `notifyEmail` を `false` にしてデプロイする。1 と 2 の間だけ、新着のメールが両方から届く
3. 戻すときは `notifyEmail` を `true` にし、1 の経路を無効にする

メールで届いた問い合わせは `contact.received_by_mail` になる。受信メールを運用者へ転送している Project では、この経路を作らない。同じ問い合わせが 2 通届くのを防ぐため。`contact.received` だけを指定した既存の経路は、メールからの新着を受け取らなくなるので、必要なら経路を足す。

## API 契約

- `GET /api/notifications` … `{ emailConfigured, settings: { emailEnabled } }`
- `PUT /api/notifications/settings` … `{ emailEnabled }`。古いクライアントが送る push 系のキーは無視する

対象操作者は request body ではなく検証済み JWT の subject から決める。

## 設定

| Worker | 名前 | 種別 |
|---|---|---|
| Core | `NOTIFICATION_EMAIL` | secret |
| Core | `MAIL_API_KEY` | secret |
| Core | `NOTIFICATION_HUB` | service binding（`EventPublisher`、`props.publisher`） |

`OPERATOR_TICKET_URL_TEMPLATE` は `https://operator.example.com/tickets/{ticketNumber}` のような URL template。Project ごとの差し替えは seed の `mailSettings[].ticketUrlTemplate`（`app_mail_settings.ticket_url_template`）で行う。メールと通知基盤の両方に効く。

`NOTIFICATION_HUB` は通知基盤の `EventPublisher` RPC entrypoint に bind し、`props.publisher` に登録済みの publisher ID（例 `support-core`）を入れる。Project ごとの配信先は通知基盤側で設定する。通知基盤で有効にしていない Project は何も送られない。

集計用の `InquiryOperations` は `props: { project: "example" }` で指定された Project の未受付件数を返す。対象はフォームとメールの `NEW`・`TRIAGE`。読み取りだけで Ticket は更新しない。

問い合わせの受付IDを Ticket 番号に揃える場合は、同じ Project のメール設定で `ticketNumberReceipt: true` を指定する。位置は `inquiryReceiptNumberAt` で選ぶ。

## v0.22.0 での削除

- Web Push（`packages/notification/src/push`、VAPID、`push_subscriptions`、`/api/notifications/push/*`）。
- Core に同居していた通知基盤（`NotificationGateway`、`NOTIFICATION_JOBS`、`NOTIFICATION_PUBLISHER`、`NOTIFICATION_TELEGRAM_*`）と `notification_hub_*` 表。
- `PROJECT_MAIL_PROVIDERS` の `discordWebhookBinding` / `discordBotBinding`。Discord は通知基盤の配信先で設定する。
- `PROJECT_FEATURES` の `notifyPush` は読み込めるが無視する。

migration `0031_drop_push_and_embedded_hub.sql` が上の表を消す。通知基盤を Core と同じ D1 で動かしていた環境は、適用前に通知基盤側へ表を移すこと。古い `notification_push` / `notification_discord` の配送ジョブは何もせず完了する。
