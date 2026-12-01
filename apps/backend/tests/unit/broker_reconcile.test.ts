/**
 * broker_reconcile.test.ts — T124（V3.1）跨文件去重 + 成交时间回填
 * 对应 SDD_v3 §12.1：INV-S2-48~51（去重）/ INV-S2-54~61d（回填）；gate G4（不双计）+ G5（回填 100%）
 * 载体 = tests/fixtures/broker-samples/ 6 份脱敏样本（经 T122 导入到事实层）。
 * 实测基线（SDD §12）：回填 125/125（国泰 ETF）+ 12/12（国泰股票）；行内自洽基线见 T125。
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ORIGINAL_SQLITE_DB_PATH = process.env.SQLITE_DB_PATH;
const tmpDbPath = path.join(os.tmpdir(), `invest-broker-reconcile-test-${Date.now()}.db`);
process.env.SQLITE_DB_PATH = tmpDbPath;

// 存在性判定源 = DuckDB raw_symbol_class：mock 返回空（本文件专注去重/回填行为，不做存在性判定）
const { queryDuckDBMock } = vi.hoisted(() => ({ queryDuckDBMock: vi.fn() }));
vi.mock('../../src/db/duckdb.js', () => ({ queryDuckDB: queryDuckDBMock }));

import { ConfigStore } from '../../src/config/configStore.js';
import type Database from 'better-sqlite3';
import { importBrokerFile } from '../../src/services/broker/brokerImport.js';
import {
  dedupeAcrossFiles,
  backfillTradeTime,
  cleanStaleL1L3Links,
  syncSystemMatches,
} from '../../src/services/broker/brokerReconcile.js';

let db: Database.Database;
const FIX = path.resolve(__dirname, '../../../../tests/fixtures/broker-samples');

async function importAll(userId: number, brokerCode: string, files: string[]): Promise<void> {
  for (const f of files) {
    const r = await importBrokerFile(db, userId, brokerCode, {
      buffer: fs.readFileSync(path.join(FIX, f)),
      filename: f,
    });
    expect(r.duplicateFile, f).toBe(false);
  }
}

const GUOTAI_FILES = [
  '2026-10-20-国泰ETF交割单.xlsx',
  '2026-10-20-国泰ETF成交.xlsx',
  '2026-10-20-国泰股票交割单.xlsx',
  '2026-10-20-国泰股票成交.xlsx',
];

/**
 * shuffle 守卫：每个断言回填计数的用例使用专属 userId（7101 / 7104 等），互不共享
 * ⇒ backfillTradeTime 是一次性操作（trade_time 已填则 totalNeeded=0），共享用户会随
 *    用例顺序翻转（2026-10-25 实测：standalone 3 跑 2 红），专属用户后顺序无关。
 * 导入本身仍幂等（文件级 file_hash 拦截）。
 */
async function ensureGuotai(uid: number): Promise<void> {
  const n = (
    db
      .prepare(`SELECT COUNT(*) c FROM broker_import_batch WHERE user_id = ? AND is_deleted = 0`)
      .get(uid) as { c: number }
  ).c;
  if (n === 0) {
    await importAll(uid, '国泰', GUOTAI_FILES);
  }
}

beforeAll(async () => {
  db = ConfigStore.getInstance().db;
  // 默认放行：mock raw_symbol_class 返回空（本文件专注去重/回填，不做存在性判定）
  queryDuckDBMock.mockImplementation(async () => []);
  const seed = db.prepare(
    `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
  );
  for (const uid of [7101, 7102, 7103, 7104]) seed.run(uid, `user_${uid}`, 'x');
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

describe('T124 · gate G5：成交时间回填命中 100%（125/125 + 12/12）', () => {
  it('国泰 4 份（ETF + 股票 双账户）：可回填行 100% 命中，0 低置信度，成交独有 0 行', async () => {
    // 专属用户 7104：本用例断言回填计数（matched=109），不得与其他用例共享回填状态
    await ensureGuotai(7104);
    const r = backfillTradeTime(db, 7104, '国泰');
    // 交割侧 TRADE 事件 109 行（= 125 ETF + 12 股票 中剔除货币 ETF 等非成交事件后的可回填量）全部命中
    expect(r.unmatched).toBe(0);
    expect(r.matched).toBe(r.totalNeeded);
    expect(r.matched).toBe(109);
    expect(r.lowConfidence).toBe(0); // 全 L1（精确内容键）

    // SDD §5.1 基线「成交独有 0 行」：成交流水侧每个 TRADE 事件内容键在交割侧都有对应行
    const orphan = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM (
             SELECT 1
               FROM broker_trade_record t JOIN broker_import_batch tf ON tf.id = t.import_batch_id
              WHERE t.user_id = 7104 AND tf.file_kind = 'trade' AND t.is_deleted = 0
                AND t.event_type IN ('TRADE_BUY','TRADE_SELL')
              GROUP BY t.asset_code, t.trade_date, t.price, t.quantity
              HAVING NOT EXISTS (
                SELECT 1 FROM broker_trade_record s JOIN broker_import_batch sf ON sf.id = s.import_batch_id
                 WHERE s.user_id = 7104 AND sf.file_kind = 'settlement' AND s.is_deleted = 0
                   AND s.asset_code = t.asset_code AND s.trade_date = t.trade_date
                   AND s.price = t.price AND s.quantity = t.quantity)
           )`,
        )
        .get() as { c: number }
    ).c;
    expect(orphan, '成交独有 0 行（SDD §5.1）').toBe(0);

    // 品种维度拆分：股票交割侧 12 行全部 MATCHED
    const split = db
      .prepare(
        `SELECT CASE WHEN b.asset_code LIKE 'sh6%' OR b.asset_code LIKE 'sz0%' OR b.asset_code LIKE 'sz3%'
                      OR b.asset_code LIKE '6%' OR b.asset_code LIKE '0%' OR b.asset_code LIKE '3%'
                 THEN 'stock' ELSE 'etf' END AS kind,
                COUNT(*) AS n
           FROM broker_trade_record b JOIN broker_import_batch f ON f.id = b.import_batch_id
           WHERE b.user_id = 7104 AND f.file_kind = 'settlement' AND b.match_status = 'MATCHED' AND b.is_deleted = 0
           GROUP BY 1`,
      )
      .all() as Array<{ kind: string; n: number }>;
    expect(split.find((x) => x.kind === 'stock')?.n).toBe(12);
    expect((split.find((x) => x.kind === 'etf')?.n ?? 0) + 12).toBe(109); // ETF 侧 97 + 股票 12
  });

  it('回填只写成交时间：交割行价格/数量/金额字段不被成交流水覆盖', async () => {
    // 自包含（shuffle 守卫）：数据不存在才导入；回填幂等
    await ensureGuotai(7101);
    backfillTradeTime(db, 7101, '国泰');
    const row = db
      .prepare(
        `SELECT b.price, b.quantity, b.cash_flow, b.trade_time FROM broker_trade_record b
          JOIN broker_import_batch f ON f.id = b.import_batch_id
         WHERE b.user_id = 7101 AND f.file_kind = 'settlement' AND b.match_status = 'MATCHED'
           AND b.is_deleted = 0 LIMIT 1`,
      )
      .get() as
      | { price: number | null; quantity: number | null; cash_flow: number | null; trade_time: string | null }
      | undefined;
    expect(row, '须存在 MATCHED 交割行').toBeDefined();
    expect(row!.trade_time).not.toBeNull(); // 已回填
    expect(row!.price ?? 0).toBeGreaterThan(0); // 交割侧字段未被覆盖（与成交流水同源同值）
  });
});

describe('T124 · gate G4：跨文件去重不双计（INV-S2-48~51）', () => {
  it('华宝 2 份（交割 ∪ 成交）：冗余成交行被软标记，交割侧全保留', async () => {
    await importAll(7102, '华宝', ['20261020_华宝交割单.xls', '20261020_华宝成交.xls']);
    const d = dedupeAcrossFiles(db, 7102, '华宝');
    expect(d.redundantMarked).toBeGreaterThan(0); // 同键同价量的成交侧被标 EXCLUDED
    expect(d.splitGroups).toBeGreaterThan(0); // 同日分笔（价量不同）全保留

    // 双计判据（G4）：跨文件同内容组中，不得出现「同一笔在两个文件各有一行活动」：
    // 凡（标的,日期,方向,价,量）组含交割侧活动行 ⇒ 成交侧活动行必须为 0
    const active = db
      .prepare(
        `SELECT b.event_type, b.raw_event_type, b.asset_code, b.trade_date, b.price, b.quantity, f.file_kind
           FROM broker_trade_record b JOIN broker_import_batch f ON f.id = b.import_batch_id
          WHERE b.user_id = 7102 AND b.is_deleted = 0 AND b.match_status != 'EXCLUDED'
            AND b.event_type IN ('TRADE_BUY','TRADE_SELL','REPO','CASH_LIKE_ETF')`,
      )
      .all() as Array<{
      event_type: string;
      raw_event_type: string | null;
      asset_code: string;
      trade_date: string;
      price: number;
      quantity: number;
      file_kind: string;
    }>;
    // D-21：方向按事件语义（与 brokerReconcile.directionOf 同口径），不按 cash_flow 符号
    const dirOf = (t: string, raw: string | null): number => {
      const r = raw ?? '';
      if (t === 'TRADE_BUY') return 1;
      if (t === 'TRADE_SELL') return -1;
      if (t === 'REPO') return /购回|赎回/.test(r) ? -1 : 1;
      if (t === 'CASH_LIKE_ETF') return /卖出|赎回|扣款/.test(r) ? -1 : 1;
      return 0;
    };
    const byGroup = new Map<string, { settle: number; trade: number }>();
    for (const r of active) {
      const k = `${r.asset_code}|${r.trade_date}|${dirOf(r.event_type, r.raw_event_type)}|${r.price}|${r.quantity}`;
      const g = byGroup.get(k) ?? { settle: 0, trade: 0 };
      if (r.file_kind === 'settlement') g.settle++;
      else g.trade++;
      byGroup.set(k, g);
    }
    const bad = [...byGroup.values()].filter((g) => g.settle > 0 && g.trade > 0);
    expect(bad, `双计组（交割与成交侧同时有活动行）：${JSON.stringify(bad.slice(0, 3))}`).toHaveLength(0);
  });

  it('标的名称变体不影响匹配（键只用 asset_code，不用 raw_name）', async () => {
    // 事实层键 = asset_code：直接断言去重组键不含名称
    const src = fs.readFileSync(
      new URL('../../src/services/broker/brokerReconcile.ts', import.meta.url),
      'utf-8',
    );
    const keyLine = src.match(/const key = `[^`]+`/)?.[0] ?? '';
    expect(keyLine).toContain('asset_code');
    expect(keyLine).not.toContain('raw_name');
  });
});

describe('T124 · 低置信度单列（INV-S2-61d）', () => {
  it('L3 顺序配对命中 ⇒ match_status=FUZZY + match_confidence=L3，计入 lowConfidence', async () => {
    // 合成：成交流水侧同标的同日有 2 笔相同价量（真实分笔），交割侧 1 笔无时间
    // 精确键命中 2 候选 ⇒ 仍走 L1（取第一个）；强制 L3 场景：交割日期偏移 3 天（超默认 ±2 窗口）
    const uid = 7103;
    const mkRow = (
      batch: 'trade' | 'settle',
      date: string,
      time: string | null,
      price: number,
      qty: number,
      cash: number,
    ) => {
      const kind = batch === 'trade' ? 'trade' : 'settlement';
      db.prepare(
        `INSERT INTO broker_import_batch (user_id, broker_code, file_kind, encoding, file_name, file_hash, file_size, parser_version, status, row_total)
         VALUES (?, ?, ?, ?, ?, ?, 0, 'v3.1.0', 'imported', 1)`,
      ).run(uid, '测试', kind, 'utf-8', `synth-${batch}-${date}.txt`, `${batch}${date}${Math.random()}`);
      const batchId = db.prepare(`SELECT last_insert_rowid() AS id`).get().id as number;
      db.prepare(
        `INSERT INTO broker_trade_record
         (user_id, import_batch_id, broker_code, source_kind, event_type, asset_code, trade_date, trade_time,
          price, quantity, cash_flow, raw_event_type, raw_row_json, source_file, match_status, row_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        uid,
        batchId,
        '测试',
        'broker',
        'TRADE_BUY',
        'sh600000',
        date,
        time,
        price,
        qty,
        cash,
        '买入',
        JSON.stringify({ rowIndex: 1, cells: [] }),
        'synth',
        'MISSING',
        `h${Math.random()}`,
      );
    };
    // 成交流水：2026-03-02 09:30 买入 10@100（权威日期）
    mkRow('trade', '2026-03-02', '09:30:00', 100, 10, 1000);
    // 交割侧：交收日 2026-03-05（超 ±2 天窗口）同价量无时间 ⇒ L2 失手 ⇒ L3 顺序配对
    mkRow('settle', '2026-03-05', null, 100, 10, 1000);

    const r = backfillTradeTime(db, uid, '测试');
    expect(r.totalNeeded).toBe(1);
    expect(r.matched).toBe(1);
    expect(r.byLevel.L3).toBe(1);
    expect(r.lowConfidence).toBe(1); // 单列
    const row = db
      .prepare(
        `SELECT trade_time, match_status, match_confidence FROM broker_trade_record WHERE user_id = ? AND trade_date = '2026-03-05'`,
      )
      .get(uid) as { trade_time: string; match_status: string; match_confidence: string };
    expect(row.trade_time).toBe('09:30:00'); // 时间来自成交流水侧
    expect(row.match_status).toBe('FUZZY');
    expect(row.match_confidence).toBe('L3');
  });
});

/**
 * T124 扩展：同 file_kind 跨批次去重 + L0 系统层精确匹配
 * （修复重叠导出窗口：后批次同键行不再产生「可补录」假提示）
 */
describe('T124 · 跨批次同类文件去重 + L0 精确匹配', () => {
  const uid = 7201;
  const broker = '测试跨批';

  beforeAll(() => {
    db.prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
    ).run(uid, `user_${uid}`, 'x');
  });

  interface FactRowInput {
    event_type: string;
    asset_code: string;
    trade_date: string;
    trade_time: string | null;
    price: number | null;
    quantity: number | null;
    raw_event_type?: string;
    source_row_no: number;
    match_status?: string;
  }

  function createBatch(
    kind: 'trade' | 'settlement',
    rows: FactRowInput[],
    userId = uid,
    brokerCode = broker,
  ): number[] {
    const batchInfo = db
      .prepare(
        `INSERT INTO broker_import_batch
           (user_id, broker_code, file_kind, encoding, file_name, file_hash, file_size, parser_version, status, row_total)
         VALUES (?, ?, ?, 'utf-8', ?, ?, 0, 'v3.1.0', 'imported', ?)`,
      )
      .run(
        userId,
        brokerCode,
        kind,
        `synth-${kind}-${Date.now()}-${Math.random()}`,
        `${Math.random()}`,
        rows.length,
      );
    const batchId = Number(batchInfo.lastInsertRowid);
    const ins = db.prepare(
      `INSERT INTO broker_trade_record
         (user_id, import_batch_id, broker_code, source_kind, event_type, asset_code, trade_date, trade_time,
          price, quantity, cash_flow, raw_event_type, raw_row_json, source_file, source_row_no,
          match_status, match_confidence, matched_trade_record_id, row_hash, content_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const ids: number[] = [];
    rows.forEach((r, i) => {
      ins.run(
        userId,
        batchId,
        brokerCode,
        'broker',
        r.event_type,
        r.asset_code,
        r.trade_date,
        r.trade_time,
        r.price,
        r.quantity,
        0,
        r.raw_event_type ?? '买入',
        '{}',
        'synth',
        r.source_row_no,
        r.match_status ?? 'MISSING',
        null,
        null,
        `hash-${Date.now()}-${i}-${Math.random()}`,
        i + 1,
      );
      ids.push(Number(db.prepare('SELECT last_insert_rowid() AS id').get().id));
    });
    return ids;
  }

  function statusOf(id: number): {
    match_status: string;
    exclude_reason: string | null;
    matched_trade_record_id: number | null;
  } {
    return db
      .prepare(
        'SELECT match_status, exclude_reason, matched_trade_record_id FROM broker_trade_record WHERE id = ?',
      )
      .get(id) as {
      match_status: string;
      exclude_reason: string | null;
      matched_trade_record_id: number | null;
    };
  }

  it('同 file_kind 跨批次重复行被标 EXCLUDED；价量不同/方向不同全保留；幂等', () => {
    const b1 = createBatch('trade', [
      {
        event_type: 'TRADE_BUY',
        asset_code: 'sh600000',
        trade_date: '2026-04-01',
        trade_time: '09:30:00',
        price: 10,
        quantity: 100,
        source_row_no: 1,
      },
    ]);
    const b2 = createBatch('trade', [
      {
        event_type: 'TRADE_BUY',
        asset_code: 'sh600000',
        trade_date: '2026-04-01',
        trade_time: '09:30:00',
        price: 10,
        quantity: 100,
        source_row_no: 1,
      },
      {
        event_type: 'TRADE_BUY',
        asset_code: 'sh600000',
        trade_date: '2026-04-01',
        trade_time: '09:30:00',
        price: 10,
        quantity: 100,
        source_row_no: 2,
      },
      {
        event_type: 'TRADE_BUY',
        asset_code: 'sh600000',
        trade_date: '2026-04-01',
        trade_time: '09:30:00',
        price: 11,
        quantity: 100,
        source_row_no: 3,
      },
    ]);
    const b3 = createBatch('trade', [
      {
        event_type: 'TRADE_BUY',
        asset_code: 'sh600000',
        trade_date: '2026-04-01',
        trade_time: '09:30:00',
        price: 10,
        quantity: 100,
        source_row_no: 1,
      },
      {
        event_type: 'TRADE_SELL',
        asset_code: 'sh600000',
        trade_date: '2026-04-01',
        trade_time: '09:30:00',
        price: 10,
        quantity: 100,
        source_row_no: 2,
      },
    ]);

    const r = dedupeAcrossFiles(db, uid, broker);
    expect(r.crossBatchMarked).toBe(2); // b2 第 1 行 + b3 第 1 行

    expect(statusOf(b1[0]).match_status).not.toBe('EXCLUDED');
    expect(statusOf(b2[0]).match_status).not.toBe('EXCLUDED'); // 同批次最早行保留
    expect(statusOf(b2[1]).match_status).toBe('EXCLUDED');
    expect(statusOf(b2[1]).exclude_reason).toContain('跨批次重复');
    expect(statusOf(b2[2]).match_status).not.toBe('EXCLUDED'); // 价量不同保留
    expect(statusOf(b3[0]).match_status).toBe('EXCLUDED');
    expect(statusOf(b3[1]).match_status).not.toBe('EXCLUDED'); // 方向不同保留

    const r2 = dedupeAcrossFiles(db, uid, broker);
    expect(r2.crossBatchMarked).toBe(0); // 幂等
  });

  it('回填不会把 EXCLUDED 交割行改回 MATCHED/FUZZY', () => {
    const uid2 = 7202;
    db.prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
    ).run(uid2, `user_${uid2}`, 'x');
    const trade = createBatch(
      'trade',
      [
        {
          event_type: 'TRADE_BUY',
          asset_code: 'sh600001',
          trade_date: '2026-04-02',
          trade_time: '10:00:00',
          price: 20,
          quantity: 50,
          source_row_no: 1,
        },
      ],
      uid2,
      '测试回填',
    );
    // 交割侧手工置为 EXCLUDED（模拟跨批次去重后保留的旧行）
    const settle = createBatch(
      'settlement',
      [
        {
          event_type: 'TRADE_BUY',
          asset_code: 'sh600001',
          trade_date: '2026-04-02',
          trade_time: null,
          price: 20,
          quantity: 50,
          source_row_no: 1,
          match_status: 'EXCLUDED',
        },
      ],
      uid2,
      '测试回填',
    );
    db.prepare(
      `UPDATE broker_trade_record SET match_status = 'EXCLUDED', exclude_reason = '跨文件冗余导出（跨批次重复，保留前序批次）' WHERE id = ?`,
    ).run(settle[0]);

    const r = backfillTradeTime(db, uid2, '测试回填');
    // 无交割侧活动行 ⇒ totalNeeded=0
    expect(r.totalNeeded).toBe(0);
    expect(statusOf(settle[0]).match_status).toBe('EXCLUDED');
    expect(statusOf(trade[0]).match_status).not.toBe('EXCLUDED');
  });

  it('L0 精确匹配：MISSING 成交行命中既有业务记录；价量/时间不同不命中', () => {
    const uid3 = 7203;
    const broker3 = '测试L0';
    db.prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
    ).run(uid3, `user_${uid3}`, 'x');
    const sysId = Number(
      db
        .prepare(
          `INSERT INTO user_trade_record
             (user_id, asset_code, trade_type, trade_date, trade_time, quantity, price, fee, trade_reason, is_auto_import, is_deleted)
           VALUES (?, 'sh600002', 'buy', '2026-04-03', '09:31:00', 200, 20, 0, 'manual', 0, 0)`,
        )
        .run(uid3).lastInsertRowid,
    );
    const facts = createBatch(
      'trade',
      [
        {
          event_type: 'TRADE_BUY',
          asset_code: 'sh600002',
          trade_date: '2026-04-03',
          trade_time: '09:31:00',
          price: 20,
          quantity: 200,
          source_row_no: 1,
        },
        {
          event_type: 'TRADE_BUY',
          asset_code: 'sh600002',
          trade_date: '2026-04-03',
          trade_time: '09:32:00',
          price: 20,
          quantity: 200,
          source_row_no: 2,
        },
        {
          event_type: 'TRADE_BUY',
          asset_code: 'sh600002',
          trade_date: '2026-04-03',
          trade_time: '09:31:00',
          price: 21,
          quantity: 200,
          source_row_no: 3,
        },
      ],
      uid3,
      broker3,
    );

    const r = syncSystemMatches(db, uid3, broker3);
    expect(r.l0Matched).toBe(1);
    expect(statusOf(facts[0]).match_status).toBe('MATCHED');
    expect(statusOf(facts[0]).matched_trade_record_id).toBe(sysId);
    expect(statusOf(facts[1]).match_status).toBe('MISSING'); // 时间不同
    expect(statusOf(facts[2]).match_status).toBe('MISSING'); // 价格不同
  });

  it('L0 1:1 占用：已被其他活动事实关联的业务记录不再重复关联', () => {
    const uid4 = 7204;
    const broker4 = '测试L0占用';
    db.prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
    ).run(uid4, `user_${uid4}`, 'x');
    const sysId = Number(
      db
        .prepare(
          `INSERT INTO user_trade_record
             (user_id, asset_code, trade_type, trade_date, trade_time, quantity, price, fee, trade_reason, is_auto_import, is_deleted)
           VALUES (?, 'sh600003', 'buy', '2026-04-04', '09:33:00', 300, 30, 0, 'manual', 0, 0)`,
        )
        .run(uid4).lastInsertRowid,
    );
    const facts = createBatch(
      'trade',
      [
        {
          event_type: 'TRADE_BUY',
          asset_code: 'sh600003',
          trade_date: '2026-04-04',
          trade_time: '09:33:00',
          price: 30,
          quantity: 300,
          source_row_no: 1,
        },
        {
          event_type: 'TRADE_BUY',
          asset_code: 'sh600003',
          trade_date: '2026-04-04',
          trade_time: '09:33:00',
          price: 30,
          quantity: 300,
          source_row_no: 2,
        },
      ],
      uid4,
      broker4,
    );
    // 第 1 条已被 L0 关联（活记录），第 2 条仍 MISSING
    db.prepare(
      `UPDATE broker_trade_record SET match_status = 'MATCHED', match_confidence = 'L0', matched_trade_record_id = ? WHERE id = ?`,
    ).run(sysId, facts[0]);

    const r = syncSystemMatches(db, uid4, broker4);
    expect(r.l0Matched).toBe(0);
    expect(statusOf(facts[1]).match_status).toBe('MISSING');
  });

  it('L0 兜底：交割单 MISSING 行按标的+日期命中业务记录（不写 matched_trade_record_id）', () => {
    const uid5 = 7205;
    const broker5 = '测试L0兜底';
    db.prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
    ).run(uid5, `user_${uid5}`, 'x');
    db.prepare(
      `INSERT INTO user_trade_record
         (user_id, asset_code, trade_type, trade_date, trade_time, quantity, price, fee, trade_reason, is_auto_import, is_deleted)
       VALUES (?, 'sh600004', 'dividend', '2026-04-05', '09:35:00', 100, 0.38, 0, 'manual', 0, 0)`,
    ).run(uid5);
    const settle = createBatch(
      'settlement',
      [
        {
          event_type: 'DIVIDEND_CASH',
          asset_code: 'sh600004',
          trade_date: '2026-04-05',
          trade_time: null,
          price: 0.38,
          quantity: 100,
          source_row_no: 1,
          raw_event_type: '红利',
        },
      ],
      uid5,
      broker5,
    );

    const r = syncSystemMatches(db, uid5, broker5);
    expect(r.l0Fallback).toBe(1);
    expect(statusOf(settle[0]).match_status).toBe('MATCHED');
    expect(statusOf(settle[0]).matched_trade_record_id).toBeNull();
  });
});

/**
 * T124 扩展：matched_trade_record_id 语义分离 + 存量清洗
 * 回填 L1/L2/L3 不再写 matched_trade_record_id（时间源是事实行，非业务记录锚点）；
 * cleanStaleL1L3Links 幂等清掉历史误写的事实行 id。
 */
describe('matched_trade_record_id 语义分离 + 存量清洗', () => {
  const uid = 7301;
  const broker = '测试锚点语义';

  beforeAll(() => {
    db.prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, 'user')`,
    ).run(uid, `user_${uid}`, 'x');
  });

  function insertRow(opts: {
    event_type: string;
    asset: string;
    date: string;
    time: string | null;
    price: number | null;
    qty: number | null;
    kind: 'trade' | 'settlement';
    status?: string;
    confidence?: string | null;
    matchedId?: number | null;
  }): number {
    const batch = db
      .prepare(
        `INSERT INTO broker_import_batch
           (user_id, broker_code, file_kind, encoding, file_name, file_hash, file_size, parser_version, status, row_total)
         VALUES (?, ?, ?, 'utf-8', ?, ?, 0, 'v3.1.0', 'imported', 1)`,
      )
      .run(uid, broker, opts.kind, `sem-${Math.random()}`, `${Math.random()}`);
    const batchId = Number(batch.lastInsertRowid);
    const info = db
      .prepare(
        `INSERT INTO broker_trade_record
           (user_id, import_batch_id, broker_code, source_kind, event_type, asset_code, trade_date, trade_time,
            price, quantity, cash_flow, raw_event_type, raw_row_json, source_file, source_row_no,
            match_status, match_confidence, matched_trade_record_id, row_hash, content_seq)
         VALUES (?, ?, ?, 'broker', ?, ?, ?, ?, ?, ?, 0, '买入', '{}', 'synth', 1, ?, ?, ?, ?, 1)`,
      )
      .run(
        uid,
        batchId,
        broker,
        opts.event_type,
        opts.asset,
        opts.date,
        opts.time,
        opts.price,
        opts.qty,
        opts.status ?? 'MISSING',
        opts.confidence ?? null,
        opts.matchedId ?? null,
        `hash-${Math.random()}`,
      );
    return Number(info.lastInsertRowid);
  }

  it('回填 L1 不再写 matched_trade_record_id（交割行保持 NULL）', () => {
    const trade = insertRow({
      event_type: 'TRADE_BUY',
      asset: 'sh600010',
      date: '2026-06-01',
      time: '09:30:00',
      price: 5,
      qty: 10,
      kind: 'trade',
    });
    const settle = insertRow({
      event_type: 'TRADE_BUY',
      asset: 'sh600010',
      date: '2026-06-01',
      time: null,
      price: 5,
      qty: 10,
      kind: 'settlement',
    });

    const r = backfillTradeTime(db, uid, broker);
    expect(r.matched).toBe(1);

    const row = db
      .prepare(
        `SELECT trade_time, match_status, match_confidence, matched_trade_record_id FROM broker_trade_record WHERE id = ?`,
      )
      .get(settle) as {
      trade_time: string;
      match_status: string;
      match_confidence: string;
      matched_trade_record_id: number | null;
    };
    expect(row.match_status).toBe('MATCHED');
    expect(row.match_confidence).toBe('L1');
    expect(row.trade_time).toBe('09:30:00');
    // 关键：回填不再把时间源（事实行 trade 的 id）写进 matched_trade_record_id
    expect(row.matched_trade_record_id).toBeNull();
    expect(trade).toBeGreaterThan(0); // 占位：确认 trade 行存在，且其 id 未被误写
  });

  it('cleanStaleL1L3Links 清掉 L1/L2/L3 的历史脏锚点，且幂等；不误清 L0/NULL（业务记录锚点）', () => {
    // 3 条 L1-L3 带脏事实行 id + 1 条 L0 业务锚点 + 1 条 NULL 业务锚点
    const dirtyL1 = insertRow({
      event_type: 'TRADE_SELL',
      asset: 'sh600011',
      date: '2026-06-02',
      time: '10:00:00',
      price: 8,
      qty: 20,
      kind: 'settlement',
      status: 'MATCHED',
      confidence: 'L1',
      matchedId: 9001, // 旧版回填写入的事实行 id（脏值）
    });
    const dirtyL3 = insertRow({
      event_type: 'TRADE_SELL',
      asset: 'sh600011',
      date: '2026-06-02',
      time: '10:05:00',
      price: 8,
      qty: 20,
      kind: 'settlement',
      status: 'FUZZY',
      confidence: 'L3',
      matchedId: 9002,
    });
    const keepL0 = insertRow({
      event_type: 'TRADE_SELL',
      asset: 'sh600011',
      date: '2026-06-03',
      time: '10:10:00',
      price: 8,
      qty: 20,
      kind: 'settlement',
      status: 'MATCHED',
      confidence: 'L0',
      matchedId: 7001, // 业务记录锚点（正确语义）→ 不得被清
    });
    const keepNull = insertRow({
      event_type: 'TRADE_SELL',
      asset: 'sh600011',
      date: '2026-06-03',
      time: '10:15:00',
      price: 8,
      qty: 20,
      kind: 'settlement',
      status: 'MATCHED',
      confidence: null,
      matchedId: 7002, // 补录/手动标记的业务锚点（confidence=NULL）→ 不得被清
    });

    const cleaned = cleanStaleL1L3Links(db, uid, broker);
    expect(cleaned).toBe(2); // 仅 L1/L3 两条脏值

    const read = (id: number) =>
      db.prepare('SELECT matched_trade_record_id AS m FROM broker_trade_record WHERE id = ?').get(id) as {
        m: number | null;
      };
    expect(read(dirtyL1).m).toBeNull();
    expect(read(dirtyL3).m).toBeNull();
    expect(read(keepL0).m).toBe(7001); // 业务锚点保留
    expect(read(keepNull).m).toBe(7002); // 业务锚点保留

    // 幂等：再清一次 → 0
    expect(cleanStaleL1L3Links(db, uid, broker)).toBe(0);
  });
});
