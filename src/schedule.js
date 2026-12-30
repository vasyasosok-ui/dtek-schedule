import { chromium } from "playwright"

import {
  checkIsNight,
  createPeriod,
  getCurrentTime,
  getNextDay,
  loadLastMessage,
  saveLastMessage,
  useSchedule,
} from "./helpers.js"
import {
  ADDRESS_CITY,
  ADDRESS_HOUSE,
  ADDRESS_STREET,
  hours,
  PowerState,
  SHUTDOWNS_PAGE,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID,
  RETRIES_TIMEOUT,
  RETRIES_MAX_COUNT,
} from "./constants.js"
import {
  buildWeeklyReportIfDue,
  markWeeklyReportSent,
  recordDayScheduleStats,
} from "./weekly-stats.js"

const ADDRESS_KEY = "ADDRESS"
const TIME_ZONE = "Europe/Kyiv"
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

const DayTitleRu = Object.freeze({
  TODAY: "График отключений на сегодня",
  TOMORROW: "График отключений на завтра",
})

function mapCellClassToPowerState(className = "") {
  const classes = String(className)
    .split(/\s+/)
    .map((c) => c.trim())
    .filter(Boolean)

  if (classes.includes("cell-scheduled")) return PowerState.OFF
  if (classes.includes("cell-first-half")) return PowerState.HALF_OFF
  if (classes.includes("cell-second-half")) return PowerState.HALF_ON
  if (classes.includes("cell-non-scheduled")) return PowerState.ON

  return null
}

function getNextUtcMiddayTimestamp(baseTimestamp) {
  const baseDate = new Date(Number(baseTimestamp) * 1000)
  const utcMidday = new Date(
    Date.UTC(
      baseDate.getUTCFullYear(),
      baseDate.getUTCMonth(),
      baseDate.getUTCDate() + 1,
      12,
      0,
      0
    )
  )
  return Math.floor(utcMidday.getTime() / 1000)
}

function parseDateFromTabText(text = "", fallbackDate = new Date()) {
  const match = String(text).match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})/)
  if (!match) {
    const utcMidday = new Date(
      Date.UTC(
        fallbackDate.getUTCFullYear(),
        fallbackDate.getUTCMonth(),
        fallbackDate.getUTCDate(),
        12,
        0,
        0
      )
    )
    return Math.floor(utcMidday.getTime() / 1000)
  }

  const day = Number(match[1])
  const month = Number(match[2]) - 1
  let year = Number(match[3])
  if (year < 100) year += 2000

  const utcMidday = new Date(Date.UTC(year, month, day, 12, 0, 0))
  return Math.floor(utcMidday.getTime() / 1000)
}

function extractUpdateDateTime(text = "") {
  const cleanText = String(text).replace(/\u00a0/g, " ")

  const timeFirstMatch = cleanText.match(
    /(\d{1,2}:\d{2}\s+\d{1,2}[./-]\d{1,2}[./-]\d{2,4})/
  )
  if (timeFirstMatch) return timeFirstMatch[1].trim()

  const dateFirstMatch = cleanText.match(
    /(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}(?:\s+\d{1,2}:\d{2})?)/
  )
  if (dateFirstMatch) return dateFirstMatch[1].trim()

  const labelMatch = cleanText.match(
    /Дата (?:та час останнього )?оновлення інформації\s*(?:–|—|-|:)?\s*([^\n]+)/i
  )
  return labelMatch ? labelMatch[1].trim() : null
}

async function dismissAttentionModal(page) {
  const openModal = page
    .locator("#modal-attention.is-open, .micromodal-slide.is-open")
    .first()
  if ((await openModal.count()) === 0) return

  const closeButtons = openModal.locator(
    "button, [data-micromodal-close]:not(.modal__overlay), .modal__close, .btn"
  )
  if ((await closeButtons.count()) > 0) {
    for (let i = 0; i < (await closeButtons.count()); i++) {
      const btn = closeButtons.nth(i)
      const txt = ((await btn.innerText().catch(() => "")) || "")
        .trim()
        .toLowerCase()
      if (
        txt.includes("зрозум") ||
        txt.includes("прийм") ||
        txt.includes("ок") ||
        txt.includes("закр") ||
        txt === "×" ||
        txt === "x" ||
        i === 0
      ) {
        await btn.click({ force: true, timeout: 2000 }).catch(() => {})
        await page.waitForTimeout(200)
        if ((await openModal.count()) === 0) return
      }
    }
  }

  await page.keyboard.press("Escape").catch(() => {})
  await page.waitForTimeout(200)

  if ((await openModal.count()) > 0) {
    await page.evaluate(() => {
      document
        .querySelectorAll("#modal-attention.is-open, .micromodal-slide.is-open")
        .forEach((el) => {
          el.classList.remove("is-open")
          el.setAttribute("aria-hidden", "true")
          el.style.display = "none"
        })
    })
  }
}

async function selectAutocompleteOption(page, inputLocator, value) {
  await dismissAttentionModal(page)
  await inputLocator.waitFor({ state: "visible", timeout: 15000 })
  await dismissAttentionModal(page)
  await inputLocator.click()
  await inputLocator.fill("")
  await inputLocator.type(value, { delay: 60 })

  const optionSelectors = [
    ".autocomplete-items div",
    ".autocomplete-suggestion",
    ".ui-menu-item",
    "[role='option']",
    "li",
  ]

  for (const selector of optionSelectors) {
    const items = page.locator(selector).filter({ hasText: value })
    const count = await items.count()
    if (count > 0) {
      await items.first().click({ timeout: 5000 })
      return
    }
  }

  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter")
}

async function readActiveTableData(page) {
  await page.locator("table tbody tr td[class*='cell-']").first().waitFor({
    state: "visible",
    timeout: 5000,
  })

  return await page.evaluate(() => {
    const tables = Array.from(document.querySelectorAll("table"))
    const table =
      tables.find(
        (t) => t.querySelectorAll("tbody tr td[class*='cell-']").length >= 24
      ) ||
      tables[0] ||
      null
    if (!table) return null

    const cells = Array.from(table.querySelectorAll("tbody tr td[class*='cell-']"))
    if (cells.length < 24) return null

    const hourMap = {}
    cells.slice(0, 24).forEach((cell, idx) => {
      hourMap[idx + 1] = cell.className || ""
    })

    const signature = cells
      .slice(0, 24)
      .map((cell) => cell.className || "")
      .join("|")

    const bodyText = document.body?.innerText || ""
    const updateMatch = bodyText.match(
      /Дата (?:та час останнього )?оновлення інформації\s*(?:–|—|-|:)?\s*([^\n]+)/i
    )

    return {
      hourMap,
      signature,
      updatedAtRaw: updateMatch ? updateMatch[1].trim() : bodyText,
    }
  })
}

async function waitForTableSignatureChange(page, prevSignature, maxWaitMs = 6000) {
  if (!prevSignature) {
    await page.waitForTimeout(500)
    return true
  }

  const startedAt = Date.now()
  while (Date.now() - startedAt < maxWaitMs) {
    const current = await readActiveTableData(page).catch(() => null)
    if (current && current.signature && current.signature !== prevSignature) {
      await page.waitForTimeout(250)
      return true
    }
    await page.waitForTimeout(150)
  }

  return false
}

function areHourStatesEqual(a, b) {
  if (!a || !b) return false
  for (let h = 1; h <= 24; h++) {
    if (a[h] !== b[h]) return false
  }
  return true
}

function translateEmergencyReason(reasonRaw = "") {
  const clean = String(reasonRaw).trim()
  if (!clean) return "Отключение электроэнергии по адресу"

  if (/Стабілізаційне відключення/i.test(clean)) {
    return "Стабилизационное отключение (по графику почасовых отключений)"
  }
  if (/Екстрені відключення/i.test(clean)) {
    return "Экстренные отключения (аварийные, без применения графика почасовых отключений)"
  }
  if (/Аварійне/i.test(clean)) {
    return "Аварийное отключение без применения графика почасовых отключений"
  }

  return clean
}

async function readEmergencyShutdownNotice(page) {
  await page.waitForTimeout(1500)

  return await page.evaluate(() => {
    const candidates = Array.from(
      document.querySelectorAll("div, section, article, p")
    )

    const matchedEl = candidates.find((el) => {
      const text = (el.innerText || "").trim()
      if (!text || text.length > 1500) return false
      return (
        /Причина:/i.test(text) ||
        /Екстрені відключення/i.test(text) ||
        /Стабілізаційне відключення/i.test(text) ||
        /Аварійне без застосування графіку погодинних відключень/i.test(text) ||
        /Графіки стабілізаційних відключень не діють/i.test(text)
      )
    })

    if (!matchedEl) return null

    const rawText = (matchedEl.innerText || "").trim()
    const lines = rawText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)

    const reasonMatch = rawText.match(/Причина:\s*([^\n]+)/i)
    const startMatch = rawText.match(/Час початку\s*(?:–|—|-|:)\s*([^\n]+)/i)
    const restoreMatch = rawText.match(
      /Орієнтовний час відновлення електроенергії\s*(?:–|—|-|:)\s*([^\n]+)/i
    )
    const updateMatch = rawText.match(
      /Дата оновлення інформації\s*(?:–|—|-|:)?\s*([^\n]+)/i
    )

    const reason = reasonMatch
      ? reasonMatch[1].trim()
      : lines.find(
          (l) =>
            /Стабілізаційне відключення|Екстрені відключення|Аварійне/i.test(l)
        ) || "Отключение электроэнергии по адресу"

    const restoreRaw = restoreMatch ? restoreMatch[1].trim() : null
    const restoreTime = restoreRaw
      ? restoreRaw.replace(/^до\s+/i, "").trim()
      : null

    return {
      reasonRaw: reason,
      startTime: startMatch ? startMatch[1].trim() : null,
      restoreTime,
      updatedAtRaw: updateMatch ? updateMatch[1].trim() : rawText,
    }
  })
}

function buildHourStates(hourMap) {
  if (!hourMap) return null

  const result = {}
  let hasAnyKnownState = false

  for (let h = 1; h <= 24; h++) {
    const state = mapCellClassToPowerState(hourMap[h])
    if (state) {
      result[h] = state
      hasAnyKnownState = true
    }
  }

  return hasAnyKnownState ? result : null
}

const getShutdownsData = async ({ attempt = 0 } = {}) => {
  console.log(
    `🌀 Getting shutdowns data for address (${ADDRESS_CITY}, ${ADDRESS_STREET}, ${ADDRESS_HOUSE})...`
  )

  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  })
  let context = null
  let page = null
  let mainResponse = null
  let forbiddenDetected = false

  try {
    context = await browser.newContext({
      locale: "uk-UA",
      timezoneId: TIME_ZONE,
      viewport: { width: 1366, height: 768 },
      userAgent: DEFAULT_USER_AGENT,
    })
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined })
    })

    page = await context.newPage()
    mainResponse = await page.goto(SHUTDOWNS_PAGE, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    })
    if (mainResponse && mainResponse.status() === 403) {
      forbiddenDetected = true
      throw new Error("HTTP 403 Forbidden from DTEK site")
    }
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {})

    await dismissAttentionModal(page)
    await page.waitForTimeout(400)
    await dismissAttentionModal(page)

    const cityInput = page
      .locator("#city, input[name='city'], input[placeholder*='нас. пункт']")
      .first()
    await selectAutocompleteOption(page, cityInput, ADDRESS_CITY)

    const streetInput = page
      .locator("#street, input[name='street'], input[placeholder*='вулиц']")
      .first()
    await selectAutocompleteOption(page, streetInput, ADDRESS_STREET)

    const houseInput = page
      .locator(
        "#house, #house_num, input[name*='house'], input[placeholder*='будин']"
      )
      .first()
    await selectAutocompleteOption(page, houseInput, ADDRESS_HOUSE)

    await dismissAttentionModal(page)

    const todayTab = page
      .locator("button, a, div, label")
      .filter({ hasText: /на сьогодні/i })
      .first()
    const tomorrowTab = page
      .locator("button, a, div, label")
      .filter({ hasText: /на завтра/i })
      .first()

    let todayTimestamp = null
    let todayStates = null
    let todaySignature = null
    let updatedAt = null

    if ((await todayTab.count()) > 0) {
      const todayLabel = (await todayTab.innerText().catch(() => "")) || ""
      todayTimestamp = parseDateFromTabText(todayLabel, new Date())
      await todayTab.click().catch(() => {})
      await page.waitForTimeout(400)
    }

    const todayTable = await readActiveTableData(page).catch(() => null)
    if (todayTable) {
      if (!todayTimestamp) {
        todayTimestamp = parseDateFromTabText("", new Date())
      }
      todayStates = buildHourStates(todayTable.hourMap)
      todaySignature = todayTable.signature || null
      updatedAt = extractUpdateDateTime(todayTable.updatedAtRaw)
    }

    if (!todayStates) {
      const emergencyNotice = await readEmergencyShutdownNotice(page)
      if (emergencyNotice) {
        console.log("✅ Shutdown notice detected.")
        return {
          emergency: {
            reason: translateEmergencyReason(emergencyNotice.reasonRaw),
            startTime: emergencyNotice.startTime,
            restoreTime: emergencyNotice.restoreTime,
          },
          update:
            extractUpdateDateTime(emergencyNotice.updatedAtRaw) ||
            getCurrentTime(),
        }
      }

      console.log("🔋 No scheduled table and no shutdown notice found.")
      return {
        today: null,
        data: {},
        emergency: null,
        update: getCurrentTime(),
      }
    }

    let tomorrowTimestamp = null
    let tomorrowStates = null

    if ((await tomorrowTab.count()) > 0 && todayTimestamp) {
      const tomorrowLabel =
        (await tomorrowTab.innerText().catch(() => "")) || ""
      const fallbackTomorrowDate = new Date(
        getNextUtcMiddayTimestamp(todayTimestamp) * 1000
      )
      let parsedTomorrowTs = parseDateFromTabText(
        tomorrowLabel,
        fallbackTomorrowDate
      )
      if (!parsedTomorrowTs || parsedTomorrowTs <= todayTimestamp) {
        parsedTomorrowTs = getNextUtcMiddayTimestamp(todayTimestamp)
      }
      tomorrowTimestamp = parsedTomorrowTs

      await dismissAttentionModal(page)
      await tomorrowTab.click().catch(() => {})
      const tableChanged = await waitForTableSignatureChange(
        page,
        todaySignature,
        6000
      )
      const tomorrowTable = await readActiveTableData(page).catch(() => null)
      const candidateTomorrowStates = tomorrowTable
        ? buildHourStates(tomorrowTable.hourMap)
        : null

      const looksLikeUnchangedTodayTable =
        !tableChanged &&
        (!tomorrowTable?.signature || tomorrowTable.signature === todaySignature) &&
        areHourStatesEqual(candidateTomorrowStates, todayStates)

      if (candidateTomorrowStates && !looksLikeUnchangedTodayTable) {
        tomorrowStates = candidateTomorrowStates
        console.log(
          `📅 Tomorrow schedule detected (${getDateDayKey(tomorrowTimestamp) || tomorrowTimestamp}).`
        )
        if (!updatedAt && tomorrowTable.updatedAtRaw) {
          updatedAt = extractUpdateDateTime(tomorrowTable.updatedAtRaw)
        }
      } else {
        console.log(
          "⚠️ Tomorrow schedule not ready or unchanged after click, waiting for next run."
        )
      }
    }

    const dataByDay = {}
    if (todayStates) {
      dataByDay[todayTimestamp] = {
        [ADDRESS_KEY]: todayStates,
      }
    }
    if (tomorrowTimestamp && tomorrowStates && tomorrowTimestamp !== todayTimestamp) {
      dataByDay[tomorrowTimestamp] = {
        [ADDRESS_KEY]: tomorrowStates,
      }
    }

    console.log("✅ Getting shutdowns data finished.")

    return {
      today: todayTimestamp,
      data: dataByDay,
      emergency: null,
      update: updatedAt || getCurrentTime(),
    }
  } catch (error) {
    console.error(`❌ Getting shutdowns data failed: ${error.message}.`)
    if (page) {
      const status = mainResponse ? mainResponse.status() : "n/a"
      const statusText = mainResponse ? mainResponse.statusText() : "n/a"
      const serverHeader = mainResponse
        ? mainResponse.headers()["server"] || "n/a"
        : "n/a"
      const cfRay = mainResponse
        ? mainResponse.headers()["cf-ray"] || "n/a"
        : "n/a"
      const currentUrl = page.url()
      const pageTitle = await page.title().catch(() => "n/a")
      const bodySnippet = await page
        .evaluate(() =>
          (document.body?.innerText || "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 400)
        )
        .catch(() => "n/a")
      console.error(
        `🔎 Debug info: status=${status} ${statusText} | server=${serverHeader} | cf-ray=${cfRay} | url=${currentUrl} | title=${pageTitle} | text=${bodySnippet}`
      )
    }
  } finally {
    await context?.close().catch(() => {})
    await browser.close()
  }

  if (forbiddenDetected) {
    console.warn(
      "🛑 DTEK blocked GitHub Actions runner IP (403). Skipping retries for this run."
    )
    return {
      blocked: true,
      today: null,
      data: {},
      emergency: null,
      update: getCurrentTime(),
    }
  }

  if (attempt < RETRIES_MAX_COUNT) {
    console.log("🌀 Try getting shutdowns data again...")
    await new Promise((resolve) => setTimeout(resolve, RETRIES_TIMEOUT))
    return await getShutdownsData({ attempt: attempt + 1 })
  }

  throw Error(
    `❌ Getting shutdowns data failed after ${RETRIES_MAX_COUNT} retries.`
  )
}

function generateSchedule({ data }) {
  if (!data) return null

  console.log("🌀 Generating schedule...")

  try {
    const [schedule, setSchedule] = useSchedule([])

    hours.forEach((hour) => {
      const state = data[hour + 1]

      switch (state) {
        case PowerState.ON:
          setSchedule(createPeriod({ hour, power: true }))
          break

        case PowerState.OFF:
          setSchedule(createPeriod({ hour, power: false }))
          break

        case PowerState.HALF_ON:
          setSchedule(createPeriod({ hour, endMin: 30, power: true }))
          setSchedule(createPeriod({ hour, startMin: 30, power: false }))
          break

        case PowerState.HALF_OFF:
          setSchedule(createPeriod({ hour, endMin: 30, power: false }))
          setSchedule(createPeriod({ hour, startMin: 30, power: true }))
          break
      }
    })

    console.log("✅ Generating schedule finished.")

    return schedule
  } catch (error) {
    throw Error(`❌ Generating schedule failed: ${error.message}.`)
  }
}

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

function formatDayHeading({ title, dayValue }) {
  const date = parseDayToDate(dayValue)
  if (!date) return title

  const parts = new Intl.DateTimeFormat("ru-RU", {
    timeZone: TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    weekday: "long",
  }).formatToParts(date)

  const getPart = (type) => parts.find((p) => p.type === type)?.value || ""
  const dd = getPart("day")
  const mm = getPart("month")
  const yyyy = getPart("year")
  const weekdayRaw = getPart("weekday")
  const weekday = weekdayRaw
    ? weekdayRaw.charAt(0).toUpperCase() + weekdayRaw.slice(1)
    : ""

  if (!dd || !mm || !yyyy) return title

  return weekday
    ? `${title}, ${dd}.${mm}.${yyyy} (${weekday})`
    : `${title}, ${dd}.${mm}.${yyyy}`
}

function parseTimeToMinutes(timeStr) {
  const [hh, mm] = String(timeStr).split(":").map(Number)
  return hh * 60 + mm
}

function getPeriodMinutes(begin, end) {
  const start = parseTimeToMinutes(begin)
  let finish = parseTimeToMinutes(end)
  if (finish <= start) {
    finish += 24 * 60
  }
  return Math.max(0, finish - start)
}

function formatHoursShort(minutes) {
  const hours = minutes / 60
  const formatted = Number.isInteger(hours)
    ? String(hours)
    : String(Number(hours.toFixed(1)))
  return `${formatted} ч`
}

function formatTotalDuration(totalMinutes) {
  const clamped = Math.max(0, Math.round(totalMinutes))
  const hours = Math.floor(clamped / 60)
  const minutes = clamped % 60
  if (minutes === 0) return `${hours} ч`
  if (hours === 0) return `${minutes} мин`
  return `${hours} ч ${minutes} мин`
}

function getKyivNowContext() {
  const now = new Date()
  const parts = new Intl.DateTimeFormat("ru-RU", {
    timeZone: TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now)

  const getPart = (type) => parts.find((p) => p.type === type)?.value || "0"
  const day = Number(getPart("day"))
  const month = Number(getPart("month"))
  const year = Number(getPart("year"))
  const hour = Number(getPart("hour"))
  const minute = Number(getPart("minute"))

  return {
    dayKey: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    minutesFromMidnight: hour * 60 + minute,
  }
}

function getDateDayKey(dayValue) {
  const date = parseDayToDate(dayValue)
  if (!date) return null
  const parts = new Intl.DateTimeFormat("ru-RU", {
    timeZone: TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(date)

  const getPart = (type) => parts.find((p) => p.type === type)?.value || ""
  return `${getPart("year")}-${getPart("month")}-${getPart("day")}`
}

function buildEffectiveTimeline(todaySchedule, tomorrowSchedule) {
  const baseSlots = Array.isArray(todaySchedule) ? todaySchedule : []
  const nextSlots = Array.isArray(tomorrowSchedule) ? tomorrowSchedule : []

  const normalized = []
  for (const slot of baseSlots) {
    const start = parseTimeToMinutes(slot.begin)
    let end = parseTimeToMinutes(slot.end)
    if (end <= start) end += 24 * 60
    const prev = normalized[normalized.length - 1]
    if (prev && prev.power === slot.power && prev.end === start) {
      prev.end = end
    } else {
      normalized.push({ start, end, power: Boolean(slot.power) })
    }
  }

  for (const slot of nextSlots) {
    const start = parseTimeToMinutes(slot.begin) + 24 * 60
    let end = parseTimeToMinutes(slot.end) + 24 * 60
    if (end <= start) end += 24 * 60
    const prev = normalized[normalized.length - 1]
    if (prev && prev.power === slot.power && prev.end === start) {
      prev.end = end
    } else {
      normalized.push({ start, end, power: Boolean(slot.power) })
    }
  }

  return normalized
}

function buildCurrentStatusLine(schedule, dayValue, tomorrowSchedule = null) {
  if (!Array.isArray(schedule) || schedule.length === 0) return null

  const now = getKyivNowContext()
  if (getDateDayKey(dayValue) !== now.dayKey) return null

  const hasTomorrow = Array.isArray(tomorrowSchedule) && tomorrowSchedule.length > 0
  const hasOffToday = schedule.some((slot) => !slot.power)
  const timeline = buildEffectiveTimeline(schedule, tomorrowSchedule)

  const currentSlot = timeline.find(
    (slot) => now.minutesFromMidnight >= slot.start && now.minutesFromMidnight < slot.end
  )
  if (!currentSlot) return null

  const remainingToChange = Math.max(0, currentSlot.end - now.minutesFromMidnight)
  const hitsDayBoundaryWithoutTomorrow =
    !hasTomorrow && currentSlot.end % (24 * 60) === 0

  if (!hasOffToday && !hasTomorrow && currentSlot.power) {
    return "Сейчас: <b>свет есть</b>"
  }

  if (currentSlot.power) {
    if (hitsDayBoundaryWithoutTomorrow) {
      return "Сейчас: <b>свет есть</b>"
    }
    return `Сейчас: <b>свет есть</b> (до отключения: ~${formatTotalDuration(remainingToChange)})`
  }

  if (hitsDayBoundaryWithoutTomorrow) {
    return "Сейчас: <b>отключение</b>"
  }
  return `Сейчас: <b>отключение</b> (до включения: ~${formatTotalDuration(remainingToChange)})`
}

function generateScheduleText({ title, dayValue, schedule, tomorrowSchedule = null }) {
  if (!schedule) return null

  const heading = formatDayHeading({ title, dayValue })
  const offPeriods = schedule.filter(({ power }) => !power)
  const isShutdownsExists = offPeriods.length > 0

  isShutdownsExists
    ? console.log(`Power shutdowns detected: ${heading}.`)
    : console.log(`No power shutdowns: ${heading}.`)

  const statusLine = buildCurrentStatusLine(schedule, dayValue, tomorrowSchedule)

  if (!isShutdownsExists) {
    const lines = [`<b>${heading}:</b>`]
    if (statusLine) lines.push(statusLine)
    lines.push("Отключений по графику нет — свет в течение суток.")
    lines.push("Всего со светом: 24 ч")
    return lines.join("\n")
  }

  let totalOffMinutes = 0

  const periods = offPeriods.map(({ begin, end }) => {
    const durationMin = getPeriodMinutes(begin, end)
    totalOffMinutes += durationMin
    const approxHours = formatHoursShort(durationMin)
    return `<code>${begin} — ${end}</code> (~${approxHours})`
  })

  const totalOnMinutes = Math.max(0, 24 * 60 - totalOffMinutes)

  const lines = [`<b>${heading}:</b>`]
  if (statusLine) lines.push(statusLine)
  lines.push(...periods)
  lines.push(`Всего без света: ${formatTotalDuration(totalOffMinutes)}`)
  lines.push(`Всего со светом: ${formatTotalDuration(totalOnMinutes)}`)

  return lines.join("\n")
}

function generateEmergencyText(emergency) {
  if (!emergency) return null

  const lines = [`<b>${emergency.reason}</b>`]
  if (emergency.startTime) {
    lines.push(`Начало: <code>${emergency.startTime}</code>`)
  }
  if (emergency.restoreTime) {
    lines.push(`Ориентировочно до: <code>${emergency.restoreTime}</code>`)
  }
  return lines.join("\n")
}

function buildAddressLine() {
  return `📍 <i>${ADDRESS_CITY}, ${ADDRESS_STREET}, ${ADDRESS_HOUSE}</i>`
}

function buildFooter(updatedAt) {
  return [
    `📢 <i>Данные сайта: ${updatedAt}</i>`,
    `🤖 <i>Обновлено ботом: ${getCurrentTime()}</i>`,
  ].join("\n")
}

function generateMessage({ sections, updatedAt }) {
  console.log("🌀 Generating message...")

  const body = [buildAddressLine(), ...sections.filter(Boolean)].join("\n\n")
  const footer = buildFooter(updatedAt)

  return { body, footer }
}

async function sendWeeklyReportIfDue(updatedAt) {
  const weeklyReport = buildWeeklyReportIfDue({
    addressLine: buildAddressLine(),
    footer: buildFooter(updatedAt),
  })

  if (!weeklyReport) return

  if (!TELEGRAM_BOT_TOKEN) throw Error("❌ Missing telegram bot token.")
  if (!TELEGRAM_CHAT_ID) throw Error("❌ Missing telegram chat id.")

  const chatIds = String(TELEGRAM_CHAT_ID)
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)

  if (!chatIds.length) throw Error("❌ Missing telegram chat id.")

  let sentAny = false
  for (const chatId of chatIds) {
    const response = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: weeklyReport.text,
          parse_mode: "HTML",
          disable_notification: checkIsNight(),
        }),
      }
    )

    const resData = await response.json()
    if (resData.ok) {
      sentAny = true
      console.log(`📊 Weekly report sent (${chatId}).`)
    } else {
      console.warn(`⚠️ Weekly report failed for (${chatId}): ${resData.description}`)
    }
  }

  if (sentAny) {
    markWeeklyReportSent(weeklyReport.weekEndKey)
  }
}

async function sendNotification({ body, footer, attempt = 0 }) {
  if (!TELEGRAM_BOT_TOKEN) throw Error("❌ Missing telegram bot token.")
  if (!TELEGRAM_CHAT_ID) throw Error("❌ Missing telegram chat id.")

  const chatIds = String(TELEGRAM_CHAT_ID)
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)

  if (!chatIds.length) throw Error("❌ Missing telegram chat id.")

  console.log("🌀 Sending notification...")

  const text = [body, footer].join("\n\n")
  const lastState = loadLastMessage()
  const isMapState =
    lastState &&
    typeof lastState === "object" &&
    !Array.isArray(lastState) &&
    lastState.chats &&
    typeof lastState.chats === "object"

  const nextState = {
    body,
    chats: isMapState ? { ...lastState.chats } : {},
  }

  if (!isMapState && lastState?.message_id && chatIds[0]) {
    nextState.chats[chatIds[0]] = {
      message_id: lastState.message_id,
      body: lastState.body,
    }
  }

  try {
    let anySentOrUpdated = false

    for (const chatId of chatIds) {
      const prevChat = nextState.chats[chatId] || {}
      const isBodyChanged = prevChat.body !== body
      const hasMessage = Boolean(prevChat.message_id)
      const isEdit = hasMessage && !isBodyChanged
      const isReply = hasMessage && isBodyChanged

      const response = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${
          isEdit ? "editMessageText" : "sendMessage"
        }`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text,
            parse_mode: "HTML",
            disable_notification: checkIsNight(),
            message_id: isEdit ? prevChat.message_id : undefined,
            reply_parameters: isReply
              ? {
                  message_id: prevChat.message_id,
                  allow_sending_without_reply: true,
                }
              : undefined,
          }),
        }
      )

      const data = await response.json()

      if (data.description?.includes("not modified")) {
        console.log(`🟡 Notification not changed (${chatId}).`)
        nextState.chats[chatId] = {
          message_id: prevChat.message_id,
          body,
        }
        anySentOrUpdated = true
        continue
      }

      if (!data.ok) {
        delete nextState.chats[chatId]
        throw Error(`[${chatId}] ${data.description}`)
      }

      nextState.chats[chatId] = {
        message_id: data.result.message_id,
        body,
      }
      anySentOrUpdated = true
      console.log(`🟢 Notification sent (${chatId}).`)
    }

    if (anySentOrUpdated) {
      saveLastMessage(nextState)
    }
  } catch (error) {
    console.error(`❌ Sending notification failed: ${error.message}.`)

    if (attempt < RETRIES_MAX_COUNT) {
      console.log("🌀 Try sending notification again...")
      await new Promise((resolve) => setTimeout(resolve, RETRIES_TIMEOUT))
      return await sendNotification({
        body,
        footer,
        attempt: attempt + 1,
      })
    }

    throw Error(
      `❌ Sending notification failed after ${RETRIES_MAX_COUNT} retries.`
    )
  }
}

function logRecordedDay(dayKey, schedule, updatedAt) {
  if (!dayKey || !Array.isArray(schedule)) return
  let offMinutes = 0
  for (const slot of schedule) {
    if (slot.power) continue
    offMinutes += getPeriodMinutes(slot.begin, slot.end)
  }
  offMinutes = Math.min(24 * 60, Math.max(0, offMinutes))
  const onMinutes = Math.max(0, 24 * 60 - offMinutes)
  console.log(
    `📊 Recorded ${dayKey}: off=${formatTotalDuration(offMinutes)}, on=${formatTotalDuration(onMinutes)} (updated: ${updatedAt || "n/a"})`
  )
}

async function run() {
  const data = await getShutdownsData()

  if (data.blocked) {
    console.log("ℹ️ Skipping Telegram notification because DTEK returned 403.")
    return
  }

  if (data.emergency) {
    const emergencyText = generateEmergencyText(data.emergency)
    const message = generateMessage({
      sections: [emergencyText],
      updatedAt: data.update,
    })
    await sendNotification(message)
    await sendWeeklyReportIfDue(data.update)
    return
  }

  const { today } = data
  const tomorrow = getNextDay({ data, day: today })

  const todayData = data.data?.[today]?.[ADDRESS_KEY]
  const tomorrowData = data.data?.[tomorrow]?.[ADDRESS_KEY]

  const todaySchedule = generateSchedule({ data: todayData })
  const tomorrowSchedule = generateSchedule({ data: tomorrowData })

  if (today && todaySchedule) {
    recordDayScheduleStats({
      dayValue: today,
      schedule: todaySchedule,
      updatedAt: data.update,
    })
    logRecordedDay(getDateDayKey(today), todaySchedule, data.update)
  }
  if (tomorrow && tomorrowSchedule) {
    recordDayScheduleStats({
      dayValue: tomorrow,
      schedule: tomorrowSchedule,
      updatedAt: data.update,
    })
    logRecordedDay(getDateDayKey(tomorrow), tomorrowSchedule, data.update)
  }

  if (!todaySchedule && !tomorrowSchedule) {
    console.log("🔋 No schedule.")
    await sendWeeklyReportIfDue(data.update)
    return
  }

  const todayText = generateScheduleText({
    title: DayTitleRu.TODAY,
    dayValue: today,
    schedule: todaySchedule,
    tomorrowSchedule,
  })
  const tomorrowText = generateScheduleText({
    title: DayTitleRu.TOMORROW,
    dayValue: tomorrow,
    schedule: tomorrowSchedule,
  })

  const message = generateMessage({
    sections: [todayText, tomorrowText],
    updatedAt: data.update,
  })

  await sendNotification(message)
  await sendWeeklyReportIfDue(data.update)
}

run().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
