/**
 * PA-05 / §13.4 —— 纸面 schema 隔离校验
 *
 * 覆盖：
 *   1) 建表幂等；
 *   2) 表 / 索引 / 触发器命名前缀；
 *   3) `paper_*` 与 `bt_*` 零交叉引用（外键 + 定义文本双路），且**反向能抓到违规**；
 *   4) `initial_cash` 不可变触发器真的 ABORT（D5）。
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  PAPER_TABLES,
  PaperSchemaError,
  assertPaperSchemaIsolation,
  createPaperSchema,
} from '../../src/services/backtest/store/paperSchema.js';

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  createPaperSchema(db);
  return db;
}

function masterSnapshot(db: Database.Database) {
  return db
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
    )
    .all();
}

/** 构造 T156 旧库形态：5 张 paper 表（`exit_reason` 列已 ALTER 加过、**无** CHECK）+ 存量数据 */
function seedT156LegacyPaperDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE paper_account (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      strategy_id TEXT NOT NULL,
      strategy_version TEXT NOT NULL,
      strategy_name TEXT NOT NULL,
      name TEXT NOT NULL,
      params_json TEXT NOT NULL,
      rules_json TEXT NOT NULL,
      fee_config_id INTEGER,
      fee_snapshot_json TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'shadow' CHECK (phase IN ('shadow', 'ledger')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'closed')),
      initial_cash REAL NOT NULL CHECK (initial_cash > 0),
      cash REAL NOT NULL CHECK (cash >= -0.01),
      start_date TEXT,
      ledger_start_date TEXT,
      last_decision_date TEXT,
      last_settled_date TEXT,
      benchmark_asset_code TEXT NOT NULL DEFAULT 'sh510300',
      is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (fee_config_id) REFERENCES paper_fee_config(id)
    );
    CREATE TABLE paper_position (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL,
      asset_code TEXT NOT NULL,
      qty REAL NOT NULL DEFAULT 0 CHECK (qty >= 0),
      avg_cost REAL NOT NULL DEFAULT 0 CHECK (avg_cost >= 0),
      cost_basis REAL NOT NULL DEFAULT 0 CHECK (cost_basis >= 0),
      closeable_qty REAL NOT NULL DEFAULT 0 CHECK (closeable_qty >= 0 AND closeable_qty <= qty),
      last_buy_date TEXT,
      last_price REAL,
      last_price_date TEXT,
      is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE (account_id, asset_code),
      FOREIGN KEY (account_id) REFERENCES paper_account(id)
    );
    CREATE TABLE paper_equity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL,
      trade_date TEXT NOT NULL,
      equity REAL NOT NULL CHECK (equity >= -0.01),
      cash REAL NOT NULL CHECK (cash >= -0.01),
      risk_mv REAL NOT NULL DEFAULT 0,
      cash_mv REAL NOT NULL DEFAULT 0,
      exposure REAL NOT NULL DEFAULT 0,
      benchmark_close REAL,
      benchmark_stale INTEGER NOT NULL DEFAULT 0 CHECK (benchmark_stale IN (0, 1)),
      drawdown_ratio REAL,
      stale_symbol_count INTEGER NOT NULL DEFAULT 0,
      is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE (account_id, trade_date),
      FOREIGN KEY (account_id) REFERENCES paper_account(id)
    );
    CREATE TABLE paper_fee_config (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      broker_name TEXT,
      name TEXT NOT NULL,
      commission_rate REAL NOT NULL DEFAULT 0.0001 CHECK (commission_rate >= 0 AND commission_rate <= 0.003),
      min_commission REAL NOT NULL DEFAULT 5 CHECK (min_commission >= 0 AND min_commission <= 100),
      stamp_duty_rate REAL NOT NULL DEFAULT 0 CHECK (stamp_duty_rate >= 0 AND stamp_duty_rate <= 0.001),
      transfer_fee_rate REAL NOT NULL DEFAULT 0 CHECK (transfer_fee_rate >= 0 AND transfer_fee_rate <= 0.001),
      slippage_rate REAL NOT NULL DEFAULT 0.0001 CHECK (slippage_rate >= 0 AND slippage_rate <= 0.02),
      lot_size INTEGER NOT NULL DEFAULT 100 CHECK (lot_size >= 1 AND lot_size <= 1000),
      min_notional REAL NOT NULL DEFAULT 10 CHECK (min_notional >= 0 AND min_notional <= 10000),
      price_limit_pct REAL NOT NULL DEFAULT 0.10 CHECK (price_limit_pct >= 0 AND price_limit_pct <= 0.5),
      is_system_default INTEGER NOT NULL DEFAULT 0 CHECK (is_system_default IN (0, 1)),
      is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
    CREATE TABLE paper_order (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL,
      signal_id TEXT NOT NULL,
      decision_date TEXT NOT NULL,
      trade_date TEXT NOT NULL,
      seq INTEGER NOT NULL,
      asset_code TEXT NOT NULL,
      intent_kind TEXT NOT NULL CHECK (intent_kind IN ('target', 'liquidate')),
      side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
      rebalance_mode TEXT NOT NULL CHECK (rebalance_mode IN ('replace', 'incremental')),
      target_weight REAL CHECK (target_weight IS NULL OR (target_weight >= 0 AND target_weight <= 1)),
      target_notional REAL NOT NULL DEFAULT 0 CHECK (target_notional >= 0),
      cutoff_equity REAL NOT NULL CHECK (cutoff_equity >= 0),
      intent_notional REAL NOT NULL DEFAULT 0 CHECK (intent_notional >= 0),
      status TEXT NOT NULL CHECK (status IN ('shadow', 'pending', 'noop', 'filled', 'unfilled', 'superseded')),
      filled_qty REAL NOT NULL DEFAULT 0 CHECK (filled_qty >= 0),
      fill_price REAL CHECK (fill_price IS NULL OR fill_price >= 0),
      filled_notional REAL NOT NULL DEFAULT 0 CHECK (filled_notional >= 0),
      fee REAL NOT NULL DEFAULT 0 CHECK (fee >= 0),
      slippage_cost REAL NOT NULL DEFAULT 0 CHECK (slippage_cost >= 0),
      unfilled_reason TEXT,
      unfilled_detail TEXT,
      is_replayed INTEGER NOT NULL DEFAULT 0 CHECK (is_replayed IN (0, 1)),
      settled_at TEXT,
      is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE (account_id, signal_id),
      UNIQUE (account_id, decision_date, asset_code),
      FOREIGN KEY (account_id) REFERENCES paper_account(id)
    );
  `);
  // T156 的旧 ALTER：无 CHECK、枚举仅到 `exit-of-backtest`
  db.exec('ALTER TABLE paper_order ADD COLUMN exit_reason TEXT');

  // 存量数据
  db.prepare(
    `INSERT INTO paper_account (
       id, user_id, strategy_id, strategy_version, strategy_name, name,
       params_json, rules_json, fee_snapshot_json, initial_cash, cash, benchmark_asset_code
     ) VALUES (1, 1, 's', 'v', 'n', 'a', '{}', '{}', '{}', 100, 100, 'sh510300')`,
  ).run();
  db.prepare(
    `INSERT INTO paper_order (
       account_id, signal_id, decision_date, trade_date, seq, asset_code,
       intent_kind, side, rebalance_mode, target_weight, target_notional,
       cutoff_equity, intent_notional, status, exit_reason
     ) VALUES (1, 'psig_1_2026-11-06_sh510300', '2026-11-06', '2026-11-09', 0, 'sh510300',
               'target', 'buy', 'replace', 1, 1000000, 1000000, 1000000, 'filled', 'rebalance')`,
  ).run();
  return db;
}

describe('paper schema', () => {
  it('建表幂等：连续两次 createPaperSchema 不产生 schema 差异', () => {
    const db = freshDb();
    // 第一次 `createPaperSchema` 会对 T156 旧库形态做一次性 `exit_reason` CHECK 表重建
    // （旧库无 CHECK、新枚举 `end-of-backtest` 等尚未套上）⇒ 建表后立刻取快照；
    // 之后必须完全幂等（含二次建表、隔离校验、索引/触发器补建全部稳定）。
    const before = masterSnapshot(db);
    createPaperSchema(db);
    expect(masterSnapshot(db)).toEqual(before);
    db.close();
  });

  it('表清单与约定完全一致（不多不少）', () => {
    const db = freshDb();
    const tables = (
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'paper_%'`).all() as {
        name: string;
      }[]
    )
      .map((r) => r.name)
      .sort();
    expect(tables).toEqual([...PAPER_TABLES].sort());
    db.close();
  });

  it('索引全部 idx_paper_ 前缀、触发器全部 trg_paper_ 前缀', () => {
    const db = freshDb();
    const indexes = (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'paper_%' AND sql IS NOT NULL`,
        )
        .all() as { name: string }[]
    ).map((r) => r.name);
    expect(indexes.length).toBeGreaterThan(0);
    for (const name of indexes) expect(name).toMatch(/^idx_paper_/);

    const triggers = (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name LIKE 'paper_%'`)
        .all() as { name: string }[]
    ).map((r) => r.name);
    expect(triggers.length).toBeGreaterThan(0);
    for (const name of triggers) expect(name).toMatch(/^trg_paper_/);
    db.close();
  });

  it('外键双路断言：paper_* 与 bt_* 之间零引用（含回测表存在时）', () => {
    const db = freshDb();
    // 同一文件里再建 bt_* 表，模拟 D1 的同库共存
    db.exec(`
      CREATE TABLE bt_run (id INTEGER PRIMARY KEY, strategy_id TEXT);
      CREATE TABLE bt_equity (id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES bt_run(id));
      CREATE INDEX idx_bt_equity_run ON bt_equity(run_id);
    `);
    expect(() => assertPaperSchemaIsolation(db)).not.toThrow();
    db.close();
  });

  it('能抓到「paper 表外键指向 bt 表」的违规', () => {
    const db = freshDb();
    db.exec(`
      CREATE TABLE bt_run (id INTEGER PRIMARY KEY);
      ALTER TABLE paper_equity ADD COLUMN evil_run_id INTEGER REFERENCES bt_run(id);
    `);
    expect(() => assertPaperSchemaIsolation(db)).toThrow(PaperSchemaError);
    db.close();
  });

  it('能抓到「bt 表引用 paper 表」的反向违规', () => {
    const db = freshDb();
    db.exec(
      `CREATE TABLE bt_evil (id INTEGER PRIMARY KEY, account_id INTEGER REFERENCES paper_account(id));`,
    );
    expect(() => assertPaperSchemaIsolation(db)).toThrow(/禁止交叉引用|paper_/);
    db.close();
  });

  it('能抓到视图同时引用两套前缀', () => {
    const db = freshDb();
    db.exec(`
      CREATE TABLE bt_run (id INTEGER PRIMARY KEY);
      CREATE VIEW v_evil AS SELECT * FROM paper_account JOIN bt_run ON 1 = 1;
    `);
    expect(() => assertPaperSchemaIsolation(db)).toThrow(PaperSchemaError);
    db.close();
  });

  it('能抓到索引未用 idx_paper_ 前缀', () => {
    const db = freshDb();
    db.exec(`CREATE INDEX bad_paper_idx ON paper_account (cash);`);
    expect(() => assertPaperSchemaIsolation(db)).toThrow(/idx_paper_/);
    db.close();
  });

  it('能抓到表白名单外的新增 paper 表', () => {
    const db = freshDb();
    db.exec(`CREATE TABLE paper_bogus (id INTEGER PRIMARY KEY);`);
    expect(() => assertPaperSchemaIsolation(db)).toThrow(/表清单/);
    db.close();
  });

  it('exit_reason CHECK 迁移幂等：旧库形态（T156 无 CHECK 枚举）建表后重建到新 CHECK，且二次建表零差异', () => {
    const db = seedT156LegacyPaperDb();

    // 第一次建表 ⇒ 触发一次性重建（新 CHECK）
    createPaperSchema(db);
    const afterFirst = masterSnapshot(db);
    // 数据保留（迁移不丢行）
    const row = db
      .prepare('SELECT exit_reason FROM paper_order WHERE signal_id = ?')
      .get('psig_1_2026-11-06_sh510300') as { exit_reason: string | null };
    expect(row.exit_reason).toBe('rebalance');
    // 新 CHECK 生效：合法值通过
    db.prepare(
      `INSERT INTO paper_order (
         account_id, signal_id, decision_date, trade_date, seq, asset_code,
         intent_kind, side, rebalance_mode, target_weight, target_notional,
         cutoff_equity, intent_notional, status, exit_reason
       ) VALUES (1, 'psig_1_2026-11-07_sh510500', '2026-11-07', '2026-11-09', 1, 'sh510500',
                 'liquidate', 'sell', 'replace', 0, 0, 1000000, 500000, 'filled', 'end-of-backtest')`,
    ).run();
    // 非法值被 CHECK 拒绝
    expect(() =>
      db
        .prepare(
          `UPDATE paper_order SET exit_reason = 'bogus-reason' WHERE signal_id = 'psig_1_2026-11-06_sh510300'`,
        )
        .run(),
    ).toThrow(/CHECK/);

    // 第二次建表 ⇒ 完全幂等（零差异）
    createPaperSchema(db);
    expect(masterSnapshot(db)).toEqual(afterFirst);
    db.close();
  });

  it('exit_reason 重建是原子的：事务内任一步失败 ⇒ 旧表原样保留、不产生半拉子状态', () => {
    const db = seedT156LegacyPaperDb();

    // 占掉 `paper_order_new` 这个名字（CREATE TABLE 非 IF NOT EXISTS 会失败），
    // 让重建事务在第一步就抛错，验证「任一步失败 ⇒ 整体回滚、旧表原样保留」。
    db.exec('CREATE TABLE paper_order_new (id INTEGER PRIMARY KEY AUTOINCREMENT, evil INTEGER)');

    expect(() => createPaperSchema(db)).toThrow(); // 重建事务失败（paper_order_new 已被占用）

    // 原子性断言：失败后旧表 `paper_order` 必须原样保留（行还在、`exit_reason` 仍是旧形态）
    const row = db
      .prepare('SELECT exit_reason FROM paper_order WHERE signal_id = ?')
      .get('psig_1_2026-11-06_sh510300') as { exit_reason: string | null };
    expect(row.exit_reason).toBe('rebalance'); // 数据没丢
    const stillOld = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'paper_order'`)
      .get() as { sql: string | null };
    expect(stillOld.sql ?? '').not.toContain("'end-of-backtest'"); // 没被重建（无新 CHECK）
    expect((db.prepare(`SELECT COUNT(*) AS n FROM paper_order`).get() as { n: number }).n).toBe(1);

    // 清理占位表后，重建可以成功（幂等可重入）
    db.exec('DROP TABLE paper_order_new');
    createPaperSchema(db);
    const after = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'paper_order'`)
      .get() as { sql: string | null };
    expect(after.sql ?? '').toContain("'end-of-backtest'"); // 重建成功、新 CHECK 生效
    db.close();
  });

  it('D5：initial_cash 建户后不可变（触发器 ABORT）', () => {
    const db = freshDb();
    db.prepare(
      `INSERT INTO paper_account (
         user_id, strategy_id, strategy_version, strategy_name, name,
         params_json, rules_json, fee_snapshot_json, initial_cash, cash
       ) VALUES (1, 's', 'v', 'n', 'a', '{}', '{}', '{}', 100, 100)`,
    ).run();
    expect(() => db.prepare(`UPDATE paper_account SET initial_cash = 200 WHERE id = 1`).run()).toThrow(
      /immutable/,
    );
    // 不改该列的正常更新不受影响
    expect(() => db.prepare(`UPDATE paper_account SET cash = 50 WHERE id = 1`).run()).not.toThrow();
    db.close();
  });
});
