/**
 * DualMomentum 面板额外标的收集 —— CLI fixed 分支装载缺口回归（2026-12 生产实测）
 *
 * 缺陷：CLI `run --strategy dualmomentum`（生产模拟回测页经 runner spawn 的正是它）
 * 的装载清单只含固定池 + `POOL_ORDER`，不含防御回退标的 `sh511260` 与池扩展标的。
 * 面板缺 bar ⇒ 执行层判 `suspended/missing-bar`，防御买单每天失败、策略退化成切现金。
 *
 * 本套件锁住「按本次已解析参数收集额外标的」的纯函数契约（CLI 与 sweep 共用同一函数），
 * 含生产 profile 的真实参数形态（只有费率键 ⇒ 防御腿走默认值）。
 */
import { describe, expect, it } from 'vitest';
import {
  DUALMOMENTUM_DEFAULTS,
  dualMomentumPanelExtraSymbols,
  resolveDualMomentumParams,
} from '../../src/services/backtest/strategies/dualmomentum/params.js';
import { collectStrategyExtraSymbols } from '../../src/services/backtest/optimize/marketData.js';

describe('dualMomentumPanelExtraSymbols（面板额外标的收集）', () => {
  it('缺省参数 ⇒ 只含防御标的 sh511260（池扩展缺省为空）', () => {
    expect(dualMomentumPanelExtraSymbols(resolveDualMomentumParams(undefined))).toEqual(['sh511260']);
    expect(dualMomentumPanelExtraSymbols(DUALMOMENTUM_DEFAULTS)).toEqual(['sh511260']);
  });

  it('生产模拟 profile 形态（params 只有费率键）⇒ 仍收集到缺省防御标的', () => {
    // backtestDb.ts 的 dualmomentum seed profile：params 只带 commissionRate/minCommission/slippageRate
    const params = resolveDualMomentumParams({
      commissionRate: 0.00006,
      minCommission: 0.2,
      slippageRate: 0.001,
    });
    expect(params.defensiveSymbol).toBe('sh511260');
    expect(dualMomentumPanelExtraSymbols(params)).toContain('sh511260');
  });

  it('显式关闭防御（defensiveSymbol=""）⇒ 不收集（不为已关闭的腿装载）', () => {
    const params = resolveDualMomentumParams({ defensiveSymbol: '', benchmarkBreakoutThreshold: 0 });
    expect(params.defensiveSymbol).toBe('');
    expect(dualMomentumPanelExtraSymbols(params)).toEqual([]);
  });

  it('池扩展标的一并收集且与防御标的去重（JSON 字符串与原生数组两种入参）', () => {
    const byString = resolveDualMomentumParams({ poolExtension: '["sh511260","sh511010"]' });
    expect(dualMomentumPanelExtraSymbols(byString)).toEqual(['sh511260', 'sh511010']);

    const byArray = resolveDualMomentumParams({ poolExtension: ['sh511010', 'sz159915'] });
    expect(dualMomentumPanelExtraSymbols(byArray)).toEqual(['sh511260', 'sh511010', 'sz159915']);
  });

  it('resolve 归一保留良构池扩展、剔除带填充空白条目（谓词翻转回归）', () => {
    // 曾经的谓词 `trim() !== x` 把正常代码全滤掉、池扩展恒为空（2026-12 修复）
    expect(resolveDualMomentumParams({ poolExtension: '["sh511010"]' }).poolExtension).toBe('["sh511010"]');
    expect(resolveDualMomentumParams({ poolExtension: '[" sh511010 "]' }).poolExtension).toBe('[]');
    expect(resolveDualMomentumParams({ poolExtension: '[123,"sh511010"]' }).poolExtension).toBe(
      '["sh511010"]',
    );
  });

  it('显式覆盖防御标的 ⇒ 收集覆盖值而非默认值（按本次参数而非缺省值）', () => {
    const params = resolveDualMomentumParams({ defensiveSymbol: 'sh511880' });
    expect(dualMomentumPanelExtraSymbols(params)).toEqual(['sh511880']);
  });

  it('脏入参容错：空白/非字符串条目过滤、非法 JSON 退化为无池扩展', () => {
    expect(
      dualMomentumPanelExtraSymbols({ defensiveSymbol: ' sh511260 ', poolExtension: '["sh511010","",123]' }),
    ).toEqual(['sh511260', 'sh511010']);
    expect(dualMomentumPanelExtraSymbols({ defensiveSymbol: '', poolExtension: 'not-json' })).toEqual([]);
    expect(dualMomentumPanelExtraSymbols({ defensiveSymbol: '', poolExtension: '' })).toEqual([]);
  });
});

describe('collectStrategyExtraSymbols（sweep 共用入口，委托同一收集函数）', () => {
  it('缺省 ⇒ 含防御标的 sh511260；传入额外标的时一并保留并去重', () => {
    expect(collectStrategyExtraSymbols()).toEqual(['sh511260']);
    expect(collectStrategyExtraSymbols(['sh513000', ' sh511260 ', ''])).toEqual(['sh513000', 'sh511260']);
  });
});
