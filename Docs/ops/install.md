# Install LedgerForce on one server (Docker Compose)

This guide installs the self-hosted stack from design §7.2: **postgres**, **keycloak** (sign-in),
**api**, **worker** and **web**, plus a one-shot **setup** service. It follows design §6.3: one
`docker compose up` creates the database, runs the migrations, installs the job queue and prints a
one-time owner setup link. There are no default passwords.

Background and decisions: [RQ-0041](../research/RQ-0041-self-hosted-compose-install.md),
[ADR-0037](../adr/0037-self-hosted-install-owner-bootstrap-and-realm-mfa.md) (Proposed).

## What you need

- A Linux server with Docker Engine 24+ and the Compose v2 plugin, 4 GB RAM, 20 GB disk.
- A checkout of this repository on the server.
- For production: a DNS name (for example `ledger.example.com`) and a TLS reverse proxy in front
  of the web service (Caddy, nginx, Traefik or your load balancer). LedgerForce refuses plain
  `http://` for anything but a loopback host.

## 1. Create the secrets

```bash
bash infra/compose/init-secrets.sh
```

This writes six random 48-character secrets to `infra/compose/secrets/` (folder mode 0700). The
folder is ignored by git. Re-running the script never overwrites a secret. **Back these files up**
in your secret store: without them you cannot reach the database or Keycloak.

| Secret | Purpose |
|---|---|
| `postgres_password` | PostgreSQL superuser; used only once, to create the roles |
| `lf_migrator_password` | `lf_migrator`, owner of the schema; used only by `setup` |
| `lf_app_password` | `lf_app`, the application role (no superuser, no BYPASSRLS) |
| `keycloak_db_password` | Keycloak's own database role |
| `oidc_client_secret` | The LedgerForce OIDC client in Keycloak |
| `keycloak_admin_client_secret` | Keycloak's temporary admin service account, used by `setup` |

## 2. Settings

```bash
cp infra/compose/ledgerforce.env.example infra/compose/ledgerforce.env
```

Edit `infra/compose/ledgerforce.env` (also ignored by git; it holds no secrets):

| Setting | Meaning |
|---|---|
| `LF_PUBLIC_URL` | The address people use. Production: `https://ledger.example.com`. A trial on this machine: `http://ledgerforce.localhost:8080` |
| `LF_HTTP_PORT`, `LF_HTTP_BIND` | Where the web service listens (default `127.0.0.1:8080`) |
| `LF_TENANT_SLUG`, `LF_TENANT_NAME` | Your organisation's sign-in name (lower case, digits, hyphens) and display name |
| `LF_OWNER_EMAIL`, `LF_OWNER_NAME` | The first Owner. The e-mail address is their sign-in name |
| `LF_SETUP_REISSUE` | `1` for one run to issue a new one-time password (see step 5) |

## 3. Start

```bash
docker compose -f infra/compose/compose.yaml --env-file infra/compose/ledgerforce.env up -d --build
```

Start order is enforced: postgres → keycloak → **setup** (runs once and exits) → api and worker →
web. If setup fails, api and worker do not start. Follow it with:

```bash
docker compose -f infra/compose/compose.yaml --env-file infra/compose/ledgerforce.env logs -f setup
```

Setup prints:

```
========================================================================
LedgerForce owner setup
Owner setup link: https://ledger.example.com/t/harbour-co/auth/login
Sign in as: owner@example.com
One-time password: XXXXX-XXXXX-XXXXX-XXXXX-XXXXX   (yours is printed here, once)
At first sign-in you set up an authenticator app (MFA) and choose your own password;
the one-time password stops working then. Keep this output private until you have signed in.
========================================================================
```

If your network inspects TLS, the image build cannot download packages. Pass your proxy's CA as a
build secret (it is not stored in the images):
`docker build --secret id=extra_ca,src=/path/to/ca.pem -f infra/docker/Dockerfile --target api .`
(the smoke script does this for every image when `LF_BUILD_CA_FILE` is set).

## 4. First sign-in (the Owner)

1. Open the owner setup link and sign in with the e-mail address and the one-time password.
2. Scan the QR code with an authenticator app and enter the code (MFA is required for everyone in
   this realm).
3. Choose your own password (12 characters or more).
4. You arrive in LedgerForce as Owner. The one-time password no longer works.

Do this soon after setup: until then the one-time password is in the setup log.

## 5. Lost the one-time password?

While the Owner has not signed in yet:

```bash
LF_SETUP_REISSUE=1 docker compose -f infra/compose/compose.yaml \
  --env-file infra/compose/ledgerforce.env run --rm setup
```

This issues a new one-time password (the old one stops working) and records it in the audit log.
After the Owner's first sign-in, setup refuses to reissue.

## Production notes

- **TLS**: terminate TLS in your reverse proxy and forward to `127.0.0.1:${LF_HTTP_PORT}` with the
  `Host` and `X-Forwarded-Proto: https` headers. Use TLS 1.2+ (1.3 preferred).
- **Client addresses and rate limits** (ADR-0054): the API limits sign-in routes and every
  write per client address (auth 30, writes 300, webhooks 600 per minute; excess answers 429 with
  `Retry-After`). It finds the address from `X-Forwarded-For`, trusting `LF_TRUST_PROXY_HOPS`
  proxies (default `1` = the `web` nginx). A TLS proxy in front of the bundled nginx (as above)
  must append `X-Forwarded-For` (nginx `$proxy_add_x_forwarded_for`, Caddy and Traefik by default)
  and you must set `LF_TRUST_PROXY_HOPS=2`; leave `1` only when clients reach the `web` nginx
  directly. Too low merges every user into the proxy's bucket; too high lets a client choose its
  own bucket. The API also sends `Cache-Control: no-store`,
  CSP, `nosniff`, `X-Frame-Options: DENY` and, for an https `LF_PUBLIC_URL`, HSTS (one year).
- **Bills inbox webhook (Mailgun)** (T-0230, RQ-0186): `POST /webhooks/mailgun/messages.mime`
  takes unauthenticated uploads up to 26 MiB, so it takes at most 4 uploads at once and **1 per
  client address** (a second one answers 503 `inbound_busy` + `Retry-After`; Mailgun retries).
  An upload must send its first byte within 3 s and average at least 64 KiB/s from 5 s on, or it
  is cut off with 408 (`first_byte_timeout` / `upload_too_slow`). The per-address rule uses the
  same address as the rate limits above, so `LF_TRUST_PROXY_HOPS` must be right: too low and every
  delivery shares the proxy's address and waits its turn. These limits make an attack from one
  address harmless but not one from many addresses. For these routes (and their `inbound_email`
  rate class, 60 a minute) an IPv6 client counts as its whole /64, the smallest block one
  subscriber holds; IPv4 stays per address, and sign-in, writes and other webhooks stay per
  address (T-0421, ADR-0139 amendment 5). If your provider delivers over IPv6 from one /64 in
  parallel, raise `LF_INBOUND_MAX_PER_CLIENT` (only the upload slot is configurable; the 60-a-minute
  rate is not). Someone sharing your provider's /64 can use up that budget on purpose; if you see
  repeated 429 or 503 answers to your provider, allow-list it at your proxy or have it deliver over
  IPv4. The SendGrid route
  (`POST /webhooks/sendgrid/inbound`) shares the same reader, slots and limits.
  **Tuning the limits** (T-0235): each is an optional variable for the `api` service; leave it
  unset for the default. Set it in `infra/compose/ledgerforce.env` (compose passes it to `api`
  only). A value that is not a whole number inside its range, or any of them set while neither
  inbound provider key is configured, stops the API at start-up with an error naming the variable.
  | Variable | Default | Range | Meaning |
  |---|---|---|---|
  | `LF_INBOUND_MAX_IN_FLIGHT` | 4 | 1–64 | uploads read at once |
  | `LF_INBOUND_MAX_PER_CLIENT` | 1 | 1–max in flight | uploads at once from one client address; raise it if your provider delivers from one egress address or your relay sends in parallel |
  | `LF_INBOUND_MAX_BUFFERED_MIB` | 64 | 52–1024 | memory reserved across uploads, in MiB (at least two 26 MiB messages) |
  | `LF_INBOUND_TIMEOUT_MS` | 60000 | 5000–300000 | time to receive the whole body |
  | `LF_INBOUND_FIRST_BYTE_TIMEOUT_MS` | 3000 | 1000–60000 | time to the first body byte; less than the whole-body time |
  | `LF_INBOUND_MIN_BYTES_PER_SECOND` | 65536 | 4096–1048576, or `off` | average rate required after the grace period; lower it for a slow relay; `off` (not 0) turns the check off |
  | `LF_INBOUND_MIN_RATE_GRACE_MS` | 5000 | 1000–60000 | time before the rate rule applies; less than the whole-body time |

  Raising the caps or lowering the rate floor makes the slow-upload attack above cheaper; prefer
  the allow-list below. The API logs one warning at start-up naming each limit set weaker than
  its default, with the value and the default (T-0355). Two optional measures close the many-addresses gap:
  - **Allow only Mailgun** to reach that path in your TLS proxy (Mailgun publishes the addresses
    it sends webhooks from; keep the list current). Other clients then never take a slot.
  - **Alert on busy answers**: in the `web` (nginx) access log, alert when 503 or 408 answers on
    `/webhooks/mailgun/messages.mime` persist for more than about 15 minutes. Mailgun keeps
    retrying for about 8 hours and then drops the message, so a sustained alert means supplier
    bills are at risk; check the client addresses in the log and block or allow-list.
- **Outgoing email** (T-0390, ADR-0046 amendment 1): the worker sends invoices (with the PDF it
  stored for the invoice), payment reminders and security notices through your SMTP server. Off by
  default. The SMTP URL may carry a user and password, so it is a compose file secret mounted into
  the `worker` only (`LF_SMTP_URL` → `LF_SMTP_URL_FILE`); with nothing set compose mounts the
  tracked empty `infra/compose/secrets/none` and no email is sent. To enable it:
  1. Write the URL into `infra/compose/secrets/smtp_url` (one line, e.g.
     `smtps://user:password@smtp.example.com:465`; `smtp://` uses STARTTLS and TLS is required
     except to a relay on the loopback address; percent-encode `@`, `:` or `/` in the password).
  2. In `infra/compose/ledgerforce.env` set `LF_SMTP_URL_SECRET=./secrets/smtp_url` and
     `LF_SMTP_FROM` (e.g. `Billing <billing@example.com>`; publish SPF, DKIM and DMARC for its
     domain). One without the other, or a URL that is not `smtp://`/`smtps://`, stops the worker at
     start-up with an error naming the variable (never the URL).
  3. `docker compose … up -d` (recreates `worker`).
  Invoice emails also need a PDF renderer (`LF_CHROMIUM_EXECUTABLE_PATH`, not shipped yet, T-0393):
  the email attaches the PDF stored for the invoice and is sent only once that PDF exists, so
  without a renderer invoices are not emailed (reminders and notices are).
- **Bills inbox providers** (T-0356, T-0224, ADR-0099, ADR-0126, ADR-0139): supplier bills can
  reach the inbox through a mail provider that posts each message to the API. All four are off
  by default (the route answers 503). Each provider key is a compose file secret mounted into the
  `api` only; with nothing set compose mounts the tracked empty `infra/compose/secrets/none`, so
  `docker compose up` works without any provider file (also after an upgrade). To enable one:
  1. Write the key into a file under `infra/compose/secrets/` (one line, no quotes; `chmod 644`,
     the folder stays 0700). Never write into `secrets/none`.
  2. In `infra/compose/ledgerforce.env` set the `*_SECRET` variable to that file and
     `LF_INBOUND_EMAIL_DOMAIN` to the domain of your `bills-<token>@` addresses (its MX points at
     the provider). The domain without any provider key stops the API at start-up.
  3. `docker compose … up -d` (recreates `api`), then point the provider at the route below.

  | Provider | Route | File variable → API variable | Other settings |
  |---|---|---|---|
  | Mailgun | `/webhooks/mailgun/messages.mime` | `LF_MAILGUN_SIGNING_KEY_SECRET=./secrets/mailgun_signing_key` → `LF_MAILGUN_SIGNING_KEY` (HTTP webhook signing key; an account used only for this route) | — |
  | SendGrid Inbound Parse | `/webhooks/sendgrid/inbound` | `LF_SENDGRID_INBOUND_PUBLIC_KEY_SECRET=./secrets/sendgrid_inbound_public_key` → `LF_SENDGRID_INBOUND_PUBLIC_KEY` (security policy public key; "Post the raw, full MIME message" on) | — |
  | Postmark | `/webhooks/postmark/inbound` | `LF_POSTMARK_INBOUND_CREDENTIALS_SECRET=./secrets/postmark_inbound_credentials` → `LF_POSTMARK_INBOUND_CREDENTIALS` (`user:password`, password of at least 32 characters, e.g. `openssl rand -hex 32`) | `LF_POSTMARK_INBOUND_ALLOWED_IPS` (optional: Postmark's published webhook addresses, comma-separated, CIDRs allowed) |
  | AWS SES (S3 + SNS) | `/webhooks/ses/inbound` | `LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY_SECRET=./secrets/ses_inbound_aws_secret_access_key` → `LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY` | `LF_SES_INBOUND_AWS_ACCESS_KEY_ID`, `LF_SES_INBOUND_TOPIC_ARNS`, `LF_SES_INBOUND_S3_BUCKET`, optional `LF_SES_INBOUND_S3_PREFIX` (must end in `/`), `LF_SES_INBOUND_S3_REGION` (default: the topic's region) and `LF_SES_INBOUND_MIN_SIGNATURE_VERSION` (`2` refuses SHA-1 notifications) |

  - **Postmark** signs nothing: the `user:password` in the webhook URL
    (`https://user:password@<your host>/webhooks/postmark/inbound`) is the only proof a request
    came from Postmark, so anyone who learns that URL can post mail into your inbox. Keep the URL
    secret, use the allow-list, and rotate the credential (two pairs, comma-separated, during the
    change) if it may have leaked. The API checks the allow-list and the credentials from the
    request headers before it accepts any of the body, so a wrong caller cannot tie up the
    upload slots the other providers share. Turn on "Include raw email content in JSON payload". Terminal
    refusals answer 403, which stops Postmark's retries; very large bills (above about 9 MiB of
    attachments) exceed the 26 MiB body limit because Postmark sends the attachments twice.
  - **AWS SES**: a receipt rule with an **S3 action** (bucket, optional prefix ending in `/`,
    e.g. `inbound/`; set `LF_SES_INBOUND_S3_PREFIX` to the same) and an SNS topic used for nothing
    else; subscribe `https://<your host>/webhooks/ses/inbound` (HTTPS) to the topic — the API
    confirms the subscription itself. Set the topic attribute `SignatureVersion` to `2`, then set
    `LF_SES_INBOUND_MIN_SIGNATURE_VERSION=2` so SHA-1 notifications are refused. The IAM user needs
    only `s3:GetObject` on `arn:aws:s3:::<bucket>/<prefix>*` (plus `kms:Decrypt` on the bucket key
    with SSE-KMS); give the bucket a lifecycle rule that deletes old objects, and let nothing but
    SES write under the prefix. Bucket names with dots are not supported. If S3 is unreachable
    the API answers 502 and SNS retries (up to an hour with a custom delivery policy); after that
    the message stays in the bucket. An SNS retry of a message already delivered is answered
    without fetching it again; an object larger than the free upload budget answers 503 and SNS
    retries. New SNS signing certificates are fetched under a per-client certificate budget (2 a
    minute per IPv4 address or IPv6 /64; ADR-0139 rule 4), so the client address must be right:
    with a TLS proxy in front, that proxy must append `X-Forwarded-For` and
    `LF_TRUST_PROXY_HOPS=2` must be set. Otherwise every caller shares the proxy's address and an
    attacker sending 2 forged notifications a minute can keep SNS's certificate from being fetched
    after a restart.
  - **Required: only SES may publish to the topic** (ADR-0139 rules 1 and 7). SNS signs
    whatever any allowed publisher sends, so anyone who may `sns:Publish` to the topic can make
    LedgerForce fetch an object under the prefix and file it for any company whose
    `bills-<token>@` address they know. The default topic policy lets every principal of your
    account publish, and an IAM policy can grant it too. Replace the topic's access policy with
    the one below (your region, account id, topic, rule set and rule names), which allows only
    SES for this receipt rule and denies every other publisher. With SSE-KMS on the topic, the
    key policy must also allow `ses.amazonaws.com`. Anyone who can change this policy or write
    under the prefix is trusted with the inbox; keep that to administrators.

    ```json
    {
      "Version": "2012-10-17",
      "Statement": [
        {
          "Sid": "OnlySesReceiptRulePublishes",
          "Effect": "Allow",
          "Principal": { "Service": "ses.amazonaws.com" },
          "Action": "sns:Publish",
          "Resource": "arn:aws:sns:<region>:<account-id>:<topic>",
          "Condition": {
            "StringEquals": {
              "aws:SourceAccount": "<account-id>",
              "aws:SourceArn": "arn:aws:ses:<region>:<account-id>:receipt-rule-set/<rule-set>:receipt-rule/<rule>"
            }
          }
        },
        {
          "Sid": "NoOtherPublisher",
          "Effect": "Deny",
          "Principal": "*",
          "Action": "sns:Publish",
          "Resource": "arn:aws:sns:<region>:<account-id>:<topic>",
          "Condition": {
            "StringNotEquals": {
              "aws:SourceArn": "arn:aws:ses:<region>:<account-id>:receipt-rule-set/<rule-set>:receipt-rule/<rule>"
            }
          }
        }
      ]
    }
    ```

    Check it: `aws sns publish --topic-arn <topic> --message test` with an administrator's
    credentials must answer `AuthorizationError`.
  - All four routes share the upload limits above (one reader; the same `LF_INBOUND_*`
    variables) and the `inbound_email` rate class; the SES route also refuses bodies over 1 MiB.
- **Bills mailbox (IMAP)** (T-0237, ADR-0111): the API's "Test connection" and the worker's
  poller connect to a company's mail server only on port 993 and only at public addresses (a
  name that resolves to a private, loopback or reserved address is refused like a name that does
  not exist). `LF_MAILBOX_ALLOW_PRIVATE_HOSTS=true` (set it for both `api` and `worker`) lifts the
  address check so an on-premises mail server works. **Use it only on a single-tenant or
  self-hosted install**: on an install shared by several organisations it lets every one of them
  reach your internal network on port 993. Test connection is limited to 2 at once per API
  process, 1 per company, and 6 Tests and 6 mailbox saves per company per minute (429 beyond).
- **Stripe key: every worker or none** (T-0277, security review r15 I-1): if you use Stripe
  refunds, give the Stripe secret key (environment variable `LF_STRIPE_SECRET_KEY`; the bundled
  compose file does not set it) to the `api` and to **every** `worker` you run, or to none of
  them. Do not
  run a mix. An approved refund whose send failed at approval is retried by whichever worker
  picks it up; a worker without the key sends nothing and opens a Sync issue
  (`STRIPE_NOT_CONFIGURED`) that a person must retry once a worker has the key, within 23 hours
  of the approval, or cancel. This fails safe (nothing is sent twice or without approval) but
  turns an automatic retry into manual work. A worker without the key logs a warning at start.
- **Stripe payment links** (T-0501, ADR-0147 amendment 1): with `LF_STRIPE_SECRET_KEY` set on the
  workers, the invoice email offers a Stripe payment link for the exact amount owed. The same key
  serves every Stripe feature of LedgerForce, so a restricted key needs the access of every feature
  you use (T-0501 security re-review N3):
  - payment links: Payment Links write and read (create, read, switch off); Checkout Sessions write
    and read (list, read and expire a link's open sessions);
  - Stripe refunds: Refunds write and read (send a refund, the nightly refund sweep);
  - the refund and payout sweeps: read access to Events, Balance transactions and Payouts (the
    worker reads `/v1/events`, `/v1/balance_transactions` and `/v1/payouts`).

  Stripe's names for these permissions in the dashboard are not checked here (its documentation
  cannot be reached from the build). Confirm a restricted key with a test-mode run before release
  (release conditions, Stripe test-mode check (h)); a secret key with full access works.

  How the workers behave:
  - Every worker of this release consumes the queue `outbox.payment_link`, with or without the key.
  - A worker without the key sends invoice emails without a link, with the other ways to pay.
  - A worker without the key cannot switch off a link that is no longer valid (after a payment or
    a credit). It raises a Sync issue (`STRIPE_NOT_CONFIGURED`): set the key on every worker and
    press Retry. The worker then switches the link off, or records that it is already off, and the
    issue closes.
  - A link the key cannot find (made with another Stripe account or mode) raises
    `LINK_NOT_FOUND_FOR_KEY`: set the key of that account and press Retry.
  - Ignoring either issue leaves the link payable: the next payment or credit for that company
    raises a new issue for it. There is never more than one open issue per link.
  - So give the key to every worker or to none. This is not silent: each link that is still payable
    shows as a Sync issue.
  - Before removing the key, remove Stripe from every company's accepted payment methods and wait
    until the emailed links are switched off.

  **Upgrading to this release, in this order:**
  1. Run `install-queue` as `lf_migrator` (setup does this) so the queue `outbox.payment_link`
     exists. The API publishes into it, so it must exist before the new API starts.
  2. Stop the workers of the earlier release.
  3. Start the new workers and the new API. Update the API too: an API of the earlier release
     records receipts and credit notes without the event that switches a stale link off.

  A worker of an earlier release does not take payment-link jobs, so they wait and no email is
  lost. But a posting event it delivers asks for no payment-link check, so a link it should have
  switched off stays payable until the next payment or credit for that company.

  **Rolling back to an earlier release** with payment-link jobs still waiting: the earlier workers
  never take them, and nothing alerts on them (they are kept up to 400 days). An invoice email
  waiting for its link is then not sent. Before rolling back, let the new workers empty the queue
  (no job in `outbox.payment_link` in state `created` or `retry`), or roll forward again.
- **Reachability**: the api container must reach `LF_PUBLIC_URL` (it fetches the OIDC discovery
  document from it). With public DNS this works through your reverse proxy; check with
  `docker compose … exec api node -e "fetch(process.env.LF_PUBLIC_URL+'/realms/ledgerforce').then(r=>console.log(r.status))"`.
- **Not public**: the database, Keycloak and the API are reachable only inside the compose
  network. The web service returns 404 for Keycloak's `/admin/` and `/realms/master/`. To use the
  Keycloak admin console, publish it temporarily on loopback and use an SSH tunnel.
- **Backups**: the `backup` service writes a nightly encrypted backup of the LedgerForce database
  to the `backups` volume (T-0143). Copy that volume and `infra/compose/secrets/backup_keyring`
  off the host, and run the restore drill quarterly: see [backup-restore.md](backup-restore.md).
  The Keycloak database is not in it; back it up with the `pgdata` volume or `pg_dump keycloak`.
  Point-in-time recovery is not part of the single-server install (design §6.9 targets apply to
  hosted; T-0228).
- **Updates**: pull the new version, then `up -d --build`. Setup applies new migrations before
  the new api and worker start. Migrations are forward-only.
  **Deploy the worker before the API** when you run more than one copy of either, or update them
  one at a time: start every new `worker` first, then the new `api`. A worker older than an event
  topic completes that topic's events without acting on them (the outbox counts an event without a
  handler as delivered), so an older worker beside a newer API can drop work silently. Example
  (T-0500): a bank account's statement time zone change writes events that only a new worker's
  late-match check reads; change no zone until every worker is new. The nightly Stripe payout sweep
  rechecks late matches and raises any case missed this way the next night (DL-1806). With
  `docker compose … up -d --build` on one server, both are replaced together; check that the
  `worker` container is running the new image before people use new screens.
- **Update refused because a company holds two GST bases (T-0499, DL-1837, DL-1839)**: LedgerForce supports
  one GST basis (cash or accruals) per company. If a company's tax settings hold both, the update
  step stops and setup prints how many companies and their ids (at most 20, then "and N more"). A
  company whose single-supply contract was made on another basis than its settings is refused the
  same way. No company data is changed by that step, but earlier steps of the same update stay
  applied, so restore the database backup taken before the update (see `backup-restore.md`)
  before you start the old version again. Do not record further BASs for those companies, and
  contact support. If setup says tax settings are being changed, stop the old version (api and
  worker) and run the update again.
- **Hardening in the stack**: every service has `no-new-privileges`; app containers drop all Linux
  capabilities and run read-only as non-root users; images are pinned by digest.

## Known limits (T-0094)

- Inviting further users needs their Keycloak account first (ADR-0027 invite model); a self-host
  helper for that is a later task. Until then, create users in the Keycloak admin console.
- The worker runs as `lf_app` only; pg-boss supervision as the schema owner (ADR-0029) does not
  run in this stack yet (open question with the product owner).
- Bank-detail routes answer 503 until a key service is configured (ADR-0030, T-0108).
- Running setup again adds any number series a company is missing (T-0516), for the one tenant this
  install is configured for (`LF_TENANT_SLUG`). A hosted set-up with many tenants needs an upgrade
  step that does the same for every tenant, as `lf_app` with one tenant transaction each; none
  exists yet (T-0516 security review I-4).

## Proving an install (CI)

`bash infra/compose/smoke.sh` builds the images, starts a throw-away stack, runs
`tests/install/install.smoke.spec.ts` (SS-PLAT-23: migrations, roles, sign-in page, the setup
link, the Owner's first sign-in with MFA, the spent one-time password, closed admin paths) and
removes the stack. The workflow `.github/workflows/install-smoke.yml` runs it on GitHub runners.
