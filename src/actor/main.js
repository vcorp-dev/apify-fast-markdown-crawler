import { Actor, log } from 'apify';
import { runActor } from './runner.js';
import { createHttpServer } from '../mcp/http.js';

await Actor.init();

try {
  if (process.env.APIFY_META_ORIGIN === 'STANDBY') {
    const port = Number(
      process.env.ACTOR_WEB_SERVER_PORT || process.env.ACTOR_STANDBY_PORT || process.env.PORT || 4321,
    );
    const server = createHttpServer({
      isStandby: true,
      env: process.env,
      // Fail closed: never swallow Actor.charge() errors in production Standby.
      // Forward requestId + globally unique idempotencyKey for multi-tenant Server Actor billing.
      onCharge: async ({ eventName, count, requestId, idempotencyKey }) => {
        const opts = { eventName, count };
        if (requestId) opts.requestId = requestId;
        if (idempotencyKey) opts.idempotencyKey = idempotencyKey;
        return Actor.charge(opts);
      },
    });

    await new Promise((resolve) => server.listen(port, '0.0.0.0', resolve));
    log.info(`Standby HTTP/MCP server listening on port ${port} (/health, /v1/crawl, /mcp)`);
  } else {
    const input = (await Actor.getInput()) || {};
    await runActor({
      input,
      runId: process.env.APIFY_ACTOR_RUN_ID || undefined,
      actorApi: {
        pushData: (data) => Actor.pushData(data),
        getValue: (key) => Actor.getValue(key),
        setValue: (key, value) => Actor.setValue(key, value),
        openStateStore: (name) => Actor.openKeyValueStore(name),
        charge: (opts) => Actor.charge(opts),
      },
      log: (msg) => log.info(msg),
    });
    await Actor.exit();
  }
} catch (err) {
  log.error(`Actor failed: ${err?.message || err}`);
  await Actor.fail(err?.message || 'Actor execution failed');
}
