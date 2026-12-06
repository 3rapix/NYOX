# NYXO Firestore Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **Strict Ownership & Default Deny**: No document across `/users`, `/users/{userId}/library`, `/users/{userId}/library/{mediaId}/seasons`, `/admin`, or `/activity_logs` may ever be read or written without explicit authentication and authorization.
2. **Verified Admin Boundary**: Administrative privileges (`isAdmin()`) require BOTH `request.auth.token.email_verified == true` AND `request.auth.token.email == '3rapix@gmail.com'`. Unverified tokens or any other email must NEVER pass admin checks.
3. **Zero Self-Elevation on Signup**: Newly registered regular users creating `/users/{userId}` MUST strictly initialize `role == 'user'`, `status == 'pending'`, `trustedDeviceCount == 0`, and empty `trustedDeviceIds`/`trustedDeviceLabels`. They can NEVER set `role: 'admin'`, `status: 'approved'`, or pre-approve a device.
4. **Tiered Profile Updates & Ban Lockout**: Regular users may only update non-privilege fields (`displayName`, `photoURL`, `lastDeviceId`, `lastDeviceLabel`, `currentWatchingTitle`, `currentWatchingMeta`, `currentWatchingAt`, `updatedAt`) and are blocked from updating once `status == 'banned'`. Only `isAdmin()` may modify `status`, `trustedDeviceIds`, `trustedDeviceLabels`, or `trustedDeviceCount`.
5. **PII & Telemetry Isolation**: Regular users cannot `get` or `list` another user's `/users/{userId}` document or library, and `/activity_logs` is write-only for regular users (read/list/delete strictly limited to `isAdmin()`).
6. **Admin Secret Vault Isolation**: `/admin/{docId}` (storing `scrypt` PIN hash and salt) is completely inaccessible (`read: false, write: false`) to non-admin users.
7. **Atomic Relational Sync (`existsAfter` / Master Gate)**: Season documents under `/users/{userId}/library/{mediaId}/seasons/{seasonId}` require atomic parent existence (`existsAfter` on create, `exists` on get) and matching `ownerId`/`mediaId`, preventing orphaned subcollections or cross-tenant ID poisoning.
8. **Temporal Integrity & Bounded Schema**: All `createdAt` and `updatedAt` fields must equal `request.time`; `createdAt`, `uid`, `ownerId`, and `mediaId` are immutable after creation; all strings and arrays carry explicit max lengths to prevent Denial-of-Wallet resource exhaustion.

## 2. The "Dirty Dozen" Adversarial Payloads (Must Return `PERMISSION_DENIED`)
1. **Admin Email Spoof (Unverified Email)**: Authenticated user with `email: '3rapix@gmail.com'` and `email_verified: false` tries `get` on `/admin/security` -> **DENIED**.
2. **Self-Admin Elevation on Create**: New user writes `/users/{uid}` with `{ uid, role: 'admin', status: 'approved', ... }` -> **DENIED**.
3. **Self-Device Approval on Update**: Existing regular user updates `/users/{uid}` changing `trustedDeviceIds: ['attacker-device']` and `status: 'approved'` -> **DENIED**.
4. **Cross-User Profile Read (PII Leak)**: Regular user `user_A` reads `/users/user_B` -> **DENIED**.
5. **Users Collection Scraping**: Regular user runs `list` on `/users` -> **DENIED**.
6. **Shadow Ghost Field Injection**: User creates `/users/{uid}/library/item1` with valid fields plus ghost field `isPremium: true` -> **DENIED**.
7. **Orphaned Season Poisoning**: User creates `/users/{uid}/library/nonexistent_show/seasons/season_1` without parent library document in the same batch -> **DENIED**.
8. **ID Poisoning / Path Overflow**: User writes `/users/{uid}/library/bad$id_with_slashes` or 300-char doc ID -> **DENIED**.
9. **Spoofed Client Timestamp**: User creates `/activity_logs/log1` with `createdAt: Timestamp(2020-01-01)` instead of `request.time` -> **DENIED**.
10. **Activity Log Snooping**: Regular user tries `list` or `get` on `/activity_logs` to see if they are monitored -> **DENIED**.
11. **Admin Secret Vault Tampering**: Regular user tries to read or overwrite `/admin/security` with a custom `pinHash` -> **DENIED**.
12. **Banned User Mutation**: User whose `/users/{uid}.status == 'banned'` tries to create or update a media item in `/users/{uid}/library/{mediaId}` -> **DENIED**.
13. **Pending OTP Exfiltration**: Regular user tries to `get` or `list` `/pending_otps` to read their own or someone else's 6-digit OTP -> **DENIED**.

