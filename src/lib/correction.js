/**
 * 拆股漏洞校正（依第一組「拆股漏洞校正方案」實作）
 * ------------------------------------------------------------------
 * 2026-11 有同學在反分割前以原價買進、拆股後以拆後價賣出，
 * 平台沒有換算股數，市值被放大好幾十倍（GOVX 1:24、ARAI 1:48），
 * 賺到的錢之後又被拿去 all in，不當得利一路複利。
 *
 * 步驟 1｜股數換算：每筆交易找出成交價最接近的「未還原收盤價」那天 d*，
 *        d* 之後的拆股都要換算：股數 × F、成交價 ÷ F（金額不變）。
 * 步驟 2｜比例重播：依時間順序，同時維護「平台帳」（原始數字）與「校正帳」，
 *        讓同一個決策在兩邊用同樣比例執行：
 *          買進  k = 校正帳現金 ÷ 平台帳現金，股數與金額都乘上 k
 *          賣出  β = 賣出股數 ÷ 平台帳持股，賣掉校正帳持股的 β
 *        拆前買進、拆後賣出（漏洞）的那筆：
 *          convert（方案 A）以換算後的股數 × 成交價入帳
 *          void   （方案 B）退回買進成本，報酬 0
 *        沒碰到拆股的人 k = 1、β 對應的股數也相同，結果完全不變。
 *
 * 結果以「每筆交易的新數值」表示，套用後平台自己的重播就會得到校正帳，
 * 原始交易紀錄不修改，撤銷時拿掉校正表即可。
 */

import { sortTrades, replay, LEDGER_FIX_FROM } from './portfolio.js'

export const CORRECTION_ID = 'split-2026-11'
const FIELDS = ['shares', 'price', 'gross', 'fee', 'tax', 'net']

const DAY = 86400000
const shiftDay = (iso, days) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10)

/**
 * 未還原收盤價：Yahoo 的收盤價已回溯換算之後所有的拆股，乘回去才是當天實際的價格。
 * （1 拆 24 的反分割 factor = 1/24，拆股前的換算價是原價 × 24）
 */
export function rawCloses(entry) {
  const splits = entry?.splits || []
  const out = {}
  for (const [date, adj] of Object.entries(entry?.closes || {})) {
    let f = 1
    for (const s of splits) if (s.date > date) f *= s.factor
    out[date] = adj * f
  }
  return out
}

/**
 * 成交價對應的收盤價日期 d*：成交日前 12 天到後 4 天之間，與成交價最接近的未還原收盤價。
 * 美股的成交日是台股日曆，成交價可能是前一個美股交易日的收盤，所以要往前後找。
 */
export function referenceDate(trade, raw) {
  const price = Number(trade.price)
  if (!(price > 0)) return null
  const from = shiftDay(trade.date, -12)
  const to = shiftDay(trade.date, 4)
  let best = null
  let bestErr = Infinity
  for (const [date, px] of Object.entries(raw)) {
    if (date < from || date > to || !(px > 0)) continue
    const err = Math.abs(Math.log(price / px))
    if (err < bestErr || (err === bestErr && date > best)) {
      best = date
      bestErr = err
    }
  }
  return best
}

/** 還原成原始交易（已套用過校正時，重新計算要從原始數字開始） */
export function originalTrade(t) {
  if (!t.orig) return t
  const { orig, correction, ...rest } = t
  return { ...rest, ...orig }
}

/** 把校正表套到交易上：保留原始數字在 orig，畫面可以顯示「已校正」 */
export function applyCorrections(trades, corrections) {
  const overrides = corrections?.overrides
  if (!overrides) return trades
  return trades.map((t) => {
    const o = overrides[t.id]
    if (!o) return t
    const base = originalTrade(t)
    const orig = {}
    for (const k of FIELDS) orig[k] = base[k]
    const { meta, ...values } = o
    return { ...base, ...values, orig, correction: { id: corrections.id, mode: corrections.mode, ...meta } }
  })
}

const near = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= 1e-9 * Math.max(1, Math.abs(Number(b) || 0))

/**
 * @param {object}   opts
 * @param {object[]} opts.trades     全班交易（原始數字）
 * @param {Function} opts.capitalOf  學號 → 起始本金
 * @param {object}   opts.market     代號 → { closes（Yahoo 回溯換算後）, splits }
 * @param {'void'|'convert'} opts.mode 方案 B（作廢）或方案 A（換算）
 * @param {string}   [opts.cutoff]   這天（含）之後的拆股由平台自動換算，不在這裡處理
 */
export function correctLedger({ trades, capitalOf, market, mode = 'void', cutoff = LEDGER_FIX_FROM }) {
  const raws = {}
  const missing = new Set()
  const rawOf = (code) => {
    if (!(code in raws)) {
      const entry = market[code]
      if (!entry?.closes) missing.add(code)
      raws[code] = entry?.closes ? rawCloses(entry) : null
    }
    return raws[code]
  }

  /** 步驟 1 的換算倍數 */
  function factorOf(t) {
    const code = String(t.code).toUpperCase()
    const splits = (market[code]?.splits || []).filter((s) => s.date < cutoff)
    if (!splits.length) return { f: 1, ref: null }
    const raw = rawOf(code)
    const ref = raw ? referenceDate(t, raw) : null
    if (!ref) return { f: 1, ref: null }
    let f = 1
    for (const s of splits) if (s.date > ref) f *= s.factor
    return { f, ref }
  }

  const accounts = {}
  const acct = (sid) =>
    (accounts[sid] ||= {
      studentId: sid,
      cashU: Number(capitalOf(sid)) || 0,
      cashC: Number(capitalOf(sid)) || 0,
      raw: {},
      pos: {},
      cost: {},
      pre: {},
    })

  const overrides = {}
  const crossings = []
  const factored = []

  for (const t of sortTrades(trades.map(originalTrade))) {
    const shares = Number(t.shares) || 0
    if (shares <= 0) continue
    const code = t.code
    const net = Number(t.net) || 0
    const { f, ref } = factorOf(t)
    const sh = shares * f
    const a = acct(t.studentId)
    if (f !== 1) factored.push({ id: t.id, studentId: t.studentId, code, side: t.side, date: t.date, ref, factor: f })

    let next
    let meta
    if (t.side === 'SELL') {
      const held = a.raw[code] || 0
      const beta = held > 0 ? Math.min(1, shares / held) : 1
      const pos = a.pos[code] || 0
      const cost = a.cost[code] || 0
      const q = beta * pos
      const crossed = Boolean(a.pre[code]) && f === 1
      const voided = mode === 'void' && crossed
      const proceeds = voided ? beta * cost : sh > 0 ? (q * net) / sh : 0

      a.cashU += net
      a.raw[code] = Math.max(0, held - shares)
      a.cashC += proceeds
      a.pos[code] = pos - q
      a.cost[code] = cost * (1 - beta)
      // 部位全部出清後，之後再買的就跟拆股前的單位無關了
      if (a.raw[code] <= 0 || a.pos[code] <= 1e-12) a.pre[code] = false

      const s = sh > 0 ? q / sh : 0
      const fx = Number(t.fxRate) || 1
      next = voided
        ? { shares: q, price: q > 0 ? proceeds / q / fx : t.price / f, gross: proceeds, fee: 0, tax: 0, net: proceeds }
        : { shares: q, price: t.price / f, gross: (Number(t.gross) || 0) * s, fee: (Number(t.fee) || 0) * s, tax: (Number(t.tax) || 0) * s, net: proceeds }
      meta = { factor: f, beta, crossed, voided }
      if (crossed) {
        crossings.push({ id: t.id, studentId: t.studentId, code, date: t.date, shares, price: t.price, platformNet: net, correctedNet: proceeds })
      }
    } else {
      const k = Math.abs(a.cashU) > 1 ? a.cashC / a.cashU : 1
      a.cashU -= net
      a.raw[code] = (a.raw[code] || 0) + shares
      a.cashC -= net * k
      a.pos[code] = (a.pos[code] || 0) + sh * k
      a.cost[code] = (a.cost[code] || 0) + net * k
      if (f !== 1) a.pre[code] = true
      next = {
        shares: sh * k,
        price: t.price / f,
        gross: (Number(t.gross) || 0) * k,
        fee: (Number(t.fee) || 0) * k,
        tax: (Number(t.tax) || 0) * k,
        net: net * k,
      }
      meta = { factor: f, k }
    }

    if (FIELDS.some((key) => !near(next[key], t[key]))) overrides[t.id] = { ...next, meta }
  }

  return { overrides, accounts, crossings, factored, missing: [...missing] }
}

/**
 * 驗算：把校正表套回交易，用平台自己的重播計算每個人的現金與持股，
 * 必須和校正帳完全一致，才代表寫進去之後平台顯示的就是校正後的結果。
 * @returns {object[]} 對不上的帳戶（空陣列＝全部通過）
 */
export function verifyCorrections({ trades, corrections, accounts, capitalOf }) {
  const applied = applyCorrections(trades.map(originalTrade), corrections)
  const byStudent = {}
  for (const t of applied) (byStudent[t.studentId] ||= []).push(t)

  const tol = (x) => 1 + 1e-9 * Math.abs(x)
  const problems = []
  for (const a of Object.values(accounts)) {
    const state = replay(byStudent[a.studentId] || [], capitalOf(a.studentId))
    const issues = []
    if (Math.abs(state.cash - a.cashC) > tol(a.cashC)) issues.push(`現金 ${state.cash} ≠ ${a.cashC}`)
    const codes = new Set([...Object.keys(a.pos), ...state.positions.keys()])
    for (const code of codes) {
      const mine = state.positions.get(code)?.shares || 0
      const want = a.pos[code] || 0
      if (Math.abs(mine - want) > 1e-6 * Math.max(1, Math.abs(want))) issues.push(`${code} 持股 ${mine} ≠ ${want}`)
    }
    if (issues.length) problems.push({ studentId: a.studentId, issues })
  }
  return problems
}
