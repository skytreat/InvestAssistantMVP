/**
 * support-breakdown.test.ts — `support_breakdown`（标的破位，monitor / trend，只输出 SELL）
 *
 * 覆盖：双条件（跌破均线 + 跌破前 N 日低点）命中、仅跌破均线不命中、
 * 仅跌破前低不命中、收盘恰等于支撑价不命中（严格小于）、横盘不命中、历史不足不命中。
 * 用 mock context 隔离 DuckDB，不依赖真实行情库。
 */
import { describe, it, expect } from 'vitest';
import {
  executePlugin,
  builtinPlugins,
  deriveDefaultParams,
  type Plugin,
  type PluginContext,
  type ParamField,
} from '../../src/services/pluginEngine.js';
import { calculateSMA } from '../../src/services/indicators.js';
import { calculateBoll, calculateRSI } from '@invest/core';
import type { DailyKline } from '@invest/core';

/** 构造一根日线：high / low 按实体外扩 1% */
function bar(open: number, close: number, volume = 1_000_000, date = '2026-01-01'): DailyKline {
  return {
    date,
    open,
    high: Math.max(open, close) * 1.01,
    low: Math.min(open, close) * 0.99,
    close,
    volume,
    amount: close * volume,
  };
}

/** 横盘序列：open = close，low 恒为 close × 0.99 */
function flatBars(n: number, close: number, volume = 1_000_000): DailyKline[] {
  return Array.from({ length: n }, (_, i) => bar(close, close, volume, `2026-01-${i + 1}`));
}

function makeContext(klines: DailyKline[]): PluginContext {
  return {
    async getDailyKlines() {
      return klines;
    },
    async batchGetDailyKlines(symbols) {
      return new Map(symbols.map((s) => [s, klines]));
    },
    calculateRSI,
    calculateMACD: () => ({ dif: [], dea: [], macd: [] }),
    calculateSMA,
    calculateBoll,
    positions: () => [],
    cash: 0,
    equity: 0,
    positionsAvailable: false,
  };
}

const plugin: Plugin = builtinPlugins.find((p) => p.id === 'support_breakdown') as Plugin;

describe('support_breakdown — 标的破位', () => {
  it('元数据：monitor / trend，只输出 SELL；判据参数全部暴露', () => {
    expect(plugin.category).toBe('monitor');
    expect(plugin.subCategory).toBe('trend');
    expect(plugin.defaultParams).toEqual(deriveDefaultParams(plugin.paramSchema));
    expect(plugin.defaultParams).toMatchObject({ maPeriod: 20, lookback: 20, days: 120 });
    const symbolField: ParamField | undefined = plugin.paramSchema?.find((f) => f.key === 'symbol');
    expect(symbolField?.required).toBe(true);
    expect(symbolField?.runtimeInjected).toBe(true);
    expect(plugin.paramSchema?.map((f) => f.key)).toEqual(['symbol', 'maPeriod', 'lookback', 'days']);
    expect(plugin.requiresPositions).toBeUndefined();
  });

  it('收盘同时跌破 MA20 与前 20 日最低价 → SELL（不要求放量）', async () => {
    // 25 根横盘 10（前低 9.9），当根缩量跌到 9.5：MA20=9.975
    const klines = flatBars(25, 10);
    klines.push(bar(9.8, 9.5, 500_000, '2026-01-26'));

    const res = await executePlugin(plugin, {}, makeContext(klines));
    expect(res.status).toBe('SUCCESS');
    expect(res.signals).toHaveLength(1);
    const sig = res.signals[0];
    expect(sig.signalType).toBe('SELL');
    expect(sig.pluginId).toBe('support_breakdown');
    expect(sig.strength).toBeDefined();
    expect(sig.strength!).toBeGreaterThan(0);
    expect(sig.strength!).toBeLessThanOrEqual(1);
    expect(sig.metrics?.ma).toBeCloseTo(9.975, 6);
    expect(sig.metrics?.prevLow).toBeCloseTo(9.9, 6);
    expect(sig.metrics?.maBreakPct).toBeCloseTo(0.047619, 5);
    expect(sig.metrics?.lowBreakPct).toBeCloseTo(0.040404, 5);
    expect(sig.detail).toContain('双条件成立');
    expect(sig.detail).toContain('趋势破位');
    expect(res.durationMs).toBeLessThan(50);
  });

  it('仅跌破均线、未跌破前低 → 不出信号', async () => {
    // 前 20 日内有一根 9.05 的深下影，前低 8.9595 低于当根收盘 9.5
    const klines = flatBars(30, 10);
    klines[10] = bar(9.1, 9.05, 1_000_000, '2026-01-11');
    klines.push(bar(9.6, 9.5, 1_000_000, '2026-01-31'));

    const res = await executePlugin(plugin, {}, makeContext(klines));
    expect(res.status).toBe('SKIP');
    expect(res.signals).toEqual([]);
  });

  it('仅跌破前低、未跌破均线 → 不出信号（前低窗口可短于均线窗口）', async () => {
    // 40 根慢涨到 12 后小幅回落：当根 11.5 跌破前 5 日低点 11.583，但仍高于 MA20≈11.26
    const klines: DailyKline[] = [];
    for (let i = 0; i < 32; i++) {
      const c = 8 + (4 * i) / 31;
      klines.push(bar(c, c));
    }
    klines.push(bar(11.9, 11.9));
    klines.push(bar(11.85, 11.85));
    klines.push(bar(11.8, 11.8));
    klines.push(bar(11.7, 11.7));
    klines.push(bar(11.6, 11.5));

    const res = await executePlugin(plugin, { lookback: 5 }, makeContext(klines));
    expect(res.status).toBe('SKIP');
    expect(res.signals).toEqual([]);
  });

  it('同一序列跌破更深（同时低于 MA20）→ SELL，证明双条件可同时成立', async () => {
    const klines: DailyKline[] = [];
    for (let i = 0; i < 32; i++) {
      const c = 8 + (4 * i) / 31;
      klines.push(bar(c, c));
    }
    klines.push(bar(11.9, 11.9));
    klines.push(bar(11.85, 11.85));
    klines.push(bar(11.8, 11.8));
    klines.push(bar(11.7, 11.7));
    klines.push(bar(11.2, 11.0));

    const res = await executePlugin(plugin, { lookback: 5 }, makeContext(klines));
    expect(res.status).toBe('SUCCESS');
    expect(res.signals).toHaveLength(1);
    expect(res.signals[0].signalType).toBe('SELL');
  });

  it('收盘恰好等于前低（未跌破）→ 不出信号（严格小于）', async () => {
    const klines = flatBars(25, 10);
    klines.push(bar(10, 9.9, 1_000_000, '2026-01-26'));

    const res = await executePlugin(plugin, {}, makeContext(klines));
    expect(res.status).toBe('SKIP');
    expect(res.signals).toEqual([]);
  });

  it('横盘（收盘等于均线）→ 不出信号', async () => {
    const res = await executePlugin(plugin, {}, makeContext(flatBars(25, 10)));
    expect(res.status).toBe('SKIP');
    expect(res.signals).toEqual([]);
  });

  it('历史不足 max(maPeriod, lookback) + 1 根 → SKIP，不抛错', async () => {
    const res = await executePlugin(plugin, {}, makeContext(flatBars(15, 10)));
    expect(res.status).toBe('SKIP');
    expect(res.signals).toEqual([]);
  });
});
