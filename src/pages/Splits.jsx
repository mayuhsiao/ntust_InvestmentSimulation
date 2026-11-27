import { useEffect, useMemo, useState } from 'react'
import { useApp } from '../context/AppContext.jsx'
import { Card, Empty } from '../components/ui.jsx'
import { fetchUpcomingSplits } from '../services/prices.js'
import { newYorkToday } from '../lib/market.js'
import { LEDGER_FIX_FROM } from '../lib/portfolio.js'
import { splitKind, splitWording } from '../lib/format.js'

const DAY = 86400000
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY)

/** 生效日相對今天（紐約日期）的狀態 */
function status(date, today) {
  const d = daysBetween(today, date)
  if (d > 0) return { text: d === 1 ? '明天生效' : `${d} 天後`, className: 'warn' }
  if (d === 0) return { text: '今天生效', className: 'sell' }
  return { text: '已生效', className: '' }
}

/**
 * 拆股行事曆
 * ------------------------------------------------------------------
 * 列出最近一週已生效、以及約一個月內即將生效的美股拆股（Nasdaq 拆股行事曆）。
 * 同學可以先知道持股會不會換單位；老師可以看到全班有誰持有。
 */
export default function Splits() {
  const { mySnapshot, ranking, isAdmin } = useApp()
  const [splits, setSplits] = useState(null) // null = 載入中
  const [range, setRange] = useState('upcoming')
  const [keyword, setKeyword] = useState('')
  const [onlyHeld, setOnlyHeld] = useState(false)

  useEffect(() => {
    let cancelled = false
    fetchUpcomingSplits().then((list) => !cancelled && setSplits(list))
    return () => {
      cancelled = true
    }
  }, [])

  const today = newYorkToday()
  const mine = useMemo(() => new Set(mySnapshot.holdings.map((h) => String(h.code).toUpperCase())), [mySnapshot])

  // 老師才看得到全班誰持有（同學之間不公開持股，避免跟單）
  const holders = useMemo(() => {
    const map = {}
    if (!isAdmin) return map
    for (const row of ranking) {
      for (const h of row.snapshot.holdings) {
        ;(map[String(h.code).toUpperCase()] ||= []).push(row.name || row.studentId)
      }
    }
    return map
  }, [ranking, isAdmin])

  const heldBy = (code) => (isAdmin ? holders[code]?.length > 0 : mine.has(code))

  const rows = useMemo(() => {
    const kw = keyword.trim().toUpperCase()
    return (splits || []).filter((s) => {
      if (range === 'upcoming' && s.date < today) return false
      if (range === 'done' && s.date >= today) return false
      if (onlyHeld && !heldBy(s.code)) return false
      if (kw && !`${s.code} ${s.name}`.toUpperCase().includes(kw)) return false
      return true
    })
    // heldBy 只依賴 holders／mine
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splits, range, keyword, onlyHeld, today, holders, mine, isAdmin])

  const counts = useMemo(() => {
    const list = splits || []
    return {
      upcoming: list.filter((s) => s.date >= today).length,
      done: list.filter((s) => s.date < today).length,
      held: list.filter((s) => heldBy(s.code)).length,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splits, today, holders, mine, isAdmin])

  return (
    <div className="stack">
      <Card
        title="拆股行事曆"
        sub="美股最近一週已生效、以及約一個月內即將生效的拆股（日期為美國時間）"
      >
        <div className="field-row">
          <div>
            <label>範圍</label>
            <select value={range} onChange={(e) => setRange(e.target.value)}>
              <option value="upcoming">即將生效（{counts.upcoming}）</option>
              <option value="done">最近一週已生效（{counts.done}）</option>
              <option value="all">全部（{counts.upcoming + counts.done}）</option>
            </select>
          </div>
          <div>
            <label>股票代號／公司</label>
            <input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="例如 BFRG" />
          </div>
          <div>
            <label>&nbsp;</label>
            <label className="row tight" style={{ fontWeight: 400, cursor: 'pointer' }}>
              <input type="checkbox" checked={onlyHeld} onChange={(e) => setOnlyHeld(e.target.checked)} style={{ width: 'auto' }} />
              {isAdmin ? `只看全班有人持有的（${counts.held}）` : `只看我持有的（${counts.held}）`}
            </label>
          </div>
        </div>

        <div className="notice" style={{ marginTop: 14 }}>
          <b>拆股會自動換算</b>　除權日起系統會把持股換成拆股後的股數，市值不變，不需要自己處理（{LEDGER_FIX_FROM} 起的拆股；更早的由老師另外校正）。
          {'反分割常見於股價很低的小型股，拆股前後股價波動通常很大，下單前請多留意。'}
        </div>
      </Card>

      <Card title={`${rows.length} 筆`} sub="資料來源：Nasdaq 拆股行事曆，約每 3 小時更新，僅供參考" tight>
        {splits === null ? (
          <div style={{ padding: 24 }}><span className="loader" /> 載入中…</div>
        ) : rows.length === 0 ? (
          <Empty title={splits.length ? '沒有符合條件的拆股' : '目前取不到拆股行事曆'}>
            {splits.length ? '換個範圍或關鍵字試試看。' : '資料來源暫時無法連線，請稍後重新整理。'}
          </Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>生效日</th>
                  <th>狀態</th>
                  <th>代號</th>
                  <th>公司</th>
                  <th>比例</th>
                  <th>說明</th>
                  <th>{isAdmin ? '全班持有' : '持有'}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => {
                  const st = status(s.date, today)
                  const who = holders[s.code] || []
                  return (
                    <tr key={`${s.code}-${s.date}`} style={heldBy(s.code) ? { background: 'var(--brand-soft)' } : undefined}>
                      <td className="tabular">{s.date}</td>
                      <td>{st.className ? <span className={`badge ${st.className}`}>{st.text}</span> : <span className="muted small">{st.text}</span>}</td>
                      <td><b className="tabular">{s.code}</b></td>
                      <td className="small" style={{ whiteSpace: 'normal', minWidth: 160 }}>{s.name}</td>
                      <td className="tabular">
                        {s.ratio}
                        <div className="small muted">{splitKind(s)}</div>
                      </td>
                      <td className="small" style={{ whiteSpace: 'normal', minWidth: 220 }}>{splitWording(s).replace(/^[^：]*：/, '')}</td>
                      <td>
                        {isAdmin ? (
                          who.length ? <span className="badge brand" title={who.join('、')}>{who.length} 人</span> : <span className="muted">—</span>
                        ) : mine.has(s.code) ? (
                          <span className="badge brand">我持有</span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  )
}
