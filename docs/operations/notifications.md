# Support 通知

最終更新: 2026-09-27。通知は Core が所有し、利用者には同じ API と通知 payload だけを提供する。UI、PWA、Service Worker はこの repository には含めない。

## 責務分離

```text
Support DB (Core D1) = 問い合わせ・通報の唯一の正本
API gateway          = 認証・認可済みの標準 API
Email / Web Push / Discord = 新着の通知だけ
利用者               = 任意の画面・CLI・自動化
```

`TicketNotificationEvent`（`packages/core/src/notifications.ts`）は
`ticketId / ticketNumber / category / app` だけを持つ。本文、件名、氏名、メールアドレス、時刻は通知 payload に入らない。`renderTicketNotificationMail()` と `renderPushPayload()` が唯一の変換点である。

## フロー

```text
Project → Intake.submitContact / Intake.submitReport
  → Core: D1 batch (ticket + message + audit)
  → Core: notify({ ticketId, category })
      ├─ Email : 番号 + 種別 + Project 名 + リンク
      └─ Push  : { type, ticketNumber, category, app, title, url }
```

通知失敗は Ticket 作成を失敗させない。通知は batch 確定後に `ctx.waitUntil` で実行する。`idempotencyKey` / `externalReportId` の再送は既存 Ticket を返し、通知も 1 回だけ送る。

## API 契約

通知設定と端末管理は API gateway の次の標準 path で行う。

- `GET /api/notifications`
- `PUT /api/notifications/settings`
- `POST /api/notifications/push/subscriptions`
- `POST /api/notifications/push/unsubscribe`
- `DELETE /api/notifications/push/subscriptions/:id`

全 path は Access JWT の再検証、role による認可、JSON 入力検証、`private, no-store` を gateway/Core で強制する。対象操作者は request body ではなく検証済み JWT の subject から決める。利用者はこれらの機能を Project 側で再実装しない。

## セキュリティ

v0.8.0から配送失敗をD1に保持し、自動再試行と手動復旧を行う。設定と保持期限は[配送・受信処理の復旧](delivery-jobs.md)を参照。

- 通知には Ticket 番号・種別・Project 名・リンクだけを載せる。
- `endpoint` / `p256dh` / `auth` は API response と監査 metadata に返さない。
- 他人の購読は list に出ず、revoke も `NOT_FOUND` とする。
- Web Push は RFC 8291 / RFC 8292 を `packages/notification` の Web Crypto 実装で行う。通知 URL はデプロイ設定の `OPERATOR_TICKET_URL_TEMPLATE` から生成し、利用者の UI の route を基盤が固定しない。
- `404/410` の push endpoint は失効し、それ以外の送信失敗は Ticket 作成結果に影響させない。

## 設定

| Worker | 名前 | 種別 |
|---|---|---|
| Core | `VAPID_PUBLIC_KEY` | var |
| Core | `VAPID_SUBJECT` | var |
| Core | `VAPID_PRIVATE_KEY` | secret |
| Core | `NOTIFICATION_EMAIL` | secret |
| Core | `MAIL_API_KEY` | secret |

`OPERATOR_TICKET_URL_TEMPLATE` は `https://operator.example.com/tickets/{ticketNumber}` のような URL template。利用者が作る運用クライアントの実際の route を指定し、`{ticketNumber}` だけを基盤が差し替える。

Project が自分の管理画面を持つ場合は、seed の `mailSettings[].ticketUrlTemplate`（`app_mail_settings.ticket_url_template`、migration 0012）でその Project の通知リンクだけを差し替える。メールと Web Push の両方に効く。

Discord は Project の `PROJECT_MAIL_PROVIDERS` に `discordWebhookBinding: "DISCORD_WEBHOOK_EXAMPLE"` を設定し、Core Worker の同名 Secret に非公開チャンネルの Webhook URL を登録すると有効になる。新しい問い合わせだけを対象にし、Ticket 番号・種別・Project 名・管理画面リンクを送る。Secret 登録後の新着から配送し、送信失敗は配送処理画面から追跡できる。先に migration `0024_discord_delivery_jobs.sql` を適用する。

既存の Discord Bot を使う Project は、代わりに `discordBotBinding: "DISCORD_BOT_EXAMPLE"` と同名の private Service Binding を設定できる。受信側の `postInquiry(ticketNumber, jobId)` は、投稿成功時に `true`、投稿先チャンネルが準備中の場合に `"waiting_for_channel"`、配送失敗時に `false` を返す。チャンネル準備中の配送ジョブは `DISCORD_CHANNEL_UNAVAILABLE` として再試行し、チャンネルが使えるようになった時点で送る。再試行を使い切ったジョブは配送処理画面に残り、チャンネルを用意した後に再実行できる。Bot 側で Ticket 番号から管理画面リンクを組み立て、ジョブ ID を再試行時の重複防止に使う。同じ Project に両方を設定したときは Bot を使う。

集計用の `InquiryOperations` は `props: { project: "example" }` で指定された Project の未受付件数を返す。対象はフォームとメールの `NEW`・`TRIAGE`。件数の取得はチケットの更新を伴わない。

問い合わせの受付IDを Ticket 番号に揃える場合は、同じ Project のメール設定で `ticketNumberReceipt: true` を指定する。位置は `inquiryReceiptNumberAt` で選ぶ。新規のフォーム受付、一次返信、運用画面の表示に適用される。過去のメールの UUID は返信の照合に使える。

具体的な値はデプロイ側の設定に置く。API gateway は通知を送らず、Core の結果を認証済み利用者へ返すだけである。

## Shared notification hub

A deployment can bind `NOTIFICATION_HUB` to the notification Worker's `EventPublisher` RPC entrypoint. Configure the binding once with `props.publisher` set to the deployment's publisher ID, for example `support-core`. Apply the delivery-job migration to the platform and project databases that run Core before enabling the binding.

Register each project's existing slug, label and delivery destination at the hub using its `service-register` command. Core publishes `contact.received` or `report.received` for newly created tickets. A project that is not enabled at the hub creates no notification there. Turning the integration on requires no client SDK or form changes.

Core queues the notice with the ticket transaction and retries with the same event ID and payload. The payload contains only the type, ticket number and HTTPS operator link. It uses the project's configured ticket URL template or the deployment's default. The project continues to manage replies and ticket status in its existing operator client.


For a shared D1 deployment, give Core the `NOTIFICATION_JOBS` queue producer and set `NOTIFICATION_PUBLISHER` to the registered publisher ID. Apply the notification hub's separate shared migration ledger to the same D1 before enabling the binding. The public notification gateway binds to the Core entrypoint `NotificationGateway` with `props.caller` set to `notification-gateway`. Core runs notification maintenance on its existing Cron. Store the Telegram credentials as `NOTIFICATION_TELEGRAM_BOT_TOKEN` and `NOTIFICATION_TELEGRAM_WEBHOOK_SECRET` on Core and keep subrequest tracing disabled.
