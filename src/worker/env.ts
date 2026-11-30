// Bindings and variables. The deploy asks for no secrets: setup generates ENCRYPTION_KEY and
// saves it to the Worker through the API (services/setup.ts). The *_API_BASE overrides exist only
// for local development and tests, which point every external API at a mock server.
export interface Env {
  DB: D1Database;
  ENCRYPTION_KEY?: string;
  // Set only while rotating the key: old credentials still decrypt until re-encrypted.
  ENCRYPTION_KEY_PREVIOUS?: string;
  CF_API_TOKEN?: string;
  CF_API_BASE?: string;
  RESEND_API_BASE?: string;
  BREVO_API_BASE?: string;
  MAILJET_API_BASE?: string;
  GITHUB_API_BASE?: string;
  WORKER_NAME?: string;
  // Shared secret of the IMAP/SMTP bridge (bridge/). Unset, the /api/bridge routes don't exist.
  BRIDGE_TOKEN?: string;
  // Hostname of the bridge when it can't be derived from the app's address (see mailServerHosts).
  MAIL_SERVER_HOST?: string;
}

declare global {
  const __APP_VERSION__: string;
}
