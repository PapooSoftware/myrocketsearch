// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The fixed codes an error response can carry.
 *
 * One list, because three parties read it: the server picks a code when it
 * rejects a request, the interface turns it into a sentence in the person's
 * language (`errors.<code>` in web/i18n), and the test suite holds both sides
 * together. The code is the stable part; the message beside it is English prose
 * for the log, for curl and for the tests, never for the interface.
 *
 * Names are snake_case and describe the situation, not the HTTP status: two
 * statuses may share one code and one status may carry several.
 */
export const ERROR_CODES = {
  /** The request body or query does not have the expected shape. */
  invalidRequest: "invalid_request",
  /** One named field of the request is invalid; the message names it. */
  invalidField: "invalid_field",
  /** A settings key that the schema does not know. */
  unknownSetting: "unknown_setting",
  /** The value comes from an environment variable and cannot be changed here. */
  settingsLocked: "settings_locked",
  /** The setting binds the service to its infrastructure and is read-only here. */
  settingsReadOnly: "settings_read_only",
  /** The value was rejected by the setting's own rules. */
  invalidSettingValue: "invalid_setting_value",
  /** No usable login: missing, invalid or expired. */
  unauthorized: "unauthorized",
  /** The endpoint needs an administrator role. */
  adminRequired: "admin_required",
  /** The person is signed in but holds no role the endpoint accepts. */
  forbidden: "forbidden",
  /** The addressed resource does not exist. */
  notFound: "not_found",
  /** A static file of the interface does not exist. */
  fileNotFound: "file_not_found",
  /** The message a route was asked about does not exist or is not readable. */
  messageNotFound: "message_not_found",
  /** The provider profile named by the request does not exist. */
  providerNotFound: "provider_not_found",
  /** The saved search named by the request does not exist. */
  savedSearchNotFound: "saved_search_not_found",
  /** The agent search is switched off in the settings. */
  agentDisabled: "agent_disabled",
  /** The request collides with the stored state. */
  conflict: "conflict",
  /** A secret has to be encrypted or decrypted but RCSEARCH_SECRET_KEY is missing. */
  secretKeyMissing: "secret_key_missing",
  /** A provider profile lacks what a request needs (address, model name). */
  providerIncomplete: "provider_incomplete",
  /** No provider profile is configured at all. */
  noProvider: "no_provider",
  /** Too many requests in the rate window; the caller should retry later. */
  rateLimited: "rate_limited",
  /** The person already has an agent request running. */
  agentBusy: "agent_busy",
  /** The person reached the daily question limit of the agent. */
  dailyLimitReached: "daily_limit_reached",
  /** The request body is larger than the endpoint accepts. */
  bodyTooLarge: "body_too_large",
  /** A backend the endpoint needs (search, Rocket.Chat, thread, status) is not reachable. */
  serviceUnavailable: "service_unavailable",
  /** The role of this process does not serve the endpoint. */
  roleUnavailable: "role_unavailable",
  /** The interface build is missing; `npm run build:web` was not run. */
  webBuildMissing: "web_build_missing",
  /** The first index is still being built; the search is not ready yet. */
  indexBuilding: "index_building",
  /** An error the service did not handle; its detail stays in the log. */
  internalError: "internal_error",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
