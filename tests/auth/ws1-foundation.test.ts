import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  encryptSecret,
  decryptSecret,
  validateEncryptionKeyring,
} from '../../src/shared/utils/crypto.util.js';
import {
  emitAiProposalUpdated,
  emitUserChange,
  registerRealtimeGateway,
} from '../../src/infrastructure/realtime/events.js';
import { GITHUB_OAUTH } from '../../src/modules/auth/utils/auth.constants.js';

describe('WS-1 Backend Foundations', () => {
  it('encrypts and decrypts GitHub tokens with versioned 5-part v1:<kid> AES-256-GCM envelope', () => {
    const prevKey = process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
    const prevKeys = process.env.OAUTH_TOKEN_ENCRYPTION_KEYS;
    const prevKid = process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID;
    try {
      delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
      process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID = 'k-primary';
      process.env.OAUTH_TOKEN_ENCRYPTION_KEYS =
        'k-primary=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const token = 'gho_test_secret_token_12345';
      const encrypted = encryptSecret(token);

      assert.notEqual(encrypted, token);
      const parts = encrypted.split(':');
      assert.equal(parts.length, 5);
      assert.equal(parts[0], 'v1');
      assert.equal(parts[1], 'k-primary');
      assert.equal(decryptSecret(encrypted), token);
    } finally {
      if (prevKey === undefined) delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
      else process.env.OAUTH_TOKEN_ENCRYPTION_KEY = prevKey;
      if (prevKeys === undefined) delete process.env.OAUTH_TOKEN_ENCRYPTION_KEYS;
      else process.env.OAUTH_TOKEN_ENCRYPTION_KEYS = prevKeys;
      if (prevKid === undefined) delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID;
      else process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID = prevKid;
    }
  });

  it('supports key rotation: decrypts old kid + legacy 3-part envelope while encrypting with new active kid', () => {
    const prevKey = process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
    const prevKeys = process.env.OAUTH_TOKEN_ENCRYPTION_KEYS;
    const prevKid = process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID;
    const k1Hex = '1111111111111111111111111111111111111111111111111111111111111111';
    const k2Hex = '2222222222222222222222222222222222222222222222222222222222222222';
    try {
      // 1. Encrypt under k1
      delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
      process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID = 'k1';
      process.env.OAUTH_TOKEN_ENCRYPTION_KEYS = `k1=${k1Hex}`;
      const oldCiphertext = encryptSecret('secret-from-k1');
      assert.ok(oldCiphertext.startsWith('v1:k1:'));

      // 2. Construct a legacy 3-part ciphertext encrypted with k1
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', Buffer.from(k1Hex, 'hex'), iv);
      const enc = Buffer.concat([cipher.update('legacy-3-part-secret', 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      const legacyPayload = `${iv.toString('base64url')}:${tag.toString('base64url')}:${enc.toString('base64url')}`;
      assert.equal(legacyPayload.split(':').length, 3);

      // 3. Rotate active kid to k2 while keeping k1 in keyring
      process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID = 'k2';
      process.env.OAUTH_TOKEN_ENCRYPTION_KEYS = `k1=${k1Hex},k2=${k2Hex}`;

      // Old v1:k1 and legacy 3-part still decrypt cleanly
      assert.equal(decryptSecret(oldCiphertext), 'secret-from-k1');
      assert.equal(decryptSecret(legacyPayload), 'legacy-3-part-secret');

      // New encryptions use active kid k2
      const newCiphertext = encryptSecret('secret-from-k2');
      assert.ok(newCiphertext.startsWith('v1:k2:'));
      assert.equal(decryptSecret(newCiphertext), 'secret-from-k2');

      // 4. Fail-fast when explicit KEY_ID is missing from keyring (both with and without OAUTH_TOKEN_ENCRYPTION_KEYS)
      process.env.OAUTH_TOKEN_ENCRYPTION_KEY = k1Hex;
      process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID = 'k-missing';
      assert.throws(
        () => validateEncryptionKeyring(),
        /was not found in OAUTH_TOKEN_ENCRYPTION_KEYS/,
      );
      delete process.env.OAUTH_TOKEN_ENCRYPTION_KEYS;
      assert.throws(
        () => validateEncryptionKeyring(),
        /was not found in OAUTH_TOKEN_ENCRYPTION_KEYS/,
      );

      // 5. Reject invalid kid containing ':'
      process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID = 'bad:kid';
      assert.throws(() => validateEncryptionKeyring(), /Invalid encryption key id/);

      // 6. Sanitize malformed JSON errors without leaking secrets
      process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID = 'k1';
      process.env.OAUTH_TOKEN_ENCRYPTION_KEYS = '{"k1":"super_secret_leaked_in_json"';
      assert.throws(
        () => validateEncryptionKeyring(),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('Malformed JSON') &&
          !err.message.includes('super_secret_leaked_in_json'),
      );
    } finally {
      if (prevKey === undefined) delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
      else process.env.OAUTH_TOKEN_ENCRYPTION_KEY = prevKey;
      if (prevKeys === undefined) delete process.env.OAUTH_TOKEN_ENCRYPTION_KEYS;
      else process.env.OAUTH_TOKEN_ENCRYPTION_KEYS = prevKeys;
      if (prevKid === undefined) delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID;
      else process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID = prevKid;
    }
  });

  it('defines incremental scopes for GitHub login vs connect_repo', () => {
    assert.deepEqual([...GITHUB_OAUTH.loginScopes], ['read:user', 'user:email']);
    assert.deepEqual([...GITHUB_OAUTH.connectRepoScopes], ['repo', 'admin:repo_hook']);
  });

  it('dispatches notifications and ai:proposal:updated via unified realtime gateway', () => {
    const userEvents: Array<{ userId: string; change: string }> = [];
    const proposalEvents: Array<{ userId: string; proposalId: string; status: string }> = [];

    const unregister = registerRealtimeGateway({
      emitBoardChange: async () => {},
      emitWorkspaceChange: async () => {},
      emitUserChange: (userId, change) => {
        userEvents.push({ userId, change });
      },
      emitAiProposalUpdated: (userId, data) => {
        proposalEvents.push({ userId, proposalId: data.proposalId, status: data.status });
      },
      disconnectSession: async () => {},
      disconnectUser: async () => {},
      disconnectBoard: async () => {},
      disconnectWorkspace: async () => {},
    });

    try {
      emitUserChange('user-123', 'notifications');
      emitAiProposalUpdated('user-123', {
        proposalId: 'prop-1',
        boardId: 'board-1',
        status: 'PENDING',
      });

      assert.deepEqual(userEvents, [{ userId: 'user-123', change: 'notifications' }]);
      assert.deepEqual(proposalEvents, [
        { userId: 'user-123', proposalId: 'prop-1', status: 'PENDING' },
      ]);
    } finally {
      unregister();
    }
  });
});

// Keep createHash referenced only if needed
void createHash;
