import fs from 'node:fs';
import path from 'node:path';

const dist = path.resolve('dist');
const manifestPath = path.join(dist, 'manifest.json');
const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const errors = [];
if (m.manifest_version !== 3) errors.push('manifest_version !== 3');
for (const perm of ['storage', 'unlimitedStorage', 'sidePanel', 'tabs', 'alarms', 'notifications', 'downloads']) {
  if (!m.permissions?.includes(perm)) errors.push(`Missing permission: ${perm}`);
}

const referencedFiles = [
  ...Object.values(m.icons || {}),
  ...Object.values(m.action?.default_icon || {}),
  m.side_panel?.default_path,
  m.background?.service_worker,
  ...(m.content_scripts || []).flatMap((cs) => cs.js || []),
].filter(Boolean);

for (const rel of referencedFiles) {
  const full = path.join(dist, rel);
  if (!fs.existsSync(full)) {
    errors.push(`Missing referenced file in dist: ${rel}`);
  } else {
    const stat = fs.statSync(full);
    if (stat.size === 0) errors.push(`Empty referenced file: ${rel}`);
    console.log(`  [OK] manifest ref: ${rel} (${stat.size} bytes)`);
  }
}

// Check sidepanel HTML asset references
const htmlPath = path.join(dist, m.side_panel.default_path);
const html = fs.readFileSync(htmlPath, 'utf8');
console.log(`  [INFO] sidepanel index.html:\n${html.trim()}`);
const assetMatches = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)].map((x) => x[1]);
for (const ref of assetMatches) {
  const resolved = ref.startsWith('/')
    ? path.join(dist, ref.slice(1))
    : path.resolve(path.dirname(htmlPath), ref);
  if (!fs.existsSync(resolved)) {
    errors.push(`Missing sidepanel HTML asset: ${ref} -> ${resolved}`);
  } else {
    console.log(`  [OK] sidepanel asset: ${ref} (${fs.statSync(resolved).size} bytes)`);
  }
}

// Check content scripts have ZERO top-level ES module import/export statements
const esmPattern =
  /(?:^|\n)\s*(?:import\s+[\s\S]*?from\s+['"]|import\s+['"]|export\s+(?:default|const|let|var|function|class|\{|\*))/;
for (const cs of m.content_scripts || []) {
  for (const jsRel of cs.js || []) {
    const code = fs.readFileSync(path.join(dist, jsRel), 'utf8');
    if (esmPattern.test(code)) {
      errors.push(`ESM import/export syntax leaked into MV3 classic content script: ${jsRel}`);
    } else {
      console.log(`  [OK] IIFE classic-script check passed: ${jsRel} (world=${cs.world || 'ISOLATED'})`);
    }
  }
}

// Verify background.js ESM chunk imports resolve cleanly inside dist/
const bgPath = path.join(dist, m.background.service_worker);
const bgCode = fs.readFileSync(bgPath, 'utf8');
const bgImports = [...bgCode.matchAll(/from\s*["'](\.[^"']+)["']/g)].map((x) => x[1]);
for (const imp of bgImports) {
  const resolved = path.resolve(path.dirname(bgPath), imp);
  if (!fs.existsSync(resolved)) {
    errors.push(`Missing background.js ESM chunk: ${imp}`);
  } else {
    console.log(`  [OK] background.js chunk: ${imp} (${fs.statSync(resolved).size} bytes)`);
  }
}

if (errors.length > 0) {
  console.error(`AUDIT FAILED:\n${errors.join('\n')}`);
  process.exit(1);
}
console.log('PHASE_3_MV3_AUDIT_PASSED');
