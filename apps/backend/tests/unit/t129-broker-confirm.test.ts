/**
 * T129 —— 券商补录（brokerConfirm）服务级契约测试
 *
 * ── 本文件钉死的契约 ──
 *   ① 单行判定（INV-S3-7）：balance_after 存在 = 权威口径
 *      卖&余0→clear / 卖&余>0→reduce / 买&余=量→buy / 买&余>量→add
 *   ② 回放判定（INV-S3-2/3/8）：无余额按 (user, broker, asset) 分桶、时序回放；
 *      跨标的互相不影响。
 *   ③ 用户修正优先（INV-S3-9），落库后不再自动覆盖
 *   ④ 时间归一（INV-S2-36）：无法解析 → NULL，绝不填假时间
 *   ⑤ 可回溯（G3）：source_broker_record_id ←→ matched_trade_record_id 双向链接；
 *      is_auto_import=1、trade_reason='券商补录'
 *   ⑥ 幂等（G3/G4）：映射中的行二次确认 → 'already' 不重复插入；
 *      软删业务行后同 source 可再补录（索引 B 释放锚点）
 *   ⑦ 不可补行：manual_sheet（INV-S2-44）/ EXCLUDED / 缺关键字段 → 不进业务层
 *   ⑧ 标记 match：可关联既有业务行（归属 + 标的一致）；业务行不动（INV-S2-35）
 *
 * ── SQLite 隔离 ──
 *   每用例自建库（启动即最终形态 schema，零重建），用例间零依赖。
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';

// 存在性判定源 = DuckDB raw_symbol_class；mock 返回全部 code（默认放行）
const { queryDuckDBMock } = vi.hoisted(() => ({
  queryDuckDBMock: vi.fn(async () => [] as Array<{ symbol: string }>),
}));
vi.mock('../../src/db/duckdb.js', () => ({ queryDuckDB: queryDuckDBMock }));

const TMP_DIR = mkdtempSync(path.join(os.tmpdir(), 'invest-t129-'));
const ORIG_SQLITE_PATH = process.env.SQLITE_DB_PATH;

const { ConfigStore } = await import('../../src/config/configStore.js');
const Confirm = await import('../../src/services/broker/brokerConfirm.js');
const { confirmTrades, markAsManuallyRecorded } = Confirm;
type ConfirmItem = import('../../src/services/broker/brokerConfirm.js').ConfirmItem;

type Store = ReturnType<typeof ConfigStore.getInstance>;

function closeConfigStore(): void {
  const inst = (ConfigStore as unknown as { _instance: { db?: Database.Database } | null })._instance;
  if (inst?.db) {
    try {
      inst.db.close();
    } catch {
      /* ignore */
    }
  }
  (ConfigStore as unknown as { _instance: unknown })._instance = null;
}

const UID = 1;

/** 启动一个全新库（最终形态 schema）并 seed 用户 */
function freshStore(tag: string): Store {
  closeConfigStore();
  process.env.SQLITE_DB_PATH = path.join(TMP_DIR, `${tag}.db`);
  const store = ConfigStore.getInstance();
  store.db
    .prepare(
      "INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, 't129', 'x', 'admin')",
    )
    .run(UID);
  return store;
}

interface FactSpec {
  id?: number;
  eventType: string;
  asset: string;
  date?: string;
  time?: string | null;
  price?: number;
  qty?: number;
  balance?: number | null;
  sourceKind?: string;
  matchStatus?: string;
  contentSeq?: number;
  fee?: number;
  cashFlow?: number | null;
}

function seedFacts(db: Database.Database, specs: FactSpec[], brokerCode = 't129broker'): Map<number, number> {
  const batch = db
    .prepare(
      `INSERT INTO broker_import_batch (user_id, broker_code, file_kind, file_name, file_hash, parser_version, status)
       VALUES (?, ?, 'trade', 't129.csv', 'h', 'v3.2.0', 'imported')`,
    )
    .run(UID, brokerCode);
  const batchId = Number(batch.lastInsertRowid);
  const ins = db.prepare(
    `INSERT INTO broker_trade_record
       (user_id, import_batch_id, broker_code, source_kind, event_type, asset_code,
        trade_date, trade_time, price, quantity, cash_flow, fee_total, balance_after,
        raw_row_json, row_hash, content_seq, match_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)`,
  );
  const ids = new Map<number, number>();
  specs.forEach((s, i) => {
    const info = ins.run(
      UID,
      batchId,
      brokerCode,
      s.sourceKind ?? 'broker',
      s.eventType,
      s.asset,
      s.date ?? '2026-09-01',
      s.time ?? null,
      s.price ?? 10,
      s.qty ?? 100,
      s.cashFlow ?? null,
      s.fee ?? 0,
      s.balance ?? null,
      `hash-t129-${i}`,
      s.contentSeq ?? i + 1,
      s.matchStatus ?? 'MISSING',
    );
    if (s.id != null) ids.set(s.id, Number(info.lastInsertRowid));
    else ids.set(i + 1, Number(info.lastInsertRowid));
  });
  return ids;
}

function readTrade(db: Database.Database, id: number): Record<string, unknown> {
  return db.prepare('SELECT * FROM user_trade_record WHERE id = ?').get(id) as Record<string, unknown>;
}

afterAll(() => {
  closeConfigStore();
  if (ORIG_SQLITE_PATH) process.env.SQLITE_DB_PATH = ORIG_SQLITE_PATH;
  rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('T129 券商补录 brokerConfirm', () => {
  it('① 单行判定（balance_after 权威）+ 回溯链 + 明细字段（G3）', async () => {
    const store = freshStore('single');
    const db = store.db;
    const ids = seedFacts(db, [
      {
        id: 11,
        eventType: 'TRADE_BUY',
        asset: 'sh600000',
        date: '2026-09-01',
        time: '09:30:00',
        balance: 100,
        fee: 5,
      }, // 买=量 → buy
      {
        id: 12,
        eventType: 'TRADE_BUY',
        asset: 'sh600000',
        date: '2026-09-02',
        time: '10:00:00',
        balance: 300,
      }, // 买>量 → add
      {
        id: 13,
        eventType: 'TRADE_SELL',
        asset: 'sh600000',
        date: '2026-09-03',
        time: '14:00:00',
        balance: 100,
      }, // 卖>0 → reduce
      {
        id: 14,
        eventType: 'TRADE_SELL',
        asset: 'sh600000',
        date: '2026-09-04',
        time: '15:00:00',
        balance: 0,
      }, // 卖&0 → clear
    ]);
    const items: ConfirmItem[] = [...ids.values()].map((sid) => ({ sourceId: sid }));
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh600000' }]);
    const r = await confirmTrades(db, UID, 't129broker', items);
    expect(r.imported).toBe(4);
    expect(r.invalid).toBe(0);
    const got = r.rows.map((x) => x.tradeType);
    expect(got).toEqual(['buy', 'add', 'reduce', 'clear']);

    for (const row of r.rows) {
      const t = readTrade(db, row.tradeRecordId!);
      expect(t.user_id).toBe(UID);
      expect(t.asset_code).toBe('sh600000');
      expect(t.is_auto_import).toBe(1);
      expect(t.is_deleted).toBe(0);
      expect(t.trade_reason).toBe('券商补录');
      expect(t.broker_code).toBe('t129broker');
      expect(t.source_broker_record_id).toBe(row.sourceId);
      // G3 双向回溯
      const fact = db
        .prepare('SELECT match_status, matched_trade_record_id FROM broker_trade_record WHERE id = ?')
        .get(row.sourceId) as { match_status: string; matched_trade_record_id: number };
      expect(fact.match_status).toBe('MATCHED');
      expect(Number(fact.matched_trade_record_id)).toBe(row.tradeRecordId);
    }
    // fee 从事实层 fee_total 复制（仅 facts id 11 有 fee=5）
    expect(readTrade(db, r.rows[0].tradeRecordId!).fee).toBe(5);
  });

  it('② 回放判定：无余额按 (asset) 分桶回放；跨标的互不影响（INV-S3-3）', async () => {
    const store = freshStore('replay');
    const db = store.db;
    const ids = seedFacts(db, [
      // 桶 A：sh600000 —— 买 100（无余额→buy）→ 买 100（netQty>0→add）→ 卖 100（netQty-100=100>0→reduce）→ 卖 100（netQty-100=0→clear）
      { id: 1, eventType: 'TRADE_BUY', asset: 'sh600000', qty: 100 },
      { id: 2, eventType: 'TRADE_BUY', asset: 'sh600000', qty: 100 },
      { id: 3, eventType: 'TRADE_SELL', asset: 'sh600000', qty: 100 },
      { id: 4, eventType: 'TRADE_SELL', asset: 'sh600000', qty: 100 },
      // 桶 B：sz000001 —— 先卖（回放起点视为 0 → clear）
      { id: 5, eventType: 'TRADE_SELL', asset: 'sz000001', qty: 200 },
    ]);
    const items: ConfirmItem[] = [...ids.values()].map((sid) => ({ sourceId: sid }));
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh600000' }, { symbol: 'sz000001' }]);
    const r = await confirmTrades(db, UID, 't129broker', items);
    expect(r.imported).toBe(5);
    const types = new Map(r.rows.map((x) => [x.sourceId, x.tradeType]));
    expect(types.get(ids.get(1))).toBe('buy');
    expect(types.get(ids.get(2))).toBe('add');
    expect(types.get(ids.get(3))).toBe('reduce');
    expect(types.get(ids.get(4))).toBe('clear');
    expect(types.get(ids.get(5))).toBe('clear');
  });

  it('③ 用户修正优先（INV-S3-9）+ 时间归一（INV-S2-36 不可解析→NULL）', async () => {
    const store = freshStore('override');
    const db = store.db;
    const ids = seedFacts(db, [
      // balance_after 说 add，但用户改 reduce → 尊重修正
      { id: 1, eventType: 'TRADE_BUY', asset: 'sh600000', time: '09:30', balance: 500 },
      // 不可解析时间 → NULL（不填假时间）
      { id: 2, eventType: 'TRADE_SELL', asset: 'sh600000', time: 'not-a-time', balance: 300 },
      // 空时间 → NULL
      { id: 3, eventType: 'TRADE_SELL', asset: 'sh600000', time: null, balance: 200 },
      // '094530' 紧凑格式 → '09:45:30'
      { id: 4, eventType: 'TRADE_SELL', asset: 'sh600000', time: '094530', balance: 100 },
    ]);
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh600000' }]);
    const r = await confirmTrades(db, UID, 't129broker', [
      { sourceId: ids.get(1)!, tradeType: 'reduce' },
      { sourceId: ids.get(2)! },
      { sourceId: ids.get(3)! },
      { sourceId: ids.get(4)! },
    ]);
    expect(r.imported).toBe(4);
    expect(r.invalid).toBe(0);
    const trades = r.rows.map((x) => readTrade(db, x.tradeRecordId!));
    expect(trades[0].trade_type).toBe('reduce'); // 修正生效，没有回到 add
    expect(trades[1].trade_time).toBeNull();
    expect(trades[2].trade_time).toBeNull();
    expect(trades[3].trade_time).toBe('09:45:30');
    expect(trades[0].trade_time).toBe('09:30:00'); // HH:mm 补秒
  });

  it('④ 幂等 already（二次确认不重复插入）+ 撤销后可再补录（索引 B 释放锚点）', async () => {
    const store = freshStore('idem');
    const db = store.db;
    const ids = seedFacts(db, [{ id: 1, eventType: 'TRADE_BUY', asset: 'sh600000', balance: 100 }]);
    const items: ConfirmItem[] = [{ sourceId: ids.get(1)! }];
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh600000' }]);
    const first = await confirmTrades(db, UID, 't129broker', items);
    expect(first.imported).toBe(1);
    const tradeId = first.rows[0].tradeRecordId!;

    const second = await confirmTrades(db, UID, 't129broker', items);
    expect(second.imported).toBe(0);
    expect(second.already).toBe(1);
    expect((db.prepare('SELECT COUNT(*) c FROM user_trade_record').get() as { c: number }).c).toBe(1);

    // 撤销（软删业务层）→ 同 source 可再次补录（INV-S2-35）
    db.prepare('UPDATE user_trade_record SET is_deleted = 1 WHERE id = ?').run(tradeId);
    const third = await confirmTrades(db, UID, 't129broker', items);
    expect(third.imported).toBe(1);
    expect(third.rows[0].tradeRecordId).not.toBe(tradeId);
  });

  it('⑤ 不可补行：manual_sheet（INV-S2-44）/ EXCLUDED / 缺关键字段 → invalid 不写入', async () => {
    const store = freshStore('invalid');
    const db = store.db;
    const ids = seedFacts(db, [
      {
        id: 1,
        eventType: 'TRADE_BUY',
        asset: 'sh600000',
        sourceKind: 'manual_sheet',
        matchStatus: 'MISSING',
      },
      { id: 2, eventType: 'TRADE_BUY', asset: 'sh600000', matchStatus: 'EXCLUDED' },
      { id: 3, eventType: 'TRADE_BUY', asset: 'sh600000', price: -1, matchStatus: 'MISSING' },
      { id: 4, eventType: 'DIVIDEND', asset: 'sh600000', matchStatus: 'MISSING' }, // 事件族不可补录
    ]);
    const items: ConfirmItem[] = [...ids.values()].map((sid) => ({ sourceId: sid }));
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh600000' }]);
    const r = await confirmTrades(db, UID, 't129broker', items);
    expect(r.imported).toBe(0);
    expect(r.invalid + r.rows.filter((x) => x.status === 'manual_sheet').length).toBeGreaterThanOrEqual(3);
    expect(
      (db.prepare('SELECT COUNT(*) c FROM user_trade_record WHERE is_deleted = 0').get() as { c: number }).c,
    ).toBe(0);
    // 事实层未被污染（EXCLUDED 行保持原状）
    const kept = db.prepare('SELECT match_status FROM broker_trade_record WHERE id = ?').get(ids.get(2)) as {
      match_status: string;
    };
    expect(kept.match_status).toBe('EXCLUDED');
  });

  it('⑥ 标记 match：/diff/:id/match 语义 —— 归属 + 标的一致才允许关联；业务行不动', () => {
    const store = freshStore('match');
    const db = store.db;
    const ids = seedFacts(db, [{ id: 1, eventType: 'TRADE_BUY', asset: 'sh600000' }]);
    const factId = ids.get(1)!;

    // 业务层手工记录一条同标的
    const manual = db
      .prepare(
        `INSERT INTO user_trade_record (user_id, asset_code, trade_type, trade_date, trade_time, quantity, price)
         VALUES (?, 'sh600000', 'buy', '2026-09-01', '09:30:00', 100, 10)`,
      )
      .run(UID);
    const manualId = Number(manual.lastInsertRowid);

    // 归属不匹配 → 拒
    expect(markAsManuallyRecorded(db, UID, factId, 999999).ok).toBe(false);
    // 标的不一致 → 拒
    const other = db
      .prepare(
        `INSERT INTO user_trade_record (user_id, asset_code, trade_type, trade_date, trade_time, quantity, price)
         VALUES (?, 'sz000001', 'buy', '2026-09-01', '09:30:00', 100, 10)`,
      )
      .run(UID);
    expect(markAsManuallyRecorded(db, UID, factId, Number(other.lastInsertRowid)).ok).toBe(false);

    // 合法关联 → MATCHED + matched_trade_record_id；业务行自身不被修改
    const okRes = markAsManuallyRecorded(db, UID, factId, manualId);
    expect(okRes.ok).toBe(true);
    const fact = db
      .prepare('SELECT match_status, matched_trade_record_id FROM broker_trade_record WHERE id = ?')
      .get(factId) as {
      match_status: string;
      matched_trade_record_id: number;
    };
    expect(fact.match_status).toBe('MATCHED');
    expect(Number(fact.matched_trade_record_id)).toBe(manualId);
    const b = readTrade(db, manualId);
    expect(b.is_deleted).toBe(0); // 业务行不动（INV-S2-35）
  });

  it('⑨ 标的不在市场（raw_symbol_class）时禁止补录', async () => {
    const store = freshStore('unknown-asset');
    const db = store.db;
    const ids = seedFacts(db, [
      { eventType: 'TRADE_BUY', asset: 'sh600000', balance: 100 },
      { eventType: 'TRADE_BUY', asset: 'sh999999', balance: 100 },
    ]);

    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh600000' }]); // 市场仅含 sh600000
    const r = await confirmTrades(
      db,
      UID,
      't129broker',
      [...ids.values()].map((sourceId) => ({ sourceId })),
    );
    expect(r.imported).toBe(1);
    expect(r.invalid).toBe(1);
    expect(r.rows.some((x) => x.reason?.includes('标的不存在于行情层'))).toBe(true);
    expect(
      db.prepare(`SELECT COUNT(*) c FROM user_trade_record WHERE user_id = ?`).get(UID) as { c: number },
    ).toEqual({ c: 1 });
  });
});

/**
 * T129 增量 · 事件覆盖（owner 2026-11-05 决策）
 *
 * 背景：旧实现只补录 TRADE_BUY/TRADE_SELL，导致 16 笔「假超卖」——
 * 调帐转入 / 送股未入业务层，回放起点持仓被低估，positionCalculator 封顶归零。
 */
describe('T129 · 事件覆盖 TRANSFER_IN / DIVIDEND_BONUS / DIVIDEND_CASH', () => {
  it('事件准入集中在 shouldPromote：调帐转入/送股/红利 = true，场外申购 = false', () => {
    expect(Confirm.shouldPromote('TRANSFER_IN')).toBe(true);
    expect(Confirm.shouldPromote('DIVIDEND_BONUS')).toBe(true);
    expect(Confirm.shouldPromote('DIVIDEND_CASH')).toBe(true);
    expect(Confirm.shouldPromote('TRADE_BUY')).toBe(true);
    expect(Confirm.shouldPromote('EXCLUDED_OFFEXCHANGE')).toBe(false);
    expect(Confirm.shouldPromote('REPO')).toBe(false);
  });

  it('TRANSFER_IN → transfer：qty 入账、price=0、参与净持仓回放（后续卖不再误判空仓）', async () => {
    const store = freshStore('transfer');
    const db = store.db;
    const ids = seedFacts(db, [
      { id: 1, eventType: 'TRANSFER_IN', asset: 'sh515880', date: '2026-07-03', price: 0, qty: 41000 },
      { id: 2, eventType: 'TRADE_SELL', asset: 'sh515880', date: '2026-07-29', price: 0.604, qty: 20500 },
      { id: 3, eventType: 'TRADE_SELL', asset: 'sh515880', date: '2026-07-31', price: 0.584, qty: 20500 },
    ]);
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh515880' }]);
    const r = await confirmTrades(
      db,
      UID,
      't129broker',
      [...ids.values()].map((sourceId) => ({ sourceId })),
    );
    expect(r.imported).toBe(3);
    expect(r.invalid).toBe(0);

    const transfer = readTrade(db, r.rows.find((x) => x.sourceId === ids.get(1))!.tradeRecordId!);
    expect(transfer.trade_type).toBe('transfer');
    expect(transfer.quantity).toBe(41000);
    expect(transfer.price).toBe(0);
    expect(transfer.fee).toBe(0);

    // 41000 → 卖 20500（余 20500>0 ⇒ reduce）→ 卖 20500（余 0 ⇒ clear）
    const types = new Map(r.rows.map((x) => [x.sourceId, x.tradeType]));
    expect(types.get(ids.get(2))).toBe('reduce');
    expect(types.get(ids.get(3))).toBe('clear');
  });

  it('DIVIDEND_BONUS → bonus：qty=送股数、price=0，且计入净持仓', async () => {
    const store = freshStore('bonus');
    const db = store.db;
    const ids = seedFacts(db, [
      { id: 1, eventType: 'TRADE_BUY', asset: 'sz002837', date: '2026-05-20', qty: 200 },
      { id: 2, eventType: 'DIVIDEND_BONUS', asset: 'sz002837', date: '2026-05-29', price: 0, qty: 60 },
      { id: 3, eventType: 'TRADE_SELL', asset: 'sz002837', date: '2026-07-01', price: 74.91, qty: 260 },
    ]);
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sz002837' }]);
    const r = await confirmTrades(
      db,
      UID,
      't129broker',
      [...ids.values()].map((sourceId) => ({ sourceId })),
    );
    expect(r.imported).toBe(3);
    const bonus = readTrade(db, r.rows.find((x) => x.sourceId === ids.get(2))!.tradeRecordId!);
    expect(bonus.trade_type).toBe('bonus');
    expect(bonus.quantity).toBe(60);
    expect(bonus.price).toBe(0);
    // 200 + 送股 60 = 260 ⇒ 卖出 260 为 clear（旧实现为「持仓 200、超卖 60」）
    expect(r.rows.find((x) => x.sourceId === ids.get(3))!.tradeType).toBe('clear');
  });

  it('DIVIDEND_CASH → dividend：明细齐全用 price×qty；明细为空用 cash_flow（qty=1）', async () => {
    const store = freshStore('dividend');
    const db = store.db;
    const ids = seedFacts(db, [
      { id: 1, eventType: 'DIVIDEND_CASH', asset: 'sh600000', date: '2026-07-01', price: 0.13, qty: 200 },
      {
        id: 2,
        eventType: 'DIVIDEND_CASH',
        asset: 'sh600000',
        date: '2026-07-02',
        price: 0,
        qty: 0,
        cashFlow: 9,
      },
    ]);
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh600000' }]);
    const r = await confirmTrades(
      db,
      UID,
      't129broker',
      [...ids.values()].map((sourceId) => ({ sourceId })),
    );
    expect(r.imported).toBe(2);
    expect(r.invalid).toBe(0);
    const d1 = readTrade(db, r.rows.find((x) => x.sourceId === ids.get(1))!.tradeRecordId!);
    const d2 = readTrade(db, r.rows.find((x) => x.sourceId === ids.get(2))!.tradeRecordId!);
    expect(d1.trade_type).toBe('dividend');
    expect((d1.price as number) * (d1.quantity as number)).toBeCloseTo(26, 2);
    expect(d2.trade_type).toBe('dividend');
    expect((d2.price as number) * (d2.quantity as number)).toBeCloseTo(9, 2); // qty=1、price=9
    // 分红不改变股数（回放净持仓不受影响）
    expect(d1.fee).toBe(0);
  });

  it('EXCLUDED_OFFEXCHANGE 即使被手工传入也不进业务层（INV-S3-5）', async () => {
    const store = freshStore('offexchange');
    const db = store.db;
    const ids = seedFacts(db, [
      {
        id: 1,
        eventType: 'EXCLUDED_OFFEXCHANGE',
        asset: 'sz160723',
        price: 1,
        qty: 69,
        matchStatus: 'MISSING',
      },
    ]);
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sz160723' }]);
    const r = await confirmTrades(db, UID, 't129broker', [{ sourceId: ids.get(1)! }]);
    expect(r.imported).toBe(0);
    expect(r.invalid).toBe(1);
    expect(r.rows[0].reason).toContain('不进业务层');
  });
});

/**
 * UX-02 / Q7（批次 5）· 「已匹配拒绝补录」的边界
 *
 * 判据：成交族（TRADE_* / FUND_*）被「标记为已手工记录」且 `matched_trade_record_id IS NULL`
 * → already（不插入、结果行必须可见）；非成交族不受此拦截。
 * 反例必须保住：补录后撤销（软删业务行）→ 仍可重新补录（G3 回溯幂等）。
 */
describe('UX-02 / Q7 · 标记已手工记录后拒绝重复补录', () => {
  it('成交族：标记后 confirm 返回 already（结果行可见），且不插入新记录', async () => {
    const store = freshStore('ux02-trade');
    const db = store.db;
    const ids = seedFacts(db, [{ id: 1, eventType: 'TRADE_BUY', asset: 'sh600000', balance: 100 }]);
    const factId = ids.get(1)!;
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh600000' }]);

    expect(markAsManuallyRecorded(db, UID, factId, null).ok).toBe(true);
    const r = await confirmTrades(db, UID, 't129broker', [{ sourceId: factId }]);

    expect(r.imported).toBe(0);
    expect(r.already).toBe(1);
    // 结果行必须回填（不能静默跳过），否则前端「成功 N」会漏报
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ sourceId: factId, status: 'already' });
    expect(r.rows[0].reason).toContain('已手工记录');
    expect(
      (db.prepare('SELECT COUNT(*) c FROM user_trade_record WHERE is_deleted = 0').get() as { c: number }).c,
    ).toBe(0);
  });

  it('非成交族（transfer）：标记后仍可补录（Q7 例外）', async () => {
    const store = freshStore('ux02-nontrade');
    const db = store.db;
    const ids = seedFacts(db, [{ id: 1, eventType: 'TRANSFER_IN', asset: 'sh515880', price: 0, qty: 41000 }]);
    const factId = ids.get(1)!;
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh515880' }]);

    expect(markAsManuallyRecorded(db, UID, factId, null).ok).toBe(true);
    const r = await confirmTrades(db, UID, 't129broker', [{ sourceId: factId }]);

    expect(r.imported).toBe(1);
    expect(r.already).toBe(0);
    expect(r.rows[0].tradeType).toBe('transfer');
  });

  it('成交族：补录后撤销（软删业务行）仍可重新补录（不被「已匹配」误拦）', async () => {
    const store = freshStore('ux02-revoked');
    const db = store.db;
    const ids = seedFacts(db, [{ id: 1, eventType: 'TRADE_BUY', asset: 'sh600000', balance: 100 }]);
    const factId = ids.get(1)!;
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh600000' }]);

    const first = await confirmTrades(db, UID, 't129broker', [{ sourceId: factId }]);
    expect(first.imported).toBe(1);
    db.prepare('UPDATE user_trade_record SET is_deleted = 1 WHERE id = ?').run(first.rows[0].tradeRecordId!);

    const second = await confirmTrades(db, UID, 't129broker', [{ sourceId: factId }]);
    expect(second.imported).toBe(1);
    expect(second.already).toBe(0);
  });

  it('成交族：L0 精确匹配关联到**活**业务记录后拒绝重复补录；软删后可再补录', async () => {
    const store = freshStore('ux02-l0-live');
    const db = store.db;
    const ids = seedFacts(db, [
      { id: 1, eventType: 'TRADE_BUY', asset: 'sh600000', time: '09:30:00', balance: 100 },
    ]);
    const factId = ids.get(1)!;
    const sysId = Number(
      db
        .prepare(
          `INSERT INTO user_trade_record
             (user_id, asset_code, trade_type, trade_date, trade_time, quantity, price, fee,
              trade_reason, is_auto_import, is_deleted)
           VALUES (?, 'sh600000', 'buy', '2026-09-01', '09:30:00', 100, 10, 0, 'manual', 0, 0)`,
        )
        .run(UID).lastInsertRowid,
    );
    db.prepare(
      `UPDATE broker_trade_record SET match_status = 'MATCHED', match_confidence = 'L0', matched_trade_record_id = ? WHERE id = ?`,
    ).run(sysId, factId);
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh600000' }]);

    const r = await confirmTrades(db, UID, 't129broker', [{ sourceId: factId }]);
    expect(r.imported).toBe(0);
    expect(r.already).toBe(1);
    expect(r.rows[0].reason).toContain('已关联到既有业务记录');
    expect(
      (db.prepare('SELECT COUNT(*) c FROM user_trade_record WHERE is_deleted = 0').get() as { c: number }).c,
    ).toBe(1);

    // 软删既有记录后，L0 关联失效，允许重新补录
    db.prepare('UPDATE user_trade_record SET is_deleted = 1 WHERE id = ?').run(sysId);
    const r2 = await confirmTrades(db, UID, 't129broker', [{ sourceId: factId }]);
    expect(r2.imported).toBe(1);
    expect(r2.already).toBe(0);
  });

  it('成交族：回填 L1 缺口（MATCHED + confidence=L1 + 无业务记录）可补录，不被「已手工记录」误拦', async () => {
    // 复现生产国泰 9 条缺口：清洗后 matched_id 置 NULL，但 confidence=L1（回填产物），业务层无记录
    const store = freshStore('ux02-l1-gap');
    const db = store.db;
    const ids = seedFacts(db, [
      { id: 1, eventType: 'TRADE_SELL', asset: 'sz159659', time: '14:54:00', balance: 0 },
    ]);
    const factId = ids.get(1)!;
    db.prepare(
      `UPDATE broker_trade_record SET match_status = 'MATCHED', match_confidence = 'L1', matched_trade_record_id = NULL WHERE id = ?`,
    ).run(factId);
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sz159659' }]);

    const r = await confirmTrades(db, UID, 't129broker', [{ sourceId: factId }]);
    // 修复前会被 markedManualTradeIds 误拦（已存在）；修复后应正常补录
    expect(r.imported).toBe(1);
    expect(r.already).toBe(0);
    expect(r.rows[0].status).toBe('imported');
    expect(
      (db.prepare('SELECT COUNT(*) c FROM user_trade_record WHERE is_deleted = 0').get() as { c: number }).c,
    ).toBe(1);
  });

  it('成交族：真·手动标记（MATCHED + confidence=NULL）仍被拦（回归保护）', async () => {
    const store = freshStore('ux02-manual-null');
    const db = store.db;
    const ids = seedFacts(db, [{ id: 1, eventType: 'TRADE_BUY', asset: 'sh600000', balance: 100 }]);
    const factId = ids.get(1)!;
    // markAsManuallyRecorded 置 MATCHED 但不设置信度（confidence=NULL），即「真·手动标记」
    expect(markAsManuallyRecorded(db, UID, factId, null).ok).toBe(true);
    db.prepare(`UPDATE broker_trade_record SET match_confidence = NULL WHERE id = ?`).run(factId);
    queryDuckDBMock.mockResolvedValue([{ symbol: 'sh600000' }]);

    const r = await confirmTrades(db, UID, 't129broker', [{ sourceId: factId }]);
    expect(r.imported).toBe(0);
    expect(r.already).toBe(1);
    expect(r.rows[0].reason).toContain('已手工记录');
  });
});
