// MurphyInbox Worker entry points: the API and mail client autoconfiguration (fetch), inbound mail
// from Email Routing (email), and background jobs (scheduled).
import type { Env } from './env';
import { app } from './app';
import { handleEmail } from './services/inbound';
import { handleScheduled } from './cron';
import { logError } from './lib/log';
import { ensureMigrated } from './db/migrate';
import { discovery, isDiscoveryPath } from './routes/discovery';

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (isDiscoveryPath(new URL(request.url).pathname)) return discovery(request, env);
    return app.fetch(request, env, ctx);
  },

  async email(message, env, ctx) {
    try {
      await ensureMigrated(env.DB);
      await handleEmail(message, env, ctx);
    } catch (e) {
      // Rethrowing makes Email Routing answer with a temporary failure, so the sending server
      // retries later instead of the message being lost.
      logError('inbound.failed', e, { to: message.to, size: message.rawSize });
      throw e;
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(ensureMigrated(env.DB).then(() => handleScheduled(controller, env)));
  },
} satisfies ExportedHandler<Env>;
