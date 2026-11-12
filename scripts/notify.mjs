import { spawnSync } from 'child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';

/**
 * Claude Code `Notification` hook. When a backlog task's session waits on the
 * owner, shows a Windows toast naming the task, the phase and the
 * `claude attach` command, plus Close's side-issue count at awaiting commit; a
 * background session's toast stays on screen until dismissed, and the
 * session's next toast replaces it. Sessions no task knows, sessions that have
 * handed off and cleaned or discarded tasks stay silent; each call is
 * logged to the task's notify.log. It always exits 0, so a notifier never
 * fails the session that fired it. It waits for the toast's PowerShell for at
 * most NOTIFY_TIMEOUT_MS (default 8000, under the hook's 10 s limit), because
 * a PowerShell started detached, or left behind by an exiting parent, exits
 * without running its script.
 */

const TOAST = `$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text/><text/></binding></visual></toast>')
$texts = $xml.GetElementsByTagName('text')
$null = $texts.Item(0).AppendChild($xml.CreateTextNode($env:NOTIFY_TITLE))
$null = $texts.Item(1).AppendChild($xml.CreateTextNode($env:NOTIFY_BODY))
if ($env:NOTIFY_REMINDER -eq '1') {
  $xml.DocumentElement.SetAttribute('scenario', 'reminder')
  $actions = $xml.CreateElement('actions')
  $action = $xml.CreateElement('action')
  $action.SetAttribute('activationType', 'system')
  $action.SetAttribute('arguments', 'dismiss')
  $action.SetAttribute('content', '')
  $null = $actions.AppendChild($action)
  $null = $xml.DocumentElement.AppendChild($actions)
}
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$toast.Tag = $env:NOTIFY_TAG
$toast.Group = $env:NOTIFY_GROUP
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show($toast)`;

export const taskForSession = (sessionId, tasksDir) => {
  if (!sessionId || !existsSync(tasksDir)) {
    return null;
  }
  for (const id of readdirSync(tasksDir).filter(d => /^FIX-\d+$/.test(d))) {
    const file = join(tasksDir, id, 'state.json');
    if (!existsSync(file)) {
      continue;
    }
    const state = JSON.parse(readFileSync(file, 'utf8'));
    if (
      state.buildSession?.sessionId === sessionId ||
      state.sessions?.some(s => s.sessionId === sessionId)
    ) {
      return state;
    }
  }
  return null;
};

const sessionOf = (state, sessionId) =>
  state.sessions?.findLast(s => s.sessionId === sessionId);

const phaseOf = session =>
  !session
    ? 'build'
    : session.phase === 'check'
      ? `check #${session.attempt}`
      : session.phase;

const sideIssueCount = (state, session) => {
  if (
    state.status !== 'awaiting commit' ||
    session?.phase !== 'close' ||
    !state.summary
  ) {
    return '';
  }
  const { sideIssues, newSideIssues } = state.summary;
  return sideIssues
    ? ` · ${sideIssues} side issue${sideIssues === 1 ? '' : 's'} (${newSideIssues} new)`
    : ' · no side issues';
};

export const toastText = (state, sessionId, message) => {
  const session = sessionOf(state, sessionId);
  return {
    title: `${state.task} · ${phaseOf(session)} is waiting for you`,
    body: `claude attach ${sessionId.slice(0, 8)}${message ? ` · ${message}` : ''}${sideIssueCount(state, session)}`,
  };
};

/**
 * Why a session's notification stays silent, or null when it is a real wait.
 * Claude Code notifies when any session goes idle, including a phase whose
 * result is recorded and whose next phase is already current.
 */
export const silentReason = (state, sessionId) => {
  if (state.status === 'cleaned' || state.status === 'discarded') {
    return state.status;
  }
  const session = sessionOf(state, sessionId);
  if (!session?.result) {
    return null;
  }
  const current = state.sessions.findLast(
    s => s.phase === state.phase && s.attempt === state.attempt,
  );
  return session === current ? null : 'handed off';
};

const log = (file, line) => {
  try {
    appendFileSync(file, `${new Date().toTimeString().slice(0, 8)} ${line}\n`);
  } catch {
    // A log that can't be written never holds back the toast.
  }
};

const notify = () => {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const tasksDir = resolve(
    input.cwd ?? process.cwd(),
    process.env.TASK_DIR ?? join('doc-temp', 'tasks'),
  );
  const state = taskForSession(input.session_id, tasksDir);
  if (!state) {
    return;
  }
  const session = sessionOf(state, input.session_id);
  const silent = silentReason(state, input.session_id);
  log(
    join(tasksDir, state.task, 'notify.log'),
    `${phaseOf(session)} ${silent ? `silent (${silent})` : 'shown'}`,
  );
  if (silent) {
    return;
  }
  const { title, body } = toastText(state, input.session_id, input.message);
  if (process.env.NOTIFY_DRY_RUN) {
    console.log(`${title}\n${body}`);
    return;
  }
  if (process.platform !== 'win32') {
    return;
  }
  const program = process.env.NOTIFY_POWERSHELL ?? 'powershell.exe';
  const args = ['-NoProfile', '-NonInteractive', '-Command', TOAST];
  const [command, commandArgs] = program.endsWith('.mjs')
    ? [process.execPath, [program, ...args]]
    : [program, args];
  spawnSync(command, commandArgs, {
    timeout: Number(process.env.NOTIFY_TIMEOUT_MS ?? 8000),
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      NOTIFY_TITLE: title,
      NOTIFY_BODY: body,
      NOTIFY_REMINDER: session?.id ? '1' : '',
      NOTIFY_TAG: input.session_id.slice(0, 8),
      NOTIFY_GROUP: state.task,
    },
  });
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    notify();
  } catch {
    process.exitCode = 0;
  }
}
