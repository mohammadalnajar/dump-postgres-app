import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { DEFAULT_DUMP_OPTIONS } from '../../../shared/options.ts'
import type { Database, Run, Schedule } from '../../../shared/types.ts'
import { api } from '../lib/api.ts'
import { queries } from '../lib/queries.ts'
import { Button } from '../ui/button.tsx'
import { Dialog } from '../ui/dialog.tsx'
import { DumpOptionsFields } from '../ui/dump-options.tsx'
import { ExtraSafety } from '../ui/extras.tsx'
import { Form, More, TextField, useForm } from '../ui/form.tsx'
import { Load } from '../ui/page.tsx'

export function BackupNowDialog({ database, onClose }: { database: Database; onClose: () => void }) {
  const schedules = useQuery(queries.schedules(database.id))
  return (
    <Dialog title={`Back up ${database.name} now`} onClose={onClose}>
      <Load query={schedules}>
        {(data) => <Content database={database} schedule={data[0]} onClose={onClose} />}
      </Load>
    </Dialog>
  )
}

function Content({
  database,
  schedule,
  onClose,
}: {
  database: Database
  schedule?: Schedule
  onClose: () => void
}) {
  const navigate = useNavigate()
  // What is good for the planned backups is most likely good for this one.
  const form = useForm(
    {
      note: '',
      options: schedule?.options ?? DEFAULT_DUMP_OPTIONS,
      testRestore: schedule?.testRestore ?? false,
      offsite: schedule?.offsite ?? false,
    },
    (value) => api<Run>('POST', `/databases/${database.id}/backup`, value),
    (run) => {
      onClose()
      navigate(`/activity/${run.id}`)
    },
  )
  return (
    <>
      <p className="mb-5 text-muted">
        The database stays in use while this runs. This backup is kept until you delete it: schedules only
        clean up their own.
      </p>
      <Form form={form} action="Start backup" cancel={<Button onClick={onClose}>Cancel</Button>}>
        <TextField
          name="note"
          label="Note"
          optional
          placeholder="Before the update to 2.4"
          autoCapitalize="sentences"
          value={form.value.note}
          onChange={(note) => form.set({ note })}
        />
        <ExtraSafety
          testRestore={form.value.testRestore}
          offsite={form.value.offsite}
          onlyRows={form.value.options.contents === 'data'}
          onChange={form.set}
        />
        <More label="What is in the backup">
          <DumpOptionsFields
            databaseId={database.id}
            value={form.value.options}
            onChange={(options) => form.set({ options })}
          />
        </More>
      </Form>
    </>
  )
}
