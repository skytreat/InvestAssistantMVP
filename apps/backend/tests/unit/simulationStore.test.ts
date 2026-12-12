/**
 * 模拟回测 profile 持久层 —— 种子幂等 / 状态机 / 中断恢复。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BacktestStore, DEFAULT_SIMULATION_PROFILES } from '../../src/services/backtest/store/backtestDb.js';
import type { BacktestResult } from '../../src/services/backtest/engine.js';

let store: BacktestStore;

beforeEach(() => {
  store = new BacktestStore(':memory:');
});

afterEach(() => {
  store.close();
});

describe('simulation_profile 种子', () => {
  it('首次 seed 写入两个内置策略，顺序固定', () => {
    store.seedSimulationProfiles();
    const profiles = store.listSimulationProfiles();
    expect(profiles.map((p) => p.id)).toEqual(['wufu-rotation', 'dualmomentum']);
    expect(profiles.map((p) => p.status)).toEqual(['idle', 'idle']);
    expect(profiles[0].runId).toBe('sim-wufu-rotation');
    expect(profiles[1].runId).toBe('sim-dualmomentum');
    expect(profiles[0].universeMode).toBe('dynamic');
    expect(profiles[1].universeMode).toBe('fixed');
    expect(profiles[0].initialCash).toBe(500_000);
    expect(profiles[1].initialCash).toBe(500_000);
    expect(profiles[0].params).toEqual({
      commissionRate: 0.00006,
      minCommission: 0.2,
      slippageRate: 0.0015,
    });
    expect(profiles[1].params).toEqual({
      commissionRate: 0.00006,
      minCommission: 0.2,
      slippageRate: 0.001,
    });
  });

  it('存量遗留行（params={} / 10 万）同步种子参数与初始资金，且不重置运行状态', () => {
    const legacySeed = { ...DEFAULT_SIMULATION_PROFILES[0], initialCash: 100_000, params: {} };
    store.seedSimulationProfiles([legacySeed]);
    store.markSimulationProfileSuccess('wufu-rotation', {
      runId: 'sim-wufu-rotation',
      endDate: '2026-01-05',
      strategyVersion: '5.2.0-m3',
    });

    store.seedSimulationProfiles();

    const synced = store.getSimulationProfile('wufu-rotation');
    expect(synced?.initialCash).toBe(500_000);
    expect(synced?.params).toEqual({
      commissionRate: 0.00006,
      minCommission: 0.2,
      slippageRate: 0.0015,
    });
    // 运行状态不被同步重置
    expect(synced?.status).toBe('success');
    expect(synced?.latestRunId).toBe('sim-wufu-rotation');
    expect(synced?.lastEndDate).toBe('2026-01-05');

    // 幂等：再次 seed 不写库（updatedAt 不变）
    const updatedAt = synced?.updatedAt;
    store.seedSimulationProfiles();
    expect(store.getSimulationProfile('wufu-rotation')?.updatedAt).toBe(updatedAt);
  });

  it('重复 seed 幂等：不覆盖运行状态（latest_run_id/版本）', () => {
    store.seedSimulationProfiles();
    store.markSimulationProfileSuccess('wufu-rotation', {
      runId: 'custom-run',
      endDate: '2026-01-05',
      strategyVersion: '9.9.9',
    });

    store.seedSimulationProfiles();

    const profile = store.getSimulationProfile('wufu-rotation');
    expect(profile?.latestRunId).toBe('custom-run');
    expect(profile?.lastEndDate).toBe('2026-01-05');
    expect(profile?.strategyVersion).toBe('9.9.9');
    expect(store.listSimulationProfiles()).toHaveLength(2);
  });
});

describe('simulation_profile 状态机', () => {
  it('running → success 记录 run/结束日/版本', () => {
    store.seedSimulationProfiles();
    store.markSimulationProfileRunning('wufu-rotation');
    expect(store.getSimulationProfile('wufu-rotation')?.status).toBe('running');

    store.markSimulationProfileSuccess('wufu-rotation', {
      runId: 'sim-wufu-rotation',
      endDate: '2026-01-05',
      strategyVersion: '5.2.0-m3',
    });

    const profile = store.getSimulationProfile('wufu-rotation');
    expect(profile?.status).toBe('success');
    expect(profile?.latestRunId).toBe('sim-wufu-rotation');
    expect(profile?.lastEndDate).toBe('2026-01-05');
    expect(profile?.lastError).toBeNull();
  });

  it('running → failed 记录错误；recoverInterrupted 只处理 running', () => {
    store.seedSimulationProfiles();
    store.markSimulationProfileRunning('wufu-rotation');
    expect(store.recoverInterruptedSimulationRuns()).toBe(1);

    const interrupted = store.getSimulationProfile('wufu-rotation');
    expect(interrupted?.status).toBe('failed');
    expect(interrupted?.lastError).toContain('中断');

    store.markSimulationProfileRunning('dualmomentum');
    store.markSimulationProfileFailed('dualmomentum', 'CLI 退出码 1');
    expect(store.recoverInterruptedSimulationRuns()).toBe(0);
    expect(store.getSimulationProfile('dualmomentum')?.lastError).toBe('CLI 退出码 1');
  });
});

describe('run 读取', () => {
  it('无 run 时 summary/bundle 返回 null', () => {
    store.seedSimulationProfiles();
    expect(store.getBacktestRunSummary('missing')).toBeNull();
    expect(store.getBacktestRunBundle('missing')).toBeNull();
  });

  it('bundle.trades 把 slippage_cost 映射为 slippageCost（前端契约）', () => {
    const fakeResult = {
      meta: {
        strategyId: 'wufu-rotation',
        strategyVersion: '5.2.0-m3',
        strategyName: '五福轮动',
        params: {},
        start: '2023-01-03',
        end: '2023-01-04',
        initialCash: 100000,
        universeMode: 'dynamic',
        priceMode: 'open',
        benchmarkSymbol: 'sh510300',
        rules: {
          commissionRate: 0.0001,
          minCommission: 5,
          slippageRate: 0.0001,
          lotSize: 100,
          minNotional: 10,
          priceLimit: 0.1,
          stampDutyRate: 0,
          transferFeeRate: 0,
        },
        suspension: { missingBar: true, zeroVolume: true },
      },
      equity: [
        {
          date: '2023-01-03',
          equity: 100000,
          cash: 0,
          riskMv: 100000,
          cashMv: 0,
          benchmarkClose: 3.949,
          benchmarkStale: false,
          drawdownRatio: 0,
          exposure: 1,
        },
      ],
      trades: [
        {
          date: '2023-01-03',
          symbol: 'sz161725',
          side: 'buy',
          qty: 87200,
          price: 1.146,
          fee: 9.99,
          slippageCost: 12.34,
          reason: 'candidate-top',
        },
      ],
      roundTrips: [],
      dividends: [],
      metrics: { cumulativeReturn: 0 },
      decisions: [],
      skipped: [],
      warnings: [],
      tradedNotional: 0,
    } as unknown as BacktestResult;

    const runId = store.writeRun(fakeResult, { runId: 'sim-wufu-rotation' });
    const bundle = store.getBacktestRunBundle(runId);
    expect(bundle).not.toBeNull();
    expect(bundle!.trades).toHaveLength(1);
    expect(bundle!.trades[0].slippageCost).toBeCloseTo(12.34);
    expect(bundle!.trades[0].fee).toBeCloseTo(9.99);
    expect(bundle!.run.rules).toMatchObject({ commissionRate: 0.0001, slippageRate: 0.0001 });
  });
});
