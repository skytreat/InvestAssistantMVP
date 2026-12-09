/**
 * 定时模拟回测运行器。
 *
 * 设计要点：
 * - `runBacktest` 是**同步 CPU 计算**（727 天约 65s），不能跑在 Fastify 事件循环里
 *   ⇒ 每次运行 spawn 一个子进程执行 `services/backtest/cli.ts|js`；
 * - 子进程只写 `bt_*`，**profile 状态由父进程维护**（running/success/failed），
 *   避免子进程打开 BacktestStore 时把父进程的 running 状态重置；
 * - 同一时刻只允许一个模拟回测任务，避免两个 CLI 同时写同一 DuckDB/SQLite；
 * - 回测库与生产 DuckDB 均只读并发安全（2026-12-08 实测 READ_ONLY 可多进程打开）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BacktestStore,
  resolveBacktestDbPath,
  type SimulationProfileRecord,
} from '../backtest/store/backtestDb.js';
import { writeSystemLog } from '../logger.js';
import { resolveLatestQuoteDate } from '../marketData.js';

export class SimulationError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'SimulationError';
  }
}

export interface SimulationTriggerResult {
  accepted: boolean;
  skipped: boolean;
  profileId: string;
  runId: string;
  endDate: string | null;
  reason?: string;
}

export interface SimulationBatchResult {
  total: number;
  skipped: number;
  succeeded: number;
  failed: number;
}

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const MAX_OUTPUT_CHARS = 4_000;

/**
 * 同一时刻仅允许一个任务。
 *
 * ⚠️ 用同步布尔值而不是 `simulationCompletion !== null`：后者在 `true` 置位与
 * promise 赋值之间有一个 await 前的窗口，会让并发请求同时通过检查。布尔值在
 * 第一个 await 之前同步置位，是这里的互斥基础。
 */
let simulationActive = false;
let simulationCompletion: Promise<void> | null = null;

function openStore(): BacktestStore {
  return new BacktestStore(resolveBacktestDbPath());
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * 解析 CLI 入口。
 *
 * 开发态由 tsx 直接执行 `src/server.ts`，生产态 tsup 把 server 打包到 `dist/server.js`；
 * 两种情况下 `import.meta.url` 的目录分别是 `src/` 与 `dist/`，故需要按候选路径探测。
 */
export function resolveBacktestCliEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const cwd = process.cwd();
  const candidates = [
    path.resolve(here, '../backtest/cli.ts'),
    path.resolve(here, '../backtest/cli.js'),
    path.resolve(here, 'services/backtest/cli.ts'),
    path.resolve(here, 'services/backtest/cli.js'),
    path.resolve(here, 'backtest/cli.ts'),
    path.resolve(here, 'backtest/cli.js'),
    path.resolve(cwd, 'src/services/backtest/cli.ts'),
    path.resolve(cwd, 'dist/services/backtest/cli.js'),
    path.resolve(cwd, 'apps/backend/src/services/backtest/cli.ts'),
    path.resolve(cwd, 'apps/backend/dist/services/backtest/cli.js'),
  ];
  const entry = candidates.find((candidate) => fs.existsSync(candidate));
  if (!entry) {
    throw new SimulationError(
      'SIMULATION_CLI_NOT_FOUND',
      500,
      `找不到回测 CLI 入口；已尝试：${candidates.join(' | ')}`,
    );
  }
  return entry;
}

function buildCliArgs(profile: SimulationProfileRecord, endDate: string): string[] {
  return [
    'run',
    '--start',
    profile.startDate,
    '--end',
    endDate,
    '--strategy',
    profile.strategyId,
    '--universe',
    profile.universeMode,
    '--cash',
    String(profile.initialCash),
    '--benchmark',
    profile.benchmarkSymbol,
    '--risk-free-rate',
    String(profile.riskFreeRate),
    '--params',
    JSON.stringify(profile.params),
    '--db',
    resolveBacktestDbPath(),
    '--run-id',
    profile.runId,
    '--replace-existing',
  ];
}

function spawnCli(entry: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeoutMs = Number(process.env.SIMULATION_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
    const isTs = entry.endsWith('.ts');
    const nodeArgs = isTs ? ['--import', 'tsx', entry, ...args] : [entry, ...args];
    const child = spawn(process.execPath, nodeArgs, {
      cwd: process.cwd(),
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(
        new Error(
          `模拟回测超时（${Math.round(timeoutMs / 1000)}s）\nstdout:\n${stdout.slice(-MAX_OUTPUT_CHARS)}\nstderr:\n${stderr.slice(-MAX_OUTPUT_CHARS)}`,
        ),
      );
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString()).slice(-MAX_OUTPUT_CHARS);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-MAX_OUTPUT_CHARS);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code === 0) {
        finish();
        return;
      }
      finish(
        new Error(
          `回测 CLI 退出码 ${code ?? 'null'}\nstdout:\n${stdout.slice(-MAX_OUTPUT_CHARS)}\nstderr:\n${stderr.slice(-MAX_OUTPUT_CHARS)}`,
        ),
      );
    });
  });
}

async function executeSimulation(profile: SimulationProfileRecord, endDate: string): Promise<void> {
  const startedAt = new Date().toISOString();
  try {
    const entry = resolveBacktestCliEntry();
    await spawnCli(entry, buildCliArgs(profile, endDate));

    const store = openStore();
    try {
      const summary = store.getBacktestRunSummary(profile.runId);
      if (!summary) {
        throw new Error(`回测 CLI 已退出但没有找到 run_id=${profile.runId} 的结果`);
      }
      store.markSimulationProfileSuccess(profile.id, {
        runId: profile.runId,
        endDate: summary.run.endDate,
        strategyVersion: summary.run.strategyVersion,
      });
      writeSystemLog({
        logType: 'simulation',
        level: 'SUCCESS',
        message: `模拟回测完成：${profile.label}（${summary.run.startDate} ~ ${summary.run.endDate}）`,
        detail: JSON.stringify({
          profileId: profile.id,
          runId: profile.runId,
          strategyId: summary.run.strategyId,
          strategyVersion: summary.run.strategyVersion,
          endDate: summary.run.endDate,
          metrics: summary.metrics,
        }),
      });
    } finally {
      store.close();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      const store = openStore();
      try {
        store.markSimulationProfileFailed(profile.id, message);
      } finally {
        store.close();
      }
    } catch (writeErr) {
      console.error('[simulation] 写入失败状态出错:', writeErr);
    }
    writeSystemLog({
      logType: 'simulation',
      level: 'ERROR',
      message: `模拟回测失败：${profile.label}`,
      detail: JSON.stringify({ profileId: profile.id, runId: profile.runId, startedAt, error: message }),
    });
  }
}

export function isSimulationActive(): boolean {
  return simulationActive;
}

export async function waitForSimulationIdle(): Promise<void> {
  if (simulationCompletion) await simulationCompletion;
}

/**
 * 触发单个 profile。成功启动后立即返回；实际运行在后台子进程完成。
 */
export async function triggerSimulationProfile(
  profileId: string,
  options: { force?: boolean } = {},
): Promise<SimulationTriggerResult> {
  if (simulationActive) {
    throw new SimulationError('SIMULATION_BUSY', 409, '已有模拟回测任务在运行，请稍后再试');
  }
  simulationActive = true;

  let store: BacktestStore | null = null;
  try {
    store = openStore();
    const profile = store.getSimulationProfile(profileId);
    if (!profile) {
      throw new SimulationError('SIMULATION_NOT_FOUND', 404, `模拟回测策略不存在：${profileId}`);
    }
    if (!profile.enabled) {
      throw new SimulationError('SIMULATION_DISABLED', 409, `模拟回测策略已禁用：${profileId}`);
    }

    const latestQuoteDate = await resolveLatestQuoteDate();
    if (!latestQuoteDate) {
      throw new SimulationError(
        'SIMULATION_QUOTE_UNAVAILABLE',
        503,
        '行情库暂不可用，无法确定模拟回测结束日期',
      );
    }
    const endDate = latestQuoteDate > today() ? today() : latestQuoteDate;
    if (endDate < profile.startDate) {
      throw new SimulationError(
        'SIMULATION_DATE_INVALID',
        400,
        `最新交易日 ${endDate} 早于策略起点 ${profile.startDate}`,
      );
    }

    if (!options.force && profile.latestRunId && profile.lastEndDate === endDate) {
      if (profile.status === 'running') {
        store.markSimulationProfileSuccess(profile.id, {
          runId: profile.runId,
          endDate,
          strategyVersion: profile.strategyVersion,
        });
      }
      simulationActive = false;
      store.close();
      store = null;
      return {
        accepted: false,
        skipped: true,
        profileId: profile.id,
        runId: profile.runId,
        endDate,
        reason: '已是最新交易日',
      };
    }

    store.markSimulationProfileRunning(profile.id);
    store.close();
    store = null;

    writeSystemLog({
      logType: 'simulation',
      level: 'INFO',
      message: `模拟回测开始：${profile.label}（${profile.startDate} ~ ${endDate}）`,
      detail: JSON.stringify({
        profileId: profile.id,
        runId: profile.runId,
        strategyId: profile.strategyId,
        strategyVersion: profile.strategyVersion,
        endDate,
        force: options.force === true,
      }),
    });

    const completion = executeSimulation(profile, endDate);
    simulationCompletion = completion.finally(() => {
      simulationActive = false;
      simulationCompletion = null;
    });

    return {
      accepted: true,
      skipped: false,
      profileId: profile.id,
      runId: profile.runId,
      endDate,
    };
  } catch (err) {
    simulationActive = false;
    if (store) store.close();
    if (err instanceof SimulationError) throw err;
    throw new SimulationError(
      'SIMULATION_TRIGGER_FAILED',
      500,
      `触发模拟回测失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * 17:15 定时任务：串行跑全部启用 profile；单条失败不阻塞后续。
 */
export async function runScheduledSimulationProfiles(): Promise<SimulationBatchResult> {
  const result: SimulationBatchResult = { total: 0, skipped: 0, succeeded: 0, failed: 0 };
  let profiles: SimulationProfileRecord[] = [];
  const store = openStore();
  try {
    profiles = store.listSimulationProfiles().filter((profile) => profile.enabled);
  } finally {
    store.close();
  }
  result.total = profiles.length;

  for (const profile of profiles) {
    try {
      const trigger = await triggerSimulationProfile(profile.id);
      if (trigger.skipped) {
        result.skipped++;
        continue;
      }
      await waitForSimulationIdle();
      const check = openStore();
      try {
        const latest = check.getSimulationProfile(profile.id);
        if (latest?.status === 'success' && latest.lastEndDate === trigger.endDate) {
          result.succeeded++;
        } else {
          result.failed++;
        }
      } finally {
        check.close();
      }
    } catch (err) {
      result.failed++;
      writeSystemLog({
        logType: 'simulation',
        level: 'ERROR',
        message: `定时模拟回测调度失败：${profile.label}`,
        detail: String(err),
      });
    }
  }
  return result;
}
