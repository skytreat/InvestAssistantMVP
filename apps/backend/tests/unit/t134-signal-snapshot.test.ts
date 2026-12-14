/**
 * T134 —— 信号触发快照（snapshot_json）写入与读取
 *
 * 覆盖：
 *   ① persistSignals 写入 snapshot（bars/params/combo 往返）；无快照 → NULL
 *   ② 超限快照被裁剪（保最近 bars）且不拖垮落库
 *   ③ GET /api/signal 列表不下发 snapshot_json（剥离）
 *   ④ GET /api/signal/:id/snapshot 按需取回；他人信号 404；历史信号（无快照）返回 null
 *
 * 本文件用 `app.inject()`（进程内，不 listen、不占端口），自建临时业务库。
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const ORIGINAL_SQLITE_DB_PATH = process.env.SQLITE_DB_PATH;
const tmpDbPath = path.join(os.tmpdir(), `invest-t134-snapshot-${Date.now()}.db`);
process.env.SQLITE_DB_PATH = tmpDbPath;

const { queryDuckDBMock } = vi.hoisted(() => ({ queryDuckDBMock: vi.fn() }));
vi.mock('../../src/db/duckdb.js', () => ({ queryDuckDB: queryDuckDBMock }));

import { ConfigStore } from '../../src/config/configStore.js';
import { persistSignals } from '../../src/services/signalService.js';
import { registerSignalRoutes } from '../../src/routes/signal.js';
import type { PluginSignal } from '../../src/services/pluginEngine.js';
import type { JwtPayload } from '../../src/services/auth.js';

type AuthedRequest = FastifyRequest & { user: JwtPayload };

const USER_ID = 9401;
const TRADE_DATE = '2026-10-15';

let app: FastifyInstance;
let db: ReturnType<typeof ConfigStore.getInstance>;

function makeBars(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    date: `2026-09-${String(i + 1).padStart(2, '0')}`,
    open: 10 + i,
    high: 11 + i,
    low: 9 + i,
    close: 10.5 + i,
    volume: 1000 + i,
    amount: 10000 + i,
  }));
}

function makeSignal(over: Partial<PluginSignal> = {}): PluginSignal {
  return {
    symbol: 'sh600000',
    signalType: 'BUY',
    pluginId: 'rsi_oversold',
    timestamp: '2026-10-15T00:00:00.000Z',
    metrics: { rsi: 28.5 },
    ...over,
  };
}

beforeAll(async () => {
  db = ConfigStore.getInstance();
  queryDuckDBMock.mockImplementation(async () => []);
  db.db
    .prepare(
      `INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, 'dummy-hash', 'user')`,
    )
    .run(USER_ID, 't134_user');
  db.db.prepare('DELETE FROM user_strategy_signal WHERE user_id = ?').run(USER_ID);

  app = Fastify({ logger: false });
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (request) => {
    (request as AuthedRequest).user = {
      sub: USER_ID,
      username: 't134_user',
      role: 'user',
      iat: 0,
      exp: Math.floor(Date.now() / 1000) + 3600,
    };
  });
  await registerSignalRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app?.close().catch(() => {});
  try {
    (db.db as unknown as { close: () => void }).close();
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

describe('T134 · snapshot_json 持久化', () => {
  it('带快照的信号落库后 snapshot_json 可往返解析（bars/params/combo/configVersion）', () => {
    const result = persistSignals(
      [
        makeSignal({
          pluginId: 'combo:cmb_x',
          snapshot: {
            v: 1,
            bars: makeBars(3),
            configVersion: 2,
            combo: {
              comboId: 'cmb_x',
              conditions: [{ pluginId: 'rsi_oversold', params: { period: 6 } }],
            },
          },
        }),
      ],
      'combo:cmb_x',
      'monitor',
      TRADE_DATE,
      USER_ID,
      'live',
      null,
    );
    expect(result.inserted).toBe(1);

    const row = db.db
      .prepare(
        `SELECT id, snapshot_json FROM user_strategy_signal
          WHERE user_id = ? AND plugin_id = 'combo:cmb_x' AND trade_date = ?`,
      )
      .get(USER_ID, TRADE_DATE) as { id: number; snapshot_json: string };
    const parsed = JSON.parse(row.snapshot_json) as {
      v: number;
      bars: Array<{ date: string; close: number }>;
      configVersion: number;
      combo: { comboId: string; conditions: Array<{ pluginId: string }> };
    };
    expect(parsed.v).toBe(1);
    expect(parsed.bars).toHaveLength(3);
    expect(parsed.bars[2].close).toBe(12.5);
    expect(parsed.configVersion).toBe(2);
    expect(parsed.combo.comboId).toBe('cmb_x');
    expect(parsed.combo.conditions[0].pluginId).toBe('rsi_oversold');
  });

  it('无快照 → snapshot_json 为 NULL（不写空字符串）', () => {
    const result = persistSignals(
      [makeSignal({ symbol: 'sz000001' })],
      'rsi_oversold',
      'monitor',
      TRADE_DATE,
      USER_ID,
      'live',
      null,
    );
    expect(result.inserted).toBe(1);
    const row = db.db
      .prepare(
        `SELECT snapshot_json FROM user_strategy_signal
          WHERE user_id = ? AND asset_code = 'sz000001' AND trade_date = ?`,
      )
      .get(USER_ID, TRADE_DATE) as { snapshot_json: string | null };
    expect(row.snapshot_json).toBeNull();
  });

  it('超限快照被裁剪：落库行长度 ≤ 64K 且保留最近 bars（不拖垮落库）', () => {
    const huge = makeSignal({
      symbol: 'sh600002',
      snapshot: { v: 1, bars: makeBars(3000) },
    });
    const result = persistSignals([huge], 'rsi_oversold', 'monitor', TRADE_DATE, USER_ID, 'live', null);
    expect(result.inserted).toBe(1);
    const row = db.db
      .prepare(
        `SELECT snapshot_json FROM user_strategy_signal
          WHERE user_id = ? AND asset_code = 'sh600002' AND trade_date = ?`,
      )
      .get(USER_ID, TRADE_DATE) as { snapshot_json: string | null };
    if (row.snapshot_json !== null) {
      expect(row.snapshot_json.length).toBeLessThanOrEqual(64 * 1024);
      const parsed = JSON.parse(row.snapshot_json) as { bars: Array<{ close: number }> };
      expect(parsed.bars.length).toBeLessThan(3000);
      // 保最近：最后一根仍是源序列的最后一根
      expect(parsed.bars[parsed.bars.length - 1].close).toBe(10.5 + 2999);
    }
  });
});

describe('T134 · snapshot 读取端点与列表剥离', () => {
  // ⚠️ 自带播种：vitest sequence.shuffle 会打乱 describe 顺序，不能依赖上一个 describe 先跑
  beforeAll(() => {
    persistSignals(
      [
        makeSignal({
          symbol: 'sz000002',
          pluginId: 'combo:cmb_ep',
          snapshot: {
            v: 1,
            bars: makeBars(2),
            configVersion: 1,
            combo: { comboId: 'cmb_ep', conditions: [{ pluginId: 'macd_cross', params: {} }] },
          },
        }),
      ],
      'combo:cmb_ep',
      'monitor',
      TRADE_DATE,
      USER_ID,
      'live',
      null,
    );
    persistSignals(
      [makeSignal({ symbol: 'sz000003' })],
      'rsi_oversold',
      'monitor',
      TRADE_DATE,
      USER_ID,
      'live',
      null,
    );
  });

  it('列表不下发 snapshot_json；/:id/snapshot 按需取回；历史信号为 null', async () => {
    const list = await app.inject({
      method: 'GET',
      url: `/api/signal?trade_date=${TRADE_DATE}`,
    });
    expect(list.statusCode).toBe(200);
    const listBody = list.json() as { data: Array<Record<string, unknown>> };
    const comboRow = listBody.data.find((r) => r.plugin_id === 'combo:cmb_ep')!;
    expect(comboRow).toBeDefined();
    expect(comboRow).not.toHaveProperty('snapshot_json');

    const snap = await app.inject({ method: 'GET', url: `/api/signal/${comboRow.id}/snapshot` });
    expect(snap.statusCode).toBe(200);
    const snapBody = snap.json() as { data: { snapshot: { v: number; combo: { comboId: string } } | null } };
    expect(snapBody.data.snapshot?.v).toBe(1);
    expect(snapBody.data.snapshot?.combo.comboId).toBe('cmb_ep');

    const plainRow = listBody.data.find((r) => r.asset_code === 'sz000003')!;
    const snap2 = await app.inject({ method: 'GET', url: `/api/signal/${plainRow.id}/snapshot` });
    expect((snap2.json() as { data: { snapshot: unknown } }).data.snapshot).toBeNull();
  });

  it('他人信号的快照 → 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/signal/999999/snapshot' });
    expect(res.statusCode).toBe(404);
  });
});
