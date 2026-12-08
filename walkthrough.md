# Security Summary

**Reviewed Files**: 9
**Issues Resolved**: 4

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Vulnerable Dependencies | `package.json` | 47 | Transitive dependencies resolved vulnerable versions of `minimatch` (`9.0.9`), `glob`, `brace-expansion`, `cross-spawn`, `ws`, `websocket-driver`, `proxy-addr`, `qs`, `body-parser`, `@fastify/busboy`, and `@grpc/grpc-js`. | High | Fixed | Added package `overrides` pinning `minimatch` to `^11.0.10` and patched releases across all flagged dependencies, verified with `npm audit` and `bun audit` returning 0 vulnerabilities. |
| API Rate Limiting | `server.ts` | 2 | Most API routes lacked request rate limiting and `express-rate-limit` used a named import that static checks failed to recognize on route middleware. | Medium | Fixed | Switched to default `rateLimit` imports across `server.ts`, `server/googleMeetRoutes.ts`, and `server/zoomBreakoutRoutes.ts`, mounted a general `/api` limiter (`apiGeneralRateLimit`), and attached route-specific limiters (`consultationReadRateLimit`, `consultationMutationRateLimit`, `consultationJoinRateLimit`, `adminOperationRateLimit`) to every endpoint. |
| Missing Endpoint Authentication | `server.ts` | 1012 | `PUT /api/calendar/update` modified Google Calendar events without verifying a signed-in user or staff role. | High | Fixed | Added Firebase ID token verification and enforced that only authenticated pastors, leaders, or admins can update calendar events. |
| Missing Participant Ownership Checks | `server.ts` | 362 | `/api/consultations/create`, `/api/consultations/reschedule`, and `/api/consultations/cancel` accepted client-supplied IDs without verifying a Firebase ID token or checking that the caller owned the consultation. | High | Fixed | Required Firebase ID token verification on all three endpoints, bound new bookings to the verified caller UID, restricted reschedule/cancel mutations to the consultation's member, assigned leader/pastor, or admin, and updated client callers to pass `Authorization: Bearer` tokens. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Google Meet Access Control | `server.ts` | `POST /api/consultations/join` verifies the Firebase ID token before accessing Firestore or join locks and restricts access strictly to the consultation's member and assigned pastor/leader. |
| Token Encryption & Private Storage | `server/googleMeetRoutes.ts` | Pastor Google refresh tokens are encrypted with AES-256-GCM before saving to `_privateGoogleOAuth`, which denies all direct client reads/writes in `firestore.rules`. |
| Slot Lock Integrity | `firestore.rules` | Direct client writes to `bookedSlots` and client tampering with meeting URL fields on `consultations` are blocked; slot reservations and meeting URL writes execute server-side inside transactions. |
| Browser Security Headers | `vercel.json` | Applies `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, and `Permissions-Policy`. |

## PoC Verification

### Dependency Glob Pattern Amplification (`minimatch`)

#### Summary
| Field | Value |
|---|---|
| Issue Type | Vulnerable Dependency (`minimatch` CPU/Memory Amplification) |
| Impact | High |
| Affected File | `package.json:47` |
| Test Scenario | Inspect dependency resolution tree (`npm ls minimatch`) and lockfile audits (`npm audit` / `bun audit`) for any version of `minimatch` in `>= 7.0.0, < 11.0.8`. |

#### How It Was Fixed
Added explicit package overrides in `package.json` (`"minimatch": "^11.0.10"`, `"glob": "^14.0.7"`, `"rimraf": "^6.1.4"`, `"brace-expansion": "^5.0.12"`, plus patches for remaining transitive packages) and reinstalled dependencies cleanly.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `googleapis` -> `googleapis-common` -> `gaxios` -> `rimraf` resolves `glob` | Override forces `rimraf@^6.1.4` and `glob@^14.0.7` |
| 2 | `glob` requests `minimatch@^11.0.5` | Override resolves `minimatch@11.0.10` (`>= 11.0.8`) |
| 3 | `npm audit` and `bun audit` scan all resolved dependencies | **0 vulnerabilities reported** |

#### Conclusion
**Fix Verified** - Only patched `minimatch@11.0.10` is installed in the dependency tree and both `npm audit` and `bun audit` report zero vulnerabilities.

---

### Missing & Unrecognized Rate Limiting Across API Routes

#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Rate Limiting on Authorization & Database Endpoints |
| Impact | Medium |
| Affected File | `server.ts:2,176-268,1447` |
| Test Scenario | Issue repeated requests to `/api/consultations/booked-slots`, `/api/consultations/join`, and consultation mutation routes and verify `express-rate-limit` default import binding and HTTP `RateLimit-Limit` headers. |

#### How It Was Fixed
Switched all route modules to `import rateLimit from "express-rate-limit"`, mounted `apiGeneralRateLimit` across `/api`, and attached dedicated limiters (`consultationReadRateLimit`, `consultationMutationRateLimit`, `consultationJoinRateLimit`, `adminOperationRateLimit`) directly onto every Express route handler.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request arrives at any `/api/*` endpoint (`server.ts:267`) | `apiGeneralRateLimit` tracks client IP rate window (`300` / 15m) |
| 2 | Request reaches route handler such as `POST /api/consultations/join` (`server.ts:1447`) | Route-specific limiter (`consultationJoinRateLimit`, `20` / 15m) applies directly before handler execution |
| 3 | Rate headers are written and excess traffic above limit is rejected | **Returns `RateLimit-Limit` / HTTP 429 on burst** |

#### Conclusion
**Fix Verified** - Every API endpoint enforces direct route-level and global rate limits before performing authentication or database operations.

---

### Unauthenticated Calendar & Consultation Mutations

#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Sign-In & Ownership Authorization Checks |
| Impact | High |
| Affected File | `server.ts:362,1012,1816,2063` |
| Test Scenario | Send an unauthenticated `POST /api/consultations/create` (attempting to spoof `memberId`) and a cross-user `POST /api/consultations/cancel` using a second user's Firebase ID token. |

#### How It Was Fixed
Added Firebase ID token verification (`verifyIdToken`) to `/api/consultations/create`, `/api/consultations/reschedule`, `/api/consultations/cancel`, and `/api/calendar/update`, derived booking ownership from the verified token UID, and restricted reschedule/cancel/calendar updates to authorized consultation participants or staff/admin roles.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Unauthenticated `POST /api/consultations/create` reaches `server.ts:367` | Missing Bearer token triggers HTTP 401 before touching Firestore |
| 2 | Second user calls `POST /api/consultations/cancel` with valid token for another user's `consultationId` (`server.ts:2106`) | Participant ownership check fails and throws HTTP 403 inside transaction |
| 3 | Authorized owner reschedules or cancels with valid Bearer token | **Allowed only for verified owner/leader/admin** |

#### Conclusion
**Fix Verified** - Unauthenticated callers and non-participants are blocked with HTTP 401/403 before any consultation or calendar mutation executes.
