# 再設計 2026-12: 受付基盤のコアと、プラグインとしての通知

状態: 一部実装（2026-12-07）。調査基点は `main` の `05aae86`。決まったことと実装の状況は「0. 決定と実装」にまとめた。1〜8 は提案時のまま残す。0 と食い違う箇所は 0 が優先する。
[共通基盤の再設計案](platform-redesign.md)（問い合わせと通報の独立）と[保存先の再設計](storage-redesign.md)を前提にする。この文書はその先の構造を扱う。どの機能をコアに残し、何を外に出し、どの向きに依存させるかを決める。

## 0. 決定と実装（2026-12-07）

提案から次の点を簡単にした。新しい表と Queue を足さずに、すでにある経路を使う。

| 提案 | 決定 |
| --- | --- |
| `platform_events` outbox と `INQUIRY_EVENTS` Queue | 作らない。Core の配送ジョブ `notification_hub` がすでに outbox として働く（ticket 作成と同じバッチで積み、再試行する）。その出口を通知基盤の `EventPublisher` サービスバインディング（props `publisher: support-core`）にするだけでよい |
| `ProjectStatus` RPC | 作らない。既存の `InquiryOperations.countUntriagedInquiries()`（props `project`）を読み取り専用の入口として使う |
| 通知基盤の単独 D1 | 実施。D1 `tomokichi-notification`、Worker 名は `tomokichi-notification` のまま（Telegram の Webhook URL は変わらない） |
| Discord の Bot を 2 つ | 1 つにする。Product Request Hub（PRH）を廃止し、その Bot を通知基盤のプラグインへ移す（tomokichi-notification#5）。Zakkary 固有の `/ops` は zakkary-analytics が答える |
| 運用者メール・Web Push の移設 | 運用者メールは Core に残す（利用中で、新しい Secret が要らない）。Web Push は購読 0 件のため削除（段階 3） |

実装済み:

- 段階 0（読み取りの削減）: #52、v0.21.3。保守タスクの休止は見送り（効果が小さい）。
- 通知基盤の Discord プラグイン（配信先 `discord`、`DiscordMessages`、コマンド中継、設定の自動同期）: tomokichi-notification#5。
- Core のコード変更は不要。切り替えは設定だけで済む（tomokichi-studio `deploy/notification/README.md`）。

- 段階 3: v0.22.0。Core から `notification-discord`・`notification-gateway`・Push/VAPID・同居の通知基盤・`tomokichi-notifications` 依存を削除し、migration 0031 で `push_subscriptions` と `notification_hub_*` 表を消した。`notification-service` は運用者メールだけを扱う。`InquiryOperations` は zakkary-analytics の `/ops` が使うので残す。

残り: 段階 4・5。

## 1. 何が問題か

### 1.1 Core がすべてを知っている

Core（`apps/api`）は受付・会話・審査・顧客メールに加えて、運用者向けの通知もすべて持っている。

| 責務 | 実装 | 問題 |
| --- | --- | --- |
| 運用者へのメール・Web Push 通知 | `domain/notification-service.ts`、`packages/notification`、VAPID 鍵、購読表 | 受付基盤の利用者が使わない機能でも、Secret・表・Cron が Core に入る |
| Discord 通知（Webhook・Bot） | `domain/notification-discord.ts`、`services.ts` の `notification_discord` 分岐、`DISCORD_WEBHOOK_*` / `DISCORD_BOT_*` binding | 配送先が増えるたびに Core の配送ジョブ・設定スキーマ・binding が増える |
| 共有通知基盤の実行環境 | `notification-gateway.ts` が `tomokichi-notifications/runtime` を Core に組み込み、Core の D1 に通知表を置く | 通知基盤のコード・表・Queue・Telegram Secret が Core と一体でデプロイされる。通知の負荷・障害・D1 クォータが受付と同じ単位になる |
| 件数の集計（外部 Bot 向け） | `inquiry-operations.ts` の `countUntriagedInquiries` | 通知先の Bot が Core を呼び返す。依存が双方向になる |

`services.ts` の配送ジョブ処理は `inbound_email`、`failure_alert`、`notification_email`、`notification_push`、`notification_hub`、`notification_discord` を一つの関数で分岐する。新しい通知先を足すには、Core のコード・migration・設定・binding をすべて変える必要がある。

### 1.2 依存が循環している

参照デプロイでは次の呼び出しが同時に存在しうる。

```mermaid
flowchart LR
  Core -->|notification_discord: postInquiry| Bot[外部 Bot Worker]
  Bot -->|InquiryOperations.countUntriagedInquiries| Core
  Core -->|NOTIFICATION_HUB / NotificationGateway| Hub[通知基盤（Core に同居）]
  Gateway[通知 gateway Worker] -->|NotificationGateway RPC| Core
```

Core を更新すると Bot・通知 gateway の動作が変わり、Bot を更新すると Core の配送ジョブの結果が変わる。デプロイ順の制約（どちらを先に出すか）が文書と記憶に頼っている。

### 1.3 D1 の読み取りが操作ごとに発生する

`storage/database.ts` の `ProjectRegistry.entries()` は、保存先を解決するたびに `SELECT * FROM project_storage` を実行する。`forProject` は解決のたびに `platform_settings` の `project_storage_required` も読む。コメントは「invocation-local。RPC をまたいでキャッシュしない」としている。しかし同じ invocation の中でも、操作ごとに読み直している。全 Project の切替と seal（v0.9.0）が終わった後、この二つの値は運用中に変わらない。

参照デプロイで計測した 7 日間（2026-11-30〜12-07、`wrangler d1 insights`）の値:

| クエリ | 実行回数 | 読み取り行数 |
| --- | --- | --- |
| `SELECT * FROM project_storage ORDER BY project_id` | 83,261 | 581,070 |
| `SELECT value FROM platform_settings WHERE key='project_storage_required'` | 47,195 | 47,193 |
| `INSERT ... 'inbound_reconcile_cursor' ... ON CONFLICT DO UPDATE` | 1,748（書き込み 1,748 行） | — |

カーソルは値が変わらなくても毎回書いている。5 分ごとの Cron は 15 種類の保守処理を順番に実行し、何もない回でも同じ読み取りをする。D1 の無料枠（1 日 500 万行読み取り・10 万行書き込み）はアカウント内の全 DB で共有するので、この基盤の無駄な読み取りは他のサービスの上限も削る。

### 1.4 一つの D1 に表が増え続ける

Project ごとの専用表は 17 表ある。参照デプロイの D1 は 179 表になった。無料プランの D1 は 1 アカウント 10 個までなので、Project ごとに D1 を分けることはできない（[D1 limits](https://developers.cloudflare.com/d1/platform/limits/)）。表の数を増やさない方向で設計する。

## 2. 方針

1. **コアは「記録」だけを約束する。** 受付・会話・審査・顧客へのメールの記録と状態遷移が Core の責務。誰に何を知らせるかは Core の外で決める。
2. **外へは事件（イベント）だけを出す。** Core は確定した出来事を outbox に記録し、Queue に流す。受け手を知らない。受け手が何もいなくても Core は動く。
3. **依存は一方向。** Core → Queue → プラグイン。プラグインが Core のデータを読む必要があるときは、Core が公開する読み取り専用の入口（`ProjectStatus`）を使う。Core はプラグインを呼ばない。
4. **プラグインは自分の保存先・Secret・Cron を持つ。** Core の D1 に表を置かない。導入しなければ何も増えない。
5. **使わない機能は存在しない。** Project が通報を使わなければ、その Project の通報表は作らない。通知を導入しなければ、通知の Secret も表もない。

## 3. 目標の構成

```mermaid
flowchart TB
  subgraph Core["受付基盤（このリポジトリ）"]
    Intake[Intake / ProjectOperator]
    Gateway[API gateway]
    Ingress[mail-ingress]
    CoreW[Core: support / moderation / mail / platform]
    Outbox[(platform_events outbox)]
    CoreW --> Outbox
    Intake --> CoreW
    Gateway --> CoreW
    Ingress --> CoreW
    Status[ProjectStatus RPC（読み取り専用）]
    CoreW --- Status
  end
  Outbox -->|drain| Q[[Queue: inquiry-events]]
  Q --> Notifier
  subgraph Notifier["通知プラグイン（別リポジトリ・別 D1）"]
    Router[購読ルール]
    Router --> Email[メール]
    Router --> Push[Web Push]
    Router --> Telegram[Telegram]
    Router --> Discord[Discord]
  end
  Notifier -.->|/ops 等の集計だけ| Status
```

| 部品 | 持つもの | 持たないもの |
| --- | --- | --- |
| Core | 受付・会話・審査・顧客メール（受付・返信・受信）・添付・監査・番号・Project 設定・outbox | 運用者通知、Push 購読、VAPID、Discord / Telegram、通知設定画面の API |
| API gateway | Access 検証、認可、CSRF、`/api/*` | 変更なし |
| mail-ingress | 受信メールの転送・原文保存・Core への受け渡し | 変更なし |
| 通知プラグイン | 購読ルール、配送先ごとの Provider、再試行、配送履歴、運用者の端末・Bot、Bot コマンド | 問い合わせの本文・氏名・メールアドレス（受け取らない） |

顧客へのメール（受付メール・手動返信・受信メールの取り込み）は会話の記録そのものなので、Core に残す。外に出すのは「運用者に知らせる」機能だけ。

## 4. Core の内部構成

### 4.1 モジュール

`services.ts` の単一の組み立て関数を、モジュールごとの組み立てに分ける。モジュールは自分の表・Repository・サービス・保守タスクを持ち、他のモジュールの表を直接読まない。

| モジュール | 表 | 公開するもの |
| --- | --- | --- |
| `platform` | `apps`, `services`, `platform_settings`, 番号採番, 監査, `platform_events` | Project 解決、番号、監査、イベント発行 |
| `support` | Project 専用の `support_*`, `cases*` | 問い合わせの受付・会話・状態・SLA |
| `moderation` | Project 専用の `moderation_*` | 通報の受付・審査・判定・署名 adapter |
| `mail` | `app_mail_settings`, テンプレート, 送信記録, `delivery_jobs`（顧客メールと受信取り込みだけ） | 受付メール、返信、受信の取り込み |

`support` と `moderation` はお互いを知らない。通報の報告者に連絡するときは、`moderation` が `mail` を呼ぶ。今のように通報のたびに Support スレッドを作ることはしない（[platform-redesign](platform-redesign.md) の決定を実装する）。

### 4.2 イベント（outbox）

確定した出来事を、業務レコードと同じ D1 batch で `platform_events` に記録する。

```sql
CREATE TABLE platform_events (
  id TEXT PRIMARY KEY,            -- 決定的: "<type>:<主キー>"。再送しても同じ ID
  type TEXT NOT NULL,             -- 下表の種別
  project_id TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  created_at INTEGER NOT NULL,
  published_at INTEGER            -- NULL = 未送出
);
CREATE INDEX platform_events_pending ON platform_events(published_at) WHERE published_at IS NULL;
```

送出は `ctx.waitUntil` の即時 drain と Cron の回収の二段構え。部分索引のおかげで、未送出がなければ Cron の読み取りはほぼ 0 行。送出済みは 7 日で削除する。

| 種別 | いつ | payload |
| --- | --- | --- |
| `inquiry.created` | 問い合わせの受付が確定した | `ticketId`, `ticketNumber`, `project`, `source`（form / email） |
| `inquiry.reply_received` | 既存の会話に利用者のメールが入った | `ticketId`, `ticketNumber`, `project` |
| `report.created` | 通報の受付が確定した | `reportId`, `ticketNumber`, `project` |
| `delivery.failed` | 顧客メール・受信取り込みが再試行上限に達した | `jobId`, `kind`, `project`, `code` |
| `delivery.recovered` | 失敗していた配送が成功した | `jobId`, `kind`, `project` |

payload に本文・件名・氏名・メールアドレス・電話番号は入れない（現行の通知契約と同じ）。リンクは入れない。リンクはプラグイン側が Project ごとの設定（管理画面の URL テンプレート）で組み立てる。イベントの形は `packages/sdk` に `InquiryEvent` として公開し、`schemaVersion: 1` を付ける。破壊的な変更は種別名を変えて並行配信する。

Queue binding（`INQUIRY_EVENTS`）がないデプロイでは、outbox への記録自体を止める（`platform_settings` ではなく binding の有無で決める）。通知を使わないデプロイに表も書き込みも増えない。

### 4.3 読み取り専用の入口 `ProjectStatus`

Bot のコマンドなど、プラグインが件数を知りたい場合のために、Core は `ProjectStatus` RPC entrypoint を公開する。`props: { project }` で範囲を固定し、次だけを返す。

- `untriagedInquiries()`: 未受付（`NEW`・`TRIAGE`）の件数
- `openReports()`: 未審査・審査中の件数
- `failedDeliveries()`: 失敗中の配送件数

現行の `InquiryOperations.countUntriagedInquiries` はこれに置き換える。プラグインは Core を書き換える操作を呼べない。運用操作は既存の gateway / ProjectOperator（それぞれの認証の内側）で行う。

### 4.4 保守タスク

Cron の 15 処理を、モジュールが登録する保守タスクにする。各タスクは「やることがあるか」を索引だけで判定し、なければ次の実行まで休む（`maintenance_state(name, idle_until)`）。カーソルは値が進んだときだけ書く。

## 5. 保存先

Project ごとに D1 を分けることは無料プランの上限（10 DB）でできない。単一 D1 と Project 専用の表は維持する。そのうえで、実行時のコストと表の数を減らす。

1. **Registry をデプロイ設定から読む。** seal 済みのデプロイでは、Project → 表 prefix の対応は運用中に変わらない。`PROJECT_STORAGE`（JSON var、デプロイ側で生成）に移し、実行時の `project_storage` と `project_storage_required` の読み取りをなくす。`project_storage` 表は監査と照合のために残す。起動時の照合で設定と表が食い違えば、書き込みを拒否する。
2. **機能ごとに表を作る。** 専用表の生成（`storage/migration.ts`）を `support` / `moderation` / `mail` の単位に分ける。`PROJECT_FEATURES` で無効な機能の表は作らない。通報を使わない Project は `moderation_*` の 4 表を作らない。添付・下書きを使わない Project は、その表も作らない。
3. **移行用の仕組みを片付ける。** `copying` 状態、旧表への fallback、seal の trigger（`0019_sealed_storage_fences.sql`）は、全 Project が `active` のデプロイでは役目を終えている。新しいデプロイでは最初から専用表だけを作り、旧表を作らない。既存のデプロイは forward-only の migration で trigger を外す。旧表の削除は、論理 export を取ってからの別手順にする。
4. **横断一覧は読みを絞る。** `aggregateDatabase` の UNION は、権限と機能で対象 Project を絞ってから組み立てる。件数だけ欲しい場面（ダッシュボード、`ProjectStatus`）では本文の表を JOIN しない。

## 6. 通知プラグイン

通知は別リポジトリの通知基盤（`EXTENDING.md` の Provider・Interaction Adapter を持つもの）を、この基盤のプラグインとして使う。この基盤が決めるのはイベントの契約だけ。

### 6.1 受け取り

- Queue `inquiry-events` の consumer になる。イベント ID で冪等に受け付ける。
- 購読ルール: `(project, event type) → 配送先の一覧`。配送先は Provider と宛先（メールアドレス、Push 端末の集合、Telegram チャット、Discord チャンネル ID）。
- リンク: Project ごとの `ticketUrlTemplate`（`{ticketNumber}` を置換）を通知基盤側に持つ。

### 6.2 Provider

| Provider | 現行の置き場所 | 移した後 |
| --- | --- | --- |
| メール | Core の `notification_email` | 通知基盤のメール Provider（Resend）。資格情報は通知基盤の Secret |
| Web Push | Core の `packages/notification/push`、VAPID、購読表 | 通知基盤の Push Provider。購読の登録 API は通知基盤が持つ。管理画面は登録先を通知基盤に変える |
| Telegram | Core に同居した通知基盤 | 単独の通知基盤（自分の D1） |
| Discord | Core の Webhook / Bot binding | 通知基盤の Discord Provider（Bot token を持ち、チャンネル ID に投稿。`nonce` と `enforce_nonce` で重複を防ぐ） |

Provider は同じ契約（宛先の検証、送信、エラー分類、冪等キー）を実装する。新しい配送先を足しても、この基盤は変更しない。

### 6.3 Bot のコマンド

Discord や Telegram のコマンド（未対応件数の確認など）は、通知基盤の Interaction Adapter が受ける。件数は `ProjectStatus` を呼ぶ。コマンドの応答に載せるのも、件数・番号・リンクだけ。

## 7. 移行

各段階は単独でリリースでき、途中で止めても動く。

| 段階 | 内容 | 互換性 |
| --- | --- | --- |
| 0. 読み取りの削減 | Registry の invocation 内メモ化、`project_storage_required` の一回読み、カーソルの変更時書き込み、保守タスクの休止 | 外部契約は変わらない。すぐ出せる |
| 1. outbox | `platform_events` と `INQUIRY_EVENTS` を追加。既存の通知と並行してイベントを出す | 既存の通知は止めない |
| 2. 通知の切替 | 通知基盤を単独 D1 にし、Queue を購読。Project ごとに通知を切り替え、二重通知がないことを確かめる。Core の `notification_*` 配送を Project ごとに無効化 | Push 購読は再登録が必要（端末の鍵を移せないため）。管理画面に再登録の案内を出す |
| 3. Core から削除 | `notification-service`、`notification-discord`、`notification-hub`、`notification-gateway`、`inquiry-operations`、`packages/notification/push`、VAPID、通知設定 API、`tomokichi-notifications` 依存を削除。`ProjectStatus` を公開 | gateway の `/api/notifications/*` を削除する。この API を使う管理画面は、通知基盤の設定へ移す。gateway の API 一覧が変わるので新タグを切る |
| 4. 保存先 | Registry を設定へ。機能別の表生成。trigger の撤去 | 新規デプロイの手順が変わる。既存デプロイは migration で移る |
| 5. モジュール化 | `services.ts` の分割。通報の Support スレッド作成をやめ、`moderation` → `mail` に置き換え | 既存の通報の会話はそのまま読める |

段階 0 は外部契約を変えないので、他の段階より先に出せる。段階 2 の Push の再登録は利用者の作業を伴う。ここだけは日程を決めて告知する。

## 8. 決めること

- 運用者へのメール通知を通知基盤の Provider に移すか、受付メールと同じ Core の `mail` に残すか。この文書は前者を提案する（「運用者に知らせる」の責務を一か所にするため）。
- `delivery.failed` を通知基盤で受けたとき、誰に知らせるか（現行の `failure_alert` は運用者メール）。
- イベントの保持期間（提案: 送出済み 7 日）。
