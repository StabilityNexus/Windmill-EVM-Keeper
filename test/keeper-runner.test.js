import test from "node:test";
import assert from "node:assert/strict";
import { KeeperRunner } from "../src/keeper-runner.js";
import { RecoverableNonceManager } from "../src/nonce-manager.js";

function createLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {}
  };
}

function createBaseConfig(overrides = {}) {
  return {
    once: true,
    dryRun: false,
    strategyName: "test",
    rpcUrl: "http://127.0.0.1:8545",
    expectedChainId: null,
    privateKey: "",
    contractAddress: "",
    intervalMs: 1000,
    maxActionsPerCycle: 10,
    txConfirmations: 1,
    logLevel: "info",
    ...overrides
  };
}

function createProvider(chainId = 1n) {
  return {
    async getNetwork() {
      return { chainId };
    }
  };
}

test("runCycle respects MAX_ACTIONS_PER_CYCLE", async () => {
  const executed = [];

  const strategy = {
    name: "max-actions-test",
    requiresSigner: false,
    requiresContract: false,
    abi: [],
    async getWorkItems() {
      return [{ id: 1 }, { id: 2 }, { id: 3 }];
    },
    async executeWorkItem({ item }) {
      executed.push(item.id);
      return {
        hash: `0x${item.id}`,
        async wait() {
          return { status: 1 };
        }
      };
    },
    describeWorkItem(item) {
      return `id=${item.id}`;
    }
  };

  const runner = new KeeperRunner({
    config: createBaseConfig({ maxActionsPerCycle: 2 }),
    provider: createProvider(),
    signer: null,
    contract: null,
    strategy,
    logger: createLogger()
  });

  await runner.runCycle();
  assert.deepEqual(executed, [1, 2]);
});

test("runCycle skips execution in DRY_RUN mode", async () => {
  const strategy = {
    name: "dry-run-test",
    requiresSigner: false,
    requiresContract: false,
    abi: [],
    async getWorkItems() {
      return [{ id: 1 }];
    },
    async executeWorkItem() {
      throw new Error("Should not execute in dry run");
    },
    describeWorkItem(item) {
      return `id=${item.id}`;
    }
  };

  const runner = new KeeperRunner({
    config: createBaseConfig({ dryRun: true }),
    provider: createProvider(),
    signer: null,
    contract: null,
    strategy,
    logger: createLogger()
  });

  await runner.runCycle();
});

test("runCycle records preflight-skipped items without failing the cycle", async () => {
  const executed = [];
  const strategy = {
    name: "preflight-skip-test",
    requiresSigner: false,
    requiresContract: false,
    abi: [],
    async getWorkItems() {
      return [{ id: 1 }, { id: 2 }];
    },
    async executeWorkItem({ item }) {
      executed.push(item.id);
      if (item.id === 1) {
        return { skipped: true, reason: "OrderNotActive" };
      }
      return {
        hash: "0x2",
        async wait() {
          return { status: 1 };
        }
      };
    },
    describeWorkItem(item) {
      return `id=${item.id}`;
    }
  };

  const runner = new KeeperRunner({
    config: createBaseConfig(),
    provider: createProvider(),
    signer: null,
    contract: null,
    strategy,
    logger: createLogger()
  });
  runner.isReady = true;

  await runner.runCycle();

  assert.deepEqual(executed, [1, 2]);
  assert.equal(runner.getStatus().lastCycle.skipped, 1);
  assert.equal(runner.getStatus().lastCycle.succeeded, 1);
  assert.equal(runner.getStatus().lastCycle.failed, 0);
  assert.equal(runner.getStatus().isHealthy, true);
});

test("logStartup fails on chain-id mismatch", async () => {
  const strategy = {
    name: "chain-id-test",
    requiresSigner: false,
    requiresContract: false,
    abi: [],
    async getWorkItems() {
      return [];
    },
    async executeWorkItem() {
      return null;
    }
  };

  const runner = new KeeperRunner({
    config: createBaseConfig({ expectedChainId: 8453n }),
    provider: createProvider(1n),
    signer: null,
    contract: null,
    strategy,
    logger: createLogger()
  });

  await assert.rejects(() => runner.logStartup(), /Chain ID mismatch/);
});

test("getStatus reports an unhealthy cycle when every work item fails", async () => {
  const strategy = {
    name: "failure-status-test", requiresSigner: false, requiresContract: false, abi: [],
    async getWorkItems() { return [{ id: 1 }]; },
    async executeWorkItem() { throw new Error("execution failed"); }
  };
  const runner = new KeeperRunner({ config: createBaseConfig(), provider: createProvider(), signer: null, contract: null, strategy, logger: createLogger() });

  await runner.runCycle();
  assert.equal(runner.getStatus().isHealthy, false);
  assert.equal(runner.getStatus().lastCycle.failed, 1);
});

test("getStatus is unhealthy before startup completes and healthy after startup", async () => {
  let resolveNetwork;
  const deferredNetwork = new Promise((resolve) => {
    resolveNetwork = resolve;
  });

  const strategy = {
    name: "startup-health-test",
    requiresSigner: false,
    requiresContract: false,
    abi: [],
    async getWorkItems() {
      return [];
    },
    async executeWorkItem() {
      return null;
    }
  };

  const provider = {
    getNetwork() {
      return deferredNetwork;
    }
  };

  const runner = new KeeperRunner({
    config: createBaseConfig({ expectedChainId: 1n }),
    provider,
    signer: null,
    contract: null,
    strategy,
    logger: createLogger()
  });

  const startPromise = runner.start();

  await Promise.resolve();
  assert.equal(runner.getStatus().isHealthy, false);

  resolveNetwork({ chainId: 1n });
  await startPromise;

  assert.equal(runner.getStatus().isHealthy, true);
});

test("stop() ends the wait between cycles", { timeout: 2000 }, async () => {
  let markCycleDone;
  const cycleDone = new Promise((resolve) => {
    markCycleDone = resolve;
  });

  const runner = new KeeperRunner({
    config: createBaseConfig({ once: false, intervalMs: 10_000 }),
    provider: createProvider(),
    signer: null,
    contract: null,
    strategy: {
      name: "stop-test",
      async getWorkItems() {
        markCycleDone();
        return [];
      }
    },
    logger: createLogger()
  });

  const running = runner.start();
  await cycleDone;
  // Let the runner reach the wait before stopping it.
  await new Promise((resolve) => setTimeout(resolve, 20));
  runner.stop("SIGINT");
  await running;

  assert.equal(runner.stopped, true);
  assert.equal(runner.lastError, null);
});

test("stop() during logStartup() keeps isReady false and skips runCycle() in once mode", async () => {
  let resolveNetwork;
  const deferredNetwork = new Promise((resolve) => {
    resolveNetwork = resolve;
  });
  let getWorkItemsCalled = false;

  const runner = new KeeperRunner({
    config: createBaseConfig({ once: true }),
    provider: {
      getNetwork() {
        return deferredNetwork;
      }
    },
    signer: null,
    contract: null,
    strategy: {
      name: "stop-during-startup-test",
      async getWorkItems() {
        getWorkItemsCalled = true;
        return [];
      }
    },
    logger: createLogger()
  });

  const startPromise = runner.start();
  await Promise.resolve();
  runner.stop("SIGINT");
  resolveNetwork({ chainId: 1n });
  await startPromise;

  assert.equal(runner.stopped, true);
  assert.equal(runner.isReady, false);
  assert.equal(runner.getStatus().isHealthy, false);
  assert.equal(getWorkItemsCalled, false);
});

test("runCycle() aborts remaining queued work items when stop() is called mid-cycle", async () => {
  const executed = [];
  let runnerRef;

  const runner = new KeeperRunner({
    config: createBaseConfig({ maxActionsPerCycle: 10 }),
    provider: createProvider(),
    signer: null,
    contract: null,
    strategy: {
      name: "stop-mid-cycle-test",
      async getWorkItems() {
        return [{ id: 1 }, { id: 2 }, { id: 3 }];
      },
      async executeWorkItem({ item }) {
        executed.push(item.id);
        if (item.id === 1) {
          runnerRef.stop("SIGINT");
        }
        return {
          hash: `0x${item.id}`,
          async wait() {
            return { status: 1 };
          }
        };
      }
    },
    logger: createLogger()
  });
  runnerRef = runner;

  await runner.runCycle();

  assert.deepEqual(executed, [1]);
  assert.equal(runner.getStatus().lastCycle.discovered, 3);
  assert.equal(runner.getStatus().lastCycle.processed, 1);
  assert.equal(runner.getStatus().lastCycle.succeeded, 1);
});

test("runCycle() skips work item execution if stop() is called during getWorkItems()", async () => {
  const executed = [];
  let runnerRef;

  const runner = new KeeperRunner({
    config: createBaseConfig({ maxActionsPerCycle: 10 }),
    provider: createProvider(),
    signer: null,
    contract: null,
    strategy: {
      name: "stop-during-discovery-test",
      async getWorkItems() {
        runnerRef.stop("SIGTERM");
        return [{ id: 1 }, { id: 2 }];
      },
      async executeWorkItem({ item }) {
        executed.push(item.id);
        return null;
      }
    },
    logger: createLogger()
  });
  runnerRef = runner;

  await runner.runCycle();

  assert.deepEqual(executed, []);
  assert.equal(runner.getStatus().lastCycle.discovered, 2);
  assert.equal(runner.getStatus().lastCycle.processed, 0);
});

test("RecoverableNonceManager preserves address and recovers nonce after pre-broadcast failure", async () => {
  let pendingCount = 10;
  const mockProvider = {
    async getTransactionCount() { return pendingCount; }
  };
  const mockBaseSigner = {
    address: "0x1234567890123456789012345678901234567890",
    provider: mockProvider,
    async getAddress() { return this.address; },
    async getNonce() { return pendingCount; },
    async populateTransaction() {
      // Simulate gas estimation / simulation failure before broadcast
      throw new Error("gas estimation failed: execution reverted");
    },
    async sendTransaction() { return { hash: "0xok" }; }
  };

  const managedSigner = new RecoverableNonceManager(mockBaseSigner);
  assert.equal(managedSigner.address, mockBaseSigner.address, "Signer address must be preserved");

  const initialNonce = await managedSigner.getNonce("pending");
  assert.equal(initialNonce, 10);

  // Attempt transaction which fails during populateTransaction (pre-broadcast)
  await assert.rejects(
    () => managedSigner.sendTransaction({ to: "0xabc" }),
    /gas estimation failed/
  );

  // The nonce delta should be reset back to 0, matching pending count 10 (no gap)
  const recoveredNonce = await managedSigner.getNonce("pending");
  assert.equal(recoveredNonce, 10, "Nonce must not be incremented after pre-broadcast failure");
});

test("RecoverableNonceManager reconciles nonce when broadcast fails", async () => {
  let pendingCount = 10;
  const mockProvider = {
    async getTransactionCount() { return pendingCount; }
  };
  const mockBaseSigner = {
    address: "0x1234567890123456789012345678901234567890",
    provider: mockProvider,
    async getAddress() { return this.address; },
    async getNonce() { return pendingCount; },
    async populateTransaction(tx) { return { ...tx }; },
    async sendTransaction() {
      // Simulate broadcast rejection from node (e.g. node reject / network drop)
      throw new Error("node rejection: invalid transaction");
    }
  };

  const managedSigner = new RecoverableNonceManager(mockBaseSigner);
  await assert.rejects(
    () => managedSigner.sendTransaction({ to: "0xabc" }),
    /node rejection/
  );

  // Since node pending count is still 10, reconcileNonce resets manager to avoid nonce gap
  const recoveredNonce = await managedSigner.getNonce("pending");
  assert.equal(recoveredNonce, 10, "Nonce should reconcile with node pending count on broadcast rejection");
});

test("RecoverableNonceManager prevents unhandled rejection when both nonce lookup and population reject", async () => {
  let unhandledCaptured = null;
  const onUnhandled = (reason) => {
    unhandledCaptured = reason;
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    const mockProvider = {
      async getTransactionCount() {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error("RPC error: nonce query failed");
      }
    };

    const mockBaseSigner = {
      address: "0x1234567890123456789012345678901234567890",
      provider: mockProvider,
      async getAddress() { return this.address; },
      async getNonce() {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error("RPC error: nonce query failed");
      },
      async populateTransaction() {
        // Population fails slightly faster than nonce lookup
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error("RPC error: populateTransaction failed");
      },
      async sendTransaction() { return {}; }
    };

    const managedSigner = new RecoverableNonceManager(mockBaseSigner);
    await assert.rejects(
      () => managedSigner.sendTransaction({ to: "0xabc" }),
      /RPC error/
    );

    // Wait for the slower nonce query rejection to settle
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(
      unhandledCaptured,
      null,
      "No unhandled promise rejection should occur when both nonce query and population reject"
    );
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
  }
});

test("RecoverableNonceManager reserves distinct nonces for concurrent sendTransaction dispatches", async () => {
  let pendingCount = 100;
  const dispatchedNonces = [];

  const mockProvider = {
    async getTransactionCount() { return pendingCount; }
  };

  const mockBaseSigner = {
    address: "0x1234567890123456789012345678901234567890",
    provider: mockProvider,
    async getAddress() { return this.address; },
    async getNonce() {
      // Simulate slight async delay in nonce resolution
      await new Promise((resolve) => setTimeout(resolve, 15));
      return pendingCount;
    },
    async populateTransaction(tx) { return { ...tx }; },
    async sendTransaction(tx) {
      dispatchedNonces.push(tx.nonce);
      return { hash: `0x${tx.nonce}` };
    }
  };

  const managedSigner = new RecoverableNonceManager(mockBaseSigner);

  // Dispatch two transactions concurrently
  await Promise.all([
    managedSigner.sendTransaction({ to: "0x111" }),
    managedSigner.sendTransaction({ to: "0x222" })
  ]);

  assert.equal(dispatchedNonces.length, 2);
  assert.equal(dispatchedNonces[0], 100, "First transaction should receive nonce 100");
  assert.equal(dispatchedNonces[1], 101, "Second concurrent transaction should receive reserved nonce 101");
});

test("RecoverableNonceManager does not reuse a broadcast nonce after concurrent pre-broadcast failure on lagging RPC", async () => {
  const broadcastNonces = [];
  let populateCalls = 0;

  const mockBaseSigner = {
    address: "0x1234567890123456789012345678901234567890",
    provider: {
      async getTransactionCount() {
        return 10; // RPC lags and has not indexed txA yet
      }
    },
    async getAddress() { return this.address; },
    async getNonce() { return 10; },
    async populateTransaction(tx) {
      populateCalls += 1;
      if (populateCalls === 2) {
        throw new Error("estimateGas reverted for txB");
      }
      return { ...tx };
    },
    async sendTransaction(tx) {
      broadcastNonces.push({ data: tx.data, nonce: tx.nonce });
      return { hash: `0x${tx.data}-${tx.nonce}` };
    }
  };

  const managedSigner = new RecoverableNonceManager(mockBaseSigner);

  const [resA, resB] = await Promise.allSettled([
    managedSigner.sendTransaction({ data: "txA" }),
    managedSigner.sendTransaction({ data: "txB" })
  ]);
  const resC = await managedSigner.sendTransaction({ data: "txC" });

  assert.equal(resA.status, "fulfilled");
  assert.equal(resB.status, "rejected");
  assert.equal(resC.hash, "0xtxC-11");
  assert.deepEqual(broadcastNonces, [
    { data: "txA", nonce: 10 },
    { data: "txC", nonce: 11 }
  ]);
});

test("RecoverableNonceManager re-reads provider nonce after reconcileNonce RPC lookup recovers", async () => {
  const broadcastNonces = [];
  let sendCalls = 0;
  let countCalls = 0;

  const mockBaseSigner = {
    address: "0x1234567890123456789012345678901234567890",
    provider: {
      async getTransactionCount() {
        countCalls += 1;
        if (countCalls === 1) {
          return 20;
        }
        if (countCalls === 2) {
          throw new Error("RPC timeout while reconciling nonce");
        }
        return 21;
      }
    },
    async getAddress() { return this.address; },
    async getNonce() { return 20; },
    async populateTransaction(tx) { return { ...tx }; },
    async sendTransaction(tx) {
      sendCalls += 1;
      if (sendCalls === 2) {
        throw new Error("transient broadcast timeout");
      }
      broadcastNonces.push({ data: tx.data, nonce: tx.nonce });
      return { hash: `0x${tx.data}-${tx.nonce}` };
    }
  };

  const managedSigner = new RecoverableNonceManager(mockBaseSigner);

  await managedSigner.sendTransaction({ data: "txA" });
  await assert.rejects(
    () => managedSigner.sendTransaction({ data: "txB" }),
    /transient broadcast timeout/
  );
  await managedSigner.sendTransaction({ data: "txC" });

  assert.deepEqual(broadcastNonces, [
    { data: "txA", nonce: 20 },
    { data: "txC", nonce: 21 }
  ]);
});

function createTimeoutRecoveryManager(initialNonce) {
  let pendingCount = initialNonce;
  let rpcAvailable = true;
  let sendCalls = 0;
  const broadcastNonces = [];
  const mockProvider = {
    async getTransactionCount() {
      if (!rpcAvailable) {
        throw new Error("RPC unavailable");
      }
      return pendingCount;
    }
  };
  const mockBaseSigner = {
    address: "0x1234567890123456789012345678901234567890",
    provider: mockProvider,
    async getAddress() { return this.address; },
    async getNonce() {
      if (!rpcAvailable) {
        throw new Error("RPC unavailable");
      }
      return pendingCount;
    },
    async populateTransaction(tx) { return { ...tx }; },
    async sendTransaction(tx) {
      broadcastNonces.push(tx.nonce);
      sendCalls += 1;
      if (sendCalls === 1) {
        rpcAvailable = false;
        throw new Error("broadcast timeout");
      }
      return { hash: `0x${tx.nonce}` };
    }
  };

  return {
    managedSigner: new RecoverableNonceManager(mockBaseSigner),
    broadcastNonces,
    setPendingCount(value) { pendingCount = value; },
    setRpcAvailable(value) { rpcAvailable = value; }
  };
}

test("RecoverableNonceManager reuses nonce when timed-out broadcast was never accepted", async () => {
  const initialNonce = 30;
  const { managedSigner, broadcastNonces, setRpcAvailable } =
    createTimeoutRecoveryManager(initialNonce);

  await assert.rejects(
    () => managedSigner.sendTransaction({ data: "txA" }),
    /broadcast timeout/
  );

  setRpcAvailable(true);
  await managedSigner.sendTransaction({ data: "txB" });

  assert.deepEqual(broadcastNonces, [initialNonce, initialNonce]);
});

test("RecoverableNonceManager follows provider nonce when timed-out broadcast was accepted", async () => {
  const initialNonce = 40;
  const { managedSigner, broadcastNonces, setPendingCount, setRpcAvailable } =
    createTimeoutRecoveryManager(initialNonce);

  await assert.rejects(
    () => managedSigner.sendTransaction({ data: "txA" }),
    /broadcast timeout/
  );

  setPendingCount(initialNonce + 1);
  setRpcAvailable(true);
  await managedSigner.sendTransaction({ data: "txB" });

  assert.deepEqual(broadcastNonces, [initialNonce, initialNonce + 1]);
});

test("RecoverableNonceManager does not broadcast while nonce lookup remains unavailable", async () => {
  const initialNonce = 50;
  const { managedSigner, broadcastNonces, setRpcAvailable } =
    createTimeoutRecoveryManager(initialNonce);

  await assert.rejects(
    () => managedSigner.sendTransaction({ data: "txA" }),
    /broadcast timeout/
  );
  await assert.rejects(
    () => managedSigner.sendTransaction({ data: "txB" }),
    /RPC unavailable/
  );
  assert.deepEqual(broadcastNonces, [initialNonce]);

  setRpcAvailable(true);
  await managedSigner.sendTransaction({ data: "txC" });

  assert.deepEqual(broadcastNonces, [initialNonce, initialNonce]);
});

test("runCycle does not count preflight-skipped items toward MAX_ACTIONS_PER_CYCLE", async () => {
  const executed = [];
  const strategy = {
    name: "skipped-cap-test",
    requiresSigner: false,
    requiresContract: false,
    abi: [],
    async getWorkItems() {
      return [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }];
    },
    async executeWorkItem({ item }) {
      executed.push(item.id);
      if (item.id <= 2) {
        return { skipped: true, reason: "ZeroAmount" };
      }
      return { hash: `0x${item.id}`, async wait() { return { status: 1 }; } };
    },
    describeWorkItem(item) {
      return `id=${item.id}`;
    }
  };

  const runner = new KeeperRunner({
    config: createBaseConfig({ maxActionsPerCycle: 2 }),
    provider: createProvider(),
    signer: null,
    contract: null,
    strategy,
    logger: createLogger()
  });

  await runner.runCycle();

  assert.deepEqual(executed, [1, 2, 3, 4]);
  assert.equal(runner.getStatus().lastCycle.succeeded, 2);
  assert.equal(runner.getStatus().lastCycle.skipped, 2);
});

test("runCycle counts failed items toward MAX_ACTIONS_PER_CYCLE", async () => {
  const executed = [];
  const strategy = {
    name: "failed-cap-test",
    requiresSigner: false,
    requiresContract: false,
    abi: [],
    async getWorkItems() {
      return [{ id: 1 }, { id: 2 }, { id: 3 }];
    },
    async executeWorkItem({ item }) {
      executed.push(item.id);
      throw new Error("reverted");
    },
    describeWorkItem(item) {
      return `id=${item.id}`;
    }
  };

  const runner = new KeeperRunner({
    config: createBaseConfig({ maxActionsPerCycle: 2 }),
    provider: createProvider(),
    signer: null,
    contract: null,
    strategy,
    logger: createLogger()
  });

  await runner.runCycle();

  assert.deepEqual(executed, [1, 2]);
});

test("runCycle still caps DRY_RUN items at MAX_ACTIONS_PER_CYCLE", async () => {
  let executeCalls = 0;
  const strategy = {
    name: "dry-run-cap-test",
    requiresSigner: false,
    requiresContract: false,
    abi: [],
    async getWorkItems() {
      return [{ id: 1 }, { id: 2 }, { id: 3 }];
    },
    async executeWorkItem() {
      executeCalls += 1;
    },
    describeWorkItem(item) {
      return `id=${item.id}`;
    }
  };

  const runner = new KeeperRunner({
    config: createBaseConfig({ dryRun: true, maxActionsPerCycle: 2 }),
    provider: createProvider(),
    signer: null,
    contract: null,
    strategy,
    logger: createLogger()
  });

  await runner.runCycle();

  assert.equal(executeCalls, 0);
  assert.equal(runner.getStatus().lastCycle.skipped, 2);
  assert.equal(runner.getStatus().lastCycle.failed, 0);
});
