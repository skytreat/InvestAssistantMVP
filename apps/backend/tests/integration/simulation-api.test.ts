/**
 * 模拟回测 HTTP 链路 —— 鉴权 / 种子列表 / 404 / 无行情 503 / 已最新跳过。
 *
 * 行情日期用 mock 控制，避免依赖本机 DuckDB；触发路径不跑真实 CLI。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createTestApp, cleanupIntegrationTest, makeUserToken } from './_helpers.js';
import { BacktestStore } from '../../src/services/backtest/store/backtestDb.js';

const { quoteDateRef } = vi.hoisted(() => ({
  quoteDateRef: { value: '2026-01-05' as string | null },
}));

vi.mock('../../src/services/marketData.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/marketData.js')>();
  return {
    ...actual,
    resolveLatestQuoteDate: vi.fn(async () => quoteDateRef.value),
  };
});

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'simulation-api-'));
const origBacktestPath = process.env.BACKTEST_DB_PATH;
process.env.BACKTEST_DB_PATH = path.join(tmpDir, 'backtest.db');

let bundle: Awaited<ReturnType<typeof createTestApp>>;

const auth = (token = bundle.adminToken) => ({ authorization: `Bearer ${token}` });

async function post(url: string, payload: unknown, token = bundle.adminToken) {
  const res = await bundle.app.inject({ method: 'POST', url, headers: auth(token), payload });
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

beforeAll(async () => {
  quoteDateRef.value = '2026-01-05';
  bundle = await createTestApp();
});

afterAll(async () => {
  await bundle.app.close();
  cleanupIntegrationTest();
  if (origBacktestPath !== undefined) process.env.BACKTEST_DB_PATH = origBacktestPath;
  else delete process.env.BACKTEST_DB_PATH;
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('鉴权', () => {
  it('无 token 401', async () => {
    const res = await bundle.app.inject({ method: 'GET', url: '/api/simulations' });
    expect(res.statusCode).toBe(401);
  });

  it('普通用户可读，但不可手动触发', async () => {
    quoteDateRef.value = '2026-01-05';
    const token = makeUserToken(bundle.userId + 1, 'int_normal');
    const list = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations',
      headers: auth(token),
    });
    expect(list.statusCode).toBe(200);

    const run = await post('/api/simulations/wufu-rotation/run', {}, token);
    expect(run.status).toBe(403);
    expect(run.body.code).toBe('FORBIDDEN');
  });
});

describe('列表与详情', () => {
  it('列表返回两个内置策略和行情日期', async () => {
    quoteDateRef.value = '2026-01-05';
    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations',
      headers: auth(),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.latestQuoteDate).toBe('2026-01-05');
    expect(body.data.items.map((item: any) => item.profile.id)).toEqual(['wufu-rotation', 'dualmomentum']);
    expect(body.data.items[0].profile.label).toBe('五福轮动');
    expect(body.data.items[0].run).toBeNull();
    expect(body.data.items[0].metrics).toEqual({});
  });

  it('未知策略 404 SIMULATION_NOT_FOUND', async () => {
    quoteDateRef.value = '2026-01-05';
    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations/nope',
      headers: auth(),
    });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).code).toBe('SIMULATION_NOT_FOUND');
  });

  it('已知策略无 run 时返回空序列', async () => {
    quoteDateRef.value = '2026-01-05';
    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations/wufu-rotation',
      headers: auth(),
    });
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body).data;
    expect(data.profile.id).toBe('wufu-rotation');
    expect(data.run).toBeNull();
    expect(data.equity).toEqual([]);
    expect(data.trades).toEqual([]);
    expect(data.attribution).toEqual([]);
  });
});

describe('ETag 条件请求（结果每日一更，未变化回 304）', () => {
  it('列表/详情带 ETag，If-None-Match 命中回 304 空 body', async () => {
    const list1 = await bundle.app.inject({ method: 'GET', url: '/api/simulations', headers: auth() });
    expect(list1.statusCode).toBe(200);
    const listETag = list1.headers.etag as string;
    expect(listETag).toMatch(/^W\/"[0-9a-f]+"$/);
    expect(list1.headers['cache-control']).toContain('private');

    const list2 = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations',
      headers: { ...auth(), 'if-none-match': listETag },
    });
    expect(list2.statusCode).toBe(304);
    expect(list2.body).toBe('');

    const detail1 = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations/dualmomentum',
      headers: auth(),
    });
    expect(detail1.statusCode).toBe(200);
    const detailETag = detail1.headers.etag as string;
    const detail2 = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations/dualmomentum',
      headers: { ...auth(), 'if-none-match': detailETag },
    });
    expect(detail2.statusCode).toBe(304);
    expect(detail2.body).toBe('');
  });

  it('profile 版本变化（状态流转）后旧 ETag 失效，返回 200', async () => {
    const before = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations/dualmomentum',
      headers: auth(),
    });
    const oldETag = before.headers.etag as string;

    const store = new BacktestStore(process.env.BACKTEST_DB_PATH!);
    try {
      store.markSimulationProfileRunning('dualmomentum');
    } finally {
      store.close();
    }

    const after = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations/dualmomentum',
      headers: { ...auth(), 'if-none-match': oldETag },
    });
    expect(after.statusCode).toBe(200);
    expect(after.headers.etag).not.toBe(oldETag);
    expect(JSON.parse(after.body).data.profile.status).toBe('running');
  });
});

describe('手动触发', () => {
  it('未知策略 404', async () => {
    quoteDateRef.value = '2026-01-05';
    const res = await post('/api/simulations/nope/run', {});
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('SIMULATION_NOT_FOUND');
  });

  it('行情不可用 503 SIMULATION_QUOTE_UNAVAILABLE', async () => {
    quoteDateRef.value = null;
    const res = await post('/api/simulations/wufu-rotation/run', {});
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SIMULATION_QUOTE_UNAVAILABLE');
  });

  it('已是最新交易日时跳过，不启动任务', async () => {
    quoteDateRef.value = '2026-01-05';
    const store = new BacktestStore(process.env.BACKTEST_DB_PATH!);
    try {
      store.markSimulationProfileSuccess('wufu-rotation', {
        runId: 'sim-wufu-rotation',
        endDate: '2026-01-05',
        strategyVersion: '5.2.0-m3',
      });
    } finally {
      store.close();
    }

    const res = await post('/api/simulations/wufu-rotation/run', {});
    expect(res.status).toBe(200);
    expect(res.body.data.accepted).toBe(false);
    expect(res.body.data.skipped).toBe(true);
    expect(res.body.data.reason).toBe('已是最新交易日');
  });
});
