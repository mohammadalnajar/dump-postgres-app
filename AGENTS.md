# For AI assistants, and for people who are new here

A self-hosted app that backs up PostgreSQL databases and tests every backup by restoring it. [README.md](README.md) says what it does, how to run it and where everything is.

## Before you change something

- **The interface:** read [DESIGN.md](DESIGN.md) first, and follow it. Look at the result on a phone and on a desktop, in light and dark.
- **Anything that starts `pg_dump`, `pg_restore` or `psql`:** go through `server/pg`. Never build a command as text, and never put a value from a form in the arguments without `--option=` in front of it.
- **Anything that deletes or overwrites:** a backup may only disappear when a rule or a person says so. When in doubt, keep it.

## How the code is written

- Node.js runs the TypeScript directly. So imports end in `.ts`, and there are no enums, namespaces or parameter properties.
- Few packages, and none that run a script when they are installed. Before you add one, see whether Node.js or the browser can already do it.
- A comment says why, not what.
- Text that people read is plain English, in sentence case. It says what happened and what to do next.

## Before you say that it is done

```bash
npm run check && npm test
```

Then the part that you touched: `npm run test:integration` for the server, `npm run test:e2e` for the interface, `npm run test:image` for Docker or another version of PostgreSQL.

A test that fails is a finding. Do not switch it off.

## Never in this repository

- Passwords, keys, tokens, `.env`, or a backup of real data.
- Editor tasks that start by themselves. `.vscode/` is ignored for that reason.
