import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { WebSocket } from 'ws';
import { encryptSecret, decryptSecret } from '../../src/shared/utils/crypto.util.js';
import { connectionRegistry } from '../../src/infrastructure/websocket/connection.registry.js';
import { sendToUser } from '../../src/infrastructure/websocket/broadcaster.service.js';
import { REALTIME_EVENTS } from '../../src/infrastructure/websocket/websocket.types.js';
import { GITHUB_OAUTH } from '../../src/modules/auth/utils/auth.constants.js';

describe('WS-1 Backend Foundations', () => {
  it('encrypts and decrypts GitHub tokens with AES-256-GCM', () => {
    process.env.OAUTH_TOKEN_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const token = 'gho_test_secret_token_12345';
    const encrypted = encryptSecret(token);

    assert.notEqual(encrypted, token);
    assert.equal(encrypted.split(':').length, 3);
    assert.equal(decryptSecret(encrypted), token);
  });

  it('defines incremental scopes for GitHub login vs connect_repo', () => {
    assert.deepEqual([...GITHUB_OAUTH.loginScopes], ['read:user', 'user:email']);
    assert.deepEqual([...GITHUB_OAUTH.connectRepoScopes], ['repo', 'admin:repo_hook']);
  });

  it('dispatches NOTIFICATION_CREATED and AI_PROPOSAL_UPDATED via sendToUser', async () => {
    const sentPayloads: string[] = [];
    const fakeSocket = {
      readyState: 1,
      send(payload: string, cb?: (err?: Error) => void) {
        sentPayloads.push(payload);
        cb?.();
      },
    } as unknown as WebSocket;

    connectionRegistry.register(fakeSocket, {
      socketId: 'sock-1',
      userId: 'user-123',
      refreshTokenId: 'rt-1',
      tokenExpiresAt: Date.now() + 60_000,
    });

    try {
      sendToUser({
        userId: 'user-123',
        event: REALTIME_EVENTS.NOTIFICATION_CREATED,
        data: { change: 'notifications' },
      });
      sendToUser({
        userId: 'user-123',
        event: REALTIME_EVENTS.AI_PROPOSAL_UPDATED,
        data: { proposalId: 'prop-1', boardId: 'board-1', status: 'PENDING' },
      });

      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.equal(sentPayloads.length, 2);
      const first = JSON.parse(sentPayloads[0]);
      const second = JSON.parse(sentPayloads[1]);

      assert.equal(first.event, 'NOTIFICATION_CREATED');
      assert.equal(first.userId, 'user-123');
      assert.equal(second.event, 'AI_PROPOSAL_UPDATED');
      assert.equal(second.data.proposalId, 'prop-1');
    } finally {
      connectionRegistry.unregister(fakeSocket);
    }
  });
});
