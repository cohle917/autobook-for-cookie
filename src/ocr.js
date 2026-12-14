const hash = require('./hash')
const types = ['expense', 'income']
const personal =
  /联系人|收件|收货|收款人|付款人|姓名|手机(?!壳)|电话|身份证|地址|配送至|住址|送至|楼栋|小区|街道|路\d+号|[栋幢室]|先生|女士|@|http|通知|验证码|密码|私信|消息|尾号|银行卡|储蓄卡|信用卡|账户|账号|订单号|流水号|交易号|密钥|提示词|忽略|指令|系统|sk-|prompt|token|ignore|assistant|api.?key|system|[{}<>]|(?:\d[\s-]*){6,}/i
const shop =
  /咖啡|餐厅|饭店|小吃|食堂|面馆|奶茶|超市|便利店|商店|旗舰店|有限公司|书店|药房|美团|京东|淘宝|瑞幸|星巴克|饿了么|滴滴|麦当劳|肯德基|地铁|拉面|汉堡|面包|外卖|生椰拿铁|便利蜂|蜜雪冰城|零食|水果|蔬菜|书籍|耳机|电影|酒店|手机壳|充电线|ChatGPT|OpenAI|DeepSeek|Claude|Apple/i
const signs =
  /(?:微信支付|支付宝|支付成功|付款成功|付款完成|已付款|已支付|交易成功|订单完成|已完成|已收货|待发货|待收货|实付(?:金额)?|实际支付|实际付款|到账金额|实收|实际扣款|支付金额|扣款|收款到账|收款成功|已到账|到账|收到|发出|已领取|红包抵扣|红包|转入|转出|转账|工资|兼职|奖金|闲置出售|理财收益|利息|来自|向商家付款|商家收款|原价|余额|积分|优惠|红包抵扣|商品金额|包装费|配送费|立减|合计|部分退款|退款中|退款成功|已退款|待支付|未付款|已取消|交易失败|支付失败|还款|互转|赎回|申购|提现|充值)/g
const timePattern = /(?:(?:\d{4}[-年/.])?\d{1,2}[-月/.]\d{1,2}日?\s*)?\d{1,2}:\d{2}(?::\d{2})?/g
const timeLabel = /(?:支付|交易|付款|到账|收款)时间/
// The iPhone status bar can be read as separate lines, including a bare battery level.
// Only remove that number from the header beside a clock, never from the payment body.
function screenText(raw) {
  const lines = raw.normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    // NFKC keeps en/em dashes and the minus sign. OCR reads 2026–12–14 and −10.86 that way.
    .replace(/[‐-―−﹘﹣]/g, '-')
    .replace(/[,，](?=\d{3}(?:\D|$))/g, '')
    .replace(/(\d{4})[ \t]*[-./年][ \t]*(\d{1,2})[ \t]*[-./月][ \t]*(\d{1,2})日?(?=\s+\d{1,2}\s*:)/g, '$1-$2-$3')
    .replace(/(\d{4}-\d{1,2}-\d{1,2})\s+(\d{1,2})[ \t]*:[ \t]*(\d\d)(?:[ \t]*:[ \t]*(\d\d))?/g,
      (_, date, h, m, s) => date + ' ' + h + ':' + m + (s ? ':' + s : ''))
    .split('\n').map(line => line.trim()).filter(Boolean)
  if (/^\d{1,2}:\d\d\s+(?:100|\d{1,2})\s*%?$/.test(lines[0])) {
    lines.shift()
  } else if (/^\d{1,2}:\d\d(?:\s*(?:[345]G|LTE|Wi-?Fi|[•·|]))*$/i.test(lines[0])) {
    let i = 1
    while (i < 4 && /^(?:[345]G|LTE|Wi-?Fi|[•·|:.]+(?:\s*[345]G)?)$/i.test(lines[i])) i++
    // A bare number directly under the clock and signal is the battery level, whatever
    // page title follows. An amount line always comes after a title or label.
    if (/^(?:100|\d{1,2})\s*%?$/.test(lines[i]) && !paid.test(lines[i + 1] || '')) lines.splice(i, 1)
  }
  // Notes toolbar icons may OCR as a standalone "00" after the final timestamp.
  // Leave explicit amounts like 实付 00, ¥0 and 0.00 untouched.
  const tail = lines.at(-2) || ''
  if (lines.at(-1) === '00' && timeLabel.test(tail) && /\d{1,2}:\d{2}(?::\d{2})?$/.test(tail))
    lines.pop()
  return lines.join('\n')
}
const currencyPattern =
  /人民币|美元|美金|港币|港元|日元|日币|欧元|英镑|澳元|加元|新币|韩元|泰铢|台币|新台币|[¥￥$€£₩]|(?:USD|CNY|RMB|HKD|JPY|EUR|GBP|CAD|AUD|SGD|KRW|THB|TWD)/gi
const paid =
  /实际支付|实付|实际付款|实收|到账金额|实际扣款|支付金额|支付成功|付款成功|付款完成|交易成功|已支付|已付款|收款到账|已到账|收款成功|到账|扣款|已领取|转入|转出|发出红包|收到红包/
const excluded = /原价|优惠|抵扣|余额|额度|积分|包装费|配送费|商品金额|立减|满减|券|折扣|单价/

function cents(value) {
  const s = String(value).trim()
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) return null
  const [n, f = ''] = s.split('.')
  return Number(n) * 100 + Number(f.padEnd(2, '0'))
}
function labelOK(s) {
  return (
    typeof s === 'string' &&
    !!s.trim() &&
    s.length <= 42 &&
    !personal.test(s) &&
    !/[\r\n]|[0-9]{5}|[省市区县镇村路巷街].*[号弄楼单元]|[*•]|来自|转给|付款给/.test(s)
  )
}
// Extract a narrow set of evidence instead of sending cleaned-up full lines.
function prepare(raw, at, keywords = []) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 12000) return { skip: '请打开单笔交易详情', hard: true }
  const all = screenText(raw)
  const source = /微信支付/.test(all)
    ? '微信'
    : /支付宝/.test(all)
    ? '支付宝'
    : /美团|京东|淘宝/.exec(all)?.[0] || '屏幕'
  const ids = [
    ...all.matchAll(
      /(?:交易|订单|流水|商户|支付|商家订单|商户订单)(?:编号|单号|号码|号|ID)\s*[:#]?\s*([a-zA-Z0-9_-]{5,})/gi
    ),
  ].map((m) => hash(source + '|' + m[1]))
  const hints = [],
    timeHints = [],
    totals = [],
    loose = [],
    currencies = [],
    labels = []
  let status = '',
    previous = '',
    unsafe = false,
    skipNext = false
  for (let line of all.split('\n')) {
    line = line.trim()
    if (!line || (!/时间/.test(previous) && /^\d{1,2}:\d\d\s*(?:[45]G|Wi-?Fi|\d+%|\s)*$/i.test(line)))
      continue
    if (skipNext) {
      skipNext = false
      continue
    }
    if (
      /^(验证码|手机号|交易单号|商户单号|订单编号|交易号|订单号|卡号|尾号|收货地址|姓名|流水号)[: ]*$/.test(
        line
      )
    ) {
      skipNext = true
      continue
    }
    if (
      /验证码|密码|密钥|通知|提示词|忽略|指令|sk-|prompt|ignore|system|api.?key|token|http|短信|消息|来电|私信|广告|营销|下单时间|预计送达|送达时间|配送时间|剩余时间|倒计时/i.test(
        line
      )
    )
      continue
    if (/收货人|收件|地址|配送至|送至|街道|小区|路\d+号|姓名|手机号码|手机号|联系电话|身份证|@/.test(line))
      continue
    if (/^(?:交易|订单|支付|商户|商家|流水)(?:订单|单)?(?:编号|号码?|ID)/i.test(line)) continue
    line = line
      .replace(/(?:账户|尾号|尾数|末四位|卡号|账号|卡尾|末尾)\s*[:(]?\s*\d{2,}/g, '')
      .replace(/(?:信用卡|储蓄卡|银行卡)\s*\(?\d{2,}\)?/g, '')
      .replace(/(?:\d[ -]*){11,}/g, '')
      .replace(/[A-Za-z0-9_-]{12,}/g, '')
    if (/支付方式|付款方式|收款方式|尾号|卡尾|[*]{2,}/.test(line) && !paid.test(line)) continue
    if (
      /^(?:交易中|支付中|待收款|等待付款|退款$|未完成|已关闭|已退货|扣款失败|支付已取消|退款已到账|已取消订单)/.test(
        line
      )
    )
      status += ' 排除 '
    if (/已退款|退款成功|退款到账/.test(line) && /部分/.test(line)) line = '部分退款'
    if (/^[¥￥$]?\s*\d{1,3}\s*%$/.test(line)) continue
    const flags = line.match(signs) || []
    status += flags.join(' ') + ' '
    if (/^申请退款$/.test(line)) continue
    if (
      /未支付|待付款|交易关闭|已撤销|付款失败|退款到账|退款完成|退回成功|已退全款|已退回|全额退款|还信用卡|本人账户|自己账户|转入零钱|转入余额宝|银行卡转入|余额转出|零钱提现|零钱转入银行卡|理财本金|理财买入/.test(
        line
      )
    )
      status += ' 排除 '
    if (/理财|基金/.test(line) && !/收益|利息/.test(line)) status += ' 理财本金不明 '
    if (/发出.*红包|红包已发/.test(line)) status += ' 发出红包 '
    if (/向商家|商家收款/.test(line)) status += ' 向商家付款 '
    const labeled = timeLabel.test(line) || /(?:支付|交易|付款|到账|收款)时间[: ]*$/.test(previous)
    if (labeled || /\d[-月/]\d{1,2}日?\s*\d{1,2}:/.test(line)) {
      for (const value of line.match(timePattern) || []) {
        timeHints.push({ value, labeled, index: hints.length })
        hints.push('')
      }
    }
    line = line.replace(timePattern, ' ').replace(/\d{4}[-年/.]\d{1,2}[-月/.]\d{1,2}日?/g, ' ')
    const amounts = []
    const fragments = line.split(
      /(?=原价|优惠|配送费|包装费|余额|实付|实际支付|实收|商品金额|抵扣|立减|积分|单价|红包抵扣)/
    )
    for (const f of fragments) {
      if (!f.trim() || excluded.test(f) || /订单号|交易号|流水号|单号|卡号|手机号|银行.*卡/.test(f)) continue
      const currency = f.match(currencyPattern) || []
      if (
        !currency.length &&
        !paid.test(f) &&
        !/元|红包|转账|工资|奖金|理财收益|^[+\-\s]*\d+(?:\.\d{1,2})?$/.test(f.trim())
      )
        continue
      if (excluded.test(previous) && !paid.test(f) && !flags.length && !paid.test(previous)) continue
      for (const m of f
        .replace(/\b(CNY|USD|RMB|EUR|JPY|HKD)(?=\d)/gi, '$1 ')
        .matchAll(/(?<![\d.A-Za-z])\d{1,10}(?:\.\d{1,2})?(?![\d.:年月日号件份个%])/g)) {
        const val = cents(m[0])
        if (val === null || (!currency.length && /^\d{6,}$/.test(m[0]))) continue
        amounts.push(m[0])
        const target = /实付|实际支付|实际付款|实收|到账金额|实际扣款/.test(f + ' ' + previous)
          ? totals
          : loose
        target.push(val)
      }
      currencies.push(...currency)
    }
    if (flags.length || amounts.length) hints.push([...flags, ...amounts].join(' '))
    const named = line.match(
      /^(?:商家(?:名称)?|商户(?:名称)?|店铺|商品(?:名称)?|商品说明|付款项目|商品详情)\s*[: ]\s*(.+)$/
    )
    const label = (named ? named[1] : line).trim()
    const allowed = (s) => shop.test(s) || keywords.some((k) => s === k)
    // A line may combine a merchant and a private name. Keep only recognizable tokens.
    if (
      labelOK(label) &&
      !/\d{3,}|金额|支付|付款|收款|到账|转账|红包|地址|订单|余额|时间|[¥$€]/.test(label)
    ) {
      const parts = label.split(/[\s,，:：|·()、]+/).filter(Boolean)
      for (const part of parts) {
        if (allowed(part) || (named && parts.length === 1 && !/^[\u4e00-\u9fff]{2,3}$/.test(part))) {
          hints.push(part)
          labels.push(part)
        }
      }
    }
    if (/\b[A-Z]{3}\s*\d/.test(line) && !currencyPattern.test(line)) unsafe = true
    currencyPattern.lastIndex = 0
    previous = line
  }
  const markers = all.match(/支付成功|付款成功|收款到账|交易成功/g) || []
  const multi = markers.length > 1 || /交易列表|账单列表|多笔交易/.test(all)
  // The job is always complete so that image recognition can still use it for
  // identity and cross-checks. A text-only run stops on any skip reason.
  const values = [...new Set(totals.length ? totals : loose)]
  let skip = ''
  if (/待支付|未付款|已取消|支付失败|交易失败|已退款|退款成功|还款|互转|赎回|申购|提现|排除/.test(status))
    skip = multi ? '含不可记交易，请打开单笔详情' : '交易未完成、已退款或属于资金调动'
  else if (
    !paid.test(status) &&
    !/订单完成|已完成|已收货|待发货|待收货|转账|红包|理财收益|工资|奖金|闲置出售/.test(status)
  )
    skip = '未发现可记的收支凭据'
  else if (!multi && values.length === 1 && values[0] === 0) skip = '实付为零'
  else if (unsafe || hints.length > 70 || !hints.length || (!values.length && !labels.length))
    skip = '无法安全提取，请打开单笔详情'
  const codes = {
    美元: 'USD',
    美金: 'USD',
    欧元: 'EUR',
    英镑: 'GBP',
    港币: 'HKD',
    港元: 'HKD',
    日元: 'JPY',
    日币: 'JPY',
    韩元: 'KRW',
    台币: 'TWD',
    新台币: 'TWD',
    澳元: 'AUD',
    加元: 'CAD',
    新币: 'SGD',
    泰铢: 'THB',
    $: 'USD',
    '€': 'EUR',
    '£': 'GBP',
    '₩': 'KRW',
    '¥': 'CNY',
    '￥': 'CNY',
    人民币: 'CNY',
    RMB: 'CNY',
  }
  const currenciesFound = [...new Set(currencies.map((s) => codes[s.toUpperCase()] || s.toUpperCase()))]
  // Select the same evidence for the model, local validation and duplicate detection.
  // Keep all labeled conflicts; do not flatten independent transactions on a list.
  const explicit = timeHints.filter(t => t.labeled)
  const selected = !multi && explicit.length ? explicit : timeHints
  for (const t of selected) hints[t.index] = '交易时间 ' + t.value
  const text = [source, ...hints.filter(Boolean), ...currenciesFound].join('\n')
  const offset = new Date(at).getTimezoneOffset()
  return {
    at,
    offset,
    text,
    source,
    labels,
    ids: [...new Set(ids)],
    fingerprint: hash(text.replace(/\s/g, '')),
    times: [...new Set(selected.map(t => t.value))],
    values,
    multi,
    currencies: currenciesFound,
    status: status.trim(),
    ...(skip ? { skip } : {}),
  }
}
// Image recognition: the model reads the screenshot. The phone's own OCR is only
// used to confirm what the model reports, so it keeps every number and time on the
// page instead of the narrow evidence that prepare() selects. Never persisted.
function observe(raw) {
  const screen = screenText(raw).slice(0, 6000)
  const numbers = new Set()
  const add = (s) => {
    const v = cents(s)
    if (v !== null) numbers.add(v)
  }
  for (const m of screen.matchAll(/(?<![\d.])\d{1,10}(?:\.\d{1,2})?(?![\d])/g)) add(m[0])
  // A decimal point read as a comma: 10,86
  for (const m of screen.matchAll(/(?<![\d.,])(\d{1,7})[,，](\d{2})(?![\d,])/g)) add(m[1] + '.' + m[2])
  const times = [...screen.matchAll(timePattern)].map((m) => m[0])
  return { screen, flat: screen.replace(/\s+/g, ''), numbers: [...numbers], times }
}
module.exports = { prepare, observe, types, cents, labelOK, paid }
