import { createApiHandlers } from "./api";
import { loadConfig, type Config } from "./config";
import { migrate, openDb, type Db } from "./db";
import { JobRunner } from "./jobs";
import { LiveHub } from "./live";
import { SmtpMailer } from "./mail";
import { createServices, type Services } from "./services";
import { S3Storage } from "./storage";

/**
 * What must exist once per process lives on globalThis: the database connection (PGlite
 * can't open the same folder twice) and the live-update hub (subscribers must be visible
 * to every route). `next dev` re-evaluates server modules each time it compiles a route
 * or you edit a file, so module variables would get a second copy of each.
 *
 * The services (and the storage client, which holds no state) are rebuilt from the current
 * code on every module evaluation, so edits to server code take effect without restarting.
 */
interface Shared {
  resources?: Promise<{ db: Db; config: Config }>;
  hub?: LiveHub;
  runner?: JobRunner;
  runners?: Set<JobRunner>;
  shutdownInstalled?: boolean;
}

const shared = ((globalThis as typeof globalThis & { __tapry?: Shared }).__tapry ??= {});

if (!shared.shutdownInstalled) {
  shared.shutdownInstalled = true;
  const shutdown = () => {
    const deadline = setTimeout(() => process.exit(1), 9000);
    deadline.unref();
    void Promise.allSettled([...(shared.runners ?? [])].map((r) => r.shutdown())).then(() => process.exit(0));
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

let services: Promise<Services> | undefined;

/** Services for this module evaluation, on top of the process-wide resources. */
export function getServices(): Promise<Services> {
  return (services ??= resources().then(async ({ db, config }) => {
    const storage = new S3Storage(config.storage);
    // The connection outlives code edits in dev; a pulled or new migration applies on the next reload.
    await migrate(db);
    const mailer = config.mail && new SmtpMailer(config.mail.smtp);
    const svc = createServices(db, storage, {
      auth: { allowSignup: config.allowSignup, setupToken: config.setupToken },
      deferredGuestVideo: config.worker.deferredGuestVideo,
      rawRetentionMs: config.worker.rawRetentionMs,
      hub: (shared.hub ??= new LiveHub()),
      call: config.call,
      guestPromoUrl: config.guestPromoUrl,
      mailer,
      appUrl: config.mail?.appUrl,
      speedTestOrigins: config.speedTestOrigins,
      siteOrigins: config.siteOrigins,
      notes: { local: config.worker.notes?.local?.model, outside: config.worker.notes?.outside?.model },
      health: { updateRepo: config.updateRepo, inProcess: config.worker.inProcess },
      ownStorage: config.ownStorage,
      analytics: config.analytics,
      billing: { cloud: !!config.cloud, checkoutUrls: config.cloud?.checkoutUrls, manageUrl: config.cloud?.manageUrl, paddle: config.cloud?.paddle },
      billingWebhook: config.cloud?.webhook ?? null,
      paddle:
        config.cloud && (config.cloud.webhook?.provider === "paddle" || config.cloud.paddleApiKey)
          ? {
              webhookSecret: config.cloud.webhook?.provider === "paddle" ? config.cloud.webhook.secret : null,
              prices: config.cloud.webhook?.prices ?? {},
              apiKey: config.cloud.paddleApiKey,
              sandbox: config.cloud.paddleSandbox,
            }
          : null,
      serverInfo: {
        storage: { endpoint: config.storage.endpoint ?? null, region: config.storage.region, bucket: config.storage.bucket, accessKeyId: config.storage.accessKeyId },
        rawRetentionDays: config.worker.rawRetentionMs === undefined ? null : config.worker.rawRetentionMs / 86_400_000,
        httpAsrModel: config.worker.httpAsr?.model,
        whisperModel: config.worker.whisper?.model ?? null,
        emailOn: !!config.mail,
        updateRepo: config.updateRepo,
        setupTokenSet: !!config.setupToken,
        allowSignup: config.allowSignup,
        callOn: !!config.call,
      },
    });
    if (config.worker.inProcess) {
      // Replace the runner too, so worker code edits apply. The old one finishes its current job.
      shared.runner?.stop();
      // The routed storage: jobs of own-storage sessions read and write the account's bucket.
      const runner = new JobRunner(db, svc.storage, {
        ...config.worker,
        databaseUrl: config.databaseUrl,
        kind: "inprocess",
        mail: mailer && { mailer, appUrl: config.mail!.appUrl, promoUrl: config.guestPromoUrl, cloud: !!config.cloud },
        onChange: (sessionId) => svc.live.publishSoon(sessionId),
      });
      svc.processing.onEnqueue = () => runner.kick();
      shared.runner = runner;
      (shared.runners ??= new Set()).add(runner);
      // Be on record before the first page asks (the health page would say no worker runs).
      await runner.heartbeat();
      runner.start();
    }
    // Otherwise a separate worker (worker-main.ts) polls the jobs table.
    return svc;
  }).catch((err) => {
    services = undefined; // retry on the next request
    throw err;
  }));
}

function resources(): NonNullable<Shared["resources"]> {
  return (shared.resources ??= openResources().catch((err) => {
    shared.resources = undefined; // let the next request retry instead of caching the failure
    services = undefined;
    throw err;
  }));
}

async function openResources() {
  const config = loadConfig();
  await new S3Storage(config.storage).ensureBucket();
  return { db: await openDb(config.databaseUrl), config };
}

export const api = createApiHandlers(getServices);
