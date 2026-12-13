/**
 * support-breakdown.test.ts — 支撑破位插件（trend 类，只输出 SELL）
 *
 * 规格（讨论定版）：分级口径——收盘跌破前 lookback 日最低价且深度 ≥
 * breakBufferPct、量比 ≥ volumeRatio（默认 0 = 纯价格破位、缩量也报）→「支撑破位」
 * 弱信号；同时收在 MA(maPeriod) 下方升级「趋势破位」强信号。
 * requireMaConfirm=true 时 MA 确认变硬门槛（双条件）。maPeriod=0 关闭确认。
 *
 * 用 mock context 隔离 DuckDB；SMA 复用 `src/services/indicators.ts` 真实实现。
 */
import { describe, it, expect } from 'vitest';
import {
  executePlugin,
  builtinPlugins,
  deriveDefaultParams,
  type Plugin,
  type PluginContext,
} from '../../src/services/pluginEngine.js';
import { calculateSMA } from '../../src/services/indicators.js';
import { calculateBoll, calculateRSI } from '@invest/core';
import type { DailyKline } from '@invest/core';

function bar(date: string, close: number, volume = 1_000_000): DailyKline {
  return {
    date,
    open: close,
    high: close * 1.005,
    low: close * 0.995,
    close,
    volume,
    amount: close * volume,
  };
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

const findPlugin = (id: string): Plugin => {
  const p = builtinPlugins.find((x) => x.id === id);
  if (!p) throw new Error(`内置插件不存在: ${id}`);
  return p;
};

/** 70 根横盘 @10（low=9.95）+ 当根收盘 9.80：深度约 1.51%，且 9.80 < MA60≈10.00 */
function trendBreakSeries(lastVolume = 1_000_000): DailyKline[] {
  const klines: DailyKline[] = [];
  for (let i = 0; i < 70; i++) {
    klines.push(bar(`2026-01-${String((i % 28) + 1).padStart(2, '0')}`, 10));
  }
  klines.push(bar('2026-03-01', 9.8, lastVolume));
  return klines;
}

/** 70 根陡峭上行 5→15（末根改收 11.9）：跌破前 20 日低约 1.2%，但仍在 MA60 上方 */
function weakBreakSeries(): DailyKline[] {
  const klines: DailyKline[] = [];
  for (let i = 0; i < 70; i++) {
    const c = 5 + i * (10 / 69);
    klines.push(bar(`2026-01-${String((i % 28) + 1).padStart(2, '0')}`, c));
  }
  klines.push(bar('2026-03-01', 11.9));
  return klines;
}

// ---------------------------------------------------------------------------
// 元数据
// ---------------------------------------------------------------------------

describe('support_breakdown — 登记信息', () => {
  it('是 monitor / trend（V3 六分类趋势类），默认参数由 paramSchema 派生', () => {
    const p = findPlugin('support_breakdown');
    expect(p.category).toBe('monitor');
    expect(p.subCategory).toBe('trend');
    expect(p.defaultParams).toEqual(deriveDefaultParams(p.paramSchema));
    expect(p.defaultParams).toMatchObject({
      lookback: 20,
      breakBufferPct: 0.5,
      volumeRatio: 0,
      maPeriod: 60,
      requireMaConfirm: false,
      days: 250,
    });
    const symbolField = p.paramSchema?.find((f) => f.key === 'symbol');
    expect(symbolField?.required).toBe(true);
    expect(symbolField?.runtimeInjected).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 分级信号
// ---------------------------------------------------------------------------

describe('support_breakdown — 分级触发', () => {
  it('结构破位 + 收在 MA60 下方 → 趋势破位强信号 SELL', async () => {
    const res = await executePlugin(findPlugin('support_breakdown'), {}, makeContext(trendBreakSeries()));
    expect(res.status).toBe('SUCCESS');
    expect(res.signals).toHaveLength(1);
    const sig = res.signals[0];
    expect(sig.signalType).toBe('SELL');
    expect(sig.pluginId).toBe('support_breakdown');
    expect(sig.label).toContain('趋势破位');
    expect(sig.metrics?.prevLow).toBeCloseTo(9.95, 5);
    expect(sig.metrics?.breakDepthPct).toBeCloseTo(1.5075, 3);
    expect(sig.metrics?.maBroken).toBe(1); // metrics 契约 Record<string, number>：布尔编码为 0/1
    expect(sig.metrics?.maValue).toBeGreaterThan(9.9);
    expect(res.durationMs).toBeLessThan(50);
  });

  it('只有结构破位（收盘仍在 MA60 上方）→ 支撑破位弱信号 SELL，strength 低于趋势破位', async () => {
    const weak = await executePlugin(findPlugin('support_breakdown'), {}, makeContext(weakBreakSeries()));
    expect(weak.status).toBe('SUCCESS');
    expect(weak.signals).toHaveLength(1);
    const sig = weak.signals[0];
    expect(sig.signalType).toBe('SELL');
    expect(sig.label).toContain('支撑破位');
    expect(sig.label).not.toContain('趋势破位');
    expect(sig.metrics?.maBroken).toBe(0);
    expect(sig.metrics?.maValue).toBeLessThan(11.9);

    const strong = await executePlugin(findPlugin('support_breakdown'), {}, makeContext(trendBreakSeries()));
    expect(strong.signals[0].strength ?? 0).toBeGreaterThan(sig.strength ?? 0);
  });

  it('requireMaConfirm=true 时仅结构破位 → 不出信号（切回硬 AND 口径）', async () => {
    const res = await executePlugin(
      findPlugin('support_breakdown'),
      { requireMaConfirm: true },
      makeContext(weakBreakSeries()),
    );
    expect(res.status).toBe('SKIP');
    expect(res.signals).toEqual([]);

    const res2 = await executePlugin(
      findPlugin('support_breakdown'),
      { requireMaConfirm: true },
      makeContext(trendBreakSeries()),
    );
    expect(res2.status).toBe('SUCCESS');
    expect(res2.signals).toHaveLength(1);
  });

  it('maPeriod=0 与 requireMaConfirm=true 矛盾参数 → 参数层拒绝（不静默永不出信号）', async () => {
    const res = await executePlugin(
      findPlugin('support_breakdown'),
      { maPeriod: 0, requireMaConfirm: true },
      makeContext(trendBreakSeries()),
    );
    expect(res.status).toBe('ERROR');
    expect(res.error).toContain('互相矛盾');
    expect(res.signals).toEqual([]);
  });

  it('maPeriod=0 关闭确认 → 仅结构破位仍出弱信号且不含 maValue 键', async () => {
    const res = await executePlugin(
      findPlugin('support_breakdown'),
      { maPeriod: 0, requireMaConfirm: false },
      makeContext(weakBreakSeries()),
    );
    expect(res.status).toBe('SUCCESS');
    expect(res.signals).toHaveLength(1);
    expect(res.signals[0].metrics?.maValue).toBeUndefined(); // 无均线值时省略该键（metrics 契约全数值）
    expect(res.signals[0].metrics?.maBroken).toBe(0);
  });

  it('maPeriod 可调（如 30 日均线参与分级）', async () => {
    // 横盘 40 根 @10 + 破位根：窗口不足 60 时默认 MA60 不可用，maPeriod=30 可用并升为趋势破位
    const klines: DailyKline[] = [];
    for (let i = 0; i < 40; i++) {
      klines.push(bar(`2026-01-${String((i % 28) + 1).padStart(2, '0')}`, 10));
    }
    klines.push(bar('2026-03-01', 9.8));
    const res = await executePlugin(findPlugin('support_breakdown'), { maPeriod: 30 }, makeContext(klines));
    expect(res.status).toBe('SUCCESS');
    expect(res.signals[0].label).toContain('趋势破位');
    expect(res.signals[0].metrics?.maPeriod).toBe(30);
  });
});

// ---------------------------------------------------------------------------
// 不臆造信号的门槛
// ---------------------------------------------------------------------------

describe('support_breakdown — 门槛', () => {
  it('跌破深度不足缓冲（0.2% < 0.5%）→ 不出信号', async () => {
    const klines: DailyKline[] = [];
    for (let i = 0; i < 70; i++) {
      klines.push(bar(`2026-01-${String((i % 28) + 1).padStart(2, '0')}`, 10));
    }
    klines.push(bar('2026-03-01', 9.93)); // depth=(9.95-9.93)/9.95≈0.20%
    const res = await executePlugin(findPlugin('support_breakdown'), {}, makeContext(klines));
    expect(res.status).toBe('SKIP');
    expect(res.signals).toEqual([]);
  });

  it('缩量破位（量比 0.8 < 1）默认参数照常出信号，strength 低于同深度放量版（量只排序不拦截）', async () => {
    const shrink = await executePlugin(
      findPlugin('support_breakdown'),
      {},
      makeContext(trendBreakSeries(800_000)),
    );
    expect(shrink.status).toBe('SUCCESS');
    expect(shrink.signals).toHaveLength(1);
    expect(shrink.signals[0].metrics?.volumeRatio).toBeCloseTo(0.8, 5);
    expect(shrink.signals[0].label).toContain('趋势破位');

    const expanded = await executePlugin(
      findPlugin('support_breakdown'),
      {},
      makeContext(trendBreakSeries(1_200_000)),
    );
    expect(shrink.signals[0].strength ?? 0).toBeLessThan(expanded.signals[0].strength ?? 0);
  });

  it('量比不足自设下限（volumeRatio=1.5 时量比 1.2）→ 不出信号；默认口径（0）同序列出信号', async () => {
    const gated = await executePlugin(
      findPlugin('support_breakdown'),
      { volumeRatio: 1.5 },
      makeContext(trendBreakSeries(1_200_000)),
    );
    expect(gated.status).toBe('SKIP');
    expect(gated.signals).toEqual([]);

    const open = await executePlugin(
      findPlugin('support_breakdown'),
      {},
      makeContext(trendBreakSeries(1_200_000)),
    );
    expect(open.status).toBe('SUCCESS');
    expect(open.signals[0].metrics?.volumeRatio).toBeCloseTo(1.2, 5);
  });

  it('数据不足（少于 lookback+1 根）→ 不出信号', async () => {
    const klines: DailyKline[] = [];
    for (let i = 0; i < 10; i++) {
      klines.push(bar(`2026-01-${String(i + 1).padStart(2, '0')}`, 10 - i));
    }
    const res = await executePlugin(findPlugin('support_breakdown'), {}, makeContext(klines));
    expect(res.status).toBe('SKIP');
    expect(res.signals).toEqual([]);
  });

  it('收盘未跌破前 lookback 日最低 → 不出信号', async () => {
    const klines: DailyKline[] = [];
    for (let i = 0; i < 70; i++) {
      klines.push(bar(`2026-01-${String((i % 28) + 1).padStart(2, '0')}`, 10));
    }
    klines.push(bar('2026-03-01', 9.96)); // 高于 prevLow 9.95
    const res = await executePlugin(findPlugin('support_breakdown'), {}, makeContext(klines));
    expect(res.status).toBe('SKIP');
    expect(res.signals).toEqual([]);
  });
});
