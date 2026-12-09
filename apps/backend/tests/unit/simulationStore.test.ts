/**
 * 模拟回测 profile 持久层 —— 种子幂等 / 状态机 / 中断恢复。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BacktestStore } from '../../src/services/backtest/store/backtestDb.js';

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

  it('重复 seed 幂等：不覆盖用户改动', () => {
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
});
