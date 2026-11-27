/**
 * 美股拆股行事曆（Nasdaq）
 * ------------------------------------------------------------------
 * Yahoo 的拆股事件要到除權日才出現（平台用它自動換算持股），
 * 這裡改抓 Nasdaq 網站的拆股行事曆，大約提前一個月就知道即將生效的拆股，只拿來提醒同學。
 *
 * 這不是 Nasdaq 公開文件化的 API（是它網站背後用的介面），格式隨時可能改；
 * 取不到時回傳空清單，不影響下單與帳務。
 */

const ENDPOINT = 'https://api.nasdaq.com/api/calendar/splits'
const TTL = 3 * 60 * 60 * 1000 // 同一台伺服器 3 小時內不重抓

let memo = null // { at, from, splits }

/** '1:50'、'3 : 1' → 每 1 股變成幾股；'5%'（股票股利）→ 1.05 */
export function parseRatio(text) {
  const s = String(text || '').trim()
  const pair = s.match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/)
  if (pair) {
    const [a, b] = [Number(pair[1]), Number(pair[2])]
    return a > 0 && b > 0 ? { factor: a / b, newShares: a, oldShares: b } : null
  }
  const pct = s.match(/^(\d+(?:\.\d+)?)\s*%$/)
  if (pct) return { factor: 1 + Number(pct[1]) / 100, stockDividend: Number(pct[1]) }
  return null
}

/** '12/09/2026' → '2026-12-09' */
function usDate(text) {
  const m = String(text || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null
}

/**
 * @param {string} from 'YYYY-MM-DD'：這天（含）之後生效的拆股
 * @returns {Promise<{code,name,ratio,date,factor,newShares?,oldShares?,stockDividend?}[]>}
 */
export async function getUpcomingSplits(from) {
  if (memo && memo.from === from && Date.now() - memo.at < TTL) return memo.splits

  const res = await fetch(`${ENDPOINT}?date=${from}`, {
    // 不帶瀏覽器的 User-Agent，Nasdaq 不會回應
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error(`Nasdaq 拆股行事曆 HTTP ${res.status}`)
  const json = await res.json()

  const seen = new Set()
  const splits = []
  for (const row of json?.data?.rows || []) {
    const code = String(row.symbol || '').trim().toUpperCase()
    const date = usDate(row.executionDate)
    const ratio = parseRatio(row.ratio)
    if (!code || !date || !ratio || ratio.factor === 1 || seen.has(`${code}|${date}`)) continue
    seen.add(`${code}|${date}`)
    splits.push({ code, name: row.name || '', ratio: String(row.ratio).replace(/\s+/g, ''), date, ...ratio })
  }
  splits.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.code.localeCompare(b.code)))

  memo = { at: Date.now(), from, splits }
  return splits
}
