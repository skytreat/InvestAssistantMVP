/**
 * 纸面账户可绑定策略（PA-07）
 *
 * D4：账户锁定 `(strategy_id, strategy_version)`，运行时**精确匹配**；
 * 不做「同 id 取最新版本」的隐式升级 —— 否则同一条账本会被不同版本的策略解释，
 * 历史结果不可复现。
 *
 * 目前只登记仓库内置策略；插件策略接入属 S2 起的扩展项。
 */
import type { ParamField } from '../pluginEngine.js';
import type { Strategy } from '../backtest/strategy/types.js';
import { buyAndHoldStrategy } from '../backtest/strategies/buyAndHold.js';
import { createWufuRotationStrategy } from '../backtest/strategies/wufuRotation/index.js';
import { createDualMomentumStrategy } from '../backtest/strategies/dualmomentum/index.js';
import {
  COMBO_SIGNAL_STRATEGY_ID,
  COMBO_SIGNAL_STRATEGY_VERSION,
  createComboSignalStrategy,
} from '../backtest/strategies/comboSignal.js';
import { dbComboSignalSource } from './comboSignalSource.js';
import { PaperError } from './errors.js';

interface BuiltinEntry {
  id: string;
  version: string;
  create: () => Strategy;
}

const BUILTINS: readonly BuiltinEntry[] = [
  { id: buyAndHoldStrategy.id, version: buyAndHoldStrategy.version, create: () => buyAndHoldStrategy },
  {
    id: 'wufu-rotation',
    version: '5.2.0-m3',
    create: () => createWufuRotationStrategy(),
  },
  {
    // DualMomentum：池内轮动、多标的，与 wufu 同类；
    // id/version 必须与 `strategies/dualmomentum/index.ts` 的 `defineStrategy` 声明逐字一致。
    //
    // 🔖 **版本 `das-3.3`**（2026-11-13）：ADR-022（跑赢档 7 项 opt-in 转缺省）+
    //    ADR-024（基准破位切防御）+ ADR-032（缺省补 3 类数据质量过滤）**三次改了策略语义** ⇒
    //    按 D4「账户锁定 (id, version)、不做隐式升级，否则同一条账本会被不同版本的策略解释」升版本。
    //    旧版本账户将不再匹配（`STRATEGY_VERSION_NOT_FOUND`）——
    //    本地/生产均无已存在的 dualmomentum 纸面账户，暂无迁移负担。
    //
    // ✅ **纸面保真状态（2026-11-13，A1 + ADR-032 修复后）**：
    //    - 止盈 / 再平衡 / 高水位止损：L2 退出逻辑本就生效（`index.ts` L2 段，看持仓+价格，不受 L1 路径影响）；
    //    - 止损/止盈冷却：写入靠 `onFill`（ADR-025 A1 已把历史 `filled` 订单回放喂 `onFill`，冷却可累积），
    //      读取在 L1（`advanceCooldown` → `cooling`）；ADR-032 缺省 `enforceDataQuality=true` 后，
    //      档 3 重建路径也补判 `COOLDOWN` ⇒ 冷却**在跑赢档缺省下真正生效**。
    //    - 例外（ADR-024）：「基准破位切防御」不依赖成交事件，本就真实工作。
    //    ⚠️ 残留边界：旧订单无 `exit_reason` ⇒ 回放兜底为 `rebalance`（不触发冷却）；新建账户不受影响。
    //    纸面结果仍以方案 D 为口径，不与回测结果互相校验（详见 `docs/audit/dualmomentum-l1-alignment.md`）。
    id: 'dualmomentum',
    version: 'das-3.3',
    create: () => createDualMomentumStrategy(),
  },
  {
    // T133 / PA-09：组合信号跟随 —— 只读已预生成的 `combo:<id>` 信号（D3：判据只有一份），
    // 账户参数 `comboId` / `weight` 由建户时的 params 决定；不碰结算与盈亏口径。
    id: COMBO_SIGNAL_STRATEGY_ID,
    version: COMBO_SIGNAL_STRATEGY_VERSION,
    create: () => createComboSignalStrategy({ source: dbComboSignalSource }),
  },
];

/** 按 (id, version) 精确解析；版本不符与 id 不存在是两类不同错误 */
export function resolvePaperStrategy(id: string, version: string): Strategy {
  const entry = BUILTINS.find((e) => e.id === id);
  if (!entry) {
    throw new PaperError('STRATEGY_NOT_FOUND', 400, `策略 ${id} 未登记为纸面可用策略`);
  }
  if (entry.version !== version) {
    throw new PaperError(
      'STRATEGY_VERSION_NOT_FOUND',
      400,
      `策略 ${id} 不存在版本 ${version}（当前可用：${entry.version}）`,
    );
  }
  return entry.create();
}

/** 供建户 / 前端展示使用：可绑定策略清单（含参数 schema） */
export function listPaperStrategies(): {
  id: string;
  version: string;
  name: string;
  paramSchema: ParamField[];
}[] {
  return BUILTINS.map((e) => {
    const s = e.create();
    return { id: s.id, version: s.version, name: s.name, paramSchema: s.paramSchema };
  });
}
