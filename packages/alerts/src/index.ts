// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

export { MAX_ALERTS, renderWebhook, WebhookSchema, type Rendered, type Webhook } from "./alertmanager.ts";
export { bearerMatches, checkEnvName, MIN_SECRET_LENGTH, readSecret, redactor } from "./auth.ts";
export { DEFAULT_LISTEN, isLoopbackHost, parseListen, requireTlsBeyondLoopback, type Listen } from "./listen.ts";
export {
  AlertsServer,
  MAX_BODY_BYTES,
  MAX_IN_FLIGHT,
  MAX_SENTRY_BODY_BYTES,
  MAX_SENTRY_IN_FLIGHT,
  parseBody,
  SENTRY_PATH,
  SENTRY_QUEUE_MAX,
  SENTRY_RETRY_FOR_MS,
  SENTRY_RETRY_MS,
  SENTRY_REPLAY_MAX,
  SENTRY_REPLAY_MS,
  WEBHOOK_PATHS,
  type AlertsIO,
  type AlertsServerOptions,
  type Delivery,
} from "./server.ts";
export {
  isSentryResource,
  parseSentry,
  renderSentry,
  ReplayGuard,
  SENTRY_RESOURCES,
  sentrySignatureMatches,
  type SentryAlert,
  type SentryResource,
} from "./sentry.ts";
export { readTls, startAlerts, type AlertsConfig, type RunningAlerts } from "./run.ts";
export { parseSeverity, passes, SEVERITIES, severityOf, type Severity } from "./severity.ts";
export { checkTestUrl, sendTestPair, syntheticWebhook, TEST_ALERT_NAME, type TestDeps } from "./synthetic.ts";
export { compose, composeParts, LONG_MAX, link, MAX_LISTED, MAX_MESSAGE_BYTES, oneLine, refuseSecrets, RELAYED_LINE, SHORT_MAX } from "./text.ts";
