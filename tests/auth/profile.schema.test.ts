import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { updateProfileSchema } from '../../src/modules/auth/dto/auth.schema.js';

describe('update profile request schema', () => {
  it('trims a valid name and accepts a nullable avatar URL', () => {
    assert.deepEqual(updateProfileSchema.parse({ fullName: '  Trần Thị B  ', avatarUrl: null }), {
      fullName: 'Trần Thị B',
      avatarUrl: null,
    });
  });

  it('accepts a single field while rejecting empty, unknown, and invalid fields', () => {
    assert.deepEqual(updateProfileSchema.parse({ avatarUrl: 'https://example.test/avatar.png' }), {
      avatarUrl: 'https://example.test/avatar.png',
    });
    assert.deepEqual(
      updateProfileSchema.parse({
        avatarUrl: '/api/v1/auth/avatars/123e4567-e89b-12d3-a456-426614174000',
      }),
      {
        avatarUrl: '/api/v1/auth/avatars/123e4567-e89b-12d3-a456-426614174000',
      },
    );
    assert.equal(updateProfileSchema.safeParse({ avatarUrl: '/etc/passwd' }).success, false);
    assert.equal(updateProfileSchema.safeParse({}).success, false);
    assert.equal(updateProfileSchema.safeParse({ fullName: ' ' }).success, false);
    assert.equal(
      updateProfileSchema.safeParse({ avatarUrl: 'javascript:alert(1)' }).success,
      false,
    );
    assert.equal(updateProfileSchema.safeParse({ email: 'new@example.test' }).success, false);
  });
});
