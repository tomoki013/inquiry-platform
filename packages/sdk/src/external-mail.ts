import { createPlatformApiClient, type PlatformApiClientOptions } from "./platform";

export interface MailAddress {
  address: string;
  name?: string;
}
export interface ExternalMailAttachment {
  filename: string;
  contentType: "application/pdf" | "image/png" | "image/jpeg" | "text/plain";
  /** Base64 file contents. */
  content: string;
}
export interface ExternalMailImport {
  id: string;
  source: "manual" | "eml" | "forwarded" | "direct";
  state: "pending" | "quarantined" | "approved" | "discarded";
  createdAt: string;
  expiresAt: string;
  threadId?: string;
  messageId?: string;
}
export interface ExternalMailOriginal {
  from?: MailAddress;
  replyTo: MailAddress[];
  to: MailAddress[];
  cc: MailAddress[];
  subject: string;
  sentAt?: string;
  bodyText: string;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  attachments: Array<{
    index: number;
    filename?: string;
    contentType: string;
    size: number;
    allowed: boolean;
  }>;
}
export interface ExternalMailImportDetail extends ExternalMailImport {
  contentAvailable: boolean;
  forwardedBy?: string;
  inbox?: string;
  organization?: string;
  receivedAt?: string;
  candidates: ExternalMailOriginal[];
}
export interface ManualMailImport {
  idempotencyKey: string;
  from: string;
  name?: string;
  organization?: string;
  inbox?: string;
  receivedAt?: string;
  subject: string;
  bodyText: string;
  note?: string;
  attachments?: ExternalMailAttachment[];
}
export interface ExternalMailReview {
  candidate: number;
  replyTo: string;
  senderName?: string;
  subject: string;
  threadId?: string;
  categoryId?: string;
  attachments?: number[];
}
export interface ExternalMailIdentity {
  address: string;
  name: string;
  replyTo?: string;
  signature: string;
  verified: true;
}
export interface ExternalMailDraft {
  id: string;
  revision: number;
  threadId?: string;
  parentId?: string;
  from: string;
  replyTo?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  includeSignature?: boolean;
  attachments?: ExternalMailAttachment[];
}
export interface ExternalMailPreview extends Omit<ExternalMailDraft, "attachments"> {
  identity: ExternalMailIdentity;
  inReplyTo?: string;
  references?: string[];
  attachments: Array<Pick<ExternalMailAttachment, "filename" | "contentType">>;
}
export interface ExternalMailDelivery {
  id: string;
  threadId: string;
  revision: number;
  state: "draft" | "queued" | "sent" | "delivered" | "failed" | "bounced";
  attempts: number;
  failureCode?: string | null;
  updatedAt: string;
  canRetry: boolean;
  draft?: ExternalMailPreview;
}

export interface ExternalMailConversation {
  id: string;
  thread_id: string;
  ticket_number: string;
  subject: string;
  status: string;
  resolution?: string;
  requester_email?: string;
  mail_origin: "manual" | "forwarded" | "eml" | "direct" | "operator" | "web_form";
  unread: number;
}

export function createExternalMailClient(options: PlatformApiClientOptions, projectId: string) {
  const { request } = createPlatformApiClient(options);
  const url = `/api/external-mail/${encodeURIComponent(projectId)}`;
  const json = (method: string, body: unknown): RequestInit => ({
    method,
    body: JSON.stringify(body),
  });
  const imports = (id: string) => `${url}/imports/${encodeURIComponent(id)}`;
  const outbound = (id: string) => `${url}/outbound/${encodeURIComponent(id)}`;
  return {
    conversations: (filters: Record<string, string> = {}) =>
      request<{
        items: ExternalMailConversation[];
        total: number;
      }>(`${url}/conversations?${new URLSearchParams(filters)}`),
    markRead: (id: string) =>
      request<null>(`${url}/conversations/${encodeURIComponent(id)}/read`, json("PUT", {})),
    imports: () => request<ExternalMailImport[]>(`${url}/imports`),
    importDetail: (id: string) => request<ExternalMailImportDetail>(imports(id)),
    manualImport: (input: ManualMailImport) =>
      request<ExternalMailImport>(`${url}/imports`, json("POST", input)),
    uploadEml: (id: string, bytes: Blob | ArrayBuffer) =>
      request<ExternalMailImport>(`${imports(id)}/eml`, {
        method: "PUT",
        headers: { "Content-Type": "message/rfc822" },
        body: bytes,
      }),
    approve: (id: string, input: ExternalMailReview) =>
      request<ExternalMailImport>(`${imports(id)}/approve`, json("POST", input)),
    relink: (id: string, threadId: string) =>
      request<ExternalMailImport>(`${imports(id)}/relink`, json("POST", { threadId })),
    discard: (id: string) => request<null>(imports(id), { method: "DELETE" }),
    identities: () => request<ExternalMailIdentity[]>(`${url}/identities`),
    outbound: (threadId?: string) =>
      request<ExternalMailDelivery[]>(
        `${url}/outbound${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`,
      ),
    saveDraft: (input: ExternalMailDraft) =>
      request<{
        id: string;
        revision: number;
        preview: ExternalMailPreview;
        threadId: string;
      }>(`${url}/outbound`, json("PUT", input)),
    send: (id: string, revision: number) =>
      request<ExternalMailDelivery>(`${outbound(id)}/send`, json("POST", { revision })),
    retry: (id: string) => request<ExternalMailDelivery>(`${outbound(id)}/retry`, json("POST", {})),
  };
}
