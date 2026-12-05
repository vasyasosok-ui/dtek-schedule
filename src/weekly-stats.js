
import fs from "node:fs"
import path from "node:path"

const TIME_ZONE = "Europe/Kyiv"
const STATS_FILE_PATH = path.resolve(process.cwd(), "artifacts", "weekly-stats.json")

function parseDayToDate(dayValue) {
  if (!dayValue && dayValue !== 0) return null

  if (typeof dayValue === "number") {
    const ms = dayValue < 1e12 ? dayValue * 1000 : dayValue
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date
  }

  const str = String(dayValue).trim()

  if (/^\d+$/.test(str)) {
    const num = Number(str)
    const ms = num < 1e12 ? num * 1000 : num
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date
  }

  const dmyMatch = str.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/)
  if (dmyMatch) {
    const [, dd, mm, yyyy] = dmyMatch
    const date = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), 12))
    return Number.isNaN(date.getTime()) ? null : date
  }

  const ymdMatch = str.match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/)
  if (ymdMatch) {
    const [, yyyy, mm, dd] = ymdMatch
    const date = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), 12))
    return Number.isNaN(date.getTime()) ? null : date
  }

  const parsed = new Date(str)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function getKyivParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("ru-RU", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  }).formatToParts(date)

  const get = (type) => parts.find((p) => p.type === type)?.value || ""
  const year = Number(get("year"))
  const month = Number(get("month"))
  const day = Number(get("day"))
  const hour = Number(get("hour"))
  const minute = Number(get("minute"))
  const weekdayShort = get("weekday").toLowerCase()

  const dayKey = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
  const utcMidday = new Date(Date.UTC(year, month - 1, day, 12, 0, 0))

  return {
    year,
    month,
    day,
    hour,
    minute,
    weekdayShort,
    dayKey,
    utcMidday,
  }
}

function formatDayKeyRu(dayKey) {
  const [yyyy, mm, dd] = dayKey.split("-")
  return `${dd}.${mm}.${yyyy}`
}

function formatDayShortRu(dayKey) {
  const [yyyy, mm, dd] = dayKey.split("-")
  const date = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), 12, 0, 0))
  const weekday = new Intl.DateTimeFormat("ru-RU", {
    timeZone: TIME_ZONE,
    weekday: "short",
  })
    .format(date)
    .replace(/\.$/, "")
  const weekdayCap = weekday ? weekday.charAt(0).toUpperCase() + weekday.slice(1) : ""
  return `${weekdayCap}, ${dd}.${mm}`
}

export function formatMinutesHuman(totalMinutes) {
  const clamped = Math.max(0, Math.round(totalMinutes))
  const hours = Math.floor(clamped / 60)
  const minutes = clamped % 60
  if (minutes === 0) return `${hours} ч`
  if (hours === 0) return `${minutes} мин`
  return `${hours} ч ${minutes} мин`
}

export function loadWeeklyStats() {
  try {
    if (!fs.existsSync(STATS_FILE_PATH)) {
      return { days: {}, lastSentWeekEnd: null }
    }
    const raw = fs.readFileSync(STATS_FILE_PATH, "utf8")
    const parsed = JSON.parse(raw)
    return {
      days: parsed && typeof parsed.days === "object" && parsed.days ? parsed.days : {},
      lastSentWeekEnd: parsed?.lastSentWeekEnd || null,
    }
  } catch (error) {
    console.warn(`⚠️ Failed to load weekly stats: ${error.message}`)
    return { days: {}, lastSentWeekEnd: null }
  }
}

export function saveWeeklyStats(stats) {
  try {
    fs.writeFileSync(STATS_FILE_PATH, JSON.stringify(stats, null, 2) + "\n", "utf8")
  } catch (error) {
    console.warn(`⚠️ Failed to save weekly stats: ${error.message}`)
  }
}

export function recordDayScheduleStats({ dayValue, schedule, updatedAt }) {
  const date = parseDayToDate(dayValue)
  if (!date || !Array.isArray(schedule) || schedule.length === 0) return

  const { dayKey } = getKyivParts(date)
  let offMinutes = 0

  for (const slot of schedule) {
    if (slot.power) continue
    const [sh, sm] = String(slot.begin).split(":").map(Number)
    const [eh, em] = String(slot.end).split(":").map(Number)
    const start = sh * 60 + sm
    let end = eh * 60 + em
    if (end <= start) end += 24 * 60
    offMinutes += Math.max(0, end - start)
  }

  offMinutes = Math.min(24 * 60, Math.max(0, offMinutes))
  const onMinutes = Math.max(0, 24 * 60 - offMinutes)

  const stats = loadWeeklyStats()
  stats.days[dayKey] = {
    offMinutes,
    onMinutes,
    updatedAt: updatedAt || null,
    recordedAt: new Date().toISOString(),
  }
  saveWeeklyStats(stats)
}

function getPreviousWeekRange(nowKyiv) {
  // В JS/Intl weekdayShort для понедельника обычно "пн", для воскресенья "вс"
  const weekdayMap = {
    "пн": 1,
    "вт": 2,
    "ср": 3,
    "чт": 4,
    "пт": 5,
    "сб": 6,
    "вс": 7,
  }
  const isoWeekday = weekdayMap[nowKyiv.weekdayShort] || 1

  // Понедельник текущей недели
  const currentMondayMs = nowKyiv.utcMidday.getTime() - (isoWeekday - 1) * 86400 * 1000
  // Понедельник прошлой недели
  const prevMondayMs = currentMondayMs - 7 * 86400 * 1000
  // Воскресенье прошлой недели
  const prevSundayMs = currentMondayMs - 1 * 86400 * 1000

  const dayKeys = []
  for (let i = 0; i < 7; i++) {
    const d = new Date(prevMondayMs + i * 86400 * 1000)
    const parts = getKyivParts(d)
    dayKeys.push(parts.dayKey)
  }

  const startKey = dayKeys[0]
  const endKey = dayKeys[dayKeys.length - 1]

  return { dayKeys, startKey, endKey }
}

export function buildWeeklyReportIfDue({ addressLine, footer }) {
  const nowKyiv = getKyivParts(new Date())

  // Отправляем в понедельник с 08:00 по киевскому времени
  const isMonday = nowKyiv.weekdayShort === "пн"
  if (!isMonday || nowKyiv.hour < 8) {
    return null
  }

  const stats = loadWeeklyStats()
  const { dayKeys, startKey, endKey } = getPreviousWeekRange(nowKyiv)

  if (stats.lastSentWeekEnd === endKey) {
    return null
  }

  let totalOff = 0
  let totalOn = 0
  let recordedDaysCount = 0

  const breakdownLines = dayKeys.map((key) => {
    const entry = stats.days[key]
    const label = formatDayShortRu(key)
    if (!entry || typeof entry.offMinutes !== "number") {
      return `• <code>${label}</code>: нет данных`
    }

    recordedDaysCount += 1
    totalOff += entry.offMinutes
    totalOn += entry.onMinutes

    return `• <code>${label}</code>: без света <b>${formatMinutesHuman(entry.offMinutes)}</b> / со светом ${formatMinutesHuman(entry.onMinutes)}`
  })

  if (recordedDaysCount === 0) {
    return null
  }

  const avgOff = totalOff / recordedDaysCount
  const avgOn = totalOn / recordedDaysCount

  const bodyLines = [
    addressLine,
    `<b>Итоги прошлой недели (${formatDayKeyRu(startKey)} — ${formatDayKeyRu(endKey)}):</b>`,
    `Всего без света: <b>${formatMinutesHuman(totalOff)}</b> (в среднем ~${formatMinutesHuman(avgOff)} / сут)`,
    `Всего со светом: <b>${formatMinutesHuman(totalOn)}</b> (в среднем ~${formatMinutesHuman(avgOn)} / сут)`,
    `<b>По дням:</b>`,
    ...breakdownLines,
  ]

  return {
    weekEndKey: endKey,
    text: [bodyLines.join("\n"), footer].join("\n\n"),
  }
}

export function markWeeklyReportSent(weekEndKey) {
  const stats = loadWeeklyStats()
  stats.lastSentWeekEnd = weekEndKey
  saveWeeklyStats(stats)
}
