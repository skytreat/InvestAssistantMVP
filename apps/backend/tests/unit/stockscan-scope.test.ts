/**
 * stockscan-scope.test.ts — 选股范围（scope）+ 底部形态两插件
 *
 * 覆盖：
 *  1. parseScanFilters 的 scope 解析（blocks 多选 / symbols 清单校验 / 我的池子类型 / 非法值 400）
 *  2. buildPoolQuery 的多板块 IN 与标的清单 IN 绑定顺序（UNION ALL 双分支参数不错位）
 *  3. bottom_base_surge（阴跌→底部横盘放量→放量大涨）黄金形态 + 各段负例
 *  4. no_new_low_volume（不创新低企稳放量）黄金形态 + 锚点/量能负例
 *
 * 全部纯函数/内存执行，不依赖 DuckDB（CI 空壳库下同样可跑）。
 */
import { describe, it, expect } from 'vitest';
import type { DailyKline } from '@invest/core';
import { builtinPlugins, validatePluginParams, type Plugin, type PluginContext } from '../../src/services/pluginEngine.js';
import { buildPoolQuery, parseScanFilters, type AppliedScanFilters } from '../../src/routes/stockscan.js';

// ---------------------------------------------------------------------------
// scope 解析
// ---------------------------------------------------------------------------

describe('parseScanFilters · scope', () => {
  it('scope.blocks（多行业）：codes 进 industryCodes 并去重，blockType=tdx_research', () => {
    const r = parseScanFilters({
      scope: { type: 'blocks', codes: ['sh881001', 'sh881013', 'sh881001'] },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.scopeType).toBe('blocks');
    expect(r.value.industryCodes).toEqual(['sh881001', 'sh881013']);
    expect(r.value.industryCode).toBe('sh881001');
    expect(r.value.blockType).toBe('tdx_research');
  });

  it('scope.blocks（概念）：block_type 透传；legacy industry_codes 在同类型下并入', () => {
    const r = parseScanFilters({
      scope: { type: 'blocks', block_type: 'concept', codes: ['gn0001'] },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.blockType).toBe('concept');
    expect(r.value.industryCodes).toEqual(['gn0001']);
  });

  it('industry_code（旧单值）与 industry_codes 并集，industryCode 回显首个', () => {
    const r = parseScanFilters({ industry_code: 'sh881001', industry_codes: ['sh881013', 'sh881001'] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.industryCodes).toEqual(['sh881001', 'sh881013']);
    expect(r.value.industryCode).toBe('sh881001');
  });

  it('scope.symbols：小写归一 + 去重', () => {
    const r = parseScanFilters({ scope: { type: 'symbols', symbols: ['SH600000', 'sz000001', 'sh600000'] } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.scopeType).toBe('symbols');
    expect(r.value.scopeSymbols).toEqual(['sh600000', 'sz000001']);
  });

  it('scope.symbols 非法格式 / 空清单 → 400（不静默回落全市场）', () => {
    expect(parseScanFilters({ scope: { type: 'symbols', symbols: ['600000'] } }).ok).toBe(false);
    expect(parseScanFilters({ scope: { type: 'symbols', symbols: [] } }).ok).toBe(false);
    expect(parseScanFilters({ scope: { type: 'symbols', symbols: 'sh600000' } }).ok).toBe(false);
  });

  it('scope 类型非法 / blocks 空 codes / block_type 非法 → 400', () => {
    expect(parseScanFilters({ scope: { type: 'everything' } }).ok).toBe(false);
    expect(parseScanFilters({ scope: { type: 'blocks', codes: [] } }).ok).toBe(false);
    expect(parseScanFilters({ scope: { type: 'blocks', block_type: 'industry', codes: ['x'] } }).ok).toBe(false);
    expect(parseScanFilters({ scope: 'all' }).ok).toBe(false);
  });

  it('我的池子（watch/candidate/holdings）：只定 scopeType，标的清单留待路由按用户解析', () => {
    for (const t of ['watch', 'candidate', 'holdings'] as const) {
      const r = parseScanFilters({ scope: { type: t } });
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(r.value.scopeType).toBe(t);
      expect(r.value.scopeSymbols).toBeNull();
    }
  });

  it('无 scope 时默认 all 且 industryCodes 为空数组（向后兼容）', () => {
    const r = parseScanFilters({});
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.scopeType).toBe('all');
    expect(r.value.industryCodes).toEqual([]);
    expect(r.value.industryCode).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// buildPoolQuery 绑定
// ---------------------------------------------------------------------------

describe('buildPoolQuery · 多板块 IN + 标的清单 IN', () => {
  const base: AppliedScanFilters = {
    assetType: 'all',
    excludeSt: false,
    industryCode: null,
    marketCapMaxYi: null,
    minAmount: 0,
  };

  it('双分支参数顺序正确：[view, tradeDate, amount, 板块..., 标的...] × 2 分支', () => {
    const { sql, params } = buildPoolQuery('2026-10-12', {
      ...base,
      industryCodes: ['sh881001', 'sh881013'],
      scopeSymbols: ['sh600000', 'sz000001'],
    });
    expect(sql).toContain('bm.block_code IN (?, ?)');
    expect(sql).toContain('k.symbol IN (?, ?)');
    expect(params).toEqual([
      'v_stock_qfq', '2026-10-12', 0, 'sh881001', 'sh881013', 'sh600000', 'sz000001',
      'v_etf_qfq', '2026-10-12', 0, 'sh881001', 'sh881013', 'sh600000', 'sz000001',
    ]);
  });

  it('旧 industryCode 单值仍走 IN（单元素）', () => {
    const { sql, params } = buildPoolQuery('2026-10-12', { ...base, assetType: 'stock', industryCode: 'sh881001' });
    expect(sql).toContain('bm.block_code IN (?)');
    expect(params).toEqual(['v_stock_qfq', '2026-10-12', 0, 'sh881001']);
  });

  it('未传板块/标的范围时不拼 IN 条件（全市场行为不变）', () => {
    const { sql } = buildPoolQuery('2026-10-12', { ...base, assetType: 'stock' });
    expect(sql).not.toContain('raw_tdx_blocks_member');
    expect(sql).not.toContain('k.symbol IN');
  });
});

// ---------------------------------------------------------------------------
// 插件测试脚手架
// ---------------------------------------------------------------------------

function dateOf(i: number): string {
  return new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
}

function bar(i: number, close: number, extra: Partial<DailyKline> = {}): DailyKline {
  return {
    date: dateOf(i),
    open: close,
    high: close + 0.3,
    low: close - 0.3,
    close,
    volume: 1000,
    amount: close * 1000,
    ...extra,
  };
}

function ctxOf(klinesBySymbol: Record<string, DailyKline[]>): PluginContext {
  return {
    async getDailyKlines(symbol: string) {
      return klinesBySymbol[symbol] ?? [];
    },
    async batchGetDailyKlines(symbols: string[]) {
      return new Map(symbols.map((s) => [s, klinesBySymbol[s] ?? []]));
    },
    calculateRSI: () => [],
    calculateMACD: () => ({ dif: [], dea: [], macd: [] }),
    calculateSMA: () => [],
    calculateBoll: () => ({ upper: [], middle: [], lower: [], pb: [] }),
    positions: () => [],
    cash: 0,
    equity: 0,
    positionsAvailable: false,
  } as unknown as PluginContext;
}

function builtin(id: string): Plugin {
  const p = builtinPlugins.find((x) => x.id === id);
  if (!p) throw new Error(`内置插件 ${id} 不存在`);
  return p;
}

/** 用 paramSchema 默认值组装参数（与路由 validate 后的口径一致） */
function defaultParams(id: string, patch: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of builtin(id).paramSchema ?? []) {
    if (f.key === 'symbol' || f.key === 'symbols') continue;
    out[f.key] = f.default;
  }
  return { ...out, ...patch };
}

// ---------------------------------------------------------------------------
// bottom_base_surge
// ---------------------------------------------------------------------------

/** 黄金形态：基准1根(20) + 阴跌20根(19.8→16.0) + 横盘10根(~16.0,放量) + 大涨1根(17.5,放量) */
function goldenBottomBars(): DailyKline[] {
  const bars: DailyKline[] = [bar(0, 20)];
  for (let i = 0; i < 20; i++) bars.push(bar(1 + i, 19.8 - 0.2 * i)); // 19.8 → 16.0，量1000
  for (let i = 0; i < 10; i++) {
    const close = i % 2 === 0 ? 15.9 : 16.3;
    bars.push(bar(21 + i, close, { volume: 1800, high: 16.6, low: 15.6 }));
  }
  bars.push(
    bar(31, 17.5, { open: 16.2, high: 17.6, low: 16.1, volume: 4000 }),
  );
  return bars;
}

describe('bottom_base_surge', () => {
  const plugin = builtin('bottom_base_surge');

  it('三段齐全 → BUY 信号且 metrics 含三段证据', async () => {
    const signals = await plugin.execute(ctxOf({ sh600000: goldenBottomBars() }), {
      symbol: 'sh600000',
      ...defaultParams('bottom_base_surge'),
    });
    const list = Array.isArray(signals) ? signals : [signals];
    expect(list).toHaveLength(1);
    expect(list[0].signalType).toBe('BUY');
    expect(list[0].metrics?.declinePct).toBeLessThanOrEqual(-15);
    expect(list[0].metrics?.baseRangePct).toBeLessThanOrEqual(12);
    expect(list[0].metrics?.surgePct).toBeGreaterThanOrEqual(7);
    expect(list[0].metrics?.surgeDaysAgo).toBe(0);
  });

  it('横盘振幅超限 → 不命中', async () => {
    const bars = goldenBottomBars();
    bars[25] = { ...bars[25], high: 20 }; // 横盘段内一根冲高拉大振幅
    const signals = await plugin.execute(ctxOf({ sh600000: bars }), {
      symbol: 'sh600000',
      ...defaultParams('bottom_base_surge'),
    });
    expect(Array.isArray(signals) ? signals : [signals]).toHaveLength(0);
  });

  it('阴跌幅不足（-5%）→ 不命中', async () => {
    const bars = goldenBottomBars();
    for (let i = 0; i < 20; i++) bars[1 + i] = bar(1 + i, 19.8 - 0.05 * i); // →18.85
    bars[31] = bar(31, 17.5, { open: 16.2, high: 17.6, low: 16.1, volume: 4000 });
    const signals = await plugin.execute(ctxOf({ sh600000: bars }), {
      symbol: 'sh600000',
      ...defaultParams('bottom_base_surge'),
    });
    expect(Array.isArray(signals) ? signals : [signals]).toHaveLength(0);
  });

  it('大涨日量能不足 → 不命中；一字板默认剔除、关闭剔除后命中', async () => {
    const lowVol = goldenBottomBars();
    lowVol[31] = { ...lowVol[31], volume: 2600 }; // 2600/1800=1.44 < 2
    const s1 = await plugin.execute(ctxOf({ sh600000: lowVol }), {
      symbol: 'sh600000',
      ...defaultParams('bottom_base_surge'),
    });
    expect(Array.isArray(s1) ? s1 : [s1]).toHaveLength(0);

    const oneWord = goldenBottomBars();
    oneWord[31] = bar(31, 17.5, { open: 17.5, high: 17.5, low: 17.5, volume: 4000 });
    const s2 = await plugin.execute(ctxOf({ sh600000: oneWord }), {
      symbol: 'sh600000',
      ...defaultParams('bottom_base_surge'),
    });
    expect(Array.isArray(s2) ? s2 : [s2]).toHaveLength(0);
    const s3 = await plugin.execute(ctxOf({ sh600000: oneWord }), {
      symbol: 'sh600000',
      ...defaultParams('bottom_base_surge', { excludeOneWordSurge: false }),
    });
    expect(Array.isArray(s3) ? s3 : [s3]).toHaveLength(1);
  });

  it('样本不足 → 不命中；跨字段 days 不足 → PluginParamError', async () => {
    const signals = await plugin.execute(ctxOf({ sh600000: goldenBottomBars().slice(0, 20) }), {
      symbol: 'sh600000',
      ...defaultParams('bottom_base_surge'),
    });
    expect(Array.isArray(signals) ? signals : [signals]).toHaveLength(0);
    expect(() => validatePluginParams(plugin, defaultParams('bottom_base_surge', { days: 30 }))).toThrow();
  });
});

// ---------------------------------------------------------------------------
// no_new_low_volume
// ---------------------------------------------------------------------------

/**
 * v2 黄金形态：基期/锚点30根(12→10.0,锚点低9.8,锚点均收≈10.66,量1000)
 * + 企稳10根(收盘≈10.8~11.0,收复锚点均收) ，末根单日爆点量2600(2.6×基期中位数)。
 */
function goldenStableBars(): DailyKline[] {
  const bars: DailyKline[] = [];
  for (let i = 0; i < 30; i++) bars.push(bar(i, 12 - (2 * i) / 29, { low: 12 - (2 * i) / 29 - 0.2 }));
  for (let i = 0; i < 10; i++) {
    const close = i === 9 ? 11.0 : 10.8 + (i % 3) * 0.05;
    const volume = i === 9 ? 2600 : i >= 7 ? 2000 : 1000;
    bars.push(bar(30 + i, close, { low: close - 0.15, high: close + 0.15, volume }));
  }
  return bars;
}

describe('no_new_low_volume (v2 爆点+收复)', () => {
  const plugin = builtin('no_new_low_volume');

  it('不破锚点 + 收复锚点均价 + 单日爆点 → BUY 且 metrics 含锚点/爆点/收复', async () => {
    const signals = await plugin.execute(ctxOf({ sh600000: goldenStableBars() }), {
      symbol: 'sh600000',
      ...defaultParams('no_new_low_volume'),
    });
    const list = Array.isArray(signals) ? signals : [signals];
    expect(list).toHaveLength(1);
    expect(list[0].signalType).toBe('BUY');
    expect(list[0].metrics?.anchorLow).toBeCloseTo(9.8, 1);
    expect(list[0].metrics?.burstVolumeRatio).toBeGreaterThanOrEqual(2);
    expect(list[0].metrics?.reclaimMarginPct).toBeGreaterThanOrEqual(0);
  });

  it('企稳窗口内刺破锚点容忍线 → 不命中', async () => {
    const bars = goldenStableBars();
    bars[35] = { ...bars[35], low: 9.5 }; // 锚点9.8 × (1-1%) = 9.702，9.5 破位
    const signals = await plugin.execute(ctxOf({ sh600000: bars }), {
      symbol: 'sh600000',
      ...defaultParams('no_new_low_volume'),
    });
    expect(Array.isArray(signals) ? signals : [signals]).toHaveLength(0);
  });

  it('收盘未收复锚点均价 → 不命中（即便距锚点低点已 +5%）', async () => {
    const bars = goldenStableBars();
    bars[39] = bar(39, 10.3, { low: 10.15, high: 10.45, volume: 2600 }); // 锚点均收≈10.66，10.3 在下方
    const signals = await plugin.execute(ctxOf({ sh600000: bars }), {
      symbol: 'sh600000',
      ...defaultParams('no_new_low_volume'),
    });
    expect(Array.isArray(signals) ? signals : [signals]).toHaveLength(0);
  });

  it('爆点倍数不足 → 不命中；唯一爆点为放量阴线时默认剔除、关 requireBurstUpDay 后命中', async () => {
    const lowBurst = goldenStableBars();
    for (let i = 35; i < 40; i++) lowBurst[i] = { ...lowBurst[i], volume: 1800 }; // 1.8× < 2
    const s1 = await plugin.execute(ctxOf({ sh600000: lowBurst }), {
      symbol: 'sh600000',
      ...defaultParams('no_new_low_volume'),
    });
    expect(Array.isArray(s1) ? s1 : [s1]).toHaveLength(0);

    const downBurst = goldenStableBars();
    for (let i = 35; i < 39; i++) downBurst[i] = { ...downBurst[i], volume: 1200 };
    downBurst[39] = { ...downBurst[39], open: downBurst[39].close + 0.4, volume: 2600 }; // 收<开
    const s2 = await plugin.execute(ctxOf({ sh600000: downBurst }), {
      symbol: 'sh600000',
      ...defaultParams('no_new_low_volume'),
    });
    expect(Array.isArray(s2) ? s2 : [s2]).toHaveLength(0);
    const s3 = await plugin.execute(ctxOf({ sh600000: downBurst }), {
      symbol: 'sh600000',
      ...defaultParams('no_new_low_volume', { requireBurstUpDay: false }),
    });
    expect(Array.isArray(s3) ? s3 : [s3]).toHaveLength(1);
  });

  it('requireHigherLows：低点后半低于前半时不开、默认关时照常命中', async () => {
    const bars = goldenStableBars();
    // 企稳段低点逐根下移（10.65→10.38，均在容忍线 9.702 上方）：后半最低 < 前半最低
    for (let i = 0; i < 10; i++) {
      bars[30 + i] = { ...bars[30 + i], low: 10.65 - 0.03 * i };
    }
    const off = await plugin.execute(ctxOf({ sh600000: bars }), {
      symbol: 'sh600000',
      ...defaultParams('no_new_low_volume'),
    });
    expect(Array.isArray(off) ? off : [off]).toHaveLength(1);
    const on = await plugin.execute(ctxOf({ sh600000: bars }), {
      symbol: 'sh600000',
      ...defaultParams('no_new_low_volume', { requireHigherLows: true }),
    });
    expect(Array.isArray(on) ? on : [on]).toHaveLength(0);
  });

  it('跨字段：burstWindowDays > stableDays → PluginParamError', () => {
    expect(() =>
      validatePluginParams(
        plugin,
        defaultParams('no_new_low_volume', { stableDays: 5, burstWindowDays: 10 }),
      ),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// hammer_reversal（锤子线）
// ---------------------------------------------------------------------------

/** 黄金形态：基准1根(20) + 下跌20根(19.6→12.0) + 锤子线(实体0.3,下影1.0,量1500) */
function goldenHammerBars(): DailyKline[] {
  const bars: DailyKline[] = [bar(0, 20)];
  for (let i = 0; i < 20; i++) bars.push(bar(1 + i, 19.6 - 0.4 * i)); // →12.0，量1000
  bars.push(bar(21, 10.3, { open: 10.0, high: 10.4, low: 9.0, volume: 1500 }));
  return bars;
}

describe('hammer_reversal', () => {
  const plugin = builtin('hammer_reversal');

  it('下跌背景 + 长下影小实体放量 → BUY 且 metrics 含影线比率', async () => {
    const signals = await plugin.execute(ctxOf({ sh600000: goldenHammerBars() }), {
      symbol: 'sh600000',
      ...defaultParams('hammer_reversal'),
    });
    const list = Array.isArray(signals) ? signals : [signals];
    expect(list).toHaveLength(1);
    expect(list[0].signalType).toBe('BUY');
    expect(list[0].metrics?.lowerShadowRatio).toBeGreaterThanOrEqual(2);
    expect(list[0].metrics?.priorDeclinePct).toBeLessThanOrEqual(-5);
  });

  it('下影不足 / 上影过长 → 不命中', async () => {
    const shortLower = goldenHammerBars();
    shortLower[21] = { ...shortLower[21], low: 9.7 }; // 下影0.3/实体0.3=1 < 2
    const s1 = await plugin.execute(ctxOf({ sh600000: shortLower }), {
      symbol: 'sh600000',
      ...defaultParams('hammer_reversal'),
    });
    expect(Array.isArray(s1) ? s1 : [s1]).toHaveLength(0);

    const longUpper = goldenHammerBars();
    longUpper[21] = { ...longUpper[21], high: 11.0 }; // 上影0.7 > 实体0.3×0.5
    const s2 = await plugin.execute(ctxOf({ sh600000: longUpper }), {
      symbol: 'sh600000',
      ...defaultParams('hammer_reversal'),
    });
    expect(Array.isArray(s2) ? s2 : [s2]).toHaveLength(0);
  });

  it('无下跌背景（前窗仅 −1.5%）→ 不命中；量能不足 → 不命中，关量能门槛后命中', async () => {
    const flat = goldenHammerBars();
    for (let i = 0; i < 20; i++) flat[1 + i] = bar(1 + i, 19.9 - 0.01 * i); // →19.71
    const s1 = await plugin.execute(ctxOf({ sh600000: flat }), {
      symbol: 'sh600000',
      ...defaultParams('hammer_reversal'),
    });
    expect(Array.isArray(s1) ? s1 : [s1]).toHaveLength(0);

    const lowVol = goldenHammerBars();
    lowVol[21] = { ...lowVol[21], volume: 1000 }; // 量比1.0 < 1.2
    const s2 = await plugin.execute(ctxOf({ sh600000: lowVol }), {
      symbol: 'sh600000',
      ...defaultParams('hammer_reversal'),
    });
    expect(Array.isArray(s2) ? s2 : [s2]).toHaveLength(0);
    const s3 = await plugin.execute(ctxOf({ sh600000: lowVol }), {
      symbol: 'sh600000',
      ...defaultParams('hammer_reversal', { minVolumeRatio: 0 }),
    });
    expect(Array.isArray(s3) ? s3 : [s3]).toHaveLength(1);
  });

  it('实体占比超限（放宽下影门槛后单独触发）→ 不命中', async () => {
    const bars = goldenHammerBars();
    bars[21] = bar(21, 11.0, { open: 10.0, high: 11.1, low: 9.0, volume: 1500 }); // 实体1.0/全幅2.1≈48%
    const signals = await plugin.execute(ctxOf({ sh600000: bars }), {
      symbol: 'sh600000',
      ...defaultParams('hammer_reversal', { minLowerShadowRatio: 0.5 }),
    });
    expect(Array.isArray(signals) ? signals : [signals]).toHaveLength(0);
  });

  it('requireNewLow：下影未刺破前窗最低价时不开、默认关时命中', async () => {
    const bars = goldenHammerBars();
    bars[5] = { ...bars[5], low: 10.5 }; // 前窗埋一个深低点
    bars[21] = bar(21, 12.5, { open: 12.2, high: 12.6, low: 11.0, volume: 1500 }); // 下影1.2/实体0.3=4，但11.0>10.5 非新低
    const off = await plugin.execute(ctxOf({ sh600000: bars }), {
      symbol: 'sh600000',
      ...defaultParams('hammer_reversal'),
    });
    expect(Array.isArray(off) ? off : [off]).toHaveLength(1);
    const on = await plugin.execute(ctxOf({ sh600000: bars }), {
      symbol: 'sh600000',
      ...defaultParams('hammer_reversal', { requireNewLow: true }),
    });
    expect(Array.isArray(on) ? on : [on]).toHaveLength(0);
  });

  it('样本不足 → 不命中；跨字段 days 不足 → PluginParamError', async () => {
    const signals = await plugin.execute(ctxOf({ sh600000: goldenHammerBars().slice(0, 10) }), {
      symbol: 'sh600000',
      ...defaultParams('hammer_reversal'),
    });
    expect(Array.isArray(signals) ? signals : [signals]).toHaveLength(0);
    expect(() => validatePluginParams(plugin, defaultParams('hammer_reversal', { lookbackDays: 60, days: 30 }))).toThrow();
  });
});
