#!/usr/bin/env node
// 代码级依赖扫描：按「src 顶层目录」粒度聚合 import 关系，用于刷新 docs/code-map.md。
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

function analyze(label, srcDir) {
  const files = walk(srcDir);
  const edges = new Map(); // "a -> b" -> Set(file)
  const ext = new Map(); // pkg -> Set(top)
  const ws = new Map(); // @invest/x -> Set(top)

  for (const f of files) {
    const myTop = path.relative(srcDir, f).split(path.sep)[0];
    const content = fs.readFileSync(f, 'utf8');
    const re =
      /from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = re.exec(content))) {
      const src = m[1] || m[2] || m[3] || m[4];
      if (!src) continue;
      if (src.startsWith('.')) {
        const target = path.relative(srcDir, path.resolve(path.dirname(f), src));
        if (target.startsWith('..') || path.isAbsolute(target)) continue;
        const key = `${myTop} -> ${target.split(path.sep)[0]}`;
        if (!edges.has(key)) edges.set(key, new Set());
        edges.get(key).add(f);
      } else if (src.startsWith('@invest/')) {
        if (!ws.has(src)) ws.set(src, new Set());
        ws.get(src).add(myTop);
      } else {
        const parts = src.split('/');
        const pkg = src.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
        if (!ext.has(pkg)) ext.set(pkg, new Set());
        ext.get(pkg).add(myTop);
      }
    }
  }

  console.log(`\n===== ${label} (${srcDir}, ${files.length} files) =====`);
  console.log('--- internal edges (from -> to : importing files) ---');
  for (const [k, v] of [...edges.entries()].sort()) console.log(`${k} : ${v.size}`);
  console.log('--- @invest workspace imports ---');
  if (ws.size === 0) console.log('(none)');
  for (const [k, v] of ws) console.log(`${k} : ${[...v].sort().join(', ')}`);
  console.log('--- external packages (pkg : used by) ---');
  const byUse = [...ext.entries()].sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));
  for (const [k, v] of byUse) console.log(`${k} : ${[...v].sort().join(', ')}`);
}

analyze('backend', path.join(ROOT, 'apps', 'backend', 'src'));
analyze('frontend', path.join(ROOT, 'apps', 'frontend', 'src'));
analyze('core', path.join(ROOT, 'packages', 'core', 'src'));
