import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';

/**
 * Gate L of `/fix-task`: checks that neither the emulator nor the process
 * listening on the Metro port was started from a Claude Code shell, since
 * Claude Code stops an idle session's background shells under low memory.
 * Exit 0 when both were started elsewhere (or on a platform other than
 * win32), 1 when one has a Claude Code ancestor, 2 when the check can't run
 * or one isn't running. With `--allow-missing`, a process that isn't running
 * passes.
 * `FIX_TASK_PROCESS_TABLE` names a JSON file to read instead of the live
 * process table: `{ processes: [{ pid, ppid, name, commandLine, created }],
 * listener }`.
 */

const METRO_PORT = 8081;

const EMULATOR_IMAGE = /^qemu-system-x86_64.*\.exe$/i;

const CLAUDE_CODE_PACKAGE = /@anthropic-ai[\\/]claude-code/i;

const PROCESS_QUERY = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$processes = @(Get-CimInstance Win32_Process | ForEach-Object {
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    ppid = [int]$_.ParentProcessId
    name = [string]$_.Name
    commandLine = [string]$_.CommandLine
    created = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }
  }
})
$listener = Get-NetTCPConnection -LocalPort ${METRO_PORT} -State Listen -ErrorAction SilentlyContinue |
  Select-Object -First 1 -ExpandProperty OwningProcess
[pscustomobject]@{ processes = $processes; listener = $listener } |
  ConvertTo-Json -Depth 3 -Compress
`;

export const isClaudeCode = ({ name, commandLine }) =>
  /^claude\.exe$/i.test(name) ||
  (/^node\.exe$/i.test(name) && CLAUDE_CODE_PACKAGE.test(commandLine ?? ''));

/**
 * The chain from `pid` up to its nearest Claude Code ancestor, as
 * `{ pid, name }` entries starting with `pid` itself, or null when it has
 * none.
 */
export const claudeAncestry = (pid, table) => {
  const byPid = new Map(table.processes.map(p => [p.pid, p]));
  const chain = [];
  const seen = new Set();
  let current = byPid.get(pid);
  while (current && !seen.has(current.pid)) {
    seen.add(current.pid);
    chain.push({ pid: current.pid, name: current.name });
    if (isClaudeCode(current)) {
      return chain;
    }
    const parent = byPid.get(current.ppid);
    // Windows reuses PIDs: a "parent" created after its child is unrelated.
    if (!parent || parent.created > current.created) {
      return null;
    }
    current = parent;
  }
  return null;
};

export const targetsOf = (table, listenerPid) => {
  const emulator = table.processes
    .filter(p => EMULATOR_IMAGE.test(p.name))
    .sort((a, b) => a.created - b.created)[0];
  return [
    { label: 'emulator', pid: emulator?.pid ?? null },
    {
      label: `metro (${METRO_PORT})`,
      pid: Number.isInteger(listenerPid) ? listenerPid : null,
    },
  ];
};

/**
 * The live process table and the PID listening on the Metro port, or the
 * fixture `FIX_TASK_PROCESS_TABLE` names. Throws when neither can be read.
 * With no listener, PowerShell's JSON gives `listener` as `{}`, not null.
 */
export const readTable = () => {
  const fixture = process.env.FIX_TASK_PROCESS_TABLE;
  const json = fixture
    ? readFileSync(fixture, 'utf8')
    : execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', PROCESS_QUERY],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
  const table = JSON.parse(json.replace(/^\uFEFF/, ''));
  if (!Array.isArray(table?.processes)) {
    throw new Error('no processes array');
  }
  return table;
};

const main = () => {
  if (process.platform !== 'win32' && !process.env.FIX_TASK_PROCESS_TABLE) {
    console.log(`skipped: ${process.platform}`);
    return;
  }
  let table;
  try {
    table = readTable();
  } catch (error) {
    console.error(`could not read the process table: ${error.message}`);
    process.exit(2);
  }
  const allowMissing = process.argv.includes('--allow-missing');
  let launchedByClaude = false;
  let missing = false;
  for (const { label, pid } of targetsOf(table, table.listener)) {
    if (pid === null) {
      console.log(`${label}: not running`);
      missing = true;
      continue;
    }
    const chain = claudeAncestry(pid, table);
    if (chain) {
      launchedByClaude = true;
      const path = chain.map(p => `${p.name} ${p.pid}`).join(' ← ');
      console.log(`${label}: started by Claude Code (${path})`);
    } else {
      console.log(`${label}: not a Claude Code shell`);
    }
  }
  if (launchedByClaude) {
    console.log(
      'Restart it from your own terminal or with `node scripts/dev-services.mjs ensure` after stopping it (not a Claude Code shell or a ! command), then re-run.',
    );
    process.exit(1);
  }
  if (missing && !allowMissing) {
    process.exit(2);
  }
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
