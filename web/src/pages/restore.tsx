import { useQuery } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router'
import { dayKey, formatBytes } from '../../../shared/format.ts'
import { hasOnlyRows } from '../../../shared/options.ts'
import type { RestoreInput } from '../../../shared/schemas.ts'
import type { Backup, Database, Run } from '../../../shared/types.ts'
import { api } from '../lib/api.ts'
import { queries } from '../lib/queries.ts'
import { localZone } from '../lib/settings.ts'
import { backupLimits, VERIFICATION } from '../lib/words.ts'
import { At } from '../ui/bits.tsx'
import { ButtonLink } from '../ui/button.tsx'
import { CheckField, ChoiceField, Form, SelectField, TextField, useForm } from '../ui/form.tsx'
import { Empty, Load, Page } from '../ui/page.tsx'
import { Notice, StateLabel } from '../ui/state.tsx'

export function RestorePage() {
  const { id = '' } = useParams()
  const backup = useQuery(queries.backup(id))
  const databases = useQuery(queries.databases)
  return (
    <Load query={backup}>
      {(data) => (
        <Page
          narrow
          title="Restore a backup"
          back={{ to: `/backups/${data.id}`, label: 'This backup' }}
          lead={
            <>
              <p>
                {data.databaseName}, <At at={data.createdAt} />, {formatBytes(data.sizeBytes)}
              </p>
              <StateLabel state={VERIFICATION[data.verification].state}>
                {VERIFICATION[data.verification].label}
              </StateLabel>
            </>
          }
        >
          <Load query={databases}>
            {(list) =>
              list.length === 0 ? (
                <Empty
                  title="There is no server to restore to"
                  action={
                    <ButtonLink look="primary" to="/databases/new">
                      Add a database
                    </ButtonLink>
                  }
                >
                  Add a database on the server first. An empty one is fine, for example “postgres”.
                </Empty>
              ) : (
                <RestoreForm backup={data} databases={list} />
              )
            }
          </Load>
        </Page>
      )}
    </Load>
  )
}

interface Values {
  mode: RestoreInput['mode']
  databaseId: string
  dbname: string
  confirm: string
  ownership: boolean
  safetyBackup: boolean
}

const STOP_FIRST =
  'Stop the programs that use the database first. They can keep the restore waiting, or write to it meanwhile.'

const major = (version: string | null) => Number.parseInt(version ?? '', 10)

/** A name that nobody uses yet, and that still says where it comes from. PostgreSQL allows 63 bytes. */
const newName = (backup: Backup, database?: Database) => {
  const base = (database?.dbname ?? backup.databaseName).toLowerCase().replace(/[^\w]+/g, '_')
  return `${base.slice(0, 40)}_restored_${dayKey(Date.now(), localZone).replaceAll('-', '')}`
}

function RestoreForm({ backup, databases }: { backup: Backup; databases: Database[] }) {
  const navigate = useNavigate()
  const own = databases.find((database) => database.id === backup.databaseId)
  const isSql = backup.format === 'plain'
  const onlyRows = hasOnlyRows(backup.contents)
  const form = useForm<Values, Run>(
    {
      mode: onlyRows ? 'add' : 'new',
      databaseId: (own ?? databases[0]!).id,
      dbname: newName(backup, own),
      confirm: '',
      // Users and tablespaces are only certain to exist on the server where the backup was made.
      ownership: own !== undefined,
      safetyBackup: true,
    },
    ({ mode, databaseId, dbname, confirm, ownership, safetyBackup }) => {
      const input: RestoreInput =
        mode === 'new'
          ? { mode, databaseId, dbname, ownership }
          : mode === 'add'
            ? { mode, databaseId, confirm, safetyBackup }
            : { mode, databaseId, confirm, ownership, safetyBackup }
      return api('POST', `/backups/${backup.id}/restore`, input)
    },
    (run) => navigate(`/activity/${run.id}`),
  )
  const { value, set } = form
  const { mode } = value
  const target = databases.find((database) => database.id === value.databaseId) ?? databases[0]!
  const older = major(target.serverVersion) < major(backup.serverVersion)
  const hasOwners = !onlyRows && backup.contents?.options?.ownership !== false
  return (
    <div className="panel p-5 sm:p-6">
      <Form
        form={form}
        action={
          { new: 'Restore', replace: `Replace ${target.dbname}`, add: `Add the rows to ${target.dbname}` }[
            mode
          ]
        }
        look={mode === 'replace' ? 'danger' : 'primary'}
        cancel={
          <ButtonLink look="quiet" to={`/backups/${backup.id}`}>
            Cancel
          </ButtonLink>
        }
      >
        {onlyRows ? (
          <Notice state="none" title="This backup has only rows, no tables">
            <p>
              They go into tables that exist already. If a row with the same key is there, nothing changes at
              all. A table without a key would get its rows twice, so empty that one first.
            </p>
          </Notice>
        ) : (
          <MissingParts backup={backup} replacing={mode === 'replace'} />
        )}
        {!onlyRows && !isSql && (
          <ChoiceField<Values['mode']>
            name="mode"
            label="Where should it go?"
            value={mode}
            onChange={(next) => set({ mode: next })}
            choices={[
              {
                value: 'new',
                label: 'Into a new database',
                hint: 'The safe way. Nothing that exists is changed. Look at the result first, then let your program use it.',
              },
              {
                value: 'replace',
                label: 'Replace an existing database',
                hint: 'Its tables are overwritten. If anything goes wrong halfway, nothing changes.',
              },
            ]}
          />
        )}
        {!onlyRows && isSql && (
          <Notice state="none" title="This goes into a new database">
            <p>A SQL file does not say what has to be removed first, so it cannot replace a database.</p>
          </Notice>
        )}
        <SelectField
          name="databaseId"
          label={
            { new: 'On the server of', replace: 'Database to replace', add: 'Database to add them to' }[mode]
          }
          value={value.databaseId}
          onChange={(databaseId) => set({ databaseId, ownership: databaseId === own?.id, confirm: '' })}
          options={databases.map((database) => ({
            value: database.id,
            label:
              mode === 'new'
                ? `${database.name} (${database.host}:${database.port})`
                : `${database.name}: ${database.dbname} on ${database.host}:${database.port}`,
          }))}
        />
        {older && !onlyRows && (
          <Notice state="warn" title={`This server has PostgreSQL ${major(target.serverVersion)}`}>
            <p>
              The backup was made from PostgreSQL {major(backup.serverVersion)}. Going back to an older
              version often fails, because it does not know everything that a newer one can do.
            </p>
          </Notice>
        )}
        {mode === 'new' && (
          <TextField
            name="dbname"
            label="Name of the new database"
            mono
            value={value.dbname}
            onChange={(dbname) => set({ dbname })}
            hint="It is created for you. The user of the connection above needs the right to create databases."
          />
        )}
        {hasOwners &&
          (isSql ? (
            <p className="text-muted">
              Users that the file names but that do not exist on this server are skipped and reported.
            </p>
          ) : (
            <CheckField
              label="Also restore owners and access rights"
              checked={value.ownership}
              onChange={(ownership) => set({ ownership })}
              hint={`${
                mode === 'new'
                  ? 'Users that do not exist on this server are skipped and reported.'
                  : 'Only works when this server has the same users.'
              } Without it, everything belongs to the user of the connection.`}
            />
          ))}
        {mode !== 'new' && (
          <>
            <CheckField
              label="Back up the current contents first"
              checked={value.safetyBackup}
              onChange={(safetyBackup) => set({ safetyBackup })}
              hint="Then there is a way back. If this backup fails, the restore does not start."
            />
            {mode === 'replace' ? (
              <Notice state="warn" title={`The tables in ${target.dbname} are overwritten`}>
                <p>
                  Every table that is in this backup goes back to how it was then, and later changes are lost.
                  Other tables stay as they are.
                </p>
                <p className="mt-2">{STOP_FIRST}</p>
              </Notice>
            ) : (
              <p>{STOP_FIRST}</p>
            )}
            <TextField
              name="confirm"
              label={`Type ${target.dbname} to confirm`}
              mono
              value={value.confirm}
              onChange={(confirm) => set({ confirm })}
            />
          </>
        )}
      </Form>
    </div>
  )
}

/** Says it before the restore when a backup does not have everything. */
function MissingParts({ backup, replacing }: { backup: Backup; replacing: boolean }) {
  const limits = backupLimits(backup, true)
  if (!limits) return null
  const { contents, excludeTableData = [] } = backup.contents?.options ?? {}
  const losesRows = replacing && (contents === 'schema' || excludeTableData.length > 0)
  return (
    <Notice state={losesRows ? 'bad' : 'warn'} title="This backup does not have everything">
      <p>
        {limits}.{losesRows && ' The rows that are there now are lost.'}
      </p>
    </Notice>
  )
}
