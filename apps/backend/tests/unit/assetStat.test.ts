/**
 * assetStat.test.ts — 单元测试 src/services/assetStat.ts（T60⑥ 双口径数学用例）
 *
 * 覆盖 insertAssetStatSnapshots：
 *   - 空用户表 → inserted=0
 *   - 无持仓无分红 → 全零快照
 *   - 纯价格上涨（无分红）→ priceYield 正确，actualYield = priceYield
 *   - 价格下跌 + 有分红 → actualYield > priceYield（分红补差）
 *   - 价格不变 + 有分红 → priceYield≈0, actualYield>0
 *   - 多标持仓 → 合计市值/成本正确
 *   - batchGetDaily 返回空 + 无前向可填收盘 → 抛错且不写快照（拒绝按 0 市值静默估值）
 *   - 纯分红用户（无买卖）→ 只写分红收益
 *   - 加仓后成本正确（移动加权）
 */
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invest-as-'));
const TEST_DB = path.join(tmpDir, 'as-test.db');
const ORIGINAL_PATH = process.env.SQLITE_DB_PATH;
process.env.SQLITE_DB_PATH = TEST_DB;

// mock marketData（assetStat 内部调 batchGetDaily 取当日收盘价；
// backfill 调 fetchAssetClasses + batchGetDailyRangeByView 取区间 qfq 日线）
const { batchGetDailyMock, batchGetLatestCloseMock, fetchAssetClassesMock, batchGetDailyRangeByViewMock } =
  vi.hoisted(() => ({
    batchGetDailyMock:
      vi.fn<(symbols: string[], date: string, period?: string) => Promise<Map<string, { close: number }>>>(),
    batchGetLatestCloseMock:
      vi.fn<(symbols: string[]) => Promise<Map<string, { date: string; close: number }>>>(),
    fetchAssetClassesMock: vi.fn<() => Promise<Map<string, string>>>(),
    batchGetDailyRangeByViewMock:
      vi.fn<
        (
          byView: Map<string, string[]>,
          from: string,
          to: string,
        ) => Promise<Map<string, Array<{ date: string; close: number }>>>
      >(),
  }));

vi.mock('../../src/services/marketData.js', () => ({
  batchGetDaily: batchGetDailyMock,
  getDailyBySymbol: vi.fn(),
  getDailyRange: vi.fn(),
  batchGetDailyRange: vi.fn(),
  batchGetLatestClose: batchGetLatestCloseMock,
  fetchAssetClasses: fetchAssetClassesMock,
  batchGetDailyRangeByView: batchGetDailyRangeByViewMock,
  isTradingDay: vi.fn(),
  getLatestTradingDay: vi.fn(),
  resolveLatestQuoteDate: vi.fn().mockResolvedValue(null),
  resolveTargetTradeDate: vi.fn().mockResolvedValue(null),
  toDateString: (v: unknown) => String(v),
}));

const { ConfigStore } = await import('../../src/config/configStore.js');
const { insertAssetStatSnapshots, backfillAssetStatSnapshots, computeMonthlyCashFlow } =
  await import('../../src/services/assetStat.js');

function cleanup(): void {
  (ConfigStore as any)._instance = null;
  process.env.SQLITE_DB_PATH = TEST_DB;
}

afterAll(() => {
  if (ORIGINAL_PATH !== undefined) process.env.SQLITE_DB_PATH = ORIGINAL_PATH;
  else delete process.env.SQLITE_DB_PATH;
});

/** 造用户，返回 user_id（幂等：已存在则忽略）*/
function seedUser(username: string): number {
  const db = ConfigStore.getInstance().db;
  db.prepare("INSERT OR IGNORE INTO user_account (username, password_hash, role) VALUES (?, ?, 'user')").run(
    username,
    'x',
  );
  return Number(db.prepare('SELECT id FROM user_account WHERE username = ?').get(username)?.id);
}

/** 造交易记录 */
function seedTrade(
  userId: number,
  assetCode: string,
  tradeType: string,
  quantity: number,
  price: number,
  fee: number,
  date: string,
): void {
  const db = ConfigStore.getInstance().db;
  db.prepare(
    `INSERT INTO user_trade_record
       (user_id, asset_code, trade_type, quantity, price, fee, trade_date, trade_time)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(userId, assetCode, tradeType, quantity, price, fee, date, '09:30:00');
}

/** 读快照 */
function readSnapshot(userId: number, tradeDate: string) {
  const db = ConfigStore.getInstance().db;
  return db
    .prepare(
      `SELECT total_assets_price_yield, total_assets_actual_yield,
              total_profit_price, total_profit_actual
       FROM user_asset_stat WHERE user_id = ? AND trade_date = ?`,
    )
    .get(userId, tradeDate) as
    | {
        total_assets_price_yield: number;
        total_assets_actual_yield: number;
        total_profit_price: number;
        total_profit_actual: number;
      }
    | undefined;
}

const TRADE_DATE = '2026-10-15';

/** mock batchGetDaily：给定 symbol→close 映射 */
function mockPrices(prices: Record<string, number>): void {
  batchGetDailyMock.mockImplementation(async (symbols: string[]) => {
    const m = new Map<string, { close: number }>();
    for (const s of symbols) m.set(s, { close: prices[s] ?? 0 });
    return m;
  });
}

/**
 * 重置状态：清空本文件临时库的全部业务行，并重新指向 TEST_DB。
 *
 * ⚠️ 必须**每个用例前**执行（T81 shuffle 守卫实测）：本文件只在 afterEach 清理时，
 *    首个用例会继承「文件导入阶段其它测试文件写入同一临时库」的残留（实测 7 行用户），
 *    「空用户表」前提失真 → batchGetDaily mock 未设实现时在 assetStat.ts:78 抛 TypeError。
 */
function resetState(): void {
  cleanup(); // 置空单例并确保 env 指向本文件 TEST_DB
  const db = ConfigStore.getInstance().db;
  try {
    db.exec('DELETE FROM user_trade_record');
    db.exec('DELETE FROM user_asset_stat');
    db.exec('DELETE FROM user_asset_rel');
    db.exec('DELETE FROM asset_class');
    db.exec('DELETE FROM user_account');
  } catch {
    /* 首次运行表可能尚未建好 */
  }
  vi.restoreAllMocks();
  batchGetDailyMock.mockReset();
  batchGetDailyMock.mockResolvedValue(new Map());
  batchGetLatestCloseMock.mockReset();
  batchGetLatestCloseMock.mockResolvedValue(new Map());
}

describe('assetStat — insertAssetStatSnapshots', () => {
  beforeEach(resetState);
  afterEach(resetState);

  it('空用户表 → inserted=0', async () => {
    const result = await insertAssetStatSnapshots(TRADE_DATE);
    expect(result.inserted).toBe(0);
  });

  it('无持仓无分红用户 → 全零快照', async () => {
    const userId = seedUser('zero_user');
    const result = await insertAssetStatSnapshots(TRADE_DATE);
    expect(result.inserted).toBe(1);
    const snap = readSnapshot(userId, TRADE_DATE);
    expect(snap).toBeDefined();
    expect(snap!.total_assets_price_yield).toBe(0);
    expect(snap!.total_assets_actual_yield).toBe(0);
    expect(snap!.total_profit_price).toBe(0);
    expect(snap!.total_profit_actual).toBe(0);
  });

  it('纯价格上涨（无分红）→ priceYield 正确，actualYield = priceYield', async () => {
    const userId = seedUser('price_up');
    // 买入 1000 股 @ 10 元，手续费 5 元 → costBasis = 10005
    seedTrade(userId, 'sh600000', 'buy', 1000, 10, 5, '2026-10-01');
    mockPrices({ sh600000: 12 });

    await insertAssetStatSnapshots(TRADE_DATE);
    const snap = readSnapshot(userId, TRADE_DATE)!;

    const costBasis = 1000 * 10 + 5; // 10005
    const priceProfit = 1000 * 12 - costBasis; // 1995
    const expectedPriceYield = priceProfit / costBasis; // ~0.19939

    expect(snap.total_profit_price).toBeCloseTo(priceProfit, 4);
    expect(snap.total_assets_price_yield).toBeCloseTo(expectedPriceYield, 6);
    // 无分红 → actual = price
    expect(snap.total_profit_actual).toBeCloseTo(priceProfit, 4);
    expect(snap.total_assets_actual_yield).toBeCloseTo(expectedPriceYield, 6);
  });

  it('价格下跌 + 有分红 → actualYield > priceYield（分红补差）', async () => {
    const userId = seedUser('price_down_div');
    // 买入 500 股 @ 20 元，手续费 10 元 → costBasis = 10010
    seedTrade(userId, 'sh600000', 'buy', 500, 20, 10, '2026-09-01');
    // 分红 500 股 × 1 元 = 500 元
    seedTrade(userId, 'sh600000', 'dividend', 500, 1, 0, '2026-10-05');
    mockPrices({ sh600000: 18 });

    await insertAssetStatSnapshots(TRADE_DATE);
    const snap = readSnapshot(userId, TRADE_DATE)!;

    const costBasis = 500 * 20 + 10; // 10010
    const priceProfit = 500 * 18 - costBasis; // -1010
    const actualProfit = priceProfit + 500; // -510
    const expectedPriceYield = priceProfit / costBasis; // -0.100899...
    const expectedActualYield = actualProfit / costBasis; // -0.050949...

    expect(snap.total_profit_price).toBeCloseTo(priceProfit, 4);
    expect(snap.total_profit_actual).toBeCloseTo(actualProfit, 4);
    expect(snap.total_assets_price_yield).toBeCloseTo(expectedPriceYield, 6);
    expect(snap.total_assets_actual_yield).toBeCloseTo(expectedActualYield, 6);
    // 分红补差后 actual 收益率比 price 高（亏损更少）
    expect(snap.total_assets_actual_yield).toBeGreaterThan(snap.total_assets_price_yield);
  });

  it('价格不变 + 有分红 → priceYield≈0, actualYield>0', async () => {
    const userId = seedUser('flat_div');
    // 买入 200 股 @ 5 元，手续费 2 元 → costBasis = 1002
    seedTrade(userId, 'sz000001', 'buy', 200, 5, 2, '2026-09-15');
    // 分红 200 股 × 0.3 元 = 60 元
    seedTrade(userId, 'sz000001', 'dividend', 200, 0.3, 0, '2026-10-01');
    mockPrices({ sz000001: 5 });

    await insertAssetStatSnapshots(TRADE_DATE);
    const snap = readSnapshot(userId, TRADE_DATE)!;

    const costBasis = 200 * 5 + 2; // 1002
    const priceProfit = 200 * 5 - costBasis; // -2
    const actualProfit = priceProfit + 60; // 58
    const expectedPriceYield = priceProfit / costBasis; // -0.001996...
    const expectedActualYield = actualProfit / costBasis; // 0.057884...

    expect(snap.total_assets_price_yield).toBeCloseTo(expectedPriceYield, 6);
    expect(snap.total_assets_actual_yield).toBeCloseTo(expectedActualYield, 6);
    expect(snap.total_assets_actual_yield).toBeGreaterThan(0);
  });

  it('多标持仓 → 合计市值/成本正确', async () => {
    const userId = seedUser('multi');
    // 标的 A：买 100 @ 10, fee 1 → costBasis_A = 1001
    seedTrade(userId, 'sh600000', 'buy', 100, 10, 1, '2026-09-01');
    // 标的 B：买 200 @ 20, fee 2 → costBasis_B = 4002
    seedTrade(userId, 'sh600036', 'buy', 200, 20, 2, '2026-09-01');
    // 分红 A：100 * 0.5 = 50
    seedTrade(userId, 'sh600000', 'dividend', 100, 0.5, 0, '2026-10-01');
    mockPrices({ sh600000: 11, sh600036: 22 });

    await insertAssetStatSnapshots(TRADE_DATE);
    const snap = readSnapshot(userId, TRADE_DATE)!;

    const totalCostBasis = 1001 + 4002; // 5003
    const totalMarketValue = 100 * 11 + 200 * 22; // 5500
    const priceProfit = totalMarketValue - totalCostBasis; // 497
    const actualProfit = priceProfit + 50; // 547
    const expectedPriceYield = priceProfit / totalCostBasis; // ~0.099340
    const expectedActualYield = actualProfit / totalCostBasis; // ~0.109334

    expect(snap.total_profit_price).toBeCloseTo(priceProfit, 4);
    expect(snap.total_profit_actual).toBeCloseTo(actualProfit, 4);
    expect(snap.total_assets_price_yield).toBeCloseTo(expectedPriceYield, 6);
    expect(snap.total_assets_actual_yield).toBeCloseTo(expectedActualYield, 6);
  });

  it('batchGetDaily 返回空 Map 且无前向收盘 → 抛错且不写快照（拒绝 close=0 静默估值）', async () => {
    const userId = seedUser('no_data');
    seedTrade(userId, 'sh600000', 'buy', 100, 10, 1, '2026-09-01');
    batchGetDailyMock.mockResolvedValue(new Map());
    batchGetLatestCloseMock.mockResolvedValue(new Map());

    await expect(insertAssetStatSnapshots(TRADE_DATE)).rejects.toThrow('无可用收盘价');
    // 没有写下任何假快照（旧行为会写出 total_profit_price=-1001 的错误快照）
    expect(readSnapshot(userId, TRADE_DATE)).toBeUndefined();
  });

  it('当日缺价但有 ≤快照日的最近收盘 → 前向填充估值并写快照', async () => {
    const userId = seedUser('ffill_user');
    seedTrade(userId, 'sh600000', 'buy', 100, 10, 1, '2026-09-01'); // cost=1001
    batchGetDailyMock.mockResolvedValue(new Map());
    batchGetLatestCloseMock.mockResolvedValue(new Map([['sh600000', { date: '2026-10-14', close: 11 }]]));

    await insertAssetStatSnapshots(TRADE_DATE);
    const snap = readSnapshot(userId, TRADE_DATE)!;
    // 前向填充价 11（10-14 收盘）→ MV=1100，priceProfit=99
    expect(snap.total_profit_price).toBeCloseTo(99, 4);
  });

  it('最近收盘日期晚于快照日 → 不采未来价，抛错不写快照', async () => {
    const userId = seedUser('future_price');
    seedTrade(userId, 'sh600000', 'buy', 100, 10, 1, '2026-09-01');
    batchGetDailyMock.mockResolvedValue(new Map());
    batchGetLatestCloseMock.mockResolvedValue(
      new Map([['sh600000', { date: '2026-10-16', close: 11 }]]), // 晚于 TRADE_DATE='2026-10-15'
    );

    await expect(insertAssetStatSnapshots(TRADE_DATE)).rejects.toThrow('无可用收盘价');
    expect(readSnapshot(userId, TRADE_DATE)).toBeUndefined();
  });

  it('现金类标的无 K 线 → 按成本中性估值（该腿盈亏 0），不阻断快照', async () => {
    const userId = seedUser('cash_user');
    seedTrade(userId, 'sh511880', 'buy', 100, 100, 0, '2026-09-01'); // cost=10000
    ConfigStore.getInstance()
      .db.prepare(
        `INSERT INTO asset_class (symbol, asset_class, rule_hit, source) VALUES (?, 'cash', 'manual_test', 'manual')`,
      )
      .run('sh511880');
    batchGetDailyMock.mockResolvedValue(new Map());
    batchGetLatestCloseMock.mockResolvedValue(new Map());

    await insertAssetStatSnapshots(TRADE_DATE);
    const snap = readSnapshot(userId, TRADE_DATE)!;
    expect(snap.total_profit_price).toBeCloseTo(0, 4);
    expect(snap.total_profit_actual).toBeCloseTo(0, 4);
  });

  it('纯分红用户（无买卖记录）→ 只写分红收益', async () => {
    const userId = seedUser('div_only');
    // 只有分红记录，没有买卖
    seedTrade(userId, 'sh600000', 'dividend', 300, 0.8, 0, '2026-10-01');
    batchGetDailyMock.mockResolvedValue(new Map());

    await insertAssetStatSnapshots(TRADE_DATE);
    const snap = readSnapshot(userId, TRADE_DATE)!;

    // 无持仓 → marketValue=0, costBasis=0
    // 分红 = 300 * 0.8 = 240
    const dividends = 240;
    // priceProfit = 0 - 0 = 0
    // actualProfit = 0 + 240 = 240
    // priceYield: costBasis=0 → 0（除零保护）
    // actualYield: costBasis=0 → 0（除零保护）
    expect(snap.total_profit_price).toBe(0);
    expect(snap.total_profit_actual).toBe(dividends);
    expect(snap.total_assets_price_yield).toBe(0);
    expect(snap.total_assets_actual_yield).toBe(0);
  });

  it('加仓后成本正确（移动加权）', async () => {
    const userId = seedUser('add_buy');
    // 第一次买 100 @ 10, fee 1 → cost=1001
    seedTrade(userId, 'sh600000', 'buy', 100, 10, 1, '2026-09-01');
    // 加仓 100 @ 12, fee 1.5 → totalCostBasis = 1001 + 1200 + 1.5 = 2202.5, qty=200
    seedTrade(userId, 'sh600000', 'add', 100, 12, 1.5, '2026-09-15');
    mockPrices({ sh600000: 11 });

    await insertAssetStatSnapshots(TRADE_DATE);
    const snap = readSnapshot(userId, TRADE_DATE)!;

    const costBasis = 100 * 10 + 1 + 100 * 12 + 1.5; // 2202.5
    const priceProfit = 200 * 11 - costBasis; // -2.5
    expect(snap.total_profit_price).toBeCloseTo(priceProfit, 4);
    expect(snap.total_assets_price_yield).toBeCloseTo(priceProfit / costBasis, 6);
  });
});

describe('assetStat — backfillAssetStatSnapshots（历史快照回补）', () => {
  /** 相对「今天」往前 N 天的 ISO 日期（保证落在 days=365 的回补窗口内，与运行年份无关） */
  function isoDaysAgo(n: number): string {
    return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  }

  /** mock 区间 K 线：给定 symbol → 按日收盘价序列（升序） */
  function mockRangeKlines(series: Record<string, Array<[string, number]>>): void {
    batchGetDailyRangeByViewMock.mockImplementation(async (_byView, _from, _to) => {
      const m = new Map<string, Array<{ date: string; close: number }>>();
      for (const [sym, rows] of Object.entries(series)) {
        m.set(
          sym,
          [...rows].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, close]) => ({ date, close })),
        );
      }
      return m;
    });
  }

  // ⚠️ 套件 `sequence.shuffle=true`：mock 状态必须**每个用例前**重置，不能靠用例顺序
  beforeEach(() => {
    fetchAssetClassesMock.mockReset();
    fetchAssetClassesMock.mockResolvedValue(new Map());
    batchGetDailyRangeByViewMock.mockReset();
    batchGetDailyRangeByViewMock.mockResolvedValue(new Map());
  });

  it('无交易记录 → 不查行情、不写库，filled=0', async () => {
    const userId = seedUser('no_trade_user');
    const result = await backfillAssetStatSnapshots(userId, 365);
    expect(result.filled).toBe(0);
    expect(batchGetDailyRangeByViewMock).not.toHaveBeenCalled();
  });

  it('按 as-of 当日回放：逐日持仓 × 收盘价（前向填充）写入快照', async () => {
    const userId = seedUser('bf_basic');
    const d0 = isoDaysAgo(3); // 买入日（K 线里**没有**这天 → 前向填充 = 0）
    const d1 = isoDaysAgo(2);
    const d2 = isoDaysAgo(1);
    const d3 = isoDaysAgo(0);
    seedTrade(userId, 'sh600000', 'buy', 100, 10, 1, d0); // cost = 1001
    mockRangeKlines({
      sh600000: [
        [d1, 10],
        [d2, 11],
        [d3, 12],
      ],
    });

    const result = await backfillAssetStatSnapshots(userId, 365);
    expect(result.filled).toBe(3);
    expect(result.marketDays).toBe(3);

    // d1：持仓 100（≤d1 有买入），close=10 → mv=1000，priceProfit=-1
    let snap = readSnapshot(userId, d1)!;
    expect(snap.total_profit_price).toBeCloseTo(100 * 10 - 1001, 4);
    // d2：close=11 → 100*11-1001=99
    snap = readSnapshot(userId, d2)!;
    expect(snap.total_profit_price).toBeCloseTo(100 * 11 - 1001, 4);
    // d3：close=12 → 199
    snap = readSnapshot(userId, d3)!;
    expect(snap.total_profit_price).toBeCloseTo(100 * 12 - 1001, 4);
    // 无分红 → 双口径一致
    expect(snap.total_profit_actual).toBeCloseTo(snap.total_profit_price, 4);
  });

  it('无前向可填的收盘价 → close=0 兜底（市值 0，成本照记）', async () => {
    const userId = seedUser('bf_nofill');
    const d0 = isoDaysAgo(2);
    seedTrade(userId, 'sh600000', 'buy', 100, 10, 1, d0);
    mockRangeKlines({}); // 窗口内该标的无任何 K 线

    const result = await backfillAssetStatSnapshots(userId, 365);
    expect(result.filled).toBe(0); // 没有行情日 ⇒ 没有可写快照的交易日
    expect(result.marketDays).toBe(0);
  });

  it('已有快照的日期不被覆盖（ON CONFLICT DO NOTHING）', async () => {
    const userId = seedUser('bf_keep');
    const d1 = isoDaysAgo(1);
    const d2 = isoDaysAgo(0);
    seedTrade(userId, 'sh600000', 'buy', 100, 10, 1, isoDaysAgo(2));
    mockRangeKlines({
      sh600000: [
        [d1, 10],
        [d2, 11],
      ],
    });
    // 先写一条哨兵快照（模拟 cron 某天写过的）
    ConfigStore.getInstance()
      .db.prepare(
        `INSERT INTO user_asset_stat
           (user_id, trade_date, total_assets_price_yield, total_assets_actual_yield,
            total_profit_price, total_profit_actual)
         VALUES (?, ?, 0.4242, 0.4242, 4242, 4242)`,
      )
      .run(userId, d1);

    const result = await backfillAssetStatSnapshots(userId, 365);
    expect(result.filled).toBe(1); // 只补 d2
    expect(result.skippedExisting).toBe(1);

    // 哨兵行原样保留
    const kept = readSnapshot(userId, d1)!;
    expect(kept.total_profit_price).toBe(4242);
    // 补写行是正常口径
    expect(readSnapshot(userId, d2)!.total_profit_price).toBeCloseTo(100 * 11 - 1001, 4);
  });

  it('有分红：actual 口径 = price 口径 + 截至当日的累计分红', async () => {
    const userId = seedUser('bf_div');
    const dBuy = isoDaysAgo(3);
    const dDiv = isoDaysAgo(2);
    const dEnd = isoDaysAgo(0);
    seedTrade(userId, 'sh600000', 'buy', 100, 10, 1, dBuy); // cost=1001
    seedTrade(userId, 'sh600000', 'dividend', 100, 0.5, 0, dDiv); // 分红 50
    mockRangeKlines({
      sh600000: [
        [dBuy, 10],
        [dDiv, 10.5],
        [dEnd, 11],
      ],
    });

    await backfillAssetStatSnapshots(userId, 365);
    const snap = readSnapshot(userId, dEnd)!;
    const priceProfit = 100 * 11 - 1001; // 99
    expect(snap.total_profit_price).toBeCloseTo(priceProfit, 4);
    expect(snap.total_profit_actual).toBeCloseTo(priceProfit + 50, 4);
    expect(snap.total_assets_actual_yield).toBeCloseTo((priceProfit + 50) / 1001, 6);
    expect(snap.total_assets_actual_yield).toBeGreaterThan(snap.total_assets_price_yield);
  });

  it('ETF 标的走 v_etf_qfq 组（分类路由正确）', async () => {
    const userId = seedUser('bf_etf');
    fetchAssetClassesMock.mockResolvedValue(new Map([['sh510300', 'etf']]));
    const d1 = isoDaysAgo(1);
    seedTrade(userId, 'sh510300', 'buy', 1000, 4, 1, isoDaysAgo(2));
    mockRangeKlines({
      sh510300: [[d1, 4.1]],
    });

    await backfillAssetStatSnapshots(userId, 365);
    expect(batchGetDailyRangeByViewMock).toHaveBeenCalled();
    const byView = batchGetDailyRangeByViewMock.mock.calls[0][0] as Map<string, string[]>;
    expect(byView.get('v_etf_qfq')).toEqual(['sh510300']);
    expect(byView.get('v_stock_qfq') ?? []).toEqual([]);
    expect(readSnapshot(userId, d1)!.total_profit_price).toBeCloseTo(1000 * 4.1 - (1000 * 4 + 1), 4);
  });

  it('行情库不可用（品种查询抛错）→ 服务抛错，不落任何快照', async () => {
    const userId = seedUser('bf_down');
    seedTrade(userId, 'sh600000', 'buy', 100, 10, 1, isoDaysAgo(2));
    fetchAssetClassesMock.mockRejectedValue(new Error('duckdb down'));

    await expect(backfillAssetStatSnapshots(userId, 365)).rejects.toThrow('行情库不可用');
    expect(readSnapshot(userId, isoDaysAgo(0))).toBeUndefined();
  });
});

/**
 * computeMonthlyCashFlow —— 月度「现金流口径」盈亏（2026-11 新增）
 *
 * 只读 `user_trade_record`，**不依赖行情**，因此行情库停更的当月也能出数。
 */
describe('assetStat — computeMonthlyCashFlow（月度现金流口径盈亏）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
  });

  afterEach(() => {
    cleanup();
  });

  /** 相对「今天」往前 N 个月的 1 号（本地日期，避免 toISOString 时区把月初挪到上个月）*/
  function monthStart(offset: number): string {
    const d = new Date();
    const dt = new Date(d.getFullYear(), d.getMonth() - offset, 1);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-01`;
  }

  it('买入记流出、卖出记流入、分红记流入、送股/拆分计 0', () => {
    const userId = seedUser('mcf_basic');
    seedTrade(userId, 'sz002436', 'buy', 100, 10, 1, monthStart(1)); // -1001
    seedTrade(userId, 'sz002436', 'reduce', 100, 12, 1, monthStart(1)); // +1199
    seedTrade(userId, 'sz002436', 'dividend', 1, 50, 0, monthStart(0)); // +50
    seedTrade(userId, 'sz002436', 'bonus', 20, 0, 0, monthStart(0)); // 0
    seedTrade(userId, 'sz002436', 'transfer', 30, 0, 0, monthStart(0)); // 0

    const rows = computeMonthlyCashFlow(userId, 12);
    const prev = rows.find((r) => r.month === monthStart(1).slice(0, 7))!;
    const cur = rows.find((r) => r.month === monthStart(0).slice(0, 7))!;
    expect(rows).toHaveLength(2);
    expect(prev.cashFlow).toBeCloseTo(1199 - 1001, 2);
    expect(prev.sellIn).toBeCloseTo(1199, 2);
    expect(prev.buyOut).toBeCloseTo(1001, 2);
    expect(cur.cashFlow).toBeCloseTo(50, 2);
    expect(cur.dividend).toBeCloseTo(50, 2);
  });

  it('窗口外的历史交易不计入（months=12 只回溯 12 个自然月）', () => {
    const userId = seedUser('mcf_window');
    seedTrade(userId, 'sz002436', 'buy', 100, 10, 0, monthStart(24));
    seedTrade(userId, 'sz002436', 'buy', 100, 10, 0, monthStart(0));

    const rows = computeMonthlyCashFlow(userId, 12);
    expect(rows).toHaveLength(1);
    expect(rows[0].cashFlow).toBeCloseTo(-1000, 2);
  });

  it('软删除的交易不计入', () => {
    const userId = seedUser('mcf_deleted');
    seedTrade(userId, 'sz002436', 'buy', 100, 10, 0, monthStart(0));
    ConfigStore.getInstance()
      .db.prepare("UPDATE user_trade_record SET is_deleted = 1 WHERE user_id = ? AND asset_code = 'sz002436'")
      .run(userId);

    expect(computeMonthlyCashFlow(userId, 12)).toEqual([]);
  });

  it('小数 / 非数月份被归一化（months=12.5 ⇒ 与 12 同窗口，不因 Date 截断差一个月）', () => {
    const userId = seedUser('mcf_frac');
    seedTrade(userId, 'sz002436', 'buy', 100, 10, 0, monthStart(12)); // 第 13 个月（窗口外）
    seedTrade(userId, 'sz002436', 'buy', 100, 10, 0, monthStart(0));

    expect(computeMonthlyCashFlow(userId, 12.5)).toEqual(computeMonthlyCashFlow(userId, 12));
    expect(computeMonthlyCashFlow(userId, Number.NaN)).toEqual(computeMonthlyCashFlow(userId, 12));
    expect(computeMonthlyCashFlow(userId, 12.5)).toHaveLength(1);
  });
});
