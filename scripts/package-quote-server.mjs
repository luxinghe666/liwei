#!/usr/bin/env node
// Candidate-only packaging: exact runtime dependency allowlist, no deployment.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminWebAssets } from '../backend/quote-web-assets.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtimeFiles = ['apps/miniprogram-shared/lib/home-content.json', 'apps/miniprogram-shared/lib/package.json', 'apps/miniprogram-shared/lib/quote-brands.js', 'backend/quote-web-assets.mjs', 'backend/quote-server.mjs', 'backend/quote-service.mjs', 'backend/quote-access.mjs', 'backend/quote-admin-auth.mjs', 'backend/wechat.mjs', 'backend/wechat-phone.mjs'];
const deployFiles = ['deploy/Dockerfile.quotes', 'deploy/compose.quotes.yaml'];
const webFiles = [...adminWebAssets.values()].map(([file]) => file);
const applicationFiles = [...new Set([...runtimeFiles, ...webFiles])];
const sourceFiles = [...applicationFiles, ...deployFiles].sort();
const archiveName = 'longcheng-quote-server.tar.gz';
const hash = value => createHash('sha256').update(value).digest('hex');
function command(name, args, options = {}) {
  const result = spawnSync(name, args, { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024, ...options });
  if (result.error || result.status !== 0) throw new Error(`${name} failed: ${result.error?.message || result.stderr || result.status}`);
  return result.stdout;
}
const git = args => command('git', args).trim();
async function plain(path, directory = false) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())) throw new Error('Only regular source files/directories are allowed: ' + relative(root, path));
}

async function inspectSources() {
  for (const dir of ['backend', 'deploy', 'apps', 'apps/quote-admin', 'apps/miniprogram-shared', 'apps/miniprogram-shared/lib', 'apps/miniprogram-shared/assets', 'apps/miniprogram-shared/assets/quote-brands']) await plain(join(root, dir), true);
  const files = [];
  for (const file of sourceFiles) {
    await plain(join(root, file));
    const bytes = await readFile(join(root, file));
    const text = bytes.toString('utf8');
    if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text)) throw new Error('Private key material detected in candidate source');
    if (/\.m?js$/.test(file)) command(process.execPath, ['--check', join(root, file)]);
    if (file.endsWith('.mjs')) {
      // Reject dependencies that could accidentally pull old routes/workers into this image.
      for (const match of text.matchAll(/\b(?:import\s+(?:[^'";]*?\s+from\s+)?|export\s+[^'";]*?\s+from\s+|import\s*\()\s*['"]([^'"]+)['"]/g)) {
        const dependency = match[1];
        if (dependency.startsWith('node:')) continue;
        const target = relative(root, resolve(root, dirname(file), dependency));
        if (!dependency.startsWith('.') || !runtimeFiles.includes(target)) throw new Error(`Runtime dependency is outside the quote allowlist: ${file}`);
      }
    }
    files.push({ path: file, bytes: bytes.length, sha256: hash(bytes) });
  }
  const dockerfile = await readFile(join(root, 'deploy/Dockerfile.quotes'), 'utf8');
  if (!dockerfile.includes('CMD ["node", "backend/quote-server.mjs"]')) throw new Error('Container must start the quote-only server');
  const compose = await readFile(join(root, 'deploy/compose.quotes.yaml'), 'utf8');
  if (/LC_ERP_|WPS_|AISIGN_|LC_REVIEW_MODE|\/review\/api|erp-dealer\.openapi/.test(compose)) throw new Error('Exited system configuration detected in candidate compose');
  return files;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('Usage: node scripts/package-quote-server.mjs [--check]\nBuilds only a quote-server candidate in release-candidates. No credentials, data, old workers, clients or deployments are included. --check permits dirty sources but creates no archive.');
    return;
  }
  if (args.some(arg => arg !== '--check') || args.length > 1) throw new Error('Unsupported argument; use --help');
  const checkOnly = args.includes('--check');
  const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw new Error('Invalid candidate version');
  const sourceCommit = git(['rev-parse', 'HEAD']);
  const sourceDirty = !!git(['status', '--porcelain', '--', 'package.json', 'scripts/package-quote-server.mjs', ...sourceFiles]);
  const files = await inspectSources();
  const sourceSHA256 = hash(files.map(file => file.path + '\0' + file.sha256).join('\n'));
  const info = { version, sourceCommit, sourceDirty, sourceSHA256, runtimeFiles, deployFiles, webFiles, files, deployed: false };
  if (checkOnly) { console.log(JSON.stringify({ checkOnly: true, ...info }, null, 2)); return; }
  if (sourceDirty) throw new Error('Commit validated quote backend sources before creating the candidate archive');
  const outputRoot = join(root, 'release-candidates');
  await mkdir(outputRoot, { recursive: true, mode: 0o700 }); await plain(outputRoot, true);
  const target = join(outputRoot, 'quote-server-' + version);
  const stage = await mkdtemp(join(outputRoot, '.quote-server-'));
  try {
    const sourceRoot = join(stage, 'source'); await mkdir(sourceRoot, { mode: 0o700 });
    for (const file of sourceFiles) {
      const destination = join(sourceRoot, file); await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(root, file), destination); await chmod(destination, 0o644); await utimes(destination, 0, 0);
      if (hash(await readFile(destination)) !== files.find(entry => entry.path === file).sha256) throw new Error('Source changed while packaging; rerun after committing it');
    }
    if (git(['rev-parse', 'HEAD']) !== sourceCommit || git(['status', '--porcelain', '--', 'package.json', 'scripts/package-quote-server.mjs', ...sourceFiles])) throw new Error('Source provenance changed while packaging; commit and rerun');
    const dockerignore = ['**', '!backend/', '!deploy/', '!deploy/Dockerfile.quotes', '!apps/', '!apps/quote-admin/', '!apps/miniprogram-shared/', '!apps/miniprogram-shared/lib/', '!apps/miniprogram-shared/assets/', '!apps/miniprogram-shared/assets/quote-brands/', ...applicationFiles.map(file => '!' + file)].join('\n') + '\n';
    await writeFile(join(sourceRoot, '.dockerignore'), dockerignore, { mode: 0o644 });
    const manifest = { ...info, candidateOnly: true, builtAt: new Date().toISOString(),
      dependencyNote: 'Includes standalone admin web assets and the reused official WeChat identity and phone providers. Admin credentials are supplied at runtime.',
      generatedFiles: [{ path: '.dockerignore', sha256: hash(dockerignore) }] };
    await writeFile(join(sourceRoot, 'quote-server-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    const filesSHA = [...files.map(file => file.sha256 + '  ' + file.path), hash(dockerignore) + '  .dockerignore'].join('\n') + '\n';
    await writeFile(join(sourceRoot, 'quote-server-files.sha256'), filesSHA);
    const entries = [...sourceFiles, '.dockerignore', 'quote-server-manifest.json', 'quote-server-files.sha256'].sort();
    await writeFile(join(stage, 'files.txt'), entries.join('\n') + '\n');
    const tarEnv = { ...process.env, COPYFILE_DISABLE: '1', TAR_OPTIONS: '' };
    command('tar', [...(process.platform === 'darwin' ? ['--no-xattrs'] : []), '-czf', join(stage, archiveName), '-C', sourceRoot, '-T', join(stage, 'files.txt')], { env: tarEnv });
    const inventory = command('tar', ['-tzf', join(stage, archiveName)], { env: tarEnv }).trim().split('\n').sort();
    if (JSON.stringify(inventory) !== JSON.stringify(entries)) throw new Error('Archive inventory differs from the exact allowlist');
    const archive = await readFile(join(stage, archiveName));
    await writeFile(join(stage, archiveName + '.sha256'), hash(archive) + '  ' + archiveName + '\n');
    await writeFile(join(stage, 'manifest.json'), JSON.stringify({ ...manifest, archive: archiveName, archiveSHA256: hash(archive), archiveBytes: archive.length, archiveEntries: inventory }, null, 2) + '\n');
    await rm(join(stage, 'files.txt')); await rm(sourceRoot, { recursive: true });
    // Only this script-owned, ignored candidate directory is replaced; no published package is touched.
    await rm(target, { recursive: true, force: true }); await rename(stage, target);
    console.log(JSON.stringify({ output: target, version, sourceCommit, sourceSHA256, archiveSHA256: hash(archive), archiveEntries: inventory, inventoryChecked: true, deployed: false }, null, 2));
  } finally { await rm(stage, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
