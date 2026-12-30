# Changelog

What changed in each version. The numbers follow [Semantic Versioning](https://semver.org).

## [Unreleased]

### Changed

- The command to restore a backup by hand now says which version of PostgreSQL the server needs. An older server gives hundreds of errors.

### Fixed

- A backup that you started with "Back up now" never sent a message, not even when it failed. Now it does. "Also send a message after every good backup" counts for it too.

## [2.0.1] - 2026-12-23

### Added

- `APP_DATA` and `APP_BACKUPS` in `.env` say where the app keeps its files: another folder, or a Docker volume.

### Fixed

- `make up` stopped with "failed to parse platform" when Docker does not have its buildx plugin.
- In a new copy of the project, the app could not write in its folders and did not start, unless you were root or user 1001. Now `make up` arranges that. On a Mac it uses Docker volumes.
- `make deploy-prod` did not work with Compose 2.24.
- When the app does not start, `make up` shows why.

## [2.0.0] - 2026-12-23

Written again from scratch. Version 2 takes over the databases, schedules, passwords and backup files of version 1 at its first start. The README says how, under "Coming from version 1".

### Security

- **Removed a malicious program from this repository.** It was here from 14 to 25 June 2026, and again from 12 August 2026 until this version. A hidden task in `.vscode/tasks.json` ran `public/fonts/fa-solid-400.woff2` as soon as someone opened this folder in VS Code. That file is not a font but a program that downloads and runs other programs. If you got a copy of this project in one of those periods and opened it in VS Code, check that computer, and replace the passwords, tokens and keys on it. The app itself never used the file. The commit that brought it (`b439de8`) says 24 January, because it replaced an older commit and kept its date.
- A database name or an extra `pg_dump` argument could overwrite files and run programs on the server.
- The list of scheduled jobs showed the database passwords to every signed-in browser.
- Other websites could make changes in the name of a visitor who was signed in.
- The limit on wrong passwords could be avoided with a made-up address.
- `.env` was copied into the Docker image. If you gave an image of version 1 to someone else, replace every password and key that was in your `.env`.
- The container now runs without any rights and with a read-only disk, and only this machine can open its port.
- Every build takes the newest PostgreSQL tools. With tools from before August 2026, text in a SQL file could run commands, so the app refuses such files then.

### Added

- Every backup is read back and restored as a test, in a temporary PostgreSQL server inside the app.
- Restoring, into a new database or over an existing one, with a safety backup first. A backup with only the rows is added to tables that exist already.
- A backup of a part of a database says what it does not have, in the list and before a restore.
- Copies in S3 storage, and finding them again from a new server.
- Encryption of backup files with a recovery key.
- Messages by e-mail, Slack, Discord and webhook, and a call to an outside monitor.
- A strip for every database that shows the last 30 days.
- Progress while a backup runs, and a button to stop it.
- Two-factor sign-in, a list of signed-in devices, and a record of important actions.
- PostgreSQL 14 to 19, each with its own version of `pg_dump`.
- Rules such as "one a day for a week, one a month for a year", and backups that are kept for good.

### Changed

- **The Navicat style is now "portable SQL", made by `pg_dump` itself.** The old one could change data: a phone number such as `0612345678` lost its first zero, `t` became `true`, and backslashes disappeared. Together with `COPY` it often could not be restored at all. Do not trust old files in this style before you have restored one as a test.
- Backups go in a folder per database.
- One connection per database, instead of one inside every job.
- Tar files and folders are replaced by one compressed `.dump` file.
- `AUTO_CLEAN_DAYS` is now a rule of every schedule that had no rule of its own.
- One Docker image and two compose files. `make deploy-prod` still does what it did.

### Fixed

- Cleaning up after a job called `app` also deleted files of a job called `app_staging`.
- Starting with a different encryption key hid all jobs, and the next change erased them.
- A failed backup left an empty file in the list, as if it had worked.
- Signing in did not work in production without HTTPS.
- The app stopped completely when `pg_dump` was missing.

### Removed

- Extra `pg_dump` arguments. What they were used for is now in the form.
- Basic authentication. There is always an account now.
- The git hooks for commit dates and to-do lists, the helper scripts, and their `make` commands. `make` alone shows what there is.

## [1.1.0] - 2026-01-24

### Added
- **Documentation Structure**: Organized documentation into logical sections
  - `docs/deployment/` - Production deployment guides
  - `docs/features/` - Feature-specific documentation
  - `docs/development/` - Developer guides and tools
  - `docs/archive/` - Historical implementation notes
- **New Documentation**:
  - `docs/ARCHITECTURE.md` - Comprehensive system architecture documentation
  - `docs/API.md` - Complete API endpoint reference
  - `docs/README.md` - Documentation index and navigation guide
- **Sleep/Wake Detection**: Enhanced cron job documentation with laptop sleep/wake cycle detection
- **Health Check Script**: Documented `scripts/check-cron-health.js` for monitoring cron jobs

### Changed
- **Project Structure**: Reorganized root directory for better clarity
  - Moved test scripts from root to `test/` directory
  - Moved utility scripts from root to `scripts/` directory
  - Consolidated all documentation in organized `docs/` structure
- **README.md**: Updated project structure section to reflect current organization
- **TODO.md**: 
  - Updated to January 2026
  - Marked completed features (cron jobs, encryption, dark mode, health checks)
  - Reorganized priorities based on current state
  - Added "Recently Completed" section
- **CRON_JOBS.md**: Added comprehensive documentation for advanced features
  - Sleep/wake detection for laptop users
  - Concurrency protection
  - Performance monitoring
  - Health check script usage

### Removed
- **Redundant Docker Files**: 
  - `Dockerfile.alternative` - Backup/alternative version
  - `Dockerfile.backup` - Old backup version
  - `Dockerfile.prod` - Superseded by main Dockerfile
- **Unused Configuration**:
  - `docker-compose.prod-enhanced.yml` - Redundant configuration
- **Obsolete Code**:
  - `src/lib/cronManager.js` - Replaced by cronManagerSecure.js with encryption
- **Root Directory Cleanup**:
  - `test-user-issue.js` - Empty test file
  - `test.json` - Unused test data
  - `fix-docker-auth.sh` - One-time fix script no longer needed
- **Old Backup Files**: 
  - Removed 11 old SQL backup files from September 2025 (~176MB)
- **Reorganized Documentation** (moved, not deleted):
  - `DEPLOYMENT_ORACLE_VPS.md` → `docs/deployment/ORACLE-VPS.md`
  - `CRON_FIX_REPORT.md` → `docs/archive/`
  - `SLEEP_WAKE_SOLUTION.md` → `docs/archive/` (merged into CRON_JOBS.md)
  - `production-improvements.md` → `docs/archive/`
  - All implementation docs → `docs/archive/`

### Fixed
- **Import References**: Verified no broken imports after removing cronManager.js
- **File Organization**: Proper separation of tests, scripts, and documentation

### Security
- Retained `secure-setup.sh` for deployment security setup (generates encryption keys)
- All sensitive configuration files remain in .gitignore

## [1.0.0] - 2025-09-26

### Added
- **Automated Cron Job System**: Schedule database backups with cron expressions
- **AES-256-GCM Encryption**: Secure credential storage for cron jobs
- **Session-Based Authentication**: Modern login system with bcrypt password hashing
- **Backup Cleanup System**: Intelligent retention policies (days/count-based)
- **Navicat-Style Formatting**: Professional SQL dump formatting option
- **Confirmation Modal System**: Elegant UI confirmations for destructive actions
- **Health Check Endpoint**: `/health` for monitoring and uptime checks
- **Sleep/Wake Detection**: Smart detection for laptop-based development
- **Dark Mode UI**: Modern dark theme interface
- **Job-Specific Cleanup**: Isolated cleanup for each cron job
- **Docker Deployment**: Production-ready containerization
- **Comprehensive Documentation**: Feature guides and deployment docs

### Initial Features
- PostgreSQL backup creation with pg_dump
- Multiple output formats (plain, custom, tar, directory)
- Compression support for applicable formats
- Schema/data isolation options
- Backup file management (list, download, delete)
- Manual backup execution
- Environment-based configuration
