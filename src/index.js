import "dotenv/config";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ethers } from "ethers";
import { loadConfig } from "./config.js";
import { KeeperRunner } from "./keeper-runner.js";
import { createLogger } from "./logger.js";
import { RecoverableNonceManager } from "./nonce-manager.js";
import { createStrategy } from "./strategies/index.js";
import { startTelemetryServer, stopTelemetryServer } from "./telemetry-server.js";

/**
 * @param {{
 *   strategy: { requiresContract: boolean; name: string; abi: ethers.Interface | ethers.InterfaceAbi };
 *   config: ReturnType<typeof loadConfig>;
 *   provider: ethers.Provider;
 *   signer: ethers.Signer | null;
 * }} params
 */
function buildContract({ strategy, config, provider, signer }) {
  if (!strategy.requiresContract) {
    return null;
  }

  if (!config.contractAddress) {
    throw new Error(
      `Strategy "${strategy.name}" requires CONTRACT_ADDRESS to be set.`
    );
  }

  if (!ethers.isAddress(config.contractAddress)) {
    throw new Error(`Invalid CONTRACT_ADDRESS: ${config.contractAddress}`);
  }

  const contractRunner = signer ?? provider;
  return new ethers.Contract(config.contractAddress, strategy.abi, contractRunner);
}

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const strategy = createStrategy(config.strategyName);

  if (strategy.requiresSigner && !config.privateKey) {
    throw new Error(
      `Strategy "${strategy.name}" requires PRIVATE_KEY to be set.`
    );
  }

  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const baseSigner = config.privateKey
    ? new ethers.Wallet(config.privateKey, provider)
    : null;
  const signer = baseSigner ? new RecoverableNonceManager(baseSigner) : null;
  const contract = buildContract({ strategy, config, provider, signer });

  const runner = new KeeperRunner({
    config,
    provider,
    signer,
    contract,
    strategy,
    logger
  });

  const telemetryServer = startTelemetryServer({
    port: config.telemetryPort,
    host: config.telemetryHost,
    getStatus: () => runner.getStatus(),
    logger
  });

  await runWithCleanup({
    runner,
    telemetryServer,
    provider,
    logger
  });
}

/**
 * Runs the keeper lifecycle and guarantees resource cleanup on normal exit
 * (such as `--once` mode), startup/cycle errors, and termination signals.
 *
 * @param {{
 *   runner: { start: () => Promise<void>; stop: (reason?: string) => void };
 *   telemetryServer: import("node:http").Server | null;
 *   provider: { destroy?: () => void } | null;
 *   logger: {
 *     debug?: (message: string, meta?: unknown) => void;
 *     info: (message: string, meta?: unknown) => void;
 *     error: (message: string, meta?: unknown) => void;
 *   };
 *   signalTarget?: NodeJS.EventEmitter;
 * }} params
 */
export async function runWithCleanup({
  runner,
  telemetryServer,
  provider,
  logger,
  signalTarget = process
}) {
  let cleanedUp = false;
  /** @param {string} reason */
  const cleanup = (reason) => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;

    try {
      runner.stop(reason);
    } catch (err) {
      logger.debug?.("Error stopping runner during shutdown", err);
    }
    try {
      stopTelemetryServer(telemetryServer, logger);
    } catch (err) {
      logger.debug?.("Error stopping telemetry server during shutdown", err);
    }
    if (typeof provider?.destroy === "function") {
      try {
        provider.destroy();
      } catch (err) {
        logger.debug?.("Error destroying provider during shutdown", err);
      }
    }
  };

  const onSigint = () => cleanup("SIGINT");
  const onSigterm = () => cleanup("SIGTERM");
  signalTarget.once("SIGINT", onSigint);
  signalTarget.once("SIGTERM", onSigterm);

  try {
    await runner.start();
  } finally {
    signalTarget.off("SIGINT", onSigint);
    signalTarget.off("SIGTERM", onSigterm);
    cleanup("exit");
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  main().catch((error) => {
    const message =
      error?.shortMessage ?? error?.reason ?? error?.message ?? "unknown";
    console.error(`[keeper] fatal -> ${message}`);
    process.exit(1);
  });
}
