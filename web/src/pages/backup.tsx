import { useQuery } from '@tanstack/react-query'
import {
  ArchiveRestore,
  CloudUpload,
  Download,
  FlaskConical,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { formatBytes, formatContents, plural } from '../../../shared/format.ts'
import { hasOnlyRows } from '../../../shared/options.ts'
import type { Backup, Run } from '../../../shared/types.ts'
import { type ApiError, address, api, toApiError } from '../lib/api.ts'
import { queries, queryClient } from '../lib/queries.ts'
import { formatTime } from '../lib/time.ts'
import { toast } from '../lib/toast.ts'
import { backupFormat, backupLimits, backupPlace, VERIFICATION } from '../lib/words.ts'
import { Ago, At, Code, CopyButton, Facts } from '../ui/bits.tsx'
import { Button, ButtonLink } from '../ui/button.tsx'
import { Confirm, Dialog } from '../ui/dialog.tsx'
import { AreaField, CheckField, Form, More, useForm } from '../ui/form.tsx'
import { Load, Page, Problem, Section } from '../ui/page.tsx'
import { Notice } from '../ui/state.tsx'

export function BackupPage() {
  const { id = '' } = useParams()
  const backup = useQuery(queries.backup(id))
  return <Load query={backup}>{(data) => <Content key={data.id} backup={data} />}</Load>
}

const ORIGIN = {
  app: null,
  v1: 'Taken over from version 1',
  found: 'Found in the backup folder or the off-site storage',
}

function Content({ backup }: { backup: Backup }) {
  const [open, setOpen] = useState<'delete' | 'note' | null>(null)
  const [problem, setProblem] = useState<ApiError | null>(null)
  const navigate = useNavigate()
  const settings = useQuery(queries.settings)
  const system = useQuery(queries.system)
  const place = backupPlace(backup)
  const exists = backup.local || backup.offsiteAt !== null
  const canCopy = (settings.data?.offsite.enabled ?? false) && backup.local && backup.offsiteAt === null
  // Without tables there is nothing to restore the rows into.
  const canTest = (system.data?.testRestore.available ?? true) && !hasOnlyRows(backup.contents)

  const start = async (path: string, body?: unknown) => {
    setProblem(null)
    try {
      const run = await api<Run>('POST', `/backups/${backup.id}${path}`, body)
      navigate(`/activity/${run.id}`)
    } catch (error) {
      setProblem(toApiError(error))
    }
  }
  const change = async (changes: { pinned?: boolean; note?: string | null }) => {
    const saved = await api<Backup>('PATCH', `/backups/${backup.id}`, changes)
    queryClient.setQueryData(queries.backup(backup.id).queryKey, saved)
  }
  const { contents } = backup
  return (
    <Page
      title={`Backup of ${backup.databaseName}`}
      lead={
        <>
          <At at={backup.createdAt} />, <Ago at={backup.createdAt} />
        </>
      }
      back={{ to: '/backups', label: 'Backups' }}
      actions={
        exists && (
          <>
            <a
              href={address(`/backups/${backup.id}/download`)}
              download
              className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-edge bg-surface px-4 py-2 font-semibold no-underline hover:bg-sunken"
            >
              <Download aria-hidden className="size-5" />
              Download
            </a>
            <ButtonLink look="primary" icon={ArchiveRestore} to={`/backups/${backup.id}/restore`}>
              Restore
            </ButtonLink>
          </>
        )
      }
    >
      <Trust backup={backup} />
      {problem && (
        <div className="mt-3">
          <Problem error={problem} />
        </div>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        {exists && (
          <Button icon={FlaskConical} onClick={() => start('/verify', { testRestore: canTest })}>
            {canTest ? 'Restore as a test' : 'Check the file again'}
          </Button>
        )}
        {canCopy && (
          <Button icon={CloudUpload} onClick={() => start('/offsite')}>
            Copy off-site
          </Button>
        )}
        <Button
          icon={backup.pinned ? PinOff : Pin}
          onClick={async () => {
            await change({ pinned: !backup.pinned })
            toast(
              backup.pinned
                ? 'Schedules may delete this backup again.'
                : 'This backup is now kept until you delete it.',
            )
          }}
        >
          {backup.pinned ? 'Stop keeping' : 'Keep for good'}
        </Button>
        <Button icon={Pencil} onClick={() => setOpen('note')}>
          {backup.note ? 'Change note' : 'Add note'}
        </Button>
        <Button icon={Trash2} onClick={() => setOpen('delete')}>
          Delete
        </Button>
      </div>
      <Section title="Details">
        <div className="panel p-4 sm:p-5">
          <Facts
            items={[
              backup.note !== null && [
                'Note',
                <span key="note" className="whitespace-pre-wrap">
                  {backup.note}
                </span>,
              ],
              [
                'Database',
                backup.databaseId ? (
                  <Link key="database" to={`/databases/${backup.databaseId}`} className="link">
                    {backup.databaseName}
                  </Link>
                ) : (
                  `${backup.databaseName} (no longer in this app)`
                ),
              ],
              [
                'Made by',
                ORIGIN[backup.origin] ??
                  (backup.scheduleName
                    ? `The schedule “${backup.scheduleName}”`
                    : 'Hand, so schedules never delete it'),
              ],
              ['Size', formatBytes(backup.sizeBytes)],
              contents !== null && [
                'Contents',
                [
                  formatContents(contents),
                  backupLimits(backup, true),
                  contents.extensions.length > 0 && `Needs ${contents.extensions.join(', ')}`,
                ]
                  .filter(Boolean)
                  .join('. '),
              ],
              backup.serverVersion !== null && ['Made from', `PostgreSQL ${backup.serverVersion}`],
              ['Kind of file', backupFormat(backup)],
              [
                'Where',
                <span key="where" className={place.state === 'bad' ? 'font-semibold text-bad' : ''}>
                  {place.label}
                </span>,
              ],
              [
                'File',
                <span key="file" className="font-mono text-sm">
                  {backup.path}
                </span>,
              ],
              backup.sha256 !== null && [
                'SHA-256',
                <span key="hash" className="flex items-start gap-1">
                  <span className="font-mono text-sm">{backup.sha256}</span>
                  <span className="-my-2">
                    <CopyButton text={backup.sha256} label="Copy the SHA-256" />
                  </span>
                </span>,
              ],
              backup.runId !== null && [
                'Log',
                <Link key="run" to={`/activity/${backup.runId}`} className="link">
                  How this backup was made
                </Link>,
              ],
            ]}
          />
        </div>
      </Section>
      {exists && (
        <div className="mt-6">
          <More label="Restore it by hand, without this app">
            <ByHand backup={backup} />
          </More>
        </div>
      )}
      {open === 'note' && <NoteDialog backup={backup} save={change} onClose={() => setOpen(null)} />}
      {open === 'delete' && <DeleteBackup backup={backup} onClose={() => setOpen(null)} />}
    </Page>
  )
}

/** Can this backup be trusted, and how do we know? */
function Trust({ backup }: { backup: Backup }) {
  const { label, state } = VERIFICATION[backup.verification]
  const detail = backup.verificationDetail
  const missing = !backup.local && backup.offsiteAt === null
  if (missing) {
    return (
      <Notice state="bad" title="The file is missing">
        <p>It was moved or deleted outside this app. Put it back, or delete this entry.</p>
      </Notice>
    )
  }
  return (
    <Notice state={state} title={label}>
      <p>
        {detail?.message ??
          'Nobody knows yet whether this file is complete. Restore it as a test to find out.'}{' '}
        {backup.verifiedAt && (
          <span className="text-muted">
            Checked <Ago at={backup.verifiedAt} />.
          </span>
        )}
      </p>
      {detail?.notes && detail.notes.length > 0 && (
        <details className="mt-2">
          <summary className="link inline-block rounded py-1">
            {plural(detail.notes.length, 'thing')} to know when you restore it elsewhere
          </summary>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {detail.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </details>
      )}
    </Notice>
  )
}

function ByHand({ backup }: { backup: Backup }) {
  const name = (backup.path.split('/').at(-1) ?? '').replace(/\.age$/, '')
  const file = /^[\w.-]+$/.test(name) ? name : `'${name.replaceAll("'", "'\\''")}'`
  const onlyRows = hasOnlyRows(backup.contents)
  const from = backup.serverVersion?.split('.')[0]
  const target = `"postgres://user:password@host:5432/${onlyRows ? 'database' : 'new_database'}"`
  // The other tables in that database should not end up with half of the rows.
  const psql = onlyRows ? 'psql --set=ON_ERROR_STOP=1 --single-transaction' : 'psql'
  const command =
    backup.format === 'plain'
      ? name.endsWith('.gz')
        ? `gunzip --stdout ${file} | ${psql} ${target}`
        : `${psql} ${target} --file=${file}`
      : `pg_restore ${onlyRows ? '--single-transaction' : '--no-owner --no-privileges'} --dbname=${target} ${file}`
  return (
    <>
      <p>
        {onlyRows
          ? 'This needs a database that has the same tables already. Run it'
          : `Create an empty database first${from ? `, on a server with PostgreSQL ${from} or newer. Then` : ', then'} run this`}{' '}
        with the PostgreSQL client tools
        {backup.toolVersion && ` of version ${backup.toolVersion.split('.')[0]} or newer`}:
      </p>
      <Code text={command} label="Copy the command" />
      {onlyRows && (
        <p>
          Do the tables have newer rows too? Then set their sequences higher afterwards, or a new row can get
          a number that is taken. When this app restores, it takes care of that.
        </p>
      )}
      {backup.encrypted && (
        <>
          <p>
            The download above is already decrypted. The file on the disk is not. Open that one with the{' '}
            <span className="font-mono">age</span> program and the recovery key you saved:
          </p>
          <Code
            text={`age --decrypt --identity recovery-key.txt --output ${file} ${file.endsWith("'") ? `${file.slice(0, -1)}.age'` : `${file}.age`}`}
            label="Copy the command that decrypts"
          />
        </>
      )}
    </>
  )
}

function NoteDialog({
  backup,
  save,
  onClose,
}: {
  backup: Backup
  save: (changes: { note: string | null }) => Promise<void>
  onClose: () => void
}) {
  const form = useForm({ note: backup.note ?? '' }, ({ note }) => save({ note: note || null }), onClose)
  return (
    <Dialog title="Note" onClose={onClose}>
      <Form form={form} action="Save" cancel={<Button onClick={onClose}>Cancel</Button>}>
        <AreaField
          name="note"
          label="What should you remember about this backup?"
          autoFocus
          value={form.value.note}
          onChange={(note) => form.set({ note })}
        />
      </Form>
    </Dialog>
  )
}

function DeleteBackup({ backup, onClose }: { backup: Backup; onClose: () => void }) {
  const navigate = useNavigate()
  const [offsite, setOffsite] = useState(true)
  return (
    <Confirm
      title="Delete this backup?"
      action="Delete backup"
      onClose={onClose}
      onConfirm={async () => {
        await api('DELETE', `/backups/${backup.id}`, { offsite: backup.offsiteAt !== null && offsite })
        toast('The backup was deleted.')
        navigate('/backups')
        queryClient.removeQueries({ queryKey: ['backups', backup.id] })
        void queryClient.invalidateQueries({ queryKey: ['backups'] })
      }}
    >
      <p>
        {backup.databaseName}, {formatTime(backup.createdAt)}, {formatBytes(backup.sizeBytes)}. This cannot be
        undone.
      </p>
      {backup.offsiteAt !== null && (
        <CheckField
          label="Also delete the off-site copy"
          checked={offsite}
          onChange={setOffsite}
          hint="Without this it stays in the list, as a backup that is only off-site."
        />
      )}
    </Confirm>
  )
}
