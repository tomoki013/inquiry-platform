# @inquiry-platform/sdk

The contract and client a Project uses to hand contacts and reports to an
inquiry-platform deployment. It also contains transport for the
platform-owned operator API. No UI is included and there are no runtime
dependencies.

## Install

Pin a release tag:

```jsonc
// package.json
"dependencies": {
  "@inquiry-platform/sdk": "github:example-org/inquiry-platform#v0.3.1&path:/packages/sdk"
}
```

## Bind

The Project's Worker binds to the platform's `Intake` entrypoint. `props`
decide which Projects this Worker may write for; without valid `props` every
call is refused.

```ts
// cloudflare.config.ts of the Project's Worker (cf CLI), in worker.env
INQUIRY: bindings.worker({
  worker: "<your inquiry-core Worker name>",
  exportName: "Intake",
  props: { caller: "my-api", projects: ["my-app"], allowUnassigned: true },
}),
```

## Use

```ts
import { createInquiryClient } from "@inquiry-platform/sdk";

const inquiry = createInquiryClient(env.INQUIRY);
await inquiry.createContact({
  projectSlug: "my-app",
  idempotencyKey: requestId,
  subject,
  message,
  email,
  channel: "web_form",
});

const report = await inquiry.createReport({
  projectSlug: "my-app",
  externalReportId,
  targetType: "post",
  targetId,
  targetOwnerId,
  reason: "spam",
  description,
});
if (report.ok) await inquiry.attachReportEvidence(report.value.reportId, { bytes, contentType });
```

Every call returns a `Result`: a receipt number and a simplified status
(`OPEN`, `IN_PROGRESS`, `RESOLVED`, `CLOSED`) on success, an error code
otherwise. Nothing the platform stores is ever read back through this client.
See [docs/architecture/overview.md §7](../../docs/architecture/overview.md#7-intake-と-sdk).

A Project that wants to carry out moderation decisions itself implements the
`ModerationAdapter` contract (`ModerationRequest` and friends are exported
here) as a `WorkerEntrypoint` and is registered in the deployment's
`SIGNED_MODERATION`.

## When the platform's database is down

`createContact` still succeeds: the platform holds the contact, encrypted, and files it later under the same key. Until then `ticketNumber` is `null` and `receiptId` is empty, so show the person a plain confirmation without a number. Contacts sent with a `turnstileToken` are not held; those fail and can be sent again with a fresh token. A project needs no storage or retry of its own for this.

## Turnstile on public intake

When the deployment requires Turnstile for an intake, render its widget in the Project's form and pass the response as `turnstileToken` to `createContact` or `createReport`. The platform verifies it before saving. Keep the same submission key when retrying the same input. A submission that already succeeded returns its original receipt. A new submission needs a fresh token.

## Your own console: `ProjectOperator`

A Project that runs its own admin binds a second entrypoint to work its own
tickets. The binding's `props` name the projects; nothing is added to the
platform's gateway or its Access application.

```jsonc
"services": [
  {
    "binding": "INQUIRY_OPERATOR",
    "service": "<your inquiry-core Worker name>",
    "entrypoint": "ProjectOperator",
    "props": { "caller": "my-api", "projects": ["my-app"] }
  }
]
```

```ts
import { createProjectOperatorClient } from "@inquiry-platform/sdk";

const tickets = createProjectOperatorClient(env.INQUIRY_OPERATOR, "my-app");
const page = await tickets.listTickets({ status: "open", offset: 0 });
const ticket = await tickets.getTicket("TK-000123"); // id or number
await tickets.changeTicket(ticket.id, { revision, status: "ACKNOWLEDGED" }, { id: operatorId });
await tickets.reply(ticket.id, { body, idempotencyKey }, { id: operatorId });
await tickets.setSignature("My App\nhttps://my-app.example", { id: operatorId });
```

A project is an app, or a service without one: it works the same, except that
templates and a signature of its own need an app.

A message in `timeline` lists its files. Read one through your own admin's
authentication, and pass the response on as it is:

```ts
const file = await tickets.attachment(ticket.id, attachmentId); // Response; 404 for another ticket's
```

### Subjects

A reply's subject follows what a mail client does: `Re:` and the subject of
the conversation's latest mail, whichever side sent it. A subject that already
starts with a reply prefix (`Re:`, `RE:`, `Re[2]:`, `Re：`, `返信:`, `AW:` and the
like) is answered as it stands: no second `Re:` is added, and the prefixes are
never rewritten or folded. The ticket's `mailSubject` is that latest subject; `subject` is the
ticket's heading (a form's topic) and not what the mails say.

| Conversation | Subject |
| --- | --- |
| Mail inquiry `共有できません`, first reply | `Re: 共有できません` |
| They answer with `Re: 共有できません`, next reply | `Re: 共有できません` |
| They answer with `RE: Re: 共有できません`, next reply | `RE: Re: 共有できません` (kept as written) |
| Form inquiry with a receipt `お問い合わせを受け付けました: 共有 [TK-000123]`, first reply | `Re: お問い合わせを受け付けました: 共有 [TK-000123]` |
| Form inquiry without a receipt, first reply | the template's subject, else `お問い合わせいただいた件について` |
| Operator sends `新しい件名` on a ticket numbered in its subject | `新しい件名 [TK-000123]` |
| Any reply after that | `Re: 新しい件名 [TK-000123]` |
| They answer with `別の件名`, next reply | `Re: 別の件名 [TK-000123]` (a number the conversation carried is kept) |

Threading never depends on the subject (`In-Reply-To` / `References`).

### Seeing and choosing To, Cc and subject

`previewReply(ticketId, { templateId? })` answers what a plain reply would go
out with now, without sending or recording anything:

```ts
const preview = await tickets.previewReply(ticket.id);
// preview.value: {
//   from: "Example Support <support@example.com>",
//   to: ["person@example.org"],
//   cc: ["colleague@example.org"],          // reply-all
//   subject: "Re: …",
//   overridesAllowed: false,
// }
```

A binding whose `props` carry `allowReplyOverrides: true` may send its own
`to` (1–5), `cc` (0–10, replaces the reply-all list) and `subject` (one line, up to 200 characters). Without it any of them is
`FORBIDDEN`. Plain addresses only (`a@example.com`, no display names); the
support address is refused, duplicates are dropped and a Cc already on the To
is not repeated. The From is never overridable.

```ts
await tickets.reply(
  ticket.id,
  { body, idempotencyKey, to: ["person@example.org"], cc: [], subject: "…" },
  { id: operatorId },
);
```

Threading does not depend on the subject: `In-Reply-To` / `References` are
the same as for a plain reply. When the platform's subject carries the ticket
number (`[TK-000123]`) and yours does not, the number is appended
(`… [TK-000123]`), so an answer that loses its headers still finds the
ticket. An overridden subject is sent as written (no `Re:` is added) and
becomes the conversation's: the next reply is `Re: <your subject>`, as
`previewReply` shows. The timeline's `recipient` is what was actually sent (To,
then Cc), and its `subject` the subject the mail went out or came in with. The audit entry records
which parts were overridden and the number of To and Cc addresses, never the
addresses.

Who may use the console is your admin's authentication; the platform records
`operator.id` (an opaque id of your choosing, never an address) in its audit
log. Point notification links at your console with the deployment seed's
`mailSettings[].ticketUrlTemplate`.

### Sharing one inquiry with an AI client

```ts
const source = await tickets.shareSource(ticket.id); // the last mails, never a note
const share = await tickets.createShare(
  ticket.id,
  { reviewed: true, messages: [{ speaker: "customer", text: "…" }] },
  { id: operatorId },
);
// share.value.token: one use, ten minutes; the operator's next share replaces it.
```

The code is read through the platform's one MCP server (`apps/share-mcp`), not by
the project: a console makes codes and nothing else redeems them.

### External mail

`tickets.externalMail(operation, { id })` works the project's external mail. The
`id` must be listed for the project in the deployment's `EXTERNAL_MAIL_OPERATORS`.

## Operator API

基盤全体を運用する画面、CLI、自動化は gateway の API を呼びます（Access の背後）。Project 自身の管理画面は上の `ProjectOperator` を使います。ブラウザから別 Origin へ直接呼ぶ CORS は提供しないため、同一 Origin または利用者側の BFF を使ってください。

```ts
import { createPlatformApiClient } from "@inquiry-platform/sdk";

const api = createPlatformApiClient({ origin: "https://api.example.com", token });
const descriptor = await api.describe();
```

`GET /api` と SDK の descriptor が示す機能は platform-owned です。認証・認可・検証・監査・通知・エラー形式を Project 側で複製しないでください。独自機能は gateway の標準 path を上書きせず、別 Worker / 別 namespace として追加します。
