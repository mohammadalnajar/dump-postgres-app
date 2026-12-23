interface PageSettings {
  /** '' or '/sub/path', from APP_BASE_PATH. */
  basePath: string
  title: string
  /** The time zone of the server. */
  timezone: string
}

/** The server writes these into the page, so that one build works everywhere. */
function read(): PageSettings {
  const text = document.querySelector<HTMLMetaElement>('meta[name="app-settings"]')?.content
  return { basePath: '', title: 'Postgres Backup', timezone: 'UTC', ...(text ? JSON.parse(text) : {}) }
}

export const settings = read()

/** The time zone of the person at the screen. All times are shown in it. */
export const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || settings.timezone
