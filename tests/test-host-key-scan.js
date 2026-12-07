// getHostKeyFingerprint must reject, not crash the server, when ssh-keyscan
// cannot be started (not installed, e.g. Windows without OpenSSH client).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-scan-'));
process.env.SSH_LOG_FILE = path.join(scratch, 'log');
process.env.SSH_HISTORY_FILE = path.join(scratch, 'history');
process.env.PATH = scratch; // no ssh-keyscan anywhere on PATH
const { getHostKeyFingerprint } = await import('../src/ssh-key-manager.js');

try {
  await assert.rejects(getHostKeyFingerprint('127.0.0.1', 22), /ssh-keyscan|ENOENT/);
  console.log('✓ a missing ssh-keyscan rejects instead of crashing on an unhandled error event');
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
