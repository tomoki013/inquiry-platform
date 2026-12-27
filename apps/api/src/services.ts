import { fail, parseBranding } from "@inquiry-platform/core";
import type { ParsedInboundEmail } from "@inquiry-platform/mail-parser";
import type { MailProvider } from "@inquiry-platform/notification/mail";
import { ResendMailProvider, UnconfiguredMailProvider } from "@inquiry-platform/notification/mail";
import { AppRepository } from "./db/apps";
import { AuditRepository } from "./db/audit";
import { NotificationRepository } from "./db/notifications";
import { ReportRepository } from "./db/reports";
import { SupportRepository } from "./db/support";
import { TemplateRepository } from "./db/templates";
import { AppService } from "./domain/app-service";
import { DashboardService } from "./domain/dashboard-service";
import { DeliveryError, DeliveryJobs } from "./domain/delivery-jobs";
import type { DirectOperatorMailResult } from "./domain/external-mail-imports";
import { ExternalMailImports } from "./domain/external-mail-imports";
import { ForwardedReports } from "./domain/forwarded-reports";
import { InboundJobs } from "./domain/inbound-jobs";
import { ModerationRegistry } from "./domain/moderation";
import { publishTicketNotice } from "./domain/notification-hub";
import {
  NotificationService,
  type ReplyReceivedRef,
  type TicketCreatedRef,
} from "./domain/notification-service";
import { INQUIRY_RECEIPT_RETRY_SQL, ReplyService } from "./domain/reply-service";
import { ReportHandover } from "./domain/report-handover";
import { ReportService } from "./domain/report-service";
import type { Scope } from "./domain/scope";
import { SupportService } from "./domain/support-service";
import { TicketDesk } from "./domain/ticket-desk";
import { TicketHandoff } from "./domain/ticket-handoff";
import { TicketMirror } from "./domain/ticket-mirror";
import { TicketService } from "./domain/ticket-service";
import { findInboundReplyThread } from "./domain/ticket-threading";
import type { AdminCoreEnv } from "./env";
import { privateCipher, privateDatabase } from "./privacy/crypto";
import { privateBucket } from "./privacy/files";
import { projectFeatures } from "./project-features";
import { projectMailResolver, projectSenderDomains, projectSupportAddresses } from "./project-mail";
import { aggregateDatabase, ProjectRegistry } from "./storage/database";
import { namespacedSupportKey } from "./storage/files";

// Wiring: every service the entrypoints use, built from the environment.
/**
 * @param schedule Runs notification work outside the caller's result —
 * `ctx.waitUntil` in the Worker. The ticket is committed before this is
 * called, so nothing here can fail it; it only decides whether the caller
 * waits.
 */
function buildLocalServices(
  env: AdminCoreEnv,
  schedule: (work: Promise<unknown>) => void,
  registry?: ProjectRegistry,
  reviewMail?: (projectSlug: string, bytes: Uint8Array) => Promise<boolean>,
  directOperatorMail?: (
    projectSlug: string,
    bytes: Uint8Array,
    parsed: ParsedInboundEmail,
    envelopeTo: string,
  ) => Promise<DirectOperatorMailResult | undefined>,
  handoff?: TicketHandoff,
  desk?: () => TicketDesk,
) {
  const branding = parseBranding(env.BRANDING);
  const features = projectFeatures(env.PROJECT_FEATURES);
  const moderation = ModerationRegistry.fromEnv(env.SIGNED_MODERATION, env);
  const apps = new AppRepository(env.DB);
  const reports = new ReportRepository(env.DB);
  const support = new SupportRepository(env.DB);
  const templates = new TemplateRepository(env.DB);
  const audit = new AuditRepository(env.DB);

  // One decision, made once: with no key, every send refuses and every other
  // part of the support API still works.
  // The shared key is presumed sending-only, as project keys are: asking such a
  // key for a mail record is refused, and the refresh would ask again forever.
  const sharedMail = (lookupMessageIds: boolean): MailProvider =>
    env.MAIL_API_KEY
      ? new ResendMailProvider(env.MAIL_API_KEY, undefined, branding.mailLogo, lookupMessageIds)
      : new UnconfiguredMailProvider();
  const mail = sharedMail(false);
  const resolveDelivery = projectMailResolver(
    env.PROJECT_MAIL_PROVIDERS,
    env,
    mail,
    undefined,
    sharedMail(true),
  );
  const delivery = (appId: string | undefined) =>
    resolveDelivery(appId ?? env.DEFAULT_MAIL_PROJECT_ID);

  const ticketUrlTemplate =
    env.OPERATOR_TICKET_URL_TEMPLATE ?? `${env.ADMIN_ORIGIN}/tickets/{ticketNumber}`;
  const notifications = new NotificationService(
    env.DB,
    new NotificationRepository(env.DB),
    audit,
    mail,
    {
      notifyEmail: env.NOTIFICATION_EMAIL,
      from: `${env.SUPPORT_FROM_NAME} <${env.NOREPLY_EMAIL}>`,
      ticketUrlTemplate,
      ticketNumber: async (appId, ticketId) => handoff?.number(appId, ticketId),
      resolve: async (appId) => {
        const settings = await templates.mailSettings(appId);
        return {
          mail: delivery(appId).mail,
          notifyEmail: settings.notificationEmail ?? env.NOTIFICATION_EMAIL,
          from: `${settings.fromName ?? env.SUPPORT_FROM_NAME} <${settings.noreplyEmail ?? env.NOREPLY_EMAIL}>`,
          ...(settings.ticketUrlTemplate ? { ticketUrlTemplate: settings.ticketUrlTemplate } : {}),
          ...(settings.notifyByEmail === false ? { emailEnabled: false } : {}),
        };
      },
    },
  );
  let inbound: InboundJobs;
  let forwarded: ForwardedReports;
  const jobs = new DeliveryJobs(env.DB, async (row) => {
    if (row.kind === "inbound_email") return inbound.process(row);
    if (["report_forward", "report_receipt", "report_reply"].includes(row.kind))
      return forwarded.perform(row);
    const payload = JSON.parse(row.payload);
    if (row.kind === "failure_alert") {
      const original = await env.DB.prepare(
        "SELECT id,service_id,kind,generation FROM delivery_jobs WHERE id=? AND generation=? AND last_error IS NOT NULL AND state<>'completed'",
      )
        .bind(payload.jobId, payload.generation)
        .first<{ id: string; service_id: string; kind: string; generation: number }>();
      // One switch per project moves all of its operator mail to the hub.
      const mailed = (["inquiry", "report"] as const).some((kind) => {
        const config = features(row.service_id, kind);
        return config.enabled && config.notifyEmail;
      });
      const hub = mailed ? undefined : env.NOTIFICATION_HUB;
      if (original && !(await notifications.failureAlert(original, hub)))
        throw new DeliveryError("ALERT_DELIVERY_FAILED");
      return;
    }
    const config = features(row.service_id, payload.category === "report" ? "report" : "inquiry");
    if (!config.enabled) return;
    if (row.kind === "notification_hub") {
      if (!env.NOTIFICATION_HUB) throw new DeliveryError("HUB_BINDING_UNAVAILABLE");
      // The number it had when this was queued is not one anybody else knows.
      const number =
        payload.category === "inquiry" && payload.event !== "test"
          ? await handoff?.number(row.service_id, payload.ticketId)
          : undefined;
      await publishTicketNotice(
        env.NOTIFICATION_HUB,
        number === undefined ? payload : { ...payload, ticketNumber: number },
      );
      return;
    }
    // Push and Discord jobs from before the hub took them over finish as no-ops.
    if (row.kind !== "notification_email" || !config.notifyEmail) return;
    const outcome = await notifications.ticketCreated({
      ...payload,
      deliveryJobId: row.id,
      channels: { email: true },
    });
    if (outcome.email === "unconfigured" && (await notifications.emailExpected(row.service_id)))
      throw new DeliveryError("MAIL_UNCONFIGURED");
    if (outcome.email === "failed") throw new DeliveryError("NOTIFICATION_FAILED");
  });
  const withChannels = (ref: TicketCreatedRef): TicketCreatedRef => {
    const config = features(ref.appId, ref.category === "report" ? "report" : "inquiry");
    return {
      ...ref,
      hub:
        config.enabled && env.NOTIFICATION_HUB
          ? {
              fallbackTicketUrlTemplate: ticketUrlTemplate,
              byMail: ref.channels?.email === false,
            }
          : undefined,
      channels: {
        email: config.enabled && config.notifyEmail && ref.channels?.email !== false,
      },
    };
  };
  const withHub = (ref: ReplyReceivedRef): ReplyReceivedRef => {
    const config = features(ref.appId, ref.category === "report" ? "report" : "inquiry");
    return {
      ...ref,
      hub:
        config.enabled && env.NOTIFICATION_HUB
          ? { fallbackTicketUrlTemplate: ticketUrlTemplate }
          : undefined,
    };
  };
  /** Tells the ticket platform what was just stored for one of its projects. */
  const tell = (appId: string | undefined | null) => {
    if (handoff && appId) schedule(handoff.flush(appId));
  };
  const notify = Object.assign(
    (ref: TicketCreatedRef) => {
      tell(ref.appId);
      schedule(jobs.enqueueNotification(withChannels(ref)));
    },
    {
      statements: (ref: TicketCreatedRef) => jobs.notificationStatements(withChannels(ref)),
      reply: (ref: ReplyReceivedRef) => {
        tell(ref.appId);
        schedule(jobs.enqueueReply(withHub(ref)));
      },
      replyStatements: (ref: ReplyReceivedRef) => jobs.replyStatements(withHub(ref)),
    },
  );

  // The receipt is sent by `ReplyService`, built below; `SupportService` only
  // says that somebody opened a conversation.
  let replyService: ReplyService;
  const supportService = new SupportService(
    env.DB,
    support,
    apps,
    audit,
    notify,
    (threadId) => schedule(replyService.sendInquiryReceipt(threadId)),
    features,
    async (address, appId) => {
      const own = [
        env.SUPPORT_EMAIL,
        env.NOREPLY_EMAIL,
        env.REPORT_EMAIL,
        ...projectSupportAddresses(env.PROJECT_MAIL_PROVIDERS, env),
        (await templates.mailSettings(appId).catch(() => undefined))?.supportEmail,
      ];
      const sender = address.trim().toLowerCase();
      // A project's sender domains are ours whole: staff mail from them is
      // never a new inquiry, nor a customer joining one.
      const domain = sender.split("@")[1];
      if (
        domain &&
        projectSenderDomains(env.PROJECT_MAIL_PROVIDERS).some((d) => d.toLowerCase() === domain)
      )
        return true;
      return own.some((candidate) => candidate?.trim().toLowerCase() === sender);
    },
    (appId) => delivery(appId).ticketNumberReceipt === true,
    (appId) => !!env.EXTERNAL_MAIL_OPERATORS && Object.hasOwn(env.EXTERNAL_MAIL_OPERATORS, appId),
  );

  inbound = new InboundJobs(
    env,
    jobs,
    supportService,
    support,
    registry ? async (id) => registry.forRecord("message", id) : undefined,
    registry
      ? (message, thread, attachment) => namespacedSupportKey(registry, message, thread, attachment)
      : undefined,
    features,
    reviewMail,
    directOperatorMail,
    (mail, options) => forwarded.receive(mail, options),
  );

  replyService = new ReplyService(env.DB, support, supportService, templates, apps, audit, mail, {
    supportEmail: env.SUPPORT_EMAIL,
    fromName: env.SUPPORT_FROM_NAME,
    defaultSupportUrl: env.DEFAULT_SUPPORT_URL,
    defaultSignature: branding.defaultSignature,
    legacySignatures: branding.legacySignatures,
    replyClosing: branding.replyClosing,
    ownAddresses: [env.NOREPLY_EMAIL, env.REPORT_EMAIL].filter((a): a is string => Boolean(a)),
    resolve: async (appId) => templates.mailSettings(appId),
    delivery,
    features,
    ...(handoff && desk
      ? {
          tickets: {
            forReply: (threadId) => desk().forReply(threadId),
            number: async (appId, threadId) =>
              appId ? handoff.number(appId, threadId) : undefined,
            change: (input, actor) => desk().change(input, actor),
            sent: tell,
          },
        }
      : {}),
  });
  forwarded = new ForwardedReports(
    env.DB,
    jobs,
    replyService,
    features,
    env.MODERATION,
    env.HASH_PEPPER,
  );

  const ticketUrl = async (appId: string, number: string) =>
    ((await templates.mailSettings(appId)).ticketUrlTemplate ?? ticketUrlTemplate).replaceAll(
      "{ticketNumber}",
      encodeURIComponent(number),
    );

  return {
    forwarded,
    ticketUrl,
    branding,
    delivery,
    features,
    jobs,
    inbound,
    moderation,
    apps: new AppService(env.DB, apps, audit),
    reports: new ReportService(
      env.DB,
      reports,
      apps,
      audit,
      env.HASH_PEPPER,
      support,
      replyService,
      moderation,
      notify,
      features,
    ),
    support: supportService,
    reply: replyService,
    dashboard: new DashboardService(reports, support, apps, audit),
    audit,
    notifications,
  };
}

/** Route mutations before constructing a repository; aggregate SQL cannot write
 * business data. All routes are server-authored, never selected by request SQL. */
export function buildServices(
  env: AdminCoreEnv,
  schedule: (work: Promise<unknown>) => void,
  scope?: Scope | Promise<Scope>,
) {
  const cipher = privateCipher(env);
  const bindings = env;
  env = {
    ...env,
    DB: privateDatabase(env.DB, cipher),
    PRIVATE_FILES: env.PRIVATE_FILES ? privateBucket(env.PRIVATE_FILES, cipher) : undefined,
  };
  const registry = new ProjectRegistry(env.DB, cipher);
  const db = privateDatabase(aggregateDatabase(registry, scope), cipher, "platform", false);
  const reviewMail = async (projectSlug: string, bytes: Uint8Array) => {
    if (bindings.EXTERNAL_MAIL_OPERATORS === undefined) return false;
    const imports = new ExternalMailImports({ ...bindings, DB: env.DB }, registry);
    return (await imports.reviewDirectMail(projectSlug, bytes)).ok;
  };
  const directOperatorMail = async (
    projectSlug: string,
    bytes: Uint8Array,
    parsed: ParsedInboundEmail,
    envelopeTo: string,
  ) => {
    if (bindings.EXTERNAL_MAIL_OPERATORS === undefined) return;
    const imports = new ExternalMailImports({ ...bindings, DB: env.DB }, registry);
    return imports.ingestDirectOperatorCopy(projectSlug, bytes, parsed, envelopeTo);
  };
  let desk: TicketDesk;
  const handoff = new TicketHandoff(
    registry,
    env.TICKET_PROJECTS,
    env.TICKET_PLATFORM,
    (service, ref) => base.ticketUrl(service, ref),
  );
  const base = buildLocalServices(
    { ...env, DB: db },
    schedule,
    registry,
    reviewMail,
    directOperatorMail,
    handoff,
    () => desk,
  );
  const tickets = new TicketService(db, base.moderation, base.features);
  const missing = () => fail("NOT_FOUND", "対象が見つかりません。");
  type Selector = (...args: unknown[]) => Promise<D1Database | null>;
  const fieldValue = (input: unknown, field: string): unknown =>
    input && typeof input === "object" ? (input as Record<string, unknown>)[field] : undefined;
  const record =
    (kind: "ticket" | "thread" | "report", field?: string): Selector =>
    async (input) =>
      registry.forRecord(kind, field ? fieldValue(input, field) : input, await scope);
  const slug: Selector = async (input) => registry.forSlug(fieldValue(input, "appSlug"));
  const project: Selector = async (input) =>
    registry.forProject(String(fieldValue(input, "service_id") ?? ""));
  const local = (database: D1Database) =>
    buildLocalServices(
      { ...env, DB: database },
      schedule,
      undefined,
      undefined,
      undefined,
      handoff,
      () => desk,
    );
  const inbound: Selector = async (raw) => {
    const input = raw as {
      appSlug?: string;
      from?: string;
      subject?: string;
      bodyText?: string;
      inReplyTo?: string;
      references?: string[];
    } | null;
    if (input?.appSlug || typeof input?.from !== "string") return slug(raw);
    // A shared mailbox may reply to a project thread without a route hint.
    // Resolve only unambiguous references from that thread's requester.
    const candidates = [
      input.inReplyTo,
      ...(Array.isArray(input.references) ? input.references : []),
    ].filter((v): v is string => typeof v === "string");
    for (const candidate of candidates) {
      const rows = await db
        .prepare(
          `SELECT t.id,t.requester_email FROM support_messages m JOIN support_threads t ON t.id=m.thread_id AND t.__project_id=m.__project_id WHERE m.provider_message_id=? LIMIT 64`,
        )
        .bind(candidate)
        .all<{ id: string; requester_email: string }>();
      const matches = rows.results.filter(
        (row) => row.requester_email.trim().toLowerCase() === input.from!.trim().toLowerCase(),
      );
      if (rows.results.length < 64 && matches.length === 1 && matches[0])
        return registry.forRecord("thread", matches[0].id, await scope);
    }
    const reply = {
      from: input.from,
      subject: input.subject ?? "",
      bodyText: input.bodyText ?? "",
    };
    const thread = await findInboundReplyThread(
      db,
      reply,
      (appId) => base.delivery(appId).ticketNumberReceipt === true,
    );
    return thread ? registry.forRecord("thread", thread, await scope) : registry.forSlug(undefined);
  };

  // Methods not mentioned here only read aggregate data or modify shared config.
  // Repositories refuse a future business write accidentally left unclassified.
  function route<T extends object>(
    target: T,
    routes: Record<string, Selector>,
    pick: (database: D1Database) => T,
    nullMethods: string[] = [],
  ) {
    for (const [name, select] of Object.entries(routes)) {
      Object.defineProperty(target, name, {
        configurable: true,
        value: async (...args: unknown[]) => {
          try {
            const database = await select(...args);
            if (!database) return nullMethods.includes(name) ? null : missing();
            const service = pick(database);
            const method: unknown = Reflect.get(service, name);
            if (typeof method !== "function") throw new Error("InvalidStorageRoute");
            return await Reflect.apply(method, service, args);
          } catch {
            // Identifiers/configuration failures never fall back to shared tables.
            console.log(JSON.stringify({ event: "storage.route_failed", method: name }));
            if (nullMethods.includes(name)) return null;
            return fail("NOT_FOUND", "Project の保存先を利用できません。");
          }
        },
      });
    }
  }
  route(
    base.support,
    {
      createThread: slug,
      ingestInboundEmail: inbound,
      detail: record("thread"),
      threadForReply: record("thread"),
      addMessage: record("thread", "threadId"),
      addInternalNote: record("thread", "threadId"),
      setStatus: record("thread", "threadId"),
      assignApp: record("thread", "threadId"),
    },
    (database) => local(database).support,
    ["threadForReply"],
  );
  route(
    base.reports,
    {
      create: slug,
      detail: record("report"),
      sendReceipt: record("report"),
      replyToReporter: record("report"),
      previewToReporter: record("report"),
      createReplyDraft: record("report"),
      prepareDecision: record("report", "reportId"),
      completeDecision: record("report", "reportId"),
      changeStatus: record("report", "reportId"),
      addNote: record("report", "reportId"),
      updateResolution: record("report", "reportId"),
    },
    (database) => local(database).reports,
  );
  route(
    base.reply,
    {
      send: record("thread", "threadId"),
      previewThread: record("thread"),
      previewInquiryReply: record("thread"),
      getDraft: record("thread"),
      deleteDraft: record("thread"),
      saveDraft: record("thread", "threadId"),
      applyTemplate: record("thread", "threadId"),
      projectReportReceipt: record("thread"),
      sendInquiryReceipt: record("thread"),
    },
    (database) => local(database).reply,
  );
  route(
    tickets,
    {
      row: record("ticket"),
      detail: record("ticket"),
      ack: record("ticket"),
      change: record("ticket", "id"),
      note: record("ticket", "id"),
      create: project,
      merge: record("ticket", "id"),
      relation: record("ticket", "id"),
      source: async (kind, id) =>
        registry.forRecord(kind === "report" ? "report" : "thread", id, await scope),
    },
    (database) => new TicketService(database, base.moderation, base.features),
    ["row"],
  );

  base.reply.refreshMessageIds = async (threadId?: string, since = "") => {
    if (threadId) {
      const database = await registry.forRecord("thread", threadId, await scope);
      if (database) await local(database).reply.refreshMessageIds(threadId);
      return;
    }
    // Query once through aggregate storage; route each update by message owner.
    const rows = await db
      .prepare(
        "SELECT id FROM support_messages WHERE provider_message_id IS NULL AND transport_id IS NOT NULL AND created_at>=? ORDER BY message_id_checked_at,created_at DESC LIMIT ?",
      )
      .bind(since, since ? 10 : 50)
      .all<{ id: string }>();
    const done = new Set<string>();
    for (const row of rows.results) {
      const database = await registry.forRecord("message", row.id, await scope);
      if (!database) continue;
      const thread = await new SupportRepository(database).messageThreadId(row.id);
      // One look covers every message of the thread.
      if (!thread || done.has(thread)) continue;
      done.add(thread);
      await local(database).reply.refreshMessageIds(thread);
    }
  };
  base.reports.retryReceipts = async () => {
    const rows = await db
      .prepare(
        `SELECT r.id FROM reports r JOIN support_threads t ON t.id=r.support_thread_id AND t.__project_id=r.__project_id
         WHERE t.requester_email<>'' AND t.status='open'
         AND r.app_id NOT IN (SELECT value FROM json_each(?))
         AND NOT EXISTS(SELECT 1 FROM support_reply_sends s WHERE s.idempotency_key='report-receipt-'||r.id AND s.__project_id=r.__project_id)
         ORDER BY r.created_at LIMIT 25`,
      )
      .bind(JSON.stringify(base.features.disabled("report", "receipt")))
      .all<{ id: string }>();
    for (const row of rows.results) await base.reports.sendReceipt(row.id);
  };
  base.reply.retryInquiryReceipts = async () => {
    const rows = await db
      .prepare(
        INQUIRY_RECEIPT_RETRY_SQL.replaceAll(
          "__PROJECT__",
          "AND x.__project_id=t.__project_id",
        ).replace(
          "ORDER BY",
          "AND t.__project_id NOT IN (SELECT value FROM json_each(?)) ORDER BY",
        ),
      )
      .bind(
        new Date(Date.now() - 86_400_000).toISOString(),
        JSON.stringify(base.features.disabled("inquiry", "receipt")),
      )
      .all<{ id: string }>();
    for (const row of rows.results) await base.reply.sendInquiryReceipt(row.id);
  };
  const mirror = new TicketMirror(
    env.DB,
    db,
    base.features,
    env.TICKET_PROJECTS,
    env.TICKET_PLATFORM,
    env.TICKET_PLATFORM_V1,
    base.ticketUrl,
    async () => new Set((await handoff.switched()).keys()),
  );
  const reportHandover = new ReportHandover(
    registry,
    base.features,
    handoff,
    env.MODERATION,
    env.TICKET_PLATFORM,
    base.ticketUrl,
  );
  desk = new TicketDesk(registry, db, tickets, handoff, base.features, env.TICKET_PLATFORM, scope);
  return { ...base, tickets: desk, mirror, handoff, reportHandover, db, registry };
}
