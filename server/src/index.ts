import { createApp } from "./app.js";
import { config } from "./config.js";
import { WatchRepository } from "./db/database.js";
import { logger } from "./logger.js";
import { ConfigurableShowChecker } from "./scraper/configurableChecker.js";
import { WatcherWorker } from "./worker/scheduler.js";

async function main(): Promise<void> {
  const repo = new WatchRepository({
    dbPath: config.databasePath,
    tursoUrl: config.tursoDatabaseUrl,
    tursoAuthToken: config.tursoAuthToken
  });
  await repo.init();

  const checker = new ConfigurableShowChecker(config.checkerMode);
  const worker = new WatcherWorker(repo, checker);
  const app = createApp(repo, worker, checker);

  const server = app.listen(config.port, () => {
    logger.info(
      {
        port: config.port,
        checkerMode: checker.getMode(),
        dbDialect: repo.dialect
      },
      "BMS Watcher API server listening"
    );
    if (config.workerEnabled) {
      worker.start();
    }
  });

  async function shutdown(signal: string): Promise<void> {
    logger.info({ signal }, "Shutting down gracefully...");
    server.close(async () => {
      await worker.stop();
      await repo.close();
      process.exit(0);
    });

    setTimeout(() => {
      logger.error("Forced shutdown after timeout");
      process.exit(1);
    }, 10_000).unref();
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
