// The vendor scanner recognizes OTel, while Workers use Cloudflare tracing.
// Keep its census advisory, reject new allowances and protect actual signals.
import { readFileSync, writeFileSync } from 'node:fs';
import { collectTelemetryDebt } from '../tools/vendor/callcaster-guards/telemetry-source.mjs';
import { productionRoots, upstreamUI } from './lib/quality-files.mjs';
import { compareCounts, validateCounts } from './lib/count-ratchet.mjs';
import { priorFile } from './lib/quality-history.mjs';
import { checkWorkerTelemetry, tightenTelemetry } from './lib/worker-telemetry.mjs';

const baselineFile = 'scripts/baselines/telemetry.json';

function advisory(counts, files) {
  const saved = validateCounts(JSON.parse(readFileSync(baselineFile, 'utf8')));
  const previous = priorFile(process.cwd(), baselineFile);
  const { growth } = compareCounts(counts, saved, previous ? validateCounts(previous) : {});
  if (growth.length) throw new Error('Telemetry allowances may only shrink. Remove increases for ' + growth.slice(0, 5).map(([key]) => key).join(', '));
  const updating = process.argv.includes('--update');
  const baseline = updating ? tightenTelemetry(counts, saved) : saved;
  if (updating) writeFileSync(baselineFile, JSON.stringify({ version: 1, counts: baseline }, null, 2) + '\n');
  const { added, stale } = compareCounts(counts, baseline);
  console.log(`Vendor OTel census (advisory): ${files} files, ${Object.keys(counts).length} identities, ${added.length} new, ${stale.length} stale. Use --details for locations.`);
  if (process.argv.includes('--details')) {
    for (const [key, count] of added) console.log(`  +${count - (baseline[key] ?? 0)} ${key}`);
    for (const [key, count] of stale) console.log(`  -${count - (counts[key] ?? 0)} ${key}`);
  }
}

try {
  const { hits, files, allowed } = collectTelemetryDebt(process.cwd(), { sourceRoots: productionRoots, skipPaths: [upstreamUI] });
  if (!files) throw new Error('Empty telemetry scan');
  const sentry = hits.filter(hit => hit.key.includes('::sentry.'));
  if (sentry.length) {
    for (const hit of sentry) console.error(`  ${hit.file}:${hit.line} ${hit.key}`);
    throw new Error(`${sentry.length} Sentry references or dependencies`);
  }
  const { spans, events } = checkWorkerTelemetry();
  console.log(`check:telemetry passed: ${spans} required spans and ${events} lifecycle event names present, no Sentry.`);
  advisory(allowed, files);
} catch (error) {
  console.error(`check:telemetry failed: ${error.message}`);
  process.exitCode = 1;
}
