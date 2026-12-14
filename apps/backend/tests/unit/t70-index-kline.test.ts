/**
 * T70 收口 —— index/block/bstock 类标的 K 线改走 raw_kline_daily 基表
 *
 * 背景：`FQ_VIEWS_BY_CLASS` 只配了 stock/etf 两组视图，指数类落 fallback 的
 * stock 组查 `v_stock_*`（视图内 INNER JOIN class='stock'）恒 0 行 ⇒ K 线页
 * 对指数静默空图。数据本身在基表里（迷你库实测 index 13/16 有日线）。
 *
 * 本文件全 mock 行情层（与 t70-kline-signal-metrics.test.ts 同款）：
 *   ① index 四个 fq 都查 raw_kline_daily 且返回非空、收盘价逐根相等
 *   ② index 的 qfq 查询绝不拼 qfq_factor（基表无此列，拼了会 500）
 *   ③ patterns 端点对 index 同样走基表且 200
 *   ④ stock 类回归：qfq 仍走 v_stock_qfq 且带因子列（守卫不误伤既有路径）
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createTestApp, cleanupIntegrationTest } from '../integration/_helpers.js';
import type { TestAppBundle } from '../integration/_helpers.js';

interface Bar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount: number;
  adj_factor?: number;
}

function makeBars(n: number, base: number): Bar[] {
  const bars: Bar[] = [];
  const start = Date.UTC(2024, 0, 1);
  for (let i = 0; i < n; i++) {
    const c = base + i;
    const date = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
    bars.push({
      date,
      open: c,
      high: c + 1,
      low: c - 1,
      close: c,
      volume: 1000 + i,
      amount: c * 1000,
      adj_factor: 1,
    });
  }
  return bars.reverse();
}

const BAR_COUNT = 60;
let currentClass = 'index';
const seenSql: string[] = [];

const duckMod = await import('../../src/db/duckdb.js');
vi.spyOn(duckMod, 'queryDuckDB').mockImplementation(async (sql: string) => {
  seenSql.push(sql);
  if (sql.includes('raw_symbol_class')) return [{ class: currentClass }];
  if (sql.includes('FROM raw_kline_daily')) return makeBars(BAR_COUNT, 3000);
  if (sql.includes('FROM v_stock_qfq')) return makeBars(BAR_COUNT, 100);
  return [];
});

let bundle: TestAppBundle;

beforeAll(async () => {
  bundle = await createTestApp();
});

afterAll(async () => {
  await bundle.app.close();
  cleanupIntegrationTest();
  vi.restoreAllMocks();
});

function headers(): Record<string, string> {
  return { authorization: `Bearer ${bundle.adminToken}` };
}

interface KlineBody {
  data: {
    symbol: string;
    fq: string;
    symbolClass: string;
    klines: Array<{ date: string; close: number }>;
  };
}

describe('T70 · 指数类 K 线路由', () => {
  it('index 的四个 fq 都走基表、返回非空且收盘价逐根相等', async () => {
    currentClass = 'index';
    const closesByFq: number[][] = [];
    for (const fq of ['qfq', 'bfq', 'hfq', 'raw'] as const) {
      seenSql.length = 0;
      const res = await bundle.app.inject({
        method: 'GET',
        url: `/api/quote/sh000002/kline?fq=${fq}&days=60`,
        headers: headers(),
      });
      expect(res.statusCode, `fq=${fq}`).toBe(200);
      const body = res.json() as KlineBody;
      expect(body.data.symbolClass).toBe('index');
      expect(body.data.klines).toHaveLength(BAR_COUNT);
      closesByFq.push(body.data.klines.map((k) => k.close));

      const mainSql = seenSql.find((s) => s.includes('FROM raw_kline_daily')) ?? '';
      expect(mainSql, `fq=${fq} 应查基表`).not.toBe('');
      expect(mainSql).not.toContain('v_stock_qfq');
    }
    for (const closes of closesByFq.slice(1)) {
      expect(closes).toEqual(closesByFq[0]);
    }
  });

  it('index + fq=qfq 不拼因子列（基表守卫）', async () => {
    currentClass = 'index';
    seenSql.length = 0;
    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/quote/sh000002/kline?fq=qfq&days=60',
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    const mainSql = seenSql.find((s) => s.includes('FROM raw_kline_daily')) ?? '';
    expect(mainSql).not.toContain('qfq_factor');
    expect(mainSql).not.toContain('hfq_factor');
  });

  it('block 类同样走基表出图', async () => {
    currentClass = 'block';
    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/quote/sh880001/kline?fq=qfq&days=60',
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as KlineBody;
    expect(body.data.symbolClass).toBe('block');
    expect(body.data.klines).toHaveLength(BAR_COUNT);
  });

  it('patterns 端点对 index 走基表且 200（不静默空、不 500）', async () => {
    currentClass = 'index';
    seenSql.length = 0;
    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/quote/sh000002/patterns?days=60',
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { patterns: unknown[] } };
    expect(Array.isArray(body.data.patterns)).toBe(true);
    expect(seenSql.some((s) => s.includes('FROM raw_kline_daily'))).toBe(true);
  });

  it('回归：stock + fq=qfq 仍走 v_stock_qfq 且带因子列', async () => {
    currentClass = 'stock';
    seenSql.length = 0;
    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/quote/sh600000/kline?fq=qfq&days=60',
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as KlineBody;
    expect(body.data.klines).toHaveLength(BAR_COUNT);
    expect(seenSql.some((s) => s.includes('FROM v_stock_qfq'))).toBe(true);
    expect(seenSql.some((s) => s.includes('qfq_factor AS adj_factor'))).toBe(true);
  });
});
