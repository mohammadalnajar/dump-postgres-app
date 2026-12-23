import { useQuery } from '@tanstack/react-query'
import { formatBytes } from '../../../../shared/format.ts'
import type { SystemInfo } from '../../../../shared/types.ts'
import { queries } from '../../lib/queries.ts'
import { localZone } from '../../lib/settings.ts'
import { Facts } from '../../ui/bits.tsx'
import { Load, Page } from '../../ui/page.tsx'
import { Notice } from '../../ui/state.tsx'
import { BACK } from './settings.tsx'

export function AboutPage() {
  const system = useQuery({ ...queries.system, staleTime: 0 })
  return (
    <Page narrow title="About this installation" back={BACK}>
      <Load query={system}>{(data) => <Content system={data} />}</Load>
    </Page>
  )
}

function Content({ system }: { system: SystemInfo }) {
  const versions = system.tools.map((tool) => tool.version)
  return (
    <div className="grid gap-6">
      {!system.testRestore.available && (
        <Notice state="warn" title="Backups cannot be restored as a test here">
          <p>{system.testRestore.reason}</p>
        </Notice>
      )}
      <div className="panel p-4 sm:p-5">
        <Facts
          items={[
            ['Version', system.version],
            [
              'PostgreSQL tools',
              versions.length > 0 ? versions.join(', ') : 'None. No backup can be made without them.',
            ],
            system.testRestore.available && [
              'Test restores run on',
              `PostgreSQL ${system.testRestore.version}`,
            ],
            [
              'Backup folder',
              <span key="dir" className="font-mono text-sm break-all">
                {system.backupDir}
              </span>,
            ],
            system.disk !== null && [
              'Disk',
              `${formatBytes(system.disk.free)} free of ${formatBytes(system.disk.total)}`,
            ],
            [
              'Time zone of the server',
              system.timezone === localZone
                ? system.timezone
                : `${system.timezone}. This page shows times in yours, ${localZone}.`,
            ],
            ['Node.js', system.node],
            ['Runs in a container', system.inContainer ? 'Yes' : 'No'],
          ]}
        />
      </div>
    </div>
  )
}
