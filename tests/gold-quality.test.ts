import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const root = fileURLToPath(new URL('../', import.meta.url));
for (const name of ['duplication', 'builtAssets', 'config', 'telemetry', 'workerTelemetry', 'moduleCoverage', 'identities', 'async',
  'states', 'effects', 'suppressed', 'structural', 'bundle', 'counts', 'history', 'fileSize', 'strictTypes']) {
  test(`gold quality: ${name} rejects faults and permits controls`, async () => {
    const child = Bun.spawn(['node', 'tests/fixtures/gold-quality.mjs', name], {
      cwd: root, stdout: 'pipe', stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
  }, 60_000);
}

type Step = {
  shell?: string;
  'working-directory'?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  if?: string;
  'continue-on-error'?: boolean;
};
type Job = {
  steps: Step[];
  needs?: string[] | string;
  if?: string;
  strategy?: { matrix: { shard: number[] }; 'fail-fast': boolean };
  'continue-on-error'?: boolean;
};
const workflow = Bun.YAML.parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')) as {
  jobs: Record<string, Job>;
};

function job(name: string) {
  const value = workflow.jobs[name];
  if (!value) throw new Error(`Missing CI job: ${name}`);
  return value;
}

test('hosted gates cover the ordered local commands and every Worker shard', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const commands: string[] = manifest.scripts['ci:local'].split(' && ');
  expect(commands).toContain('bun scripts/provider-egress-qualification/preflight.ts');
  expect(commands.filter(command => command === 'bun run test:workers')).toHaveLength(1);
  for (const command of ['check:config', 'typecheck', 'build:ui', 'check:quality', 'check:client-bundle', 'test', 'test:workers', 'test:slack-embedded']) {
    expect(commands).toContain(`bun run ${command}`);
  }
  expect(commands.indexOf('bun run build:ui')).toBeLessThan(commands.indexOf('bun run check:client-bundle'));
  const core = job('core').steps;
  const gate = core.find(step => step.env?.QUALITY_BASE_REF);
  if (!gate) throw new Error('Missing local gate');
  expect(core[0]?.uses).toBe('actions/checkout@v4');
  expect(core[0]?.with?.['fetch-depth']).toBe(0);
  expect(gate.env?.QUALITY_BASE_REF).toBe('${{ github.event.pull_request.base.sha || github.event.before || github.sha }}');
  expect(gate.if).toBeUndefined();
  expect(gate['continue-on-error']).toBeUndefined();
  expect(gate.run?.trim().split(/\s*&&\s*/)).toEqual(commands.filter(command => command !== 'bun run test:workers'));

  const workers = job('workers');
  expect(workers.strategy).toEqual({ 'fail-fast': false, matrix: { shard: [1, 2] } });
  const steps = workers.steps;
  const shard = 'bun run test:workers --shard=${{ matrix.shard }}/2';
  expect(steps.at(-1)?.run).toBe(shard);
  expect(steps.some(step => step.run === 'bun run build:ui')).toBe(true);
  for (const step of steps) {
    expect(step.if).toBeUndefined();
    expect(step['continue-on-error']).toBeUndefined();
  }
});

test('fresh repository and isolation jobs install the frozen Stow graph before use', () => {
  for (const [name, consumer] of [
    ['ui-objectives', 'scripts/smoke-repository-runtime.ts'],
    ['linux-pinned', './isolation.test.ts'],
  ] as const) {
    const { steps } = job(name);
    const install = steps.findIndex(step => step['working-directory'] === 'bench/hybrid/storage');
    expect(install).toBeGreaterThanOrEqual(0);
    expect(steps[install]?.run).toContain('bun install --frozen-lockfile --ignore-scripts');
    expect(steps[install]?.if).toBeUndefined();
    expect(steps.findIndex(step => step.run?.includes(consumer))).toBeGreaterThan(install);
  }
});

test('check requires every mandatory job and only permits an unrequested handoff to skip', () => {
  const check = job('check');
  const required = ['core', 'blood', 'workers', 'linux-probes', 'ui-objectives', 'linux-pinned',
    'container-smoke', 'guest-reset', 'guest-reset-arm64'];
  const dependencies = Array.isArray(check.needs) ? [...check.needs].sort() : [];
  expect(check.if).toBe('${{ always() }}');
  expect(dependencies).toEqual([...required, 'container-handoff'].sort());
  expect(Object.keys(workflow.jobs).filter(name => name !== 'check').sort()).toEqual(dependencies);
  for (const name of required) {
    expect(job(name).if).toBeUndefined();
    expect(job(name).needs).toBeUndefined();
    expect(job(name)['continue-on-error']).toBeUndefined();
  }
  expect(job('container-handoff').if).toBe('inputs.native_handoff');
  expect(job('container-handoff').needs).toBe('container-smoke');
  expect(check['continue-on-error']).toBeUndefined();
  expect(check.steps).toHaveLength(1);
  const step = check.steps[0];
  expect(step?.shell).toBe('bash');
  expect(step?.if).toBeUndefined();
  expect(step?.['continue-on-error']).toBeUndefined();
  expect(step?.run?.trim().split('\n')).toEqual([
    ...required.map(name => `test "\${{ needs.${name}.result }}" = success`),
    `test "\${{ needs.container-handoff.result }}" = "\${{ inputs.native_handoff && 'success' || 'skipped' }}"`,
  ]);
});
