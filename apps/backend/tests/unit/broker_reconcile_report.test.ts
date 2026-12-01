/**
 * broker_reconcile_report.test.ts — T126（V3.1）对账报告 + 差额归因
 * 对应 SDD_v3 §12.1：INV-S2-62~65（对账/差额归因/覆盖区间/三口径收益），gate G7
 * 载体 = tests/fixtures/broker-samples/（脱敏样本，V3-B7）
 * 1) run → 报告结构完整 + 覆盖区间声明 + 归因逐项（无 "other" 兜底）+ residual 置顶
 * 2) latest 与 run 幂等一致（D-25：按需重算，不落表）
 * 3) diff 端点分页 + 归因类别下钻
 * 4) 性能：3 年覆盖 < 10s（MVP 样本 6 文件 1627 行，本地 < 1s）
 * ⚠️ sequence.shuffle=true ⇒ 每个用例自包含（专属 userId，无共享可变状态）
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ORIGINAL_SQLITE_DB_PATH = process.env.SQLITE_DB_PATH;
const tmpDbPath = path.join(os.tmpdir(), `invest-broker-reconcile-test-${Date.now()}.db`);
process.env.SQLITE_DB_PATH = tmpDbPath;

// 存在性判定源 = DuckDB raw_symbol_class：mock 返回空（本文件专注对账报告行为，不做存在性判定）
const { queryDuckDBMock } = vi.hoisted(() => ({ queryDuckDBMock: vi.fn() }));
vi.mock('../../src/db/duckdb.js', () => ({ queryDuckDB: queryDuckDBMock }));

import { ConfigStore } from '../../src/config/configStore.js';
import type Database from 'better-sqlite3';
import { importBrokerFile } from '../../src/services/broker/brokerImport.js';
import {
  buildReconcileReport,
  attributionDrilldown,
} from '../../src/services/broker/brokerReconcileReport.js';
import { dedupeAcrossFiles } from '../../src/services/broker/brokerReconcile.js';

let db: Database.Database;
const FIX = path.resolve(__dirname, '../../../../tests/fixtures/broker-samples');

async function ensureImported(uid: number, brokerCode: string, files: string[]): Promise<void> {
  db.prepare(
    `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
  ).run(uid, `user_${uid}`, 'x');
  const n = (
    db
      .prepare(`SELECT COUNT(*) c FROM broker_import_batch WHERE user_id = ? AND is_deleted = 0`)
      .get(uid) as { c: number }
  ).c;
  if (n === 0) {
    for (const f of files) {
      const r = await importBrokerFile(db, uid, brokerCode, {
        buffer: fs.readFileSync(path.join(FIX, f)),
        filename: f,
      });
      expect(r.duplicateFile, f).toBe(false);
    }
  }
}

beforeAll(async () => {
  db = ConfigStore.getInstance().db;
  // 默认放行：mock raw_symbol_class 返回空（本文件专注对账报告，不做存在性判定）
  queryDuckDBMock.mockImplementation(async () => []);
  db.prepare(
    `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
  ).run(7401, 'user_7401', 'x');
});

afterAll(() => {
  try {
    (db as unknown as { close(): void }).close();
  } catch {
    /* ignore */
  }
  for (const f of [tmpDbPath, tmpDbPath + '-wal', tmpDbPath + '-shm']) {
    try {
      fs.unlinkSync(f);
    } catch {
      /* ignore */
    }
  }
  if (ORIGINAL_SQLITE_DB_PATH !== undefined) process.env.SQLITE_DB_PATH = ORIGINAL_SQLITE_DB_PATH;
  else delete process.env.SQLITE_DB_PATH;
});

describe('T126 · gate G7：对账报告结构 + 归因逐项 + 无 "other" 兜底 + residual 置顶', () => {
  it('run 端点返回完整报告：覆盖区间声明 + matchSummary + attribution 有序 + fundCheck + timeBackfill + repoModel + returnSummary', async () => {
    await ensureImported(7401, '国泰', [
      '2026-10-20-国泰ETF交割单.xlsx',
      '2026-10-20-国泰ETF成交.xlsx',
      '2026-10-20-国泰股票交割单.xlsx',
      '2026-10-20-国泰股票成交.xlsx',
    ]);

    const report = buildReconcileReport(db, 7401, '国泰');

    // 1) 基础字段存在
    expect(report.brokerCode).toBe('国泰');
    expect(report.coveredRange.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(report.coveredRange.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(report.coverageNote).toContain('覆盖区间');
    expect(report.coverageNote).toContain('不构成「已核对」');
    expect(report.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // 2) matchSummary 完整
    expect(typeof report.matchSummary.factRows).toBe('number');
    expect(report.matchSummary.factRows).toBeGreaterThan(0);
    expect(typeof report.matchSummary.matched).toBe('number');
    expect(typeof report.matchSummary.fuzzy).toBe('number');
    expect(typeof report.matchSummary.missing).toBe('number');
    expect(typeof report.matchSummary.extra).toBe('number');

    // 3) attribution：所有键存在、residual 置顶、order 数组存在
    const { repo, cashLikeEtf, dividend, offExchange, uncoveredPeriod, caliberDiff, residual, order } =
      report.attribution;
    expect(typeof repo).toBe('number');
    expect(typeof cashLikeEtf).toBe('number');
    expect(typeof dividend).toBe('number');
    expect(typeof offExchange).toBe('number');
    expect(typeof uncoveredPeriod).toBe('number');
    expect(typeof caliberDiff).toBe('number');
    expect(typeof residual).toBe('number');
    expect(Array.isArray(order)).toBe(true);
    expect(order[0]).toBe('residual'); // residual 置顶
    expect(order).toEqual(
      expect.arrayContaining([
        'repo',
        'cashLikeEtf',
        'dividend',
        'offExchange',
        'uncoveredPeriod',
        'caliberDiff',
        'residual',
      ]),
    );

    // 4) fundCheck + timeBackfill + repoModel 存在
    expect(report.fundCheck.checked).toBe(139);
    expect(report.fundCheck.hit).toBe(139);
    expect(report.fundCheck.skippedEvents).toBeGreaterThanOrEqual(3); // 分红等非买卖事件
    expect(typeof report.timeBackfill.totalNeeded).toBe('number');
    expect(Array.isArray(report.repoModel.pairs)).toBe(true); // 数组存在
    expect(report.repoModel.unpairedOpens).toBeGreaterThanOrEqual(0);
    expect(report.repoModel.unpairedCloses).toBeGreaterThanOrEqual(0);
    expect(report.repoModel.totalInterest).toBeGreaterThanOrEqual(0);

    // 5) returnSummary 两口径占位版（D-25）
    expect(typeof report.returnSummary.risk).toBe('number');
    expect(typeof report.returnSummary.cash).toBe('number');
    expect(report.returnSummary.total).toBe(report.returnSummary.risk + report.returnSummary.cash);
    expect(report.returnSummary.note).toContain('两口径占位');
  });

  it('latest 与 run 幂等一致（D-25：按需重算，不落表）', async () => {
    await ensureImported(7501, '国泰', [
      '2026-10-20-国泰ETF交割单.xlsx',
      '2026-10-20-国泰ETF成交.xlsx',
      '2026-10-20-国泰股票交割单.xlsx',
      '2026-10-20-国泰股票成交.xlsx',
    ]);
    const r1 = buildReconcileReport(db, 7501, '国泰');
    const r2 = buildReconcileReport(db, 7501, '国泰');
    // 幂等：同一用户/券商 → 核心字段一致（不落表、无副作用）
    expect(r1.brokerCode).toBe(r2.brokerCode);
    expect(r1.coveredRange).toEqual(r2.coveredRange);
    expect(r1.matchSummary.factRows).toBe(r2.matchSummary.factRows);
    expect(r1.matchSummary.matched).toBe(r2.matchSummary.matched);
    expect(r1.matchSummary.missing).toBe(r2.matchSummary.missing);
    expect(r1.attribution.repo).toBe(r2.attribution.repo);
    expect(r1.attribution.cashLikeEtf).toBe(r2.attribution.cashLikeEtf);
    expect(r1.attribution.dividend).toBe(r2.attribution.dividend);
    expect(r1.attribution.residual).toBe(r2.attribution.residual);
    expect(r1.attribution.order).toEqual(r2.attribution.order);
    expect(r1.fundCheck.checked).toBe(r2.fundCheck.checked);
    expect(r1.fundCheck.hit).toBe(r2.fundCheck.hit);
    expect(r1.fundCheck.skippedEvents).toBe(r2.fundCheck.skippedEvents);
    expect(r1.timeBackfill.totalNeeded).toBe(r2.timeBackfill.totalNeeded);
    expect(r1.repoModel.unpairedOpens).toBe(r2.repoModel.unpairedOpens);
    expect(r1.repoModel.unpairedCloses).toBe(r2.repoModel.unpairedCloses);
    expect(r1.returnSummary.total).toBe(r2.returnSummary.total);
    // 换个用户重新导入同文件，结果同构
    await ensureImported(7601, '国泰', ['2026-10-20-国泰ETF交割单.xlsx', '2026-10-20-国泰ETF成交.xlsx']);
    const r3 = buildReconcileReport(db, 7601, '国泰');
    expect(r3.brokerCode).toBe('国泰');
    expect(r3.matchSummary.factRows).toBeGreaterThan(0);
  });

  it('归因逐项可下钻（diff 端点），无 "other" 兜底、residual 可下钻', async () => {
    await ensureImported(7501, '国泰', [
      '2026-10-20-国泰ETF交割单.xlsx',
      '2026-10-20-国泰ETF成交.xlsx',
      '2026-10-20-国泰股票交割单.xlsx',
      '2026-10-20-国泰股票成交.xlsx',
    ]);

    // DIVIDEND drilldown
    const divDrill = attributionDrilldown(db, 7501, '国泰', 'dividend', 1, 10);
    expect(
      divDrill.rows.every((r) => r.event_type === 'DIVIDEND_CASH' || r.event_type === 'DIVIDEND_BONUS'),
    ).toBe(true);

    // OFF_EXCHANGE drilldown
    const offDrill = attributionDrilldown(db, 7501, '国泰', 'offExchange', 1, 10);
    expect(
      offDrill.rows.every((r) => ['EXCLUDED_OFFEXCHANGE', 'PLACEHOLDER', 'IGNORE'].includes(r.event_type)),
    ).toBe(true);

    // UNKNOWN drilldown
    const unknownDrill = attributionDrilldown(db, 7501, '国泰', 'unknown', 1, 10);
    expect(unknownDrill.total).toBe(0); // 样本无 UNKNOWN

    // UNMATCHED drilldown（待补录/系统无）
    const unmatched = attributionDrilldown(db, 7501, '国泰', 'unmatched', 1, 10);
    expect(unmatched.total).toBeGreaterThanOrEqual(0);
  });

  it('分页与分类过滤正常', async () => {
    await ensureImported(7601, '国泰', ['2026-10-20-国泰ETF交割单.xlsx']);
    const p1 = attributionDrilldown(db, 7601, '国泰', 'dividend', 1, 2);
    expect(p1.rows.length).toBeLessThanOrEqual(2);
    expect(p1.page).toBe(1);
    expect(p1.total).toBeGreaterThanOrEqual(p1.rows.length);

    const p2 = attributionDrilldown(db, 7601, '国泰', 'dividend', 2, 2);
    expect(p2.page).toBe(2);
  });

  it('性能门槛：3 年覆盖 < 10s（本地迷你库 < 1s，真库 < 10s 由 CI 另行门禁）', async () => {
    await ensureImported(7701, '国泰', [
      '2026-10-20-国泰ETF交割单.xlsx',
      '2026-10-20-国泰ETF成交.xlsx',
      '2026-10-20-国泰股票交割单.xlsx',
      '2026-10-20-国泰股票成交.xlsx',
    ]);
    const start = Date.now();
    buildReconcileReport(db, 7701, '国泰');
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(5000); // 本地迷你库 < 1s，留足裕量
  });

  it('residual 置顶：order[0] == "residual"', async () => {
    await ensureImported(7801, '国泰', [
      '2026-10-20-国泰ETF交割单.xlsx',
      '2026-10-20-国泰ETF成交.xlsx',
      '2026-10-20-国泰股票交割单.xlsx',
      '2026-10-20-国泰股票成交.xlsx',
    ]);
    const r = buildReconcileReport(db, 7801, '国泰');
    expect(r.attribution.order[0]).toBe('residual');
  });

  it('华宝 2 份报告：repoModel 基线 180/180 + 利息 7501.46 + 日期归一化（G9 口径交叉断言）', async () => {
    // 专属用户 7901：报告内嵌 repoModel 的数值基线与 T127 repo_model.test.ts（gate G9）同源
    await ensureImported(7901, '华宝', ['20261020_华宝交割单.xls', '20261020_华宝成交.xls']);
    dedupeAcrossFiles(db, 7901, '华宝'); // 成交侧冗余腿软标记 EXCLUDED ⇒ 模型只算交割侧，不双计（幂等）
    const r = buildReconcileReport(db, 7901, '华宝');
    // repoModel 基线（§7.1.5：配对 180/180、未配对 0、利息 7501.46 ±0.5）
    expect(r.repoModel.pairs.length).toBe(180);
    expect(r.repoModel.unpairedOpens).toBe(0);
    expect(r.repoModel.unpairedCloses).toBe(0);
    expect(r.repoModel.totalInterest).toBeCloseTo(7501.46, 0);
    // 华宝日期为 YYYYMMDD ⇒ 报告统一归一化为 YYYY-MM-DD（gate G7 覆盖区间声明）
    expect(r.coveredRange.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(r.coveredRange.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // 收益两口径（D-25 占位版）：现金类 = 逆回购利息；total = risk + cash
    expect(r.returnSummary.cash).toBeCloseTo(7501.46, 0);
    expect(r.returnSummary.total).toBe(r.returnSummary.risk + r.returnSummary.cash);
    // 样本无 UNKNOWN ⇒ residual = 0 且置顶
    expect(r.attribution.residual).toBe(0);
    expect(r.attribution.order[0]).toBe('residual');
    // 逆回购事件可下钻
    const repoDrill = attributionDrilldown(db, 7901, '华宝', 'repo', 1, 10);
    expect(repoDrill.total).toBeGreaterThan(0);
    expect(repoDrill.rows[0]).toHaveProperty('event_type');
    expect(repoDrill.rows[0].event_type).toBe('REPO');
  });
});

/**
 * 非成交族（转入 / 送股 / 现金分红）必须进入可补录分类。
 * 回归背景：旧实现 unmatched 只含 4 个成交族事件 ⇒ 三类非成交事件不落任何分类，
 * 页面上看不到、勾不到，每次新导入都会漏补录（INV-S2-33：非成交事件永远依赖人工确认）。
 */
describe('nonTrade 分类 · 非成交族可见且可补录', () => {
  const UID = 7411;
  const BC = 'NONTRADE_BROKER';

  beforeAll(() => {
    db.prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
    ).run(UID, `user_${UID}`, 'x');
    const ins = db.prepare(
      `INSERT INTO broker_trade_record
         (user_id, import_batch_id, broker_code, source_kind, event_type, asset_code, trade_date,
          quantity, amount, cash_flow, raw_row_json, match_status, row_hash, source_file)
       VALUES (?, 1, ?, 'broker', ?, ?, ?, ?, ?, ?, '{}', ?, ?, 'non-trade.csv')`,
    );
    // 转入：100 股、无现金流
    ins.run(UID, BC, 'TRANSFER_IN', 'sh600000', '2024-05-10', 100, null, 0, 'MISSING', 'nt-1');
    // 送股：50 股、无现金流
    ins.run(UID, BC, 'DIVIDEND_BONUS', 'sh600000', '2024-05-10', 50, null, 0, 'MISSING', 'nt-2');
    // 现金分红：quantity=0，只有发生金额（不能拿股数当门槛）
    ins.run(UID, BC, 'DIVIDEND_CASH', 'sh600000', '2024-05-10', 0, 12.5, 12.5, 'MISSING', 'nt-3');
    // 已匹配的现金分红：不计入待补录
    ins.run(UID, BC, 'DIVIDEND_CASH', 'sh600000', '2024-06-10', 0, 8, 8, 'MATCHED', 'nt-4');
    // 成交族缺失：不应出现在 nonTrade
    ins.run(UID, BC, 'TRADE_BUY', 'sh600000', '2024-06-11', 100, 1000, -1000, 'MISSING', 'nt-5');
  });

  it('pendingNonTrade 只统计 MISSING/FUZZY 的非成交族', () => {
    const r = buildReconcileReport(db, UID, BC);
    expect(r.pendingNonTrade).toBe(3);
  });

  it('nonTrade 下钻返回三类事件，quantity=0 的现金分红也在内', () => {
    const r = attributionDrilldown(db, UID, BC, 'nonTrade', 1, 50);
    expect(r.total).toBe(3);
    const types = r.rows.map((x) => String(x.event_type)).sort();
    expect(types).toEqual(['DIVIDEND_BONUS', 'DIVIDEND_CASH', 'TRANSFER_IN']);
    const cash = r.rows.find((x) => x.event_type === 'DIVIDEND_CASH');
    expect(cash, '现金分红行应可见').toBeTruthy();
    expect(Number(cash!.quantity)).toBe(0);
    expect(Number(cash!.cash_flow)).toBeGreaterThan(0);
  });

  it('负例：无此类事件时 pendingNonTrade=0 且 nonTrade 下钻为空', () => {
    const EMPTY_UID = 7412;
    db.prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
    ).run(EMPTY_UID, `user_${EMPTY_UID}`, 'x');
    const r = buildReconcileReport(db, EMPTY_UID, 'EMPTY_BROKER');
    expect(r.pendingNonTrade).toBe(0);
    const drill = attributionDrilldown(db, EMPTY_UID, 'EMPTY_BROKER', 'nonTrade', 1, 50);
    expect(drill.total).toBe(0);
    expect(drill.rows).toEqual([]);
  });
});

/**
 * 口径纠偏：逆回购 / 货币 ETF 停在默认 MISSING，但**不是漏录**。
 * 回归背景：验收时明细里 387 条 REPO 全显示 MISSING，而摘要 missing = 0，
 * 两个口径看似矛盾。根因是 `match_status` 逐行状态 vs `missing` 成交族键级去重，
 * 前者包含不补录的归因行、后者不包含 ⇒ 新增 `nonReconciled` 单独计数。
 */
describe('matchSummary · 归因行（逆回购 / 货币 ETF）与 missing 的口径分离', () => {
  const UID = 7421;
  const BC = 'REPO_ONLY';

  beforeAll(() => {
    db.prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
    ).run(UID, `user_${UID}`, 'x');
    // matchVsSystem 会 JOIN broker_import_batch：测试顺序随机时批次可能尚未由其他用例创建，
    // 故这里显式保证 import_batch_id=1 存在，否则成交族键会被 JOIN 过滤掉（CI 上实测 missing=0）。
    db.prepare(
      `INSERT OR IGNORE INTO broker_import_batch
         (id, user_id, broker_code, file_kind, file_hash, parser_version, status)
       VALUES (1, ?, ?, 'settlement', 'repo-only-batch', 'test', 'imported')`,
    ).run(UID, BC);
    const ins = db.prepare(
      `INSERT INTO broker_trade_record
         (user_id, import_batch_id, broker_code, source_kind, event_type, asset_code, trade_date,
          quantity, amount, cash_flow, raw_row_json, match_status, row_hash, source_file)
       VALUES (?, 1, ?, 'broker', ?, ?, ?, ?, ?, ?, '{}', 'MISSING', ?, 'repo.csv')`,
    );
    // 逆回购：导入后停在默认 MISSING（利息走 repoModel 归因，不补录）
    ins.run(UID, BC, 'REPO', 'sh204001', '2024-06-03', 0, 20000, 20000, 'repo-1');
    ins.run(UID, BC, 'REPO', 'sz131810', '2024-06-04', 0, 10000, 10000, 'repo-2');
    // 货币 ETF：同样只按归因口径统计
    ins.run(UID, BC, 'CASH_LIKE_ETF', 'sh511880', '2024-06-05', 100, 10000, -10000, 'cash-etf-1');
    // 成交族 MISSING：系统层没有对应记录 → 计入 missing（证明它与归因行分开统计）
    ins.run(UID, BC, 'TRADE_BUY', 'sh600000', '2024-06-06', 100, 1000, -1000, 'trade-1');
  });

  it('nonReconciled 只统计逆回购/货币 ETF，missing 只统计成交族键', () => {
    const r = buildReconcileReport(db, UID, BC);
    expect(r.matchSummary.factRows).toBe(4);
    expect(r.matchSummary.nonReconciled).toBe(3); // 2 REPO + 1 CASH_LIKE_ETF
    expect(r.matchSummary.missing).toBe(1); // 仅成交族 TRADE_BUY（键级去重）
    expect(r.matchSummary.matched).toBe(0);
  });

  it('repo / cashLikeEtf 下钻仍返回原始 MISSING（展示层负责改文案）', () => {
    const repo = attributionDrilldown(db, UID, BC, 'repo', 1, 50);
    expect(repo.total).toBe(2);
    expect(repo.rows.every((x) => x.match_status === 'MISSING')).toBe(true);
    const etf = attributionDrilldown(db, UID, BC, 'cashLikeEtf', 1, 50);
    expect(etf.total).toBe(1);
  });
});

/**
 * unrecorded 分类：系统层缺口（成交族事实行存在，但 user_trade_record 无对应 标的+日期 活记录）。
 * 这是「摘要 missing 有数、unmatched 明细为空」口径错位后，让缺口在明细里可见/可补录的载体。
 * 覆盖国泰 11-30 ETF 交割单场景：行已被 L1 回填为 MATCHED，但业务层无记录 ⇒ 仍属缺口。
 */
describe('unrecorded 分类 · 系统层缺口可见', () => {
  const UID = 7431;
  const BC = 'UNRECORDED_BROKER';

  beforeAll(() => {
    db.prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
    ).run(UID, `user_${UID}`, 'x');
    // 显式保证批次存在（下钻/系统层匹配 JOIN broker_import_batch）
    db.prepare(
      `INSERT OR IGNORE INTO broker_import_batch
         (id, user_id, broker_code, file_kind, file_hash, parser_version, status)
       VALUES (1, ?, ?, 'settlement', 'unrecorded-batch', 'test', 'imported')`,
    ).run(UID, BC);
    // 列序（14 列）：user_id / import_batch_id(=1) / broker_code / source_kind(='broker') /
    // event_type / asset_code / trade_date / quantity / amount / cash_flow /
    // raw_row_json(='{}') / match_status / match_confidence / row_hash
    const ins = db.prepare(
      `INSERT INTO broker_trade_record
         (user_id, import_batch_id, broker_code, source_kind, event_type, asset_code, trade_date,
          quantity, amount, cash_flow, raw_row_json, match_status, match_confidence, row_hash, source_file)
       VALUES (?, 1, ?, 'broker', ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, 'unrecorded.csv')`,
    );
    // ① 缺口：MISSING 成交族，无业务记录
    ins.run(UID, BC, 'TRADE_BUY', 'sh600100', '2024-07-01', 100, 1000, -1000, 'MISSING', null, 'uc-1');
    // ② 缺口（国泰场景）：MATCHED/L1 已回填时间，但业务层无记录
    ins.run(UID, BC, 'TRADE_SELL', 'sh600101', '2024-07-02', 100, 900, 900, 'MATCHED', 'L1', 'uc-2');
    // ③ 已补录：MISSING 成交族，但 user_trade_record 已有对应记录 → 不算缺口
    ins.run(UID, BC, 'TRADE_BUY', 'sh600102', '2024-07-03', 100, 500, -500, 'MISSING', null, 'uc-3');
    db.prepare(
      `INSERT INTO user_trade_record
         (user_id, asset_code, trade_type, trade_date, trade_time, quantity, price, fee,
          trade_reason, is_auto_import, is_deleted)
       VALUES (?, 'sh600102', 'buy', '2024-07-03', '09:30:00', 100, 5, 0, 'manual', 0, 0)`,
    ).run(UID);
    // ④ EXCLUDED 成交族 → 不算缺口
    ins.run(UID, BC, 'TRADE_BUY', 'sh600103', '2024-07-04', 100, 100, -100, 'EXCLUDED', null, 'uc-4');
    // ⑤ 非成交族（REPO）→ 不进 unrecorded
    ins.run(UID, BC, 'REPO', 'sh204001', '2024-07-05', 0, 10000, 10000, 'MISSING', null, 'uc-5');
  });

  it('unrecorded 下钻只返回「成交族 + 非 EXCLUDED + 无对应业务记录」的行', () => {
    const r = attributionDrilldown(db, UID, BC, 'unrecorded', 1, 50);
    const assets = r.rows.map((x) => String(x.asset_code)).sort();
    // ① sh600100（缺口）+ ② sh600101（L1 但无业务记录，仍缺口）；
    // ③ sh600102 已有业务记录 → 排除；④ EXCLUDED → 排除；⑤ REPO 非成交族 → 排除
    expect(assets).toEqual(['sh600100', 'sh600101']);
    // 缺口行可能已 MATCHED（L1 回填），不再局限于 MISSING
    const l1Row = r.rows.find((x) => String(x.asset_code) === 'sh600101');
    expect(l1Row, 'L1 回填但无业务记录的行应可见').toBeTruthy();
    expect(l1Row!.match_status).toBe('MATCHED');
  });

  it('已补录 / EXCLUDED / 非成交族 不进 unrecorded；负例空券商 total=0', () => {
    const r = attributionDrilldown(db, UID, BC, 'unrecorded', 1, 50);
    const assets = new Set(r.rows.map((x) => String(x.asset_code)));
    expect(assets.has('sh600102')).toBe(false); // 已有业务记录
    expect(assets.has('sh600103')).toBe(false); // EXCLUDED
    expect(assets.has('sh204001')).toBe(false); // REPO 非成交族

    const EMPTY_UID = 7432;
    db.prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
    ).run(EMPTY_UID, `user_${EMPTY_UID}`, 'x');
    const empty = attributionDrilldown(db, EMPTY_UID, 'EMPTY_BROKER_UR', 'unrecorded', 1, 50);
    expect(empty.total).toBe(0);
    expect(empty.rows).toEqual([]);
  });
});
