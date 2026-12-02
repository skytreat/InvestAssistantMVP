/**
 * 纸面订单理由的中文标签（前端副本）
 *
 * ⚠️ 与后端 `apps/backend/src/services/paper/paperReasons.ts` **逐字一致**（本仓库惯例：
 *    前端不 import 后端源码，只通过 HTTP API 通信；展示映射在前端照后端口径复制一份，
 *    见 `src/api/errorMessages.ts` 的同样做法）。**后端加新枚举时两处必须同步**。
 *
 * 决策理由 / 成交退出理由（`paper_order.exit_reason`）与未成交原因
 * （`paper_order.unfilled_reason`）在落库时存英文枚举，本模块提供展示映射，
 * 未知值（旧数据 / 未登记枚举）回显原值。
 */

/** 决策理由 + 成交退出理由（`exit_reason` 列，含回放兜底值 `unknown`） */
export const PAPER_EXIT_REASON_LABEL: Record<string, string> = {
  'candidate-top': '候选池首位',
  'holding-retained': '持仓保留',
  'defensive-fallback': '防御切换',
  rebalance: '再平衡',
  manual: '手动',
  'weak-period-exit': '走弱期退出',
  'drop-from-pool': '掉出池子',
  'out-of-candidate': '掉出候选',
  'stop-loss': '止损',
  'take-profit': '止盈',
  'take-profit-trailing': '追踪止盈',
  'momentum-decay': '动量衰减',
  'rebalance-replace': '再平衡替换',
  'end-of-backtest': '回测结束',
  'exit-of-backtest': '回测结束',
  unknown: '未知',
};

/** 未成交原因（`unfilled_reason` 列，枚举见 simulator 的 SkipReason） */
export const PAPER_UNFILLED_REASON_LABEL: Record<string, string> = {
  suspended: '停牌',
  'limit-up': '涨停无法买入',
  'limit-down': '跌停无法卖出',
  't-plus-1': 'T+1 限制',
  'no-position': '无持仓可卖',
  'round-lot-zero': '不足一手',
  'below-min-notional': '低于最小成交额',
  'insufficient-cash': '现金不足',
  'no-target-value': '无目标金额',
  'turnover-capped': '换手上限',
};

/** 决策理由 / 成交退出理由的展示文案（未知值回显原值，null 显示占位符） */
export function paperExitReasonLabel(reason: string | null | undefined): string {
  if (reason === null || reason === undefined) return '—';
  return PAPER_EXIT_REASON_LABEL[reason] ?? reason;
}

/** 未成交原因的展示文案（未知值回显原值，null 显示占位符） */
export function paperUnfilledReasonLabel(reason: string | null | undefined): string {
  if (reason === null || reason === undefined) return '—';
  return PAPER_UNFILLED_REASON_LABEL[reason] ?? reason;
}
