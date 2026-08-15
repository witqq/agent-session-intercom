import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const expected = {
  name: 'agent-session-intercom',
  version: '1.0.0',
  repositoryUrl: 'git+https://github.com/witqq/agent-session-intercom.git',
  bugsUrl: 'https://github.com/witqq/agent-session-intercom/issues',
  homepage: 'https://github.com/witqq/agent-session-intercom#readme',
};
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
if (
  manifest.name !== expected.name ||
  manifest.version !== expected.version ||
  manifest.license !== 'MIT' ||
  manifest.repository?.type !== 'git' ||
  manifest.repository?.url !== expected.repositoryUrl ||
  manifest.bugs?.url !== expected.bugsUrl ||
  manifest.homepage !== expected.homepage
) {
  throw new Error('Package release metadata does not match the approved 1.0.0 public release');
}
if (
  manifest.bin?.['agent-session-intercom'] !== './dist/cli.js' ||
  manifest.exports?.['.']?.types !== './dist/index.d.ts' ||
  manifest.exports?.['.']?.import !== './dist/index.js'
) {
  throw new Error('Package executable or typed ESM export metadata is invalid');
}

const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
});
const reports = JSON.parse(output);
const report = reports[0];
if (!report || !Array.isArray(report.files)) {
  throw new Error('npm pack did not return a package file list');
}
if (report.name !== expected.name || report.version !== expected.version) {
  throw new Error('npm pack did not produce the approved package name and version');
}
const { PACKAGE_VERSION } = await import(new URL('../dist/version.js', import.meta.url));
if (PACKAGE_VERSION !== expected.version) {
  throw new Error('Built runtime version does not match the package manifest');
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
if (!report.files.some((entry) => entry.path === 'dist/version.js')) {
  throw new Error('Packed package does not contain the shared runtime version');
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
  `${JSON.stringify({
    type: 'package-check',
    name: report.name,
    version: report.version,
    fileCount: report.files.length,
    ok: true,
  })}\n`,
);
