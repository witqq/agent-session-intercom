import { execFileSync } from 'node:child_process';

const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
});
const reports = JSON.parse(output);
const report = reports[0];
if (!report || !Array.isArray(report.files)) {
  throw new Error('npm pack did not return a package file list');
}

const allowedRoots = new Set(['dist', 'docs', 'LICENSE', 'package.json', 'README.md']);
const unexpected = report.files
  .map((entry) => entry.path)
  .filter((path) => !allowedRoots.has(path.split('/')[0]));
if (unexpected.length > 0) {
  throw new Error(`Unexpected packed files: ${unexpected.join(', ')}`);
}
if (!report.files.some((entry) => entry.path === 'dist/cli.js')) {
  throw new Error('Packed package does not contain dist/cli.js');
}
if (!report.files.some((entry) => entry.path === 'dist/index.d.ts')) {
  throw new Error('Packed package does not contain dist/index.d.ts');
}
const requiredDocumentation = [
  'docs/AGENT-USAGE.md',
  'docs/ARCHITECTURE.md',
  'docs/DEVELOPMENT.md',
  'docs/TESTING.md',
];
for (const path of requiredDocumentation) {
  if (!report.files.some((entry) => entry.path === path)) {
    throw new Error(`Packed package does not contain ${path}`);
  }
}

process.stdout.write(
  `${JSON.stringify({ type: 'package-check', fileCount: report.files.length, ok: true })}\n`,
);
