# Deployment guide — Hostinger VPS (alongside RapidRoomz Core)

This guide installs the Node supplier gateway on the **Hostinger VPS that already runs RapidRoomz
Core**, and switches Core's RateHawk traffic from the Laravel `supplier-engine/ratehawk` service to
it. It covers the **sandbox** (reviewer/certification) stack first. Production follows the same steps
later, but only after written ETG certification and the owner's go-live approval (section 13).

> **Rules for this server.** It is shared with live production (`rapidroomz.com`).
> - Change only the units, files and databases named here.
> - Do not restart Apache, `rapidroomz-fpm`, production queue workers or production MySQL settings.
> - Take a Hostinger snapshot first.
> - Keep secrets out of shell history, tickets and chat.
> - Get the owner's approval before section 4. Sections 1–3 only read.

---

## 0. What changes

The VPS layout below comes from `ePorichoy/rapidroomz-ecosystem` (`infrastructure/`,
`supplier-engine/ratehawk/deploy/`). Confirm it in the preflight (section 2).

```
BEFORE
Core sandbox FPM (rapidroomz-sandbox-fpm, PrivateNetwork, AF_UNIX only)
   │ HTTP over UDS  /run/rapidroomz-ratehawk-http/api.sock   Host: ratehawk-internal.local
   ▼
haproxy-ratehawk-gateway.service   (/etc/haproxy/ratehawk-gateway.cfg, user rr_rh_gw)
   │ FastCGI over UDS  /run/rapidroomz-ratehawk-fpm/php-fpm.sock
   ▼
php8.3-fpm-ratehawk-sandbox  →  /var/www/rapidroomz-ratehawk-sandbox (Laravel)
rapidroomz-ratehawk-sandbox-worker / -scheduler  ──events──►  Core inbox socket (group rr_uds_rh_to_core)
   └─ RateHawk via socat tunnel socket (RATEHAWK_TUNNEL_SOCKET)

AFTER
Core sandbox FPM                         (unchanged, .env unchanged)
   │ /run/rapidroomz-ratehawk-http/api.sock                       (unchanged socket, Host, allowlist)
   ▼
haproxy-ratehawk-gateway.service         (only the backend changes: FastCGI → HTTP over UDS)
   │ /run/rapidroomz-supplier-sandbox/gateway.sock
   ▼
rapidroomz-supplier-gateway@sandbox      (Node, /opt/rapidroomz-supplier/sandbox/current)
rapidroomz-supplier-worker@sandbox       ──events──►  same Core inbox socket (same group)
   └─ RateHawk over direct HTTPS from the VPS IP (already allowlisted with ETG)
MySQL: new schema rapidroomz_supplier_sandbox (Core's and the old engine's schemas untouched)
```

Why it is built this way:

- Core accepts only `/run/rapidroomz-ratehawk-http/api.sock`; `ReconcileSupplierBookingsCommand`
  refuses any other socket. Keeping the HAProxy frontend means **no Core change at all**, and the
  switch and its rollback are one HAProxy reload each.
- The gateway reads the same secrets as the old engine (`INTERNAL_API_CORE_*`,
  `INTERNAL_API_OUTBOUND_*`, `RATEHAWK_KEY_ID`/`RATEHAWK_API_KEY`), so Core's `.env` stays as it is.
- **One difference:** the Node gateway reaches RateHawk over normal outbound HTTPS. It does not
  support the socat tunnel socket. Its units therefore allow `AF_INET`/`AF_INET6`, where the old
  workers ran with `PrivateNetwork=yes`. Traffic leaves from the same VPS IP as the tunnel does.

---

## 1. Before you start

- [ ] Owner approval for a sandbox-only change, with a maintenance window (bookings pause about 10 minutes).
- [ ] hPanel → **VPS → Snapshots → Create snapshot**. Hostinger keeps one snapshot; note its time.
- [ ] SSH as a sudo user. The commands below assume `sudo -i`.
- [ ] A release tarball of this repository (section 5), built from a commit that passed `npm test`.
- [ ] Access to the old engine's `.env` (`/var/www/rapidroomz-ratehawk-sandbox/.env`), to copy secrets.

---

## 2. Read-only preflight

Record each output in the change log. Change nothing yet.

```bash
# OS, tools
lsb_release -ds; uname -r
command -v node && node -v            # existing Node? (Core's build tooling may use it)
haproxy -v | head -1                  # expect 2.8 LTS
mysql --version
ufw status verbose 2>/dev/null | head -20

# Current RateHawk path (the units the old engine uses)
systemctl status --no-pager haproxy-ratehawk-gateway.service php8.3-fpm-ratehawk-sandbox.service \
  rapidroomz-ratehawk-sandbox-worker.service rapidroomz-ratehawk-sandbox-scheduler.timer | grep -E '●|Active'
systemctl cat haproxy-ratehawk-gateway.service       # ExecStart, -f path, sandboxing
ls -l /run/rapidroomz-ratehawk-http/api.sock          # expect rr_rh_gw:rr_uds_core_to_rh 0660
getent group rr_uds_core_to_rh rr_uds_rh_to_core rr_rh_gw

# Live HAProxy config vs the repo copy (the VPS may hold local changes; keep them in the new file)
sha256sum /etc/haproxy/ratehawk-gateway.cfg
diff <(curl -fsSL https://raw.githubusercontent.com/ePorichoy/rapidroomz-ecosystem/main/supplier-engine/ratehawk/deploy/haproxy/ratehawk-gateway.cfg 2>/dev/null) \
     /etc/haproxy/ratehawk-gateway.cfg || true      # or diff against your local checkout

# Values the gateway must reuse (prints names only; open the file to read the values)
grep -oE '^(INTERNAL_API_[A-Z_]+|CORE_INTERNAL_API_[A-Z_]+|CORE_INTERNAL_ALLOWED_ORIGINS|RATEHAWK_(ENVIRONMENT|SUPPLIER_ACCOUNT|KEY_ID|API_KEY|TUNNEL_SOCKET|CORPORATE_[A-Z_]+)|DB_DATABASE)=' \
  /var/www/rapidroomz-ratehawk-sandbox/.env
# Core side: confirm what Core sends
grep -oE '^(USE_STANDALONE_RATEHAWK_ADAPTER|RATEHAWK_ENV|RATEHAWK_SUPPLIER_ACCOUNT|RATEHAWK_INTERNAL_API_(ORIGIN|SOCKET|TRANSPORT)|INTERNAL_API_RATEHAWK_KEY_ID)=.*' \
  /var/www/rapidroomz-sandbox/.env

# Where the old tunnel goes (confirms RateHawk egress from this VPS IP)
systemctl list-units --all | grep -i -E 'ratehawk.*tunnel|tunnel.*ratehawk'
curl -s https://api.ipify.org; echo     # public egress IP; it must be on ETG's allowlist
```

Stop and ask if any of these is true:

- Core does not use `RATEHAWK_INTERNAL_API_SOCKET=/run/rapidroomz-ratehawk-http/api.sock` or does not
  send `Host: ratehawk-internal.local` (Core's `RATEHAWK_INTERNAL_API_ORIGIN` must be
  `http://ratehawk-internal.local`).
- `RATEHAWK_ENV` is not `sandbox`.
- The live HAProxy file has changes that are not in the repo copy.

---

## 3. Check the old engine can be drained

Find the old engine's database name (`DB_DATABASE` in its `.env`), then:

```sql
-- Attempts not yet terminal in the Laravel engine (must be 0 at cut-over time, section 9)
SELECT state, COUNT(*) FROM <old_db>.ratehawk_booking_attempts
WHERE state NOT IN ('supplier_confirmed','definitively_rejected','cancelled') GROUP BY state;
-- Events not yet delivered to Core
SELECT status, COUNT(*) FROM <old_db>.ratehawk_outbox_events GROUP BY status;
```

Old attempt records are **not migrated**. After the switch, Core's status and cancel calls go to the
new gateway, which does not know old `attempt_reference`s. Orders themselves stay retrievable through
`bookings/retrieve`, because both use the same ETG account.

---

## 4. Install Node.js 22 and create users (approved change starts here)

```bash
# Node 22 LTS from NodeSource. If `node -v` already shows >= 22.15, skip this.
# If Core's build scripts rely on an older system Node, tell the owner first.
curl -fsSL https://deb.nodesource.com/setup_22.x -o /root/nodesource_setup_22.sh
less /root/nodesource_setup_22.sh          # review before running
bash /root/nodesource_setup_22.sh && apt-get install -y nodejs
node -v                                     # >= v22.15 (zstd dumps need it; minimum 22.12)
test -x /usr/bin/node && echo ok            # the units call /usr/bin/node

# Dedicated service user (no login, no home)
useradd --system --no-create-home --shell /usr/sbin/nologin rrz-supplier-sandbox
# HAProxy's runtime user must reach the Node socket (socket is rrz-supplier-sandbox:rrz-supplier-sandbox 0660)
usermod -aG rrz-supplier-sandbox rr_rh_gw
```

---

## 5. Upload a release

Build the tarball on your machine. The repository may be private, so do not put tokens on the VPS:

```bash
# local machine, in a clean checkout of the commit to deploy
git status --short            # must be empty
npm ci && npm test            # must pass
REL=$(date -u +%Y%m%d%H%M)-$(git rev-parse --short HEAD)
git archive --format=tar.gz -o rr-supplier-$REL.tar.gz HEAD
sha256sum rr-supplier-$REL.tar.gz
scp rr-supplier-$REL.tar.gz <user>@<vps>:/tmp/
```

On the VPS:

```bash
REL=<same value>
sha256sum /tmp/rr-supplier-$REL.tar.gz          # compare with the local hash
install -d -m 0755 /opt/rapidroomz-supplier/sandbox/releases/$REL
tar -xzf /tmp/rr-supplier-$REL.tar.gz -C /opt/rapidroomz-supplier/sandbox/releases/$REL
cd /opt/rapidroomz-supplier/sandbox/releases/$REL
npm ci --omit=dev --ignore-scripts
chown -R root:root /opt/rapidroomz-supplier && chmod -R go-w /opt/rapidroomz-supplier
ln -sfn /opt/rapidroomz-supplier/sandbox/releases/$REL /opt/rapidroomz-supplier/sandbox/current
```

The code stays root-owned and read-only to the service. The service writes only to MySQL and its
runtime socket directory.

---

## 6. Database

```bash
# Pick a strong password and keep it in the secret store
mysql -u root -p   # or: mysql --defaults-file=/root/.my.cnf
```

```sql
CREATE DATABASE IF NOT EXISTS rapidroomz_supplier_sandbox CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER IF NOT EXISTS 'rr_supplier_sandbox'@'localhost' IDENTIFIED BY '<password>';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES
  ON rapidroomz_supplier_sandbox.* TO 'rr_supplier_sandbox'@'localhost';
```

(This is also in `deploy/config/mysql-setup.sql`.) The user has no rights on Core's
`rapidroomz_sandbox`/production schemas or on the old engine's schema. It connects over
`/var/run/mysqld/mysqld.sock`.

---

## 7. Environment file

Create `/etc/rapidroomz-supplier/sandbox.env` from `deploy/config/sandbox.env.template`:

```bash
install -d -m 0750 -o root -g rrz-supplier-sandbox /etc/rapidroomz-supplier
install -m 0640 -o root -g rrz-supplier-sandbox \
  /opt/rapidroomz-supplier/sandbox/current/deploy/config/sandbox.env.template /etc/rapidroomz-supplier/sandbox.env
# New: data-encryption key. Store it in the secret store too: without it the encrypted evidence is unreadable.
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
editor /etc/rapidroomz-supplier/sandbox.env
```

Fill it in. Most values are **copied unchanged** from the old engine's `.env`, so Core needs no change:

| Gateway variable | Value |
| --- | --- |
| `SUPPLIER_ENVIRONMENT` | `sandbox` |
| `HTTP_SOCKET_PATH` | `/run/rapidroomz-supplier-sandbox/gateway.sock` (must match the HAProxy backend) |
| `DB_SOCKET_PATH`, `DB_USER`, `DB_PASSWORD`, `DB_DATABASE` | `/var/run/mysqld/mysqld.sock`, `rr_supplier_sandbox`, *(section 6)*, `rapidroomz_supplier_sandbox` |
| `DATA_ENCRYPTION_KEY` | *(generated above)* |
| `INTERNAL_API_ENVIRONMENT` | old `RATEHAWK_ENVIRONMENT` (`sandbox`; must equal Core's `RATEHAWK_ENV`) |
| `INTERNAL_API_CORE_KEY_ID`, `INTERNAL_API_CORE_SECRET`, `INTERNAL_API_CORE_KEY_STATUS` | copy from old `.env` (same names) |
| `INTERNAL_API_OUTBOUND_KEY_ID`, `INTERNAL_API_OUTBOUND_SECRET` | copy from old `.env` (same names) |
| `CORE_INTERNAL_API_ORIGIN`, `CORE_INTERNAL_API_SOCKET` | copy from old `.env` (same names) |
| `CORE_INTERNAL_ALLOWED_ORIGINS` | set to the value of `CORE_INTERNAL_API_ORIGIN` (the gateway refuses other origins) |
| `RATEHAWK_TRANSPORT`, `RATEHAWK_ORIGIN` | `live`, `https://api-sandbox.ratehawk.com` |
| `RATEHAWK_SUPPLIER_ACCOUNT` | copy (normally `default`; must equal Core's) |
| `RATEHAWK_KEY_ID`, `RATEHAWK_API_KEY` | copy (same names) — **sandbox** credentials only |
| `RATEHAWK_CORPORATE_EMAIL`, `RATEHAWK_CORPORATE_PHONE` | old `RATEHAWK_CORPORATE_BOOKING_EMAIL` / `_PHONE` |
| `RATEHAWK_PARTNER_ORDER_PREFIX` | `rr-sandbox` (Core normally sends its own `partner_order_id`) |
| `CATALOGUE_AUTOSYNC` | `false` until content sync is approved |
| `CATALOGUE_DOWNLOAD_HOSTS` | host of a real dump URL, e.g. the S3 host the old CDN tunnel used |
| `PROCESS_JOBS_INLINE` | `false` (the worker unit runs jobs) |
| `LOG_LEVEL` | `info` |

`RATEHAWK_TUNNEL_SOCKET` and `RATEHAWK_CATALOGUE_DOWNLOAD_UNIX_SOCKET` have no equivalent; the
gateway connects directly. The process **refuses to start** on inconsistent settings: a sandbox
environment with the production origin, a missing secret, the mock transport outside local, or
`isolated_certification` in production.

---

## 8. Migrate and start (old engine still serving)

```bash
# Migrations, using the exact environment the units will use
systemd-run --wait --pipe --collect -p User=rrz-supplier-sandbox \
  -p EnvironmentFile=/etc/rapidroomz-supplier/sandbox.env \
  -p WorkingDirectory=/opt/rapidroomz-supplier/sandbox/current \
  /usr/bin/node node_modules/.bin/knex --knexfile knexfile.js migrate:latest

# Units
R=/opt/rapidroomz-supplier/sandbox/current/deploy/systemd
install -m 0644 $R/rapidroomz-supplier-gateway@.service $R/rapidroomz-supplier-worker@.service /etc/systemd/system/
install -d /etc/systemd/system/rapidroomz-supplier-worker@sandbox.service.d
install -m 0644 "$R/rapidroomz-supplier-worker@sandbox.service.d/10-core-inbox.conf" \
  /etc/systemd/system/rapidroomz-supplier-worker@sandbox.service.d/
systemctl daemon-reload
systemctl enable --now rapidroomz-supplier-gateway@sandbox rapidroomz-supplier-worker@sandbox
systemctl status --no-pager rapidroomz-supplier-gateway@sandbox rapidroomz-supplier-worker@sandbox
journalctl -u rapidroomz-supplier-gateway@sandbox -n 30 --no-pager   # "supplier gateway listening (unix socket)"
ls -l /run/rapidroomz-supplier-sandbox/gateway.sock                  # rrz-supplier-sandbox:rrz-supplier-sandbox srw-rw----
```

Smoke-test the Node socket **directly**, signed exactly like Core. Core still uses the old engine at
this point.

```bash
gw() { systemd-run --wait --pipe --collect -q -p User=rrz-supplier-sandbox \
  -p EnvironmentFile=/etc/rapidroomz-supplier/sandbox.env \
  -p WorkingDirectory=/opt/rapidroomz-supplier/sandbox/current \
  -E GATEWAY_SOCKET="${SOCK:-/run/rapidroomz-supplier-sandbox/gateway.sock}" -E GATEWAY_URL=http://ratehawk-internal.local \
  /usr/bin/node scripts/sign-request.js "$@"; }

gw GET /internal/v1/health          # HTTP 200, "ack signature: valid", environment "sandbox"
gw GET /internal/v1/capabilities
# One real RateHawk SANDBOX search (read-only, no booking). Proves egress + ETG credentials + IP allowlist:
gw POST /internal/v1/search/hotels \
  '{"checkin_date":"<YYYY-MM-DD +30d>","checkout_date":"<+32d>","residency":"gb","currency":"USD","hids":[10004834],"rooms":[{"adults":2,"children_ages":[]}]}'
```

Expected: `HTTP 200` and `ack signature: valid` each time. A `502`/`PROVIDER_*` result on the search
usually means the VPS IP is not allowlisted for these credentials, or the key is wrong.

---

## 9. Cut-over (maintenance window)

1. **Drain** — repeat the section 3 queries until the non-terminal count is **0** and nothing is
   `pending`. If a booking stays `in_flight`, wait for the old worker or reconcile it in the old
   engine. Do not switch while one is open.
2. **Swap the HAProxy backend**:

   ```bash
   cp -a /etc/haproxy/ratehawk-gateway.cfg /etc/haproxy/ratehawk-gateway.cfg.laravel-$(date -u +%Y%m%d%H%M)
   install -m 0644 /opt/rapidroomz-supplier/sandbox/current/deploy/haproxy/ratehawk-gateway.cfg /etc/haproxy/ratehawk-gateway.cfg
   # Re-apply any local VPS differences found in the preflight diff (frontend only).
   haproxy -c -f /etc/haproxy/ratehawk-gateway.cfg
   systemctl restart haproxy-ratehawk-gateway.service   # restart (not reload) so rr_rh_gw picks up its new group
   ls -l /run/rapidroomz-ratehawk-http/api.sock          # unchanged owner/group/mode
   ```

   The new file keeps the frontend exactly as it was: socket, Host check, size and framing limits,
   route/method allowlist and header allowlist. It adds `bookings/terminal-evidence`, which Core calls
   (`StandaloneRateHawkApiAdapter::getTerminalEvidence`) but the old allowlist did not include. The
   backend now points at the Node socket.
3. **Smoke-test through Core's socket**, i.e. the path Core actually uses:

   ```bash
   SOCK=/run/rapidroomz-ratehawk-http/api.sock gw GET /internal/v1/health   # 200 + ack valid
   ```

   Then run the sandbox reviewer journey on the sandbox site: search → hotel page → prebook →
   checkout/commit → confirmation. Watch:

   ```bash
   journalctl -fu rapidroomz-supplier-gateway@sandbox -u rapidroomz-supplier-worker@sandbox -u haproxy-ratehawk-gateway
   ```

   In MySQL (`rapidroomz_supplier_sandbox`): `booking_attempts` reaches `CONFIRMED`, and
   `outbox_events` rows become `delivered`. A row in `last_error` showing `invalid_ack_signature`
   means the outbound secret differs from Core's `INTERNAL_API_RATEHAWK_INBOUND_SECRET`.
4. **Stop the old engine's background units** so two engines never poll the same account:

   ```bash
   systemctl disable --now rapidroomz-ratehawk-sandbox-worker.service rapidroomz-ratehawk-sandbox-scheduler.timer
   ```

   Leave `php8.3-fpm-ratehawk-sandbox` and the old code in place until the rollback window ends (14 days).

---

## 10. Rollback

Rolling back means switching the backend back to the old engine:

```bash
cp -a /etc/haproxy/ratehawk-gateway.cfg.laravel-<timestamp> /etc/haproxy/ratehawk-gateway.cfg
haproxy -c -f /etc/haproxy/ratehawk-gateway.cfg && systemctl restart haproxy-ratehawk-gateway.service
systemctl enable --now rapidroomz-ratehawk-sandbox-worker.service rapidroomz-ratehawk-sandbox-scheduler.timer
```

Before rolling back, drain the **Node** gateway in the same way:

```sql
SELECT state, COUNT(*) FROM rapidroomz_supplier_sandbox.booking_attempts
 WHERE state NOT IN ('CONFIRMED','REJECTED','CANCELLED') GROUP BY state;
```

Keep `rapidroomz-supplier-worker@sandbox` running until that is 0, so its events still reach Core.
Never restore an old database over live events. Never roll back a confirmed supplier order.

---

## 11. Decommission the Laravel engine (after the rollback window)

Only with the owner's approval:

1. Disable `php8.3-fpm-ratehawk-sandbox.service`.
2. Archive `/var/www/rapidroomz-ratehawk-sandbox` together with a `mysqldump` of its schema.
3. Remove the socat tunnel units that only that engine used.

Core's helper `/usr/local/sbin/rapidroomz-sandbox-restore-services` (in the ecosystem repo) still
lists `php8.3-fpm-ratehawk-sandbox.service` and `rapidroomz-ratehawk-sandbox-worker.service`. Its
`--check` fails once they are disabled. Update that list in the ecosystem repo to
`rapidroomz-supplier-gateway@sandbox.service` and `rapidroomz-supplier-worker@sandbox.service` as part
of the decommission change.

---

## 12. Day-2 operations

| Task | Command |
| --- | --- |
| Logs | `journalctl -u rapidroomz-supplier-gateway@sandbox -u rapidroomz-supplier-worker@sandbox --since -1h` (lines starting `ALERT:` need action) |
| Status | `systemctl status rapidroomz-supplier-{gateway,worker}@sandbox` |
| Health | `SOCK=/run/rapidroomz-ratehawk-http/api.sock gw GET /internal/v1/health` (function `gw` from section 8) |
| New release | Section 5 into a new `releases/<REL>`; migrate (section 8) **before** the switch; `ln -sfn … current`; `systemctl restart rapidroomz-supplier-gateway@sandbox rapidroomz-supplier-worker@sandbox`. Restart outside a booking (commits run inline up to 90 s). |
| Release rollback | `ln -sfn <previous release> current` + restart. Migrations are forward-only (never rolled back), so only roll back to a release that works with the current schema. Check the release's migrations before deploying. |
| Backup | `mysqldump --single-transaction --routines rapidroomz_supplier_sandbox \| gzip > /var/backups/rapidroomz-supplier/sandbox-$(date -u +%F).sql.gz` daily. Hostinger weekly backups and snapshots are a second layer, not a replacement. |
| Catalogue | `systemd-run … /usr/bin/node scripts/catalogue-sync.js hotels 10004834` (same `-p` flags as `gw`); schedules apply only with `CATALOGUE_AUTOSYNC=true` |
| Dead events | `SELECT event_id,last_error FROM outbox_events WHERE state='dead'`; fix the cause, then replay with an ops key holding the `events.replay` scope |
| Rotate Core key | Add `INTERNAL_API_CORE_NEXT_KEY_ID/_SECRET`, restart, switch Core's `INTERNAL_API_RATEHAWK_*`, then promote and remove the old key |

Hostinger notes:

- Snapshots are per VPS and overwrite the previous one. Take one before every release.
- hPanel's firewall and `ufw` need **no inbound rule**: the gateway only listens on Unix sockets.
  Outbound 443 must stay open for RateHawk.
- If the VPS is ever rebuilt or migrated to a new IP, ETG must allowlist the new IP before bookings work.

---

## 13. Production (later)

Production needs written ETG certification and the owner's go-live approval; nothing here authorizes
it. When approved, repeat sections 4–9 with:

- Instance `production`: user `rrz-supplier-production`, `/etc/rapidroomz-supplier/production.env`,
  database `rapidroomz_supplier_production`, socket `/run/rapidroomz-supplier-production/gateway.sock`.
- `SUPPLIER_ENVIRONMENT=production`, `RATEHAWK_ORIGIN=https://api.ratehawk.com`, production ETG keys,
  `INTERNAL_API_ENVIRONMENT=production` (equal to production Core's `RATEHAWK_ENV`).
- `isolated_certification` is refused automatically.
- The production Core front socket/HAProxy instance and the worker's Core-inbox group, taken from
  production's own preflight. Do not reuse sandbox sockets or secrets.

---

## 14. Troubleshooting on this VPS

| Symptom | Likely cause |
| --- | --- |
| HAProxy log `503` / `<NOSRV>` | Node socket missing (gateway down) or `rr_rh_gw` not in group `rrz-supplier-sandbox` (section 4; restart HAProxy after `usermod`) |
| `403` from HAProxy, no JSON | `Host` is not `ratehawk-internal.local` (Core's `RATEHAWK_INTERNAL_API_ORIGIN`) |
| `404` from HAProxy, no JSON | Route not in the HAProxy allowlist |
| `401`/`403` JSON with `error_code` | Gateway HMAC check; see `deploy/runbooks/operations.md` §4 (`ENVIRONMENT_MISMATCH`, `INVALID_SIGNATURE`, …) |
| Core logs `INVALID_INTERNAL_ACK_SIGNATURE` | `INTERNAL_API_CORE_SECRET` ≠ Core's `INTERNAL_API_RATEHAWK_SECRET`, or something rewrote the response |
| Events stay `pending`, `last_error` `transport_exception … EACCES` | Worker lacks `rr_uds_rh_to_core` (drop-in not installed, or `daemon-reload` missing) |
| Events `pending` with `invalid_ack_signature` | `INTERNAL_API_OUTBOUND_SECRET` ≠ Core's `INTERNAL_API_RATEHAWK_INBOUND_SECRET` |
| Unit fails at start, `Invalid configuration` in journal | Read the listed variables; the process fails closed |
| `connect EACCES /var/run/mysqld/mysqld.sock` | MySQL socket directory permissions; the service needs `x` on `/var/run/mysqld` |
| RateHawk `403`/timeouts on every call | VPS egress IP not allowlisted for these keys, or outbound 443 blocked |
