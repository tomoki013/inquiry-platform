import { WorkerEntrypoint } from "cloudflare:workers";
import {
  createNotifications,
  maintainNotifications,
  type NotificationBindings,
  notificationFetch,
  processNotificationJob,
} from "tomokichi-notifications/runtime";
import { z } from "zod";
import type { NotificationHub } from "./domain/notification-hub";
import type { AdminCoreEnv } from "./env";

const gatewayGrant = z.strictObject({ caller: z.literal("notification-gateway") });

function runtime(env: AdminCoreEnv): NotificationBindings | null {
  if (!env.NOTIFICATION_JOBS) return null;
  return {
    DB: env.DB,
    JOBS: env.NOTIFICATION_JOBS,
    TELEGRAM_BOT_TOKEN: env.NOTIFICATION_TELEGRAM_BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: env.NOTIFICATION_TELEGRAM_WEBHOOK_SECRET,
    ACTION_CONNECTIONS: env.NOTIFICATION_ACTION_CONNECTIONS,
  };
}

export function sharedNotificationPublisher(env: AdminCoreEnv): NotificationHub | undefined {
  const bindings = runtime(env);
  const publisher = env.NOTIFICATION_PUBLISHER;
  if (!bindings || !publisher) return undefined;
  const notifications = createNotifications(bindings);
  return {
    publish: (project, event) => notifications.acceptFromPublisher(project, publisher, event),
  };
}

export async function maintainSharedNotifications(env: AdminCoreEnv): Promise<void> {
  const bindings = runtime(env);
  if (bindings) await maintainNotifications(bindings);
}

/** The edge receives only these notification operations. D1 stays in Core. */
export class NotificationGateway extends WorkerEntrypoint<AdminCoreEnv> {
  #bindings(): NotificationBindings | null {
    return gatewayGrant.safeParse(this.ctx.props).success ? runtime(this.env) : null;
  }

  override async fetch(request: Request): Promise<Response> {
    const bindings = this.#bindings();
    if (!bindings) return new Response("Not Found", { status: 404 });
    return notificationFetch(request, bindings, this.ctx);
  }

  async processJob(body: unknown): Promise<void> {
    const bindings = this.#bindings();
    if (!bindings) throw new Error("Notification gateway unavailable");
    await processNotificationJob(body, bindings);
  }

  async maintain(): Promise<void> {
    const bindings = this.#bindings();
    if (!bindings) throw new Error("Notification gateway unavailable");
    await maintainNotifications(bindings);
  }
}
