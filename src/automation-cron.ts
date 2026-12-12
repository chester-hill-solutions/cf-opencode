/** Five-field local calendar expressions. No seconds, shell command or deployment binding. */
const months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]
const weekdays = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"]
const labels = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

interface Limits { first: number; last: number; names?: string[] }

function invalid(): never {
  throw new Error("Invalid five-field cron expression")
}

function value(input: string, { first, last, names }: Limits) {
  const named = names?.indexOf(input) ?? -1
  if (named >= 0) return named + first
  if (!/^\d{1,2}$/.test(input)) return invalid()
  const number = Number(input)
  return number >= first && number <= last ? number : invalid()
}

function range(source: string, limits: Limits) {
  const [body, stepText, extra] = source.split("/")
  if (!body || extra !== undefined) return invalid()
  const step = stepText === undefined ? 1 : value(stepText, { first: 1, last: limits.last - limits.first + 1 })
  if (body === "*") return { ...limits, step }
  const [start, end, rest] = body.split("-")
  if (rest !== undefined || (!end && stepText !== undefined)) return invalid()
  const first = value(String(start), limits)
  const last = end === undefined ? first : value(end, limits)
  if (first > last) return invalid()
  return { first, last, step }
}

function field(text: string, limits: Limits) {
  const values = new Set<number>()
  for (const item of text.split(",")) {
    const { first, last, step } = range(item, limits)
    for (let n = first; n <= last; n += step) values.add(limits.names === weekdays && n === 7 ? 0 : n)
  }
  return [...values].sort((a, b) => a - b)
}

function dayDescription(days: number[], week: number[], either: boolean) {
  const dow = week.length === 5 && week[0] === 1 && week[4] === 5 ? "weekdays" : week.map(n => labels[n]).join(", ")
  const dom = "month days " + days.join(", ")
  if (either) return dom + " or " + dow
  if (days.length === 31) return week.length === 7 ? "every day" : dow
  return week.length === 7 ? dom : dom + " on " + dow
}

function clockDescription(minutes: number[], hours: number[]) {
  const formatted = (numbers: number[]) => numbers.map(n => String(n).padStart(2, "0")).join(", ")
  if (hours.length === 1 && minutes.length === 1) return formatted(hours) + ":" + formatted(minutes)
  if (minutes.length === 60 && hours.length === 24) return "Every minute"
  const period = minutes[1]
  const regular = period && 60 % period === 0 && minutes.length === 60 / period && minutes.every((n, i) => n === i * period)
  const when = regular ? "Every " + period + " minutes" : "At minute " + formatted(minutes)
  return when + (hours.length === 24 ? " of every hour" : " during hours " + formatted(hours))
}

export function parseCron(expression: string) {
  const tokens = expression.trim().toUpperCase().split(/[ \t]+/)
  const [minute, hour, day, month, weekday] = tokens
  if (tokens.length !== 5 || !minute || !hour || !day || !month || !weekday || expression.length > 160) return invalid()
  const minutes = field(minute, { first: 0, last: 59 })
  const hours = field(hour, { first: 0, last: 23 })
  const days = field(day, { first: 1, last: 31 })
  const selectedMonths = field(month, { first: 1, last: 12, names: months })
  const week = field(weekday, { first: 0, last: 7, names: weekdays })
  // Traditional cron combines two restricted day fields with OR.
  const either = !day.startsWith("*") && !weekday.startsWith("*")
  const monthsText = selectedMonths.length === 12 ? "" : " in " + selectedMonths.map(n => months[n - 1]).join(", ")
  return {
    description: clockDescription(minutes, hours) + " · " + dayDescription(days, week, either) + monthsText,
    minutes: hours.flatMap(h => minutes.map(m => h * 60 + m)),
    matches(date: Date) {
      if (!selectedMonths.includes(date.getUTCMonth() + 1)) return false
      const dom = days.includes(date.getUTCDate())
      const dow = week.includes(date.getUTCDay())
      return either ? dom || dow : dom && dow
    },
  }
}
