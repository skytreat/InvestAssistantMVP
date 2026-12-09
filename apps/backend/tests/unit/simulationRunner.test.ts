/**
 * 模拟回测运行器 —— 跳过 / 并发 409 / 子进程参数 / 失败状态。
 *
 * 子进程与行情日期全部 mock：本文件不启动真实 CLI、不打开 DuckDB。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const { quoteRef, spawnState } = vi.hoisted(() => ({
  quoteRef: { value: '2026-01-05' as string | null },
  spawnState: {
    children: [] as EventEmitter[],
    calls: [] as Array<{ args: string[]; options: unknown }>,
  },
}));

vi.mock('../../src/services/marketData.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/marketData.js')>();
  return {
    ...actual,
    resolveLatestQuoteDate: vi.fn(async () => quoteRef.value),
  };
});

vi.mock('node:child_process', () => ({
  spawn: vi.fn((_command: string, args: string[], options: unknown) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    spawnState.children.push(child);
    spawnState.calls.push({ args, options });
    return child;
  }),
}));

import {
  triggerSimulationProfile,
  waitForSimulationIdle,
  SimulationError,
} from '../../src/services/simulation/runner.js';
import { BacktestStore } from '../../src/services/backtest/store/backtestDb.js';

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'simulation-runner-'));
const origBacktestPath = process.env.BACKTEST_DB_PATH;
process.env.BACKTEST_DB_PATH = path.join(tmpDir, 'backtest.db');

function openStore(): BacktestStore {
  return new BacktestStore(process.env.BACKTEST_DB_PATH!);
}

beforeEach(() => {
  for (const ext of ['', '-wal', '-shm']) {
    try {
      rmSync(process.env.BACKTEST_DB_PATH! + ext, { force: true });
    } catch {
      /* ignore */
    }
  }
  spawnState.children.length = 0;
  spawnState.calls.length = 0;
  quoteRef.value = '2026-01-05';

  const store = openStore();
  try {
    store.seedSimulationProfiles();
  } finally {
    store.close();
  }
});

afterEach(async () => {
  for (const child of spawnState.children) child.emit('close', 1);
  await waitForSimulationIdle();
});

afterAll(() => {
  if (origBacktestPath !== undefined) process.env.BACKTEST_DB_PATH = origBacktestPath;
  else delete process.env.BACKTEST_DB_PATH;
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('triggerSimulationProfile', () => {
  it('已是最新交易日时跳过，不 spawn 子进程', async () => {
    const store = openStore();
    try {
      store.markSimulationProfileSuccess('wufu-rotation', {
        runId: 'sim-wufu-rotation',
        endDate: '2026-01-05',
      });
    } finally {
      store.close();
    }

    const result = await triggerSimulationProfile('wufu-rotation');
    expect(result.accepted).toBe(false);
    expect(result.skipped).toBe(true);
    expect(result.endDate).toBe('2026-01-05');
    expect(spawnState.children).toHaveLength(0);
  });

  it('跳过时若残留 running 状态，回写为 success', async () => {
    const store = openStore();
    try {
      store.markSimulationProfileSuccess('wufu-rotation', {
        runId: 'sim-wufu-rotation',
        endDate: '2026-01-05',
      });
      store.markSimulationProfileRunning('wufu-rotation');
    } finally {
      store.close();
    }

    const result = await triggerSimulationProfile('wufu-rotation');
    expect(result.skipped).toBe(true);

    const after = openStore();
    try {
      expect(after.getSimulationProfile('wufu-rotation')?.status).toBe('success');
    } finally {
      after.close();
    }
  });

  it('行情不可用时 503，且不 spawn 子进程', async () => {
    quoteRef.value = null;
    await expect(triggerSimulationProfile('wufu-rotation')).rejects.toMatchObject({
      code: 'SIMULATION_QUOTE_UNAVAILABLE',
      status: 503,
    });
    expect(spawnState.children).toHaveLength(0);
  });

  it('未知策略 404', async () => {
    await expect(triggerSimulationProfile('nope')).rejects.toBeInstanceOf(SimulationError);
    await expect(triggerSimulationProfile('nope')).rejects.toMatchObject({
      code: 'SIMULATION_NOT_FOUND',
      status: 404,
    });
  });

  it('启动子进程后并发触发 409；无 run 结果时标记 failed', async () => {
    const result = await triggerSimulationProfile('wufu-rotation');
    expect(result.accepted).toBe(true);
    expect(result.endDate).toBe('2026-01-05');
    expect(spawnState.children).toHaveLength(1);

    const args = spawnState.calls[0].args;
    expect(args).toContain('--run-id');
    expect(args[args.indexOf('--run-id') + 1]).toBe('sim-wufu-rotation');
    expect(args).toContain('--replace-existing');
    expect(args[args.indexOf('--start') + 1]).toBe('2023-01-03');
    expect(args[args.indexOf('--end') + 1]).toBe('2026-01-05');
    expect(args[args.indexOf('--benchmark') + 1]).toBe('sh510300');

    await expect(triggerSimulationProfile('dualmomentum')).rejects.toMatchObject({
      code: 'SIMULATION_BUSY',
      status: 409,
    });

    const child = spawnState.children[0];
    child.emit('close', 0);
    await waitForSimulationIdle();

    const store = openStore();
    try {
      const profile = store.getSimulationProfile('wufu-rotation');
      expect(profile?.status).toBe('failed');
      expect(profile?.lastError).toContain('没有找到 run_id');
    } finally {
      store.close();
    }
  });
});
