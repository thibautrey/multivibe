import { NOTIFICATION_CREDENTIALS_PATH } from "../config.js";
import type { User } from "../types.js";
import { normalizeEmail, isValidEmail } from "../users.js";
import { NotificationDeliveryLog } from "./deliveries.js";
import {
  hasCompleteMailConfig,
  mailConfigKind,
  redactMailSecrets,
  resolveMailConfig,
  type MailConfig,
  type MailLocaleLoader,
} from "./settings.js";
import { renderNotification } from "./templates.js";
import {
  ensureEmailPreferencesToken,
  optedOutOfOptionalEmails,
} from "./email-preferences.js";
import { isOptionalEmail } from "./optional-emails.js";
import { createSmtpTransport } from "./transport.js";
import { sendGmailMessage } from "./google.js";
import { publishInApp } from "./in-app.js";
import type {
  EmailMessage,
  EmailTransport,
  NotificationEvent,
  NotificationResult,
  NotificationUserLookup,
  SendNotificationInput,
} from "./types.js";

export type NotificationLogger = {
  warn(message: string): void;
};

export type NotificationServiceOptions = {
  /**
   * Explicit settings, mostly for tests. Without it the service resolves the
   * credentials file first and the environment second on every send, so a
   * provider switch in the dashboard applies without a restart.
   */
  config?: MailConfig;
  /** Inject a fake transport; production lazily builds SMTP or Gmail. */
  transport?: EmailTransport;
  /** `undefined` logs a single sanitized warning, `null` disables logging. */
  logger?: NotificationLogger | null;
  /** Credentials file used when `config` is omitted. */
  credentialsPath?: string;
  /**
   * Instance language for outgoing email, read on every send. The default
   * resolver threads it into the mail config; a fixed `config` carries its own.
   */
  loadLocale?: MailLocaleLoader;
  /** Override the resolver entirely (tests, advanced embeddings). */
  loadConfig?: () => Promise<MailConfig>;
  /** Routing history for the dashboard; `null` disables recording. */
  deliveryLog?: NotificationDeliveryLog | null;
};

const CONSOLE_LOGGER: NotificationLogger = {
  warn: (message) => console.warn(message),
};

/** Base URL without a trailing slash; absent config means no footer link. */
function baseUrl(value: unknown): string | undefined {
  const text = String(value ?? "").trim();
  return text ? text.replace(/\/+$/, "") : undefined;
}

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return text.replace(/\s+/g, " ").trim().slice(0, 500) || "unknown error";
}

/**
 * Transactional account emails.
 *
 * Delivery is opt-in and never lets a notification break the caller: disabled
 * or incomplete settings, a missing user or a missing email address all return
 * a `skipped` result. A transport error returns `failed`; nothing in this class
 * throws because of configuration or delivery.
 */
export class NotificationService {
  private readonly fixedConfig?: MailConfig;
  private readonly injectedTransport?: EmailTransport;
  private readonly logger: NotificationLogger | null;
  private readonly loadConfig: () => Promise<MailConfig>;
  private localeLoader?: MailLocaleLoader;
  private deliveryLog?: NotificationDeliveryLog | null;
  private transport?: EmailTransport;
  private transportKey?: string;

  constructor(options: NotificationServiceOptions = {}) {
    this.fixedConfig = options.config;
    this.injectedTransport = options.transport;
    this.logger = options.logger === undefined ? CONSOLE_LOGGER : options.logger;
    this.deliveryLog = options.deliveryLog;
    this.localeLoader = options.loadLocale;
    this.loadConfig =
      options.loadConfig ??
      (() =>
        resolveMailConfig({
          credentialsPath: options.credentialsPath ?? NOTIFICATION_CREDENTIALS_PATH,
          loadLocale: async () => (this.localeLoader ? this.localeLoader() : undefined),
        }));
  }

  /**
   * Install the instance-language reader after construction. The server wires
   * it to the admin setting once the store exists, so the shared service (used
   * by password reset and invitations) follows a language change too.
   */
  setLocaleLoader(loader: MailLocaleLoader | undefined): void {
    this.localeLoader = loader;
  }

  /** Share one history instance, for example once the server knows its path. */
  setDeliveryLog(log: NotificationDeliveryLog | null): void {
    this.deliveryLog = log;
  }

  /**
   * Record one attempt without ever failing the caller. The dashboard history
   * is useful, but a read-only or full data directory must not block email.
   */
  private recordDelivery(
    entry: Parameters<NotificationDeliveryLog["record"]>[0],
  ): Promise<void> {
    const log = this.deliveryLog;
    if (!log) return Promise.resolve();
    return log.record(entry).then(
      () => undefined,
      () => undefined,
    );
  }

  private async config(): Promise<MailConfig> {
    return this.fixedConfig ?? this.loadConfig();
  }

  /**
   * Resolve the recipient from the account store, then send the event.
   * Suspended members still receive account email; only a missing or invalid
   * address is skipped.
   */
  async notifyUserEvent(
    store: NotificationUserLookup,
    userId: string,
    event: NotificationEvent,
  ): Promise<NotificationResult> {
    // The in-app channel is independent of email: a member who never configured
    // a mailbox still sees the warning in a connected client, and a skipped or
    // failed email never hides it.
    publishInApp(userId, event);
    const config = await this.config();
    const unavailable = unavailableReason(config);
    if (unavailable) {
      await this.recordDelivery({
        type: event.type,
        status: "skipped",
        reason: unavailable,
        userId,
      });
      return { status: "skipped", type: event.type, reason: unavailable };
    }

    const user = await store.findUser(userId);
    if (!user) {
      await this.recordDelivery({
        type: event.type,
        status: "skipped",
        reason: "user_not_found",
        userId,
      });
      return { status: "skipped", type: event.type, reason: "user_not_found" };
    }
    // The master switch comes before the send so an opted-out member gets
    // nothing optional, whatever the engine that queued it decided. Billing and
    // security email is not optional and passes through.
    if (isOptionalEmail(event.type) && optedOutOfOptionalEmails(user)) {
      await this.recordDelivery({
        type: event.type,
        status: "skipped",
        reason: "opted_out",
        userId,
      });
      return { status: "skipped", type: event.type, reason: "opted_out" };
    }
    const unsubscribeAllUrl = isOptionalEmail(event.type)
      ? await this.unsubscribeAllUrl(config, store, user)
      : undefined;
    return this.deliver(
      config,
      user.email,
      event,
      user.name,
      user.id,
      unsubscribeAllUrl,
    );
  }

  /**
   * Footer link that mutes every optional email with one click. The token is
   * minted on the first optional send and persisted, so a link in an old
   * message keeps working; a failure only costs the link, never the email.
   */
  private async unsubscribeAllUrl(
    config: MailConfig,
    store: NotificationUserLookup,
    user: User,
  ): Promise<string | undefined> {
    const base = baseUrl(config.appUrl);
    const patchUser = store.patchUser;
    if (!base || !patchUser) return undefined;
    // Bound to the store: its implementation reads `this.inMemoryUsers`.
    const token = await ensureEmailPreferencesToken(
      { patchUser: patchUser.bind(store) },
      user,
    );
    return token ? `${base}/unsubscribe/all?token=${encodeURIComponent(token)}` : undefined;
  }

  /**
   * Send to an explicit address when there is no user record (for example an
   * operator-triggered test). The address is normalized and validated.
   */
  async sendNotification(
    input: SendNotificationInput,
    recipientName?: string,
  ): Promise<NotificationResult> {
    const event = {
      type: input.type,
      data: input.data,
    } as NotificationEvent;
    const config = await this.config();
    const unavailable = unavailableReason(config);
    if (unavailable) {
      await this.recordDelivery({
        type: event.type,
        status: "skipped",
        reason: unavailable,
      });
      return { status: "skipped", type: event.type, reason: unavailable };
    }
    return this.deliver(config, input.to, event, recipientName);
  }

  private transportFor(config: MailConfig): EmailTransport {
    if (this.injectedTransport) return this.injectedTransport;
    const key =
      config.kind === "gmail"
        ? `gmail:${config.clientId}:${config.account ?? ""}:${config.refreshToken.slice(-8)}`
        : `smtp:${config.host ?? ""}:${config.port}:${config.secure}:${config.user ?? ""}`;
    if (!this.transport || this.transportKey !== key) {
      this.transport =
        config.kind === "gmail"
          ? createGmailTransport(config)
          : createSmtpTransport(config);
      this.transportKey = key;
    }
    return this.transport;
  }

  private async deliver(
    config: MailConfig,
    recipient: string,
    event: NotificationEvent,
    recipientName?: string,
    userId?: string,
    unsubscribeAllUrl?: string,
  ): Promise<NotificationResult> {
    const to = normalizeEmail(recipient);
    if (!to || !isValidEmail(to)) {
      await this.recordDelivery({
        type: event.type,
        status: "skipped",
        reason: "missing_email",
        ...(to ? { to } : {}),
        ...(userId ? { userId } : {}),
      });
      return { status: "skipped", type: event.type, reason: "missing_email" };
    }

    try {
      const rendered = renderNotification(event, {
        recipientName,
        appUrl: config.appUrl,
        // The instance language travels with the mail config: it is resolved
        // per send, so an admin switch applies to the very next email.
        ...(config.locale ? { locale: config.locale } : {}),
        ...(unsubscribeAllUrl ? { unsubscribeAllUrl } : {}),
      });
      const message: EmailMessage = {
        to,
        from: singleLine(config.from),
        replyTo: config.replyTo ? singleLine(config.replyTo) : undefined,
        ...rendered,
      };
      const info = await this.transportFor(config).send(message);
      await this.recordDelivery({
        type: event.type,
        status: "sent",
        to,
        provider: mailConfigKind(config),
        ...(userId ? { userId } : {}),
        ...(info?.messageId ? { messageId: info.messageId } : {}),
      });
      return {
        status: "sent",
        type: event.type,
        to,
        messageId: info?.messageId,
      };
    } catch (error) {
      const message = redactMailSecrets(errorText(error), config);
      this.logger?.warn(`notifications: ${event.type} email failed: ${message}`);
      await this.recordDelivery({
        type: event.type,
        status: "failed",
        to,
        provider: mailConfigKind(config),
        error: message,
        ...(userId ? { userId } : {}),
      });
      return { status: "failed", type: event.type, error: message };
    }
  }
}

function unavailableReason(
  config: MailConfig,
): "disabled" | "incomplete_config" | undefined {
  if (!config.enabled) return "disabled";
  if (!hasCompleteMailConfig(config)) return "incomplete_config";
  return undefined;
}

/** Gmail REST transport: the token cache lives in `google.ts`. */
function createGmailTransport(config: Extract<MailConfig, { kind: "gmail" }>): EmailTransport {
  return {
    send: (message) =>
      sendGmailMessage({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        refreshToken: config.refreshToken,
        message,
      }),
  };
}

export function createNotificationService(
  options: NotificationServiceOptions = {},
): NotificationService {
  return new NotificationService(options);
}

let defaultService: NotificationService | undefined;
let defaultDeliveryLog: NotificationDeliveryLog | null | undefined;
let defaultLocaleLoader: MailLocaleLoader | undefined;

/**
 * Attach the dashboard history to the shared service. Called once at boot with
 * the data-directory path; tests leave it unset so no file is ever touched.
 */
export function setDefaultNotificationDeliveryLog(
  log: NotificationDeliveryLog | null,
): void {
  defaultDeliveryLog = log;
  defaultService?.setDeliveryLog(log);
}

/**
 * Attach the instance-language reader to the shared service. Called once at
 * boot with the admin setting; routes that send account email through the
 * convenience wrappers (password reset, invitations) then follow it.
 */
export function setDefaultNotificationLocaleLoader(
  loader: MailLocaleLoader | undefined,
): void {
  defaultLocaleLoader = loader;
  defaultService?.setLocaleLoader(loader);
}

function serviceFor(options?: NotificationServiceOptions): NotificationService {
  if (options) return new NotificationService(options);
  defaultService ??= new NotificationService({
    deliveryLog: defaultDeliveryLog ?? null,
    loadLocale: () => (defaultLocaleLoader ? defaultLocaleLoader() : Promise.resolve(undefined)),
  });
  return defaultService;
}

/** Convenience wrapper for a store-backed user event. */
export function notifyUserEvent(
  store: NotificationUserLookup,
  userId: string,
  event: NotificationEvent,
  options?: NotificationServiceOptions,
): Promise<NotificationResult> {
  return serviceFor(options).notifyUserEvent(store, userId, event);
}

/** Convenience wrapper for an explicit recipient. */
export function sendNotification(
  input: SendNotificationInput,
  options?: NotificationServiceOptions,
): Promise<NotificationResult> {
  return serviceFor(options).sendNotification(input);
}

export type { MailConfig };
