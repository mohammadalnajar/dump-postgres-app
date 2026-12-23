import { Cron } from 'croner'
import { joinWords } from './format.ts'

export type Frequency = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom'

export interface SimpleSchedule {
  frequency: Frequency
  /** hourly: run every this many hours. */
  everyHours: number
  hour: number
  minute: number
  /** weekly: 0 is Sunday. */
  weekdays: number[]
  /** monthly: 1 to 28, so that every month has it. */
  monthDay: number
  cron: string
}

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

export function cronProblem(cron: string, timezone: string): string | null {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone })
  } catch {
    return `The time zone "${timezone}" is not known.`
  }
  try {
    const next = new Cron(cron, { mode: '5-part', timezone, paused: true }).nextRun()
    return next ? null : 'This schedule never runs.'
  } catch (error) {
    const reason = error instanceof Error ? error.message.replace(/^CronPattern: /, '') : ''
    return `This is not a valid schedule. ${reason}`.trim()
  }
}

export function nextRuns(cron: string, timezone: string, count: number, from = new Date()): number[] {
  try {
    return new Cron(cron, { mode: '5-part', timezone, paused: true })
      .nextRuns(count, from)
      .map((date) => date.getTime())
  } catch {
    return []
  }
}

export function toCron(schedule: SimpleSchedule): string {
  const { frequency, everyHours, hour, minute, weekdays, monthDay } = schedule
  if (frequency === 'hourly')
    return everyHours === 1 ? `${minute} * * * *` : `${minute} */${everyHours} * * *`
  if (frequency === 'daily') return `${minute} ${hour} * * *`
  if (frequency === 'weekly') return `${minute} ${hour} * * ${[...weekdays].sort().join(',') || '1'}`
  if (frequency === 'monthly') return `${minute} ${hour} ${monthDay} * *`
  return schedule.cron
}

/** Recognises the patterns that the simple picker can make; everything else is "custom". */
export function fromCron(cron: string): SimpleSchedule {
  const simple: SimpleSchedule = {
    frequency: 'custom',
    everyHours: 6,
    hour: 3,
    minute: 0,
    weekdays: [1],
    monthDay: 1,
    cron,
  }
  const [minute = '', hour = '', day = '', month = '', weekday = '', ...rest] = cron.trim().split(/\s+/)
  if (rest.length > 0 || month !== '*' || !within(minute, 0, 59)) return simple
  simple.minute = Number(minute)

  const step = /^\*\/(\d+)$/.exec(hour)
  if (
    day === '*' &&
    weekday === '*' &&
    (hour === '*' || (step && [1, 2, 3, 4, 6, 8, 12].includes(Number(step[1]))))
  ) {
    return { ...simple, frequency: 'hourly', everyHours: step ? Number(step[1]) : 1 }
  }
  if (!within(hour, 0, 23)) return simple
  simple.hour = Number(hour)
  if (day === '*' && weekday === '*') return { ...simple, frequency: 'daily' }
  const weekdays = day === '*' ? parseWeekdays(weekday) : null
  if (weekdays) return { ...simple, frequency: 'weekly', weekdays }
  if (weekday === '*' && within(day, 1, 28)) return { ...simple, frequency: 'monthly', monthDay: Number(day) }
  return simple
}

/** "1,3" and "1-5" become day numbers with Sunday as 0; anything fancier is left to the custom field. */
function parseWeekdays(text: string): number[] | null {
  if (!/^[0-7](-[0-7])?(,[0-7](-[0-7])?)*$/.test(text)) return null
  const days = new Set<number>()
  for (const part of text.split(',')) {
    const [from = 0, to = from] = part.split('-').map(Number)
    if (to < from) return null
    for (let day = from; day <= to; day++) days.add(day % 7)
  }
  return [...days].sort()
}

const within = (text: string, min: number, max: number) =>
  /^\d{1,2}$/.test(text) && Number(text) >= min && Number(text) <= max

const clock = (hour: number, minute: number) =>
  `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`

const ordinal = (value: number) => {
  const suffix = value > 3 && value < 21 ? 'th' : (['th', 'st', 'nd', 'rd'][value % 10] ?? 'th')
  return `${value}${suffix}`
}

/** "Every day at 03:00", for any valid pattern. */
export function describeCron(cron: string): string {
  const simple = fromCron(cron)
  const time = clock(simple.hour, simple.minute)
  if (simple.frequency === 'hourly') {
    const past = simple.minute === 0 ? 'on the hour' : `at ${simple.minute} min past`
    return simple.everyHours === 1 ? `Every hour, ${past}` : `Every ${simple.everyHours} hours, ${past}`
  }
  if (simple.frequency === 'daily') return `Every day at ${time}`
  if (simple.frequency === 'weekly') {
    if (simple.weekdays.length === 7) return `Every day at ${time}`
    if (simple.weekdays.join() === '1,2,3,4,5') return `Every weekday at ${time}`
    return `Every ${joinWords(simple.weekdays.map((day) => DAY_NAMES[day]!))} at ${time}`
  }
  if (simple.frequency === 'monthly') return `On the ${ordinal(simple.monthDay)} of every month at ${time}`
  try {
    return new Cron(cron, { mode: '5-part', paused: true }).describe()?.replace(/\.$/, '') ?? cron
  } catch {
    return cron
  }
}
