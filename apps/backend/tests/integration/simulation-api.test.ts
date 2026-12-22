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

const { quoteDateRef, queryDuckDBColumnarMock } = vi.hoisted(() => ({
  quoteDateRef: { value: '2026-01-05' as string | null },
  queryDuckDBColumnarMock: vi.fn(),
}));

/** 指数序列端点走 `loadIndexBars`（列主序）；参数形状 [codes..., start, end]（见 dynamicPanel.ts:123-146） */
vi.mock('../../src/db/duckdb.js', () => ({
  queryDuckDB: vi.fn(async () => []),
  queryDuckDBColumnar: queryDuckDBColumnarMock,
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
  // 缺省 mock：返回空列主序结果，避免触达真实 DuckDB（各用例自行覆盖实现）
  queryDuckDBColumnarMock.mockImplementation(async () => ({
    names: ['symbol', 'date', 'open', 'high', 'low', 'close', 'preclose', 'volume', 'amount'],
    column: () => [] as unknown[],
    columnAt: () => [] as unknown[],
  }));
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

// 回归（生产事故）：服务端回 304 时 axios 把 304 当错误拒绝，
// 页面报「加载模拟回测列表失败」。本路由不再做 HTTP 条件缓存：
// 无论客户端带不带 If-None-Match，列表/详情都必须返回 200 完整 envelope。
describe('不做 HTTP 条件缓存（If-None-Match 必须被忽略）', () => {
  it('带任意 If-None-Match 的列表/详情请求仍返回 200 与完整 body', async () => {
    for (const url of ['/api/simulations', '/api/simulations/dualmomentum']) {
      const res = await bundle.app.inject({
        method: 'GET',
        url,
        headers: { ...auth(), 'if-none-match': 'W/"stale-etag-from-old-version"' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers.etag).toBeUndefined();
      const body = JSON.parse(res.body) as { code: number };
      expect(body.code).toBe(0);
    }
  });
});

describe('基准指数序列（/api/simulations/index-series）', () => {
  /** mock 列主序结果：params = [codes..., start, end]，每代码逐日一行 */
  function mockIndexBars(
    codeToBars: ReadonlyArray<{ symbol: string; bars: ReadonlyArray<{ date: string; close: number }> }>,
  ): void {
    queryDuckDBColumnarMock.mockImplementation(async (_sql: string, params: unknown[]) => {
      const start = String(params[params.length - 2]);
      const end = String(params[params.length - 1]);
      const codes = params.slice(0, -2) as string[];
      const cols: Record<string, unknown[]> = {
        symbol: [],
        date: [],
        open: [],
        high: [],
        low: [],
        close: [],
        preclose: [],
        volume: [],
        amount: [],
      };
      for (const { symbol, bars } of codeToBars) {
        if (!codes.includes(symbol)) continue;
        for (const bar of bars) {
          if (bar.date < start || bar.date > end) continue;
          cols.symbol.push(symbol);
          cols.date.push(bar.date);
          cols.open.push(bar.close);
          cols.high.push(bar.close);
          cols.low.push(bar.close);
          cols.close.push(bar.close);
          cols.preclose.push(bar.close);
          cols.volume.push(0);
          cols.amount.push(0);
        }
      }
      return {
        names: ['symbol', 'date', 'open', 'high', 'low', 'close', 'preclose', 'volume', 'amount'],
        column: (name: string) => (cols[name] ?? []) as unknown[],
        columnAt: (_index: number) => [] as unknown[],
      };
    });
  }

  it('白名单代码 + 区间过滤返回升序收盘价序列', async () => {
    mockIndexBars([
      {
        symbol: 'sh000300',
        bars: [
          { date: '2026-01-02', close: 3800 },
          { date: '2026-01-05', close: 3850 },
          { date: '2026-01-06', close: 3900 },
        ],
      },
    ]);
    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations/index-series?symbol=sh000300&start=2026-01-02&end=2026-01-05',
      headers: auth(),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(body.data.symbol).toBe('sh000300');
    expect(body.data.series).toEqual([
      { date: '2026-01-02', close: 3800 },
      { date: '2026-01-05', close: 3850 },
    ]);
  });

  it('缺省 start/end 返回该指数全部（mock 内）行情', async () => {
    mockIndexBars([{ symbol: 'sz399006', bars: [{ date: '2026-01-05', close: 2100 }] }]);
    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations/index-series?symbol=sz399006',
      headers: auth(),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).data.series).toEqual([{ date: '2026-01-05', close: 2100 }]);
  });

  it('非白名单代码 400 PARAM_INVALID（含 profile 基准 sh510300 这类 ETF）', async () => {
    for (const bad of ['sh510300', 'sh000001', '', 'sh000300x']) {
      const res = await bundle.app.inject({
        method: 'GET',
        url: `/api/simulations/index-series?symbol=${encodeURIComponent(bad)}`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).code).toBe('PARAM_INVALID');
    }
  });

  it('日期格式非法或 start>end 400', async () => {
    for (const url of [
      '/api/simulations/index-series?symbol=sh000300&start=2026/01/02',
      '/api/simulations/index-series?symbol=sh000300&start=2026-01-02&end=2026-01-01',
    ]) {
      const res = await bundle.app.inject({ method: 'GET', url, headers: auth() });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).code).toBe('PARAM_INVALID');
    }
  });

  it('区间内无 bar 返回空序列（不报错，前端据此降级）', async () => {
    mockIndexBars([{ symbol: 'sh000688', bars: [{ date: '2019-12-31', close: 1000 }] }]);
    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations/index-series?symbol=sh000688&start=2023-01-01&end=2023-06-30',
      headers: auth(),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).data.series).toEqual([]);
  });

  it('无 token 401', async () => {
    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/simulations/index-series?symbol=sh000300',
    });
    expect(res.statusCode).toBe(401);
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
