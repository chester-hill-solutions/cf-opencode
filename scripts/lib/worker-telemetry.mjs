import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Protect the operations we actually instrument. New async helpers do not
// need a span merely because they use await. This is a static wiring check.
const spans = {
  'src/telemetry.ts': ['conversation.settle'],
  'src/conversation/checkpoints.ts': ['conversation.checkpoint'],
  'src/conversation/images.ts': ['container.snapshot'],
  'src/conversation/lease.ts': ['conversation.lease.acquire'],
  'src/conversation/runtime.ts': ['container.start', 'container.stop'],
  'src/conversation/scheduler.ts': ['conversation.job', 'conversation.job.failed'],
};

const events = {
  admissions: ['this.emitLifecycle', 'admission.started admission.settled queue.enqueued queue.capacity queue.failed queue.dispatch_ambiguous queue.drained turn.started turn.start.failed'],
  checkpoints: ['this.emitTelemetry', 'checkpoint.started checkpoint.saved checkpoint.skipped checkpoint.failed checkpoint.retry checkpoint.recovered checkpoint.abandoned checkpoint.pruned checkpoint.missing checkpoint.manifest.missing'],
  'cleanup-usage': ['emitConversationTelemetry', 'usage.replay.missing_session'],
  'control-plane': ['this.emitPermissionTelemetry', 'permission.resolved permission.reply.blocked permission.reply.failed'],
  'idle-close': ['this.emit', 'idle.scheduled idle.deferred idle.skipped'],
  lease: ['this.emitTelemetry', 'lease.renewed lease.failed lease.released'],
  'recovery-actions': ['this.emitActionTelemetry', 'recovery.started recovery.scheduled recovery.settled recovery.blocked'],
  runtime: ['this.emitLifecycle', 'container.started container.start.failed container.stopped container.stop.failed'],
  'turn-execution': ['emitConversationTelemetry', 'turn.settled'],
};

function literals(node) {
  if (!node) return [];
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isConditionalExpression(node)) return [...literals(node.whenTrue), ...literals(node.whenFalse)];
  if (ts.isSatisfiesExpression(node)) return literals(node.expression);
  if (!ts.isObjectLiteralExpression(node)) return [];
  const property = node.properties.find(item => ts.isPropertyAssignment(item) && item.name.getText() === 'event');
  return literals(property?.initializer);
}

function signals(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = new Map();
  const variables = new Map();
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) variables.set(node.name.text, node.initializer);
    if (ts.isCallExpression(node)) {
      const method = node.expression.getText(source);
      const first = node.arguments[0];
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      found.set(method, line);
      const input = first && ts.isIdentifier(first) ? variables.get(first.text) : first;
      for (const value of literals(input)) found.set(method + ':' + value, line);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

function workerContracts() {
  const required = new Map([
    ['src/telemetry.ts', ['tracing.enterSpan']],
    ['src/conversation/telemetry.ts', ['logEvent']],
    ['src/conversation/turn-execution.ts', ['this.options.tracing.settle']],
  ]);
  function requireCalls(file, method, names) {
    required.set(file, [...(required.get(file) ?? []), ...names.map(name => method + ':' + name)]);
  }
  for (const [file, names] of Object.entries(spans)) requireCalls(file, 'withSpan', names);
  for (const [module, [method, names]] of Object.entries(events)) {
    const file = 'src/conversation/' + module + '.ts';
    requireCalls(file, method, names.split(' '));
    required.get(file).push('emitConversationTelemetry');
  }
  return required;
}

// The incremental reviewer checks the same contract against two committed blobs.
export function requiredWorkerSignals(file, text) {
  const calls = workerContracts().get(file);
  if (!calls) return [];
  const found = signals(file, text);
  return calls.map(call => ({ call, line: found.get(call) }));
}

export function checkWorkerTelemetry(read = file => readFileSync(file, 'utf8')) {
  const required = workerContracts();
  const missing = [];
  for (const [file, calls] of required) {
    const found = signals(file, read(file));
    for (const call of calls) if (!found.has(call)) missing.push(file + ' missing ' + call);
  }
  if (missing.length) throw new Error('Restore Worker telemetry or review the changed contract:\n  ' + missing.join('\n  '));
  return { spans: Object.values(spans).flat().length, events: Object.values(events).flatMap(([, names]) => names.split(' ')).length };
}

// Historical vendor counts stay advisory. Updating can retire stale allowances
// without adding the current backlog or increasing any existing allowance.
export function tightenTelemetry(current, baseline) {
  return Object.fromEntries(Object.entries(baseline).filter(([key]) => current[key])
    .map(([key, limit]) => [key, Math.min(limit, current[key])]));
}
