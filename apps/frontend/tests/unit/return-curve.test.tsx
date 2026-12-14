import { describe, it, expect } from 'vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { PnlBars, YieldCurve, type CurveSlot, type HistoryPoint } from '../../src/components/ReturnCurve';

/**
 * 非有限数值兜底（PR #229 review 评论）
 *
 * `NaN` / `Infinity` 会经 `Math.max` / `Math.min` 污染整个坐标域：
 * - `YieldCurve`：`<path d>` 会输出 `NaN` 坐标，整张图损坏；
 * - `PnlBars`：整排柱的 `y/height` 变 `NaN`。
 * 现在曲线先剔除无效点再绘制（`slotOf` 同步重映射），柱按 0 参与几何计算。
 */

const point = (trade_date: string, yieldPct: number): HistoryPoint => ({
  trade_date,
  total_assets_price_yield: yieldPct,
  total_assets_actual_yield: yieldPct,
  total_profit_price: 0,
  total_profit_actual: 0,
});

describe('ReturnCurve · 非有限数值兜底', () => {
  it('YieldCurve 剔除 NaN/Infinity 点，SVG 坐标不含 NaN，命中圆索引连续', () => {
    render(
      <YieldCurve
        caliber="price"
        points={[
          point('2026-10-01', 0.01),
          point('2026-10-02', Number.NaN),
          point('2026-10-03', Number.POSITIVE_INFINITY),
          point('2026-10-04', 0.03),
        ]}
      />,
    );

    const svg = document.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg!.outerHTML).not.toMatch(/NaN/);
    // 只剩 2 个有效点 → 命中圆按过滤后的下标连续编号
    expect(screen.getByTestId('yield-point-0')).toBeInTheDocument();
    expect(screen.getByTestId('yield-point-1')).toBeInTheDocument();
    expect(screen.queryByTestId('yield-point-2')).toBeNull();
    expect(screen.getByText(/期末收益率 3\.00%/)).toBeInTheDocument();
  });

  it('YieldCurve 全部点非有限 → 数据异常提示，不渲染 SVG', () => {
    render(<YieldCurve caliber="price" points={[point('2026-10-01', Number.NaN)]} />);
    expect(screen.getByText(/收益率数据异常/)).toBeInTheDocument();
    expect(document.querySelector('svg')).toBeNull();
  });

  it('PnlBars 非有限现金流按 0 参与几何计算，坐标不含 NaN', () => {
    const slots: CurveSlot[] = [
      { key: 202610, label: '2026-10', yieldPct: 1, cashFlow: Number.NaN },
      { key: 202611, label: '2026-11', yieldPct: null, cashFlow: 100 },
    ];
    render(<PnlBars slots={slots} />);

    const svg = document.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg!.outerHTML).not.toMatch(/NaN/);
    expect(screen.getByTestId('pnl-bar-0')).toBeInTheDocument();
    expect(screen.getByTestId('pnl-bar-1')).toBeInTheDocument();
  });
});
