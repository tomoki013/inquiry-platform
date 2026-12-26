# Operations Tickets

## Existing system investigation and mapping (2026-09-17)

Admin Core owns D1 and private R2. The API gateway is authenticated on every route by Cloudflare Access JWT validation; cookie-authenticated mutations also require same-origin JSON. Public support/report ingestion lives in apps/api, and parsed inbound email in apps/mail-ingress. Both call private Service Bindings. Public callers receive receipt identifiers only; no public ticket read API will be added.

| Existing source | New representation |
| --- | --- |
| support_threads | tickets, preserving UUID through a source mapping |
| reports + support_thread_id | one REPORT ticket for the linked conversation; report detail remains separate |
| support_messages | ticket_messages with independent direction and visibility |
| internal_note | INTERNAL; separate note API with no mail capability |
| report_events / audit_logs | preserved, projected into the unified timeline |
| support_drafts / support_reply_sends / mail headers | retained in mail transport compatibility layer |
| report_attachments / support_attachments | retained; authenticated access only |
| apps | services with stable app IDs; correspondence with no app uses the default service (`platform_settings.default_service_id`, else `unassigned`) |
| support open / pending_user | NEW / WAITING_CUSTOMER |
| support resolved / spam | CLOSED + RESOLVED / SPAM |
| reports open / reviewing / actioned / closed | NEW / TRIAGE / RESOLVED / CLOSED |
| report low / normal / high | P4 / P3 / P2 |
| content_deleted / no_action | CONTENT_REMOVED / NO_ACTION_REQUIRED |

A linked report takes lifecycle precedence over its mail thread during migration: a resolved correspondence does not imply moderation has completed. Unknown historical resolution codes are retained and map to OTHER. Historical ACKs are not invented. Successfully sent report receipt emails count as the first customer response. Failed sends and reports without an email address remain unanswered. Migration 0008 backfills the earliest successful receipt time, including tickets with a later manual reply. The automatic flag remains visible on the message. Inquiry receipts (`inquiry-receipt-<thread>`) are also flagged automatic but never count as the first response: being told a question arrived is not an answer.

## Rollout

1. Add domain and additive D1 schema; no legacy table deletion.
2. Backfill using unique source keys and stable message/event IDs. Re-running does not overwrite operator edits or duplicate records.
3. Keep existing ingestion and mail transport, synchronizing durable inputs transactionally into Ticket Core.
4. Route admin operations through TicketService with optimistic revision checks and events.
5. Move navigation/list/detail/dashboard to tickets. Preserve old URLs and moderation signing/evidence access.
6. Retire legacy editing entry points only after compatibility tests pass. Retain source records and mail transport tables.

## Lifecycle

NEW → TRIAGE → ACKNOWLEDGED → IN_PROGRESS → RESOLVED → CLOSED. ACK is also available directly from NEW. IN_PROGRESS can wait on the customer or internally; either wait can resume work. CLOSED/RESOLVED can reopen to IN_PROGRESS with a REOPENED event. Spam and withdrawn/invalid/duplicate requests may be resolved at triage without fictitious investigation. A resolution is mandatory on resolution/closure; reopening clears the current resolution but retains history.

## Priority and SLA

Impact × urgency: HIGH/HIGH=P1; HIGH/MEDIUM or LOW=P2; MEDIUM/HIGH=P2; LOW/LOW=P4; remaining combinations=P3. Overrides require a recorded reason. SLA defaults (minutes): P1 15/30/240, P2 60/240/1440, P3 480/1440/4320, P4 1440/2880/best-effort for ACK/first customer response/resolution. Elapsed UTC time, no business calendar or paused waiting clock. Risk begins at 80%; breached at the deadline. Imported unknown ACKs remain visibly unknown. Goals are snapshotted for existing tickets so settings edits do not retroactively rewrite targets.

## Integrity

Ticket UUID is separate from a monotonic TK number. No hard-delete endpoint. Mutations and append-only events commit together. Internal notes have their own route and cannot reach the mail provider. Merge retains source tickets and messages, closes the source as DUPLICATE and links to its target. Report-specific content operations retain the signed proposal/manifest path; selecting a resolution alone never deletes content.

## Operator workflow

- Open **Tickets** for the shared queue, or **通報 / 障害 / 問い合わせ** for filtered views. Old detail URLs redirect to the corresponding ticket.
- ACK records the first acknowledgement once. Start work, choose customer/internal wait, and record the next action and deadline. Deadline inputs use the operator's device timezone; day filters explicitly use UTC.
- Resolve with a result, then close. To edit a closed ticket, reopen to IN_PROGRESS. A customer reply to a waiting/resolved/closed ticket resumes work and adds a status/reopen event. There is no automatic close scheduler in this release.
- A missing requester email shows an internal-note-only composer. Public replies retain existing idempotency, Message-ID/In-Reply-To/References, report Reply-To routing, automatic signature insertion and signature-free drafts. Replying does not automatically choose a waiting status.
- A Project registered in `SIGNED_MODERATION` still requires the signed content action. Select deletion or no action there; "no action" lets the Project undo whatever it hid while the report was open. A status/resolution label alone cannot perform or bypass that operation.
- Relations are available across requesters. Merge requires matching requester email, a nonterminal canonical target, and completed moderation on any source report. Original messages stay on the source; the target links that history and receives subsequent replies. Search can find merged ticket numbers; normal queues hide merged sources.
- Operational service/type classification does not rewrite original evidence or the original mail transport's product branding.
- Settings can maintain services, components, type-scoped categories, groups, assignees and SLA goals. Deactivate master records rather than deleting them. This does not grant login access: Cloudflare Access remains the authorization boundary.

## API and privacy boundary

All `/api/tickets/*` endpoints are on the API gateway behind Access, including masters and reply context. JSON mutations require the common gateway protections. Core is reachable only by existing private Service Bindings. Public support/report intake has no ticket read endpoint.

| Method / path | Purpose |
| --- | --- |
| GET /api/tickets | Filters/search, count and bounded page; no message bodies |
| GET /api/reports/tickets | Report ticket list with filters, count and pagination; requires moderation read permission |
| POST /api/tickets | Internal ticket creation |
| GET /api/tickets/:id | Ticket plus a 50-item timeline page |
| PATCH /api/tickets/:id | Validated changes with expected revision |
| POST /api/tickets/:id/ack | Idempotent ACK |
| POST /api/tickets/:id/notes | Internal-only note with idempotency key |
| POST /api/tickets/:id/relations | Relation without moving data |
| POST /api/tickets/:id/merge | Merge with both expected revisions |
| GET /api/tickets/dashboard | Operations counts and queues |
| GET / POST /api/tickets/masters | Master data and SLA settings |

The legacy list and dashboard cover both domains by default. Pass `domain=inquiry` for inquiries and incidents, or `domain=report` for reports. The filter applies to search, totals and pagination. Existing Project Operator callers can select reports with `listTickets({ sources: ["report"] })`.

The existing support reply/draft/template and authenticated attachment routes remain as the mail/evidence transport. Legacy lifecycle mutation routes return 409 so they cannot bypass the Ticket service. There is no ticket/event/message delete API. Notes are written by a service that has no mail provider. Important service failures emit structured `admin_core.error` logs with operation scope; validation/conflict failures have explicit API error codes.

## Deployment and recovery

1. Export the D1 database to a private backup and record current Worker versions. Run the rehearsal and the relevant Core/Web/API/mail tests.
2. Apply D1 migration 0006 before deploying any code that reads the new tables. The existing ingestion code continues writing legacy records; transactional triggers populate the new model.
3. Deploy Admin Core, then the API gateway. Existing API and mail ingress contracts remain compatible.
4. Compare legacy/source/message counts and foreign keys remotely. Check unauthenticated ticket APIs are denied, and check authenticated queue/detail rendering. Do not send customer emails as a deployment test.
5. If a new client needs rollback, disable operator mutations while investigating. Retain additive tables/triggers and deploy a corrected Worker. Do not drop new tables or blindly restore the pre-migration export after new messages have arrived; that would discard later data. Restoring old API routes also requires reconciliation of lifecycle edits, so prefer a forward fix.

The initial release intentionally excludes automation, AI replies, on-call scheduling, complex SLA calendars and incident-specific root-cause forms. INCIDENT tickets, relations and manual follow-up are available on the shared core.

## ドメイン分離後の操作

通報の最終判定・再審査はReport APIを使う。一般TicketのRESOLVED/CLOSEDや処理結果の変更では通報を判定できない。
`POST /api/reports/:id/review` は審査権限、status/resolution/decisionは判定権限を必要とする。
署名必須Projectではprepare → 署名 → completeを使う。失敗は同じ操作IDで再試行する。
メールの会話を再開しても通報の処理結果は変わらない。通報のSLAはSupportの違反計算から外れる。
TicketのProject移管・異なるProjectとの結合は通常APIで行わず、専用のデータ移行としてレビューする。

## チケット基盤への切り替え

`TICKET_PLATFORM` のチケット基盤へ、プロジェクトごとに問い合わせのチケットを移せる。画面・SDK・メールの使い方は変わらない。
通報のチケットはここでは移らない(次の「通報基盤への引き渡し」)。運営から出した外部メールも、ここに残る。

| | 移した後に正となる場所 |
| --- | --- |
| 番号・状態・処理結果・担当・優先度・SLA・次のアクション・内部メモ・関連付け・履歴 | チケット基盤 |
| 受付・本文・メールアドレス・返信・添付・テンプレート・署名 | この基盤 |

チケット基盤へ送るのは、件名・概要・受付経路・この基盤での ID・画面の URL と、「返信が来た」「返信した」「消去した」の事実だけ。本文とメールアドレスは送らない。

### 手順

1. `TICKET_PROJECTS` に `{ project, name }` を書く。全件が写され、毎日の比較の `ticket_mirror.compared` で `differing: 0` になるのを待つ。
2. binding の `can` に `read`・`import`・`admin`・`intake`・`operate` を付け、`caller` を `inquiry-platform` にする。
3. 対象に `switched: true` を足して配備する。次の定期実行で、写しがすべて最新のときだけ切り替わり、`ticket_handoff.switched` が記録される。
   写しが遅れている間は `ticket_handoff.waiting` が残りの件数を示し、これまでどおりここで動く。拒否された写し・向こうで変更された写しがあると、切り替わらない。
4. 受付・返信・通知・一覧を確認する。

### チケット基盤が止まっているとき

受付と返信は続く。受付番号は空で返り、復旧後の定期実行でチケットが作られる。まだ送っていないものは、`ticket_links` がない問い合わせと `ticket_notices` がないメッセージから分かるので、別の送信待ちの表はない。
一覧・詳細・操作は「チケット基盤から応答がありません」になる。古い状態は見せない。
`rejected` が入った行は、向こうが受け付けなかったもの。原因を直して行を消すと、もう一度送る。

### 戻すとき

`switched` を外すと、ここのチケットに戻る。切り替え後の状態・担当・メモはここにないため、先にチケット基盤で差分を確認する。
もう一度切り替えるには、差分を直したうえで `ticket_switches` のそのプロジェクトの行を消す。

## 通報基盤への引き渡し

`PROJECT_FEATURES` で `moderationPlatform: true` にすると、新しい通報は通報基盤へ渡る。すでにある通報は、次をすべて満たすと定期処理が1回に4件ずつ引き渡す。

- プロジェクトがチケット基盤へ切り替わっている
- `MODERATION` の binding の `can` に `intake`・`read`・`import` があり、`projects` にそのプロジェクトがある
- `TICKET_PLATFORM` の binding の `can` に `import` がある

1件ごとに、写す → 読み返して内容・状態・履歴・証拠の記録を比べる → チケットの作成元を通報基盤に替える → ここでの操作を止める、の順に進む。受付番号は変わらない。違いがあれば引き渡さず、次の回にやり直す。結果は `report_handover.*` としてログに出る。

| ログ | 意味 |
|---|---|
| `moved` | 引き渡した |
| `held` / `DIFFERS:…` | 写しと違う。違う項目の名前だけを出す |
| `held` / `EVIDENCE_KEPT` | 証拠のファイルがまだある。保存期限が切れてから引き渡す |
| `held` / `CHANGED_THERE` | 引き渡す前に通報基盤で操作された。人が確認する |
| `finished` | そのプロジェクトの通報がすべて移った(`ticket_switches.reports_at`) |

引き渡した通報は、ここでは閲覧だけできる。通報者とのメールは引き続きここが送受信し、返信があれば通報基盤に知らせる。設定を戻しても、引き渡した通報は戻らない。
