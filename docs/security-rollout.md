# Atlas security rollout

The backend remains the sole authority for authentication and competitor access.
Do not deploy the new frontend alone against the previous backend in production.
Deploy the backend and frontend in the same maintenance window; users will
need to sign in once because legacy signed sessions are intentionally rejected.
Existing user accounts, passwords, permissions, games and scans are retained.

## Session and transport

- Opaque random session tokens are stored only as SHA-256 hashes in PostgreSQL.
  Admin sessions expire after 24 hours, readers after 7 days. Logout revokes
  the session. Password/permission changes invalidate the user's sessions.
  The bounded server-side auth cache can delay changes in another process by
  at most five seconds; local mutations evict immediately.
- Direct cross-origin Vercel/tunnel deployments still use bearer tokens. To
  remove JavaScript access to the credential, configure a same-origin, HTTPS
  /api proxy to the backend, verify that it does not cache authenticated
  responses, set FRONTEND_URL to the real frontend origin, and set
  VITE_ATLAS_SAME_ORIGIN=true at frontend build time. Then test sign-in,
  refresh, sign-out, password changes, storage isolation and scans. Cookies
  are HttpOnly, SameSite=Strict, Secure in production. Never enable cookie
  mode before the proxy is routing /api rather than the SPA fallback.
- Existing ATLAS_SESSION_SECRET remains required in production during rollout.
  Let users sign in again rather than copying legacy credentials between
  browsers. Do not share browser profiles between accounts.
- Set ATLAS_TRUST_PROXY_HOPS only to the verified, fixed trusted proxy hop
  count. Otherwise the server uses the connection IP. Rate limits are
  process-local; deploy a shared limiter at the edge before horizontal scaling.
- To enable administrator MFA, supply ATLAS_ADMIN_TOTP_SECRETS in backend
  secret storage as a JSON object mapping lowercase administrator usernames
  to independently generated base32 authenticator secrets. Enroll each admin
  beforehand, test a secondary recovery administrator, and never commit the
  values or include them in screenshots. The frontend prompts for an
  authenticator code when needed. MFA is optional until configured.
- Audit rows record actor id, action, route and status, not request bodies or
  credentials. Arrange retention and private access with the database owner.

## Database

Atlas uses a direct server-side PostgreSQL connection and application-level
permissions, not Supabase browser authentication. The Supabase Data API must
not be a second path around those permissions. Before enabling or revoking
any privileges on existing tables, inventory public tables/views/functions,
client integrations and the backend database role. Enable RLS on Atlas-owned
tables without public policies; remove anon/authenticated grants where the
backend is the only consumer. Review security-definer functions and storage.
Do not revoke the connection role, change database schema ownership, or
rotate the connection password without staging and a recovery plan.

New auth tables use RLS without public policies. Verify the production
connection role owns these tables (or is a deliberate privileged backend role).
Test the authenticated backend after any RLS migration. Use the Supabase
Security Advisor, and explicitly test anon/authenticated access to auth and
catalog tables with non-privileged test roles.

## Verification

- Check user and admin sign-in, session refresh, logout, password change,
  revoked users and permissions. Verify each enabled tab and a restricted
  competitor using a representative user.
- Confirm protected routes return 401 anonymously, 403 to unauthorized users
  and 200 for permitted readers; compare scoped counts with admin data.
- Confirm lookup saves can only use an authorized destination, and admin scan
  controls still work; verify both stores, summary and collections.
- Review CSP report-only violations before enforcing CSP. Review npm audit
  findings rather than blindly applying breaking dependency upgrades.
- Never place Supabase service keys or database strings in VITE_* variables.
  Enable repository secret scanning and push protection if available, inspect
  historical exposures, and rotate any credential actually exposed.
