const { types, cents, paid, labelOK } = require('./ocr')
const hash = require('./hash')

function localTime(ms, offset) {
  return new Date(ms - offset * 60000).toISOString().slice(0, 19).replace('T', ' ')
}
function parseTime(input, job) {
  const m = input.match(
    /^(?:(?:(\d{4})[-年/.])?(\d{1,2})[-月/.](\d{1,2})日?\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/
  )
  if (!m) return null
  const now = localTime(job.at, job.offset)
  const [y, mo, d] = now.slice(0, 10).split('-')
  const parts = [m[1] || y, m[2] || mo, m[3] || d, m[4], m[5], m[6] || 0].map(Number)
  const [year, month, day, hour, min, sec] = parts
  const time = Date.UTC(year, month - 1, day, hour, min, sec) + job.offset * 60000
  const normalized = localTime(time, job.offset)
  if (
    normalized
      .split(/[- :]/)
      .map(Number)
      .some((v, i) => v !== parts[i])
  )
    return null
  return normalized
}
function validItem(item) {
  return (
    item &&
    ['type', 'currency', 'category', 'merchant', 'product', 'time'].every(
      (k) => typeof item[k] === 'string' && item[k].length < 100
    ) &&
    ['string', 'number'].includes(typeof item.amount) &&
    typeof item.needConfirm === 'boolean' &&
    Number.isFinite(item.confidence) &&
    item.confidence >= 0 &&
    item.confidence <= 1
  )
}
function decode(raw) {
  const value = JSON.parse(raw)
  if (!value || !Array.isArray(value.items)) throw Error('format')
  if (value.status === 'skip' && value.items.length === 0) return []
  if (
    value.status !== 'ok' ||
    !value.items.length ||
    value.items.length > 15 ||
    !value.items.every(validItem)
  )
    throw Error('format')
  return value.items
}
function preferences(config, learned, text) {
  const active = (r) => types.includes(r.type) && config[r.type].includes(r.category)
  return {
    rules: config.rules.filter((r) => active(r) && text.includes(r.keyword)),
    corrections: learned
      .filter((r) => active(r) && text.includes(r.merchant) && (!r.product || text.includes(r.product)))
      .slice(-6),
  }
}
// With an image, the model also receives the phone's full OCR text so that it can
// quote exact merchant and time strings. Without one, only the selected evidence.
function request(input, job, config, learned, image = null) {
  const { system, template } = input
  const defaults = Object.entries(config.preferences).filter(([, category]) =>
    config.expense.includes(category)
  )
  const seen = image && job.vision ? job.vision.screen : job.text
  const data = {
    time: localTime(job.at, job.offset),
    source: job.source,
    ocr: seen,
    ...(image ? { screenshot: '已附截图' } : {}),
    expense: config.expense,
    income: config.income,
    defaults,
    ...preferences(config, learned, seen),
  }
  const text = template.replace('{{INPUT}}', () => JSON.stringify(data))
  return {
    model: config.model,
    thinking: { type: 'disabled' },
    response_format: { type: 'json_object' },
    temperature: 0,
    max_tokens: 1800,
    messages: [
      { role: 'system', content: system },
      {
        role: 'user',
        content: image
          ? [
              { type: 'text', text },
              { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + image } },
            ]
          : text,
      },
    ],
  }
}
// The phone's OCR confirms what the model read from the image. Comparison ignores
// whitespace and the separators that OCR commonly varies.
function onScreen(job, value) {
  if (!job.vision || typeof value !== 'string' || !value.trim()) return false
  const norm = (s) => s.normalize('NFKC').replace(/[\s‐-―−]/g, '').replace(/[：]/g, ':')
  return norm(job.vision.flat).includes(norm(value))
}
function amountSeen(job, amount) {
  return job.vision ? job.vision.numbers.includes(amount) : job.values.includes(amount)
}
// A model-reported time counts as evidence only if the same minute is printed on the page.
function timeSeen(job, value) {
  const reported = value && parseTime(value, job)
  if (!reported) return null
  const pool = job.vision ? job.vision.times : job.times
  return pool.some((t) => parseTime(t, job)?.slice(0, 16) === reported.slice(0, 16)) ? reported : null
}
function candidate(item, job, config, learned) {
  const vision = !!job.vision
  const evidence = (v) =>
    labelOK(v) && (vision ? onScreen(job, v) : job.labels.some((label) => label.includes(v))) ? v : ''
  const issues = []
  const merchant = evidence(item.merchant),
    product = evidence(item.product)
  const type = types.includes(item.type) ? item.type : ''
  let category = type && config[type].includes(item.category) ? item.category : ''
  const amount = cents(item.amount)
  const status = job.status
  const personal = /转账|转入|转出/.test(status) && !/向商家付款|商家收款/.test(status)
  const income = /到账|收款成功|转入|收到|已领取|实收|理财收益|闲置出售/.test(status)
  const expense = /支付成功|付款成功|已付款|已支付|实付|实际支付|扣款|转出|发出|向商家付款/.test(status)
  if (!amount) issues.push('金额缺少原文依据')
  else if (!amountSeen(job, amount) && !(vision && config.trustImage))
    issues.push(vision ? '金额未在本机识别文字中找到' : '金额缺少原文依据')
  if (!vision && job.values.length > 1) issues.push('存在多个成交金额')
  // With an image the model judges the direction. Local words only veto a clear contradiction.
  const contradicts = income !== expense && (type === 'expense') !== expense
  if (!type || (vision ? contradicts : income === expense || (type === 'expense') !== expense))
    issues.push('核对收支方向')
  if (vision && /未完成|退款|资金调动|不可记|为零/.test(job.skip || ''))
    issues.push('本机文字提示' + job.skip.replace(/，.*/, ''))
  if (
    type === 'expense' &&
    !merchant &&
    !product &&
    !/红包|转账|电费|水费|话费|燃气费/.test(status.replace(/红包抵扣/g, ''))
  )
    issues.push('缺少商家或商品依据')
  if (!vision && !paid.test(status)) issues.push('核对是否成交')
  if (personal || category === '转账') issues.push('个人转账是否计入收支')
  if (/部分退款|退款中|理财本金不明/.test(status) || (category === '理财' && !/理财收益|利息/.test(status)))
    issues.push('核对退款或理财本金')
  if (
    /红包/.test(status.replace(/红包抵扣/g, '')) &&
    !personal &&
    category !== '红包' &&
    !/优惠/.test(status)
  )
    issues.push('核对红包分类')
  if (category === '退款') category = ''
  if (
    type === 'income' &&
    category &&
    !status.includes(category) &&
    !onScreen(job, category) &&
    !['转账', '红包', '其他'].includes(category)
  )
    issues.push('核对收入来源')
  if (category === '其他' && !merchant && !product) issues.push('确认归入其他')
  if (!category) issues.push('请选择有效分类')
  // Match rules and corrections against the same text the model saw.
  const hints = preferences(config, learned, vision ? job.vision.screen : job.text)
  const matched = [...hints.rules, ...hints.corrections]
  // With an image, amount, time and merchant are verified locally. If the user's own
  // rule or correction names this category, the model's hesitation adds nothing.
  const backed = vision && matched.length > 0 && matched.every((r) => r.category === category && r.type === type)
  if ((item.needConfirm || item.confidence < 0.8) && !backed) issues.push('模型不确定')
  // An explicitly identified income does not require a merchant or product.
  // Discard unsupported note fragments without discarding independently verified fields.
  const noteWasTrimmed = Boolean((item.merchant && !merchant) || (item.product && !product))
  const explicitIncome = type === 'income' && income && !expense && category && status.includes(category)
  if (noteWasTrimmed && !explicitIncome) issues.push('已去掉原文无依据的备注')
  if (matched.some((r) => r.category !== category || r.type !== type))
    issues.push('与个人偏好冲突')
  if (
    config.expense.includes(category) &&
    type === 'expense' &&
    Object.entries(config.preferences).some(
      ([words, cat]) =>
        config.expense.includes(cat) && cat !== category && words.split('、').some((w) => product.includes(w))
    )
  )
    issues.push('与商品分类偏好冲突')

  const currency = job.currencies.find((code) => code !== 'CNY') ||
    job.currencies[0] || (/^[A-Z]{3}$/.test(item.currency) ? item.currency : 'CNY')
  if (currency !== 'CNY' || job.currencies.length > 1 || item.currency !== currency)
    issues.push('核对币种，不自动换汇')
  if (amount > cents(config.threshold) && currency === 'CNY') issues.push('超过大额阈值')
  const reported = item.time && parseTime(item.time, job)
  const trigger = localTime(job.at, job.offset)
  let time
  if (vision) {
    // The model reads the time from the image; the page text must show the same minute.
    const seen = timeSeen(job, item.time)
    time = seen || (!item.time && job.times.length === 1 ? parseTime(job.times[0], job) : null)
    if ((item.time && !seen) || (time && time > trigger)) issues.push('核对交易时间')
  } else {
    time = job.times.length === 1 ? parseTime(job.times[0], job) : null
    if (
      (job.times.length && !time) ||
      (item.time && (!reported || !time || reported.slice(0, 16) !== time.slice(0, 16))) ||
      (time && time > trigger)
    )
      issues.push('核对交易时间')
  }
  const bill = {
    type,
    category,
    currency,
    amount: amount ? (amount / 100).toFixed(2) : '',
    time: time || (vision && reported) || trigger,
    note: [...new Set([merchant, product].filter(Boolean))].join(' '),
    merchant,
    product,
  }
  return { bill, issues, knownTime: !!time, noteWasTrimmed }
}
function validation(b, job, config) {
  if (!types.includes(b.type) || !config[b.type].includes(b.category) || b.category === '退款')
    return '请选择正确方向及分类'
  if (!cents(b.amount)) return '金额须为正数且最多两位小数'
  if (!/^[A-Z]{3}$/.test(b.currency)) return '请使用三位大写币种代码'
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)?$/.test(b.time) || !parseTime(b.time, job)) return '日期时间无效'
  if (
    b.note &&
    !labelOK(b.note) &&
    b.note !== [...new Set([b.merchant, b.product].filter(Boolean))].join(' ')
  )
    return '备注请勿包含敏感信息'
  return ''
}
function route(bill, config) {
  const duplicate =
    ['红包', '转账', '其他'].includes(bill.category) ||
    (config.expense.includes(bill.category) && config.income.includes(bill.category))
  return !duplicate && config.variableCategories ? 'variable' : bill.type + '|' + bill.category
}
function summary(b) {
  return [
    b.type === 'expense' ? '支出' : b.type === 'income' ? '收入' : '方向待定',
    b.currency,
    b.amount || '金额待定',
    b.category || '分类待定',
    b.note,
    b.time,
  ]
    .filter(Boolean)
    .join(' · ')
}
function same(record, job, now, config) {
  if (record.ids.length && job.ids.length) return job.ids.some((id) => record.ids.includes(id))
  return (
    record.fingerprint === job.fingerprint &&
    (record.state === 'unknown' || Math.abs(now - record.created) < config.exactSeconds * 1000)
  )
}
function similar(records, b, known, config) {
  if (!b.merchant || !known) return []
  const merchantHash = hash(b.merchant)
  return records.filter(
    (r) =>
      r.shop === merchantHash &&
      r.type === b.type &&
      r.currency === b.currency &&
      r.amount === cents(b.amount) &&
      r.time &&
      Math.abs(Date.parse(r.time.replace(' ', 'T') + 'Z') - Date.parse(b.time.replace(' ', 'T') + 'Z')) <=
        config.similarMinutes * 60000
  )
}
module.exports = {
  localTime,
  parseTime,
  decode,
  request,
  amountSeen,
  timeSeen,
  candidate,
  validation,
  route,
  summary,
  same,
  similar,
}
