import { readdirSync, readFileSync } from 'node:fs';
import { basename, resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const forbidden = {
  'backend Wasm': /aboiteau_backend|\bWebAssembly\b|\.wasm\b|application\/wasm|AGFzbQ|blood backend|(?:src\/blood|blood\/(?:backend|runtime))/i,
  'server secret configuration': /\b(?:DATABASE_URL|PGPASSWORD|AUTH_SECRET|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|SMTP_PASSWORD|RESEND_API_KEY|S3_SECRET_ACCESS_KEY)\b/,
  'server module': /(?:node:(?:fs|net|tls|child_process)|@chester-hill-solutions\/(?:auth-postgres|eventkit-postgres)|\.server\.[cm]?[jt]s)/,
  'credential material': /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bsk_(?:live|test)_[A-Za-z0-9]{16,}|\bAKIA[A-Z0-9]{16})/,
};
const wasmMagic = Buffer.from('\0asm');
export function bundleViolations(source) {
  if (Buffer.isBuffer(source) && source.includes(wasmMagic)) return ['backend Wasm'];
  const text = source.toString();
  return Object.entries(forbidden).filter(([, pattern]) => pattern.test(text)).map(([rule]) => rule);
}
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) return files(file);
    if (!entry.isFile()) throw new Error('Unexpected public asset: ' + file);
    return [file];
  });
}
export function checkClientBundle(root = process.cwd()) {
  const sources = files(resolve(root, 'public'));
  for (const entry of ['settings.js', 'onboarding.js', 'ui-kit.js', 'workspace.js']) {
    if (!sources.includes(resolve(root, 'public/assets', entry))) throw new Error(`Missing ${entry}; run bun run build:ui`);
  }
  const failures = sources.flatMap((file) => {
    const bytes = readFileSync(file);
    if (/\.wasm$|aboiteau_backend/i.test(basename(file))) return [file + ': backend Wasm'];
    return bundleViolations(bytes).map((rule) => `${file}: ${rule} (allowed 0)`);
  });
  if (failures.length) throw new Error(failures.join('\n'));
  return sources.length;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(`check:client-bundle passed: ${checkClientBundle()} assets. No Wasm, server imports or known credential markers.`); }
  catch (error) { console.error(`check:client-bundle failed: ${error.message}. Details: bun run check:client-bundle; move server work behind Worker API handlers.`); process.exitCode = 1; }
}
