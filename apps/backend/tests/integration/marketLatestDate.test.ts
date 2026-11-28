/**
 * marketLatestDate.test.ts — `/api/market/latest-date` 端点写窗口语义
 *
 * 验证：
 *   1. 正常（非写窗口）：返回 `ok({ date, quoteWriting: false })`
 *   2. 写窗口下 `resolveLatestQuoteDate` 返回 null：返回 `ok({ date: null, quoteWriting: true })`（**不 502**）
 *   3. 写窗口下 `resolveLatestQuoteDate` 抛错：同样返回 `ok({ date: null, quoteWriting: true })`（**不 502**）
 *   4. 非写窗口下 `resolveLatestQuoteDate` 抛错：返回 502 DB_UNAVAILABLE
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ── SQLite 隔离（与 integration/_helpers.ts 同款范式）──
const TMP_DIR = mkdtempSync(path.join(os.tmpdir(), 'invest-mlatestd-'));
process.env.SQLITE_DB_PATH = path.join(TMP_DIR, 'test.db');

// ── mock marketData ──
const { resolveLatestQuoteDateMock } = vi.hoisted(() => ({
  resolveLatestQuoteDateMock: vi.fn<(ref?: string) => Promise<string | null>>(),
}));

vi.mock('../../src/services/marketData.js', () => ({
  getLatestMarketSnapshot: vi.fn().mockResolvedValue([]),
  resolveLatestQuoteDate: resolveLatestQuoteDateMock,
}));

// ── mock duckdb（isDuckDBWriting）──
const { isDuckDBWritingMock } = vi.hoisted(() => ({
  isDuckDBWritingMock: vi.fn<() => boolean>(),
}));

vi.mock('../../src/db/duckdb.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/db/duckdb.js')>();
  return {
    ...orig,
    isDuckDBWriting: isDuckDBWritingMock,
  };
});

import { createTestApp, cleanupIntegrationTest } from './_helpers.js';
import type { TestAppBundle } from './_helpers.js';

let app: TestAppBundle;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.app.close();
  cleanupIntegrationTest();
});

describe('/api/market/latest-date 写窗口语义', () => {
  it('正常（非写窗口）：返回 ok({ date, quoteWriting: false })', async () => {
    isDuckDBWritingMock.mockReturnValue(false);
    resolveLatestQuoteDateMock.mockResolvedValue('2026-11-27');

    const res = await app.app.inject({ method: 'GET', url: '/api/market/latest-date' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(body.data.date).toBe('2026-11-27');
    expect(body.data.quoteWriting).toBe(false);
  });

  it('写窗口 + date=null：返回 ok({ date: null, quoteWriting: true })，不 502', async () => {
    isDuckDBWritingMock.mockReturnValue(true);
    resolveLatestQuoteDateMock.mockResolvedValue(null);

    const res = await app.app.inject({ method: 'GET', url: '/api/market/latest-date' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(body.data.date).toBeNull();
    expect(body.data.quoteWriting).toBe(true);
  });

  it('写窗口 + 查询抛错：仍返回 ok({ date: null, quoteWriting: true })，不 502', async () => {
    isDuckDBWritingMock.mockReturnValue(true);
    resolveLatestQuoteDateMock.mockRejectedValue(new Error('tdx2db sentinel'));

    const res = await app.app.inject({ method: 'GET', url: '/api/market/latest-date' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(body.data.date).toBeNull();
    expect(body.data.quoteWriting).toBe(true);
  });

  it('非写窗口 + 查询抛错：返回 502 DB_UNAVAILABLE', async () => {
    isDuckDBWritingMock.mockReturnValue(false);
    resolveLatestQuoteDateMock.mockRejectedValue(new Error('DuckDB not found'));

    const res = await app.app.inject({ method: 'GET', url: '/api/market/latest-date' });
    expect(res.statusCode).toBe(502);
    const body = JSON.parse(res.body);
    expect(body.code).toBe('DB_UNAVAILABLE');
    expect(body.data).toBeNull();
  });
});
