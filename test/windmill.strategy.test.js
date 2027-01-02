import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { createWindmillStrategy } from "../src/strategies/windmill.strategy.js";

// Large enough that fills at the small mock prices do not round to zero.
const MOCK_AMOUNT = 10n ** 30n;

function createMockLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {}
  };
}

test("Windmill Strategy - DEPLOY_BLOCK validation", async (t) => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();
  const contract = {
    async paused() { return false; },
    filters: {
      OrderCreated() { return "OrderCreatedFilter"; }
    },
    async queryFilter() { return []; },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair() { return []; }
  };
  const provider = {
    async getBlockNumber() { return 100; }
  };

  const originalDeployBlock = process.env.DEPLOY_BLOCK;

  t.afterEach(() => {
    process.env.DEPLOY_BLOCK = originalDeployBlock;
  });

  // Test invalid values
  const invalidValues = ["12abc", "NaN", "-5", "abc", "12.3", "   "];
  for (const val of invalidValues) {
    process.env.DEPLOY_BLOCK = val;
    await assert.rejects(
      () => strategy.getWorkItems({ now: 1000, provider, contract, logger }),
      (err) => {
        assert(err instanceof Error);
        assert(err.message.includes("Invalid DEPLOY_BLOCK"));
        return true;
      }
    );
  }

  // Test valid values
  const validValues = ["123", "0", " 456 ", ""];
  for (const val of validValues) {
    process.env.DEPLOY_BLOCK = val;
    // Should not throw
    await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  }
});

test("Windmill Strategy - Rolling event scan window tracking", async (t) => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();

  const originalDeployBlock = process.env.DEPLOY_BLOCK;
  process.env.DEPLOY_BLOCK = "100";

  t.afterEach(() => {
    process.env.DEPLOY_BLOCK = originalDeployBlock;
  });

  const queryFilterCalls = [];
  const contract = {
    async paused() { return false; },
    filters: {
      OrderCreated() { return "OrderCreatedFilter"; }
    },
    async queryFilter(filter, start, end) {
      queryFilterCalls.push({ start, end });
      return [];
    },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair() { return []; }
  };

  let currentTip = 500;
  const provider = {
    async getBlockNumber() { return currentTip; }
  };

  // First run: starts from DEPLOY_BLOCK (100) to current tip (500)
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(queryFilterCalls.length, 1);
  assert.deepEqual(queryFilterCalls[0], { start: 100, end: 500 });

  // Second run: tip moves to 550, scan window should be 501 to 550
  currentTip = 550;
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(queryFilterCalls.length, 2);
  assert.deepEqual(queryFilterCalls[1], { start: 501, end: 550 });

  // Third run: tip is still 550, scan window should not query filter since startBlock (551) > currentBlock (550)
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(queryFilterCalls.length, 2); // No new call to queryFilter
});

test("Windmill Strategy - executeWorkItem returns transaction without redundant tx.wait()", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();
  let waitCalled = false;
  let matchOrdersParams = null;

  const mockTx = {
    hash: "0xabcdef1234567890",
    async wait() {
      waitCalled = true;
      return { status: 1 };
    }
  };

  const contract = {
    async matchOrders(buyId, sellId, deadline) {
      matchOrdersParams = { buyId, sellId, deadline };
      return mockTx;
    }
  };

  const item = {
    buy: { id: 101n },
    sell: { id: 202n }
  };

  const result = await strategy.executeWorkItem({ item, contract, logger });

  assert.equal(result, mockTx);
  assert.equal(matchOrdersParams.buyId, 101n);
  assert.equal(matchOrdersParams.sellId, 202n);
  assert.equal(typeof matchOrdersParams.deadline, "number");
});

test("Windmill Strategy - simulates matchOrders before sending the transaction", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();
  const calls = [];
  const mockTx = {
    hash: "0xpreflight-ok",
    async wait() {
      return { status: 1 };
    }
  };

  const matchOrders = async (buyId, sellId, deadline) => {
    calls.push({ type: "send", buyId, sellId, deadline });
    return mockTx;
  };
  matchOrders.staticCall = async (buyId, sellId, deadline) => {
    calls.push({ type: "simulate", buyId, sellId, deadline });
    return "0x";
  };

  const item = {
    buy: { id: 101n },
    sell: { id: 202n }
  };

  const result = await strategy.executeWorkItem({
    item,
    contract: { matchOrders },
    logger
  });

  assert.equal(result, mockTx);
  assert.deepEqual(calls.map((call) => call.type), ["simulate", "send"]);
  assert.equal(calls[0].buyId, 101n);
  assert.equal(calls[0].sellId, 202n);
  assert.equal(calls[0].deadline, calls[1].deadline);
});

test("Windmill Strategy - skips a match when preflight simulation reverts", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();
  let matchOrdersCalled = false;

  const matchOrders = async () => {
    matchOrdersCalled = true;
    return { hash: "0xshould-not-send" };
  };
  matchOrders.staticCall = async () => {
    throw Object.assign(new Error("execution reverted: OrderNotActive"), {
      code: "CALL_EXCEPTION"
    });
  };

  const result = await strategy.executeWorkItem({
    item: { buy: { id: 101n }, sell: { id: 202n } },
    contract: { matchOrders },
    logger
  });

  assert.equal(matchOrdersCalled, false);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /OrderNotActive/);
});

test("Windmill Strategy - propagates non-revert preflight errors", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();
  let matchOrdersCalled = false;
  const networkError = Object.assign(new Error("RPC unavailable"), {
    code: "NETWORK_ERROR"
  });

  const matchOrders = async () => {
    matchOrdersCalled = true;
    return { hash: "0xshould-not-send" };
  };
  matchOrders.staticCall = async () => {
    throw networkError;
  };

  await assert.rejects(
    () => strategy.executeWorkItem({
      item: { buy: { id: 101n }, sell: { id: 202n } },
      contract: { matchOrders },
      logger
    }),
    (error) => error === networkError
  );
  assert.equal(matchOrdersCalled, false);
});

const RAY = 10n ** 27n;
const PAIR_TOKEN0 = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const PAIR_TOKEN1 = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512";

function createPairContract(rows) {
  const orders = new Map();
  const prices = new Map();
  for (const [id, isBuy, remainingIn, price] of rows) {
    orders.set(id, {
      id,
      maker: `0x${id.toString().padStart(40, "0")}`,
      isBuy,
      active: true,
      expiry: 0n,
      tokenIn: isBuy ? PAIR_TOKEN1 : PAIR_TOKEN0,
      tokenOut: isBuy ? PAIR_TOKEN0 : PAIR_TOKEN1,
      remainingIn
    });
    prices.set(id, price);
  }
  const failures = new Map();
  const matchOrders = async () => ({ hash: "0xsent" });
  matchOrders.staticCall = async (buyId, sellId) => {
    const error = failures.get(`${buyId}:${sellId}`);
    if (error) {
      throw error;
    }
  };
  return {
    orders,
    failures,
    contract: {
      async paused() { return false; },
      filters: { OrderCreated() { return "filter"; } },
      async queryFilter() { return []; },
      async getPairSlotCount(t0) { return t0.toLowerCase() === PAIR_TOKEN0 ? BigInt(orders.size) : 0n; },
      async getOrdersByPair(t0) { return t0.toLowerCase() === PAIR_TOKEN0 ? [...orders.keys()] : []; },
      async getOrder(id) { return orders.get(id); },
      async currentPrice(id) { return prices.get(id); },
      matchOrders
    }
  };
}

const exchangeInterface = new ethers.Interface(createWindmillStrategy().abi);

function createRevert(name) {
  return exchangeInterface.makeError(ethers.id(`${name}()`).slice(0, 10), { to: ethers.ZeroAddress, data: "0x" });
}

const pairProvider = { async getBlockNumber() { return 100; } };

async function matchIds(strategy, contract) {
  const matches = await strategy.getWorkItems({ now: 1000, provider: pairProvider, contract, logger: createMockLogger() });
  return { matches, ids: matches.map((m) => [m.buy.id, m.sell.id]) };
}

test("Windmill Strategy - skips pairs whose fill rounds to zero and matches the next orders", async () => {
  const { contract } = createPairContract([
    [1n, true, 1n, 1000n * RAY],
    [2n, true, 100n * 10n ** 18n, RAY],
    [3n, false, 1n, RAY / 10n],
    [4n, false, 50n * 10n ** 18n, (RAY * 9n) / 10n]
  ]);

  const { ids } = await matchIds(createWindmillStrategy(), contract);

  assert.deepEqual(ids, [[2n, 4n]]);

  // The midpoint rounds down like the contract: RAY - 1 for 1 unit pays 0.
  const oddSum = createPairContract([
    [1n, true, 1n, RAY],
    [2n, false, 1n, RAY - 1n]
  ]);
  assert.deepEqual((await matchIds(createWindmillStrategy(), oddSum.contract)).ids, []);
});

test("Windmill Strategy - keeps a small fill that still pays at least one unit", async () => {
  const exact = createPairContract([
    [1n, true, 1n, RAY],
    [2n, false, 1n, RAY]
  ]);
  assert.deepEqual((await matchIds(createWindmillStrategy(), exact.contract)).ids, [[1n, 2n]]);

  // 1 unit at the sell price of 0.5 rounds to zero, but the midpoint price of 1.25 pays 1.
  const midpoint = createPairContract([
    [1n, true, 100n * 10n ** 18n, 2n * RAY],
    [2n, false, 1n, RAY / 2n]
  ]);
  assert.deepEqual((await matchIds(createWindmillStrategy(), midpoint.contract)).ids, [[1n, 2n]]);
});

test("Windmill Strategy - a pair that fails preflight is not chosen again, so the buy moves to its next sell", async () => {
  const { contract, failures } = createPairContract([
    [1n, true, 100n * 10n ** 18n, RAY],
    [2n, false, 10n * 10n ** 18n, (RAY * 7n) / 10n],
    [3n, false, 10n * 10n ** 18n, (RAY * 8n) / 10n],
    [4n, false, 10n * 10n ** 18n, (RAY * 9n) / 10n]
  ]);
  failures.set("1:2", createRevert("TransferFailed"));
  failures.set("1:3", createRevert("TransferFailed"));
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();

  let cycle = await matchIds(strategy, contract);
  assert.deepEqual(cycle.ids, [[1n, 2n]]);
  const result = await strategy.executeWorkItem({ item: cycle.matches[0], contract, logger });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "TransferFailed()");

  cycle = await matchIds(strategy, contract);
  assert.deepEqual(cycle.ids, [[1n, 3n]]);
  await strategy.executeWorkItem({ item: cycle.matches[0], contract, logger });

  cycle = await matchIds(strategy, contract);
  assert.deepEqual(cycle.ids, [[1n, 4n]]);
});

test("Windmill Strategy - reports the decoded reason for string reverts and panics", async () => {
  const { contract, failures } = createPairContract([
    [1n, true, 100n * 10n ** 18n, RAY],
    [2n, false, 10n * 10n ** 18n, (RAY * 8n) / 10n]
  ]);
  const strategy = createWindmillStrategy();
  const tx = { to: ethers.ZeroAddress, data: "0x" };
  const cases = [
    [exchangeInterface.encodeErrorResult("Error", ["MathUtils: mulDiv overflow"]), "MathUtils: mulDiv overflow"],
    ["0x4e487b71" + ethers.toBeHex(17, 32).slice(2), "Panic due to OVERFLOW(17)"]
  ];
  for (const [data, reason] of cases) {
    failures.set("1:2", exchangeInterface.makeError(data, tx));
    const result = await strategy.executeWorkItem({
      item: { buy: { id: 1n, remainingIn: 1n }, sell: { id: 2n, remainingIn: 1n } },
      contract,
      logger: createMockLogger()
    });
    assert.equal(result.reason, reason);
  }
});

test("Windmill Strategy - tries a failed pair again after an order changes or five minutes pass", async (t) => {
  let clock = 0;
  t.mock.method(Date, "now", () => clock);
  const { contract, failures, orders } = createPairContract([
    [1n, true, 100n * 10n ** 18n, RAY],
    [2n, false, 10n * 10n ** 18n, (RAY * 8n) / 10n],
    [3n, false, 10n * 10n ** 18n, (RAY * 9n) / 10n]
  ]);
  failures.set("1:2", createRevert("TransferFailed"));
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();
  const failFirstPair = async () => {
    const cycle = await matchIds(strategy, contract);
    assert.deepEqual(cycle.ids, [[1n, 2n]]);
    await strategy.executeWorkItem({ item: cycle.matches[0], contract, logger });
  };

  await failFirstPair();
  clock = 5 * 60 * 1000 - 1;
  assert.deepEqual((await matchIds(strategy, contract)).ids, [[1n, 3n]]);
  clock = 5 * 60 * 1000;
  await failFirstPair();

  orders.set(1n, { ...orders.get(1n), remainingIn: 60n * 10n ** 18n });
  await failFirstPair();

  orders.set(2n, { ...orders.get(2n), remainingIn: 5n * 10n ** 18n });
  await failFirstPair();
  assert.deepEqual((await matchIds(strategy, contract)).ids, [[1n, 3n]]);
});

test("Windmill Strategy - does not remember RPC failures or reverts that depend on prices or time", async () => {
  const { contract, failures } = createPairContract([
    [1n, true, 100n * 10n ** 18n, RAY],
    [2n, false, 10n * 10n ** 18n, (RAY * 8n) / 10n],
    [3n, false, 10n * 10n ** 18n, (RAY * 9n) / 10n]
  ]);
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();

  for (const error of [
    Object.assign(new Error("missing revert data"), { code: "CALL_EXCEPTION", data: null }),
    createRevert("OrdersNotMatchable"),
    createRevert("ZeroAmount"),
    createRevert("ZeroSettlementPrice"),
    createRevert("KeeperDeadlineExpired"),
    createRevert("ExchangePaused"),
    createRevert("InsufficientGasForPayout")
  ]) {
    failures.set("1:2", error);
    const cycle = await matchIds(strategy, contract);
    assert.deepEqual(cycle.ids, [[1n, 2n]]);
    const result = await strategy.executeWorkItem({ item: cycle.matches[0], contract, logger });
    assert.equal(result.skipped, true);
  }
  assert.deepEqual((await matchIds(strategy, contract)).ids, [[1n, 2n]]);
});

test("Windmill Strategy - ABI decodes the exchange's custom errors", () => {
  const iface = new ethers.Interface(createWindmillStrategy().abi);
  for (const name of ["ZeroAmount", "OrdersNotMatchable", "OrderInactive", "OrderNotFound", "TransferFailed", "KeeperDeadlineExpired", "InsufficientGasForPayout"]) {
    const data = ethers.id(`${name}()`).slice(0, 10);
    assert.equal(iface.parseError(data)?.name, name);
  }
});

test("Windmill Strategy - tracks pending settlements and skips them in getWorkItems", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();
  let resolveWait;
  const waitPromise = new Promise((resolve) => {
    resolveWait = resolve;
  });

  const mockTx = {
    hash: "0xpending123",
    wait() {
      return waitPromise;
    }
  };

  const getOrderCalls = [];
  const contract = {
    async paused() { return false; },
    filters: {
      OrderCreated() { return "filter"; }
    },
    async queryFilter() { return []; },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair() { return [101n, 102n]; },
    async getOrder(id) {
      getOrderCalls.push(id);
      return { id, active: true, expiry: 0n };
    },
    async matchOrders() {
      return mockTx;
    }
  };
  const provider = {
    async getBlockNumber() { return 100; }
  };

  // Submit match for order 101
  await strategy.executeWorkItem({
    item: { buy: { id: 101n }, sell: { id: 202n } },
    contract,
    logger
  });

  // Next cycle: 101n is still pending settlement, so getOrder should NOT be called for 101n
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(getOrderCalls.includes(101n), false, "Pending order 101n should be skipped in getWorkItems");
  assert.equal(getOrderCalls.includes(102n), true, "Non-pending order 102n should be processed");

  // When transaction finishes mining:
  resolveWait({ status: 1 });
  await new Promise((resolve) => setTimeout(resolve, 10)); // flush microtasks

  // Order 101n should no longer be pending
  getOrderCalls.length = 0;
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(getOrderCalls.includes(101n), true, "Order 101n should be fetched again after terminal settlement state");
});

test("Windmill Strategy - retains pending reservations on nonterminal receipt errors until terminal state", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();

  let receiptFound = false;
  const mockTx = {
    hash: "0xhash789",
    async wait() {
      // Simulate nonterminal transient RPC error (without err.receipt)
      throw new Error("RPC temporary timeout");
    }
  };

  const provider = {
    async getBlockNumber() { return 100; },
    async getTransactionReceipt(hash) {
      if (hash === "0xhash789" && receiptFound) {
        return { status: 1, blockNumber: 101 };
      }
      return null;
    }
  };

  const getOrderCalls = [];
  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() { return []; },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair() { return [201n]; },
    async getOrder(id) {
      getOrderCalls.push(id);
      return { id, active: true, expiry: 0n };
    },
    async matchOrders() {
      return mockTx;
    }
  };

  await strategy.executeWorkItem({
    item: { buy: { id: 201n }, sell: { id: 202n } },
    contract,
    logger,
    provider,
    pollIntervalMs: 20,
    maxAttempts: 5
  });

  // Next cycle immediately after nonterminal error:
  // Reservation should NOT be dropped by a premature finally
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(getOrderCalls.includes(201n), false, "Reservation must be retained after nonterminal error");

  // Terminal receipt becomes available
  receiptFound = true;
  await new Promise((resolve) => setTimeout(resolve, 60));

  // Order reservation should be cleared once terminal receipt is confirmed
  getOrderCalls.length = 0;
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(getOrderCalls.includes(201n), true, "Reservation should be cleared once terminal state is verified");
});

test("Windmill Strategy - stops background settlement monitor cleanly when strategy.stop() is called", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();

  const mockTx = {
    hash: "0xunmined",
    wait() {
      return new Promise(() => {}); // Unmined, never resolves
    }
  };

  const provider = {
    async getBlockNumber() { return 100; },
    async getTransactionReceipt() { return null; }
  };

  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() { return []; },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair() { return [301n]; },
    async getOrder(id) { return { id, active: true, expiry: 0n }; },
    async matchOrders() { return mockTx; }
  };

  await strategy.executeWorkItem({
    item: { buy: { id: 301n }, sell: { id: 302n } },
    contract,
    logger,
    provider,
    pollIntervalMs: 50,
    maxAttempts: 100
  });

  // Call strategy.stop() to simulate shutdown
  strategy.stop();

  // Give short tick to ensure loop terminates cleanly
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Verify reservation is retained during shutdown
  const getOrderCalls = [];
  contract.getOrder = async (id) => {
    getOrderCalls.push(id);
    return { id, active: true, expiry: 0n };
  };

  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(getOrderCalls.includes(301n), false, "Reservation must remain retained on shutdown");
});

test("Windmill Strategy - passes pollIntervalMs as timeout to tx.wait and handles timeout error cleanly", async () => {
  const strategy = createWindmillStrategy();
  const debugLogs = [];
  const logger = {
    ...createMockLogger(),
    debug(msg) {
      debugLogs.push(msg);
    }
  };
  let waitCount = 0;
  let waitConfirms = null;
  let waitTimeout = null;

  const mockTx = {
    hash: "0xtimeout123",
    async wait(confirms, timeout) {
      waitCount += 1;
      waitConfirms = confirms;
      waitTimeout = timeout;
      const err = new Error("wait for transaction timeout");
      err.code = "TIMEOUT";
      throw err;
    }
  };

  const provider = {
    async getBlockNumber() { return 100; },
    async getTransactionReceipt() { return null; }
  };

  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() { return []; },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair() { return [401n]; },
    async getOrder(id) { return { id, active: true, expiry: 0n }; },
    async matchOrders() { return mockTx; }
  };

  await strategy.executeWorkItem({
    item: { buy: { id: 401n }, sell: { id: 402n } },
    contract,
    logger,
    provider,
    pollIntervalMs: 25,
    maxAttempts: 2
  });

  // Wait until maxAttempts (2 calls to wait) finish or deadline expires
  const deadline = Date.now() + 1000;
  while (waitCount < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  // Allow remaining tick for cleanup
  await new Promise((resolve) => setTimeout(resolve, 35));

  assert.equal(waitConfirms, 1, "Should pass 1 confirmation to tx.wait");
  assert.equal(waitTimeout, 25, "Should pass pollIntervalMs as wait timeout to tx.wait");
  assert.equal(waitCount, 2, "Should attempt polling 2 times");

  // Assert that TIMEOUT was handled cleanly and did not log transient error messages
  const hasTransientErrorLog = debugLogs.some(
    (msg) => typeof msg === "string" && msg.includes("Transient error polling receipt")
  );
  assert.equal(
    hasTransientErrorLog,
    false,
    "TIMEOUT error should be handled cleanly without logging transient error debug messages"
  );
});

test("Windmill Strategy - keeps paging past short and empty pages", async (t) => {
  const strategy = createWindmillStrategy();
  t.after(() => strategy.stop());
  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  const provider = { async getBlockNumber() { return 100; } };
  const pages = { 0: [1n], 500: [], 1000: [1001n] };
  const fetched = new Set();
  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() { return []; },
    async getPairSlotCount() { return 1001n; },
    async getOrdersByPair(_a, _b, cursor) { return pages[cursor] ?? []; },
    async getOrder(id) {
      fetched.add(id);
      return { id, active: false, expiry: 0n };
    }
  };

  await strategy.getWorkItems({ now: 1000, provider, contract, logger });

  assert.deepEqual([...fetched], [1n, 1001n]);
});

test("Windmill Strategy - fails the cycle when getPairSlotCount() cannot be read", async (t) => {
  const strategy = createWindmillStrategy();
  t.after(() => strategy.stop());
  const provider = { async getBlockNumber() { return 100; } };
  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() { return []; },
    async getPairSlotCount() { throw new Error("rpc down"); },
    async getOrdersByPair() { return []; }
  };

  await assert.rejects(
    () => strategy.getWorkItems({ now: 1000, provider, contract, logger: createMockLogger() }),
    /rpc down/
  );
});

test("Windmill Strategy - returns empty array and skips scanning when exchange is paused", async () => {
  const strategy = createWindmillStrategy();
  const warnLogs = [];
  const logger = {
    ...createMockLogger(),
    warn(msg) {
      warnLogs.push(msg);
    }
  };

  let blockNumberCalled = false;
  let queryFilterCalled = false;
  let getPairSlotCountCalled = false;
  let getOrdersByPairCalled = false;

  const provider = {
    async getBlockNumber() {
      blockNumberCalled = true;
      return 100;
    }
  };

  const contract = {
    async paused() { return true; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() {
      queryFilterCalled = true;
      return [];
    },
    async getPairSlotCount() {
      getPairSlotCountCalled = true;
      return 500n;
    },
    async getOrdersByPair() {
      getOrdersByPairCalled = true;
      return [];
    }
  };

  const items = await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.deepEqual(items, []);
  assert.equal(blockNumberCalled, false);
  assert.equal(queryFilterCalled, false);
  assert.equal(getPairSlotCountCalled, false);
  assert.equal(getOrdersByPairCalled, false);
  assert(warnLogs.some((msg) => msg.includes("Exchange is paused")));
});

test("Windmill Strategy - discovers new pairs from OrderCreated events and matches eligible orders", async (t) => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();

  const originalDeployBlock = process.env.DEPLOY_BLOCK;
  process.env.DEPLOY_BLOCK = "100";
  t.after(() => {
    if (originalDeployBlock === undefined) {
      delete process.env.DEPLOY_BLOCK;
    } else {
      process.env.DEPLOY_BLOCK = originalDeployBlock;
    }
  });

  const tokenA = "0x1111111111111111111111111111111111111111";
  const tokenB = "0x2222222222222222222222222222222222222222";

  const orders = new Map([
    [1n, {
      id: 1n,
      maker: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      isBuy: true,
      active: true,
      tokenIn: tokenB,
      tokenOut: tokenA,
      amountIn: MOCK_AMOUNT,
      remainingIn: MOCK_AMOUNT,
      startPrice: 110n,
      slope: 0n,
      minPrice: 90n,
      maxPrice: 120n,
      createdAt: 500n,
      expiry: 0n
    }],
    [2n, {
      id: 2n,
      maker: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      isBuy: false,
      active: true,
      tokenIn: tokenA,
      tokenOut: tokenB,
      amountIn: MOCK_AMOUNT,
      remainingIn: MOCK_AMOUNT,
      startPrice: 100n,
      slope: 0n,
      minPrice: 90n,
      maxPrice: 120n,
      createdAt: 500n,
      expiry: 2000n
    }]
  ]);

  const prices = new Map([
    [1n, 110n],
    [2n, 100n]
  ]);

  const provider = {
    async getBlockNumber() { return 120; }
  };

  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() {
      return [{ args: { tokenIn: tokenB, tokenOut: tokenA } }];
    },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair(t0, t1) {
      if (t0.toLowerCase() === tokenA && t1.toLowerCase() === tokenB) {
        return [1n, 2n];
      }
      return [];
    },
    async getOrder(id) {
      return orders.get(id);
    },
    async currentPrice(id) {
      return prices.get(id);
    }
  };

  const matches = await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].buy.id, 1n);
  assert.equal(matches[0].sell.id, 2n);
  assert.equal(strategy.describeWorkItem(matches[0]), "buyId=1, sellId=2");
});

test("Windmill Strategy - filters out inactive and expired orders", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();

  const targetToken0 = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
  const targetToken1 = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512";
  const priceCalls = [];

  const orders = new Map([
    [10n, { id: 10n, active: false, expiry: 0n, isBuy: true, tokenIn: targetToken1, tokenOut: targetToken0 }],
    [11n, { id: 11n, active: true, expiry: 999n, isBuy: true, tokenIn: targetToken1, tokenOut: targetToken0 }],
    [12n, { id: 12n, active: true, expiry: 1000n, isBuy: true, tokenIn: targetToken1, tokenOut: targetToken0 }]
  ]);

  const provider = {
    async getBlockNumber() { return 100; }
  };

  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() { return []; },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair(t0) {
      return t0.toLowerCase() === targetToken0 ? [10n, 11n, 12n] : [];
    },
    async getOrder(id) {
      return orders.get(id);
    },
    async currentPrice(id) {
      priceCalls.push(id);
      return 100n;
    }
  };

  const matches = await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.deepEqual(matches, []);
  assert.deepEqual(priceCalls, [12n]);
});

test("Windmill Strategy - sorts buys descending and sells ascending by price and matches multiple pairs without duplicate orders", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();

  const token0 = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
  const token1 = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512";

  const orders = new Map([
    [1n, { id: 1n, maker: "0x1", isBuy: true, active: true, expiry: 0n, remainingIn: MOCK_AMOUNT, tokenIn: token1, tokenOut: token0 }],
    [2n, { id: 2n, maker: "0x2", isBuy: true, active: true, expiry: 0n, remainingIn: MOCK_AMOUNT, tokenIn: token1, tokenOut: token0 }],
    [3n, { id: 3n, maker: "0x3", isBuy: true, active: true, expiry: 0n, remainingIn: MOCK_AMOUNT, tokenIn: token1, tokenOut: token0 }],
    [4n, { id: 4n, maker: "0x4", isBuy: false, active: true, expiry: 0n, remainingIn: MOCK_AMOUNT, tokenIn: token0, tokenOut: token1 }],
    [5n, { id: 5n, maker: "0x5", isBuy: false, active: true, expiry: 0n, remainingIn: MOCK_AMOUNT, tokenIn: token0, tokenOut: token1 }],
    [6n, { id: 6n, maker: "0x6", isBuy: false, active: true, expiry: 0n, remainingIn: MOCK_AMOUNT, tokenIn: token0, tokenOut: token1 }]
  ]);

  const prices = new Map([
    [1n, 108n],
    [2n, 130n],
    [3n, 115n],
    [4n, 120n],
    [5n, 95n],
    [6n, 105n]
  ]);

  const provider = {
    async getBlockNumber() { return 100; }
  };

  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() { return []; },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair(t0) {
      return t0.toLowerCase() === token0 ? [1n, 2n, 3n, 4n, 5n, 6n] : [];
    },
    async getOrder(id) {
      return orders.get(id);
    },
    async currentPrice(id) {
      return prices.get(id);
    }
  };

  const matches = await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(matches.length, 2);
  assert.deepEqual(
    matches.map((m) => [m.buy.id, m.sell.id]),
    [
      [2n, 5n],
      [3n, 6n]
    ]
  );

  const matchedBuyIds = matches.map((m) => m.buy.id);
  const matchedSellIds = matches.map((m) => m.sell.id);
  assert.equal(new Set(matchedBuyIds).size, matchedBuyIds.length, "Each buy order should match at most once");
  assert.equal(new Set(matchedSellIds).size, matchedSellIds.length, "Each sell order should match at most once");
});

test("Windmill Strategy - prevents self-matching and mismatched token directions", async () => {
  const strategy = createWindmillStrategy();
  const infoLogs = [];
  const logger = {
    ...createMockLogger(),
    info(msg) {
      infoLogs.push(msg);
    }
  };

  const token0 = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
  const token1 = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512";

  const orders = new Map([
    // Self-match pair (same maker, different casing)
    [10n, { id: 10n, maker: "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa", isBuy: true, active: true, expiry: 0n, tokenIn: token1, tokenOut: token0 }],
    [11n, { id: 11n, maker: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", isBuy: false, active: true, expiry: 0n, tokenIn: token0, tokenOut: token1 }],
    // Mismatched token direction (sell has same tokenIn/tokenOut as buy)
    [12n, { id: 12n, maker: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", isBuy: false, active: true, expiry: 0n, tokenIn: token1, tokenOut: token0 }]
  ]);

  const prices = new Map([
    [10n, 120n],
    [11n, 100n],
    [12n, 90n]
  ]);

  const provider = {
    async getBlockNumber() { return 100; }
  };

  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() { return []; },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair(t0) {
      return t0.toLowerCase() === token0 ? [10n, 11n, 12n] : [];
    },
    async getOrder(id) {
      return orders.get(id);
    },
    async currentPrice(id) {
      return prices.get(id);
    }
  };

  const matches = await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.deepEqual(matches, []);
  assert(infoLogs.some((msg) => msg.includes("SelfMatch prevented")));
});

test("Windmill Strategy - paginates getOrdersByPair when slotCount exceeds limit", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();

  const token0 = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
  const cursors = [];
  const fetchedOrderIds = [];

  const firstPage = Array.from({ length: 500 }, (_, i) => BigInt(i + 1));

  const provider = {
    async getBlockNumber() { return 100; }
  };

  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() { return []; },
    async getPairSlotCount(t0) {
      return t0.toLowerCase() === token0 ? 501n : 0n;
    },
    async getOrdersByPair(t0, _t1, cursor, limit) {
      if (t0.toLowerCase() !== token0) return [];
      cursors.push({ cursor, limit });
      return cursor === 0 ? firstPage : [501n];
    },
    async getOrder(id) {
      fetchedOrderIds.push(id);
      return { id, active: false, expiry: 0n };
    }
  };

  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.deepEqual(cursors, [
    { cursor: 0, limit: 500 },
    { cursor: 500, limit: 500 }
  ]);
  assert.deepEqual(
    [...fetchedOrderIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    Array.from({ length: 501 }, (_, i) => BigInt(i + 1))
  );
});

test("Windmill Strategy - handles RPC errors gracefully during scan, fetch, price, and pair processing", async () => {
  const strategy = createWindmillStrategy();
  const warnLogs = [];
  const errorLogs = [];
  const logger = {
    ...createMockLogger(),
    warn(msg) {
      warnLogs.push(msg);
    },
    error(msg) {
      errorLogs.push(msg);
    }
  };

  const token0A = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
  const token0B = "0x0165878a594ca255338adfa4d48449f69242eb8f";
  const token1B = "0xa513e6e4b8f2a923d98304ec87f64353c4d5c853";

  const provider = {
    async getBlockNumber() {
      throw new Error("RPC block lookup failed");
    }
  };

  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() { return []; },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair(t0) {
      if (t0.toLowerCase() === token0A) {
        throw new Error("pair RPC error");
      }
      if (t0.toLowerCase() === token0B) {
        return [1n, 2n, 3n, 4n];
      }
      return [];
    },
    async getOrder(id) {
      if (id === 1n) {
        throw new Error("getOrder failed");
      }
      if (id === 2n) {
        return { id: 2n, maker: "0x1", isBuy: true, active: true, expiry: 0n, remainingIn: MOCK_AMOUNT, tokenIn: token1B, tokenOut: token0B };
      }
      if (id === 3n) {
        return { id: 3n, maker: "0x2", isBuy: true, active: true, expiry: 0n, remainingIn: MOCK_AMOUNT, tokenIn: token1B, tokenOut: token0B };
      }
      return { id: 4n, maker: "0x3", isBuy: false, active: true, expiry: 0n, remainingIn: MOCK_AMOUNT, tokenIn: token0B, tokenOut: token1B };
    },
    async currentPrice(id) {
      if (id === 2n) {
        throw new Error("currentPrice failed");
      }
      return id === 3n ? 110n : 100n;
    }
  };

  const matches = await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].buy.id, 3n);
  assert.equal(matches[0].sell.id, 4n);
  assert(warnLogs.some((msg) => msg.includes("Event scanning warning")));
  assert(errorLogs.some((msg) => msg.includes("Error processing pair")));
  assert(errorLogs.some((msg) => msg.includes("Failed to fetch current price for order 2")));
});

test("Windmill Strategy - clears pending reservation when match tx reverts on-chain", async (t) => {
  const strategy = createWindmillStrategy();
  t.after(() => strategy.stop());

  let resolveRevertedLog;
  const revertedLogged = new Promise((resolve) => {
    resolveRevertedLog = resolve;
  });
  const logger = {
    ...createMockLogger(),
    debug(msg) {
      if (typeof msg === "string" && msg.includes("reverted on-chain")) {
        resolveRevertedLog();
      }
    }
  };

  let resolveWaitStarted;
  const waitStarted = new Promise((resolve) => {
    resolveWaitStarted = resolve;
  });
  let rejectWait;
  let waitCalls = 0;

  const mockTx = {
    hash: "0xrevert123",
    wait() {
      waitCalls += 1;
      resolveWaitStarted();
      return new Promise((_, reject) => {
        rejectWait = reject;
      });
    }
  };

  const provider = {
    async getBlockNumber() { return 100; },
    async getTransactionReceipt() { return null; }
  };

  const getOrderCalls = [];
  const contract = {
    async paused() { return false; },
    filters: { OrderCreated() { return "filter"; } },
    async queryFilter() { return []; },
    async getPairSlotCount() { return 500n; },
    async getOrdersByPair() { return [601n, 602n]; },
    async getOrder(id) {
      getOrderCalls.push(id);
      return { id, active: false, expiry: 0n };
    },
    async matchOrders() { return mockTx; }
  };

  await strategy.executeWorkItem({
    item: { buy: { id: 601n }, sell: { id: 602n } },
    contract,
    logger,
    provider,
    pollIntervalMs: 5000,
    maxAttempts: 5
  });

  await waitStarted;

  // While tx.wait() is still pending, both buy and sell reservations must be held
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(getOrderCalls.includes(601n), false, "Buy order 601n should remain reserved while pending");
  assert.equal(getOrderCalls.includes(602n), false, "Sell order 602n should remain reserved while pending");

  // Reject tx.wait() with a terminal on-chain revert receipt
  const revertErr = new Error("transaction execution reverted");
  revertErr.receipt = { status: 0, blockNumber: 123 };
  rejectWait(revertErr);

  await revertedLogged;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(waitCalls, 1, "Revert receipt should stop polling immediately without retry exhaustion");
  getOrderCalls.length = 0;
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(getOrderCalls.includes(601n), true, "Buy reservation should be cleared after on-chain revert receipt");
  assert.equal(getOrderCalls.includes(602n), true, "Sell reservation should be cleared after on-chain revert receipt");
});
