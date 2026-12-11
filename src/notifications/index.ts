export {
  NotificationService,
  createNotificationService,
  notifyUserEvent,
  sendNotification,
  setDefaultNotificationDeliveryLog,
  setDefaultNotificationLocaleLoader,
  type NotificationLogger,
  type NotificationServiceOptions,
} from "./service.js";
export {
  EMAIL_LOCALES,
  EMAIL_LOCALE_LABELS,
  EMAIL_FR_CATALOG,
  emailText,
  normalizeEmailLocale,
  type EmailLocale,
} from "./i18n.js";
export {
  NotificationDeliveryLog,
  type NotificationDelivery,
  type NotificationDeliveryInput,
  type NotificationDeliveryStatus,
} from "./deliveries.js";
export {
  NotificationCenter,
  notificationCenter,
  notificationChannel,
  type InAppNotification,
  type InAppSeverity,
  type PublishNotificationInput,
} from "./center.js";
export { inAppCopy, publishInApp, type InAppCopy } from "./in-app.js";
export {
  escapeHtml,
  formatUsd,
  renderNotification,
  type RenderNotificationOptions,
} from "./templates.js";
export {
  hasCompleteSmtpConfig,
  smtpConfigFromEnv,
  type SmtpConfig,
} from "./config.js";
export {
  hasCompleteMailConfig,
  mailConfigKind,
  resolveEmailLocale,
  resolveMailConfig,
  type GmailMailConfig,
  type MailConfig,
  type MailLocaleLoader,
  type SmtpMailConfig,
} from "./settings.js";
export {
  notificationCredentialsView,
  normalizeNotificationCredentials,
  readNotificationCredentials,
  writeNotificationCredentials,
  GOOGLE_AUTH_PENDING_TTL_MS,
  type NotificationCredentials,
  type NotificationCredentialsView,
  type NotificationProvider,
} from "./credentials.js";
export type {
  EmailMessage,
  EmailTransport,
  EmailTransportResult,
  NotificationEvent,
  NotificationEventData,
  NotificationEventType,
  NotificationPayloads,
  NotificationResult,
  NotificationSkipReason,
  NotificationUserLookup,
  RenderedEmail,
  SendNotificationInput,
} from "./types.js";
