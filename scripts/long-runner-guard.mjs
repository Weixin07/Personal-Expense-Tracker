import { resolve } from 'path';
import { fileURLToPath } from 'url';

import { words } from './fix-task-guard.mjs';

/**
 * PreToolUse hook for shell tools. Blocks (exit 2) any command that would
 * start the emulator or the 8081 Metro from a Claude Code shell, since Claude
 * Code stops an idle session's background shells under low memory; they run
 * from the owner's terminal or as the scheduled tasks the owner defines, so it
 * also blocks defining or changing a scheduled task. A payload it can't read
 * passes.
 */

const METRO_PORT = '8081';

const PACKAGE_MANAGERS = new Set(['pnpm', 'npm', 'yarn']);

const basename = word =>
  word
    .split(/[\\/]/)
    .pop()
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/, '');

const skipWrapper = (segmentWords, i) => {
  const word = segmentWords[i] ?? '';
  if (/^\w+=/.test(word)) {
    return i + 1;
  }
  const name = basename(word);
  const next = (segmentWords[i + 1] ?? '').toLowerCase();
  switch (name) {
    case 'nohup':
    case 'exec':
      return i + 1;
    case 'cmd':
      return next === '/c' || next === '/k' ? i + 2 : i + 1;
    case 'start': {
      let j = i + 1;
      while (j < segmentWords.length && /^(\/.*)?$/.test(segmentWords[j])) {
        j++;
      }
      return j;
    }
    case 'start-process':
    case 'saps':
      return next === '-filepath' ? i + 2 : i + 1;
    case 'npx': {
      let j = i + 1;
      while (j < segmentWords.length && segmentWords[j].startsWith('-')) {
        j++;
      }
      return j;
    }
    case 'pnpm':
      return next === 'exec' || next === 'dlx' ? i + 2 : i;
    default:
      return i;
  }
};

const commandOf = segmentWords => {
  let i = 0;
  for (;;) {
    const after = skipWrapper(segmentWords, i);
    if (after === i) {
      break;
    }
    i = after;
  }
  return i < segmentWords.length
    ? { name: basename(segmentWords[i]), args: segmentWords.slice(i + 1) }
    : null;
};

const segmentsOf = command => {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote) {
      quote = char === quote ? null : quote;
      current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (/[;|&\n]/.test(char)) {
      segments.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  segments.push(current);
  return segments;
};

const scriptOf = ({ name, args }) => {
  if (name === 'react-native') {
    return args[0];
  }
  if (!PACKAGE_MANAGERS.has(name)) {
    return null;
  }
  return args[0] === 'run' ? args[1] : args[0];
};

const portOf = args => {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') {
      return args[i + 1] ?? null;
    }
    if (args[i].startsWith('--port=')) {
      return args[i].slice('--port='.length);
    }
  }
  return null;
};

const startsMetro = command => {
  const script = scriptOf(command);
  if (script === 'start') {
    const port = portOf(command.args);
    return port === null || port === METRO_PORT;
  }
  const runsAndroid =
    command.name === 'react-native'
      ? script === 'run-android'
      : script === 'android';
  return runsAndroid && !command.args.includes('--no-packager');
};

/**
 * What `command` would start that must run in the owner's own terminal:
 * `'the emulator'`, `'the 8081 Metro'`, or null. Every segment between `&&`,
 * `||`, `;`, `|`, `&` and newlines outside quotes is checked at its command
 * position, after launch wrappers such as `Start-Process`, `cmd /c` or `npx`.
 */
export const blockedLongRunner = command => {
  for (const segment of segmentsOf(command)) {
    const found = commandOf(words(segment.trim()));
    if (!found) {
      continue;
    }
    if (found.name === 'emulator' || /^qemu-system-/.test(found.name)) {
      return 'the emulator';
    }
    if (startsMetro(found)) {
      return `the ${METRO_PORT} Metro`;
    }
  }
  return null;
};

const TASK_CMDLETS = new Set([
  'register-scheduledtask',
  'set-scheduledtask',
  'unregister-scheduledtask',
]);

const SCHTASKS_EDITS = new Set(['/create', '/change', '/delete']);

/**
 * The scheduled-task edit in `command` that only the owner may make, or null:
 * `schtasks /create`, `/change` or `/delete`, the `*-ScheduledTask` cmdlets
 * that define or remove a task, or `dev-services.mjs register`. Running or
 * querying a task the owner defined is allowed. Segments and wrappers are
 * read as for `blockedLongRunner`.
 */
export const blockedTaskEdit = command => {
  for (const segment of segmentsOf(command)) {
    const found = commandOf(words(segment.trim()));
    if (!found) {
      continue;
    }
    const args = found.args.map(arg => arg.toLowerCase());
    if (
      found.name === 'schtasks' &&
      args.some(arg => SCHTASKS_EDITS.has(arg))
    ) {
      return `schtasks ${args.find(arg => SCHTASKS_EDITS.has(arg))}`;
    }
    if (TASK_CMDLETS.has(found.name)) {
      return found.name;
    }
    if (
      found.name === 'node' &&
      basename(found.args[0] ?? '') === 'dev-services.mjs' &&
      args[1] === 'register'
    ) {
      return 'dev-services.mjs register';
    }
  }
  return null;
};

const readPayloadCommand = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  try {
    const command = JSON.parse(chunks.join(''))?.tool_input?.command;
    return typeof command === 'string' ? command : null;
  } catch {
    return null;
  }
};

const main = async () => {
  const command = await readPayloadCommand();
  if (command === null) {
    return;
  }
  const blocked = blockedLongRunner(command);
  if (blocked) {
    console.error(
      `Start ${blocked} in the owner's own terminal, not a Claude Code shell: ` +
        `Claude Code stops an idle session's background shells under low memory. ` +
        `Run \`node scripts/dev-services.mjs ensure\` if the owner has registered ` +
        `the dev services, or ask the owner to start it (a ! command doesn't count).`,
    );
    process.exit(2);
  }
  const edit = blockedTaskEdit(command);
  if (edit) {
    console.error(
      `${edit}: defining or changing a scheduled task is the owner's. ` +
        `Ask the owner to run \`node scripts/dev-services.mjs register\` in their own terminal.`,
    );
    process.exit(2);
  }
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
