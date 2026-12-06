# Security Summary

**Reviewed Files**: 5 (`server.ts`, `server/authSecurity.ts`, `server/mediaDiscovery.ts`, `firestore.rules`, `package.json`)
**Issues Resolved**: 7

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Rate-Limit Header Bypass | `server/authSecurity.ts` | 162, 348, 943 | Client-supplied `X-Forwarded-For` values allowed rotating headers to bypass IP rate limits on OTP and authentication routes. | High | Fixed | Removed raw `X-Forwarded-For` header parsing in `getClientIp`, normalized `req.ip`, and enforced multi-key rate limits (`IP` + `deviceId` + `challengeId`) across auth, OTP, and PIN routes. |
| Event-Loop & Disk DoS | `server/authSecurity.ts` | 137, 173 | Synchronous file writes ran on every blocked request, log event, and session refresh, allowing request floods to stall the Node.js event loop. | High | Fixed | Replaced hot-path synchronous disk writes with coalesced atomic async persistence (`fs.promises.writeFile` + atomic rename) and added a 15s per-IP cooldown for repeated block logs. |
| Proxy Redirect & IPv6 SSRF | `server.ts` | 113, 404 | Stream and subtitle proxies used `redirect: 'follow'` and missed IPv4-mapped IPv6 (`::ffff:`), ULA (`fc00::/7`), link-local (`fe80::/10`), CGNAT, and obfuscated numeric/hex hosts. | High | Fixed | Hardened `parseSafeExternalHttpUrl` and implemented `fetchUpstreamWithRetry` with `redirect: 'manual'`, validating every redirect hop before connecting. |
| Search-Link SSRF & Empty Query Crash | `server/mediaDiscovery.ts` | 206, 4394 | Empty/whitespace inputs caused `undefined.trim()` TypeErrors, and internal/loopback URLs pasted into discovery returned playable embed items. | Medium | Fixed | Added early empty-query validation, `isSafeExternalTargetUrl` filtering with manual redirect checking, and blocked private/internal URLs from media discovery responses. |
| Memory Exhaustion / Archive Bomb | `server.ts` & `server/mediaDiscovery.ts` | 175, 542, 7110 | Proxy and subtitle handlers buffered unbounded upstream responses (`arrayBuffer()`) and decompressed `.zip`/`.gz` subtitles without output size limits. | High | Fixed | Added streaming byte-capped buffering (`readResponseBufferCapped` at 4–6 MB) and enforced `maxOutputLength` on `inflateRawSync` and `gunzipSync`. |
| Host Header Injection | `server.ts` | 877 | The Chrome extension download endpoint embedded raw `X-Forwarded-Host` and `X-Forwarded-Proto` headers inside generated JavaScript. | Medium | Fixed | Validated protocol (`http`/`https`) and hostname against a strict allowlist regex before building `NYXO_ORIGIN`. |
| Error Detail Leakage | `server.ts` | 1054 | Malformed JSON payloads triggered Express default HTML error output including parser details. | Low | Fixed | Added Express error-handling middleware returning localized JSON 400/413/500 responses with zero stack traces. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Firebase ID Token & Admin Access | `server/authSecurity.ts` | Verifies RS256 signatures against Google public x509 certificates (`securetoken@system.gserviceaccount.com`), checks project audience/issuer/expiry, and restricts admin endpoints strictly to `3rapix@gmail.com` plus scrypt PIN verification and HttpOnly HMAC device binding. |
| Injection & Payload Sanitization | `server/authSecurity.ts` | `sanitizePayloadMiddleware` rejects null bytes, strings >8000 chars, arrays >200 items, deep nesting (>6 levels), prototype-pollution keys (`__proto__`, `constructor`, `prototype`), and NoSQL `$` operators using own-property inspection. |
| CSRF Defense | `server/authSecurity.ts` | Mutating `/api/*` requests require custom `X-Requested-With: NYXO` or JSON content-type with matching origin, blocking `text/plain` and cross-origin form POSTs. |
| Firestore Access Rules | `firestore.rules` | Enforces per-user document ownership (`request.auth.uid == uid`), verified admin identity for moderation/security documents, and schema-checked non-privileged self-registration. |
| Dependency Audit | `package.json` | Read-only audit (`bun audit`) identified only transitive advisories in unused Realtime Database (`websocket-driver`) and server gRPC (`@grpc/grpc-js`) subpackages; neither runtime path is exposed or invoked by the server. |

---

## PoC Verification

### 1. OTP Rate-Limit Bypass via `X-Forwarded-For` Rotation

#### Summary
| Field | Value |
|---|---|
| Issue Type | Rate-Limit Bypass on Verification Endpoint |
| Impact | High |
| Affected File | `server/authSecurity.ts:162,348,950` |
| Test Scenario | Sequential `POST /api/auth/otp/verify` requests sending forged rotating `X-Forwarded-For: 203.0.113.<N>` headers with `challengeId: "ch_test"` and `deviceId: "device_1234567890"`. |

#### How It Was Fixed
Removed raw `X-Forwarded-For` trust from `getClientIp` and upgraded `createRateLimiter` to enforce multi-key sliding windows (`IP`, `deviceId`, and `challengeId`) simultaneously.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Requests arrive at `POST /api/auth/otp/verify` with randomized `X-Forwarded-For` headers | `otpVerifyLimiter` intercepts request |
| 2 | `keysFn` computes `["ip:...", "dev:device_1234567890", "ch:ch_test"]` at `server/authSecurity.ts:959` | Shared device & challenge keys remain identical across spoofed IPs |
| 3 | Request #9 exceeds `maxRequests: 8` on the `dev:`/`ch:` bucket (`server/authSecurity.ts:386`) | **Blocked with HTTP 429 & `Retry-After` (Verified live)** |

#### Conclusion
**Fix Verified** - Rotating `X-Forwarded-For` headers can no longer bypass OTP, login, or Admin PIN brute-force rate limits.

### 2. Redirect & IPv4-Mapped IPv6 SSRF in Proxy and Discovery Links

#### Summary
| Field | Value |
|---|---|
| Issue Type | Server-Side Request Forgery (SSRF) |
| Impact | High |
| Affected File | `server.ts:113,404` & `server/mediaDiscovery.ts:206,4408` |
| Test Scenario | Submitting `http://127.0.0.1:3000/secret`, `http://169.254.169.254/latest/meta-data/`, `http://[::1]:3000/`, `http://[::ffff:127.0.0.1]:3000/`, or an external URL returning `302` to a loopback/metadata host. |

#### How It Was Fixed
Expanded `parseSafeExternalHttpUrl` and `isSafeExternalTargetUrl` to decode/block IPv4-mapped IPv6, IPv6 ULA/link-local, CGNAT, and numeric/hex hosts, and replaced automatic `fetch` redirect following with manual hop-by-hop validation.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Test URL enters `parseSafeExternalHttpUrl` / `_discoverMediaImpl` | URL parsed and host normalized |
| 2 | `v4MappedDotted` / private prefix check matches loopback or cloud metadata IP (`server.ts:132-167`, `server/mediaDiscovery.ts:212-233`) | Rejected immediately before any network fetch |
| 3 | Any `3xx` `Location` header in `fetchUpstreamWithRetry` (`server.ts:427-436`) is re-checked via `parseSafeExternalHttpUrl` | **Unsafe target blocked cleanly** |

#### Conclusion
**Fix Verified** - Loopback, IPv6-mapped loopback, cloud metadata, and open-redirect SSRF vectors are blocked across both media proxies and discovery link parsing.

### 3. Prototype Pollution, NoSQL Operators, and Malformed JSON Handling

#### Summary
| Field | Value |
|---|---|
| Issue Type | Payload Injection & Error Detail Exposure |
| Impact | Medium |
| Affected File | `server/authSecurity.ts:290` & `server.ts:1054` |
| Test Scenario | Sending `{"__proto__":{"admin":true}}`, `{"$gt":""}`, null bytes, >6 nested objects, >8KB strings, >200-element arrays, `' OR 1=1--`, `<script>alert(1)</script>`, and truncated JSON (`{"query": broken_json`). |

#### How It Was Fixed
Checked `Object.getOwnPropertyNames` recursively in `inspectValueSafety` and added an Express error handler that maps `entity.parse.failed` to a clean Arabic JSON 400 error without stack traces.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Malformed JSON hits `express.json()` and routes to global error middleware (`server.ts:1054-1059`) | Returns clean JSON HTTP 400 with no `SyntaxError` stack |
| 2 | Malicious JSON objects reach `sanitizePayloadMiddleware` (`server/authSecurity.ts:290-324`) | Own-property inspection catches `__proto__` / `$gt` / null bytes / excess depth or length |
| 3 | Auth regex validator `isSuspiciousAuthInput` catches SQLi/XSS username patterns (`server/authSecurity.ts:971`) | **All rejected with HTTP 400 (Verified live)** |

#### Conclusion
**Fix Verified** - All tested injection, prototype pollution, fuzz, and malformed JSON payloads are rejected safely without server errors or information leakage.
