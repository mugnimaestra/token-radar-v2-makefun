// Token Launch Radar v2 entrypoint (Node 22+, standard library only).
// Loads the unified statistical + farm-economics engine directly from dashboard/engine.js
// so the exact code audited in dossier.json produces /output/board.json and /output/data.js.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRadar, validateBoard, verifyIntegrity } from './lib/pipeline.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const REPO_ROOT = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function readFlag(name: string, fallback: string): string {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1]!;
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit === undefined ? fallback : hit.slice(prefix.length);
}

function copyTree(fromDir: string, toDir: string): string[] {
  if (!existsSync(fromDir)) return [];
  mkdirSync(toDir, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(fromDir).sort()) {
    if (name.startsWith('.')) continue;
    const src = join(fromDir, name);
    const dst = join(toDir, name);
    const st = statSync(src);
    if (st.isDirectory()) {
      for (const child of copyTree(src, dst)) copied.push(`${name}/${child}`);
    } else if (st.isFile()) {
      copyFileSync(src, dst);
      copied.push(name);
    }
  }
  return copied;
}

function parseSnapshot(raw: string): {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: unknown[];
  watchlist: string[];
} {
  const doc = JSON.parse(raw);
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.protocols) || !Array.isArray(doc.watchlist)) {
    throw new Error('snapshot.json is missing protocols or watchlist arrays');
  }
  return doc;
}

const inputArg = readFlag('input', '/input');
const inputPath = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputPath)) {
  process.stderr.write(`token-radar-v2: missing snapshot at ${inputPath}\n`);
  process.exit(2);
}

const outputDir = readFlag('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
const snapshot = parseSnapshot(readFileSync(inputPath, 'utf8'));
const { board, radar } = buildRadar(snapshot);

const boardErr = validateBoard(board as Array<Record<string, unknown>>, snapshot);
if (boardErr !== null) {
  process.stderr.write(`token-radar-v2: board validation failed: ${boardErr}\n`);
  process.exit(1);
}

const integrity = verifyIntegrity(radar);
if (!integrity.ok) {
  process.stderr.write(`token-radar-v2: live integrity verification failed: ${JSON.stringify(integrity)}\n`);
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
writeFileSync(join(outputDir, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(outputDir, 'data.js'), `window.RADAR_DATA = ${JSON.stringify(radar)};\n`);

const dashFiles = copyTree(join(REPO_ROOT, 'dashboard'), join(outputDir, 'dashboard'));
const shotFiles = copyTree(join(REPO_ROOT, 'screenshots'), join(outputDir, 'screenshots'));

if (shotFiles.length < 3 || shotFiles.length > 4) {
  process.stderr.write(`token-radar-v2: screenshots/ has ${shotFiles.length} image(s); gate requires 3..4\n`);
  process.exit(1);
}
for (const name of shotFiles) {
  if (!PLAIN_NAME.test(name)) {
    process.stderr.write(`token-radar-v2: invalid screenshot filename ${name}\n`);
    process.exit(1);
  }
}
const dossier = buildDossier(outputDir, {
  text_max_bytes: TEXT_MAX_BYTES,
  screenshots: SCREENSHOT_CAPS,
  dashboard: DASHBOARD_CAPS,
});
writeFileSync(join(outputDir, 'dossier.json'), dossier);
process.stdout.write(
  `token-radar-v2: ${radar.counts.total} protocols -> ${radar.counts.ranked} ranked (${radar.counts.watchlist} WL, ${radar.counts.early} early), ${radar.counts.quarantine} quarantined, ${radar.counts.live} live, ${radar.counts.excluded} excluded\n` +
    `token-radar-v2: wrote board.json, data.js, dashboard (${dashFiles.length} files), screenshots (${shotFiles.length}), dossier.json (${dossier.byteLength} bytes)\n`,
);
