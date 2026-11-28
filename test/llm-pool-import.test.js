import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { newDb } from "pg-mem";

import { PostgresStore } from "../dist/db/postgres.js";
import { importLegacyLlmPool } from "../dist/ledger/llm-pool.js";
import { makeTempDir } from "./helpers.js";

async function makePgStore() {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const store = new PostgresStore(new Pool());
  await store.init();
  return store;
}

function writePoolFiles(root) {
  const ledger = path.join(root, ".artemis", "ledger");
  fs.mkdirSync(ledger, { recursive: true });
  const poolFile = path.join(root, "llm-pool.json");
  const usageFile = path.join(root, "llm-usage.jsonl");
  fs.writeFileSync(
    poolFile,
    JSON.stringify({
      v: 1,
      state: {
        poolTokens: [
          {
            id: "token-legacy",
            name: "legacy-pool",
            provider: "deepseek",
            baseUrl: "https://api.deepseek.com",
            apiKey: "sk-pool-secret",
            keyEnv: null,
            modelAllowlist: ["deepseek-flash"],
            status: "active",
            priority: 1,
            budgetPeriod: "monthly",
            budgetLimitMicros: 1000000,
            budgetLimitTokens: 2000000,
            currency: "CNY",
            maxConcurrency: 4,
            supportsStreamUsage: true,
            lastValidatedAt: "2026-10-01T00:00:00.000Z",
            lastError: null,
            createdBy: "panel",
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z"
          }
        ],
        poolPrices: [
          {
            id: "price-legacy",
            version: 1,
            provider: "deepseek",
            model: "deepseek-flash",
            currency: "CNY",
            fxRateToBase: 1,
            inputMicrosPerMtok: 1000000,
            outputMicrosPerMtok: 2000000,
            cacheReadMicrosPerMtok: 100000,
            cacheWriteMicrosPerMtok: null,
            effectiveFrom: "2026-10-01T00:00:00.000Z",
            effectiveTo: null,
            createdBy: "panel",
            note: null,
            createdAt: "2026-10-01T00:00:00.000Z"
          }
        ],
        poolCounters: [
          {
            poolTokenId: "token-legacy",
            periodKey: "2026-10",
            usedTokens: 500,
            usedMicros: 700,
            reservedTokens: 100,
            reservedMicros: 50,
            activeReservations: 1,
            updatedAt: "2026-10-01T00:00:00.000Z"
          }
        ],
        poolReservations: [
          {
            id: "reservation-active",
            poolTokenId: "token-legacy",
            periodKey: "2026-10",
            projectId: null,
            projectRoot: root,
            provider: "deepseek",
            model: "deepseek-flash",
            source: "local_chat",
            estimatedPromptTokens: 100,
            estimatedOutputTokens: 100,
            estimatedTokens: 200,
            reservedMicros: 50,
            status: "active",
            createdAt: "2026-10-01T00:00:00.000Z",
            expiresAt: "2030-01-01T00:00:00.000Z",
            settledAt: null,
            hostId: null,
            sessionId: null,
            taskId: null,
            traceId: null,
            requestId: null
          },
          {
            id: "reservation-settled",
            poolTokenId: "token-legacy",
            periodKey: "2026-10",
            projectId: null,
            projectRoot: root,
            provider: "deepseek",
            model: "deepseek-flash",
            source: "local_chat",
            estimatedPromptTokens: 100,
            estimatedOutputTokens: 100,
            estimatedTokens: 200,
            reservedMicros: 50,
            status: "settled",
            createdAt: "2026-10-01T00:00:00.000Z",
            expiresAt: "2026-10-01T00:10:00.000Z",
            settledAt: "2026-10-01T00:01:00.000Z",
            hostId: null,
            sessionId: null,
            taskId: null,
            traceId: null,
            requestId: null
          }
        ]
      }
    })
  );
  fs.writeFileSync(
    usageFile,
    `${JSON.stringify({
      id: "usage-legacy",
      at: "2026-10-01T00:02:00.000Z",
      projectId: null,
      projectRoot: root,
      hostId: null,
      sessionId: null,
      taskId: null,
      traceId: null,
      poolTokenId: "token-legacy",
      provider: "deepseek",
      model: "deepseek-flash",
      baseInputTokens: 100,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 50,
      totalTokens: 150,
      usageSource: "provider",
      estimatedTokens: null,
      reservedMicros: null,
      reservationId: "reservation-settled",
      settledAt: "2026-10-01T00:02:00.000Z",
      costMicros: 700,
      currency: "CNY",
      costMicrosBase: 700,
      baseCurrency: "CNY",
      fxRateToBase: 1,
      priceBookId: "price-legacy",
      priceVersion: 1,
      source: "local_chat",
      requestId: null,
      status: "ok",
      errorClass: null
    })}\n`
  );
  return { poolFile, usageFile };
}

test("LLM pool 本地文件幂等回流中心 PG（跳过活跃租约预留）", async () => {
  const root = makeTempDir("aos-llm-pool-");
  const { poolFile, usageFile } = writePoolFiles(root);
  const store = await makePgStore();
  try {
    await store.upsertProject({ rootPath: root, name: "demo" });
    const env = {
      AOS_LLM_POOL_FILE: poolFile,
      AOS_LLM_USAGE_FILE: usageFile
    };
    const first = await importLegacyLlmPool(store, root, { env, dryRun: false });
    assert.deepEqual(first.tokens, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.prices, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.counters, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.usage, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.reservations, { found: 2, existing: 0, inserted: 1 });

    const tokens = await store.listLlmPoolTokens();
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0].id, "token-legacy");
    assert.equal(tokens[0].apiKey, "sk-pool-secret");

    const prices = await store.listLlmPrices();
    assert.equal(prices.length, 1);
    assert.equal(prices[0].id, "price-legacy");

    const usage = await store.listLlmUsageEvents({ limit: 10 });
    assert.equal(usage.length, 1);
    assert.equal(usage[0].id, "usage-legacy");
    assert.equal(usage[0].projectId, (await store.getProjectByPath(root))?.id ?? null);

    const snapshot = await store.getLlmBudgetSnapshot("token-legacy", "2026-10-15T00:00:00.000Z");
    assert.equal(snapshot?.usedTokens, 500);
    assert.equal(snapshot?.reservedTokens, 0, "本地活跃预留不写入，避免新库预算被幽灵租约占用");
    assert.equal(snapshot?.activeReservations, 0);

    const second = await importLegacyLlmPool(store, root, { env, dryRun: false });
    assert.deepEqual(second.tokens, { found: 1, existing: 1, inserted: 0 });
    assert.deepEqual(second.prices, { found: 1, existing: 1, inserted: 0 });
    assert.deepEqual(second.usage, { found: 1, existing: 1, inserted: 0 });
  } finally {
    await store.close();
  }
});

test("LLM pool 回流：文件缺失时静默跳过", async () => {
  const root = makeTempDir("aos-llm-pool-missing-");
  const store = await makePgStore();
  try {
    const result = await importLegacyLlmPool(store, root, {
      env: {
        AOS_LLM_POOL_FILE: path.join(root, "missing-pool.json"),
        AOS_LLM_USAGE_FILE: path.join(root, "missing-usage.jsonl")
      }
    });
    assert.equal(result.tokens.found, 0);
    assert.equal(result.usage.found, 0);
    assert.deepEqual(result.warnings, []);
  } finally {
    await store.close();
  }
});

test("LLM pool 回流默认 dry-run：只统计不写库", async () => {
  const root = makeTempDir("aos-llm-pool-dry-");
  const { poolFile, usageFile } = writePoolFiles(root);
  const store = await makePgStore();
  try {
    const result = await importLegacyLlmPool(store, root, {
      env: { AOS_LLM_POOL_FILE: poolFile, AOS_LLM_USAGE_FILE: usageFile }
    });
    assert.equal(result.ok, true);
    assert.equal(result.tokens.found, 1);
    assert.equal(result.tokens.inserted, 0);
    assert.equal(result.usage.found, 1);
    assert.equal(result.usage.inserted, 0);
    assert.equal((await store.listLlmPoolTokens()).length, 0);
  } finally {
    await store.close();
  }
});

test("LLM pool 回流：同名 token / 同键价格复用 PG 既有 id，引用不悬空", async () => {
  const root = makeTempDir("aos-llm-pool-conflict-");
  const { poolFile, usageFile } = writePoolFiles(root);
  const store = await makePgStore();
  try {
    const existingToken = await store.upsertLlmPoolToken({
      id: "token-pg-existing",
      name: "legacy-pool",
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      apiKey: "sk-pg"
    });
    const existingPrice = await store.upsertLlmPrice({
      id: "price-pg-existing",
      provider: "deepseek",
      model: "deepseek-flash",
      currency: "CNY",
      inputMicrosPerMtok: 1000000,
      outputMicrosPerMtok: 2000000,
      effectiveFrom: "2026-10-01T00:00:00.000Z"
    });

    const result = await importLegacyLlmPool(store, root, {
      env: { AOS_LLM_POOL_FILE: poolFile, AOS_LLM_USAGE_FILE: usageFile },
      dryRun: false
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.tokens, { found: 1, existing: 1, inserted: 0 });
    assert.deepEqual(result.prices, { found: 1, existing: 1, inserted: 0 });

    const usage = await store.listLlmUsageEvents({ limit: 10 });
    assert.equal(usage.length, 1);
    assert.equal(usage[0].poolTokenId, existingToken.id, "用量引用改绑到 PG 既有 token");
    assert.equal(usage[0].priceBookId, existingPrice.id, "用量引用改绑到 PG 既有价格");

    const snapshot = await store.getLlmBudgetSnapshot(existingToken.id, "2026-10-15T00:00:00.000Z");
    assert.equal(snapshot?.usedTokens, 500, "计数器写到既有 token 名下");
  } finally {
    await store.close();
  }
});
