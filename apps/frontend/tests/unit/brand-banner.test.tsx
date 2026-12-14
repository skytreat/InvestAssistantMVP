/**
 * BrandBanner（2026-12-14）—— 顶栏品牌组件
 *
 * 约束（防止升级视觉时破坏既有契约）：
 * 1. `Invest-Assistant` 必须仍是**单一文本节点** —— 既有 `smoke` / `lazyLoading` 用例
 *    用 `getByText('Invest-Assistant')` 断言品牌在位，拆分文字会静默破坏它们；
 * 2. 标识 SVG 是**纯装饰**（`aria-hidden` + `focusable=false`），语义由文字承担；
 * 3. `compact` 只收起副标语，不得隐藏品牌本体。
 */

import { describe, it, expect } from 'vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';
import BrandBanner from '../../src/components/BrandBanner';

describe('BrandBanner · 品牌区', () => {
  it('字标保持单一文本节点且可见（既有 getByText 契约不漂移）', () => {
    render(<BrandBanner />);
    expect(screen.getByText('Invest-Assistant')).toBeInTheDocument();
  });

  it('默认展示副标语「投资研究台」', () => {
    render(<BrandBanner />);
    expect(screen.getByText('投资研究台')).toBeInTheDocument();
  });

  it('compact 模式收起副标语，但品牌本体仍在', () => {
    render(<BrandBanner compact />);
    expect(screen.getByText('Invest-Assistant')).toBeInTheDocument();
    expect(screen.queryByText('投资研究台')).not.toBeInTheDocument();
  });

  it('标识 SVG 对读屏隐藏（纯装饰）', () => {
    const { container } = render(<BrandBanner />);
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('focusable', 'false');
  });
});
