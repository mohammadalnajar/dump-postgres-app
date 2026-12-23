# To do

The old list is done, as far as it was about PostgreSQL backups. This is what could come next, the most useful first.

- [ ] Save the users of a server too. PostgreSQL keeps them outside the databases, so they are not in a backup (`pg_dumpall --globals-only`).
- [ ] Restore only some tables of a backup.
- [ ] Upload a backup file in the browser. Until then: put it in the `backups` folder and restart the app, and it is in the list.
- [ ] Publish a ready-made image, so that a server does not have to build one.
- [ ] Sign in with a passkey.
- [ ] Numbers for Prometheus.

## Decided against

- **MySQL and MongoDB.** Testing every backup by restoring it is the heart of this app, and that works in a completely different way for each kind of database.
- **Running queries on several databases at once.** A backup app should only need the right to read. This would need the right to change everything, everywhere.
