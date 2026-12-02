/**
 * 纸面订单理由的中文标签
 *
 * 决策理由 / 成交退出理由（`paper_order.exit_reason`）与未成交原因
 * （`paper_order.unfilled_reason`）在落库时存的是策略引擎的英文枚举
 * （`EntryReason` / `ExitReason` / `SkipReason`），本模块提供**唯一的展示映射**：
 * 未知值（旧数据 / 新增枚举未登记）直接回显原值，前端与后端共用，避免两处漂移。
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

/** 决策理由 / 成交退出理由的展示文案（未知值回显原值） */
export function paperExitReasonLabel(reason: string | null | undefined): string {
  if (reason === null || reason === undefined) return '—';
  return PAPER_EXIT_REASON_LABEL[reason] ?? reason;
}

/** 未成交原因的展示文案（未知值回显原值） */
export function paperUnfilledReasonLabel(reason: string | null | undefined): string {
  if (reason === null || reason === undefined) return '—';
  return PAPER_UNFILLED_REASON_LABEL[reason] ?? reason;
}
