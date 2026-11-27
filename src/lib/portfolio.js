/**
 * 投資組合計算（純函式，方便單獨驗證）
 * ------------------------------------------------------------------
 * 交易紀錄格式：
 *   { id, studentId, date:'YYYY-MM-DD', side:'BUY'|'SELL',
 *     code, name, market, shares, price, gross, fee, tax, net, createdAt }
 *   net：買進為實際扣款（含手續費），賣出為實際入帳（已扣費稅）
 */

export function sortTrades(trades) {
  return [...trades].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1
    const ca = toMillis(a.createdAt)
    const cb = toMillis(b.createdAt)
    if (ca !== cb) return ca - cb
    return String(a.id).localeCompare(String(b.id))
  })
}

/**
 * 帳務修正的生效日：拆股自動換算、賣超過持股不入帳，都只套用在這天（含）之後。
 * 之前的歷史問題（11/11 GOVX、11/12 ARAI 拆股等）交由老師的校正工具處理，
 * 避免一上線就改動既有排名。
 */
export const LEDGER_FIX_FROM = '2026-11-28'

/**
 * 拆股換算倍數 F：股數 × F、成交價 ÷ F 就換成拆股後的單位（1 拆 24 的反分割 F = 1/24）。
 *
 * Yahoo 的收盤價會回溯換算拆股，但交易紀錄記的是當時的價格與股數，
 * 不換算的話，反分割後持股市值會憑空放大好幾十倍。
 * 成交價日期之後的拆股都要換算；不過報價來源可能在除權日前就先換算了，
 * 所以有成交價日期時，挑「換算後最接近當天收盤價」的那一種，不會重複換算。
 *
 * @param {object} trade
 * @param {object} entry 這檔股票的報價快取（closes、splits）
 */
export function splitFactor(trade, entry) {
  const ref = trade.priceDate || trade.date
  const later = (entry?.splits || []).filter((s) => s.date >= LEDGER_FIX_FROM && s.date > ref)
  if (!later.length) return 1

  const suffix = (j) => later.slice(j).reduce((f, s) => f * s.factor, 1)
  const close = trade.priceDate ? entry.closes?.[trade.priceDate] : null
  const price = Number(trade.price)
  if (!(close > 0) || !(price > 0)) return suffix(0)

  let best = 1
  let bestErr = Infinity
  for (let j = 0; j <= later.length; j++) {
    const f = suffix(j)
    const err = Math.abs(Math.log(price / f / close))
    if (err < bestErr) {
      best = f
      bestErr = err
    }
  }
  return best
}

/** 把交易換算成拆股後的單位（金額不變），供計算持股與淨值；畫面上的交易紀錄仍顯示原始數字 */
export function applySplits(trades, priceMap) {
  return trades.map((t) => {
    const f = splitFactor(t, priceMap?.[String(t.code).toUpperCase()])
    if (f === 1) return t
    return { ...t, shares: (Number(t.shares) || 0) * f, price: (Number(t.price) || 0) / f, splitFactor: f }
  })
}

/**
 * 賣出實際入帳的金額。
 * 賣超過持股（例如開好幾個分頁重複賣同一批股票）只承認實際持有的部分，不能憑空入帳。
 */
function sellProceeds(t, held) {
  const shares = Number(t.shares) || 0
  const net = Number(t.net) || 0
  if (t.date < LEDGER_FIX_FROM || shares <= held * (1 + 1e-9)) return net
  return held > 0 ? net * (held / shares) : 0
}

/** Firestore Timestamp／Date／毫秒數字 → 毫秒；沒有值回傳 0 */
export function toMillis(v) {
  if (!v) return 0
  if (typeof v === 'number') return v
  if (v?.toMillis) return v.toMillis()
  const t = new Date(v).getTime()
  return Number.isNaN(t) ? 0 : t
}

/**
 * 依序重播交易，得到現金、持股與已實現損益。
 * 平均成本採「含手續費」的移動平均。
 */
export function replay(trades, initialCapital) {
  let cash = Number(initialCapital) || 0
  let realized = 0
  let feesPaid = 0
  let taxPaid = 0
  let turnover = 0
  const positions = new Map()

  for (const t of sortTrades(trades)) {
    const shares = Number(t.shares) || 0
    if (shares <= 0) continue
    const key = t.code
    const p = positions.get(key) || {
      code: key,
      name: t.name || '',
      market: t.market || '',
      currency: t.currency || 'TWD',
      shares: 0,
      cost: 0, // 台幣成本（含手續費）
      costNative: 0, // 原幣成本（不含手續費），用來算每股平均成本
    }
    if (!p.name && t.name) p.name = t.name
    if (t.currency) p.currency = t.currency

    const nativePrice = Number(t.price) || 0

    if (t.side === 'SELL') {
      const sellable = Math.min(shares, p.shares)
      const avg = p.shares > 0 ? p.cost / p.shares : 0
      const avgNative = p.shares > 0 ? p.costNative / p.shares : 0
      const costOut = avg * sellable
      const proceeds = sellProceeds(t, p.shares)
      cash += proceeds
      realized += proceeds - costOut
      p.shares = Math.max(0, p.shares - shares)
      p.cost = p.shares === 0 ? 0 : Math.max(0, p.cost - costOut)
      p.costNative = p.shares === 0 ? 0 : Math.max(0, p.costNative - avgNative * sellable)
    } else {
      cash -= Number(t.net) || 0
      p.shares += shares
      p.cost += Number(t.net) || 0
      p.costNative += nativePrice * shares
    }

    feesPaid += Number(t.fee) || 0
    taxPaid += Number(t.tax) || 0
    turnover += Number(t.gross) || 0
    positions.set(key, p)
  }

  return { cash, positions, realized, feesPaid, taxPaid, turnover }
}

/** 美元兌台幣匯率在報價快取中的代號 */
export const FX_CODE = 'TWD=X'

/**
 * 收盤價查詢器：取「小於等於指定日期」的最近一筆收盤價，
 * 這樣遇到停牌或該股尚未有當日報價時仍能合理估值。
 *
 * at() 一律回傳「新台幣」價格：美股會自動乘上當日匯率，
 * 讓上層的淨值、損益、排名全部維持單一幣別。
 * 需要原幣價格時用 nativeAt()。
 */
export function makePriceLookup(priceMap) {
  const sortedDates = new Map()

  function datesOf(code) {
    if (!sortedDates.has(code)) {
      const closes = priceMap?.[code]?.closes || {}
      sortedDates.set(code, Object.keys(closes).sort())
    }
    return sortedDates.get(code)
  }

  /** 原幣收盤價（往前找最近一個有報價的日子） */
  function nativeAt(code, date) {
    const entry = priceMap?.[code]
    if (!entry) return null
    const closes = entry.closes || {}
    if (closes[date] != null) return closes[date]
    const dates = datesOf(code)
    let lo = 0
    let hi = dates.length - 1
    let best = null
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (dates[mid] <= date) {
        best = dates[mid]
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return best ? closes[best] : null
  }

  const currencyOf = (code) => priceMap?.[code]?.currency || 'TWD'
  const fxAt = (date) => nativeAt(FX_CODE, date)

  return {
    has: (code) => Boolean(priceMap?.[code]),
    name: (code) => priceMap?.[code]?.name || '',
    market: (code) => priceMap?.[code]?.market || '',
    currency: currencyOf,
    nativeAt,
    fxAt,
    latest(code) {
      const d = datesOf(code)
      return d.length ? priceMap[code].closes[d[d.length - 1]] : null
    },
    latestDate(code) {
      const d = datesOf(code)
      return d.length ? d[d.length - 1] : null
    },
    /** 指定日期的收盤價，換算為新台幣 */
    at(code, date) {
      const px = nativeAt(code, date)
      if (px == null) return null
      if (currencyOf(code) === 'TWD') return px
      const fx = fxAt(date)
      return fx != null ? px * fx : null
    },
  }
}

/** 某一天收盤後的完整資產快照 */
export function snapshot(trades, lookup, asOf, initialCapital) {
  const inRange = trades.filter((t) => t.date <= asOf)
  const state = replay(inRange, initialCapital)

  const holdings = []
  for (const p of state.positions.values()) {
    if (p.shares <= 0) continue
    const close = lookup.at(p.code, asOf) // 已換算成台幣
    const avgCost = p.cost / p.shares
    const currency = p.currency || lookup.currency(p.code) || 'TWD'
    // 尚未有報價時暫以成本計價，避免資產憑空消失
    const marketValue = close != null ? close * p.shares : p.cost
    holdings.push({
      code: p.code,
      name: p.name || lookup.name(p.code) || p.code,
      market: p.market || lookup.market(p.code),
      currency,
      shares: p.shares,
      avgCost,
      // 原幣：讓同學看到「AAPL 平均成本 320 美元」而不是換算後的台幣數字
      avgCostNative: p.shares > 0 ? p.costNative / p.shares : 0,
      priceNative: lookup.nativeAt(p.code, asOf),
      cost: p.cost,
      price: close,
      priceDate: close != null ? asOf : null,
      marketValue,
      unrealized: marketValue - p.cost,
      returnPct: p.cost > 0 ? (marketValue - p.cost) / p.cost : 0,
      weight: 0,
    })
  }

  holdings.sort((a, b) => b.marketValue - a.marketValue)
  const marketValue = holdings.reduce((s, h) => s + h.marketValue, 0)
  const total = state.cash + marketValue
  for (const h of holdings) h.weight = total > 0 ? h.marketValue / total : 0

  const capital = Number(initialCapital) || 0
  return {
    asOf,
    cash: state.cash,
    marketValue,
    total,
    initialCapital: capital,
    profit: total - capital,
    returnPct: capital > 0 ? (total - capital) / capital : 0,
    realized: state.realized,
    unrealized: holdings.reduce((s, h) => s + h.unrealized, 0),
    feesPaid: state.feesPaid,
    taxPaid: state.taxPaid,
    turnover: state.turnover,
    tradeCount: inRange.length,
    holdings,
  }
}

/**
 * 每日結算：走訪競賽期間每個交易日，用當日收盤價計算淨值。
 * calendar 為交易日陣列（由指標成分股的報價日期推得）。
 */
export function navSeries(trades, lookup, calendar, initialCapital) {
  const ordered = sortTrades(trades)
  const capital = Number(initialCapital) || 0
  const out = []
  let cursor = 0
  let cash = capital
  const positions = new Map()

  for (const date of calendar) {
    while (cursor < ordered.length && ordered[cursor].date <= date) {
      const t = ordered[cursor++]
      const shares = Number(t.shares) || 0
      if (shares <= 0) continue
      const p = positions.get(t.code) || { shares: 0, cost: 0 }
      if (t.side === 'SELL') {
        const avg = p.shares > 0 ? p.cost / p.shares : 0
        const sellable = Math.min(shares, p.shares)
        cash += sellProceeds(t, p.shares)
        p.shares = Math.max(0, p.shares - shares)
        p.cost = p.shares === 0 ? 0 : Math.max(0, p.cost - avg * sellable)
      } else {
        cash -= Number(t.net) || 0
        p.shares += shares
        p.cost += Number(t.net) || 0
      }
      positions.set(t.code, p)
    }

    let marketValue = 0
    for (const [code, p] of positions) {
      if (p.shares <= 0) continue
      const close = lookup.at(code, date)
      marketValue += close != null ? close * p.shares : p.cost
    }

    const total = cash + marketValue
    out.push({
      date,
      cash,
      marketValue,
      total,
      returnPct: capital > 0 ? (total - capital) / capital : 0,
    })
  }

  return out
}

/**
 * 交易日曆
 * 取所有已快取股票的報價日期「聯集」，而不是單押某一檔指標股。
 * 資料來源偶爾會漏掉個股某一天（例如 ETF 除息日），
 * 用聯集就不會因為一檔缺資料而讓全班的結算日整個往前退。
 */
export function buildCalendar(priceMap, start, end, benchmarks = ['0050', '2330']) {
  const all = new Set()
  for (const entry of Object.values(priceMap || {})) {
    for (const d of Object.keys(entry?.closes || {})) if (d >= start && d <= end) all.add(d)
  }
  if (all.size) return [...all].sort()

  // 完全沒有快取時，退回指標股
  for (const code of benchmarks) {
    const closes = priceMap?.[code]?.closes
    if (!closes) continue
    const days = Object.keys(closes).filter((d) => d >= start && d <= end).sort()
    if (days.length) return days
  }
  return []
}

/** 全班排名 */
export function rankAll({ students, tradesByStudent, lookup, calendar, initialCapital, asOf }) {
  const day = asOf || calendar[calendar.length - 1] || ''
  const rows = students.map((s) => {
    const trades = tradesByStudent[s.studentId] || []
    const capital = Number(s.initialCapital) || Number(initialCapital) || 0
    const snap = snapshot(trades, lookup, day, capital)
    const series = navSeries(trades, lookup, calendar, capital)
    const last = series[series.length - 1]
    const prev = series[series.length - 2]
    return {
      studentId: s.studentId,
      name: s.name,
      group: s.group || '',
      capital,
      total: snap.total,
      cash: snap.cash,
      marketValue: snap.marketValue,
      profit: snap.profit,
      returnPct: snap.returnPct,
      realized: snap.realized,
      unrealized: snap.unrealized,
      tradeCount: snap.tradeCount,
      holdingCount: snap.holdings.length,
      dayChange: last && prev ? last.total - prev.total : 0,
      dayChangePct: last && prev && prev.total ? (last.total - prev.total) / prev.total : 0,
      series,
      snapshot: snap,
    }
  })

  rows.sort((a, b) => b.returnPct - a.returnPct || b.total - a.total)
  rows.forEach((r, i) => {
    r.rank = i + 1
  })
  return rows
}

/* ------------------------------------------------------------------
 * 分組
 * ------------------------------------------------------------------ */

/** 這些寫法一律視為「未分組」 */
const NO_GROUP = new Set(['', '未分組', '無', '-', '—', 'N/A', 'NA', 'NONE'])
const CN_DIGIT = { 〇: 0, 零: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

/** 「七」→ 7、「十二」→ 12、「二十」→ 20、「12」→ 12；看不懂就回傳 null */
function parseGroupNumber(s) {
  if (/^\d+$/.test(s)) return Number(s)
  if (!/^[〇零一二兩三四五六七八九十]+$/.test(s)) return null
  const at = s.indexOf('十')
  if (at === -1) return s.length === 1 ? CN_DIGIT[s] : null
  if (s.indexOf('十', at + 1) !== -1) return null
  const tens = at === 0 ? 1 : at === 1 ? CN_DIGIT[s[0]] : null
  const rest = s.slice(at + 1)
  const ones = rest === '' ? 0 : rest.length === 1 ? CN_DIGIT[rest] : null
  return tens == null || ones == null ? null : tens * 10 + ones
}

/**
 * 組別的比對鍵。同學自行註冊時組別是自由輸入，
 * 「第二組」「第2組」「２」「 2組 」都要算同一組，否則一組會被拆成好幾組。
 * 回傳空字串代表未分組。
 */
export function groupKey(raw) {
  const s = String(raw ?? '').normalize('NFKC').replace(/\s+/g, '').toUpperCase()
  if (NO_GROUP.has(s)) return ''
  const core = s.replace(/^第/, '').replace(/[組组]$/, '')
  if (!core) return s
  const n = parseGroupNumber(core)
  return n == null ? core : `#${n}`
}

const byName = (a, b) => a.localeCompare(b, 'zh-TW', { numeric: true })

/**
 * 分組排名
 *   組報酬率 = 全組損益總和 ÷ 全組本金總和（大家本金相同時，就等於組員報酬率的平均）
 *   分母會隨人數變大，所以不受各組人數影響；
 *   每人本金相同時，依組報酬率或平均每人損益排名的結果完全一樣。
 *   未分組的同學不列入，由呼叫端另外列出。
 *
 * rows 為 rankAll() 的結果（已依個人名次排序），
 * 每位組員會多一個 memberRank（組內名次）。
 */
export function rankGroups(rows) {
  const map = new Map()
  for (const r of rows) {
    const key = groupKey(r.group)
    if (!key) continue
    const g = map.get(key) || { key, spellings: new Map(), members: [] }
    const spelling = String(r.group).trim()
    g.spellings.set(spelling, (g.spellings.get(spelling) || 0) + 1)
    g.members.push(r)
    map.set(key, g)
  }

  const groups = [...map.values()].map(({ key, spellings, members }) => {
    // 同一組有多種寫法時，顯示最多人用的那一種
    const name = [...spellings].sort((a, b) => b[1] - a[1] || byName(a[0], b[0]))[0][0]
    const capital = members.reduce((s, m) => s + m.capital, 0)
    const total = members.reduce((s, m) => s + m.total, 0)
    const series = members[0].series.map((p, i) => {
      const t = members.reduce((s, m) => s + m.series[i].total, 0)
      return { date: p.date, total: t, returnPct: capital > 0 ? (t - capital) / capital : 0 }
    })
    const last = series[series.length - 1]
    const prev = series[series.length - 2]
    return {
      key,
      name,
      members: members.map((m, i) => ({ ...m, memberRank: i + 1 })),
      capital,
      total,
      profit: total - capital,
      avgProfit: (total - capital) / members.length,
      returnPct: capital > 0 ? (total - capital) / capital : 0,
      avgReturnPct: members.reduce((s, m) => s + m.returnPct, 0) / members.length,
      dayChange: last && prev ? last.total - prev.total : 0,
      series,
    }
  })

  groups.sort((a, b) => b.returnPct - a.returnPct || byName(a.name, b.name))
  groups.forEach((g, i) => {
    g.rank = i + 1
  })
  return groups
}
