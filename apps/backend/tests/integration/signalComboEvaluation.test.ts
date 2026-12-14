/**
 * T155-① —— GET /api/signal 透出组合已评估留痕（combo_evaluation）
 *
 * 验证：
 *   ① 无组合求值日志 → combo_evaluation = null（前端回退「未评估」文案）
 *   ② 最新 log_date 的求值明细被透出（matched=false 不落信号表也能区分「已评估未命中」）
 *   ③ 同日多次求值取最新一条（id 最大）；旧日期记录不混入
 *   ④ 只返回当前用户自己的组合（他人组合不透出）
 *
 * 本文件自建空业务库（同 `signalAdoption.test.ts` 的做法），不复用 `_helpers.ts`。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { ConfigStore } from '../../src/config/configStore.js';
import { registerRoutes } from '../../src/routes/index.js';
import { signToken } from '../../src/services/auth.js';
import { createCombo } from '../../src/services/comboRepo.js';

const _TMP_DIR = mkdtempSync(path.join(os.tmpdir(), 'invest-signal-comboeval-'));
const _DB_PATH = path.join(_TMP_DIR, 'comboeval-business.db');
const _origSqlitePath = process.env.SQLITE_DB_PATH;

process.env.SQLITE_DB_PATH = _DB_PATH;
(ConfigStore as any)._instance = null;

const USER_ID = 1;
const OTHER_USER_ID = 2;
const TOKEN = signToken({ sub: USER_ID, username: 'comboeval_user', role: 'admin' });

let app: Awaited<ReturnType<typeof Fastify>>;
let ownComboId = '';
let otherComboId = '';

function insertEvalLog(logDate: string, comboId: string, signals: number): void {
  ConfigStore.getInstance()
    .db.prepare(
      `INSERT INTO system_log (log_date, log_type, level, message, detail)
     VALUES (?, 'plugin_execute', 'INFO', ?, ?)`,
    )
    .run(
      logDate,
      `组合「x」(${comboId}) 求值完成`,
      JSON.stringify({ comboId, configVersion: 3, assetScope: 'all', symbols: 5, signals }),
    );
}

async function getSignal() {
  const res = await app.inject({
    method: 'GET',
    url: '/api/signal?trade_date=2026-12-13',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as {
    combo_evaluation: {
      trade_date: string;
      combos: Array<{ combo_id: string; matched: boolean; signal_count: number }>;
    } | null;
  };
}

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(cors, { origin: true });
  await registerRoutes(app);

  const db = ConfigStore.getInstance().db;
  db.prepare(
    'INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, ?)',
  ).run(USER_ID, 'comboeval_user', 'x', 'admin');
  db.prepare(
    'INSERT OR IGNORE INTO user_account (id, username, password_hash, role) VALUES (?, ?, ?, ?)',
  ).run(OTHER_USER_ID, 'comboeval_other', 'x', 'user');

  const conditions = [
    { pluginId: 'macd_cross', params: { fast: 12, slow: 26 } },
    { pluginId: 'volume_breakout', params: { ratio: 1.5 } },
  ];
  ownComboId = createCombo(db, { userId: USER_ID, name: '自有组合', conditions }).id;
  otherComboId = createCombo(db, { userId: OTHER_USER_ID, name: '他人组合', conditions }).id;
}, 10000);

afterAll(async () => {
  await app.close();
  (ConfigStore as any)._instance = null;
  if (_origSqlitePath !== undefined) {
    process.env.SQLITE_DB_PATH = _origSqlitePath;
  } else {
    delete process.env.SQLITE_DB_PATH;
  }
  try {
    rmSync(_TMP_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

// ⚠️ 单用例顺序断言：本文件测试间共享同一 DB 且 `loadComboEvaluation` 按全局 MAX(log_date)
// 取数，拆多用例会被 vitest sequence.shuffle 打乱先后而互相污染（首版实测踩过）。
describe('T155-① combo_evaluation', () => {
  it('空→已评估未命中（不含他人/旧日期）→同日更新为命中，顺序贯通', async () => {
    // ① 无求值日志 → null（前端回退「未评估」文案）
    expect((await getSignal()).combo_evaluation).toBeNull();

    // ② 已评估未命中：只透出最新日期的自有组合明细
    insertEvalLog('2026-12-12', ownComboId, 2); // 旧日期有命中，不应混入
    insertEvalLog('2026-12-13', ownComboId, 0); // 最新日期未命中
    insertEvalLog('2026-12-13', otherComboId, 5); // 他人组合不透出
    expect((await getSignal()).combo_evaluation).toEqual({
      trade_date: '2026-12-13',
      combos: [{ combo_id: ownComboId, config_version: 3, matched: false, signal_count: 0 }],
    });

    // ③ 同日多次求值取最新一条（后写的命中记录覆盖先写的未命中）
    insertEvalLog('2026-12-13', ownComboId, 3);
    expect((await getSignal()).combo_evaluation?.combos).toEqual([
      { combo_id: ownComboId, config_version: 3, matched: true, signal_count: 3 },
    ]);
  });
});
