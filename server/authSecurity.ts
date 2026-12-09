import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import type { NextFunction, Request, Response } from 'express';
import firebaseConfig from '../firebase-applet-config.json' with { type: 'json' };

export const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '3rapix@gmail.com').trim();
export const OTP_TTL_MS = 90_000;
const MAX_OTP_ATTEMPTS = 3;
const DEVICE_COOKIE_NAME = 'nyxo_device_cert';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h sliding API bearer lifetime
const DEVICE_CERT_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180d trusted browser binding

const IS_SERVERLESS_RUNTIME = Boolean(
  process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NETLIFY
);
const VAULT_FILE = IS_SERVERLESS_RUNTIME
  ? path.join(os.tmpdir(), '.nyxo-security.json')
  : path.resolve(process.cwd(), '.nyxo-security.json');

export type UserStatus = 'pending' | 'approved' | 'banned';

export interface TrustedDeviceRecord {
  deviceId: string;
  label: string;
  approvedAt: number;
  lastSeenAt: number;
}

export interface ServerUserRecord {
  uid: string;
  username: string;
  role: 'user' | 'admin';
  status: UserStatus;
  trustEpoch: number;
  deviceEpochs?: Record<string, number>;
  revokedDevices?: Record<string, number>;
  trustedDevices: TrustedDeviceRecord[];
  lastDeviceId?: string;
  lastDeviceLabel?: string;
  lastSeenAt?: number;
  currentWatchingTitle?: string;
  currentWatchingMeta?: string;
  currentWatchingAt?: number;
}

export interface ServerActivityEvent {
  id: string;
  uid: string;
  username: string;
  eventType:
    | 'signup_otp'
    | 'new_device_attempt'
    | 'otp_verified'
    | 'otp_failed'
    | 'otp_burned'
    | 'admin_pin_fail'
    | 'user_banned'
    | 'user_unbanned'
    | 'user_approved'
    | 'user_deleted'
    | 'device_revoked'
    | 'rate_limited'
    | 'injection_blocked'
    | 'search_miss'
    | 'source_error'
    | 'watching';
  summary: string;
  detail?: string;
  deviceId?: string;
  deviceLabel?: string;
  ip?: string;
  createdAt: number;
}

export interface OtpChallenge {
  jti: string;
  challengeId: string;
  uid: string;
  username: string;
  requestType: 'signup' | 'new_device';
  deviceId: string;
  deviceLabel: string;
  ip: string;
  code: string;
  attemptsLeft: number;
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
}

interface SignedOtpChallengePayload {
  v: 1;
  jti: string;
  uid: string;
  username: string;
  requestType: 'signup' | 'new_device';
  deviceId: string;
  deviceLabel: string;
  ip: string;
  exp: number;
  codeHash: string;
}

interface SecurityVault {
  sessionSecret: string;
  adminPinHash?: string;
  adminPinSalt?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  users: Record<string, ServerUserRecord>;
  deletedUids?: Record<string, number>;
  activity: ServerActivityEvent[];
}

export interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  signInProvider: string;
  name?: string;
}

export interface AuthenticatedContext {
  uid: string;
  username: string;
  role: 'user' | 'admin';
  deviceId: string;
}

const activeOtpChallenges = new Map<string, OtpChallenge>();
const burnedOtpJtis = new Map<string, number>();

function getRequiredEnvSessionSecret(): string {
  const envSecret = (process.env.SESSION_SECRET || '').trim();
  if (!envSecret) {
    if (IS_SERVERLESS_RUNTIME) {
      throw new Error(
        'FATAL: SESSION_SECRET environment variable is required in serverless runtime.'
      );
    }
    console.warn(
      '[NYXO Security] SESSION_SECRET is not set. Using persisted/generated secret for this instance.'
    );
  }
  return envSecret;
}

function getEnvAdminPin(): string {
  return (process.env.ADMIN_PIN || '').trim();
}

function loadVault(): SecurityVault {
  const envSecret = getRequiredEnvSessionSecret();
  try {
    if (fs.existsSync(VAULT_FILE)) {
      const raw = fs.readFileSync(VAULT_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SecurityVault>;
      const deletedUids: Record<string, number> = {};
      if (parsed.deletedUids && typeof parsed.deletedUids === 'object') {
        for (const [k, v] of Object.entries(parsed.deletedUids)) {
          if (typeof k === 'string' && typeof v === 'number' && Number.isFinite(v)) {
            deletedUids[k] = v;
          }
        }
      }
      return {
        sessionSecret: envSecret || parsed.sessionSecret || crypto.randomBytes(32).toString('hex'),
        adminPinHash: typeof parsed.adminPinHash === 'string' ? parsed.adminPinHash : undefined,
        adminPinSalt: typeof parsed.adminPinSalt === 'string' ? parsed.adminPinSalt : undefined,
        telegramBotToken: typeof parsed.telegramBotToken === 'string' ? parsed.telegramBotToken : undefined,
        telegramChatId: typeof parsed.telegramChatId === 'string' ? parsed.telegramChatId : undefined,
        users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
        deletedUids,
        activity: Array.isArray(parsed.activity) ? parsed.activity.slice(0, 250) : [],
      };
    }
  } catch {
    // recreate clean vault if corrupted
  }
  const created: SecurityVault = {
    sessionSecret: envSecret || crypto.randomBytes(32).toString('hex'),
    users: {},
    deletedUids: {},
    activity: [],
  };
  saveVault(created);
  return created;
}

let vaultWriteTimer: NodeJS.Timeout | null = null;
let vaultWriteInFlight: Promise<void> | null = null;
let vaultDirty = false;
const activityDedupMap = new Map<string, number>();

async function writeVaultAtomicAsync(snapshotJson: string): Promise<void> {
  try {
    const tmp = `${VAULT_FILE}.tmp.${process.pid}`;
    await fs.promises.writeFile(tmp, snapshotJson, { mode: 0o600 });
    await fs.promises.rename(tmp, VAULT_FILE);
  } catch (err) {
    if (!IS_SERVERLESS_RUNTIME) throw err;
  }
}

function flushVaultSync(nextVault: SecurityVault): void {
  try {
    const tmp = `${VAULT_FILE}.tmp.${process.pid}`;
    const serialized = JSON.stringify(
      {
        ...nextVault,
        activity: nextVault.activity.slice(0, 250),
      },
      null,
      2
    );
    fs.writeFileSync(tmp, serialized, { mode: 0o600 });
    fs.renameSync(tmp, VAULT_FILE);
  } catch (err) {
    if (!IS_SERVERLESS_RUNTIME) {
      console.error('Failed to persist security vault:', err);
    }
  }
}

function drainVaultWrites(nextVault: SecurityVault): void {
  if (vaultWriteInFlight || !vaultDirty) return;
  vaultDirty = false;
  const serialized = JSON.stringify(
    {
      ...nextVault,
      activity: nextVault.activity.slice(0, 250),
    },
    null,
    2
  );
  vaultWriteInFlight = writeVaultAtomicAsync(serialized)
    .catch((err) => {
      if (!IS_SERVERLESS_RUNTIME) {
        console.error('Failed to persist security vault:', err);
      }
    })
    .finally(() => {
      vaultWriteInFlight = null;
      if (vaultDirty) {
        drainVaultWrites(nextVault);
      }
    });
}

function saveVault(nextVault: SecurityVault, immediate = false): void {
  if (immediate) {
    if (vaultWriteTimer) {
      clearTimeout(vaultWriteTimer);
      vaultWriteTimer = null;
    }
    vaultDirty = true;
    drainVaultWrites(nextVault);
    return;
  }
  vaultDirty = true;
  if (vaultWriteTimer) return;
  vaultWriteTimer = setTimeout(() => {
    vaultWriteTimer = null;
    drainVaultWrites(nextVault);
  }, 200);
  vaultWriteTimer.unref();
}

const vault: SecurityVault = loadVault();

process.once('SIGTERM', () => {
  if (vaultDirty) flushVaultSync(vault);
});
process.once('SIGINT', () => {
  if (vaultDirty) flushVaultSync(vault);
});

function getSigningKey(): string {
  const envSecret = (process.env.SESSION_SECRET || '').trim();
  if (!envSecret && IS_SERVERLESS_RUNTIME) {
    throw new Error('SESSION_SECRET environment variable is required');
  }
  return envSecret || vault.sessionSecret;
}

export function getClientIp(req: Request): string {
  // Rely on Express trust-proxy computed req.ip rather than raw spoofable X-Forwarded-For
  const rawIp = (req.ip || req.socket?.remoteAddress || 'unknown').trim();
  return rawIp.replace(/^::ffff:/i, '').slice(0, 64) || 'unknown';
}

export function pushServerActivity(
  event: Omit<ServerActivityEvent, 'id' | 'createdAt'>
): void {
  if (event.eventType === 'rate_limited' || event.eventType === 'injection_blocked') {
    const dedupKey = `${event.eventType}:${event.ip || 'unknown'}`;
    const now = Date.now();
    const lastLogged = activityDedupMap.get(dedupKey) || 0;
    if (now - lastLogged < 15_000) {
      return;
    }
    if (activityDedupMap.size > 500) {
      for (const [k, ts] of activityDedupMap.entries()) {
        if (now - ts > 60_000) activityDedupMap.delete(k);
      }
    }
    activityDedupMap.set(dedupKey, now);
  }
  const entry: ServerActivityEvent = {
    id: `srv_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    createdAt: Date.now(),
    ...event,
  };
  vault.activity.unshift(entry);
  if (vault.activity.length > 250) {
    vault.activity.length = 250;
  }
  saveVault(vault);
}

// ---------- Security Headers, Injection Sanitizer & Sliding-Window DoS Rate Limiting ----------

export function securityHeadersMiddleware(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.removeHeader('X-Powered-By');
  next();
}

const SQLI_PATTERN =
  /(?:\b(?:union\s+select|select\s+.*\s+from|insert\s+into|drop\s+table|delete\s+from|update\s+\w+\s+set|alter\s+table|exec(?:\s|\()+xp_)\b|--\s*$|;\s*(?:drop|delete|insert|update|select)\b|'\s*or\s*'?\d+'?\s*=\s*'?\d+)/i;

function inspectValueSafety(val: unknown, depth = 0): { ok: boolean; reason?: string } {
  if (depth > 6) return { ok: false, reason: 'Payload nesting limit exceeded' };
  if (val === null || val === undefined) return { ok: true };
  if (typeof val === 'number' || typeof val === 'boolean') return { ok: true };
  if (typeof val === 'string') {
    if (val.includes('\u0000')) return { ok: false, reason: 'Null byte rejected' };
    if (val.length > 8000) return { ok: false, reason: 'String field exceeds maximum size' };
    return { ok: true };
  }
  if (Array.isArray(val)) {
    if (val.length > 200) return { ok: false, reason: 'Array length limit exceeded' };
    for (const item of val) {
      const check = inspectValueSafety(item, depth + 1);
      if (!check.ok) return check;
    }
    return { ok: true };
  }
  if (typeof val === 'object') {
    const keys = Object.getOwnPropertyNames(val as object);
    if (keys.length > 80) return { ok: false, reason: 'Object key count exceeded' };
    for (const k of keys) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k.startsWith('$')) {
        return { ok: false, reason: `Disallowed operator key: ${k}` };
      }
      const check = inspectValueSafety((val as Record<string, unknown>)[k], depth + 1);
      if (!check.ok) return check;
    }
    return { ok: true };
  }
  return { ok: false, reason: 'Unsupported payload type' };
}

export function isSuspiciousAuthInput(raw: string): boolean {
  if (!raw) return false;
  if (SQLI_PATTERN.test(raw)) return true;
  if (/[<>`$\\]|\{\{|\}\}/.test(raw)) return true;
  return false;
}

export function sanitizePayloadMiddleware(req: Request, res: Response, next: NextFunction): void {
  const bodyCheck = inspectValueSafety(req.body);
  if (!bodyCheck.ok) {
    pushServerActivity({
      uid: 'anonymous',
      username: 'scanner',
      eventType: 'injection_blocked',
      summary: `Blocked suspicious API payload (${req.path})`,
      detail: bodyCheck.reason,
      ip: getClientIp(req),
    });
    res.status(400).json({ error: 'تم رفض الطلب لعدم صلاحية البيانات المرسلة.' });
    return;
  }
  const queryCheck = inspectValueSafety(req.query);
  if (!queryCheck.ok) {
    pushServerActivity({
      uid: 'anonymous',
      username: 'scanner',
      eventType: 'injection_blocked',
      summary: `Blocked suspicious query parameters (${req.path})`,
      detail: queryCheck.reason,
      ip: getClientIp(req),
    });
    res.status(400).json({ error: 'تم رفض الطلب لعدم صلاحية المعاملات.' });
    return;
  }
  next();
}

interface RateBucket {
  timestamps: number[];
  blockedUntil?: number;
}

const rateStores = new Map<string, Map<string, RateBucket>>();

export function createRateLimiter(opts: {
  name: string;
  windowMs: number;
  maxRequests: number;
  blockDurationMs?: number;
  keyFn?: (req: Request) => string;
  keysFn?: (req: Request) => string[];
}) {
  let store = rateStores.get(opts.name);
  if (!store) {
    store = new Map<string, RateBucket>();
    rateStores.set(opts.name, store);
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = getClientIp(req);
    const keys = Array.from(
      new Set(
        (opts.keysFn ? opts.keysFn(req) : opts.keyFn ? [opts.keyFn(req)] : [ip]).filter(Boolean)
      )
    );
    const now = Date.now();
    const cutoff = now - opts.windowMs;

    const buckets: Array<{ key: string; bucket: RateBucket }> = [];
    for (const k of keys) {
      let bucket = store!.get(k);
      if (!bucket) {
        bucket = { timestamps: [] };
        store!.set(k, bucket);
      }
      if (bucket.blockedUntil && bucket.blockedUntil > now) {
        const retrySec = Math.max(1, Math.ceil((bucket.blockedUntil - now) / 1000));
        res.setHeader('Retry-After', String(retrySec));
        res.status(429).json({
          error: `طلبات كثيرة جداً. يرجى الانتظار ${retrySec} ثانية قبل المحاولة مرة أخرى.`,
        });
        return;
      }
      bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
      if (bucket.timestamps.length >= opts.maxRequests) {
        if (opts.blockDurationMs) {
          bucket.blockedUntil = now + opts.blockDurationMs;
        }
        pushServerActivity({
          uid: 'anonymous',
          username: 'rate_guard',
          eventType: 'rate_limited',
          summary: `Rate limit triggered on ${opts.name}`,
          detail: `Key ${k} (IP ${ip}) exceeded ${opts.maxRequests} req/${Math.round(opts.windowMs / 1000)}s`,
          ip,
        });
        const retrySec = Math.max(5, Math.ceil((opts.blockDurationMs || opts.windowMs) / 1000));
        res.setHeader('Retry-After', String(retrySec));
        res.status(429).json({
          error: `تم حظر الطلبات مؤقتاً لحماية الموقع. حاول بعد ${retrySec} ثانية.`,
        });
        return;
      }
      buckets.push({ key: k, bucket });
    }

    for (const { bucket } of buckets) {
      bucket.timestamps.push(now);
    }

    if (store!.size > 4000) {
      for (const [k, b] of store!.entries()) {
        if ((b.blockedUntil || 0) < now && (b.timestamps[b.timestamps.length - 1] || 0) < cutoff) {
          store!.delete(k);
        }
      }
    }
    next();
  };
}

// Periodically purge expired rate buckets & OTPs
setInterval(() => {
  const now = Date.now();
  for (const [id, ch] of activeOtpChallenges.entries()) {
    if (now > ch.expiresAt + 300_000) {
      activeOtpChallenges.delete(id);
    }
  }
  for (const [jti, exp] of burnedOtpJtis.entries()) {
    if (now > exp) {
      burnedOtpJtis.delete(jti);
    }
  }
}, 60_000).unref();

// ---------- CSRF / Origin Check for Mutating API Requests ----------

export function verifyCsrfMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  const requestedWith = String(req.headers['x-requested-with'] || '');
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (requestedWith === 'NYXO' || contentType.includes('application/json')) {
    // Ensure if Origin header is present, it matches Host when no X-Requested-With header is present
    const origin = req.headers.origin;
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    if (origin && host) {
      try {
        const originHost = new URL(String(origin)).host;
        const targetHost = String(host).split(',')[0].trim();
        if (originHost === targetHost || requestedWith === 'NYXO') {
          next();
          return;
        }
      } catch {
        // fall through
      }
    } else {
      next();
      return;
    }
  }
  res.status(403).json({ error: 'طلب غير مصرح به.' });
}

// ---------- Firebase ID Token RS256 Signature Verification (No Admin SDK needed) ----------

interface CachedCerts {
  certs: Record<string, string>;
  expiresAt: number;
}

let certCache: CachedCerts | null = null;

async function getGooglePublicCerts(): Promise<Record<string, string>> {
  if (certCache && certCache.expiresAt > Date.now()) {
    return certCache.certs;
  }
  const res = await fetch(
    'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
    { signal: AbortSignal.timeout(8000) }
  );
  if (!res.ok) {
    throw new Error('Failed to fetch Firebase public certificates');
  }
  const certs = (await res.json()) as Record<string, string>;
  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const ttlSec = maxAgeMatch ? Math.max(300, Number(maxAgeMatch[1])) : 3600;
  certCache = {
    certs,
    expiresAt: Date.now() + ttlSec * 1000,
  };
  return certs;
}

function decodeBase64Url(str: string): Buffer {
  const norm = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
  return Buffer.from(norm + pad, 'base64');
}

export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseUser | null> {
  if (!idToken || typeof idToken !== 'string' || idToken.length > 8192) return null;
  const parts = idToken.trim().split('.');
  if (parts.length !== 3) return null;

  try {
    const header = JSON.parse(decodeBase64Url(parts[0]).toString('utf8')) as {
      alg?: string;
      kid?: string;
    };
    if (header.alg !== 'RS256' || !header.kid) return null;

    const payload = JSON.parse(decodeBase64Url(parts[1]).toString('utf8')) as {
      aud?: string;
      iss?: string;
      sub?: string;
      exp?: number;
      iat?: number;
      email?: string;
      email_verified?: boolean;
      name?: string;
      firebase?: { sign_in_provider?: string };
    };

    const projectId = firebaseConfig.projectId;
    if (payload.aud !== projectId) return null;
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
    if (!payload.sub || !/^[a-zA-Z0-9_-]{1,128}$/.test(payload.sub)) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec - 30) return null;
    if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) return null;

    const certs = await getGooglePublicCerts();
    const certPem = certs[header.kid];
    if (!certPem) return null;

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();

    const sig = decodeBase64Url(parts[2]);
    if (!verifier.verify(certPem, sig)) return null;

    return {
      uid: payload.sub,
      email: String(payload.email || ''),
      emailVerified: Boolean(payload.email_verified),
      signInProvider: String(payload.firebase?.sign_in_provider || ''),
      name: typeof payload.name === 'string' ? payload.name : undefined,
    };
  } catch {
    return null;
  }
}

export function isVerifiedAdminIdentity(user: VerifiedFirebaseUser | null): boolean {
  return Boolean(
    user &&
      user.emailVerified === true &&
      user.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()
  );
}

// ---------- HMAC Signed Cookies & In-Memory Session Bearer Tokens ----------

interface DeviceCertPayload {
  uid: string;
  deviceId: string;
  role: 'user' | 'admin';
  epoch: number;
  approved?: boolean;
  exp: number;
}

interface SessionTokenPayload {
  uid: string;
  username: string;
  role: 'user' | 'admin';
  deviceId: string;
  epoch: number;
  exp: number;
}

function signHmacPayload(obj: unknown): string {
  const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSigningKey()).update(b64).digest('base64url');
  return `${b64}.${sig}`;
}

function verifyHmacPayload<T>(token: string): T | null {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const b64 = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!b64 || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', getSigningKey()).update(b64).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  const out: Record<string, string> = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isHttpsRequest(req: Request): boolean {
  const fwdProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return Boolean(req.secure || fwdProto.includes('https'));
}

export function setDeviceCertCookie(
  req: Request,
  res: Response,
  payload: Omit<DeviceCertPayload, 'exp'>
): void {
  const full: DeviceCertPayload = {
    ...payload,
    exp: Date.now() + DEVICE_CERT_TTL_MS,
  };
  const signed = signHmacPayload(full);
  const maxAgeSec = Math.floor(DEVICE_CERT_TTL_MS / 1000);
  const attrs = [
    `${DEVICE_COOKIE_NAME}=${encodeURIComponent(signed)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
  ];
  if (isHttpsRequest(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.append('Set-Cookie', attrs.join('; '));
}

export function clearDeviceCertCookie(req: Request, res: Response): void {
  const attrs = [`${DEVICE_COOKIE_NAME}=`, 'Path=/', 'Max-Age=0', 'HttpOnly'];
  if (isHttpsRequest(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.append('Set-Cookie', attrs.join('; '));
}

export function readDeviceCertCookie(req: Request): DeviceCertPayload | null {
  const cookies = parseCookies(req);
  const raw = cookies[DEVICE_COOKIE_NAME];
  if (!raw) return null;
  const parsed = verifyHmacPayload<DeviceCertPayload>(raw);
  if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
    return null;
  }
  return parsed;
}

export function issueSessionToken(data: Omit<SessionTokenPayload, 'exp'>): string {
  return signHmacPayload({
    ...data,
    exp: Date.now() + SESSION_TTL_MS,
  });
}

function isUidDeleted(uid: string): boolean {
  return Boolean(uid && vault.deletedUids?.[uid]);
}

function getEffectiveDeviceEpoch(rec: ServerUserRecord, deviceId: string): number {
  return Math.max(rec.trustEpoch || 1, rec.deviceEpochs?.[deviceId] || 1);
}

function isUserActiveOnDevice(uid: string, deviceId: string, epoch: number): ServerUserRecord | null {
  if (isUidDeleted(uid)) return null;
  const rec = vault.users[uid];
  if (!rec) return null;
  if (rec.status === 'banned') return null;
  if (rec.revokedDevices?.[deviceId]) return null;
  const requiredEpoch = getEffectiveDeviceEpoch(rec, deviceId);
  if (rec.role === 'admin') {
    if (rec.trustEpoch !== epoch) return null;
    return rec;
  }
  if (rec.status !== 'approved') return null;
  if (epoch !== requiredEpoch) return null;
  if (!rec.trustedDevices.some((d) => d.deviceId === deviceId)) return null;
  return rec;
}

function syncServerlessTrustedDevice(
  rec: ServerUserRecord,
  deviceId: string,
  epoch: number,
  label = 'Trusted Device'
): void {
  const now = Date.now();
  rec.status = 'approved';
  if (epoch > rec.trustEpoch) {
    rec.trustEpoch = epoch;
  }
  rec.lastSeenAt = now;
  rec.lastDeviceId = deviceId;
  const existing = rec.trustedDevices.find((d) => d.deviceId === deviceId);
  if (existing) {
    existing.lastSeenAt = now;
  } else {
    rec.trustedDevices = [
      ...rec.trustedDevices.slice(-19),
      {
        deviceId,
        label,
        approvedAt: now,
        lastSeenAt: now,
      },
    ];
  }
}

export function authenticateApiRequest(req: Request): AuthenticatedContext | null {
  // 1. Check Authorization: Bearer <nyxo_session>
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    const parsed = verifyHmacPayload<SessionTokenPayload>(token);
    if (parsed && parsed.exp > Date.now() && !isUidDeleted(parsed.uid)) {
      const rec = vault.users[parsed.uid];
      if (rec) {
        const active = isUserActiveOnDevice(parsed.uid, parsed.deviceId, parsed.epoch);
        if (active) {
          return {
            uid: active.uid,
            username: active.username,
            role: active.role,
            deviceId: parsed.deviceId,
          };
        }
        // In serverless runtimes, a sibling/cold instance or /api/auth/session hydration may leave vault.users[uid]
        // without the newly approved device yet; honor the server-HMAC-signed token unless banned, revoked, or epoch-revoked.
        if (
          IS_SERVERLESS_RUNTIME &&
          rec.status !== 'banned' &&
          !rec.revokedDevices?.[parsed.deviceId] &&
          parsed.epoch >= getEffectiveDeviceEpoch(rec, parsed.deviceId)
        ) {
          syncServerlessTrustedDevice(rec, parsed.deviceId, parsed.epoch);
          return {
            uid: rec.uid,
            username: rec.username || parsed.username || 'user',
            role: rec.role === 'admin' ? 'admin' : parsed.role === 'admin' ? 'admin' : 'user',
            deviceId: parsed.deviceId,
          };
        }
      } else if (IS_SERVERLESS_RUNTIME) {
        // Cold lambda fallback: bearer token was HMAC-signed by NYXO server with SESSION_SECRET after verification
        return {
          uid: parsed.uid,
          username: parsed.username || 'user',
          role: parsed.role === 'admin' ? 'admin' : 'user',
          deviceId: parsed.deviceId,
        };
      }
    }
  }

  // 2. Fallback to HttpOnly Device Cert cookie (essential for <video>, hls.js, <track> requests)
  const cert = readDeviceCertCookie(req);
  if (cert && !isUidDeleted(cert.uid)) {
    const rec = vault.users[cert.uid];
    if (rec) {
      const active = isUserActiveOnDevice(cert.uid, cert.deviceId, cert.epoch);
      if (active) {
        return {
          uid: active.uid,
          username: active.username,
          role: active.role,
          deviceId: cert.deviceId,
        };
      }
      if (
        IS_SERVERLESS_RUNTIME &&
        cert.approved === true &&
        rec.status !== 'banned' &&
        !rec.revokedDevices?.[cert.deviceId] &&
        cert.epoch >= getEffectiveDeviceEpoch(rec, cert.deviceId)
      ) {
        syncServerlessTrustedDevice(rec, cert.deviceId, cert.epoch);
        return {
          uid: rec.uid,
          username: rec.username || (cert.role === 'admin' ? 'ADMIN' : 'user'),
          role: rec.role === 'admin' ? 'admin' : cert.role === 'admin' ? 'admin' : 'user',
          deviceId: cert.deviceId,
        };
      }
    } else if (IS_SERVERLESS_RUNTIME && cert.approved === true) {
      return {
        uid: cert.uid,
        username: cert.role === 'admin' ? 'ADMIN' : 'user',
        role: cert.role === 'admin' ? 'admin' : 'user',
        deviceId: cert.deviceId,
      };
    }
  }

  return null;
}

export function requireVerifiedMediaSession(req: Request, res: Response, next: NextFunction): void {
  const ctx = authenticateApiRequest(req);
  if (!ctx) {
    res.status(401).json({
      error: 'الجلسة غير مفعلة أو الجهاز غير موثوق. يرجى تسجيل الدخول أو التحقق من الكود.',
      requiresAuth: true,
    });
    return;
  }
  (req as Request & { nyxoAuth?: AuthenticatedContext }).nyxoAuth = ctx;
  next();
}

export function requireVerifiedStreamCookie(req: Request, res: Response, next: NextFunction): void {
  const ctx = authenticateApiRequest(req);
  if (!ctx) {
    res.status(401).send('Unauthorized stream session');
    return;
  }
  (req as Request & { nyxoAuth?: AuthenticatedContext }).nyxoAuth = ctx;
  next();
}

// ---------- Telegram Bot Alerts ----------

function getTelegramCredentials(): { botToken: string; chatId: string; fromEnv: boolean } {
  const envToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const envChatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (envToken && envChatId) {
    return { botToken: envToken, chatId: envChatId, fromEnv: true };
  }
  return {
    botToken: (vault.telegramBotToken || '').trim(),
    chatId: (vault.telegramChatId || '').trim(),
    fromEnv: false,
  };
}

async function sendTelegramAlert(text: string): Promise<{ ok: boolean; error?: string }> {
  const { botToken, chatId } = getTelegramCredentials();
  if (!botToken || !chatId) return { ok: false, error: 'Telegram not configured' };

  try {
    const resp = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(6000),
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
      }),
    });
    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      return { ok: false, error: detail.slice(0, 180) || `HTTP ${resp.status}` };
    }
    return { ok: true };
  } catch (err) {
    console.warn('Telegram alert failed:', err);
    return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
  }
}

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function generateSixDigitOtp(): string {
  return String(crypto.randomInt(100000, 1000000));
}

function computeOtpCodeHash(params: {
  jti: string;
  uid: string;
  deviceId: string;
  exp: number;
  code: string;
}): string {
  return crypto
    .createHmac('sha256', getSigningKey())
    .update(`${params.jti}:${params.uid}:${params.deviceId}:${params.exp}:${params.code}`)
    .digest('hex');
}

async function writePendingOtpToFirestore(
  callerIdToken: string,
  challenge: OtpChallenge
): Promise<void> {
  if (!callerIdToken) return;
  try {
    const projectId = firebaseConfig.projectId;
    const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
    const docPath = `projects/${projectId}/databases/${dbId}/documents/pending_otps/${challenge.jti}`;
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      projectId
    )}/databases/${encodeURIComponent(dbId)}/documents:commit`;
    await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${callerIdToken}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(4500),
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: docPath,
              fields: {
                id: { stringValue: challenge.jti },
                uid: { stringValue: challenge.uid },
                username: { stringValue: challenge.username.slice(0, 64) },
                requestType: { stringValue: challenge.requestType },
                deviceId: { stringValue: challenge.deviceId.slice(0, 128) },
                deviceLabel: { stringValue: challenge.deviceLabel.slice(0, 160) },
                ip: { stringValue: challenge.ip.slice(0, 64) },
                code: { stringValue: challenge.code },
                expiresAtMs: { integerValue: String(challenge.expiresAt) },
              },
            },
            updateTransforms: [
              { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
            ],
            currentDocument: { exists: false },
          },
        ],
      }),
    });
  } catch {
    // non-fatal fallback if Firestore rules / quota block
  }
}

async function createOrReplaceOtpChallenge(params: {
  uid: string;
  username: string;
  requestType: 'signup' | 'new_device';
  deviceId: string;
  deviceLabel: string;
  ip: string;
  callerIdToken?: string;
}): Promise<OtpChallenge> {
  // Burn any previous unconsumed challenge for same uid
  for (const [id, existing] of activeOtpChallenges.entries()) {
    if (existing.uid === params.uid && !existing.consumed) {
      existing.consumed = true;
      burnedOtpJtis.set(existing.jti, existing.expiresAt + 300_000);
      activeOtpChallenges.delete(id);
    }
  }

  const now = Date.now();
  const jti = `otp_${now.toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const code = generateSixDigitOtp();
  const expiresAt = now + OTP_TTL_MS;
  const codeHash = computeOtpCodeHash({
    jti,
    uid: params.uid,
    deviceId: params.deviceId,
    exp: expiresAt,
    code,
  });
  const challengeId = `otp1.${signHmacPayload({
    v: 1,
    jti,
    uid: params.uid,
    username: params.username,
    requestType: params.requestType,
    deviceId: params.deviceId,
    deviceLabel: params.deviceLabel,
    ip: params.ip,
    exp: expiresAt,
    codeHash,
  } satisfies SignedOtpChallengePayload)}`;

  const challenge: OtpChallenge = {
    jti,
    challengeId,
    uid: params.uid,
    username: params.username,
    requestType: params.requestType,
    deviceId: params.deviceId,
    deviceLabel: params.deviceLabel,
    ip: params.ip,
    code,
    attemptsLeft: MAX_OTP_ATTEMPTS,
    createdAt: now,
    expiresAt,
    consumed: false,
  };
  activeOtpChallenges.set(jti, challenge);

  pushServerActivity({
    uid: params.uid,
    username: params.username,
    eventType: params.requestType === 'signup' ? 'signup_otp' : 'new_device_attempt',
    summary:
      params.requestType === 'signup'
        ? `New signup OTP generated (90s) for @${params.username}`
        : `Blocked new device login attempt for @${params.username} — OTP issued`,
    detail: `Device: ${params.deviceLabel} | IP: ${params.ip}`,
    deviceId: params.deviceId,
    deviceLabel: params.deviceLabel,
    ip: params.ip,
  });

  const label =
    params.requestType === 'signup'
      ? '🆕 تسجيل حساب جديد في NYXO'
      : '⚠️ محاولة دخول من جهاز جديد في NYXO';
  const telegramMsg = [
    `<b>${label}</b>`,
    `المستخدم: <code>${escapeHtml(params.username)}</code>`,
    `الجهاز: ${escapeHtml(params.deviceLabel)}`,
    `IP: <code>${escapeHtml(params.ip)}</code>`,
    `الكود المؤقت (90 ثانية · استخدام مرة واحدة): <b><code>${challenge.code}</code></b>`,
  ].join('\n');

  await Promise.allSettled([
    sendTelegramAlert(telegramMsg),
    params.callerIdToken
      ? writePendingOtpToFirestore(params.callerIdToken, challenge)
      : Promise.resolve(),
  ]);

  return challenge;
}

// ---------- Admin PIN Hashing & Verification (Env + Vault + Firestore REST fallback) ----------

function verifyPlainPinMatch(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function hashPinWithSalt(pin: string, saltHex: string): string {
  return crypto.scryptSync(pin, saltHex, 32).toString('hex');
}

function verifyScryptPin(pin: string, expectedHashHex: string, saltHex: string): boolean {
  try {
    const derived = crypto.scryptSync(pin, saltHex, 32);
    const expected = Buffer.from(expectedHashHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

async function fetchFirestoreAdminSecurity(
  adminIdToken: string
): Promise<{ pinHash: string; pinSalt: string } | null> {
  try {
    const projectId = firebaseConfig.projectId;
    const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      projectId
    )}/databases/${encodeURIComponent(dbId)}/documents/admin/security`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${adminIdToken}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      fields?: {
        pinHash?: { stringValue?: string };
        pinSalt?: { stringValue?: string };
      };
    };
    const pinHash = json.fields?.pinHash?.stringValue;
    const pinSalt = json.fields?.pinSalt?.stringValue;
    if (pinHash && pinSalt) {
      vault.adminPinHash = pinHash;
      vault.adminPinSalt = pinSalt;
      saveVault(vault);
      return { pinHash, pinSalt };
    }
  } catch {
    // ignore fallback fetch errors
  }
  return null;
}

async function hydrateUserFromFirestore(
  uid: string,
  userIdToken: string
): Promise<ServerUserRecord | null> {
  if (!uid || !userIdToken || isUidDeleted(uid)) return null;
  try {
    const projectId = firebaseConfig.projectId;
    const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      projectId
    )}/databases/${encodeURIComponent(dbId)}/documents/users/${encodeURIComponent(uid)}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${userIdToken}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      fields?: {
        username?: { stringValue?: string };
        role?: { stringValue?: string };
        status?: { stringValue?: string };
        trustedDeviceIds?: { arrayValue?: { values?: Array<{ stringValue?: string }> } };
        trustedDeviceLabels?: { arrayValue?: { values?: Array<{ stringValue?: string }> } };
      };
    };
    const f = json.fields;
    if (!f) return null;
    const ids = (f.trustedDeviceIds?.arrayValue?.values || [])
      .map((v) => String(v.stringValue || '').trim())
      .filter(Boolean);
    const labels = (f.trustedDeviceLabels?.arrayValue?.values || []).map((v) =>
      String(v.stringValue || 'Trusted Device').trim()
    );
    const rawStatus = f.status?.stringValue;
    const status: UserStatus =
      rawStatus === 'banned' || rawStatus === 'approved' ? rawStatus : 'pending';
    const existing = vault.users[uid];
    const now = Date.now();
    const mergedDevices = new Map<string, TrustedDeviceRecord>();
    for (const d of existing?.trustedDevices || []) {
      mergedDevices.set(d.deviceId, d);
    }
    ids.forEach((id, idx) => {
      if (!mergedDevices.has(id)) {
        mergedDevices.set(id, {
          deviceId: id,
          label: labels[idx] || 'Trusted Device',
          approvedAt: now,
          lastSeenAt: now,
        });
      }
    });
    const hydrated: ServerUserRecord = {
      uid,
      username: f.username?.stringValue || existing?.username || 'user',
      role: f.role?.stringValue === 'admin' ? 'admin' : existing?.role || 'user',
      status: status === 'banned' ? 'banned' : existing?.status === 'approved' ? 'approved' : status,
      trustEpoch: existing?.trustEpoch || 1,
      trustedDevices:
        status === 'banned' ? [] : Array.from(mergedDevices.values()).slice(-20),
      lastDeviceId: existing?.lastDeviceId,
      lastDeviceLabel: existing?.lastDeviceLabel,
      lastSeenAt: existing?.lastSeenAt || now,
    };
    vault.users[uid] = hydrated;
    return hydrated;
  } catch {
    return null;
  }
}

// ---------- Validation Helpers ----------

function sanitizeUsernameInput(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ').slice(0, 40);
}

function sanitizeDeviceId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 96);
  return cleaned.length >= 8 ? cleaned : '';
}

function sanitizeDeviceLabel(raw: unknown): string {
  if (typeof raw !== 'string') return 'Unknown Device';
  return raw.trim().replace(/[\u0000-\u001F\u007F<>]/g, '').slice(0, 120) || 'Unknown Device';
}

export function usernameToInternalEmail(username: string): string {
  const normalized = username.trim().toLowerCase();
  const hex = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return `u_${hex}@users.nyxo.local`;
}

// ---------- Express Auth & Admin Routes Registration ----------

export function registerAuthAndAdminRoutes(app: import('express').Express): void {
  const authKeys = (req: Request): string[] => {
    const out = [`ip:${getClientIp(req)}`];
    const dev = sanitizeDeviceId(req.body?.deviceId);
    if (dev) out.push(`dev:${dev}`);
    return out;
  };

  const authLimiter = createRateLimiter({
    name: 'auth',
    windowMs: 60_000,
    maxRequests: 12,
    blockDurationMs: 60_000,
    keysFn: authKeys,
  });

  const otpVerifyLimiter = createRateLimiter({
    name: 'otp_verify',
    windowMs: 60_000,
    maxRequests: 8,
    blockDurationMs: 60_000,
    keysFn: (req) => {
      const out = authKeys(req);
      const ch = typeof req.body?.challengeId === 'string' ? req.body.challengeId.trim().slice(0, 120) : '';
      if (ch) out.push(`ch:${ch}`);
      return out;
    },
  });

  const adminPinLimiter = createRateLimiter({
    name: 'admin_pin',
    windowMs: 5 * 60_000,
    maxRequests: 6,
    blockDurationMs: 5 * 60_000,
    keysFn: authKeys,
  });

  // Step A: Register Request ("جديد ؟ حاول تدخل تسجل")
  app.post('/api/auth/register-request', authLimiter, async (req, res) => {
    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';
    const rawUsername = sanitizeUsernameInput(req.body?.username);
    const deviceId = sanitizeDeviceId(req.body?.deviceId);
    const deviceLabel = sanitizeDeviceLabel(req.body?.deviceLabel);

    if (isSuspiciousAuthInput(rawUsername) || isSuspiciousAuthInput(String(req.body?.deviceId || ''))) {
      pushServerActivity({
        uid: 'anonymous',
        username: 'attacker',
        eventType: 'injection_blocked',
        summary: 'Suspicious character sequence rejected on /api/auth/register-request',
        ip: getClientIp(req),
      });
      res.status(400).json({ error: 'اسم المستخدم يحتوي على رموز غير مسموح بها.' });
      return;
    }

    if (!rawUsername || rawUsername.length < 3) {
      res.status(400).json({ error: 'اسم المستخدم يجب ألا يقل عن 3 أحرف.' });
      return;
    }
    if (!deviceId) {
      res.status(400).json({ error: 'معرّف الجهاز غير صالح.' });
      return;
    }

    const verified = await verifyFirebaseIdToken(idToken);
    if (!verified) {
      res.status(401).json({ error: 'تعذر التحقق من جلسة المصادقة.' });
      return;
    }

    const ip = getClientIp(req);
    if (isUidDeleted(verified.uid)) {
      res.status(403).json({ error: 'تم حذف هذا الحساب من قِبل الإدارة.', deleted: true });
      return;
    }
    const existing = vault.users[verified.uid];
    if (existing?.status === 'banned') {
      res.status(403).json({ error: 'هذا الحساب موقوف من قِبل الإدارة.' });
      return;
    }

    vault.users[verified.uid] = {
      uid: verified.uid,
      username: existing?.username || rawUsername,
      role: isVerifiedAdminIdentity(verified) ? 'admin' : 'user',
      status: existing?.status || 'pending',
      trustEpoch: existing?.trustEpoch || 1,
      trustedDevices: existing?.trustedDevices || [],
      lastDeviceId: deviceId,
      lastDeviceLabel: deviceLabel,
      lastSeenAt: Date.now(),
    };
    saveVault(vault);

    const challenge = await createOrReplaceOtpChallenge({
      uid: verified.uid,
      username: vault.users[verified.uid].username,
      requestType: 'signup',
      deviceId,
      deviceLabel,
      ip,
      callerIdToken: idToken,
    });

    res.json({
      requiresOtp: true,
      requestType: 'signup',
      challengeId: challenge.challengeId,
      expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
      expiresAt: challenge.expiresAt,
      username: vault.users[verified.uid].username,
    });
  });

  // Step B: Returning User Login Check ("انت جيت تاني؟")
  app.post('/api/auth/login-check', authLimiter, async (req, res) => {
    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';
    const deviceId = sanitizeDeviceId(req.body?.deviceId);
    const deviceLabel = sanitizeDeviceLabel(req.body?.deviceLabel);
    const rawUsername = sanitizeUsernameInput(req.body?.username);

    if (isSuspiciousAuthInput(rawUsername)) {
      pushServerActivity({
        uid: 'anonymous',
        username: 'attacker',
        eventType: 'injection_blocked',
        summary: 'Suspicious SQL/XSS pattern blocked on /api/auth/login-check',
        ip: getClientIp(req),
      });
      res.status(400).json({ error: 'بيانات غير صالحة.' });
      return;
    }

    if (!deviceId) {
      res.status(400).json({ error: 'تعذر التحقق من بصمة الجهاز.' });
      return;
    }

    const verified = await verifyFirebaseIdToken(idToken);
    if (!verified) {
      res.status(401).json({ error: 'تعذر التحقق من الحساب.' });
      return;
    }

    const ip = getClientIp(req);
    if (isUidDeleted(verified.uid)) {
      clearDeviceCertCookie(req, res);
      res.status(403).json({ error: 'تم حذف هذا الحساب من قِبل الإدارة.', deleted: true });
      return;
    }
    let rec: ServerUserRecord | undefined = vault.users[verified.uid];
    if (!rec) {
      rec = (await hydrateUserFromFirestore(verified.uid, idToken)) || undefined;
    }
    if (!rec) {
      // Account exists in Firebase Auth (e.g., after cold lambda restart), require OTP verification for this device
      rec = {
        uid: verified.uid,
        username: rawUsername || verified.name || verified.email.split('@')[0] || 'user',
        role: isVerifiedAdminIdentity(verified) ? 'admin' : 'user',
        status: 'pending',
        trustEpoch: 1,
        trustedDevices: [],
      };
      vault.users[verified.uid] = rec;
    }

    if (rec.status === 'banned') {
      res.status(403).json({ error: 'هذا الحساب موقوف من قِبل الإدارة.', banned: true });
      return;
    }

    // Admin cannot bypass PIN via returning user endpoint
    if (rec.role === 'admin' || isVerifiedAdminIdentity(verified)) {
      res.status(403).json({
        error: 'حساب الإدارة يجب أن يسجل من بوابة (انا الادمن وانتو لا).',
        isAdminAccount: true,
      });
      return;
    }

    rec.lastDeviceId = deviceId;
    rec.lastDeviceLabel = deviceLabel;
    rec.lastSeenAt = Date.now();

    // STRICT DEVICE BINDING: User must be approved AND must present valid HttpOnly HMAC device cert matching uid+deviceId+epoch
    const cert = readDeviceCertCookie(req);
    const requiredEpoch = getEffectiveDeviceEpoch(rec, deviceId);
    const deviceRevoked = Boolean(rec.revokedDevices?.[deviceId]);
    const hasValidDeviceCert = Boolean(
      !deviceRevoked &&
        cert &&
        cert.uid === rec.uid &&
        cert.deviceId === deviceId &&
        cert.epoch === requiredEpoch &&
        cert.approved !== false
    );
    const hasTrustedDeviceEntry =
      !deviceRevoked &&
      (rec.trustedDevices.some((d) => d.deviceId === deviceId) ||
        Boolean(IS_SERVERLESS_RUNTIME && hasValidDeviceCert));

    if ((rec.status === 'approved' || (IS_SERVERLESS_RUNTIME && cert?.approved && !deviceRevoked)) && hasTrustedDeviceEntry && hasValidDeviceCert) {
      rec.status = 'approved';
      const dev = rec.trustedDevices.find((d) => d.deviceId === deviceId);
      if (dev) {
        dev.lastSeenAt = Date.now();
      } else {
        rec.trustedDevices.push({
          deviceId,
          label: deviceLabel,
          approvedAt: Date.now(),
          lastSeenAt: Date.now(),
        });
      }
      saveVault(vault);
      setDeviceCertCookie(req, res, {
        uid: rec.uid,
        deviceId,
        role: rec.role,
        epoch: requiredEpoch,
        approved: true,
      });
      const sessionToken = issueSessionToken({
        uid: rec.uid,
        username: rec.username,
        role: rec.role,
        deviceId,
        epoch: requiredEpoch,
      });
      res.json({
        requiresOtp: false,
        sessionToken,
        user: {
          uid: rec.uid,
          username: rec.username,
          role: rec.role,
          status: rec.status,
          trustedDevices: rec.trustedDevices,
        },
      });
      return;
    }

    // Different device / missing device certificate -> Block and issue fresh 90-second single-use OTP
    saveVault(vault);
    const challenge = await createOrReplaceOtpChallenge({
      uid: rec.uid,
      username: rec.username,
      requestType: rec.status === 'approved' ? 'new_device' : 'signup',
      deviceId,
      deviceLabel,
      ip,
      callerIdToken: idToken,
    });

    res.json({
      requiresOtp: true,
      requestType: challenge.requestType,
      challengeId: challenge.challengeId,
      expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
      expiresAt: challenge.expiresAt,
      username: rec.username,
    });
  });

  // Step C: Verify 90-second single-use 6-digit OTP
  app.post('/api/auth/otp/verify', otpVerifyLimiter, async (req, res) => {
    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';
    const challengeId = typeof req.body?.challengeId === 'string' ? req.body.challengeId.trim() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const deviceId = sanitizeDeviceId(req.body?.deviceId);
    const deviceLabel = sanitizeDeviceLabel(req.body?.deviceLabel);

    if (!deviceId || !challengeId || challengeId.length > 900) {
      res.status(400).json({ error: 'بيانات التحقق غير صالحة.' });
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'كود التحقق يجب أن يكون 6 أرقام بالضبط.' });
      return;
    }

    const verified = await verifyFirebaseIdToken(idToken);
    if (!verified) {
      res.status(401).json({ error: 'انتهت جلسة الحساب. أعد المحاولة.' });
      return;
    }
    if (isUidDeleted(verified.uid)) {
      res.status(403).json({ error: 'تم حذف هذا الحساب من قِبل الإدارة.', deleted: true });
      return;
    }

    const signedPayload = challengeId.startsWith('otp1.')
      ? verifyHmacPayload<SignedOtpChallengePayload>(challengeId.slice(5))
      : null;
    const warmChallenge =
      activeOtpChallenges.get(signedPayload?.jti || challengeId) || null;

    const jti = signedPayload?.jti || warmChallenge?.jti || challengeId;
    const targetUid = signedPayload?.uid || warmChallenge?.uid || '';
    const targetUsername = signedPayload?.username || warmChallenge?.username || 'user';
    const targetDeviceId = signedPayload?.deviceId || warmChallenge?.deviceId || '';
    const expiresAt = signedPayload?.exp || warmChallenge?.expiresAt || 0;

    if (
      (!signedPayload && !warmChallenge) ||
      targetUid !== verified.uid ||
      targetDeviceId !== deviceId
    ) {
      res.status(404).json({ error: 'طلب التحقق غير موجود أو تم استبداله.' });
      return;
    }

    if (warmChallenge?.consumed || burnedOtpJtis.has(jti)) {
      res.status(410).json({ error: 'تم استخدام أو حرق هذا الكود بالفعل. اطلب كود جديد.', expired: true });
      return;
    }

    const now = Date.now();
    if (now > expiresAt) {
      if (warmChallenge) {
        warmChallenge.consumed = true;
        activeOtpChallenges.delete(warmChallenge.jti);
      }
      burnedOtpJtis.set(jti, expiresAt + 300_000);
      pushServerActivity({
        uid: targetUid,
        username: targetUsername,
        eventType: 'otp_failed',
        summary: `90s OTP expired for @${targetUsername}`,
        deviceId,
        deviceLabel,
        ip: getClientIp(req),
      });
      res.status(410).json({
        error: 'انتهت صلاحية الكود (90 ثانية). اطلب كوداً جديداً من الأدمن.',
        expired: true,
      });
      return;
    }

    let isMatch = false;
    if (signedPayload?.v === 1 && signedPayload.codeHash) {
      const candidateHash = computeOtpCodeHash({
        jti: signedPayload.jti,
        uid: signedPayload.uid,
        deviceId: signedPayload.deviceId,
        exp: signedPayload.exp,
        code,
      });
      const a = Buffer.from(candidateHash, 'hex');
      const b = Buffer.from(signedPayload.codeHash, 'hex');
      isMatch = a.length === b.length && crypto.timingSafeEqual(a, b);
    } else if (warmChallenge) {
      isMatch = verifyPlainPinMatch(code, warmChallenge.code);
    }

    if (!isMatch) {
      const tracker =
        warmChallenge ||
        (() => {
          const created: OtpChallenge = {
            jti,
            challengeId,
            uid: targetUid,
            username: targetUsername,
            requestType: signedPayload?.requestType || 'signup',
            deviceId,
            deviceLabel,
            ip: getClientIp(req),
            code: '',
            attemptsLeft: MAX_OTP_ATTEMPTS,
            createdAt: now,
            expiresAt,
            consumed: false,
          };
          activeOtpChallenges.set(jti, created);
          return created;
        })();

      tracker.attemptsLeft -= 1;
      if (tracker.attemptsLeft <= 0) {
        tracker.consumed = true;
        burnedOtpJtis.set(jti, expiresAt + 300_000);
        activeOtpChallenges.delete(jti);
        pushServerActivity({
          uid: targetUid,
          username: targetUsername,
          eventType: 'otp_burned',
          summary: `OTP burned after 3 wrong guesses for @${targetUsername}`,
          deviceId,
          deviceLabel,
          ip: getClientIp(req),
        });
        res.status(403).json({
          error: 'تم استنفاد المحاولات وحرق الكود لأسباب أمنية. اطلب كود جديد.',
          burned: true,
        });
        return;
      }
      pushServerActivity({
        uid: targetUid,
        username: targetUsername,
        eventType: 'otp_failed',
        summary: `Wrong OTP entered for @${targetUsername} (${tracker.attemptsLeft} tries left)`,
        deviceId,
        deviceLabel,
        ip: getClientIp(req),
      });
      res.status(400).json({
        error: `الكود غير صحيح. متبقي ${tracker.attemptsLeft} محاولة قبل حرق الكود.`,
        attemptsLeft: tracker.attemptsLeft,
      });
      return;
    }

    // Valid OTP! Burn immediately (single-use)
    if (warmChallenge) {
      warmChallenge.consumed = true;
      activeOtpChallenges.delete(warmChallenge.jti);
    }
    burnedOtpJtis.set(jti, expiresAt + 300_000);

    let rec = vault.users[verified.uid];
    if (!rec) {
      rec =
        (await hydrateUserFromFirestore(verified.uid, idToken)) || {
          uid: verified.uid,
          username: targetUsername,
          role: isVerifiedAdminIdentity(verified) ? 'admin' : 'user',
          status: 'approved',
          trustEpoch: 1,
          trustedDevices: [],
        };
      vault.users[verified.uid] = rec;
    }
    if (rec.status === 'banned') {
      res.status(403).json({ error: 'الحساب غير مسموح له بالدخول حالياً.' });
      return;
    }

    rec.status = 'approved';
    if (rec.revokedDevices && rec.revokedDevices[deviceId]) {
      delete rec.revokedDevices[deviceId];
    }
    const effectiveEpoch = getEffectiveDeviceEpoch(rec, deviceId);
    const existingDev = rec.trustedDevices.find((d) => d.deviceId === deviceId);
    if (existingDev) {
      existingDev.label = deviceLabel;
      existingDev.lastSeenAt = now;
    } else {
      rec.trustedDevices.push({
        deviceId,
        label: deviceLabel,
        approvedAt: now,
        lastSeenAt: now,
      });
      if (rec.trustedDevices.length > 20) {
        rec.trustedDevices = rec.trustedDevices.slice(-20);
      }
    }
    rec.lastDeviceId = deviceId;
    rec.lastDeviceLabel = deviceLabel;
    rec.lastSeenAt = now;
    saveVault(vault);

    pushServerActivity({
      uid: rec.uid,
      username: rec.username,
      eventType: 'otp_verified',
      summary: `@${rec.username} verified OTP & locked device (${deviceLabel})`,
      deviceId,
      deviceLabel,
      ip: getClientIp(req),
    });

    setDeviceCertCookie(req, res, {
      uid: rec.uid,
      deviceId,
      role: rec.role,
      epoch: effectiveEpoch,
      approved: true,
    });
    const sessionToken = issueSessionToken({
      uid: rec.uid,
      username: rec.username,
      role: rec.role,
      deviceId,
      epoch: effectiveEpoch,
    });

    res.json({
      verified: true,
      sessionToken,
      jti,
      user: {
        uid: rec.uid,
        username: rec.username,
        role: rec.role,
        status: rec.status,
        trustedDevices: rec.trustedDevices,
      },
    });
  });

  // Step D: Resend / Request Fresh 90s OTP
  app.post('/api/auth/otp/resend', authLimiter, async (req, res) => {
    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';
    const deviceId = sanitizeDeviceId(req.body?.deviceId);
    const deviceLabel = sanitizeDeviceLabel(req.body?.deviceLabel);

    const verified = await verifyFirebaseIdToken(idToken);
    if (!verified || !deviceId) {
      res.status(401).json({ error: 'تعذر طلب كود جديد.' });
      return;
    }
    if (isUidDeleted(verified.uid)) {
      res.status(403).json({ error: 'تم حذف هذا الحساب من قِبل الإدارة.', deleted: true });
      return;
    }
    let rec: ServerUserRecord | undefined = vault.users[verified.uid];
    if (!rec) {
      rec = (await hydrateUserFromFirestore(verified.uid, idToken)) || undefined;
    }
    if (!rec || rec.status === 'banned') {
      res.status(403).json({ error: 'الحساب موقوف أو غير مسجل.' });
      return;
    }

    const challenge = await createOrReplaceOtpChallenge({
      uid: rec.uid,
      username: rec.username,
      requestType: rec.status === 'approved' ? 'new_device' : 'signup',
      deviceId,
      deviceLabel,
      ip: getClientIp(req),
      callerIdToken: idToken,
    });

    res.json({
      requiresOtp: true,
      requestType: challenge.requestType,
      challengeId: challenge.challengeId,
      expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
      expiresAt: challenge.expiresAt,
      username: rec.username,
    });
  });

  // Step E: Restore session on page reload (verifies Firebase ID token + HttpOnly device cert OR verified Admin)
  app.post('/api/auth/session', authLimiter, async (req, res) => {
    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';
    const deviceId = sanitizeDeviceId(req.body?.deviceId);
    const deviceLabel = sanitizeDeviceLabel(req.body?.deviceLabel);

    const verified = await verifyFirebaseIdToken(idToken);
    if (!verified || !deviceId) {
      res.status(401).json({ authenticated: false });
      return;
    }
    if (isUidDeleted(verified.uid)) {
      clearDeviceCertCookie(req, res);
      res.status(403).json({
        authenticated: false,
        deleted: true,
        error: 'تم حذف هذا الحساب من قِبل الإدارة.',
      });
      return;
    }

    let rec: ServerUserRecord | undefined = vault.users[verified.uid];
    if (!rec) {
      rec = (await hydrateUserFromFirestore(verified.uid, idToken)) || undefined;
    }
    if (!rec && isVerifiedAdminIdentity(verified)) {
      rec = {
        uid: verified.uid,
        username: 'ADMIN',
        role: 'admin',
        status: 'approved',
        trustEpoch: 1,
        trustedDevices: [],
      };
      vault.users[verified.uid] = rec;
    } else if (rec && isVerifiedAdminIdentity(verified)) {
      rec.role = 'admin';
      rec.status = 'approved';
    }
    if (!rec || rec.status === 'banned') {
      res.status(403).json({
        authenticated: false,
        banned: rec?.status === 'banned',
      });
      return;
    }

    const cert = readDeviceCertCookie(req);
    const requiredEpoch = getEffectiveDeviceEpoch(rec, deviceId);
    const deviceRevoked = Boolean(rec.revokedDevices?.[deviceId]);
    const validCookie = Boolean(
      !deviceRevoked &&
        cert &&
        cert.uid === verified.uid &&
        cert.deviceId === deviceId &&
        cert.epoch === requiredEpoch &&
        cert.approved !== false
    );

    if (rec.role === 'admin' && isVerifiedAdminIdentity(verified)) {
      if (validCookie) {
        const now = Date.now();
        const adminDev = rec.trustedDevices.find((d) => d.deviceId === deviceId);
        if (adminDev) {
          adminDev.lastSeenAt = now;
          adminDev.label = deviceLabel;
        } else {
          rec.trustedDevices = [
            ...rec.trustedDevices.slice(-19),
            { deviceId, label: deviceLabel, approvedAt: now, lastSeenAt: now },
          ];
        }
        rec.lastSeenAt = now;
        rec.lastDeviceId = deviceId;
        rec.lastDeviceLabel = deviceLabel;
        saveVault(vault);
        setDeviceCertCookie(req, res, {
          uid: rec.uid,
          role: 'admin',
          deviceId,
          epoch: rec.trustEpoch,
          approved: true,
        });
        const sessionToken = issueSessionToken({
          uid: rec.uid,
          username: rec.username,
          role: 'admin',
          deviceId,
          epoch: rec.trustEpoch,
        });
        res.json({
          authenticated: true,
          role: 'admin',
          sessionToken,
          expiresInMs: SESSION_TTL_MS,
        });
        return;
      }
      res.json({ authenticated: false, requiresAdminPin: true });
      return;
    }

    if (deviceRevoked) {
      clearDeviceCertCookie(req, res);
      res.json({ authenticated: false, requiresDeviceOtp: true });
      return;
    }

    const trustedOnDevice =
      rec.trustedDevices.some((d) => d.deviceId === deviceId) ||
      Boolean(IS_SERVERLESS_RUNTIME && cert?.approved === true && validCookie);

    if ((rec.status === 'approved' || (IS_SERVERLESS_RUNTIME && cert?.approved && validCookie)) && validCookie && trustedOnDevice) {
      const now = Date.now();
      rec.status = 'approved';
      const existingDev = rec.trustedDevices.find((d) => d.deviceId === deviceId);
      if (existingDev) {
        existingDev.lastSeenAt = now;
        existingDev.label = deviceLabel;
      } else {
        rec.trustedDevices = [
          ...rec.trustedDevices.slice(-19),
          { deviceId, label: deviceLabel, approvedAt: now, lastSeenAt: now },
        ];
      }
      rec.lastSeenAt = now;
      rec.lastDeviceId = deviceId;
      rec.lastDeviceLabel = deviceLabel;
      saveVault(vault);
      setDeviceCertCookie(req, res, {
        uid: rec.uid,
        role: 'user',
        deviceId,
        epoch: requiredEpoch,
        approved: true,
      });
      const sessionToken = issueSessionToken({
        uid: rec.uid,
        username: rec.username,
        role: 'user',
        deviceId,
        epoch: requiredEpoch,
      });
      res.json({
        authenticated: true,
        role: 'user',
        sessionToken,
        expiresInMs: SESSION_TTL_MS,
        user: {
          uid: rec.uid,
          username: rec.username,
          status: rec.status,
          trustedDevices: rec.trustedDevices,
        },
      });
      return;
    }

    res.json({ authenticated: false, requiresDeviceOtp: true });
  });

  // Lightweight authenticated session & HttpOnly device-cert cookie refresh
  app.post('/api/auth/refresh', requireVerifiedMediaSession, (req, res) => {
    const authCtx = (req as Request & { nyxoAuth?: AuthenticatedContext }).nyxoAuth;
    if (!authCtx || isUidDeleted(authCtx.uid)) {
      clearDeviceCertCookie(req, res);
      res.status(401).json({
        error: 'الجلسة غير مفعلة أو الجهاز غير موثوق.',
        requiresAuth: true,
      });
      return;
    }

    const rec = vault.users[authCtx.uid];
    if (rec && (rec.status === 'banned' || rec.revokedDevices?.[authCtx.deviceId])) {
      clearDeviceCertCookie(req, res);
      res.status(401).json({
        error: rec.status === 'banned' ? 'هذا الحساب موقوف.' : 'تم إلغاء توثيق هذا الجهاز.',
        requiresAuth: true,
      });
      return;
    }

    const authHeader = req.headers.authorization;
    const bearerParsed =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? verifyHmacPayload<SessionTokenPayload>(authHeader.slice(7).trim())
        : null;
    const cert = readDeviceCertCookie(req);
    const epoch = rec
      ? getEffectiveDeviceEpoch(rec, authCtx.deviceId)
      : cert?.epoch ?? bearerParsed?.epoch ?? 1;
    if (rec) {
      syncServerlessTrustedDevice(rec, authCtx.deviceId, epoch);
      saveVault(vault);
    }

    setDeviceCertCookie(req, res, {
      uid: authCtx.uid,
      role: authCtx.role,
      deviceId: authCtx.deviceId,
      epoch,
      approved: true,
    });

    const sessionToken = issueSessionToken({
      uid: authCtx.uid,
      username: authCtx.username,
      role: authCtx.role,
      deviceId: authCtx.deviceId,
      epoch,
    });

    res.json({
      ok: true,
      sessionToken,
      expiresInMs: SESSION_TTL_MS,
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    clearDeviceCertCookie(req, res);
    res.json({ ok: true });
  });

  // ---------- Admin Google + PIN Gate ----------

  app.post('/api/admin/pin-status', adminPinLimiter, async (req, res) => {
    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';
    const verified = await verifyFirebaseIdToken(idToken);
    if (!isVerifiedAdminIdentity(verified)) {
      res.status(403).json({
        error: 'حساب Google هذا غير مخوّل للإدارة.',
      });
      return;
    }

    const envPin = getEnvAdminPin();
    if (envPin) {
      res.json({ configured: true, source: 'env' });
      return;
    }

    if (vault.adminPinHash && vault.adminPinSalt) {
      res.json({ configured: true, source: 'vault' });
      return;
    }

    const fsSec = await fetchFirestoreAdminSecurity(idToken);
    if (fsSec) {
      res.json({ configured: true, source: 'firestore' });
      return;
    }

    res.json({ configured: false, source: 'none' });
  });

  app.post('/api/admin/setup-pin', adminPinLimiter, async (req, res) => {
    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    const deviceId = sanitizeDeviceId(req.body?.deviceId);
    const deviceLabel = sanitizeDeviceLabel(req.body?.deviceLabel);

    const verified = await verifyFirebaseIdToken(idToken);
    if (!isVerifiedAdminIdentity(verified) || !verified) {
      res.status(403).json({ error: 'غير مصرح بإعداد PIN الإدارة.' });
      return;
    }
    if (getEnvAdminPin() || vault.adminPinHash) {
      res.status(409).json({ error: 'PIN الإدارة مُعد بالفعل.' });
      return;
    }
    if (!pin || pin.length < 4 || pin.length > 32 || isSuspiciousAuthInput(pin)) {
      res.status(400).json({ error: 'الـ PIN يجب أن يكون بين 4 و 32 حرفاً أو رقماً.' });
      return;
    }

    const pinSalt = crypto.randomBytes(16).toString('hex');
    const pinHash = hashPinWithSalt(pin, pinSalt);
    vault.adminPinSalt = pinSalt;
    vault.adminPinHash = pinHash;

    const now = Date.now();
    vault.users[verified.uid] = {
      uid: verified.uid,
      username: 'ADMIN',
      role: 'admin',
      status: 'approved',
      trustEpoch: (vault.users[verified.uid]?.trustEpoch || 0) + 1,
      trustedDevices: deviceId
        ? [{ deviceId, label: deviceLabel, approvedAt: now, lastSeenAt: now }]
        : [],
      lastDeviceId: deviceId,
      lastDeviceLabel: deviceLabel,
      lastSeenAt: now,
    };
    saveVault(vault, true);

    setDeviceCertCookie(req, res, {
      uid: verified.uid,
      deviceId: deviceId || 'admin_browser',
      role: 'admin',
      epoch: vault.users[verified.uid].trustEpoch,
      approved: true,
    });
    const sessionToken = issueSessionToken({
      uid: verified.uid,
      username: 'ADMIN',
      role: 'admin',
      deviceId: deviceId || 'admin_browser',
      epoch: vault.users[verified.uid].trustEpoch,
    });

    res.json({
      ok: true,
      pinHash,
      pinSalt,
      sessionToken,
    });
  });

  app.post('/api/admin/verify-pin', adminPinLimiter, async (req, res) => {
    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    const deviceId = sanitizeDeviceId(req.body?.deviceId);
    const deviceLabel = sanitizeDeviceLabel(req.body?.deviceLabel);

    const verified = await verifyFirebaseIdToken(idToken);
    if (!isVerifiedAdminIdentity(verified) || !verified) {
      res.status(403).json({
        error: 'حساب Google هذا غير مخوّل للإدارة.',
      });
      return;
    }

    if (!pin || isSuspiciousAuthInput(pin)) {
      res.status(400).json({ error: 'PIN غير صالح.' });
      return;
    }

    const envPin = getEnvAdminPin();
    let pinValid = false;
    if (envPin) {
      pinValid = verifyPlainPinMatch(pin, envPin);
    } else {
      if (!vault.adminPinHash || !vault.adminPinSalt) {
        await fetchFirestoreAdminSecurity(idToken);
      }
      if (!vault.adminPinHash || !vault.adminPinSalt) {
        res.status(404).json({ error: 'لم يتم إعداد PIN الإدارة بعد.', needsSetup: true });
        return;
      }
      pinValid = verifyScryptPin(pin, vault.adminPinHash, vault.adminPinSalt);
    }

    if (!pinValid) {
      pushServerActivity({
        uid: verified.uid,
        username: 'ADMIN',
        eventType: 'admin_pin_fail',
        summary: 'Failed Admin PIN attempt',
        deviceId,
        deviceLabel,
        ip: getClientIp(req),
      });
      res.status(403).json({ error: 'رقم الـ PIN غير صحيح.' });
      return;
    }

    const now = Date.now();
    const prev = vault.users[verified.uid];
    const nextEpoch = prev?.trustEpoch || 1;
    vault.users[verified.uid] = {
      uid: verified.uid,
      username: 'ADMIN',
      role: 'admin',
      status: 'approved',
      trustEpoch: nextEpoch,
      trustedDevices: deviceId
        ? [
            ...(prev?.trustedDevices || []).filter((d) => d.deviceId !== deviceId),
            { deviceId, label: deviceLabel, approvedAt: now, lastSeenAt: now },
          ].slice(-10)
        : prev?.trustedDevices || [],
      lastDeviceId: deviceId,
      lastDeviceLabel: deviceLabel,
      lastSeenAt: now,
    };
    saveVault(vault);

    setDeviceCertCookie(req, res, {
      uid: verified.uid,
      deviceId: deviceId || 'admin_browser',
      role: 'admin',
      epoch: nextEpoch,
      approved: true,
    });
    const sessionToken = issueSessionToken({
      uid: verified.uid,
      username: 'ADMIN',
      role: 'admin',
      deviceId: deviceId || 'admin_browser',
      epoch: nextEpoch,
    });

    res.json({
      verified: true,
      sessionToken,
    });
  });

  // ---------- Telemetry Mirror (Silent User Error / Watch Reporting) ----------
  app.post('/api/telemetry/event', requireVerifiedMediaSession, (req, res) => {
    const authCtx = (req as Request & { nyxoAuth?: AuthenticatedContext }).nyxoAuth!;
    const eventType = String(req.body?.eventType || '');
    const summary = String(req.body?.summary || '').trim().slice(0, 240);
    const detail = String(req.body?.detail || '').trim().slice(0, 600);
    const watchingTitle = String(req.body?.watchingTitle || '').trim().slice(0, 180);
    const watchingMeta = String(req.body?.watchingMeta || '').trim().slice(0, 180);

    const rec = vault.users[authCtx.uid];
    if (rec && eventType === 'watching' && watchingTitle) {
      rec.currentWatchingTitle = watchingTitle;
      rec.currentWatchingMeta = watchingMeta;
      rec.currentWatchingAt = Date.now();
      saveVault(vault);
    }

    if (
      summary &&
      ['search_miss', 'source_error', 'watching'].includes(eventType)
    ) {
      pushServerActivity({
        uid: authCtx.uid,
        username: authCtx.username,
        eventType: eventType as 'search_miss' | 'source_error' | 'watching',
        summary,
        detail: detail || undefined,
        deviceId: authCtx.deviceId,
        ip: getClientIp(req),
      });
    }

    res.json({ ok: true });
  });

  // ---------- Admin Dashboard Live Controls (Strictly Admin Only) ----------
  function requireAdminContext(req: Request, res: Response): AuthenticatedContext | null {
    const ctx = authenticateApiRequest(req);
    if (!ctx || ctx.role !== 'admin') {
      res.status(403).json({ error: 'هذا الإجراء متاح للأدمن فقط.' });
      return null;
    }
    return ctx;
  }

  app.get('/api/admin/overview', (req, res) => {
    if (!requireAdminContext(req, res)) return;
    const now = Date.now();
    const pendingOtps = Array.from(activeOtpChallenges.values())
      .filter((c) => !c.consumed && c.expiresAt > now && !isUidDeleted(c.uid))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((c) => ({
        challengeId: c.challengeId,
        uid: c.uid,
        username: c.username,
        requestType: c.requestType,
        deviceId: c.deviceId,
        deviceLabel: c.deviceLabel,
        ip: c.ip,
        code: c.code,
        attemptsLeft: c.attemptsLeft,
        createdAt: c.createdAt,
        expiresAt: c.expiresAt,
      }));

    const users = Object.values(vault.users)
      .filter((u) => !isUidDeleted(u.uid))
      .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));

    const tg = getTelegramCredentials();
    res.json({
      pendingOtps,
      users,
      activity: vault.activity.slice(0, 100),
      telegramConfigured: Boolean(tg.botToken && tg.chatId),
      telegramFromEnv: tg.fromEnv,
      telegramChatIdMasked: tg.chatId
        ? tg.chatId.length > 5
          ? `${tg.chatId.slice(0, 3)}***${tg.chatId.slice(-2)}`
          : tg.chatId
        : '',
      pinEnvConfigured: Boolean((process.env.ADMIN_PIN || '').trim()),
      sessionSecretConfigured: Boolean((process.env.SESSION_SECRET || '').trim()),
      serverlessRuntime: IS_SERVERLESS_RUNTIME,
      exportAvailable: fs.existsSync(path.resolve(process.cwd(), 'src')) && fs.existsSync(path.resolve(process.cwd(), 'package.json')),
    });
  });

  app.post('/api/admin/telegram-settings', async (req, res) => {
    if (!requireAdminContext(req, res)) return;
    const clear = Boolean(req.body?.clear);
    if (clear) {
      delete vault.telegramBotToken;
      delete vault.telegramChatId;
      saveVault(vault);
      res.json({ ok: true, configured: false });
      return;
    }

    const botToken = typeof req.body?.botToken === 'string' ? req.body.botToken.trim() : '';
    const chatId = typeof req.body?.chatId === 'string' ? req.body.chatId.trim() : '';
    const sendTest = Boolean(req.body?.test);

    const nextToken = botToken || (vault.telegramBotToken || '').trim();
    const nextChatId = chatId || (vault.telegramChatId || '').trim();

    if (!nextToken || nextToken.length < 15 || nextToken.length > 140) {
      res.status(400).json({ error: 'صيغة Telegram Bot Token غير صالحة.' });
      return;
    }
    if (!nextChatId || !/^[-0-9a-zA-Z_@]{3,64}$/.test(nextChatId)) {
      res.status(400).json({ error: 'صيغة Telegram Chat ID غير صالحة.' });
      return;
    }

    vault.telegramBotToken = nextToken;
    vault.telegramChatId = nextChatId;
    saveVault(vault);

    if (sendTest) {
      const result = await sendTelegramAlert('✅ <b>NYXO Admin</b>: تم ربط تنبيهات الـ OTP بنجاح!');
      res.json({ ok: result.ok, configured: true, tested: true, error: result.error });
      return;
    }

    res.json({ ok: true, configured: true });
  });

  app.post('/api/admin/otp/regenerate', async (req, res) => {
    if (!requireAdminContext(req, res)) return;
    const challengeId = typeof req.body?.challengeId === 'string' ? req.body.challengeId.trim() : '';
    const old = activeOtpChallenges.get(challengeId);
    const uid = old?.uid || (typeof req.body?.uid === 'string' ? req.body.uid.trim() : '');
    const username = old?.username || sanitizeUsernameInput(req.body?.username) || 'user';
    const requestType =
      old?.requestType || (req.body?.requestType === 'new_device' ? 'new_device' : 'signup');
    const deviceId = old?.deviceId || sanitizeDeviceId(req.body?.deviceId);
    const deviceLabel = old?.deviceLabel || sanitizeDeviceLabel(req.body?.deviceLabel);
    const ip = old?.ip || (typeof req.body?.ip === 'string' ? req.body.ip.trim().slice(0, 64) : 'unknown');
    const adminIdToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';

    if (!uid || !deviceId) {
      res.status(404).json({ error: 'الطلب غير موجود.' });
      return;
    }
    const fresh = await createOrReplaceOtpChallenge({
      uid,
      username,
      requestType,
      deviceId,
      deviceLabel,
      ip,
      callerIdToken: adminIdToken || undefined,
    });
    res.json({
      challenge: {
        challengeId: fresh.challengeId,
        jti: fresh.jti,
        uid: fresh.uid,
        username: fresh.username,
        requestType: fresh.requestType,
        deviceId: fresh.deviceId,
        deviceLabel: fresh.deviceLabel,
        ip: fresh.ip,
        code: fresh.code,
        attemptsLeft: fresh.attemptsLeft,
        createdAt: fresh.createdAt,
        expiresAt: fresh.expiresAt,
      },
    });
  });

  app.post('/api/admin/otp/reject', (req, res) => {
    if (!requireAdminContext(req, res)) return;
    const challengeId = typeof req.body?.challengeId === 'string' ? req.body.challengeId.trim() : '';
    const ch = activeOtpChallenges.get(challengeId);
    if (ch) {
      ch.consumed = true;
      burnedOtpJtis.set(ch.jti, ch.expiresAt + 300_000);
      activeOtpChallenges.delete(challengeId);
      pushServerActivity({
        uid: ch.uid,
        username: ch.username,
        eventType: 'otp_burned',
        summary: `Admin rejected OTP request for @${ch.username}`,
        deviceId: ch.deviceId,
        deviceLabel: ch.deviceLabel,
      });
    } else if (challengeId) {
      burnedOtpJtis.set(challengeId, Date.now() + 300_000);
    }
    res.json({ ok: true });
  });

  // Clean project archive (.zip) strictly for verified Admin — excludes secrets, node_modules, dist, debug clutter
  app.get('/api/admin/export-project', (req, res) => {
    if (!requireAdminContext(req, res)) return;

    const rootDir = process.cwd();
    if (
      !fs.existsSync(path.join(rootDir, 'src')) ||
      !fs.existsSync(path.join(rootDir, 'package.json'))
    ) {
      res.status(404).json({
        error: 'التصدير متاح من البيئة الكاملة للمشروع قبل النشر على Vercel.',
      });
      return;
    }

    const EXCLUDED_DIRS = new Set([
      'node_modules',
      'dist',
      'build',
      '.git',
      '.aistudio',
      '.vercel',
      'coverage',
    ]);
    const EXCLUDED_FILES = new Set([
      '.nyxo-security.json',
      'walkthrough.md',
      'nyxo-project.zip',
    ]);

    const filesToPack: Array<{ name: string; data: Buffer }> = [];
    let totalBytes = 0;
    const MAX_ARCHIVE_BYTES = 24 * 1024 * 1024;

    const walk = (dirPath: string, relPrefix: string): void => {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const name = entry.name;
        const abs = path.join(dirPath, name);
        const rel = relPrefix ? `${relPrefix}/${name}` : name;

        if (entry.isDirectory()) {
          if (EXCLUDED_DIRS.has(name)) continue;
          walk(abs, rel);
          continue;
        }
        if (!entry.isFile()) continue;
        if (
          EXCLUDED_FILES.has(name) ||
          (name.startsWith('.env') && name !== '.env.example') ||
          name.endsWith('.log') ||
          name.includes('.tmp.')
        ) {
          continue;
        }
        const stat = fs.statSync(abs);
        if (stat.size > 5 * 1024 * 1024) continue;
        totalBytes += stat.size;
        if (totalBytes > MAX_ARCHIVE_BYTES) {
          throw new Error('Project size exceeds export safety cap');
        }
        filesToPack.push({ name: `nyxo/${rel}`, data: fs.readFileSync(abs) });
      }
    };

    try {
      walk(rootDir, '');
      const localParts: Buffer[] = [];
      const centralParts: Buffer[] = [];
      let offset = 0;

      const calcCrc32 = (buf: Buffer): number => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) {
          c ^= buf[i];
          for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
          }
        }
        return (c ^ 0xffffffff) >>> 0;
      };

      for (const f of filesToPack) {
        const nameBuf = Buffer.from(f.name, 'utf8');
        const crc = calcCrc32(f.data);
        const compressed = deflateRawSync(f.data, { level: 6 });

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
        localHeader.writeUInt16LE(8, 8); // Deflate compression
        localHeader.writeUInt16LE(0, 10);
        localHeader.writeUInt16LE(0, 12);
        localHeader.writeUInt32LE(crc, 14);
        localHeader.writeUInt32LE(compressed.length, 18);
        localHeader.writeUInt32LE(f.data.length, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);
        localParts.push(localHeader, nameBuf, compressed);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(20, 4);
        centralHeader.writeUInt16LE(20, 6);
        centralHeader.writeUInt16LE(0x0800, 8);
        centralHeader.writeUInt16LE(8, 10);
        centralHeader.writeUInt16LE(0, 12);
        centralHeader.writeUInt16LE(0, 14);
        centralHeader.writeUInt32LE(crc, 16);
        centralHeader.writeUInt32LE(compressed.length, 20);
        centralHeader.writeUInt32LE(f.data.length, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(0, 30);
        centralHeader.writeUInt16LE(0, 32);
        centralHeader.writeUInt16LE(0, 34);
        centralHeader.writeUInt16LE(0, 36);
        centralHeader.writeUInt32LE(0, 38);
        centralHeader.writeUInt32LE(offset, 42);
        centralParts.push(centralHeader, nameBuf);

        offset += localHeader.length + nameBuf.length + compressed.length;
      }

      const centralSize = centralParts.reduce((acc, b) => acc + b.length, 0);
      const endRecord = Buffer.alloc(22);
      endRecord.writeUInt32LE(0x06054b50, 0);
      endRecord.writeUInt16LE(0, 4);
      endRecord.writeUInt16LE(0, 6);
      endRecord.writeUInt16LE(filesToPack.length, 8);
      endRecord.writeUInt16LE(filesToPack.length, 10);
      endRecord.writeUInt32LE(centralSize, 12);
      endRecord.writeUInt32LE(offset, 16);
      endRecord.writeUInt16LE(0, 20);

      const archiveBuf = Buffer.concat([...localParts, ...centralParts, endRecord]);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="nyxo-project.zip"');
      res.setHeader('Cache-Control', 'no-store');
      res.send(archiveBuf);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'تعذر تجهيز ملف المشروع.',
      });
    }
  });

  const hydrateAdminTargetUserRecord = (
    uid: string,
    rawUsername: unknown,
    rawDevices: unknown,
    fallbackStatus: UserStatus = 'pending'
  ): ServerUserRecord | null => {
    const cleanUsername = sanitizeUsernameInput(rawUsername);
    if (!cleanUsername) return null;
    const now = Date.now();
    const trustedDevices: TrustedDeviceRecord[] = Array.isArray(rawDevices)
      ? rawDevices
          .slice(0, 20)
          .map((d) => {
            const devId =
              d && typeof d === 'object' && 'deviceId' in d
                ? sanitizeDeviceId((d as { deviceId?: unknown }).deviceId)
                : '';
            if (!devId) return null;
            const label =
              d && typeof d === 'object' && 'label' in d
                ? sanitizeDeviceLabel((d as { label?: unknown }).label)
                : 'Trusted Device';
            return {
              deviceId: devId,
              label,
              approvedAt: now,
              lastSeenAt: now,
            };
          })
          .filter((x): x is TrustedDeviceRecord => Boolean(x))
      : [];
    const created: ServerUserRecord = {
      uid,
      username: cleanUsername,
      role: 'user',
      status: fallbackStatus,
      trustEpoch: 1,
      trustedDevices,
      lastSeenAt: now,
    };
    vault.users[uid] = created;
    return created;
  };

  app.post('/api/admin/users/status', (req, res) => {
    const adminCtx = requireAdminContext(req, res);
    if (!adminCtx) return;
    const uid = typeof req.body?.uid === 'string' ? req.body.uid.trim() : '';
    const status = req.body?.status as UserStatus;
    if (!uid || !['pending', 'approved', 'banned'].includes(status)) {
      res.status(400).json({ error: 'حالة المستخدم المطلوبة غير صالحة.' });
      return;
    }
    if (uid === adminCtx.uid) {
      res.status(403).json({ error: 'لا يمكن تغيير حالة حساب الأدمن الحالي.' });
      return;
    }
    if (isUidDeleted(uid)) {
      res.status(404).json({ error: 'تم حذف هذا المستخدم بالفعل.' });
      return;
    }
    let rec: ServerUserRecord | undefined = vault.users[uid];
    if (!rec) {
      if (req.body?.role === 'admin') {
        res.status(403).json({ error: 'لا يمكن تعديل حالة حساب الإدارة.' });
        return;
      }
      rec =
        hydrateAdminTargetUserRecord(
          uid,
          req.body?.username,
          req.body?.trustedDevices,
          status === 'approved' ? 'banned' : 'pending'
        ) || undefined;
    }
    if (!rec) {
      res.status(404).json({ error: 'المستخدم غير موجود.' });
      return;
    }
    if (rec.role === 'admin') {
      res.status(403).json({ error: 'لا يمكن تعديل حالة حساب الإدارة.' });
      return;
    }
    const prevStatus = rec.status;
    rec.status = status;
    if (status === 'banned') {
      rec.trustEpoch += 1;
      for (const [id, c] of activeOtpChallenges.entries()) {
        if (c.uid === uid) {
          c.consumed = true;
          activeOtpChallenges.delete(id);
        }
      }
      pushServerActivity({
        uid,
        username: rec.username,
        eventType: 'user_banned',
        summary: `Admin banned @${rec.username}`,
      });
    } else if (status === 'approved') {
      pushServerActivity({
        uid,
        username: rec.username,
        eventType: prevStatus === 'banned' ? 'user_unbanned' : 'user_approved',
        summary:
          prevStatus === 'banned'
            ? `Admin unbanned @${rec.username}`
            : `Admin approved @${rec.username}`,
      });
    }
    saveVault(vault, true);
    res.json({ ok: true, user: rec });
  });

  app.post('/api/admin/devices/revoke', (req, res) => {
    const adminCtx = requireAdminContext(req, res);
    if (!adminCtx) return;
    const uid = typeof req.body?.uid === 'string' ? req.body.uid.trim() : '';
    const deviceId =
      sanitizeDeviceId(req.body?.deviceId) ||
      (typeof req.body?.deviceId === 'string' ? req.body.deviceId.trim().slice(0, 128) : '');
    if (!uid || !deviceId) {
      res.status(400).json({ error: 'معرّف المستخدم والجهاز مطلوبان.' });
      return;
    }
    if (uid === adminCtx.uid) {
      res.status(403).json({ error: 'لا يمكن سحب جهاز حساب الأدمن الحالي.' });
      return;
    }
    if (isUidDeleted(uid)) {
      res.status(404).json({ error: 'تم حذف هذا المستخدم بالفعل.' });
      return;
    }
    let rec: ServerUserRecord | undefined = vault.users[uid];
    if (!rec) {
      if (req.body?.role === 'admin') {
        res.status(403).json({ error: 'لا يمكن سحب جهاز حساب الإدارة.' });
        return;
      }
      rec =
        hydrateAdminTargetUserRecord(
          uid,
          req.body?.username,
          req.body?.trustedDevices,
          'approved'
        ) || undefined;
    }
    if (!rec) {
      res.status(404).json({ error: 'المستخدم غير موجود.' });
      return;
    }
    if (rec.role === 'admin') {
      res.status(403).json({ error: 'لا يمكن سحب جهاز حساب الإدارة.' });
      return;
    }
    rec.trustedDevices = rec.trustedDevices.filter((d) => d.deviceId !== deviceId);
    rec.deviceEpochs = rec.deviceEpochs || {};
    rec.revokedDevices = rec.revokedDevices || {};
    rec.deviceEpochs[deviceId] = getEffectiveDeviceEpoch(rec, deviceId) + 1;
    rec.revokedDevices[deviceId] = Date.now();
    for (const [id, c] of activeOtpChallenges.entries()) {
      if (c.uid === uid && c.deviceId === deviceId) {
        c.consumed = true;
        burnedOtpJtis.set(c.jti, c.expiresAt + 300_000);
        activeOtpChallenges.delete(id);
      }
    }
    saveVault(vault, true);
    pushServerActivity({
      uid,
      username: rec.username,
      eventType: 'device_revoked',
      summary: `Admin kicked/revoked device ${deviceId.slice(0, 12)} for @${rec.username}`,
      deviceId,
    });
    res.json({ ok: true, user: rec });
  });

  app.post('/api/admin/users/delete', (req, res) => {
    const adminCtx = requireAdminContext(req, res);
    if (!adminCtx) return;
    const uid = typeof req.body?.uid === 'string' ? req.body.uid.trim() : '';
    if (!uid || !/^[a-zA-Z0-9_-]{1,128}$/.test(uid)) {
      res.status(400).json({ error: 'معرّف المستخدم غير صالح.' });
      return;
    }
    if (uid === adminCtx.uid) {
      res.status(403).json({ error: 'لا يمكن حذف حساب الأدمن الحالي.' });
      return;
    }
    const rec = vault.users[uid];
    if (rec?.role === 'admin' || req.body?.role === 'admin') {
      res.status(403).json({ error: 'لا يمكن حذف حساب الإدارة.' });
      return;
    }
    const targetUsername =
      rec?.username || sanitizeUsernameInput(req.body?.username) || uid.slice(0, 12);
    delete vault.users[uid];
    vault.deletedUids = vault.deletedUids || {};
    vault.deletedUids[uid] = Date.now();
    for (const [id, c] of activeOtpChallenges.entries()) {
      if (c.uid === uid) {
        c.consumed = true;
        burnedOtpJtis.set(c.jti, c.expiresAt + 300_000);
        activeOtpChallenges.delete(id);
      }
    }
    pushServerActivity({
      uid,
      username: targetUsername,
      eventType: 'user_deleted',
      summary: `Admin deleted user @${targetUsername}`,
    });
    saveVault(vault, true);
    res.json({ ok: true, deletedUid: uid });
  });
}
