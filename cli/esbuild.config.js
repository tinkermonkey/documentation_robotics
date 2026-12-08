import * as esbuild from 'esbuild';
import { globSync } from 'glob';
import { renameSync, rmSync, cpSync, readFileSync } from 'fs';
import { join } from 'path';
import { execSync } from 'child_process';

const isDebug = process.env.DR_TELEMETRY === 'true';

// Capture git hash at build time
let gitHash = 'unknown';
try {
  gitHash = execSync('git rev-parse --short HEAD', { encoding: 'utf-8' }).trim();
} catch (error) {
  console.warn('Warning: Could not determine git hash. Build may not be in a git repository.');
}

// Capture CLI version from package.json at build time
let cliVersion = '0.0.0';
try {
  const pkg = JSON.parse(readFileSync('package.json', 'utf-8'));
  cliVersion = pkg.version || '0.0.0';
} catch (error) {
  console.warn('Warning: Could not read CLI version from package.json.');
}

// Find all compiled JS files to process with esbuild
// This processes all dist/**/*.js files but keeps module structure
const entryPoints = globSync('dist/**/*.js');

// Validate that TypeScript compilation produced output
if (entryPoints.length === 0) {
  console.error('Error: No JavaScript files found in dist/. Did tsc compilation succeed?');
  process.exit(1);
}

// Clean up previous temp directory if it exists
rmSync('dist.tmp', { recursive: true, force: true });

await esbuild.build({
  entryPoints,
  outdir: 'dist.tmp',
  bundle: false, // Don't bundle - keep module structure
  platform: 'node',
  target: 'node18',
  format: 'esm',
  define: {
    'TELEMETRY_ENABLED': isDebug ? 'true' : 'false',
    'GIT_HASH': JSON.stringify(gitHash),
    'CLI_VERSION': JSON.stringify(cliVersion),
  },
  minifySyntax: true, // Enables dead branch elimination for if(TELEMETRY_ENABLED)
  sourcemap: true,
});

// Replace dist with processed version
rmSync('dist', { recursive: true, force: true });
renameSync('dist.tmp', 'dist');

// Copy viewer bundle to dist/viewer/
cpSync('src/viewer', join('dist', 'viewer'), { recursive: true, force: true });

// Copy integration directories to dist/integrations/
// These are bundled with the CLI so they're available in production
const integrationDirs = ['claude_code', 'github_copilot', 'shared'];
for (const dir of integrationDirs) {
  const srcPath = join('..', 'integrations', dir);
  const destPath = join('dist', 'integrations', dir);
  try {
    cpSync(srcPath, destPath, { recursive: true, force: true });
  } catch (error) {
    // Silently ignore if integration directory doesn't exist yet
  }
}

// The marketplace the bundled dr plugin installs from (`dr claude install`)
try {
  cpSync(join('..', 'integrations', '.claude-plugin'), join('dist', 'integrations', '.claude-plugin'), {
    recursive: true,
    force: true,
  });
} catch (error) {
  // Silently ignore if it doesn't exist yet
}

console.log(
  `✓ Build complete (${isDebug ? 'debug with telemetry' : 'production without telemetry'})`
);
