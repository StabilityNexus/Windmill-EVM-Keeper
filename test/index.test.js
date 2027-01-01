import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { runWithCleanup } from "../src/index.js";

function createLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {}
  };
}

test("runWithCleanup cleans up runner, telemetry server, provider, and signal listeners on normal exit", async () => {
  const logger = createLogger();
  const signalTarget = new EventEmitter();
  const stopReasons = [];
  let providerDestroyed = 0;

  const ephemeralServer = createServer();
  ephemeralServer.listen(0, "127.0.0.1");
  await new Promise((resolve) => ephemeralServer.once("listening", resolve));

  const runner = {
    async start() {},
    stop(reason) {
      stopReasons.push(reason);
    }
  };
  const provider = {
    destroy() {
      providerDestroyed += 1;
    }
  };

  await runWithCleanup({
    runner,
    telemetryServer: ephemeralServer,
    provider,
    logger,
    signalTarget
  });

  assert.deepEqual(stopReasons, ["exit"]);
  assert.equal(providerDestroyed, 1);
  assert.equal(ephemeralServer.listening, false);
  assert.equal(signalTarget.listenerCount("SIGINT"), 0);
  assert.equal(signalTarget.listenerCount("SIGTERM"), 0);
});

test("runWithCleanup cleans up resources when runner.start() throws", async () => {
  const logger = createLogger();
  const signalTarget = new EventEmitter();
  const stopReasons = [];
  let providerDestroyed = 0;

  const runner = {
    async start() {
      throw new Error("startup failed");
    },
    stop(reason) {
      stopReasons.push(reason);
    }
  };
  const provider = {
    destroy() {
      providerDestroyed += 1;
    }
  };

  await assert.rejects(
    () =>
      runWithCleanup({
        runner,
        telemetryServer: null,
        provider,
        logger,
        signalTarget
      }),
    /startup failed/
  );

  assert.deepEqual(stopReasons, ["exit"]);
  assert.equal(providerDestroyed, 1);
  assert.equal(signalTarget.listenerCount("SIGINT"), 0);
  assert.equal(signalTarget.listenerCount("SIGTERM"), 0);
});

test("runWithCleanup runs cleanup only once when interrupted by SIGINT", async () => {
  const logger = createLogger();
  const signalTarget = new EventEmitter();
  const stopReasons = [];
  let providerDestroyed = 0;

  const runner = {
    async start() {
      signalTarget.emit("SIGINT");
    },
    stop(reason) {
      stopReasons.push(reason);
    }
  };
  const provider = {
    destroy() {
      providerDestroyed += 1;
    }
  };

  await runWithCleanup({
    runner,
    telemetryServer: null,
    provider,
    logger,
    signalTarget
  });

  assert.deepEqual(stopReasons, ["SIGINT"]);
  assert.equal(providerDestroyed, 1);
  assert.equal(signalTarget.listenerCount("SIGINT"), 0);
  assert.equal(signalTarget.listenerCount("SIGTERM"), 0);
});

test("runWithCleanup still closes server and destroys provider if runner.stop() throws", async () => {
  const logger = createLogger();
  const signalTarget = new EventEmitter();
  let providerDestroyed = 0;

  const ephemeralServer = createServer();
  ephemeralServer.listen(0, "127.0.0.1");
  await new Promise((resolve) => ephemeralServer.once("listening", resolve));

  const runner = {
    async start() {},
    stop() {
      throw new Error("stop failed");
    }
  };
  const provider = {
    destroy() {
      providerDestroyed += 1;
    }
  };

  await runWithCleanup({
    runner,
    telemetryServer: ephemeralServer,
    provider,
    logger,
    signalTarget
  });

  assert.equal(ephemeralServer.listening, false);
  assert.equal(providerDestroyed, 1);
  assert.equal(signalTarget.listenerCount("SIGINT"), 0);
  assert.equal(signalTarget.listenerCount("SIGTERM"), 0);
});
