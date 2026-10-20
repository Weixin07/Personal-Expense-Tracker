import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';

/**
 * The `/fix-task` source check, run on every stage's saved reply:
 * every decision in the reply's first DECISIONS footer must cite a source
 * outside the run, not only the run's own reports, and one whose Options,
 * Recommended or Taken cell names another entry (`FIX-<n>`) must carry
 * `At HEAD: yes` in its Source. Every `At HEAD:` claim, in a row's Source or
 * in the text above the footer, must show a file and line or a scratchpad
 * reproduction, and every commit hash a Source names must resolve. Exit 0
 * when every row and claim passes, 1 when one doesn't (each one is printed),
 * 2 when the file has no DECISIONS footer or can't be read.
 */

const RUN_OWN_REPORTS = [
  /\b(?:analysis|plan)(?:\.c\d+)?(?:\.r0)?\.md\b/gi,
  /\bdiagnosis-\d+\.md\b/gi,
  /\bverify-\d+\.\d+\.md\b/gi,
  /\bevaluate-\d+\.md\b/gi,
  /\bdecision-log\.md\b/gi,
  /\banalysis\s+(?:§\s*[\d.]+|D\d+)/gi,
  /\bplan\s+P\d+/gi,
  /\bInputs\b/g,
];

const OUTSIDE_SOURCES = [
  /[\w@./\\-]+\.(?:md|mdx|ts|tsx|js|jsx|mjs|cjs|json|java|kt|patch|ya?ml|gradle|txt|sh|ps1|xml|properties)\b/i,
  /\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/,
  /\b(?:Decided|Amended|Deliverable|Prereqs|Done[- ]when|backlog)\b/i,
  /\bDocs:/,
];

const splitCells = line => {
  const cells = [];
  let cell = '';
  let inCode = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '\\' && line[i + 1] === '|') {
      cell += '|';
      i++;
    } else if (char === '`') {
      inCode = !inCode;
      cell += char;
    } else if (char === '|' && !inCode) {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += char;
    }
  }
  cells.push(cell.trim());
  return cells.slice(1, -1);
};

export const decisionRows = report => {
  const lines = report.split(/\r?\n/);
  const start = lines.findIndex(line => /^DECISIONS:\s*$/.test(line));
  if (start === -1) {
    return null;
  }
  const rows = [];
  let header = null;
  for (const line of lines.slice(start + 1)) {
    if (/^HALTS:/.test(line)) {
      break;
    }
    if (!line.startsWith('|')) {
      continue;
    }
    const cells = splitCells(line);
    if (!header) {
      header = cells;
      continue;
    }
    if (cells.every(cell => /^:?-+:?$/.test(cell))) {
      continue;
    }
    const cell = name => cells[header.indexOf(name)] ?? '';
    rows.push({
      number: rows.length + 1,
      question: cell('Question'),
      choice: ['Options', 'Recommended', 'Taken'].map(cell).join(' ; '),
      source: cell('Source'),
    });
  }
  return rows;
};

const HEAD_CLAIM = /At HEAD:\s*(?:yes|no)\b/i;
const FILE_AND_LINE = /[\w@./\\-]+\.[A-Za-z0-9]{1,6}:\d+/;
const REPRODUCTION_FILE = /[\w.-]+\.(?:m?js|cjs|ts|sh|ps1|py|txt|log|json)\b/;
const COMMIT_TOKEN =
  /(?<=^|[\s(,`])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9a-zA-Z])/g;

export const hasHeadEvidence = text =>
  FILE_AND_LINE.test(text) ||
  (/scratchpad/i.test(text) && REPRODUCTION_FILE.test(text));

/** The lines above the first DECISIONS footer whose `At HEAD:` claim has no evidence, as `{ line, text }` with 1-based line numbers. */
export const headClaimsWithoutEvidence = report => {
  const lines = report.split(/\r?\n/);
  const footer = lines.findIndex(line => /^DECISIONS:\s*$/.test(line));
  return lines
    .slice(0, footer === -1 ? lines.length : footer)
    .map((text, i) => ({ line: i + 1, text }))
    .filter(({ text }) => HEAD_CLAIM.test(text) && !hasHeadEvidence(text));
};

export const leavesWithoutHeadTest = ({ choice, source }) => {
  const entry = choice.match(/\bFIX-\d+\b/);
  return entry && !(/At HEAD:\s*yes\b/i.test(source) && hasHeadEvidence(source))
    ? entry[0]
    : null;
};

const isRepoCommit = hash => {
  try {
    execFileSync('git', ['cat-file', '-e', `${hash}^{commit}`], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
};

/** The standalone hex tokens in `source` (7–40 characters, with a digit and a letter) that `isCommit` says are not commits. */
export const unresolvedCommits = (source, isCommit = isRepoCommit) =>
  (source.match(COMMIT_TOKEN) ?? []).filter(hash => !isCommit(hash));

export const citesOutsideRun = source => {
  const rest = RUN_OWN_REPORTS.reduce(
    (text, pattern) => text.replace(pattern, ' '),
    source,
  );
  return OUTSIDE_SOURCES.some(pattern => pattern.test(rest));
};

const main = () => {
  const file = process.argv[2];
  let report;
  try {
    report = readFileSync(file, 'utf8');
  } catch (error) {
    console.error(`could not read ${file}: ${error.message}`);
    process.exit(2);
  }
  const rows = decisionRows(report);
  if (rows === null) {
    console.error(`${file} has no DECISIONS footer`);
    process.exit(2);
  }
  const unsourced = rows.filter(row => !citesOutsideRun(row.source));
  const deferred = rows
    .map(row => ({ row, entry: leavesWithoutHeadTest(row) }))
    .filter(({ entry }) => entry);
  const misnamed = rows
    .map(row => ({ row, hashes: unresolvedCommits(row.source) }))
    .filter(({ hashes }) => hashes.length > 0);
  const claims = headClaimsWithoutEvidence(report);
  if (
    unsourced.length === 0 &&
    deferred.length === 0 &&
    misnamed.length === 0 &&
    claims.length === 0
  ) {
    console.log(`${rows.length} decisions cite a source outside the run`);
    process.exit(0);
  }
  for (const row of unsourced) {
    console.log(`row ${row.number}: ${row.question} | source: ${row.source}`);
  }
  for (const { row, entry } of deferred) {
    console.log(
      `row ${row.number}: ${row.question} | leaves a problem to ${entry} without "At HEAD: yes"`,
    );
  }
  for (const { row, hashes } of misnamed) {
    console.log(
      `row ${row.number}: ${row.question} | ${hashes.join(', ')} not a commit in this repository`,
    );
  }
  for (const { line, text } of claims) {
    console.log(
      `line ${line}: At HEAD claim without a HEAD file:line or scratchpad reproduction | ${text.trim().slice(0, 160)}`,
    );
  }
  if (unsourced.length > 0) {
    console.log(
      `${unsourced.length} of ${rows.length} decisions cite only this run's reports`,
    );
  }
  if (deferred.length > 0) {
    console.log(
      `${deferred.length} of ${rows.length} decisions leave a problem to another entry without "At HEAD: yes"`,
    );
  }
  if (misnamed.length > 0) {
    console.log(
      `${misnamed.length} of ${rows.length} decisions name a commit that does not resolve`,
    );
  }
  if (claims.length > 0) {
    console.log(
      `${claims.length} At HEAD claims above the footer show no evidence`,
    );
  }
  process.exit(1);
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
