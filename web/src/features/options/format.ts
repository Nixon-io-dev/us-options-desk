export const money = (n: number, dp = 0) =>
  (n < 0 ? '−' : '') +
  '$' +
  Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp })
export const pct = (n: number, dp = 2) => n.toFixed(dp) + '%'
export const strike = (n: number) => Number(n.toFixed(3)).toString()

// The server sends ISO timestamps with the New York offset for that date.
export const et = (stamp: string, seconds = true) =>
  stamp.slice(5, 10) + ' ' + stamp.slice(11, seconds ? 19 : 16)

export function age(stamp: string, now = Date.now()) {
  const s = Math.floor((now - Date.parse(stamp)) / 1000)
  if (s < 0) return '时钟异常'
  if (s < 60) return s + ' 秒'
  if (s < 3600) return Math.floor(s / 60) + ' 分钟'
  if (s < 86400) return Math.floor(s / 3600) + ' 小时 ' + Math.floor((s % 3600) / 60) + ' 分'
  return Math.floor(s / 86400) + ' 天 ' + Math.floor((s % 86400) / 3600) + ' 小时'
}

export const rate = (v: number | null) => (v == null ? '—' : pct(v))
