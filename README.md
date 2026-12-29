# Postgres Backup

Backs up your PostgreSQL databases on a schedule, proves that every backup works by restoring it, and puts one back when you need it. You do everything in the browser, and it runs on your own server.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.webp">
  <img src="docs/images/overview-light.webp" alt="The overview says that 2 of 4 databases are not safe. Every database has a row with its state, a strip with the backups of the last 30 days, and a button to back it up now." width="1280">
</picture>

- **Backs up** on a schedule or with one click, from PostgreSQL 14 to 19. The whole database, or the parts that you choose.
- **Tests every backup.** It reads the file back, restores it into a temporary database and counts the rows. You hear about a bad backup on the day it is made, not on the day you need it.
- **Restores** into a new database, or replaces an existing one. A restore that fails halfway changes nothing.
- **Keeps what you choose**, for example one a day for a week, one a week for a month, and one a month for a year.
- **Copies backups off-site** to any S3 storage, such as Cloudflare R2, Backblaze B2, Hetzner, Amazon or your own server.
- **Encrypts them** with a key that you keep.
- **Warns you** by e-mail, Slack, Discord or webhook when a backup fails or is suddenly much smaller.

<p>
  <img src="docs/images/phone-overview.webp" alt="The same overview on a phone." width="280">
  <img src="docs/images/phone-backup.webp" alt="A backup on a phone, in dark mode. It was restored as a test: 3 tables with 52,500 rows." width="280">
</p>

## Start

You need [Docker](https://docs.docker.com/get-started/get-docker/) with Compose 2.24 or newer.

```bash
git clone https://github.com/mohammadalnajar/dump-postgres-app.git
cd dump-postgres-app
make up
```

Without `make`, use these:

```bash
docker compose build
```

```bash
sh scripts/folders.sh
```

```bash
docker compose up -d --wait
```

```bash
docker logs dump_postgres_app
```

The first time takes a few minutes. Then you see a link such as `http://localhost:8080/setup?code=…`. Open it, create your account and add your first database. The code makes sure that nobody else can claim a new installation.

Is port 8080 taken? Make a file called `.env` with `APP_PORT=8081` in it, and run `make up` again.

### Where is your database?

| Your database runs | Use this host |
|---|---|
| on the same machine, not in Docker | `host.docker.internal`. On Linux, PostgreSQL has to let Docker in first. The app tells you which two lines to add |
| in a container on the same machine | the name of the container, after `docker network connect dump-postgres-app_default NAME` |
| on another server or at a provider | its normal address. With Supabase or Neon, use the direct connection and not the pooler. The app warns you when you mix them up |

You can paste a whole connection string (`postgres://…`), and the form fills itself in.

Backups only need to read. This makes a user for them:

```sql
CREATE USER backup PASSWORD 'choose-a-long-password';
GRANT pg_read_all_data TO backup;
```

To restore, the user also needs the right to create databases.

## On a server with HTTPS

The app is not meant to be on the internet without HTTPS. At first only the server itself can open it, so put a reverse proxy in front, such as nginx, Caddy or Traefik.

```bash
make deploy-prod
```

This creates the Docker networks `proxy` and `db_net` when they are missing, and then builds and starts the app. Let your proxy send visitors to:

- `http://dump_postgres_app:8080` when the proxy runs in Docker, in the network `proxy`;
- `http://127.0.0.1:8080` when it runs directly on the server.

[`nginx.conf.example`](nginx.conf.example) is complete for nginx. Any other proxy has to pass on the original `Host` header, `X-Forwarded-For` and `X-Forwarded-Proto`.

Databases in containers go in the network `db_net`. Then their name is enough as a host.

To get a newer version, run these two. The app keeps running while the new one is built. Do it every few months, also when nothing is new here: a build always takes the newest PostgreSQL tools and Node.js, and those repair security holes.

```bash
make update
```

```bash
make redeploy-prod
```

## Coming from version 1

Your databases, schedules, passwords and old backup files are taken over at the first start. The files of version 1 are only read and never changed, so you can go back.

1. Leave `.env` as it is. `CRON_ENCRYPTION_KEY` is needed one last time, to read the saved passwords.
2. Get the new version with `git pull`, and start it with `make deploy-prod` (on a server) or `make up` (on your own machine).
3. Open the link that it shows, and create your account. If there is no link, your old username and password still work.
4. Read the note at the top of the overview. It says what came over and what works differently now.
5. Clean up `.env`. `CRON_ENCRYPTION_KEY`, `AUTH_PASSWORD` and everything that is not in [`.env.example`](.env.example) are not used any more.

If the app says that it may not write in a folder, run this and start it again:

```bash
sudo chown -R 1001:1001 data backups
```

The [changelog](CHANGELOG.md) has the whole list of what changed.

## Restore

Open a backup and choose **Restore**. A new database is the safe way: look at the result first, and then let your program use it.

A backup of a part of a database says what it does not have. One with only the rows goes into tables that exist already: all of its rows, or none. The numbers that new rows get (sequences) do not go back.

You are never tied to this app. Every backup is a normal PostgreSQL file, and its page shows the exact command to restore it by hand:

```bash
pg_restore --no-owner --no-privileges --dbname="postgres://user:password@host:5432/new_database" shop.dump
```

Use a server and a `pg_restore` that are at least as new as the server that the backup came from. The page of the backup says which version that is.

Encrypted files end in `.age`. Open them first, with your recovery key and [age](https://github.com/FiloSottile/age) 1.3 or newer:

```bash
age --decrypt --identity recovery-key.txt --output shop.dump shop.dump.age
```

### When the whole server is gone

1. Install the app on a new server.
2. Go to **Settings → Encryption → Use a recovery key from another server**, and paste your key.
3. Go to **Settings → Off-site copies**, enter the same storage, save, and choose **Look for backups**.
4. Your backups are back in the list. Add the new database server and restore.

This only works when two things are not on the lost server: your **recovery key** and the **access to the storage**. Put both in your password manager today.

## Forgot your password

Run this on the server. It sets a new password, switches off two-factor sign-in and signs out every device.

```bash
make reset-password
```

Without `make`:

```bash
docker exec -it dump_postgres_app node server/cli.ts reset-password
```

## Settings

Everything about backups is in the app. What is about the installation goes in a file called `.env`. All of it is optional, and [`.env.example`](.env.example) explains every setting. The most useful ones:

| Setting | Normally | What it does |
|---|---|---|
| `APP_PORT` | `8080` | The port on your machine |
| `APP_BIND` | `127.0.0.1` | Who can open that port. `0.0.0.0` is everybody in the network |
| `APP_BASE_PATH` | empty | For an address such as `https://example.com/backup/` |
| `TZ` | `UTC` | Your time zone, for example `Europe/Amsterdam` |
| `TRUST_PROXY` | `0`, or `1` with `make deploy-prod` | How many reverse proxies are in front of the app |
| `APP_ENCRYPTION_KEY` | a file in `data` | The key for the saved passwords, if you want to keep it somewhere else |

Two folders hold everything:

- `backups` has the backup files.
- `data` has your account, the settings and `secret.key`, which opens the saved passwords. If you ever lose that key, move the folder away and start with an empty one. The app finds the files in `backups` again.

On a Mac, these are two Docker volumes instead, because a container often cannot write in a folder of a Mac. `make up` puts that choice in `.env`. This copies all of your backups to a normal folder:

```bash
docker cp dump_postgres_app:/app/backups ./copy-of-backups
```

To keep the backups on another disk, set `APP_BACKUPS=/path/to/folder` in `.env`. The folder has to belong to user 1001.

## How it protects you

- A new installation can only be claimed with the code from its log. Wrong passwords have to wait longer and longer. Two-factor sign-in is built in.
- Restoring into an existing database, deleting one together with its backups, showing the recovery key and changing the sign-in all ask for your password again, unless you entered it in the last ten minutes.
- Saved passwords are encrypted (AES-256-GCM) and never shown again. Whoever changes the address of a server has to enter its password again, so nobody can have it sent somewhere else.
- PostgreSQL programs are started directly, without a shell in between, and never with a password on the command line, where others could read it.
- A backup file is treated as something a stranger made. It is tested as a user without rights, and commands in it that would start a program on this server are refused.
- The container has a read-only disk, a user without rights and no secrets inside.
- There is no tracking and no check for updates. The app only talks to your databases, and to the storage and message services that you enter.

Whoever controls the server also controls the app. That is why an off-site copy matters, preferably with an access key that cannot delete. The app works with such a key.

## Work on it

You need Node.js 24.12 or newer. The tests also need PostgreSQL on your machine.

```bash
make dev
```

This starts it with live reload at `http://localhost:5173`.

| Command | What it does | Time |
|---|---|---|
| `npm run check` | Types and code style | seconds |
| `npm test` | Unit tests | seconds |
| `npm run test:integration` | The real server with a real PostgreSQL | about a minute |
| `npm run test:e2e` | A real browser: every page on four screen sizes, light and dark, with an accessibility scan | about a minute |
| `npm run test:image` | The integration tests inside the Docker image, with PostgreSQL 14 to 19 | about five minutes |

GitHub runs all of them for every change, the last one on Intel and on ARM.

```
server/      The program. Node.js runs the TypeScript as it is, without a build step.
  pg/        Everything that starts pg_dump, pg_restore and psql
  jobs/      Backup, test, copy, restore, clean up, and the schedule
  http/      The API and its protection
  auth/      Account, sessions, limits on wrong passwords
  db/ data/  SQLite: databases, schedules, backups, settings
  offsite/   S3 storage
  notify/    E-mail and webhooks
  legacy/    Takes over the data of version 1
web/         The interface, with React and Tailwind CSS
shared/      Rules that both sides use, such as what a form accepts
test/        unit, integration and e2e
```

Read [DESIGN.md](DESIGN.md) before you change the interface.

## What it does not do

- **Other databases** than PostgreSQL.
- **Going back to any minute** of the day. You go back to a backup. If losing a few hours of changes is too much, use [pgBackRest](https://pgbackrest.org) for that, and this app for files that you can restore anywhere.
- **The users of a server.** PostgreSQL keeps them outside the databases, so they are not in a backup. Save them with `pg_dumpall --globals-only`, or create them again on a new server.
- **Several accounts** for the app. There is one, for the person who looks after the backups.

## Licence

MIT. Do what you want with it, but there is no warranty.
