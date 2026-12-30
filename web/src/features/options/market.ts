export interface CalendarStatus {
  sessions?: [string, string][]
  collectionDay?: string
  collectionSlots?: string[]
  archiveSlots?: Record<string, string[]>
  mode?: string
  active: boolean | null
}

export function marketState(status: CalendarStatus, now: number) {
  const sessions = status.sessions ?? []
  const current = sessions.filter(([start]) => Date.parse(start) <= now).at(-1)
  const next = sessions.find(([start]) => Date.parse(start) > now)
  // Never extrapolate across a holiday or beyond the published calendar.
  if (!current || !next) {
    return { active: status.mode === 'static' ? null : status.active, summary: '', next: undefined }
  }
  const [open, close] = current
  const day = open.slice(0, 10)
  const active = now < Date.parse(close)
  const minutes = (Date.parse(close) - Date.parse(open)) / 60000
  const count = status.collectionDay === day ? status.collectionSlots?.length ?? 0 : undefined
  const archives = status.archiveSlots?.[day]?.length
  const total = Math.ceil(minutes / 30)
  const summary = day.slice(5) + ' 盘中采集 ' + (count ?? (active ? 0 : '—')) + '/' +
    Math.ceil(minutes / 5) + ' · 归档 ' + (archives == null ? '—' :
      archives + '/' + total + ' (' + Math.round(100 * archives / total) + '%)')
  return { active, summary, next: active ? close : next[0] }
}

export function staleQuote(active: boolean | null, now: number, updated: string, times: string[]) {
  return active !== false && [updated, ...times].some(t =>
    !Number.isFinite(Date.parse(t)) || now - Date.parse(t) > 600000)
}
