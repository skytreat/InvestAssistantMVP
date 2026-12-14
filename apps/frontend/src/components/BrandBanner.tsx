import React from 'react';
import { COLORS, RADIUS } from '../theme/tokens';

/**
 * 品牌 Banner（顶栏左侧品牌区）
 *
 * 2026-12-14 owner 反馈「Invest-Assistant 大字太单调」→ 从裸文字升级为「标识 + 字标 + 副标语」锁排：
 *
 * - **标识**：渐变圆角方块 + 白色上升 K 线（三根逐步抬高的蜡烛 + 趋势线），
 *   纯内联 SVG（不引图标库、不新增静态资源）；`aria-hidden` 装饰，语义由文字承担。
 * - **字标**：`Invest-Assistant`（**保持单一文本节点** —— `getByText` 的既有契约不漂移），
 *   深灰 → 品牌蓝的渐变文字（`background-clip: text`，暗端保证大字号 4.5:1 以上）。
 * - **副标语**：`投资研究台`，小号 + 字距拉开，作为品牌注脚；`compact`（<768px）时隐藏，
 *   避免窄屏顶栏换行拥挤（移动端入口由 hamburger 菜单承担，品牌不需要副标语）。
 *
 * ⚠️ 颜色一律取自 `theme/tokens.ts`，不使用裸 hex；SVG 白色用 `COLORS.cardBg` + 透明度属性，
 *    保证与「卡片白」同源。
 */
export interface BrandBannerProps {
  /** 紧凑模式：隐藏副标语（<768px 传 true） */
  compact?: boolean;
}

/** 标识底板：34px 渐变圆角方块 */
const markStyle: React.CSSProperties = {
  width: 34,
  height: 34,
  flex: '0 0 auto',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: RADIUS.md,
  background: `linear-gradient(140deg, ${COLORS.info} 0%, ${COLORS.brand} 52%, ${COLORS.brandLink} 100%)`,
  boxShadow: `0 2px 8px ${COLORS.shadowSoft}`,
};

/** 字标：渐变文字（暗端 → 品牌蓝） */
const wordmarkStyle: React.CSSProperties = {
  fontSize: 20,
  fontWeight: 800,
  lineHeight: 1.15,
  letterSpacing: '-0.02em',
  whiteSpace: 'nowrap',
  background: `linear-gradient(90deg, ${COLORS.textPrimary} 0%, ${COLORS.brandLink} 70%, ${COLORS.brand} 100%)`,
  WebkitBackgroundClip: 'text',
  backgroundClip: 'text',
  WebkitTextFillColor: 'transparent',
  color: COLORS.textPrimary,
};

/** 副标语：品牌注脚（紧凑模式不渲染） */
const taglineStyle: React.CSSProperties = {
  marginTop: 1,
  fontSize: 10,
  lineHeight: 1.2,
  fontWeight: 600,
  letterSpacing: '0.14em',
  color: COLORS.textMuted,
  whiteSpace: 'nowrap',
};

export default function BrandBanner({ compact = false }: BrandBannerProps) {
  return (
    <div
      data-testid="brand-banner"
      style={{ display: 'inline-flex', alignItems: 'center', gap: 10, minWidth: 0 }}
    >
      <span aria-hidden="true" style={markStyle}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
          {/* 趋势线（在蜡烛之后） */}
          <path
            d="M4.5 17.5L9.5 12.5L14 14.5L20 7.5"
            stroke={COLORS.cardBg}
            strokeOpacity={0.55}
            strokeWidth={1.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {/* 影线 */}
          <g stroke={COLORS.cardBg} strokeOpacity={0.85} strokeWidth={1} strokeLinecap="round">
            <line x1="6.4" y1="11.6" x2="6.4" y2="19.2" />
            <line x1="11.4" y1="8.4" x2="11.4" y2="16.8" />
            <line x1="16.4" y1="4.6" x2="16.4" y2="13.6" />
          </g>
          {/* 实体（三根逐步抬高 = 上升走势） */}
          <g fill={COLORS.cardBg}>
            <rect x="5.2" y="13.4" width="2.4" height="4.6" rx="0.6" />
            <rect x="10.2" y="10.4" width="2.4" height="5.6" rx="0.6" />
            <rect x="15.2" y="6.4" width="2.4" height="6.2" rx="0.6" />
          </g>
        </svg>
      </span>

      <span style={{ display: 'inline-flex', flexDirection: 'column', minWidth: 0 }}>
        <span style={wordmarkStyle}>Invest-Assistant</span>
        {!compact && <span style={taglineStyle}>投资研究台</span>}
      </span>
    </div>
  );
}
