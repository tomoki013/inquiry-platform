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
      └─ notification_hub   : contact.received / report.received（番号と HTTPS リンク）

既存の会話へのメール返信 → Core: D1 batch (message + 配送ジョブ)
      └─ notification_hub   : mail.reply_received「新規返信」（番号と HTTPS リンク）
```

返信の通知は v0.23.0 から。メッセージごとに 1 回で、自動応答（不在通知など）は送らない。外部メールを使う Project（`EXTERNAL_MAIL_OPERATORS`）は、これまでどおり外部メールのイベントとして同じ `mail.reply_received` を送る。通知基盤では `mail.reply_received` の経路を設定すれば受け取れる（`event: "*"` なら設定不要）。

通知失敗は Ticket 作成を失敗させない。配送ジョブは Ticket と同じ batch で積み、失敗したら再試行する（[配送・受信処理の復旧](delivery-jobs.md)）。再送された受付は既存 Ticket を返し、通知も 1 回だけ送る。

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
