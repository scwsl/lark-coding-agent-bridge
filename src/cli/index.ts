import { runMonitor } from './commands/monitor';
import { Command } from 'commander';
import pkg from '../../package.json';
import { formatAgentPreflightDiagnostic, getAgentPreflightDiagnostic } from '../agent/preflight';
import {
  runClaudeAccountAdd,
  runClaudeAccountLines,
  runClaudeAccountOffDay,
  runClaudeAccountList,
  runClaudeAccountOrder,
  runClaudeAccountPause,
  runClaudeAccountRemove,
  runClaudeAccountResume,
  runClaudeAccountStagger,
  runClaudeAccountSet,
  runClaudeAccountSwitch,
} from './commands/claude-account';
import { runHaDrill, runHaInit, runHaStatus, runHaSwitch } from './commands/ha';
import { runKillCli, runPs } from './commands/ps';
import {
  runSecretsGet,
  runSecretsImport,
  runSecretsList,
  runSecretsRemove,
  runSecretsSet,
} from './commands/secrets';
import {
  runProfileCreate,
  runProfileExport,
  runProfileList,
  runProfileRemove,
  runProfileUse,
} from './commands/profile';
import {
  runServiceRestart,
  runServiceStart,
  runServiceStatus,
  runServiceStop,
  runServiceUnregister,
} from './commands/service';
import { runStart } from './commands/start';
import { runUi } from './commands/ui';

const program = new Command();

program
  .name('lark-channel-bridge')
  .description('Bridge Feishu/Lark messenger with local CLI coding agents')
  .version(pkg.version, '-v, --version');

// === process-level commands (work directly on bridge processes) ===

program
  .command('run')
  .description('Run the bridge in the foreground (was `start` in older versions)')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name to run')
  .option('--web-ui', 'run the machine-wide supervisor + local web console (hosts all profiles); default is a single-profile headless run')
  .option('--agent <kind>', 'agent kind for a new profile (claude or codex)')
  .option('--workspace <path>', 'initial working directory for first-run profile bootstrap')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .action(async (opts: {
    config?: string;
    profile?: string;
    webUi?: boolean;
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
    skipCheckLarkCli?: boolean;
  }) => {
    await runStart(opts);
  });

program
  .command('monitor')
  .description('Live terminal dashboard for bots, tasks and recent activity')
  .option('--profile <name>', 'show one profile')
  .option('--interval <seconds>', 'refresh interval (0.5–60)', '2')
  .option('--once', 'print one snapshot')
  .option('--json', 'print one JSON snapshot')
  .option('--no-color', 'disable colors')
  .action(runMonitor);

const profile = program
  .command('profile')
  .description('Manage local bridge profiles');

profile
  .command('list')
  .description('List configured profiles')
  .action(async () => {
    await runProfileList();
  });

profile
  .command('create <name>')
  .description('Create a profile from QR registration or existing app credentials')
  .option('--agent <kind>', 'agent kind (claude or codex)')
  .option('--workspace <path>', 'initial working directory for this profile')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .action(async (name: string, opts: {
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
  }) => {
    await runProfileCreate(name, opts);
  });

profile
  .command('use <name>')
  .description('Set the active profile')
  .action(async (name: string) => {
    await runProfileUse(name);
  });

profile
  .command('remove <name>')
  .description('Archive a profile and its local state')
  .option('--purge', 'permanently delete profile state instead of archiving')
  .option('--yes', 'confirm destructive profile deletion')
  .action(async (name: string, opts: { purge?: boolean; yes?: boolean }) => {
    await runProfileRemove(name, { purge: opts.purge, yes: opts.yes });
  });

profile
  .command('export <name>')
  .description('Export one profile as JSON')
  .option('--output <path>', 'write export JSON to a file instead of stdout')
  .option('--force', 'overwrite an existing output file')
  .option('--include-secrets', 'include secret provider configuration and app secret values')
  .option('--yes', 'confirm exporting secrets')
  .action(async (name: string, opts: {
    output?: string;
    force?: boolean;
    includeSecrets?: boolean;
    yes?: boolean;
  }) => {
    await runProfileExport(name, {
      output: opts.output,
      force: opts.force,
      includeSecrets: opts.includeSecrets,
      yes: opts.yes,
    });
  });

program
  .command('ui')
  .description('Open the local web console (config, profiles, online bots) in your browser')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--print', 'print the URL instead of opening a browser')
  .action(async (opts: { profile?: string; print?: boolean }) => {
    await runUi(opts);
  });

program
  .command('ps')
  .description('List running bridge processes on this machine')
  .action(() => {
    runPs();
  });

program
  .command('kill <target>')
  .description('Kill a running bridge process by short id or list index (SIGTERM, then SIGKILL after 2s). Was `stop <target>` in older versions.')
  .action(async (target: string) => {
    await runKillCli(target);
  });

// === service-level commands (OS-managed daemon: launchd/systemd/schtasks) ===

program
  .command('start')
  .description('Install (if needed) and start the bridge as an OS-managed daemon')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'run the supervisor + web console as the background service (hosts all profiles) instead of a single profile')
  .option('--agent <kind>', 'agent kind for first-run profile bootstrap (claude or codex)')
  .option('--workspace <path>', 'initial working directory for first-run profile bootstrap')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .action(async (opts: {
    profile?: string;
    webUi?: boolean;
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
    skipCheckLarkCli?: boolean;
  }) => {
    await runServiceStart(opts);
  });

program
  .command('stop')
  .description('Stop the OS-managed daemon and disable autostart (service definition stays)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service (auto-detected when no per-profile service exists)')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceStop({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('restart')
  .description('Restart the OS-managed daemon')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceRestart({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('status')
  .description('Show OS service status (pid, last exit, log paths)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceStatus({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('unregister')
  .description('Remove the OS service registration (bootout + delete plist)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceUnregister({ profile: opts.profile, webUi: opts.webUi });
  });

const ha = program.command('ha').description('Two machines hosting one bot (docs/ha.md)');

ha.command('status')
  .description('Show who is on duty and how this machine sees the other one')
  .option('--home <dir>', 'of the drill running there')
  .action(async (opts: { home?: string }) => {
    await runHaStatus(opts);
  });

ha.command('switch')
  .description('Hand duty over to the other machine, or take it back')
  .option('--home <dir>', 'in the drill running there')
  .action(async (opts: { home?: string }) => {
    await runHaSwitch(opts);
  });

ha.command('init')
  .description('Give the next term to this machine, the primary, before the pair is switched on')
  .option('--home <dir>', 'for a drill')
  .option('--table <id>', 'another table than the one in ha.json')
  .option('--profile <name>', 'profile whose app credentials to use')
  .action(async (opts: { home?: string; table?: string; profile?: string }) => {
    await runHaInit(opts);
  });

ha.command('drill')
  .description('Run this half of the pair for real, but without the bot and in a home directory of its own')
  .requiredOption('--home <dir>', 'home directory of the drill, the same path on both machines')
  .requiredOption('--table <id>', 'Base table used instead of the real one')
  .option('--machine <name>', 'name on the board')
  .option('--witness <message>', 'message whose reactions serve as the second channel')
  .option('--profile <name>', 'profile whose app credentials to use')
  .action(async (opts: { home: string; table: string; machine?: string; witness?: string; profile?: string }) => {
    await runHaDrill(opts);
  });

const secrets = program
  .command('secrets')
  .description('Manage the bridge\'s encrypted secret keystore (~/.lark-channel/secrets.enc)');

secrets
  .command('get')
  .description('Exec-provider protocol: read JSON request from stdin, write JSON response to stdout. Used by lark-cli config bind --source lark-channel.')
  .action(async () => {
    await runSecretsGet();
  });

secrets
  .command('set')
  .description('Encrypt and store an App Secret. Prompts for the secret without echoing.')
  .requiredOption('--app-id <id>', 'App ID (e.g. cli_xxxxxxxxxxxx)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { appId: string; profile?: string }) => {
    await runSecretsSet(opts.appId, { profile: opts.profile });
  });

secrets
  .command('import')
  .description('Store the entries of a `secrets get` response read from stdin (moves secrets to another machine through a pipe)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { profile?: string }) => {
    await runSecretsImport({ profile: opts.profile });
  });

secrets
  .command('list')
  .description('List the IDs of secrets in the encrypted keystore (no secrets shown)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { profile?: string }) => {
    await runSecretsList({ profile: opts.profile });
  });

secrets
  .command('remove')
  .description('Delete an entry from the encrypted keystore')
  .requiredOption('--app-id <id>', 'App ID to remove')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { appId: string; profile?: string }) => {
    await runSecretsRemove(opts.appId, { profile: opts.profile });
  });

const claudeAccount = program
  .command('claude-account')
  .description('Extra Claude subscription accounts a profile switches to when the quota runs out');

claudeAccount
  .command('list')
  .description('List the accounts in preference order with their last known quota')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { profile?: string }) => {
    await runClaudeAccountList({ profile: opts.profile });
  });

claudeAccount
  .command('add <id>')
  .description('Add an account from a `claude setup-token` token (prompted without echo, or piped on stdin)')
  .option('--label <name>', 'name shown as the reply card Sponsor')
  .option('--five-hour <percent>', "this account's 5-hour window switch line")
  .option('--weekly <percent>', "this account's weekly window switch line")
  .option('--token-stdin', 'read the token from stdin')
  .option('--no-verify', 'save without a test request')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(
    async (
      id: string,
      opts: { label?: string; fiveHour?: string; weekly?: string; tokenStdin?: boolean; verify?: boolean; profile?: string },
    ) => {
      await runClaudeAccountAdd(id, opts);
    },
  );

claudeAccount
  .command('set <id>')
  .description("Change an account's name or switch lines (0 follows the default) without re-entering its token")
  .option('--label <name>', 'name shown as the reply card Sponsor')
  .option('--login <name>', "whose claude.ai login it is (the name before the @), so the CLI's own login is recognised as this account; empty drops it")
  .option(
    '--nickname <mood=name>',
    "owner-only name by mood (高兴/兴奋/难过/委屈 or happy/excited/sad/wronged), repeatable; empty name drops it",
    (value: string, prev: string[] = []) => [...prev, value],
  )
  .option('--clear-nicknames', 'drop all owner-only names')
  .option('--five-hour <percent>', '5-hour window switch line; 0 for the default')
  .option('--weekly <percent>', 'weekly window switch line; 0 for the default')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(
    async (
      id: string,
      opts: {
        label?: string;
        login?: string;
        nickname?: string[];
        clearNicknames?: boolean;
        fiveHour?: string;
        weekly?: string;
        profile?: string;
      },
    ) => {
      await runClaudeAccountSet(id, opts);
    },
  );

claudeAccount
  .command('lines')
  .description('Default switch lines for accounts without their own')
  .option('--five-hour <percent>', '5-hour window switch line')
  .option('--weekly <percent>', 'weekly window switch line')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { fiveHour?: string; weekly?: string; profile?: string }) => {
    await runClaudeAccountLines(opts);
  });

claudeAccount
  .command('off-day')
  .description(
    'Rest-day (weekend / statutory holiday) rules for every account: lines raised to these, and longer near-reset spans in hours; 0 drops one',
  )
  .option('--five-hour <percent>', '5-hour window switch line on rest days')
  .option('--weekly <percent>', 'weekly window switch line on rest days')
  .option('--five-hour-grace <hours>', 'on rest days the 5-hour window counts as about to reset this many hours before (5 = always)')
  .option('--weekly-grace <hours>', 'on rest days the weekly window counts as about to reset this many hours before')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(
    async (opts: { fiveHour?: string; weekly?: string; fiveHourGrace?: string; weeklyGrace?: string; profile?: string }) => {
      await runClaudeAccountOffDay(opts);
    },
  );

claudeAccount
  .command('order <ids...>')
  .description('Preference order: the accounts named go first, in that order (the first is the main account)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (ids: string[], opts: { profile?: string }) => {
    await runClaudeAccountOrder(ids, { profile: opts.profile });
  });

claudeAccount
  .command('switch [id]')
  .description(
    'Make an account the main one: the one named (id or name, must be below its switch lines), or the best-scoring one with room',
  )
  .option('--line <percent>', "with a name: raise the account's switch lines to this value until each window resets")
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (id: string | undefined, opts: { profile?: string; line?: string }) => {
    await runClaudeAccountSwitch(id, { profile: opts.profile, ...(opts.line !== undefined ? { line: opts.line } : {}) });
  });

claudeAccount
  .command('pause <id>')
  .description('Take an account out of rotation until a date or for some days; it comes back on its own')
  .option('--until <date>', 'resume on this date (2026-11-13 is local midnight; 2026-11-13T09:00 also works)')
  .option('--days <n>', 'resume after this many days')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (id: string, opts: { until?: string; days?: string; profile?: string }) => {
    await runClaudeAccountPause(id, opts);
  });

claudeAccount
  .command('resume <id>')
  .description('End a pause now')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (id: string, opts: { profile?: string }) => {
    await runClaudeAccountResume(id, { profile: opts.profile });
  });

claudeAccount
  .command('stagger [state]')
  .description('Show the 5-hour window stagger plan; `on` / `off` turns it on or off')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (state: string | undefined, opts: { profile?: string }) => {
    await runClaudeAccountStagger(state, { profile: opts.profile });
  });

claudeAccount
  .command('remove <id>')
  .description('Remove an account and its token')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (id: string, opts: { profile?: string }) => {
    await runClaudeAccountRemove(id, { profile: opts.profile });
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  const diagnostic = getAgentPreflightDiagnostic(err);
  if (diagnostic) {
    console.error(formatAgentPreflightDiagnostic(diagnostic));
    process.exit(1);
  }
  if (err instanceof Error) {
    if (err.name === 'UserCancelledError') {
      console.log(err.message);
      process.exit(0);
    }
    console.error(`Error: ${err.message}`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
