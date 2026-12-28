import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkClientBundle } from '../scripts/check-client-bundle.mjs';

test('public assets reject Wasm by filename, binary signature or loader', () => {
  const root = mkdtempSync(join(tmpdir(), 'client-assets-'));
  try {
    const assets = join(root, 'public/assets');
    mkdirSync(join(assets, 'nested'), { recursive: true });
    for (const name of ['settings', 'onboarding', 'ui-kit', 'workspace']) {
      writeFileSync(join(assets, name + '.js'), 'export {};');
    }
    expect(checkClientBundle(root)).toBe(4);
    for (const [path, content] of [
      ['nested/backend.WASM', ''],
      ['aboiteau_backend-a1.bin', ''],
      ['nested/polyglot.js', Buffer.from([255, 0, 97, 115, 109, 1, 0, 0, 0])],
      ['nested/data.bin', Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])],
      ['../hidden.js', 'WebAssembly.instantiate(bytes)'],
      ['worker.mjs', 'fetch("/assets/aboiteau_backend-abc.wasm")'],
      ['inline.js', 'atob("AGFzbQEAAAA=")'],
    ]) {
      const file = join(assets, path);
      writeFileSync(file, content);
      expect(() => checkClientBundle(root)).toThrow(/backend Wasm/);
      rmSync(file);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('browser identity and frozen receipt targets agree with the Worker', async () => {
  const [names, workerNames, keys, workerKeys, { receiptPlan }, { prepareObjective }, { objective, slots }] = await Promise.all([
    import('../web/shared/contracts/agent-name'), import('../src/agent-name'),
    import('../web/shared/contracts/tenancy'), import('../src/tenancy'),
    import('../web/shared/contracts/objective-plan'), import('../src/objective-plan'),
    import('../integrations/harness/objective-spec'),
  ]);
  for (const value of ['  Rene\u0301   North ', '🌲'.repeat(64), 'a'.repeat(65), 'a\u200d', '\ud800']) {
    expect(names.normalizeAgentName(value)).toBe(workerNames.normalizeAgentName(value));
  }
  const key = workerKeys.conversationKey(objective, 'channel:thread');
  expect(keys.conversationKey(objective, 'channel:thread')).toBe(key);
  for (const value of [key, 'tenant:bad id:agent:x:test', 'legacy']) {
    expect(keys.parseConversationKey(value)).toEqual(workerKeys.parseConversationKey(value));
  }
  const [review, worker] = await Promise.all([receiptPlan(), prepareObjective(objective)]);
  expect(review.fingerprint).toBe(worker.fingerprint);
  expect(review.targets).toEqual(slots.map(slot => {
    const { key, selection } = worker.tasks[slot].target;
    return { key, workingBranch: selection.workingBranch };
  }));
});

test('all browser modules, including pages outside the production entries, stay independent of Blood', async () => {
  const root = join(import.meta.dir, '..');
  const entrypoints = Array.from(new Bun.Glob('web/**/*.{ts,tsx}').scanSync({ cwd: root, absolute: true }))
    .filter(path => !path.endsWith('.d.ts'));
  expect(entrypoints.length).toBeGreaterThan(0);
  const build = await Bun.build({ entrypoints, target: 'browser', splitting: true, metafile: true });
  expect(build.success).toBe(true);
  const inputs = Object.keys(build.metafile.inputs);
  expect(inputs.filter(path => /(?:^|\/)blood\/|\.wasm$/i.test(path))).toEqual([]);
}, 30_000);

test('browser work order feedback follows Blood limits and normalization', async () => {
  const [browser, worker] = await Promise.all([
    import('../web/shared/contracts/work-order'), import('../src/work-order'),
  ]);
  const goal = 'x'.repeat(worker.WORK_ORDER_GOAL_LIMIT);
  const detail = '🌲'.repeat(worker.WORK_ORDER_DETAIL_LIMIT / 2);
  for (const [order, text] of [
    [undefined, goal], [{ context: '  ' }, goal], [{ retainGoal: true }, goal + '!'],
    [{ context: detail }, '  task  '], [{ constraints: detail + 'x' }, goal],
    [{ unexpected: true }, goal], [{ acceptanceCriteria: '  done  ' }, goal],
  ]) {
    expect(browser.parseWorkOrder(order, text)).toEqual(worker.parseWorkOrder(order, text));
  }
});

test('browser and Worker agree on review evidence and counted patches', async () => {
  const [browser, worker, patch, workerPatch] = await Promise.all([
    import('../web/shared/contracts/workspace-review-evidence'), import('../src/workspace-review-evidence'),
    import('../web/shared/contracts/workspace-patch'), import('../src/workspace-patch'),
  ]);
  const revision = { base: '1'.repeat(40), commit: '2'.repeat(40), tree: '3'.repeat(40) };
  const summary = { state: 'failed', commit: revision.commit, tree: revision.tree, commentURL: null, reason: 'rate_limited' };
  expect(browser.parseReviewEvidenceSummary(summary)).toEqual(worker.parseReviewEvidenceSummary(summary));
  for (const reader of [browser, worker]) {
    expect(() => reader.parseReviewEvidenceSummary({ ...summary, state: 'pending' })).toThrow();
  }
  const repository = 'https://github.com/example/project';
  const header = workerPatch.workspacePatchHeader(repository, revision, 3);
  const bytes = new TextEncoder().encode(header + 'abc');
  const options = { requireDiffBytes: true };
  expect(patch.parseWorkspacePatch(bytes, repository, options)).toEqual(workerPatch.parseWorkspacePatch(bytes, repository, options));
  for (const reader of [patch, workerPatch]) {
    expect(() => reader.parseWorkspacePatch(bytes.slice(0, -1), repository, options)).toThrow();
  }
});
