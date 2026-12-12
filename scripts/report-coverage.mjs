import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { relative, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const featured = [
  'src/budget.ts', 'src/recovery.ts', 'src/turns.ts', 'src/automation-schedule.ts',
  'src/index.ts', 'src/conversation.ts', 'src/settings-do.ts', 'src/conversation/admissions.ts',
  'src/conversation/turn-execution.ts', 'src/conversation/checkpoints.ts', 'src/conversation/runtime.ts',
];

function counter(record, field) {
  const match = record.match(new RegExp('^' + field + ':(\\d+)$', 'm'));
  if (!match) throw new Error('Missing LCOV counter ' + field);
  return Number(match[1]);
}

export function moduleLines(lcov) {
  const records = new Map();
  for (const block of lcov.replaceAll('\r', '').split('end_of_record')) {
    const file = block.match(/^SF:(.+)$/m)?.[1];
    if (!file) continue;
    const path = relative(process.cwd(), file).replaceAll('\\', '/');
    if (!path.startsWith('src/') || !path.endsWith('.ts') || path.endsWith('.d.ts')) continue;
    const covered = counter(block, 'LH');
    const total = counter(block, 'LF');
    if (records.has(path) || covered > total) throw new Error('Invalid or duplicate LCOV data for ' + path);
    records.set(path, { covered, total });
  }
  return records;
}

function format(metric) {
  if (!metric) return 'absent';
  if (!metric.total) return 'no lines';
  return (100 * metric.covered / metric.total).toFixed(1) + '% (' + metric.covered + '/' + metric.total + ')';
}

export function report(core, workers, modules) {
  for (const file of ['src/budget.ts', 'src/automation-schedule.ts']) {
    if (!core.get(file)?.total) throw new Error('Missing Bun coverage for ' + file);
  }
  for (const file of ['src/index.ts', 'src/conversation.ts', 'src/settings-do.ts']) {
    if (!workers.get(file)?.total) throw new Error('Missing Worker coverage for ' + file);
  }
  const header = [
    '# Line coverage by source module', '',
    'Bun reports imported modules in tests/. Worker V8 includes src/**/*.ts in test/.',
    'Each cell shows covered lines over instrumented lines. The engines count lines differently.',
    'Absent means the suite supplied no record. No lines means the engine reported zero executable lines.', '',
    '| Module | Bun core | Worker V8 |', '| --- | ---: | ---: |',
  ];
  const row = file => '| ' + file + ' | ' + format(core.get(file)) + ' | ' + format(workers.get(file)) + ' |';
  return { summary: [...header, ...featured.map(row)].join('\n'), full: [...header, ...modules.map(row)].join('\n') };
}

function main() {
  const directory = '.wrangler/coverage';
  const read = suite => moduleLines(readFileSync(join(directory, suite, 'lcov.info'), 'utf8'));
  const modules = readdirSync('src', { recursive: true }).filter(file => file.endsWith('.ts') && !file.endsWith('.d.ts'))
    .map(file => 'src/' + file.replaceAll('\\', '/')).sort();
  const { summary, full } = report(read('core'), read('workers'), modules);
  writeFileSync(join(directory, 'modules.md'), full + '\n');
  console.log(summary + '\n\nFull report in ' + directory + '/modules.md');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
