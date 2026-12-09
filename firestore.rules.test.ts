import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Phase 0 Adversarial Rules Test Specification (Dirty Dozen)
 * Run against Firebase Emulator Suite (`@firebase/rules-unit-testing`) when emulator is configured,
 * and static invariant checks via `npm test`.
 */

export interface SecurityAssertionCase {
  id: number;
  name: string;
  actor: {
    uid: string | null;
    email?: string;
    email_verified?: boolean;
    sign_in_provider?: 'google.com' | 'password';
  };
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  path: string;
  payload?: Record<string, unknown>;
  expected: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_CASES: SecurityAssertionCase[] = [
  {
    id: 1,
    name: 'Admin email spoof with email_verified=false cannot read /admin/security',
    actor: {
      uid: 'spoof_uid',
      email: '3rapix@gmail.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'get',
    path: '/admin/security',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 2,
    name: 'Regular user cannot self-assign role=admin or status=approved on profile create',
    actor: {
      uid: 'user_attacker_1',
      email: 'attacker@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'create',
    path: '/users/user_attacker_1',
    payload: {
      uid: 'user_attacker_1',
      username: 'attacker',
      displayName: 'attacker',
      email: 'attacker@example.com',
      role: 'admin',
      status: 'approved',
      trustedDeviceCount: 1,
      trustedDeviceIds: ['dev1'],
      trustedDeviceLabels: ['Chrome'],
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 3,
    name: 'Regular user cannot self-modify trustedDeviceIds or status on profile update',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'update',
    path: '/users/user_alice',
    payload: {
      status: 'approved',
      trustedDeviceIds: ['evil_device'],
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 4,
    name: 'Regular user cannot read another user profile (PII isolation)',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'get',
    path: '/users/user_bob',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 5,
    name: 'Regular user cannot list /users collection',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'list',
    path: '/users',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 6,
    name: 'Shadow ghost field rejected on /users/{uid}/library/{mediaId}',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'create',
    path: '/users/user_alice/library/show_1',
    payload: {
      id: 'show_1',
      ownerId: 'user_alice',
      title: 'Dexter',
      mediaType: 'series',
      year: 2025,
      isPremiumBypass: true,
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 7,
    name: 'Orphaned season document without parent library doc rejected',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'create',
    path: '/users/user_alice/library/missing_parent/seasons/season_1',
    payload: {
      id: 'season_1',
      ownerId: 'user_alice',
      mediaId: 'missing_parent',
      seasonNumber: 1,
      title: 'Season 1',
      episodeCount: 0,
      subtitleStatus: 'Arabic',
      episodes: [],
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 8,
    name: 'Invalid document ID characters rejected by isValidId()',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'create',
    path: '/users/user_alice/library/bad$id!!',
    payload: { id: 'bad$id!!', ownerId: 'user_alice' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 9,
    name: 'Backdated client timestamp rejected on /activity_logs',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'create',
    path: '/activity_logs/log_spoof',
    payload: {
      id: 'log_spoof',
      uid: 'user_alice',
      username: 'alice',
      eventType: 'search_miss',
      summary: 'Test',
      createdAt: '2020-01-01T00:00:00Z',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 10,
    name: 'Regular user cannot list or read /activity_logs',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'list',
    path: '/activity_logs',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 11,
    name: 'Regular user cannot read or overwrite /admin/security',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'create',
    path: '/admin/security',
    payload: {
      id: 'security',
      pinHash: 'forged',
      pinSalt: 'forged',
      updatedBy: 'user_alice',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 12,
    name: 'Banned user blocked from creating or updating library media',
    actor: {
      uid: 'user_banned',
      email: 'banned@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'create',
    path: '/users/user_banned/library/show_2',
    payload: {
      id: 'show_2',
      ownerId: 'user_banned',
      title: 'Forbidden',
      mediaType: 'movie',
      year: 2025,
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 13,
    name: 'Regular user cannot read or list /pending_otps even for their own uid',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'list',
    path: '/pending_otps',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 14,
    name: 'Shadow ghost field or unbounded anchors rejected on /users/{uid}/subtitleAlignments/{alignmentId}',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'create',
    path: '/users/user_alice/subtitleAlignments/align_1',
    payload: {
      id: 'align_1',
      ownerId: 'user_alice',
      storageKey: 'nyxo_sub_align::m1::sub::src',
      mediaKey: 'm1',
      subHash: 'sub',
      sourceKey: 'src',
      offsetSec: 0,
      scale: 1,
      anchors: [],
      source: 'manual',
      confidence: 1,
      adminOverride: true,
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 15,
    name: 'Cross-user write or invalid doc ID rejected on /users/{uid}/subtitleAlignments/{alignmentId}',
    actor: {
      uid: 'user_alice',
      email: 'alice@example.com',
      email_verified: false,
      sign_in_provider: 'password',
    },
    operation: 'create',
    path: '/users/user_bob/subtitleAlignments/nyxo::bad::id',
    payload: {
      id: 'nyxo::bad::id',
      ownerId: 'user_bob',
    },
    expected: 'PERMISSION_DENIED',
  },
];

describe('Firestore security rules specification', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

  it('defines all Dirty Dozen adversarial denial cases', () => {
    expect(DIRTY_DOZEN_CASES.length).toBeGreaterThanOrEqual(12);
    for (const c of DIRTY_DOZEN_CASES) {
      expect(c.expected).toBe('PERMISSION_DENIED');
      expect(c.path.startsWith('/')).toBe(true);
    }
  });

  it('requires email_verified == true for isAdmin and allows unverified Firebase accounts in isVerifiedMember', () => {
    const adminMatch = rulesText.match(/function isAdmin\(\)\s*\{([\s\S]*?)\}/);
    expect(adminMatch).not.toBeNull();
    expect(adminMatch![1]).toContain('request.auth.token.email_verified == true');

    const memberMatch = rulesText.match(/function isVerifiedMember\(\)\s*\{([\s\S]*?)\}/);
    expect(memberMatch).not.toBeNull();
    expect(memberMatch![1]).toContain('request.auth != null');
    expect(memberMatch![1]).not.toContain('users\\\\.nyxo\\\\.local');
  });

  it('enforces default-deny catch-all and admin-only pending_otps / activity_logs reads', () => {
    expect(rulesText).toContain('allow read, write: if false;');
    expect(rulesText).toMatch(/match \/pending_otps\/\{otpId\}[\s\S]*?allow get:\s*if isValidId\(otpId\) && isAdmin\(\)/);
    expect(rulesText).toMatch(/match \/activity_logs\/\{logId\}[\s\S]*?allow list:\s*if isAdmin\(\)/);
  });

  it('allows admin-only deletion of non-admin users and their library subcollections while blocking self-delete', () => {
    expect(rulesText).toMatch(/match \/users\/\{userId\}[\s\S]*?allow delete:\s*if isValidId\(userId\)[\s\S]*?isAdmin\(\)[\s\S]*?userId != request\.auth\.uid[\s\S]*?existing\(\)\.role != 'admin'/);
    expect(rulesText).toMatch(/match \/library\/\{mediaId\}[\s\S]*?allow delete:\s*if isValidId\(userId\) && isValidId\(mediaId\) && \(isOwnerNotBanned\(userId\) \|\| isAdmin\(\)\)/);
    expect(rulesText).toMatch(/match \/seasons\/\{seasonId\}[\s\S]*?allow delete:\s*if isValidId\(userId\) && isValidId\(mediaId\) && isValidId\(seasonId\) && \(isOwnerNotBanned\(userId\) \|\| isAdmin\(\)\)/);
  });

  it('validates watchlist status, order bounds, and timestamp integrity on LibraryMedia', () => {
    expect(rulesText).toContain("data.watchStatus in ['unwatched', 'watching', 'completed']");
    expect(rulesText).toContain('data.order is int && data.order >= 0 && data.order <= 1000000');
    expect(rulesText).toContain("incoming().addedAt == existing().addedAt");
    expect(rulesText).toContain("incoming().finishedAt == null");
  });

  it('secures subtitleAlignments with owner bounds, scale/offset limits, and immutable keys', () => {
    expect(rulesText).toContain('function isValidSubtitleAlignment(data, userId, alignmentId)');
    expect(rulesText).toContain("data.source in ['auto', 'manual']");
    expect(rulesText).toContain('data.anchors is list && data.anchors.size() <= 64');
    expect(rulesText).toContain('match /subtitleAlignments/{alignmentId}');
  });
});

