/**
 * 回测结果库（M2）—— `data/backtest.db`（**独立库**，绝不写 `data/business.db`）
 *
 * 依据 proposal §3.9 表结构：`bt_run / bt_equity / bt_trade / bt_round_trip /
 * bt_attribution / bt_trial / bt_metric`。M2 只写入前 4 张 + `bt_metric`；
 * `bt_attribution`（M3 归因）与 `bt_trial`（M4 寻优）先建表留位。
 *
 * ⚠️ 与业务库的边界：
 *   - 业务库（`data/business.db`）由 `ConfigStore` 独占；本文件**不 import 任何业务 DB 模块**
 *   - 回测库可随时删除重建（`data/backtest.db` 已在 `.gitignore` 的 `data/` 下）
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import type { BacktestResult } from '../engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 回测库路径（纸面账本同库）：
 *   1. env `BACKTEST_DB_PATH` 优先；
 *   2. 否则与业务库同目录（`SQLITE_DB_PATH` 所在的 `data/`）—— 生产后端起的是
 *      tsup 打包产物 `app/dist/*.js`，`__dirname` 不在源码层级，仓库相对路径会
 *      解析到 `/data/backtest.db`（`SQLITE_CANTOPEN: unable to open database file`）；
 *   3. 都没有时回落到源码仓库根 `data/backtest.db`（本地开发）。
 */
export function resolveBacktestDbPath(): string {
  if (process.env.BACKTEST_DB_PATH) return process.env.BACKTEST_DB_PATH;
  const businessDbPath = process.env.SQLITE_DB_PATH;
  if (businessDbPath && businessDbPath !== ':memory:') {
    return path.join(path.dirname(businessDbPath), 'backtest.db');
  }
  return path.resolve(__dirname, '../../../../../../data/backtest.db');
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bt_run (
  run_id TEXT PRIMARY KEY,
  strategy_id TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  strategy_name TEXT NOT NULL,
  params_json TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  initial_cash REAL NOT NULL,
  universe_mode TEXT NOT NULL,
  price_mode TEXT NOT NULL,
  benchmark_symbol TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  suspension_json TEXT NOT NULL,
  decision_tags_json TEXT NOT NULL,
  /** M4：时点池名称兜底计数（无名称候选数 / 代码兜底池成员数，total+max） */
  universe_stats_json TEXT,
  /** M4：本次实际生效的池子口径 {divisor, topN}（审计元数据，不是策略参数） */
  universe_params_json TEXT,
  status TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bt_equity (
  run_id TEXT NOT NULL,
  date TEXT NOT NULL,
  equity REAL NOT NULL,
  cash REAL NOT NULL,
  risk_mv REAL NOT NULL,
  cash_mv REAL NOT NULL,
  benchmark_close REAL,
  /** 1 = 当日无基准 bar，benchmark_close 是沿用上一有效收盘（不参与 alpha/beta 成对统计） */
  benchmark_stale INTEGER NOT NULL DEFAULT 0,
  drawdown_ratio REAL NOT NULL,
  exposure REAL NOT NULL,
  PRIMARY KEY (run_id, date),
  FOREIGN KEY (run_id) REFERENCES bt_run(run_id)
);

CREATE TABLE IF NOT EXISTS bt_trade (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  date TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  qty REAL NOT NULL,
  price REAL NOT NULL,
  fee REAL NOT NULL,
  slippage_cost REAL NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (run_id, seq),
  FOREIGN KEY (run_id) REFERENCES bt_run(run_id)
);

CREATE TABLE IF NOT EXISTS bt_round_trip (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  open_date TEXT NOT NULL,
  close_date TEXT NOT NULL,
  qty REAL NOT NULL,
  pnl REAL NOT NULL,
  return_pct REAL NOT NULL,
  exit_reason TEXT NOT NULL,
  proceeds REAL NOT NULL,
  PRIMARY KEY (run_id, seq),
  FOREIGN KEY (run_id) REFERENCES bt_run(run_id)
);

CREATE TABLE IF NOT EXISTS bt_attribution (
  run_id TEXT NOT NULL,
  bucket_type TEXT NOT NULL,
  bucket_key TEXT NOT NULL,
  contribution_pct REAL NOT NULL,
  pnl REAL NOT NULL,
  trade_count INTEGER NOT NULL,
  detail_json TEXT,
  PRIMARY KEY (run_id, bucket_type, bucket_key),
  FOREIGN KEY (run_id) REFERENCES bt_run(run_id)
);

CREATE TABLE IF NOT EXISTS bt_trial (
  sweep_id TEXT NOT NULL,
  trial_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  seed INTEGER NOT NULL,
  params_json TEXT NOT NULL,
  run_id TEXT,
  score REAL,
  metrics_json TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (sweep_id, trial_id)
);

CREATE TABLE IF NOT EXISTS bt_skipped (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  date TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  qty REAL NOT NULL,
  reason TEXT NOT NULL,
  detail TEXT,
  PRIMARY KEY (run_id, seq),
  FOREIGN KEY (run_id) REFERENCES bt_run(run_id)
);

CREATE TABLE IF NOT EXISTS bt_metric (
  run_id TEXT NOT NULL,
  metric_key TEXT NOT NULL,
  value_num REAL,
  value_json TEXT,
  PRIMARY KEY (run_id, metric_key),
  FOREIGN KEY (run_id) REFERENCES bt_run(run_id)
);

/**
 * 定时模拟回测 profile —— 一个策略 = 一个 profile = 一个确定性 run_id。
 *
 * ⚠️ latest_run_id **不加外键**：每次重跑会 replaceExisting 删除旧 run，
 *    若加 FK 会让「删除旧 run」被 profile 反向阻塞。
 */
CREATE TABLE IF NOT EXISTS simulation_profile (
  id TEXT PRIMARY KEY,
  strategy_id TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  label TEXT NOT NULL,
  start_date TEXT NOT NULL,
  initial_cash REAL NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  universe_mode TEXT NOT NULL DEFAULT 'fixed',
  benchmark_symbol TEXT NOT NULL DEFAULT 'sh510300',
  risk_free_rate REAL NOT NULL DEFAULT 0,
  run_id TEXT NOT NULL,
  display_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  latest_run_id TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  last_started_at TEXT,
  last_finished_at TEXT,
  last_error TEXT,
  last_end_date TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bt_equity_run_date ON bt_equity(run_id, date);
CREATE INDEX IF NOT EXISTS idx_bt_trade_run_date ON bt_trade(run_id, date);
CREATE INDEX IF NOT EXISTS idx_bt_round_trip_run ON bt_round_trip(run_id);
`;

export interface WriteRunOptions {
  /** 默认 now（ISO） */
  startedAt?: string;
  /** 默认 now（ISO） */
  finishedAt?: string;
  /** 指定 run_id（默认 UUID） */
  runId?: string;
  /** M3 归因行（`bt_attribution`）；不传则只写前 5 张表 */
  attribution?: readonly AttributionRow[];
  /**
   * 覆盖同 `runId` 的既有记录（M4 复现重跑用）。
   *
   * 删除顺序必须先子表后主表（`foreign_keys=ON`）；单事务内完成，失败整体回滚。
   */
  replaceExisting?: boolean;
}

/**
 * 归因行（`bt_attribution` 的扁平形态）。
 *
 * 归因模块（`attribution/`）产出的报告在落库前拍平成这些行，避免 store 依赖归因内部类型。
 */
export interface AttributionRow {
  /** `symbol` / `round_trip_id` / `exit_reason` / `month` / `year` / `branch_tag` / `bucket` */
  bucketType: string;
  bucketKey: string;
  /** 该桶净额 PnL（元） */
  pnl: number;
  /** pnl / totalPnl（0~1；totalPnl 为 0 时记 0） */
  contributionPct: number;
  tradeCount: number;
  detail?: Record<string, unknown>;
}

/** 寻优阶段（`legacy` 仅用于 M2 旧表迁移行） */
export type TrialPhase = 'baseline' | 'coarse' | 'fine' | 'stability' | 'legacy';

/** 一条寻优试次（`bt_trial` 的扁平形态） */
export interface TrialRecord {
  sweepId: string;
  trialId: string;
  phase: TrialPhase;
  seed: number;
  params: Record<string, number>;
  runId?: string | null;
  score: number | null;
  metrics?: Record<string, unknown> | null;
  status: 'ok' | 'failed' | 'legacy';
  createdAt?: string;
}

/** 定时模拟回测 profile 状态 */
export type SimulationProfileStatus = 'idle' | 'running' | 'success' | 'failed';

/** `simulation_profile` 的扁平形态 */
export interface SimulationProfileRecord {
  id: string;
  strategyId: string;
  strategyVersion: string;
  label: string;
  startDate: string;
  initialCash: number;
  params: Record<string, unknown>;
  universeMode: 'fixed' | 'weak' | 'dynamic';
  benchmarkSymbol: string;
  riskFreeRate: number;
  /** 每次重跑使用的确定性 run_id（避免每天累积独立 run） */
  runId: string;
  displayOrder: number;
  enabled: boolean;
  latestRunId: string | null;
  status: SimulationProfileStatus;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastError: string | null;
  lastEndDate: string | null;
  createdAt: string;
  updatedAt: string;
}

/** profile seed（内置策略的固定起点） */
export interface SimulationProfileSeed {
  id: string;
  strategyId: string;
  strategyVersion: string;
  label: string;
  startDate: string;
  initialCash: number;
  params?: Record<string, unknown>;
  universeMode: 'fixed' | 'weak' | 'dynamic';
  benchmarkSymbol: string;
  riskFreeRate?: number;
  displayOrder: number;
}

/** 内置模拟回测策略：一个策略一条 profile */
export const DEFAULT_SIMULATION_PROFILES: readonly SimulationProfileSeed[] = [
  {
    id: 'wufu-rotation',
    strategyId: 'wufu-rotation',
    strategyVersion: '5.2.0-m3',
    label: '五福轮动',
    startDate: '2023-01-03',
    initialCash: 500_000,
    params: {
      commissionRate: 0.00006,
      minCommission: 0.2,
      slippageRate: 0.0015,
    },
    universeMode: 'dynamic',
    benchmarkSymbol: 'sh510300',
    riskFreeRate: 0,
    displayOrder: 1,
  },
  {
    id: 'dualmomentum',
    strategyId: 'dualmomentum',
    strategyVersion: 'das-3.3',
    label: '双动量轮动',
    startDate: '2023-01-03',
    initialCash: 500_000,
    params: {
      commissionRate: 0.00006,
      minCommission: 0.2,
      slippageRate: 0.001,
    },
    universeMode: 'fixed',
    benchmarkSymbol: 'sh000300',
    riskFreeRate: 0,
    displayOrder: 2,
  },
];

/** `bt_run` 的扁平形态 */
export interface BacktestRunRecord {
  runId: string;
  strategyId: string;
  strategyVersion: string;
  strategyName: string;
  params: Record<string, unknown>;
  startDate: string;
  endDate: string;
  initialCash: number;
  universeMode: string;
  priceMode: string;
  benchmarkSymbol: string;
  rules: Record<string, unknown>;
  suspension: Record<string, unknown>;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface BacktestEquityRow {
  date: string;
  equity: number;
  cash: number;
  riskMv: number;
  cashMv: number;
  benchmarkClose: number | null;
  benchmarkStale: boolean;
  drawdownRatio: number;
  exposure: number;
}

export interface BacktestTradeRow {
  seq: number;
  date: string;
  symbol: string;
  side: string;
  qty: number;
  price: number;
  fee: number;
  slippageCost: number;
  reason: string;
}

export interface BacktestRoundTripRow {
  seq: number;
  symbol: string;
  openDate: string;
  closeDate: string;
  qty: number;
  pnl: number;
  returnPct: number;
  exitReason: string;
  proceeds: number;
}

export interface BacktestSkippedRow {
  seq: number;
  date: string;
  symbol: string;
  side: string;
  qty: number;
  reason: string;
  detail: string | null;
}

export interface BacktestAttributionRecord {
  bucketType: string;
  bucketKey: string;
  contributionPct: number;
  pnl: number;
  tradeCount: number;
  detail: Record<string, unknown> | null;
}

/** profile 列表用：run 元信息 + 指标（不含逐日净值/成交） */
export interface BacktestRunSummary {
  run: BacktestRunRecord;
  metrics: Record<string, unknown>;
}

/** profile 详情用：完整 run bundle */
export interface BacktestRunBundle extends BacktestRunSummary {
  equity: BacktestEquityRow[];
  trades: BacktestTradeRow[];
  roundTrips: BacktestRoundTripRow[];
  skipped: BacktestSkippedRow[];
  attribution: BacktestAttributionRecord[];
}

/** 回测库句柄 */
export class BacktestStore {
  private readonly db: Database.Database;

  constructor(dbPath: string = resolveBacktestDbPath()) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA_SQL);
    // 既有库（M2 建的）没有 benchmark_stale：只加列 → ALTER TABLE ADD COLUMN（AGENTS.md DDL 判据）
    this.ensureColumn('bt_equity', 'benchmark_stale', 'INTEGER NOT NULL DEFAULT 0');
    // M4：bt_run 增加时点池名称兜底计数
    this.ensureColumn('bt_run', 'universe_stats_json', 'TEXT');
    // M4：bt_run 记录实际生效的池子口径（策略参数里已移除 divisor/topN）
    this.ensureColumn('bt_run', 'universe_params_json', 'TEXT');
    // M4：bt_trial 从 M2 的旧形态（trial_id PK / param_json / 无 sweep_id）重建为寻优形态
    this.migrateTrialTable();
  }

  /**
   * `bt_trial` 幂等重建（改主键/约束必须重建，`ALTER` 做不到 —— AGENTS.md DDL 判据）。
   *
   * 旧表（M2 建）：`trial_id PK, run_id NOT NULL, param_json, score, metrics_json, created_at`
   * 新表：`(sweep_id, trial_id)` 联合主键 + `phase/seed/status`
   *
   * 旧行不可映射（无 sweep/phase/seed）⇒ sweep_id='legacy'、phase='legacy'、seed=0，保留证据不丢数据。
   */
  private migrateTrialTable(): void {
    const cols = this.db.prepare('PRAGMA table_info(bt_trial)').all() as { name: string }[];
    if (cols.some((c) => c.name === 'sweep_id')) return;

    const tx = this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE bt_trial_m4 (
          sweep_id TEXT NOT NULL,
          trial_id TEXT NOT NULL,
          phase TEXT NOT NULL,
          seed INTEGER NOT NULL,
          params_json TEXT NOT NULL,
          run_id TEXT,
          score REAL,
          metrics_json TEXT,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (sweep_id, trial_id)
        );
        INSERT INTO bt_trial_m4 (sweep_id, trial_id, phase, seed, params_json, run_id, score, metrics_json, status, created_at)
          SELECT 'legacy', trial_id, 'legacy', 0, param_json, run_id, score, metrics_json, 'legacy', created_at
            FROM bt_trial;
        DROP TABLE bt_trial;
        ALTER TABLE bt_trial_m4 RENAME TO bt_trial;
      `);
    });
    tx();
  }

  /** 幂等加列（`CREATE TABLE IF NOT EXISTS` 对已存在的表不生效，故走 PRAGMA + ALTER） */
  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (cols.some((c) => c.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  close(): void {
    this.db.close();
  }

  /**
   * 确保内置 profile 存在；并对空 `latest_run_id` 回填最近一次成功 run。
   *
   * 幂等语义（2026-12-12 owner 决定）：种子托管字段 `initial_cash` / `params_json`
   * 对**存量**内置 profile 也同步到种子值——否则早期部署的 profile 永远停留在旧种子
   * （如 params={}、10 万），费率/资金基线与代码内置口径不一致。当前 profile 仅内置、
   * 不可编辑（INV-S9-10），不存在用户已调整参数被覆盖的问题；若将来开放编辑须先修订此处。
   * 其余字段（status/latest_run_id/enabled/起点/基准等）一律不动，不静默启用已禁用 profile。
   */
  seedSimulationProfiles(seeds: readonly SimulationProfileSeed[] = DEFAULT_SIMULATION_PROFILES): void {
    const now = new Date().toISOString();
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO simulation_profile (
         id, strategy_id, strategy_version, label, start_date, initial_cash, params_json,
         universe_mode, benchmark_symbol, risk_free_rate, run_id, display_order, enabled,
         status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'idle', ?, ?)`,
    );
    // 存量同步：仅当与种子值不一致时更新种子托管字段（幂等，重复 seed 不再写库）。
    // ⚠️ 本同步**无条件覆盖** initial_cash/params_json 的现值（含手工改过的值）——
    // 当前 profile 仅内置不可编辑（INV-S9-10）前提下成立；若将来开放后台/CLI 编辑，
    // 必须先移除本同步或引入 user_modified 标志，否则用户配置会在启动 seed 时被静默重置。
    const syncSeedParams = this.db.prepare(
      `UPDATE simulation_profile
          SET initial_cash = ?, params_json = ?, updated_at = ?
        WHERE id = ? AND (initial_cash != ? OR params_json != ?)`,
    );
    const backfill = this.db.prepare(
      `UPDATE simulation_profile
          SET latest_run_id = ?, last_end_date = ?, last_finished_at = ?,
              status = 'success', strategy_version = ?, updated_at = ?
        WHERE id = ? AND latest_run_id IS NULL`,
    );
    const latestRun = this.db.prepare(
      `SELECT run_id, end_date, finished_at, created_at, strategy_version
         FROM bt_run
        WHERE strategy_id = ? AND status = 'success'
        ORDER BY COALESCE(finished_at, created_at) DESC, created_at DESC
        LIMIT 1`,
    );

    const tx = this.db.transaction(() => {
      for (const seed of seeds) {
        const paramsJson = JSON.stringify(seed.params ?? {});
        insert.run(
          seed.id,
          seed.strategyId,
          seed.strategyVersion,
          seed.label,
          seed.startDate,
          seed.initialCash,
          paramsJson,
          seed.universeMode,
          seed.benchmarkSymbol,
          seed.riskFreeRate ?? 0,
          `sim-${seed.id}`,
          seed.displayOrder,
          now,
          now,
        );
        syncSeedParams.run(seed.initialCash, paramsJson, now, seed.id, seed.initialCash, paramsJson);
        const latest = latestRun.get(seed.strategyId) as
          | {
              run_id: string;
              end_date: string;
              finished_at: string | null;
              created_at: string;
              strategy_version: string;
            }
          | undefined;
        if (latest) {
          backfill.run(
            latest.run_id,
            latest.end_date,
            latest.finished_at ?? latest.created_at,
            latest.strategy_version,
            now,
            seed.id,
          );
        }
      }
    });
    tx();
  }

  listSimulationProfiles(): SimulationProfileRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, strategy_id, strategy_version, label, start_date, initial_cash, params_json,
                universe_mode, benchmark_symbol, risk_free_rate, run_id, display_order, enabled,
                latest_run_id, status, last_started_at, last_finished_at, last_error,
                last_end_date, created_at, updated_at
           FROM simulation_profile
          ORDER BY display_order, id`,
      )
      .all() as SimulationProfileRow[];
    return rows.map(mapSimulationProfile);
  }

  getSimulationProfile(id: string): SimulationProfileRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, strategy_id, strategy_version, label, start_date, initial_cash, params_json,
                universe_mode, benchmark_symbol, risk_free_rate, run_id, display_order, enabled,
                latest_run_id, status, last_started_at, last_finished_at, last_error,
                last_end_date, created_at, updated_at
           FROM simulation_profile WHERE id = ?`,
      )
      .get(id) as SimulationProfileRow | undefined;
    return row ? mapSimulationProfile(row) : null;
  }

  markSimulationProfileRunning(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE simulation_profile
            SET status = 'running', last_started_at = ?, last_finished_at = NULL,
                last_error = NULL, updated_at = ?
          WHERE id = ?`,
      )
      .run(now, now, id);
  }

  markSimulationProfileSuccess(
    id: string,
    options: { runId: string; endDate: string; strategyVersion?: string },
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE simulation_profile
            SET status = 'success', latest_run_id = ?, last_end_date = ?, last_finished_at = ?,
                last_error = NULL, strategy_version = COALESCE(?, strategy_version), updated_at = ?
          WHERE id = ?`,
      )
      .run(options.runId, options.endDate, now, options.strategyVersion ?? null, now, id);
  }

  markSimulationProfileFailed(id: string, error: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE simulation_profile
            SET status = 'failed', last_finished_at = ?, last_error = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(now, error.slice(0, 2000), now, id);
  }

  /** 服务重启后，把遗留的 running 标记为 failed（任务进程已不可能继续向本进程回报） */
  recoverInterruptedSimulationRuns(): number {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE simulation_profile
            SET status = 'failed', last_finished_at = ?, last_error = '任务进程中断（服务重启）', updated_at = ?
          WHERE status = 'running'`,
      )
      .run(now, now);
    return result.changes;
  }

  /** 读 run 元信息 + 指标（列表页用，避免拉取逐日净值） */
  getBacktestRunSummary(runId: string): BacktestRunSummary | null {
    const row = this.db
      .prepare(
        `SELECT run_id, strategy_id, strategy_version, strategy_name, params_json, start_date,
                end_date, initial_cash, universe_mode, price_mode, benchmark_symbol, rules_json,
                suspension_json, status, started_at, finished_at, created_at
           FROM bt_run WHERE run_id = ?`,
      )
      .get(runId) as BacktestRunRow | undefined;
    if (!row) return null;
    return { run: mapBacktestRun(row), metrics: this.readMetrics(runId) };
  }

  /** 读完整 run bundle（详情页用） */
  getBacktestRunBundle(runId: string): BacktestRunBundle | null {
    const summary = this.getBacktestRunSummary(runId);
    if (!summary) return null;

    const equity = this.db
      .prepare(
        `SELECT date, equity, cash, risk_mv, cash_mv, benchmark_close, benchmark_stale,
                drawdown_ratio, exposure
           FROM bt_equity WHERE run_id = ? ORDER BY date`,
      )
      .all(runId) as BacktestEquityRowRaw[];
    const tradeRows = this.db
      .prepare(
        `SELECT seq, date, symbol, side, qty, price, fee, slippage_cost, reason
           FROM bt_trade WHERE run_id = ? ORDER BY seq`,
      )
      .all(runId) as BacktestTradeRowRaw[];
    const roundTrips = this.db
      .prepare(
        `SELECT seq, symbol, open_date, close_date, qty, pnl, return_pct, exit_reason, proceeds
           FROM bt_round_trip WHERE run_id = ? ORDER BY seq`,
      )
      .all(runId) as BacktestRoundTripRowRaw[];
    const skipped = this.db
      .prepare(
        `SELECT seq, date, symbol, side, qty, reason, detail
           FROM bt_skipped WHERE run_id = ? ORDER BY seq`,
      )
      .all(runId) as BacktestSkippedRow[];
    const attribution = this.db
      .prepare(
        `SELECT bucket_type, bucket_key, contribution_pct, pnl, trade_count, detail_json
           FROM bt_attribution WHERE run_id = ? ORDER BY bucket_type, bucket_key`,
      )
      .all(runId) as BacktestAttributionRowRaw[];

    return {
      ...summary,
      equity: equity.map((r) => ({
        date: r.date,
        equity: r.equity,
        cash: r.cash,
        riskMv: r.risk_mv,
        cashMv: r.cash_mv,
        benchmarkClose: r.benchmark_close,
        benchmarkStale: r.benchmark_stale === 1,
        drawdownRatio: r.drawdown_ratio,
        exposure: r.exposure,
      })),
      // bt_trade 列名是 slippage_cost，接口契约是 slippageCost —— 必须显式映射，
      // 否则前端读 trades[].slippageCost 为 undefined（费用列显示 —）。
      trades: tradeRows.map((r) => ({
        seq: r.seq,
        date: r.date,
        symbol: r.symbol,
        side: r.side,
        qty: r.qty,
        price: r.price,
        fee: r.fee,
        slippageCost: r.slippage_cost,
        reason: r.reason,
      })),
      roundTrips: roundTrips.map((r) => ({
        seq: r.seq,
        symbol: r.symbol,
        openDate: r.open_date,
        closeDate: r.close_date,
        qty: r.qty,
        pnl: r.pnl,
        returnPct: r.return_pct,
        exitReason: r.exit_reason,
        proceeds: r.proceeds,
      })),
      skipped,
      attribution: attribution.map((r) => ({
        bucketType: r.bucket_type,
        bucketKey: r.bucket_key,
        contributionPct: r.contribution_pct,
        pnl: r.pnl,
        tradeCount: r.trade_count,
        detail: parseJsonObject(r.detail_json),
      })),
    };
  }

  private readMetrics(runId: string): Record<string, unknown> {
    const rows = this.db
      .prepare('SELECT metric_key, value_num, value_json FROM bt_metric WHERE run_id = ?')
      .all(runId) as Array<{ metric_key: string; value_num: number | null; value_json: string | null }>;
    const metrics: Record<string, unknown> = {};
    for (const row of rows) {
      if (row.value_num !== null) {
        metrics[row.metric_key] = row.value_num;
        continue;
      }
      if (row.value_json === null) {
        metrics[row.metric_key] = null;
        continue;
      }
      try {
        metrics[row.metric_key] = JSON.parse(row.value_json) as unknown;
      } catch {
        metrics[row.metric_key] = row.value_json;
      }
    }
    return metrics;
  }

  /** 把一次回测结果整体写入（单事务；失败整体回滚，不留半拉子 run） */
  writeRun(result: BacktestResult, options: WriteRunOptions = {}): string {
    const runId = options.runId ?? randomUUID();
    const now = new Date().toISOString();
    const decisionTags: Record<string, unknown> = {};
    for (const d of result.decisions) {
      if (Object.keys(d.tags).length > 0) decisionTags[d.execDate] = d.tags;
    }

    const insertRun = this.db.prepare(
      `INSERT INTO bt_run (run_id, strategy_id, strategy_version, strategy_name, params_json,
         start_date, end_date, initial_cash, universe_mode, price_mode, benchmark_symbol,
         rules_json, suspension_json, decision_tags_json, universe_stats_json, universe_params_json, status,
         started_at, finished_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertEquity = this.db.prepare(
      `INSERT INTO bt_equity (run_id, date, equity, cash, risk_mv, cash_mv, benchmark_close,
         benchmark_stale, drawdown_ratio, exposure) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertTrade = this.db.prepare(
      `INSERT INTO bt_trade (run_id, seq, date, symbol, side, qty, price, fee, slippage_cost, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertRoundTrip = this.db.prepare(
      `INSERT INTO bt_round_trip (run_id, seq, symbol, open_date, close_date, qty, pnl, return_pct,
         exit_reason, proceeds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertMetric = this.db.prepare(
      `INSERT INTO bt_metric (run_id, metric_key, value_num, value_json) VALUES (?, ?, ?, ?)`,
    );
    const insertAttribution = this.db.prepare(
      `INSERT INTO bt_attribution (run_id, bucket_type, bucket_key, contribution_pct, pnl, trade_count,
         detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertSkipped = this.db.prepare(
      `INSERT INTO bt_skipped (run_id, seq, date, symbol, side, qty, reason, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const deleteExisting = () => {
      for (const table of [
        'bt_equity',
        'bt_trade',
        'bt_round_trip',
        'bt_attribution',
        'bt_skipped',
        'bt_metric',
      ]) {
        this.db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId);
      }
      this.db.prepare('DELETE FROM bt_run WHERE run_id = ?').run(runId);
    };

    const tx = this.db.transaction(() => {
      const meta = result.meta;
      if (options.replaceExisting) deleteExisting();
      insertRun.run(
        runId,
        meta.strategyId,
        meta.strategyVersion,
        meta.strategyName,
        JSON.stringify(meta.params),
        result.equity[0]?.date ?? meta.start,
        result.equity[result.equity.length - 1]?.date ?? meta.end,
        meta.initialCash,
        meta.universeMode,
        meta.priceMode,
        meta.benchmarkSymbol,
        JSON.stringify(meta.rules),
        JSON.stringify(meta.suspension),
        JSON.stringify(decisionTags),
        meta.universeStats ? JSON.stringify(meta.universeStats) : null,
        meta.universeParams ? JSON.stringify(meta.universeParams) : null,
        'success',
        options.startedAt ?? now,
        options.finishedAt ?? now,
        now,
      );

      for (const p of result.equity) {
        insertEquity.run(
          runId,
          p.date,
          p.equity,
          p.cash,
          p.riskMv,
          p.cashMv,
          p.benchmarkClose,
          p.benchmarkStale === true ? 1 : 0,
          p.drawdownRatio,
          p.exposure,
        );
      }

      result.trades.forEach((t, i) => {
        insertTrade.run(runId, i, t.date, t.symbol, t.side, t.qty, t.price, t.fee, t.slippageCost, t.reason);
      });

      result.roundTrips.forEach((rt, i) => {
        insertRoundTrip.run(
          runId,
          i,
          rt.symbol,
          rt.openDate,
          rt.closeDate,
          rt.qty,
          rt.pnl,
          rt.returnPct,
          rt.exitReason,
          rt.proceeds,
        );
      });

      const m = result.metrics as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(m)) {
        if (typeof value === 'number') {
          insertMetric.run(runId, key, value, null);
        } else if (value !== null && value !== undefined) {
          insertMetric.run(runId, key, null, JSON.stringify(value));
        }
      }

      for (const row of options.attribution ?? []) {
        insertAttribution.run(
          runId,
          row.bucketType,
          row.bucketKey,
          row.contributionPct,
          row.pnl,
          row.tradeCount,
          row.detail ? JSON.stringify(row.detail) : null,
        );
      }

      // M4 可观测性：跳过原因落库（此前只能靠进程内重跑取证）
      result.skipped.forEach((s, i) => {
        insertSkipped.run(runId, i, s.date, s.symbol, s.side, s.qty, s.reason, s.detail ?? null);
      });
    });

    tx();
    return runId;
  }

  /**
   * 写一条寻优试次（`bt_trial`）。
   *
   * 同 `(sweepId, trialId)` 已存在时先删后插（幂等重跑），保证同一 sweep 反复执行不炸主键。
   */
  writeTrial(record: TrialRecord): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM bt_trial WHERE sweep_id = ? AND trial_id = ?')
        .run(record.sweepId, record.trialId);
      this.db
        .prepare(
          `INSERT INTO bt_trial (sweep_id, trial_id, phase, seed, params_json, run_id, score,
             metrics_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.sweepId,
          record.trialId,
          record.phase,
          record.seed,
          JSON.stringify(record.params),
          record.runId ?? null,
          record.score,
          record.metrics ? JSON.stringify(record.metrics) : null,
          record.status,
          record.createdAt ?? new Date().toISOString(),
        );
    });
    tx();
  }

  /** 读某个 sweep 的全部试次（报告聚合用；按 selection score 降序） */
  listTrials(sweepId: string): TrialRecord[] {
    const rows = this.db
      .prepare(
        `SELECT sweep_id, trial_id, phase, seed, params_json, run_id, score, metrics_json, status, created_at
           FROM bt_trial WHERE sweep_id = ? ORDER BY score IS NULL, score DESC`,
      )
      .all(sweepId) as {
      sweep_id: string;
      trial_id: string;
      phase: string;
      seed: number;
      params_json: string;
      run_id: string | null;
      score: number | null;
      metrics_json: string | null;
      status: string;
      created_at: string;
    }[];
    return rows.map((r) => ({
      sweepId: r.sweep_id,
      trialId: r.trial_id,
      phase: r.phase as TrialPhase,
      seed: r.seed,
      params: JSON.parse(r.params_json) as Record<string, number>,
      runId: r.run_id,
      score: r.score,
      metrics: r.metrics_json ? (JSON.parse(r.metrics_json) as Record<string, unknown>) : null,
      status: r.status as TrialRecord['status'],
      createdAt: r.created_at,
    }));
  }

  /** 查询某个 run 的净值行数（单测/自检用） */
  countRows(
    table:
      'bt_run' | 'bt_equity' | 'bt_trade' | 'bt_round_trip' | 'bt_attribution' | 'bt_metric' | 'bt_skipped',
    runId?: string,
  ): number {
    const sql = runId
      ? `SELECT count(*) AS c FROM ${table} WHERE run_id = ?`
      : `SELECT count(*) AS c FROM ${table}`;
    const row = runId ? this.db.prepare(sql).get(runId) : this.db.prepare(sql).get();
    return Number((row as { c: number }).c);
  }
}

interface SimulationProfileRow {
  id: string;
  strategy_id: string;
  strategy_version: string;
  label: string;
  start_date: string;
  initial_cash: number;
  params_json: string;
  universe_mode: string;
  benchmark_symbol: string;
  risk_free_rate: number;
  run_id: string;
  display_order: number;
  enabled: number;
  latest_run_id: string | null;
  status: string;
  last_started_at: string | null;
  last_finished_at: string | null;
  last_error: string | null;
  last_end_date: string | null;
  created_at: string;
  updated_at: string;
}

interface BacktestRunRow {
  run_id: string;
  strategy_id: string;
  strategy_version: string;
  strategy_name: string;
  params_json: string;
  start_date: string;
  end_date: string;
  initial_cash: number;
  universe_mode: string;
  price_mode: string;
  benchmark_symbol: string;
  rules_json: string;
  suspension_json: string;
  status: string;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

interface BacktestEquityRowRaw {
  date: string;
  equity: number;
  cash: number;
  risk_mv: number;
  cash_mv: number;
  benchmark_close: number | null;
  benchmark_stale: number;
  drawdown_ratio: number;
  exposure: number;
}

interface BacktestTradeRowRaw {
  seq: number;
  date: string;
  symbol: string;
  side: string;
  qty: number;
  price: number;
  fee: number;
  slippage_cost: number;
  reason: string;
}

interface BacktestRoundTripRowRaw {
  seq: number;
  symbol: string;
  open_date: string;
  close_date: string;
  qty: number;
  pnl: number;
  return_pct: number;
  exit_reason: string;
  proceeds: number;
}

interface BacktestAttributionRowRaw {
  bucket_type: string;
  bucket_key: string;
  contribution_pct: number;
  pnl: number;
  trade_count: number;
  detail_json: string | null;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function mapSimulationProfile(row: SimulationProfileRow): SimulationProfileRecord {
  return {
    id: row.id,
    strategyId: row.strategy_id,
    strategyVersion: row.strategy_version,
    label: row.label,
    startDate: row.start_date,
    initialCash: row.initial_cash,
    params: parseJsonObject(row.params_json) ?? {},
    universeMode: row.universe_mode as SimulationProfileRecord['universeMode'],
    benchmarkSymbol: row.benchmark_symbol,
    riskFreeRate: row.risk_free_rate,
    runId: row.run_id,
    displayOrder: row.display_order,
    enabled: row.enabled === 1,
    latestRunId: row.latest_run_id,
    status: row.status as SimulationProfileStatus,
    lastStartedAt: row.last_started_at,
    lastFinishedAt: row.last_finished_at,
    lastError: row.last_error,
    lastEndDate: row.last_end_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapBacktestRun(row: BacktestRunRow): BacktestRunRecord {
  return {
    runId: row.run_id,
    strategyId: row.strategy_id,
    strategyVersion: row.strategy_version,
    strategyName: row.strategy_name,
    params: parseJsonObject(row.params_json) ?? {},
    startDate: row.start_date,
    endDate: row.end_date,
    initialCash: row.initial_cash,
    universeMode: row.universe_mode,
    priceMode: row.price_mode,
    benchmarkSymbol: row.benchmark_symbol,
    rules: parseJsonObject(row.rules_json) ?? {},
    suspension: parseJsonObject(row.suspension_json) ?? {},
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}
