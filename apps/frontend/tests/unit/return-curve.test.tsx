import { describe, it, expect } from 'vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';
import {
  PnlBars,
  YieldCurve,
  buildCurveSeries,
  periodKeyOf,
  slotOfPoints,
  type CurveSlot,
  type HistoryPoint,
} from '../../src/components/ReturnCurve';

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

  it('YieldCurve 同槽位多点只保留最后一个（未分桶调用不重叠）', () => {
    render(
      <YieldCurve
        caliber="price"
        points={[point('2026-10-01', 0.01), point('2026-10-31', 0.03)]}
        slotOf={[0, 0]}
        slotCount={1}
      />,
    );

    // 两点同槽 → 留最后一天，折线不退化为一竖线
    expect(screen.getAllByTestId(/^yield-point-/)).toHaveLength(1);
    expect(screen.getByText(/期末收益率 3\.00%/)).toBeInTheDocument();
  });

  it('buildCurveSeries 非有限收益归一为 null；slotOfPoints 按原始点下标对齐槽位', () => {
    const points = [point('2026-08-31', 0.01), point('2026-09-30', Number.NaN), point('2026-10-31', 0.03)];
    const slots = buildCurveSeries(
      points,
      [{ month: '2026-07', cashFlow: 10, buyOut: 0, sellIn: 10, dividend: 0 }],
      'monthly',
      'price',
    );

    // 2026-07 只有现金流 → 槽 0；三个快照点依次落在槽 1 / 2 / 3
    expect(slots.map((s) => s.key)).toEqual([
      periodKeyOf('2026-07-01', 'monthly'),
      periodKeyOf('2026-08-31', 'monthly'),
      periodKeyOf('2026-09-30', 'monthly'),
      periodKeyOf('2026-10-31', 'monthly'),
    ]);
    expect(slots[0].yieldPct).toBeNull();
    expect(slots[1].yieldPct).toBeCloseTo(1);
    expect(slots[2].yieldPct).toBeNull();
    expect(slots[3].yieldPct).toBeCloseTo(3);
    // 映射长度恒等于原始点数：中间无效点保留占位，剔除后不会整体错位
    expect(slotOfPoints(points, slots, 'monthly')).toEqual([1, 2, 3]);
    // 页面提示条件（NaN 已归一为 null，`!Number.isFinite` 同时覆盖 null 与脏 NaN）
    expect(slots.some((s) => !Number.isFinite(s.yieldPct))).toBe(true);
  });
});
