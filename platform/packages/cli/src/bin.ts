#!/usr/bin/env node
/**
 * CLI entry point — registered by `bin/pi-server.js` (the npm shim).
 */

import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { startCommand } from './commands/start.js';
import { stopCommand } from './commands/stop.js';
import { statusCommand } from './commands/status.js';
import { logsCommand } from './commands/logs.js';
import {
  pluginAddCommand,
  pluginDisableCommand,
  pluginEnableCommand,
  pluginInstallCommand,
  pluginListCommand,
  pluginRemoveCommand,
  pluginReloadCommand,
  pluginCheckCommand,
} from './commands/plugin.js';

/**
 * `--version` 输出：`<package.json version>`，打包态再拼上 `+<commit>.<builtAt>`。
 *
 * 两处都是**必须动态读**的：以前这里是硬编码 `0.0.1-alpha`，于是运行中的实例永远
 * 无法被判断版本（升级 runbook §0.3 的"只能看产物形状"就是它造成的）。
 * `build-info.json` 由 `scripts/build-cli.mjs` 写进 `dist/`，dev/tsx 下不存在 → 回落。
 */
function resolveVersion(): string {
  let base = 'unknown';
  try {
    const req = createRequire(import.meta.url);
    base = (req('../package.json') as { version?: string }).version ?? 'unknown';
  } catch {
    return base;
  }
  try {
    const info = JSON.parse(
      readFileSync(new URL('./build-info.json', import.meta.url), 'utf8'),
    ) as { buildId?: string };
    return info.buildId ? `${base}+${info.buildId}` : base;
  } catch {
    return base;
  }
}

const program = new Command();

program
  .name('pi-server')
  .description('CLI for managing the pi-agent-platform server')
  .version(resolveVersion());

program
  .command('start')
  .description('start the server in the background (idempotent: errors if already running)')
  .action(async () => {
    await startCommand();
  });

program
  .command('stop')
  .description('gracefully stop the running server')
  .action(async () => {
    await stopCommand();
  });

program
  .command('status')
  .description('check whether the server is running and healthy')
  .action(async () => {
    await statusCommand();
  });

program
  .command('logs')
  .description('print server logs (use -f to follow)')
  .option('-f, --follow', 'follow new log output (Ctrl+C to stop)')
  .action(async (opts: { follow?: boolean }) => {
    await logsCommand({ follow: !!opts.follow });
  });

const plugin = program
  .command('plugin')
  .description('install plugins from a registry or a local directory, and manage them (no HTTP install)')
  ;

plugin
  .command('install <spec>')
  .description('install/upgrade a plugin from the registry into <pluginsDir>/local-plugins (id = package name)')
  .option('-r, --registry <url>', 'registry base url (defaults to your ~/.npmrc <scope>:registry)')
  .option('-p, --port <port>', 'server port for reload + visibility check (defaults to the pidfile port)')
  .option('--no-reload', 'do not ask the running server to reload after installing')
  .option('--keep-tarball', 'keep the downloaded tarball (path is printed)')
  .action(
    async (
      spec: string,
      opts: { registry?: string; port?: string; reload?: boolean; keepTarball?: boolean },
    ) => {
      await pluginInstallCommand(spec, {
        registry: opts.registry,
        port: opts.port ? Number(opts.port) : undefined,
        noReload: opts.reload === false,
        keepTarball: !!opts.keepTarball,
      });
    },
  );

plugin
  .command('add <dir>')
  .description('register an already-local plugin package directory (作者调试 / 离线 tgz 用这条)')
  .action(async (dir: string) => {
    await pluginAddCommand(dir);
  });

plugin
  .command('list')
  .description('list installed plugins with status and facets')
  .action(async () => {
    await pluginListCommand();
  });

plugin
  .command('enable <id>')
  .description('enable an installed plugin')
  .action(async (id: string) => {
    await pluginEnableCommand(id);
  });

plugin
  .command('disable <id>')
  .description('disable a plugin without removing its files')
  .action(async (id: string) => {
    await pluginDisableCommand(id);
  });

plugin
  .command('check <dir>')
  .description('mechanically validate a plugin directory (entry points, ESM, specifiers) + refresh vendored types')
  .action(async (dir: string) => {
    await pluginCheckCommand(dir);
  });

plugin
  .command('reload')
  .description('reload the running server\'s plugin runtime without restarting it')
  .option('-p, --port <port>', 'server port (defaults to the pidfile port)')
  .action(async (opts: { port?: string }) => {
    await pluginReloadCommand(opts.port ? { port: Number(opts.port) } : {});
  });

plugin
  .command('remove <id>')
  .description('unregister a plugin (keeps files unless --purge)')
  .option('--purge', 'also delete the install directory')
  .option('--force', 'allow --purge to delete a directory registered outside pluginsDir')
  .action(async (id: string, opts: { purge?: boolean; force?: boolean }) => {
    await pluginRemoveCommand(id, { purge: !!opts.purge, force: !!opts.force });
  });

program.parseAsync(process.argv).catch((err) => {
  process.stderr.write(`[pi-server] error: ${err?.stack ?? err}\n`);
  process.exit(1);
});