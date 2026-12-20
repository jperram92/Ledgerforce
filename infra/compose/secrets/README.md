# infra/compose/secrets

Compose file secrets for the self-hosted install. Each file holds one value and is mounted at
`/run/secrets/<name>` only into the services that need it (see `compose.yaml`).

Generate them once with `bash infra/compose/init-secrets.sh`. The script never overwrites an
existing file. Everything in this folder except this README, `.gitignore` and the empty `none`
is ignored by git.
Do not commit these files, and keep a copy in your secret store or backup.

| File | Used by |
|---|---|
| `postgres_password` | postgres (superuser, bootstrap only; never used by the application) |
| `lf_migrator_password` | postgres, setup (migrations and queue install) |
| `lf_app_password` | postgres, setup, api, worker (application runtime) |
| `keycloak_db_password` | postgres, keycloak |
| `oidc_client_secret` | keycloak (realm import), api (OIDC client) |
| `keycloak_admin_client_secret` | keycloak (temporary bootstrap admin client), setup |

Optional bills-inbox provider keys (T-0356, ADR-0139; `init-secrets.sh` never creates them). Write
the key you got from the provider into the file and name it in `ledgerforce.env`
(`Docs/ops/install.md`). Unset, compose mounts the tracked empty `none` and the route answers 503;
never write anything into `none`.

| File (suggested name) | Variable in ledgerforce.env | Used by |
|---|---|---|
| `mailgun_signing_key` | `LF_MAILGUN_SIGNING_KEY_SECRET` | api (Mailgun inbound) |
| `sendgrid_inbound_public_key` | `LF_SENDGRID_INBOUND_PUBLIC_KEY_SECRET` | api (SendGrid Inbound Parse) |
| `postmark_inbound_credentials` | `LF_POSTMARK_INBOUND_CREDENTIALS_SECRET` | api (Postmark inbound) |
| `ses_inbound_aws_secret_access_key` | `LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY_SECRET` | api (SES via S3 + SNS) |

Optional outgoing email (T-0390, ADR-0046 amendment 1; `init-secrets.sh` never creates it). The SMTP
URL may carry a user and password, so it is a file, not a variable. Unset, compose mounts `none`
and no email is sent.

| File (suggested name) | Variable in ledgerforce.env | Used by |
|---|---|---|
| `smtp_url` | `LF_SMTP_URL_SECRET` (with `LF_SMTP_FROM`) | worker (invoice, reminder and security notice email) |
