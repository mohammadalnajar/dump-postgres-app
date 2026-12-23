import { useQuery } from '@tanstack/react-query'
import { Archive, Square } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router'
import { formatDuration } from '../../../shared/format.ts'
import type { RunDetail } from '../../../shared/types.ts'
import { api } from '../lib/api.ts'
import { queries } from '../lib/queries.ts'
import { useNow } from '../lib/time.ts'
import { isActive, RUN_KIND, RUN_STATUS, runTitle, runTrigger } from '../lib/words.ts'
import { At, CopyButton } from '../ui/bits.tsx'
import { Button, ButtonLink } from '../ui/button.tsx'
import { Confirm } from '../ui/dialog.tsx'
import { Load, Page, Section } from '../ui/page.tsx'
import { Steps } from '../ui/run.tsx'
import { Notice, StateLabel } from '../ui/state.tsx'

export function RunPage() {
  const { id = '' } = useParams()
  const run = useQuery(queries.run(id))
  return <Load query={run}>{(data) => <Content key={data.id} run={data} />}</Load>
}

function Content({ run }: { run: RunDetail }) {
  const [stopping, setStopping] = useState(false)
  const active = isActive(run)
  const { label, state } = RUN_STATUS[run.status]
  // A check or a copy that failed says nothing about whether the file still exists.
  const showBackup = run.backupId !== null && !active
  return (
    <Page
      title={runTitle(run)}
      back={{ to: '/activity', label: 'Activity' }}
      lead={
        <>
          {/* Spoken when it changes, so nobody has to keep checking. */}
          <p role="status">
            <StateLabel state={state}>{label}</StateLabel>
          </p>
          <p>{runTrigger(run)}.</p>
          <Timing run={run} />
        </>
      }
      actions={
        active ? (
          <Button icon={Square} onClick={() => setStopping(true)}>
            Stop
          </Button>
        ) : (
          showBackup && (
            <ButtonLink look="primary" icon={Archive} to={`/backups/${run.backupId}`}>
              Show the backup
            </ButtonLink>
          )
        )
      }
    >
      {run.error && (
        <div className="mb-6">
          <Notice state="bad" title={run.error.message}>
            {run.error.hint && <p>{run.error.hint}</p>}
          </Notice>
        </div>
      )}
      {!run.error && run.summary && (
        <div className="mb-6">
          <Notice state={state}>
            <p>{run.summary}</p>
          </Notice>
        </div>
      )}
      {run.steps.length > 0 && <Steps steps={run.steps} progress={run.progress} />}
      <Log run={run} />
      {stopping && active && (
        <Confirm
          title={`Stop this ${RUN_KIND[run.kind].toLowerCase()}?`}
          action="Stop it"
          dismiss="Let it run"
          onClose={() => setStopping(false)}
          onConfirm={() => api('POST', `/runs/${run.id}/cancel`)}
        >
          <p>
            {run.kind === 'restore'
              ? 'What was restored so far is removed again. A database that existed before keeps the contents it had.'
              : 'It stops at once, and the unfinished file is removed. Your other backups are not touched.'}
          </p>
        </Confirm>
      )}
    </Page>
  )
}

function Timing({ run }: { run: RunDetail }) {
  const now = useNow(isActive(run))
  if (!run.startedAt) return <p>Not started yet.</p>
  const took = run.finishedAt ? run.finishedAt - run.startedAt : Math.max(1000, now - run.startedAt)
  return (
    <p>
      <At at={run.startedAt} />, {run.finishedAt ? 'took' : 'running for'} {formatDuration(took)}.
    </p>
  )
}

/** The technical log. Follows new lines, unless somebody has scrolled up to read. */
function Log({ run }: { run: RunDetail }) {
  const ref = useRef<HTMLElement>(null)
  const follow = useRef(true)
  const { log } = run
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the log grows
  useEffect(() => {
    if (ref.current && follow.current) ref.current.scrollTop = ref.current.scrollHeight
  }, [log])
  if (!log) return null
  return (
    <Section
      title="Log"
      lead="What the PostgreSQL tools reported, for when you want the details."
      action={<CopyButton text={log} label="Copy the log" />}
    >
      <section
        ref={ref}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a box that scrolls has to be reachable by keyboard
        tabIndex={0}
        aria-label="Log"
        className="panel max-h-96 overflow-auto p-4"
        onScroll={(event) => {
          const box = event.currentTarget
          follow.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40
        }}
      >
        <pre className="font-mono text-sm whitespace-pre-wrap">{log}</pre>
      </section>
    </Section>
  )
}
