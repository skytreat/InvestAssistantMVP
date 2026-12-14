import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import React from 'react';
import PortfolioReturn from '../../src/pages/PortfolioReturn';
import PositionCard from '../../src/components/PositionCard';
import { mockResponse, renderWithRouter } from '../helpers';

/**
 * V3.8 T146/T147 组合域用例
 *
 * - T147 收益页：总收益大字 + 风险/现金分项（钱从哪来）+ 费用单独显示 + 口径说明入口（必须存在）+ 券商筛选
 * - T146 持仓卡：现金类标签 + 券商维度列（'mixed' → 多券商；null → 手工）
 */

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));

vi.mock('../../src/api/client', () => ({
  api: { get: getMock, post: vi.fn() },
  onSessionExpired: () => () => {},
  emitSessionExpired: () => {},
  currentPath: () => '/portfolio/return',
}));

const RETURN_DATA = {
  risk: { pnl: 1200, cost: 20000, rate: 6, realized: 800, dividend: 200, fees: 350 },
  cash: { pnl: 300, cost: 50000, rate: 0.6, repoInterest: 260, cashEtfChange: 40 },
  total: { pnl: 1500, cost: 70000, rate: 2.1, assets: 71500, invested: 70000, fees: 350 },
  caliberNote: '成本口径；与券商资金流水口径差异：逆回购利息按配对结果计。',
};

beforeEach(() => {
  vi.clearAllMocks();
  getMock.mockImplementation((url: string) => {
    if (url === '/portfolio/return') return Promise.resolve(mockResponse(RETURN_DATA));
    if (url === '/broker-import/batches')
      return Promise.resolve(mockResponse({ batches: [{ broker_code: 'gt' }] }));
    // 只读收益曲线数据源（默认空 → 空态）
    if (url === '/asset-stat/history') return Promise.resolve(mockResponse([]));
    if (url === '/asset-stat/monthly-cashflow') return Promise.resolve(mockResponse([]));
    return Promise.reject(new Error(`unexpected get ${url}`));
  });
});

describe('T147 收益页 /portfolio/return', () => {
  it('总收益大字 + 分项展开 + 费用单独显示 + 口径说明入口', async () => {
    renderWithRouter(<PortfolioReturn />, { initialEntries: ['/portfolio/return'] });

    await waitFor(() => expect(screen.getByText('+2.1%')).toBeInTheDocument());
    // 分项（钱从哪来）
    expect(screen.getByText('已实现盈亏')).toBeInTheDocument();
    expect(screen.getByText('逆回购利息')).toBeInTheDocument();
    expect(screen.getByText('货币 ETF 市值变动')).toBeInTheDocument();
    // 费用单独显示
    expect(screen.getByText(/累计费用 350/)).toBeInTheDocument();
    // 口径说明入口（默认收起，点开可见）
    expect(screen.getByRole('button', { name: '口径说明' })).toBeInTheDocument();
  });

  it('口径说明点开可见（caliberNote 必须可呈现）', async () => {
    const user = (await import('@testing-library/user-event')).default.setup();
    renderWithRouter(<PortfolioReturn />, { initialEntries: ['/portfolio/return'] });
    await waitFor(() => expect(screen.getByRole('button', { name: '口径说明' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: '口径说明' }));
    expect(screen.getByText(/与券商资金流水口径差异/)).toBeInTheDocument();
  });

  it('券商筛选：选择后带 brokerCode 请求', async () => {
    const user = (await import('@testing-library/user-event')).default.setup();
    renderWithRouter(<PortfolioReturn />, { initialEntries: ['/portfolio/return'] });
    await waitFor(() => expect(screen.getByRole('combobox')).toBeInTheDocument());
    await user.selectOptions(screen.getByRole('combobox'), 'gt');
    await waitFor(() =>
      expect(
        getMock.mock.calls.some((c) => c[0] === '/portfolio/return' && c[1]?.params?.brokerCode === 'gt'),
      ).toBe(true),
    );
  });

  it('收益曲线：有快照时渲染柱+线，周期/口径可切换，且无补齐按钮（只读）', async () => {
    const user = (await import('@testing-library/user-event')).default.setup();
    getMock.mockImplementation((url: string) => {
      if (url === '/portfolio/return') return Promise.resolve(mockResponse(RETURN_DATA));
      if (url === '/broker-import/batches') return Promise.resolve(mockResponse({ batches: [] }));
      if (url === '/asset-stat/history')
        return Promise.resolve(
          mockResponse([
            {
              trade_date: '2026-06-30',
              total_assets_price_yield: 0.015,
              total_assets_actual_yield: 0.018,
              total_profit_price: 1000,
              total_profit_actual: 1200,
            },
            {
              trade_date: '2026-07-31',
              total_assets_price_yield: 0.021,
              total_assets_actual_yield: 0.024,
              total_profit_price: 1400,
              total_profit_actual: 1700,
            },
          ]),
        );
      if (url === '/asset-stat/monthly-cashflow')
        return Promise.resolve(
          mockResponse([
            { month: '2026-06', cashFlow: 1200, buyOut: 0, sellIn: 1000, dividend: 200 },
            { month: '2026-07', cashFlow: -300, buyOut: 300, sellIn: 0, dividend: 0 },
          ]),
        );
      return Promise.reject(new Error(`unexpected get ${url}`));
    });
    renderWithRouter(<PortfolioReturn />, { initialEntries: ['/portfolio/return'] });

    await waitFor(() => expect(screen.getByTestId('yield-point-0')).toBeInTheDocument());
    expect(screen.getByTestId('yield-point-1')).toBeInTheDocument();
    expect(screen.getByTestId('pnl-bar-0')).toBeInTheDocument();
    expect(screen.getByText(/期末收益率 2\.10%/)).toBeInTheDocument();
    // 只读：不渲染「补齐历史快照」入口（写操作仍只在复盘页）
    expect(screen.queryByTestId('backfill-snapshots')).toBeNull();

    await user.click(screen.getByRole('button', { name: '季度' }));
    expect(screen.getByRole('button', { name: '季度' })).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: '实际口径' }));
    expect(screen.getByRole('button', { name: '实际口径' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByText(/实际口径（含分红现金流）/).length).toBeGreaterThan(0);
  });

  it('收益曲线：无快照时展示空态文案且无补齐按钮', async () => {
    renderWithRouter(<PortfolioReturn />, { initialEntries: ['/portfolio/return'] });
    await waitFor(() => expect(screen.getByText('暂无历史快照（每天 17:02 自动写入）')).toBeInTheDocument());
    expect(screen.queryByTestId('backfill-snapshots')).toBeNull();
  });
});

describe('T146 持仓卡 券商/现金类维度', () => {
  const basePosition = {
    asset_code: 'sh511880',
    totalQuantity: 1000,
    totalCostBasis: 100000,
    avgCost: 100,
    realizedPnL: 0,
    currentPrice: 100,
    priceDate: '2026-10-24',
    marketValue: 100000,
    unrealizedPnl: 0,
    unrealizedYield: 0,
    weight: 1,
    prevClose: 100,
    signal: null,
    name: '华宝现金',
    industry: null,
  };

  it('现金类标签 + 单券商显示', () => {
    renderWithRouter(
      <PositionCard
        position={{ ...basePosition, asset_class: 'cash', broker_code: 'gt' } as never}
        assetType="etf"
      />,
    );
    expect(screen.getByTestId('position-card-cash')).toBeInTheDocument();
    expect(screen.getByTestId('position-card-broker')).toHaveTextContent('券商：gt');
  });

  it('多券商 → 「多券商」；纯手工 → 「手工」', () => {
    const { unmount } = renderWithRouter(
      <PositionCard
        position={{ ...basePosition, asset_class: 'cash', broker_code: 'mixed' } as never}
        assetType="etf"
      />,
    );
    expect(screen.getByTestId('position-card-broker')).toHaveTextContent('多券商');
    unmount();

    renderWithRouter(
      <PositionCard position={{ ...basePosition, broker_code: null } as never} assetType="etf" />,
    );
    expect(screen.getByTestId('position-card-broker')).toHaveTextContent('手工');
  });

  it('非现金类不渲染现金标签；旧接口（无字段）不渲染券商 chip', () => {
    const { unmount } = renderWithRouter(<PositionCard position={basePosition as never} assetType="etf" />);
    expect(screen.queryByTestId('position-card-cash')).toBeNull();
    expect(screen.queryByTestId('position-card-broker')).toBeNull();
    unmount();
  });
});
