import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useState } from 'react';
import SymbolAutocomplete from '../../src/components/SymbolAutocomplete';
import { mockResponse, renderWithRouter } from '../helpers';

/**
 * V3.8 T142 · SymbolAutocomplete 增强（PRD_v3 §2.1/§2.2 · INV-S1-*）
 *
 * 覆盖：防抖 200ms / 10 条上限 / 现金类标签 / 唯一命中自动确认 / 确认态提示 / 键盘导航
 */

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));

vi.mock('../../src/api/client', () => ({
  api: { get: getMock },
  onSessionExpired: () => () => {},
  emitSessionExpired: () => {},
  currentPath: () => '/trade',
}));

/** 受控 harness（组件 value/onChange 必须接外部 state）*/
function Harness({
  onValue,
  onSelect,
  onKeyDown,
  initial = '',
}: {
  onValue?: (v: string) => void;
  onSelect?: (opt: { symbol: string; name: string }) => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
  initial?: string;
}) {
  const [val, setVal] = useState(initial);
  return (
    <SymbolAutocomplete
      value={val}
      onChange={(v) => {
        setVal(v);
        onValue?.(v);
      }}
      id="sym-input"
      onSelect={onSelect}
      onKeyDown={onKeyDown}
    />
  );
}

function input(): HTMLInputElement {
  const el = document.getElementById('sym-input');
  if (!el) throw new Error('未找到标的输入框');
  return el as HTMLInputElement;
}

beforeEach(() => {
  getMock.mockReset();
});

describe('T142 · 防抖 200ms', () => {
  it('输入后 200ms 防抖窗口内不发请求，静默后才发', async () => {
    getMock.mockResolvedValue(mockResponse([]));
    renderWithRouter(<Harness />);
    const user = userEvent.setup();
    await user.type(input(), '60');
    await new Promise((r) => setTimeout(r, 60)); // 防抖窗口内采样
    expect(getMock).not.toHaveBeenCalled();
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));
    expect(getMock).toHaveBeenCalledWith('/symbols/search', { params: { q: '60' } });
  });

  it('连打 3 个字符 → 只发一次（取最后一次输入）', async () => {
    getMock.mockResolvedValue(mockResponse([]));
    renderWithRouter(<Harness />);
    const user = userEvent.setup();
    await user.type(input(), '600');
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));
    expect(getMock.mock.calls[0][1]?.params.q).toBe('600');
  });
});

describe('T142 · 10 条上限', () => {
  it('后端返回 15 条 → 列表只渲染 10 条', async () => {
    getMock.mockResolvedValue(
      mockResponse(
        Array.from({ length: 15 }, (_, i) => ({ symbol: `sh60000${i}`, name: `股票${i}` })),
      ) as never,
    );
    renderWithRouter(<Harness />);
    const user = userEvent.setup();
    await user.type(input(), '60');
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getAllByRole('option')).toHaveLength(10);
  });
});

describe('T142 · 现金类标签', () => {
  it('asset_class=cash 的候选显示「现金」徽标（risk 类不显示）', async () => {
    getMock.mockResolvedValue(
      mockResponse([
        { symbol: 'sh511880', name: '银华日利', asset_class: 'cash' },
        { symbol: 'sh600000', name: '浦发银行', asset_class: 'risk' },
      ]) as never,
    );
    renderWithRouter(<Harness />);
    const user = userEvent.setup();
    await user.type(input(), '银华');
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getAllByText('现金', { exact: true })).toHaveLength(1);
  });
});

describe('T142 · 唯一命中自动确认 + 确认态提示', () => {
  it('返回恰好 1 条 → 自动填入完整代码 + 显示「✓ 名称」确认态（不弹列表）', async () => {
    getMock.mockResolvedValue(
      mockResponse([{ symbol: 'sh600519', name: '贵州茅台', asset_class: 'risk' }]) as never,
    );
    const seen: string[] = [];
    renderWithRouter(<Harness onValue={(v) => seen.push(v)} />);
    const user = userEvent.setup();
    await user.type(input(), '茅台');
    await waitFor(() => expect(input().value).toBe('sh600519'));
    expect(screen.getByRole('status').textContent).toBe('✓ 贵州茅台');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(seen[seen.length - 1]).toBe('sh600519');
  });

  it('fetch 在途期间继续键入 → 旧结果不得自动确认覆盖新输入', async () => {
    // 手动控制 fetch 何时返回，让竞态窗口确定性成立（不依赖毫秒级时序）
    let resolveFetch: (v: unknown) => void = () => undefined;
    const pendingFetch = new Promise((r) => {
      resolveFetch = r as (v: unknown) => void;
    });
    getMock.mockImplementation(async (_url: string, cfg?: { params?: Record<string, unknown> }) => {
      const q = String(cfg?.params?.q ?? '');
      if (q === '茅台') return pendingFetch;
      return mockResponse([]);
    });
    renderWithRouter(<Harness />);
    const user = userEvent.setup();
    await user.type(input(), '茅台');
    // 等防抖后 fetch 已发起且在途（pending 未 resolve）
    await waitFor(() => expect(getMock).toHaveBeenCalled());
    await user.type(input(), 'x');
    // 此时才让旧 fetch 回来：修复前 seq 未推进，唯一命中自动确认会把输入覆盖回 sh600519
    resolveFetch(mockResponse([{ symbol: 'sh600519', name: '贵州茅台' }]));
    await new Promise((r) => setTimeout(r, 100));
    expect(input().value).toBe('茅台x');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('重新编辑 → 确认态清除', async () => {
    getMock.mockResolvedValue(mockResponse([{ symbol: 'sh600519', name: '贵州茅台' }] as never));
    renderWithRouter(<Harness />);
    const user = userEvent.setup();
    await user.type(input(), '茅台');
    await waitFor(() => expect(input().value).toBe('sh600519'));
    expect(screen.getByRole('status')).toBeInTheDocument();
    await user.type(input(), 'x');
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('K 线页复用 · onSelect / onKeyDown / 初始值不搜索', () => {
  it('初始值（程序化写入）不触发搜索 —— 不发请求、不弹下拉', async () => {
    getMock.mockResolvedValue(mockResponse([{ symbol: 'sh600519', name: '贵州茅台' }]) as never);
    renderWithRouter(<Harness initial="sh600519" />);
    // 防抖窗口早已过，仍不应有任何搜索请求
    await new Promise((r) => setTimeout(r, 300));
    expect(getMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('唯一命中自动确认 → onSelect 收到该候选（K 线页「搜到即加载」靠这个）', async () => {
    getMock.mockResolvedValue(
      mockResponse([{ symbol: 'sh600519', name: '贵州茅台', asset_class: 'risk' }]) as never,
    );
    const selected: Array<{ symbol: string; name: string }> = [];
    renderWithRouter(<Harness onSelect={(o) => selected.push(o)} />);
    const user = userEvent.setup();
    await user.type(input(), '茅台');
    await waitFor(() => expect(input().value).toBe('sh600519'));
    await waitFor(() => expect(selected.length).toBeGreaterThan(0));
    expect(selected[0].symbol).toBe('sh600519');
    expect(selected[0].name).toBe('贵州茅台');
  });

  it('点击候选 → onSelect 收到该候选', async () => {
    getMock.mockResolvedValue(
      mockResponse([
        { symbol: 'sh600000', name: '浦发银行' },
        { symbol: 'sh600519', name: '贵州茅台' },
      ]) as never,
    );
    const selected: Array<{ symbol: string; name: string }> = [];
    renderWithRouter(<Harness onSelect={(o) => selected.push(o)} />);
    const user = userEvent.setup();
    await user.type(input(), '60');
    const listbox = await screen.findByRole('listbox');
    await user.click(within(listbox).getByRole('option', { name: /sh600519/ }));
    await waitFor(() => expect(input().value).toBe('sh600519'));
    expect(selected.map((o) => o.symbol)).toContain('sh600519');
  });

  it('无高亮时 Enter → 转交 onKeyDown（不触发 onSelect）；有高亮时 Enter 选中且不转交', async () => {
    getMock.mockResolvedValue(
      mockResponse([
        { symbol: 'sh600000', name: '浦发银行' },
        { symbol: 'sh600519', name: '贵州茅台' },
      ]) as never,
    );
    const selected: Array<{ symbol: string }> = [];
    let enterForwarded = 0;
    renderWithRouter(
      <Harness
        onSelect={(o) => selected.push(o)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') enterForwarded++;
        }}
      />,
    );
    const user = userEvent.setup();
    await user.type(input(), '60');
    await screen.findByRole('listbox');
    // 无高亮（还没按 ↑↓）→ Enter 转交父组件（如 K 线页手输回车加载）
    await user.keyboard('{Enter}');
    expect(enterForwarded).toBe(1);
    expect(selected).toHaveLength(0);
    // 高亮第一项后 Enter → 组件消费（选中），不再转交
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expect(input().value).toBe('sh600000'));
    expect(enterForwarded).toBe(1);
    expect(selected.map((o) => o.symbol)).toContain('sh600000');
  });
});

describe('T142 · 键盘导航（↑↓/Enter/Esc 保留）', () => {
  it('ArrowDown 高亮第一项 + Enter 选中 → 填入代码并显示确认态', async () => {
    getMock.mockResolvedValue(
      mockResponse([
        { symbol: 'sh600000', name: '浦发银行' },
        { symbol: 'sh600519', name: '贵州茅台' },
      ]) as never,
    );
    renderWithRouter(<Harness />);
    const user = userEvent.setup();
    await user.type(input(), '60');
    await screen.findByRole('listbox');
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expect(input().value).toBe('sh600000'));
    expect(screen.getByRole('status').textContent).toBe('✓ 浦发银行');
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});
