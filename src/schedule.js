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

const ADDRESS_KEY = "ADDRESS"
const TIME_ZONE = "Europe/Kyiv"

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
    timeout: 4000,
  })

  return await page.evaluate(() => {
    const table = document.querySelector("table")
    if (!table) return null

    const cells = Array.from(table.querySelectorAll("tbody tr td[class*='cell-']"))
    if (cells.length < 24) return null

    const hourMap = {}
    cells.slice(0, 24).forEach((cell, idx) => {
      hourMap[idx + 1] = cell.className || ""
    })

    const bodyText = document.body?.innerText || ""
    const updateMatch = bodyText.match(
      /Дата (?:та час останнього )?оновлення інформації\s*(?:–|—|-|:)?\s*([^\n]+)/i
    )

    return {
      hourMap,
      updatedAtRaw: updateMatch ? updateMatch[1].trim() : bodyText,
    }
  })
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
      /Дата оновлення інформації\s*(?:–|—|-|:)\s*([^\n]+)/i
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

  const browser = await chromium.launch({ headless: true })

  try {
    const page = await browser.newPage()
    await page.goto(SHUTDOWNS_PAGE, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    })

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
      .filter({ hasText: /на завтра/i
