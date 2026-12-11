#!/usr/bin/env node
// 代码级依赖扫描：按「src 顶层目录」粒度聚合 import 关系，用于刷新 docs/code-map.md。
//
// 口径：
// - 只扫源码：跳过 node_modules / dist / tests（dist 为构建产物，tests 不计入代码地图）；
//   *.d.ts 按 `.ts` 后缀计入。
// - `import type` / `export type` 以及类型位置的 `import('x')`（`typeof import` /
//   泛型内）单独标注，不混入 runtime 结论；内联 `import { type X, y }` 计为 runtime。
//
// 用法：node scripts/scan-imports.mjs [repoRoot]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'tests') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

function parseImports(content) {
  // 纯类型 import/export 的区间：用于把其 `from 'x'` 标记为 typeOnly
  const typeRanges = [];
  const typeRe = /(?:import|export)\s+type\s+[^;]+?\s+from\s*['"][^'"]+['"]/g;
  let t;
  while ((t = typeRe.exec(content))) typeRanges.push([t.index, t.index + t[0].length]);

  const out = [];
  const re =
    /from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(content))) {
    const src = m[1] || m[2] || m[3] || m[4];
    if (!src) continue;
    const inTypeRange = typeRanges.some(([s, e]) => m.index >= s && m.index < e);
    // 类型位置的动态 import：typeof import('x') / DeepPartial<import('x').T> / : import('x').T
    const prefix = content.slice(Math.max(0, m.index - 24), m.index);
    const typePositionImport = m[4] !== undefined && /(?:typeof|:|\<|extends)\s*$/.test(prefix);
    out.push({ src, typeOnly: inTypeRange || typePositionImport });
  }
  return out;
}

function bucket(map, key) {
  if (!map.has(key)) map.set(key, { runtime: new Set(), type: new Set() });
  return map.get(key);
}

function analyze(label, srcDir) {
  const files = walk(srcDir);
  const edges = new Map(); // "a -> b" -> {runtime:Set(file), type:Set(file)}
  const ext = new Map(); // pkg -> {runtime:Set(top), type:Set(top)}
  const ws = new Map(); // @invest/x -> {runtime:Set(top), type:Set(top)}

  for (const f of files) {
    const myTop = path.relative(srcDir, f).split(path.sep)[0];
    const content = fs.readFileSync(f, 'utf8');
    for (const { src, typeOnly } of parseImports(content)) {
      if (src.startsWith('.')) {
        const target = path.relative(srcDir, path.resolve(path.dirname(f), src));
        if (target.startsWith('..') || path.isAbsolute(target)) continue;
        const v = bucket(edges, `${myTop} -> ${target.split(path.sep)[0]}`);
        v[typeOnly ? 'type' : 'runtime'].add(f);
      } else if (src.startsWith('@invest/')) {
        bucket(ws, src)[typeOnly ? 'type' : 'runtime'].add(myTop);
      } else {
        const parts = src.split('/');
        const pkg = src.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
        bucket(ext, pkg)[typeOnly ? 'type' : 'runtime'].add(myTop);
      }
    }
  }

  const count = (v) => {
    const total = new Set([...v.runtime, ...v.type]).size;
    return v.type.size ? `${total} (type-only ${v.type.size})` : `${total}`;
  };
  const names = (v) => {
    const rt = [...v.runtime].sort();
    const ty = [...v.type].sort();
    if (ty.length === 0) return rt.join(', ');
    if (rt.length === 0) return `type-only: ${ty.join(', ')}`;
    return `runtime: ${rt.join(', ')}; type-only: ${ty.join(', ')}`;
  };

  console.log(`\n===== ${label} (${srcDir}, ${files.length} files) =====`);
  console.log('--- internal edges (from -> to : importing files) ---');
  for (const [k, v] of [...edges.entries()].sort()) console.log(`${k} : ${count(v)}`);
  console.log('--- @invest workspace imports ---');
  if (ws.size === 0) console.log('(none)');
  for (const [k, v] of ws) console.log(`${k} : ${names(v)}`);
  console.log('--- external packages (pkg : used by) ---');
  const byUse = [...ext.entries()].sort((a, b) => {
    const ta = new Set([...a[1].runtime, ...a[1].type]).size;
    const tb = new Set([...b[1].runtime, ...b[1].type]).size;
    return tb - ta || a[0].localeCompare(b[0]);
  });
  for (const [k, v] of byUse) console.log(`${k} : ${names(v)}`);
}

analyze('backend', path.join(ROOT, 'apps', 'backend', 'src'));
analyze('frontend', path.join(ROOT, 'apps', 'frontend', 'src'));
analyze('core', path.join(ROOT, 'packages', 'core', 'src'));
