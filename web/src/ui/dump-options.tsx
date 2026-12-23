import { useQuery } from '@tanstack/react-query'
import { Plus, X } from 'lucide-react'
import { type KeyboardEvent, useId, useState } from 'react'
import { formatBytes } from '../../../shared/format.ts'
import type { DumpOptions } from '../../../shared/schemas.ts'
import { queries } from '../lib/queries.ts'
import { Button } from './button.tsx'
import { CheckField, ChoiceField, SelectField } from './form.tsx'

type Kind = 'archive' | 'sql' | 'portable'

/**
 * What goes into a backup. The three kinds stand for combinations that work,
 * so nobody can choose one that cannot be restored.
 */
export function DumpOptionsFields({
  databaseId,
  value,
  onChange,
}: {
  databaseId: string
  value: DumpOptions
  onChange: (value: DumpOptions) => void
}) {
  const set = (changes: Partial<DumpOptions>) => onChange({ ...value, ...changes })
  const kind: Kind = value.format === 'custom' ? 'archive' : value.portable ? 'portable' : 'sql'
  const inspection = useQuery(queries.inspection(databaseId))
  const tables = inspection.data?.tables ?? []
  const schemas = inspection.data?.schemas ?? []
  return (
    <>
      <ChoiceField<Kind>
        name="kind"
        label="Kind of file"
        value={kind}
        onChange={(next) =>
          set({
            format: next === 'archive' ? 'custom' : 'plain',
            portable: next === 'portable',
            compression: next !== 'archive' && value.compression === 'zstd' ? 'gzip' : value.compression,
          })
        }
        choices={[
          {
            value: 'archive',
            label: 'PostgreSQL archive',
            hint: 'Best choice. Small, fast to restore, and single tables can be taken out of it.',
          },
          {
            value: 'sql',
            label: 'SQL file',
            hint: 'Readable text. Restore it with psql.',
          },
          {
            value: 'portable',
            label: 'SQL file for other tools',
            hint: 'Written with INSERT statements, for programs like Navicat or DBeaver. Large and slow to restore.',
          },
        ]}
      />
      {/* Side by side only where both fit: a dialog is narrow on a wide screen too. */}
      <div className="@container">
        <div className="grid gap-5 @xl:grid-cols-2">
          <SelectField
            name="options.compression"
            label="Compression"
            value={value.compression}
            onChange={(compression) => set({ compression })}
            options={[
              { value: 'gzip', label: 'gzip (works everywhere)' },
              ...(kind === 'archive'
                ? [{ value: 'zstd', label: 'zstd (faster, PostgreSQL 16 and later)' } as const]
                : []),
              { value: 'none', label: 'None' },
            ]}
          />
          <SelectField
            name="options.contents"
            label="Contents"
            value={value.contents}
            onChange={(contents) => set({ contents })}
            options={[
              { value: 'all', label: 'Everything' },
              { value: 'schema', label: 'Only the structure, no rows' },
              { value: 'data', label: 'Only the rows, no tables' },
            ]}
            hint={
              {
                all: undefined,
                schema: 'After a restore, all tables are empty.',
                data: 'To restore them, you need a database that has the same tables already.',
              }[value.contents]
            }
          />
        </div>
      </div>
      <NameList
        label="Tables without their rows"
        hint="For large logs or caches that you can do without. The table itself is kept, but empty."
        value={value.excludeTableData}
        onChange={(excludeTableData) => set({ excludeTableData })}
        suggestions={tables.map((table) => ({
          name: `${table.schema}.${table.name}`,
          note: formatBytes(table.bytes),
        }))}
        placeholder="schema.table"
      />
      <NameList
        label="Only these schemas"
        hint="Leave this empty to include all of them."
        value={value.includeSchemas}
        onChange={(includeSchemas) => set({ includeSchemas })}
        suggestions={schemas.map((name) => ({ name }))}
        placeholder="public"
      />
      <NameList
        label="Without these schemas"
        value={value.excludeSchemas}
        onChange={(excludeSchemas) => set({ excludeSchemas })}
        suggestions={schemas.map((name) => ({ name }))}
      />
      <CheckField
        label="Include owners and access rights"
        hint="Keep this on, unless you only want to restore on servers with other users."
        checked={value.ownership}
        onChange={(ownership) => set({ ownership })}
      />
    </>
  )
}

/** A list of names, with suggestions from the database when it can be reached. */
function NameList({
  label,
  hint,
  value,
  onChange,
  suggestions,
  placeholder,
}: {
  label: string
  hint?: string
  value: string[]
  onChange: (value: string[]) => void
  suggestions: { name: string; note?: string }[]
  placeholder?: string
}) {
  const id = useId()
  const [text, setText] = useState('')
  const add = () => {
    const name = text.trim()
    if (name && !value.includes(name)) onChange([...value, name])
    setText('')
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter') return
    // Enter adds the name here. It must not send the whole form.
    event.preventDefault()
    add()
  }
  return (
    <div>
      <label htmlFor={id} className="mb-1 block font-semibold">
        {label} <span className="font-normal text-muted">(optional)</span>
      </label>
      <div className="flex gap-2">
        <input
          id={id}
          list={`${id}-list`}
          aria-describedby={hint ? `${id}-hint` : undefined}
          className="control font-mono"
          placeholder={placeholder}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          onBlur={() => text.trim() && add()}
        />
        <datalist id={`${id}-list`}>
          {suggestions
            .filter(({ name }) => !value.includes(name))
            .map(({ name, note }) => (
              <option key={name} value={name}>
                {note}
              </option>
            ))}
        </datalist>
        <Button icon={Plus} onClick={add} aria-label={`Add to: ${label}`}>
          Add
        </Button>
      </div>
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-[0.9375rem]/snug text-muted">
          {hint}
        </p>
      )}
      {value.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-2">
          {value.map((name) => (
            <li
              key={name}
              className="flex min-h-11 max-w-full items-center rounded-lg border border-line bg-sunken pl-3 font-mono text-sm"
            >
              <span className="min-w-0">{name}</span>
              <button
                type="button"
                aria-label={`Remove ${name}`}
                className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted hover:text-ink"
                onClick={() => onChange(value.filter((each) => each !== name))}
              >
                <X aria-hidden className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
