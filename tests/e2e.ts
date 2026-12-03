import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import {
  deriveKeyringFromMnemonic,
  derivePrivateKey,
  generateMnemonic15Words,
  exportPrivateKeyBase64,
  exportPublicKeyBase64,
  encryptSubmission,
} from 'lockform';

// 1. A real Lockform keyring: legacy X25519 + post-quantum X-Wing.
const mnemonic = generateMnemonic15Words();
const keyring = await deriveKeyringFromMnemonic(mnemonic);
const derivedKeyB64 = derivePrivateKey(mnemonic);
const legacyKeyB64 = exportPrivateKeyBase64(keyring.x25519.privateKey);
const x25519PublicKeyB64 = exportPublicKeyBase64(keyring.x25519.publicKey);
const xwingPublicKeyB64 = exportPublicKeyBase64(keyring.xwing.publicKey);

process.env.LOCKFORM_PRIVATE_KEYS = derivedKeyB64;
process.env.WEBHOOK_SECRET = 'e2e-webhook-secret';
process.env.ADMIN_PASSWORD = 'super-secret-password';
process.env.DB_PATH = ':memory:';

const { loadEnv } = await import('../src/env.js');
const { Store } = await import('../src/store.js');
const { AdminAuth } = await import('../src/auth.js');
const { createApp } = await import('../src/app.js');

const env = loadEnv();
const store = new Store(env.dbPath, env.adminPassword);
const auth = new AdminAuth(env.adminPassword);
const app = createApp({ env, store, auth });

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(cond ? `  ok   ${name}` : `  FAIL ${name} ${JSON.stringify(extra ?? '')}`);
  if (!cond) failures++;
};

// 2. Capture server standing in for the user's Slack incoming webhook.
let captured: any = null;
const capture = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    captured = JSON.parse(body);
    res.writeHead(200).end('ok');
  });
});
await new Promise<void>((r) => capture.listen(0, r));
const capturePort = (capture.address() as any).port;
const captureUrl = `http://127.0.0.1:${capturePort}/hook`;

// 3. Configure the slack connector to post to our capture server.
store.setConnector('form-e2e', 'slack', { webhook_url: captureUrl }, true);

// 4. Encrypt submissions exactly as Lockform's client does, for both key types.
const formId = 'form-e2e';
const { tryDecrypt } = await import('../src/decrypt.js');

async function buildPayload(publicKeyB64: string, name: string) {
  const timestamp = Date.now();
  const enc = await encryptSubmission({ 'field-1': name, 'field-2': 'alice@example.com' }, publicKeyB64, { formId, timestamp });
  return {
    event_type: 'insert',
    submission_id: `sub-${name}`,
    form_id: formId,
    ciphertext: enc.ciphertext,
    iv: enc.iv,
    salt: enc.salt,
    ephemeral_public_key: enc.ephemeralPublicKey,
    auth_tag: '',
    algorithm: enc.algorithm,
    nonce: enc.nonce,
    encryption_timestamp: enc.timestamp,
    timestamp: new Date(timestamp).toISOString(),
    field_mapping: { 'field-1': 'name', 'field-2': 'email' },
  };
}

const post = (rawBody: string, signature: string) =>
  app.fetch(
    new Request('http://relay.test/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature-SHA256': signature },
      body: rawBody,
    })
  );
const sign = (rawBody: string) => createHmac('sha256', env.webhookSecret).update(rawBody).digest('hex');

// 5. Bad signature rejected.
{
  const rawBody = JSON.stringify(await buildPayload(xwingPublicKeyB64, 'Mallory'));
  const r = await post(rawBody, 'deadbeef');
  check('bad signature -> 401', r.status === 401);
}

// 6. Valid signature -> decrypt -> slack, for legacy and post-quantum submissions.
for (const [label, publicKeyB64, name, algorithm] of [
  ['X25519', x25519PublicKeyB64, 'Alice', 'X25519+AES-256-GCM'],
  ['X-Wing', xwingPublicKeyB64, 'Bob', 'X-Wing+AES-256-GCM'],
] as const) {
  captured = null;
  const payload = await buildPayload(publicKeyB64, name);
  check(`${label}: payload uses ${algorithm}`, payload.algorithm === algorithm, payload.algorithm);
  const rawBody = JSON.stringify(payload);
  const r = await post(rawBody, sign(rawBody));
  const b = await r.json();
  const text = typeof captured?.text === 'string' ? captured.text : '';
  check(`${label}: valid webhook -> 200 processed 1`, r.status === 200 && b.processed === 1, b);
  check(`${label}: slack received decrypted name`, text.includes(name), text);
  check(`${label}: slack received decrypted email`, text.includes('alice@example.com'), text);
  check(`${label}: form_id propagated`, text.includes(formId), text);
}

// 7. A legacy 32-byte key still opens X25519 data but explains how to fix X-Wing failures.
{
  const legacy = await tryDecrypt(await buildPayload(x25519PublicKeyB64, 'Carol'), [legacyKeyB64]);
  check('legacy key decrypts X25519 submission', legacy.mappedData.name === 'Carol', legacy.mappedData);
  let message = '';
  try {
    await tryDecrypt(await buildPayload(xwingPublicKeyB64, 'Dave'), [legacyKeyB64]);
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  check('legacy key on X-Wing submission -> actionable error', message.includes('lockform-derive-key'), message);
  const mixed = await tryDecrypt(await buildPayload(xwingPublicKeyB64, 'Erin'), [legacyKeyB64, derivedKeyB64]);
  check('rotation list with legacy + new key decrypts X-Wing', mixed.mappedData.name === 'Erin', mixed.mappedData);
}

capture.close();
console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
