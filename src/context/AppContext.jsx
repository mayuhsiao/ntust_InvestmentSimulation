import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { backend } from '../services/backend.js'
import { DEFAULT_CONFIG } from '../services/defaults.js'
import { loadStockList, fetchCloses } from '../services/prices.js'
import {
  makePriceLookup, buildCalendar, rankAll, rankGroups, snapshot, navSeries, applySplits, FX_CODE,
} from '../lib/portfolio.js'
import { marketSession, usMarketSession, classTradesPause } from '../lib/market.js'
import { hasNewVersion } from '../lib/version.js'
import { isAdminId } from '../firebase.js'

const AppContext = createContext(null)

/** 離開分頁超過這麼久，切回來時自動重抓資料 */
const REFRESH_AFTER_HIDDEN = 10 * 60 * 1000
/** 分頁一直開著時，多久檢查一次網站有沒有新版 */
const VERSION_POLL_MS = 5 * 60 * 1000
/** 分頁一直開著時，多久補抓一次過期的報價 */
const PRICE_POLL_MS = 10 * 60 * 1000

export function useApp() {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp 必須在 AppProvider 內使用')
  return ctx
}

const todayISO = () => {
  const d = new Date(Date.now() + 8 * 3600 * 1000) // 以台北時間為準
  return d.toISOString().slice(0, 10)
}

/**
 * 報價查詢的結束日：不超過今天、也不超過結算日。
 * 競賽尚未開始時會等於起始日，避免出現 start > end 的無效區間。
 */
function rangeEnd(config, today = todayISO()) {
  const capped = today < config.endDate ? today : config.endDate
  return capped < config.startDate ? config.startDate : capped
}

/** 載入失敗時給使用者看得懂的說明 */
function loadErrorMessage(err) {
  if (err?.code === 'permission-denied' || /insufficient permissions/i.test(err?.message || '')) {
    return '沒有存取資料的權限。可能是你的學號還沒加入班級名單，或 Firestore 安全性規則尚未部署 —— 請聯絡老師確認。'
  }
  if (err?.code === 'resource-exhausted') {
    return '今天的 Firebase 免費讀取額度已經用完，請稍後再試（額度約在台灣時間下午 3～4 點重置）。'
  }
  if (err?.code === 'unavailable') return '連不上 Firestore，請檢查網路連線後按「↻ 更新」再試一次。'
  return err?.message || '資料載入失敗'
}

/** 台股 13:30 收盤、約 14:00 定案；與 server/twstock.mjs 的判斷一致 */
function marketClosedNow() {
  return new Date(Date.now() + 8 * 3600 * 1000).getUTCHours() >= 14
}

export function AppProvider({ children }) {
  const [authId, setAuthId] = useState(undefined) // undefined = 尚在判斷
  const [booting, setBooting] = useState(true)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [toast, setToast] = useState(null)

  const [config, setConfigState] = useState(DEFAULT_CONFIG)
  const [students, setStudents] = useState([])
  const [trades, setTrades] = useState([])
  const [prices, setPrices] = useState({})
  const [stockList, setStockList] = useState([])
  const [settlements, setSettlements] = useState([])
  /** 目前套用中的拆股校正表（沒有則為 null） */
  const [corrections, setCorrections] = useState(null)
  const [priceSyncing, setPriceSyncing] = useState(false)
  const [lastSync, setLastSync] = useState(null)
  /** 已登入、但名單裡還沒有這個學號（例如註冊時認證碼打錯） */
  const [needsJoin, setNeedsJoin] = useState(false)

  // 用 ref 讀取最新值，避免非同步流程抓到過期的 closure。
  // 報價例外：寫入時就先更新 ref（見 storePrices），不等畫面重繪，
  // 剛載入完立刻開始的同步才不會拿舊的快取當基礎，把剛讀到的資料蓋掉
  const pricesRef = useRef(prices)
  // 報價快取成功讀進來之前，老師的瀏覽器不能回寫，否則會用殘缺的資料蓋掉全班共用的快取
  const pricesLoadedRef = useRef(false)
  const settlementsLoadedRef = useRef(false)
  const configRef = useRef(config)
  configRef.current = config
  const tradesRef = useRef(trades)
  tradesRef.current = trades
  // 查不到報價的代號（例如打錯或已下市），記下來避免無限重試
  const failedCodesRef = useRef(new Set())
  // 報價快取只有老師能寫入（見 firestore.rules），學生不必嘗試
  const isAdminRef = useRef(false)

  const notify = useCallback((message, kind = 'info') => {
    setToast({ message, kind, at: Date.now() })
    window.clearTimeout(notify._t)
    notify._t = window.setTimeout(() => setToast(null), 4200)
  }, [])

  const storePrices = useCallback((next) => {
    pricesRef.current = next
    setPrices(next)
  }, [])

  /* ---------------- 登入狀態 ---------------- */
  useEffect(() => backend.onAuthChange((id) => setAuthId(id)), [])

  /* ---------------- 載入資料 ---------------- */
  const loadAll = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      // 先讀設定：裡面的版本號決定瀏覽器裡暫存的全班資料還能不能用
      const cfg = { ...DEFAULT_CONFIG, ...(await backend.loadConfig()) }
      const [{ students: studentList, trades: tradeList, corrections: corr }, priceCache] = await Promise.all([
        backend.loadClassData(cfg),
        backend.loadPrices(),
      ])
      setConfigState(cfg)
      setStudents(studentList)
      setTrades(tradeList)
      setCorrections(corr || null)
      storePrices(priceCache)
      pricesLoadedRef.current = true
      return { cfg, studentList, tradeList, priceCache }
    } catch (err) {
      console.error(err)
      setError(loadErrorMessage(err))
      throw err
    } finally {
      setLoading(false)
      setBooting(false)
    }
  }, [storePrices])

  useEffect(() => {
    if (authId === undefined) return
    if (!authId) {
      setBooting(false)
      setNeedsJoin(false)
      return
    }

    let cancelled = false
    ;(async () => {
      // 先確認自己在不在名單中。安全性規則永遠允許讀自己那一筆，
      // 所以即使還沒加入名單，這個查詢也不會失敗。
      try {
        const mine = await backend.getStudent(authId)
        if (cancelled) return
        if (!mine && !isAdminId(authId)) {
          setNeedsJoin(true)
          setBooting(false)
          return
        }
        setNeedsJoin(false)
      } catch (err) {
        console.warn('確認名單身分失敗', err.message)
      }

      if (cancelled) return
      loadAll()
        .then(({ cfg, studentList, tradeList, priceCache }) => {
          // 畫面還沒依新名單重繪就要開始同步報價，先在這裡判斷是不是老師（只有老師能回寫報價快取）
          isAdminRef.current =
            isAdminId(authId) || studentList.some((s) => s.studentId === authId && s.role === 'admin')
          return syncPrices({ cfg, tradeList, priceCache })
        })
        .catch(() => {})
      loadStockList()
        .then(setStockList)
        .catch((err) => console.warn('代號清單載入失敗', err.message))
    })()

    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authId])

  /* ---------------- 報價同步 ---------------- */
  /**
   * 每筆快取都記錄它實際涵蓋的區間 [from, to]，
   * 只要競賽區間往前或往後延伸就會重抓，避免「改了起始日卻補不到前段資料」。
   * 寫入一律以 pricesRef 當下最新的快取為基礎合併，多個同步同時完成也不會互相覆蓋。
   */
  const syncPrices = useCallback(
    async ({ cfg, tradeList, priceCache, force = false, extraCodes = [] } = {}) => {
      const conf = cfg || configRef.current
      const list = tradeList || tradesRef.current
      // 剛載入完成時 ref 還沒更新，允許呼叫端直接把剛讀到的快取傳進來
      const cache = priceCache || pricesRef.current

      const up = (c) => String(c).trim().toUpperCase()
      // 匯率一定要抓：美股持股要靠它換算成台幣計價
      const codes = new Set([FX_CODE, up(conf.benchmark || '0050'), ...extraCodes.map(up)])
      for (const t of list) if (t.code) codes.add(up(t.code))

      const start = conf.startDate
      const end = rangeEnd(conf)

      if (force) failedCodesRef.current.clear()

      const stale = [...codes].filter((code) => {
        if (force) return true
        if (failedCodesRef.current.has(code)) return false
        const entry = cache[code]
        if (!entry?.closes || !Object.keys(entry.closes).length) return true
        if (!entry.from || !entry.to) return true // 舊版快取沒有區間資訊，重抓一次
        if (entry.from > start || entry.to < end) return true
        // 盤中抓的資料少了「今日收盤價」，收盤後要再補一次
        return Boolean(entry.pending) && marketClosedNow()
      })

      if (!stale.length) {
        // 老師第一次用到新版時，把舊的「一檔一份文件」報價快取打包成單一文件
        if (isAdminRef.current && pricesLoadedRef.current && backend.pricePackMissing?.() && Object.keys(cache).length) {
          backend.savePrices(cache).catch((err) => console.warn('報價快取寫入失敗', err.message))
        }
        setLastSync(new Date())
        return
      }

      setPriceSyncing(true)
      try {
        const { results } = await fetchCloses(stale, start, end)
        const fetched = {}
        for (const [code, data] of Object.entries(results)) {
          if (data.error || !data.closes || !Object.keys(data.closes).length) {
            failedCodesRef.current.add(code)
            console.warn(`[報價] ${code}: ${data.error || '無資料'}`)
            continue
          }
          failedCodesRef.current.delete(code)
          fetched[code] = {
            code,
            name: data.name || '',
            market: data.market || '',
            currency: data.currency || 'TWD',
            closes: data.closes,
            splits: data.splits || [],
            from: start,
            to: end,
            // server 因為尚未收盤而保留了今日報價，或開盤前今天還沒有收盤價 → 收盤後需要再抓一次
            pending: Boolean(data.intraday) || (data.closes[end] == null && !marketClosedNow()),
            intradayDate: data.intraday?.date || null,
          }
        }

        if (Object.keys(fetched).length) {
          const prev = pricesRef.current
          const next = { ...prev }
          for (const [code, data] of Object.entries(fetched)) {
            const old = prev[code]
            const closes = { ...(old?.closes || {}), ...data.closes }
            // 之前在盤中抓到的當日即時價要清掉，不能混進收盤價
            if (data.intradayDate) delete closes[data.intradayDate]
            next[code] = {
              ...data,
              name: data.name || old?.name || '',
              market: data.market || old?.market || '',
              currency: data.currency || old?.currency || 'TWD',
              closes,
              from: old?.from && old.from < data.from ? old.from : data.from,
              to: old?.to && old.to > data.to ? old.to : data.to,
              pending: old?.to > data.to ? Boolean(old.pending) : data.pending,
            }
          }
          storePrices(next)
          // 只有老師負責維護全班共用的快取（整份打包寫入）；學生每次都直接向 /api 取得報價
          if (isAdminRef.current && pricesLoadedRef.current) {
            backend.savePrices(next).catch((err) => console.warn('報價快取寫入失敗', err.message))
          }
        }
        setLastSync(new Date())
      } catch (err) {
        console.error(err)
        notify(`報價更新失敗：${err.message}`, 'error')
      } finally {
        setPriceSyncing(false)
      }
    },
    [notify, storePrices],
  )

  /** 有交易的股票若還沒有報價，自動補抓（單筆下單與批次匯入都適用） */
  useEffect(() => {
    if (!authId || !trades.length) return
    const missing = [...new Set(trades.map((t) => String(t.code).toUpperCase()))].filter(
      (code) => code && !prices[code] && !failedCodesRef.current.has(code),
    )
    if (!missing.length) return
    const timer = setTimeout(() => syncPrices({ extraCodes: missing }), 400)
    return () => clearTimeout(timer)
  }, [trades, prices, authId, syncPrices])

  /* ---------------- 衍生資料 ---------------- */
  const me = useMemo(
    () => students.find((s) => s.studentId === authId) || null,
    [students, authId],
  )

  const isAdmin = useMemo(
    () => Boolean(authId) && (isAdminId(authId) || me?.role === 'admin'),
    [authId, me],
  )
  isAdminRef.current = isAdmin

  const lookup = useMemo(() => makePriceLookup(prices), [prices])

  const today = todayISO()
  const effectiveEnd = rangeEnd(config, today)
  const notStarted = today < config.startDate
  const ended = today > config.endDate
  /** 測試期：同學可以先練習下單，正式開賽前資料會被清除 */
  const isPractice = Boolean(config.practiceUntil) && today <= config.practiceUntil

  const calendar = useMemo(
    () => buildCalendar(prices, config.startDate, effectiveEnd, [config.benchmark || '0050', '2330', '0056']),
    [prices, config.startDate, effectiveEnd, config.benchmark],
  )

  const lastTradingDay = calendar[calendar.length - 1] || effectiveEnd

  /* 交易時段：每分鐘重新判斷一次，讓 14:00 一到畫面自己解鎖 */
  const [clockTick, setClockTick] = useState(0)
  useEffect(() => {
    const id = setInterval(() => setClockTick((n) => n + 1), 30000)
    return () => clearInterval(id)
  }, [])

  const session = useMemo(
    () =>
      marketSession({
        enabled: config.tradingWindow !== 'always',
        todayClosed: prices[config.benchmark || '0050']?.closes?.[today] != null,
      }),
    // clockTick 是刻意放進來的時間觸發器
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config.tradingWindow, config.benchmark, prices, today, clockTick],
  )

  /** 美股時段：與台股分開判斷，只鎖美股 */
  const usSession = useMemo(
    () => usMarketSession({ enabled: config.tradingWindow !== 'always' }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config.tradingWindow, clockTick],
  )

  /** 全班交易查詢的暫停時段（尖峰流量＋避免跟單） */
  const classPause = useMemo(
    () => classTradesPause(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clockTick],
  )

  const tradesByStudent = useMemo(() => {
    const map = {}
    for (const t of trades) {
      ;(map[t.studentId] ||= []).push(t)
    }
    return map
  }, [trades])

  const myTrades = useMemo(() => (authId ? tradesByStudent[authId] || [] : []), [tradesByStudent, authId])

  /** 計算持股與淨值用的帳：拆股換算過的交易（交易紀錄頁仍顯示原始數字） */
  const ledgerByStudent = useMemo(() => {
    const map = {}
    for (const t of applySplits(trades, prices)) {
      ;(map[t.studentId] ||= []).push(t)
    }
    return map
  }, [trades, prices])

  const myLedger = useMemo(() => (authId ? ledgerByStudent[authId] || [] : []), [ledgerByStudent, authId])

  const myCapital = Number(me?.initialCapital) || Number(config.initialCapital) || 0

  const mySnapshot = useMemo(
    () => snapshot(myLedger, lookup, lastTradingDay, myCapital),
    [myLedger, lookup, lastTradingDay, myCapital],
  )

  const myNav = useMemo(
    () => navSeries(myLedger, lookup, calendar, myCapital),
    [myLedger, lookup, calendar, myCapital],
  )

  const competitors = useMemo(
    () => students.filter((s) => s.role !== 'admin'),
    [students],
  )

  const ranking = useMemo(() => {
    if (!competitors.length || !calendar.length) return []
    return rankAll({
      students: competitors,
      tradesByStudent: ledgerByStudent,
      lookup,
      calendar,
      initialCapital: config.initialCapital,
      asOf: lastTradingDay,
    })
  }, [competitors, ledgerByStudent, lookup, calendar, config.initialCapital, lastTradingDay])

  const groupRanking = useMemo(() => rankGroups(ranking), [ranking])

  /** 學號 → 所屬組別的名次資訊；未分組的同學不在裡面 */
  const groupOf = useMemo(() => {
    const map = {}
    for (const g of groupRanking) {
      for (const m of g.members) {
        map[m.studentId] = {
          key: g.key,
          name: g.name,
          rank: g.rank,
          returnPct: g.returnPct,
          size: g.members.length,
          memberRank: m.memberRank,
        }
      }
    }
    return map
  }, [groupRanking])

  const ungrouped = useMemo(() => ranking.filter((r) => !groupOf[r.studentId]), [ranking, groupOf])

  const myRank = useMemo(() => ranking.find((r) => r.studentId === authId) || null, [ranking, authId])
  const myGroup = (authId && groupOf[authId]) || null

  const benchmarkSeries = useMemo(() => {
    const entry = prices[config.benchmark || '0050']
    if (!entry?.closes || !calendar.length) return []
    const base = lookup.at(config.benchmark || '0050', calendar[0])
    if (!base) return []
    return calendar.map((d) => {
      const px = lookup.at(config.benchmark || '0050', d)
      return { date: d, returnPct: px != null ? px / base - 1 : 0 }
    })
  }, [prices, calendar, lookup, config.benchmark])

  /* ---------------- 操作 ---------------- */
  const actions = useMemo(
    () => ({
      async signIn(id, password) {
        const result = await backend.signIn(id, password)
        notify('登入成功', 'success')
        return result
      },
      async activate(id, password, extra) {
        const result = await backend.activate(id, password, extra)
        notify('帳號建立成功，歡迎加入！', 'success')
        return result
      },
      /** 已登入但還沒加入名單時，補填認證碼完成註冊 */
      async joinRoster(extra) {
        await backend.joinRoster(authId, extra)
        setNeedsJoin(false)
        notify('註冊完成，歡迎加入！', 'success')
        const res = await loadAll()
        syncPrices({ cfg: res.cfg, tradeList: res.tradeList, priceCache: res.priceCache })
      },
      async abandonRegistration() {
        await backend.deleteOwnAccount()
        setNeedsJoin(false)
        setAuthId(null)
      },
      loadJoinCode: () => backend.loadJoinCode(),
      async saveJoinCode(code) {
        await backend.saveJoinCode(code)
        notify(code ? '註冊認證碼已更新' : '已關閉自行註冊', 'success')
      },
      async signOut() {
        await backend.forgetLocalCache()
        await backend.signOut()
        setTrades([])
        setStudents([])
        setSettlements([])
        setCorrections(null)
        settlementsLoadedRef.current = false
        pricesLoadedRef.current = false
        setAuthId(null)
      },
      async changePassword(oldPw, newPw) {
        await backend.changePassword(authId, oldPw, newPw)
        notify('密碼已更新', 'success')
      },
      async saveConfig(patch) {
        const next = await backend.saveConfig(patch)
        const merged = { ...DEFAULT_CONFIG, ...next }
        setConfigState(merged)
        notify('設定已儲存', 'success')
        // 競賽區間可能改變，重新確認報價涵蓋範圍
        syncPrices({ cfg: merged })
        return next
      },
      async saveStudents(list) {
        const next = await backend.saveStudents(list)
        setStudents(next)
        notify(`已匯入／更新 ${list.length} 位學生`, 'success')
        return next
      },
      async removeStudent(id) {
        await backend.removeStudent(id)
        setStudents((prev) => prev.filter((s) => s.studentId !== id))
        setTrades((prev) => prev.filter((t) => t.studentId !== id))
        notify('已刪除學生與其交易紀錄', 'success')
      },
      // 新股票的報價由上面的 useEffect 自動補抓，這裡不必再觸發
      async addTrade(trade) {
        const saved = await backend.addTrade(trade)
        setTrades((prev) => [...prev, saved])
        return saved
      },
      async removeTrade(id) {
        await backend.removeTrade(id)
        setTrades((prev) => prev.filter((t) => t.id !== id))
        notify('已刪除該筆交易', 'success')
      },
      /** 清除所有交易紀錄與結算（測試期反覆演練用），保留學生名單 */
      async clearTrades({ withSettlements = true } = {}) {
        const removed = await backend.clearCollection('trades')
        setTrades([])
        let settled = 0
        if (withSettlements) {
          settled = await backend.clearCollection('settlements')
          setSettlements([])
        }
        notify(`已清除 ${removed} 筆交易紀錄${withSettlements ? `、${settled} 天結算` : ''}`, 'success')
        return { removed, settled }
      },

      /** 正式開賽：清空測試資料，並把起始日切換成正式開賽日 */
      async startOfficial() {
        const conf = configRef.current
        const removed = await backend.clearCollection('trades')
        const settled = await backend.clearCollection('settlements')
        setTrades([])
        setSettlements([])
        const next = await backend.saveConfig({
          startDate: conf.officialStartDate || conf.startDate,
          practiceUntil: '',
        })
        const merged = { ...DEFAULT_CONFIG, ...next }
        setConfigState(merged)
        syncPrices({ cfg: merged, tradeList: [] })
        notify(`正式開賽！已清除 ${removed} 筆測試交易，起始日設為 ${merged.startDate}`, 'success')
        return { removed, settled, config: merged }
      },

      /** 每日結算只有老師的管理頁用得到，進管理頁才讀，同學開網頁不必多讀這些文件 */
      async loadSettlements() {
        if (settlementsLoadedRef.current) return
        settlementsLoadedRef.current = true
        try {
          setSettlements(await backend.loadSettlements())
        } catch (err) {
          settlementsLoadedRef.current = false
          console.warn('結算資料載入失敗', err.message)
        }
      },

      /** 直接在 Firebase 主控台改過資料時，讓所有人下次開網頁重新下載完整的名單與交易紀錄 */
      async invalidateCaches() {
        await backend.invalidateCaches()
        notify('已通知全班：下次開網頁會重新下載完整資料', 'success')
      },

      async saveSettlements(rows) {
        const next = await backend.saveSettlements(rows)
        setSettlements((prev) => {
          const byDate = new Map(prev.map((r) => [r.date, r]))
          for (const r of next) byDate.set(r.date, r)
          return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
        })
        return next
      },
      refresh: () => loadAll().then(({ cfg, tradeList, priceCache }) => syncPrices({ cfg, tradeList, priceCache })),
      /** 下單頁拿到比快取新的收盤價時併進全站報價（不回寫全班共用的快取） */
      mergeQuote(q) {
        const code = String(q.code).toUpperCase()
        const prev = pricesRef.current
        const old = prev[code]
        storePrices({
          ...prev,
          [code]: {
            ...old,
            code,
            name: old?.name || q.name || '',
            market: old?.market || q.market || '',
            currency: old?.currency || q.currency || 'TWD',
            closes: { ...(old?.closes || {}), ...q.closes },
            // 收盤價與拆股事件要來自同一次查詢，換算才會一致
            splits: q.splits || old?.splits || [],
          },
        })
      },
      /**
       * 重新同步全班交易並回傳最新清單。
       * 同一個帳號開好幾個分頁時，每個分頁記得的現金與持股都是自己開啟時的樣子，
       * 下單前要先確認沒有被別的分頁用掉
       */
      async syncTrades() {
        // 設定也要重讀：老師剛套用拆股校正時，舊分頁要拿到新的校正表才不會用到校正前的現金
        const cfg = { ...DEFAULT_CONFIG, ...(await backend.loadConfig()) }
        const { students: studentList, trades: tradeList, corrections: corr } = await backend.loadClassData(cfg)
        setConfigState(cfg)
        setStudents(studentList)
        setTrades(tradeList)
        setCorrections(corr || null)
        return tradeList
      },
      /** 老師套用拆股校正表：寫入後重新載入，畫面上的淨值與排名就是校正後的結果 */
      async saveCorrections(payload) {
        await backend.saveCorrections(payload)
        const res = await loadAll()
        await syncPrices({ cfg: res.cfg, tradeList: res.tradeList, priceCache: res.priceCache })
        notify(`已套用拆股校正（${Object.keys(payload.overrides).length} 筆交易）`, 'success')
      },
      async clearCorrections() {
        await backend.clearCorrections()
        const res = await loadAll()
        await syncPrices({ cfg: res.cfg, tradeList: res.tradeList, priceCache: res.priceCache })
        notify('已撤銷拆股校正，恢復原始交易紀錄', 'success')
      },
      refreshPrices: (opts) => syncPrices({ force: true, ...opts }),
      reloadStockList: () => loadStockList({ force: true }).then(setStockList),
      notify,
    }),
    [authId, notify, loadAll, syncPrices, storePrices],
  )

  /* 分頁一直開著時定期補抓過期的報價（換日、收盤後），結算日與匯率才不會停在舊的一天 */
  useEffect(() => {
    if (!authId || needsJoin) return
    const id = setInterval(() => {
      if (!document.hidden && pricesLoadedRef.current) syncPrices()
    }, PRICE_POLL_MS)
    return () => clearInterval(id)
  }, [authId, needsJoin, syncPrices])

  /*
   * 切回分頁時自動更新。
   * 網站已部署新版 → 直接重新載入；否則離開超過 REFRESH_AFTER_HIDDEN 才重抓資料，
   * 頻繁切換分頁不會一直吃 Firestore 讀取額度。
   * 一直開著不切走的分頁則定期檢查版本，有新版只提示、不打斷操作。
   */
  const [updateReady, setUpdateReady] = useState(false)
  useEffect(() => {
    let hiddenAt = document.hidden ? Date.now() : null
    let checking = false

    const onReturn = async () => {
      if (checking) return
      checking = true
      const away = hiddenAt ? Date.now() - hiddenAt : 0
      hiddenAt = null
      try {
        if (await hasNewVersion()) return window.location.reload()
        if (authId && !needsJoin && away >= REFRESH_AFTER_HIDDEN) await actions.refresh()
      } catch {
        /* 更新失敗時畫面會顯示錯誤訊息，這裡不必再處理 */
      } finally {
        checking = false
      }
    }
    const onVisibility = () => {
      if (document.hidden) hiddenAt = Date.now()
      else onReturn()
    }
    // 從瀏覽器的上一頁快取還原時不一定會觸發 visibilitychange
    const onPageShow = (e) => e.persisted && onReturn()
    const timer = setInterval(async () => {
      if (!document.hidden && (await hasNewVersion())) setUpdateReady(true)
    }, VERSION_POLL_MS)

    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pageshow', onPageShow)
      clearInterval(timer)
    }
  }, [authId, needsJoin, actions])

  const value = {
    // 狀態
    mode: backend.mode,
    booting,
    loading,
    error,
    toast,
    authId,
    me,
    isAdmin,
    config,
    students,
    competitors,
    trades,
    myTrades,
    prices,
    stockList,
    settlements,
    corrections,
    priceSyncing,
    lastSync,
    needsJoin,
    // 衍生
    lookup,
    calendar,
    today,
    effectiveEnd,
    notStarted,
    ended,
    isPractice,
    session,
    usSession,
    classPause,
    updateReady,
    lastTradingDay,
    tradesByStudent,
    ledgerByStudent,
    mySnapshot,
    myNav,
    myCapital,
    ranking,
    groupRanking,
    groupOf,
    ungrouped,
    myRank,
    myGroup,
    benchmarkSeries,
    // 操作
    ...actions,
  }

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}
