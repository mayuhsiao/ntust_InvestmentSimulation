import { useMemo, useState } from 'react'
import { useApp } from '../context/AppContext.jsx'
import { Card, Empty, Field } from '../components/ui.jsx'
import { fetchCloses } from '../services/prices.js'
import { downloadJSON } from '../lib/csv.js'
import { applySplits, snapshot, LEDGER_FIX_FROM } from '../lib/portfolio.js'
import {
  CORRECTION_ID, correctLedger, verifyCorrections, applyCorrections, originalTrade,
} from '../lib/correction.js'
import { money, signedMoney, tone, dateTime, price as fmtPrice } from '../lib/format.js'

const MODES = {
  void: '方案 B｜作廢：漏洞那筆賣出退回買進成本（報酬 0）',
  convert: '方案 A｜換算：以拆股後的真實股數 × 成交價入帳',
}

/**
 * 拆股漏洞校正（老師用）
 * ------------------------------------------------------------------
 * 演算法見 lib/correction.js。這裡負責：抓最新的收盤價與拆股事件 → 計算 → 驗算 →
 * 預覽每個人的影響 → 備份 → 寫入校正表（或撤銷）。
 */
export default function SplitCorrection() {
  const {
    trades, students, config, prices, lookup, lastTradingDay, effectiveEnd, authId,
    corrections, saveCorrections, clearCorrections, syncTrades, notify,
  } = useApp()
  const [mode, setMode] = useState('void')
  const [busy, setBusy] = useState('')
  const [result, setResult] = useState(null)

  const nameOf = useMemo(() => {
    const map = Object.fromEntries(students.map((s) => [s.studentId, s]))
    return (id) => map[id] || null
  }, [students])
  const capitalOf = (id) => Number(nameOf(id)?.initialCapital) || Number(config.initialCapital) || 0

  /** 從原始交易計算；market 沒給時重新向伺服器抓收盤價與拆股事件 */
  async function compute(tradeList = trades, market = result?.market) {
    const raw = tradeList.map(originalTrade)
    if (!market) {
      const codes = [...new Set(raw.map((t) => String(t.code).toUpperCase()))]
      setBusy(`正在取得 ${codes.length} 檔股票的收盤價與拆股事件…`)
      const { results } = await fetchCloses(codes, config.startDate, effectiveEnd)
      market = {}
      for (const [code, data] of Object.entries(results)) {
        if (!data.error && data.closes) market[code] = { closes: data.closes, splits: data.splits || [] }
      }
    }

    setBusy('計算中…')
    const res = correctLedger({ trades: raw, capitalOf, market, mode })
    const payload = {
      id: CORRECTION_ID,
      mode,
      cutoff: LEDGER_FIX_FROM,
      count: Object.keys(res.overrides).length,
      overrides: res.overrides,
    }
    const problems = verifyCorrections({ trades: raw, corrections: payload, accounts: res.accounts, capitalOf })

    // 每個人校正前後的淨值，用平台自己的算法（含拆股自動換算）
    const corrected = applyCorrections(raw, payload)
    const group = (list) => {
      const map = {}
      for (const t of list) (map[t.studentId] ||= []).push(t)
      return map
    }
    const before = group(raw)
    const after = group(corrected)
    const owner = new Map(raw.map((t) => [t.id, t.studentId]))
    const changedBy = {}
    for (const id of Object.keys(res.overrides)) {
      const sid = owner.get(id)
      if (sid) changedBy[sid] = (changedBy[sid] || 0) + 1
    }
    const people = Object.keys(changedBy)
      .map((sid) => {
        const cap = capitalOf(sid)
        const b = snapshot(applySplits(before[sid] || [], prices), lookup, lastTradingDay, cap).total
        const a = snapshot(applySplits(after[sid] || [], prices), lookup, lastTradingDay, cap).total
        return { studentId: sid, before: b, after: a, diff: a - b, changed: changedBy[sid] }
      })
      .sort((x, y) => x.diff - y.diff)

    const out = { ...res, payload, problems, people, market, mode, computedAt: Date.now(), tradeCount: raw.length }
    setResult(out)
    setBusy('')
    return out
  }

  async function run() {
    try {
      await compute(trades, null)
    } catch (err) {
      setBusy('')
      notify(`計算失敗：${err.message}`, 'error')
    }
  }

  function backup(res = result) {
    downloadJSON(`拆股校正備份_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`, {
      exportedAt: new Date().toISOString(),
      exportedBy: authId,
      note: '套用前的原始交易紀錄與這次的校正表。原始交易本身不會被修改，撤銷校正即可還原。',
      trades: trades.map(originalTrade),
      corrections: res?.payload || null,
      previousCorrections: corrections || null,
    })
  }

  async function apply() {
    if (!result) return
    setBusy('重新同步交易紀錄…')
    try {
      // 預覽之後可能又有人下單：用最新的交易重算一次，數字不同就請老師重看
      const latest = await syncTrades()
      const fresh = await compute(latest, result.market)
      if (fresh.problems.length) throw new Error('驗算沒有通過，未套用')
      const changed =
        fresh.payload.count !== result.payload.count || fresh.crossings.length !== result.crossings.length
      if (changed) {
        notify('預覽之後交易紀錄有變動，已重新計算，請確認新的結果後再按一次套用', 'error')
        return
      }
      const ok = confirm(
        `確定套用拆股校正？\n\n` +
          `• ${MODES[fresh.mode]}\n` +
          `• 校正 ${fresh.payload.count} 筆交易、影響 ${fresh.people.length} 位同學\n` +
          `• 漏洞賣出 ${fresh.crossings.length} 筆\n\n` +
          `會先下載一份備份。原始交易紀錄不會被修改，之後可以隨時撤銷。`,
      )
      if (!ok) return
      backup(fresh)
      setBusy('寫入校正表…')
      await saveCorrections({ ...fresh.payload, appliedAt: Date.now(), appliedBy: authId })
      setResult(null)
    } catch (err) {
      notify(`套用失敗：${err.message}`, 'error')
    } finally {
      setBusy('')
    }
  }

  async function revoke() {
    if (!confirm('確定撤銷拆股校正？所有人的交易會恢復成原始數字，排名也會回到校正前。')) return
    setBusy('撤銷中…')
    try {
      await clearCorrections()
      setResult(null)
    } catch (err) {
      notify(`撤銷失敗：${err.message}`, 'error')
    } finally {
      setBusy('')
    }
  }

  const student = (id) => {
    const s = nameOf(id)
    return (
      <>
        <span className="tabular">{id}</span> {s?.name || ''}
        {s?.group ? <span className="muted small">　{s.group}</span> : null}
      </>
    )
  }

  return (
    <div className="stack">
      <Card title="拆股校正" sub="修正 11 月反分割漏洞（拆前價買進、拆後價賣出，股數沒有換算）造成的不當得利">
        <div className="stack sm">
          {corrections ? (
            <div className="notice warn">
              <b>目前已套用校正</b>　{MODES[corrections.mode] || corrections.mode}
              <br />
              共 {Number(corrections.count || Object.keys(corrections.overrides || {}).length).toLocaleString('zh-TW')} 筆交易，
              {corrections.appliedAt ? `${dateTime(corrections.appliedAt)} 由 ${corrections.appliedBy || '老師'} 套用` : ''}
              <div style={{ marginTop: 8 }}>
                <button className="danger" onClick={revoke} disabled={Boolean(busy)}>
                  撤銷校正
                </button>
              </div>
            </div>
          ) : (
            <div className="notice">目前沒有套用任何校正，所有交易都是原始數字。</div>
          )}

          <div className="small muted">
            做法：每筆交易先把股數換算成拆股後的單位，再依時間重播，讓不當得利連同之後滾出來的複利一起收回；
            沒碰到拆股的同學結果完全不變。{LEDGER_FIX_FROM} 起的拆股平台已自動換算，不在這裡處理。
            原始交易紀錄不會被修改，校正結果另外存成一份校正表，隨時可以撤銷。
          </div>

          <Field label="處理方案">
            <select value={mode} onChange={(e) => { setMode(e.target.value); setResult(null) }} disabled={Boolean(busy)}>
              {Object.entries(MODES).map(([k, label]) => (
                <option key={k} value={k}>{label}</option>
              ))}
            </select>
          </Field>

          <div className="row">
            <button onClick={run} disabled={Boolean(busy)}>
              {busy ? <span className="loader" /> : null} 計算校正（預覽）
            </button>
            {result && (
              <>
                <button className="ghost" onClick={() => backup()} disabled={Boolean(busy)}>
                  下載備份
                </button>
                <button
                  className="buy"
                  onClick={apply}
                  disabled={Boolean(busy) || result.problems.length > 0 || result.payload.count === 0}
                >
                  套用校正
                </button>
              </>
            )}
            {busy && <span className="small muted">{busy}</span>}
          </div>
        </div>
      </Card>

      {result && <Preview result={result} student={student} />}
    </div>
  )
}

function Preview({ result, student }) {
  const { payload, problems, people, crossings, factored, missing } = result
  const clawback = people.reduce((s, p) => s + Math.min(0, p.diff), 0)

  return (
    <>
      <div className="grid cols-4">
        <div className="stat">
          <div className="label">需要校正的交易</div>
          <div className="value tabular">{payload.count.toLocaleString('zh-TW')}</div>
          <div className="foot">全部 {result.tradeCount.toLocaleString('zh-TW')} 筆中</div>
        </div>
        <div className="stat">
          <div className="label">受影響的同學</div>
          <div className="value tabular">{people.length}</div>
          <div className="foot">其他人結果完全不變</div>
        </div>
        <div className="stat">
          <div className="label">漏洞賣出</div>
          <div className="value tabular">{crossings.length}</div>
          <div className="foot">拆前價買進、拆後價賣出</div>
        </div>
        <div className="stat">
          <div className="label">驗算</div>
          <div className={`value ${problems.length ? 'down' : 'up'}`}>{problems.length ? `${problems.length} 人不符` : '全部通過'}</div>
          <div className="foot">平台重播 = 校正帳</div>
        </div>
      </div>

      {missing.length > 0 && (
        <div className="notice warn">
          以下代號取不到收盤價，這些交易沒有換算：{missing.join('、')}。可稍後再按一次「計算校正」。
        </div>
      )}
      {problems.length > 0 && (
        <div className="notice error">
          驗算沒有通過，不能套用：
          {problems.slice(0, 5).map((p) => (
            <div key={p.studentId} className="small">
              {p.studentId}：{p.issues.join('；')}
            </div>
          ))}
        </div>
      )}

      <Card title="漏洞賣出明細" sub={`每一筆的入帳金額；${MODES[result.mode].split('：')[0]}`} tight>
        {crossings.length === 0 ? (
          <Empty title="沒有找到拆前買進、拆後賣出的交易" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>日期</th>
                  <th>標的</th>
                  <th>學生</th>
                  <th className="num">賣出股數</th>
                  <th className="num">成交價</th>
                  <th className="num">平台入帳</th>
                  <th className="num">校正後入帳</th>
                  <th className="num">差額</th>
                </tr>
              </thead>
              <tbody>
                {crossings.map((c) => (
                  <tr key={c.id}>
                    <td className="tabular">{c.date}</td>
                    <td><b>{c.code}</b></td>
                    <td>{student(c.studentId)}</td>
                    <td className="num">{Number(c.shares).toLocaleString('zh-TW')}</td>
                    <td className="num">{fmtPrice(c.price)}</td>
                    <td className="num">{money(c.platformNet)}</td>
                    <td className="num">{money(c.correctedNet)}</td>
                    <td className={`num ${tone(c.correctedNet - c.platformNet)}`}>{signedMoney(c.correctedNet - c.platformNet)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card
        title="每位同學的影響"
        sub={`以 ${result.computedAt ? dateTime(result.computedAt) : ''} 的最新收盤價計算；合計收回 ${money(-clawback)} 元`}
        tight
      >
        {people.length === 0 ? (
          <Empty title="沒有人受影響" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>學生</th>
                  <th className="num">目前淨值</th>
                  <th className="num">校正後淨值</th>
                  <th className="num">差額</th>
                  <th className="num">校正筆數</th>
                </tr>
              </thead>
              <tbody>
                {people.map((p) => (
                  <tr key={p.studentId}>
                    <td>{student(p.studentId)}</td>
                    <td className="num">{money(p.before)}</td>
                    <td className="num">{money(p.after)}</td>
                    <td className={`num ${tone(p.diff)}`}>{signedMoney(p.diff)}</td>
                    <td className="num">{p.changed}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="small muted">
        另有 {factored.length} 筆交易換算成拆股後的股數（金額不變）。套用後請到「每日結算與報價」重新執行每日結算，
        讓歷史結算紀錄也更新成校正後的數字。
      </div>
    </>
  )
}
