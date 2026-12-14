const hash = require('./hash')
const { prepare, observe, cents } = require('./ocr')
const {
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
  parseTime,
} = require('./decision')
const DAY = 86400000
const REVIEW_TTL = 5 * 60000
function initial(assets) {
  return {
    version: 1,
    config: JSON.parse(JSON.stringify({ ...assets.settings, ...assets.categories })),
    learned: [],
    records: [],
    pending: [],
    errors: [],
  }
}
function expire(state, now) {
  if (state.version !== 1) throw Error('version')
  state.pending = state.pending.filter((j) => now - j.at < 7 * DAY)
  state.errors = state.errors.filter((e) => now - e.at < 7 * DAY)
  state.records = state.records.filter((r) => now - r.created < 90 * DAY)
  if (state.reviews) {
    state.reviews = state.reviews.filter((r) => now >= r.created && now - r.created < REVIEW_TTL)
    if (!state.reviews.length) delete state.reviews
  }
  return state
}
const result = (action, message) => ({ action, message })
const stop = (message) => result('stop', message)
const pendingID = (j) => hash(j.ids.length ? j.ids.join('|') : j.fingerprint)
function cookieFields(bill, job) {
  const { type, category, amount, currency, time, note } = bill
  const wallTime = Date.parse(time.replace(' ', 'T') + 'Z')
  return {
    type, category, amount, currency, time, note,
    amountValue: cents(amount) / 100,
    dateEpochSeconds: wallTime / 1000 + job.offset * 60,
  }
}
function removePending(state, id) {
  state.pending = state.pending.filter((p) => p.id !== id)
}
function learn(state, r) {
  if (!r.correction) return
  const c = r.correction
  if (state.config[c.type].includes(c.category)) {
    state.learned = state.learned.filter(
      (old) => old.merchant !== c.merchant || old.product !== c.product || old.type !== c.type
    )
    state.learned.push(c)
  }
  delete r.correction
}
function receipt(state, id, outcome) {
  const r = state.records.find((r) => r.id === id)
  if (!r || r.state !== 'unknown') return result('ignored', '回执已处理或不存在')
  if (outcome === 'failed') {
    state.records = state.records.filter((rec) => rec !== r)
    return stop('确认未创建，可重新触发')
  }
  if (outcome !== 'success') return result('unknown', '已提交，请到 Cookie 核对后在设置中登记')
  r.state = 'saved'
  learn(state, r)
  const message = '记账成功 · ' + r.caption
  delete r.caption
  return result('saved', message)
}
function exact(state, job, now) {
  const r = state.records.find((r) => same(r, job, now, state.config))
  if (!r) return null
  return r.state === 'saved'
    ? result('duplicate', '已记过这笔交易')
    : result('unknown', '上次提交结果未知，请先核对 Cookie')
}
// The retry drops the image: a smaller text request is more likely to finish in time.
async function recognize(env, s, job, image) {
  env.stage?.(image ? '准备图文请求' : '准备脱敏请求')
  for (let i = 0; i < 2; i++) {
    let code = '网络异常'
    try {
      const withImage = i === 0 && image
      env.stage?.(i === 0 ? (withImage ? '开始图文识别' : '开始识别') : '重试识别')
      const response = await env.model(request(env.assets, job, s.config, s.learned, withImage || null))
      code = '响应格式错误'
      env.stage?.('解析候选账单')
      const items = decode(response)
      // Shown on previews so that the installer can tell whether the image was used.
      job.mode = withImage ? '截图+文字' : '仅文字'
      return items
    } catch (error) {
      if (Number.isInteger(error.status)) code = 'HTTP ' + error.status
      env.change((state) => state.errors.push({ at: env.now(), stage: i === 0 && image ? '图文识别' : '识别', code }))
    }
  }
  return null
}
async function probe(env) {
  if (!env.hasKey()) return stop('请先设置 API Key')
  const job = prepare('支付成功\n测试商店\n实付 1.00 元', env.now())
  try {
    const s = env.read()
    const body = request(env.assets, job, { ...s.config, rules: [] }, [])
    const items = decode(await env.model(body))
    return items.length ? result('probe', '连接正常，已收到候选账单') : stop('已连接，测试账单被跳过')
  } catch (e) {
    return stop('连接或响应异常' + (Number.isInteger(e.status) ? ' HTTP ' + e.status : ''))
  }
}
function rememberPending(env, job) {
  // The page text and the image are never stored. A retry runs on the redacted evidence.
  const { vision, ...stored } = job
  job = stored
  return env.change((state) => {
    if (env.now() - job.at >= 7 * DAY) return stop('待处理记录已过期')
    const existing = exact(state, job, env.now())
    if (existing) return existing
    const id = pendingID(job)
    if (!state.pending.some((p) => p.id === id))
      state.pending.push({ ...job, id, reason: state.errors.at(-1)?.code || '识别失败' })
    const reason = state.errors.at(-1)?.code || '识别失败'
    return result('pending', '两次识别失败（' + reason + '），已存入本机待处理列表')
  })
}
// Keep only validated candidate fields and identity data on the phone. Shortcuts
// passes an opaque, single-use reference to the foreground action.
function deferReview(env, config, job, options) {
  env.stage?.('准备前台复核')
  return env.change((state) => {
    if (JSON.stringify(config) !== JSON.stringify(state.config)) return stop('设置已改变，请重新识别')
    const { at, offset, ids, fingerprint } = job
    const reviewId = env.id()
    if (!state.reviews) state.reviews = []
    state.reviews.push({
      reviewId,
      created: env.now(),
      configHash: hash(JSON.stringify(config)),
      job: { at, offset, ids, fingerprint },
      options,
    })
    return { action: 'review', reviewId, message: '请在快捷指令中打开 AutoBook 复核这笔交易' }
  })
}
async function resumeReview(env, reviewId) {
  env.stage?.('读取待复核账单')
  const entry = env.change((state) => {
    const index = state.reviews?.findIndex((r) => r.reviewId === reviewId) ?? -1
    if (index < 0) return null
    return state.reviews.splice(index, 1)[0]
  })
  if (!entry) return stop('复核已过期或已处理，请先核对账本')
  const s = env.read()
  if (s.config.mode !== 'live' || entry.configHash !== hash(JSON.stringify(s.config)))
    return stop('设置已改变，请重新识别')
  if (entry.options.length === 1) {
    const existing = exact(s, entry.job, env.now())
    if (existing) return existing
  }
  return finishJob(env, s, entry.job, entry.options, { resumed: true })
}
async function processJob(env, job, { retryID, background, image } = {}) {
  env.stage?.('检查配置与重复交易')
  const s = env.read(),
    config = s.config
  if (!env.hasKey()) return stop('请在 AutoBookSettings 设置 API Key')
  // Text-only runs keep the local pre-check. Only an image may override it.
  if (job.skip && !job.vision) {
    if (retryID) env.change((state) => removePending(state, retryID))
    return stop(job.skip)
  }
  if (!job.multi) {
    const existing = exact(s, job, env.now())
    if (existing) {
      if (retryID && existing.action === 'duplicate') env.change((state) => removePending(state, retryID))
      return existing
    }
    if (!retryID && s.pending.some((p) => p.id === pendingID(job)))
      return result('pending', '该笔已在待处理列表，请使用补记快捷指令')
  }
  const items = await recognize(env, s, job, image)
  if (items === null) return rememberPending(env, job)
  if (!items.length) {
    if (retryID) env.change((state) => removePending(state, retryID))
    return stop('未识别到可记交易')
  }
  if (job.multi && items.length === 1) return stop('无法分开多笔交易，请打开单笔详情')
  env.stage?.('校验交易证据')
  const options = items.map((item) => ({
    ...candidate(item, job, config, s.learned),
    refund: item.category === '退款',
  }))
  const multiple = items.length > 1
  if (multiple) {
    // Do not associate all the order IDs on a list with its chosen row.
    for (let i = 0; i < items.length; i++) {
      const o = options[i],
        time = items[i].time
      if (!o.bill.merchant || !o.bill.amount || !amountSeen(job, cents(o.bill.amount)))
        return stop('无法安全区分，请打开单笔详情')
      const seen = job.vision ? timeSeen(job, time) : time && job.times.includes(time) && parseTime(time, job)
      if (seen) {
        o.bill.time = seen
        o.knownTime = true
      } else if (job.times.length || (job.vision && time)) return stop('无法分别核对时间，请打开单笔详情')
    }
    if (new Set(options.map((o) => summary(o.bill))).size !== items.length)
      return stop('存在无法区分的交易，请打开单笔详情')
  }
  if (multiple && config.mode !== 'live') {
    return result('preview', '调试预览，未写入。请打开单笔详情。\n' +
      options.map((o, i) => (i + 1) + '. ' + summary(o.bill)).join('\n'))
  }
  return finishJob(env, s, job, options, { retryID, background })
}
async function finishJob(env, s, job, options, { retryID, background, resumed }) {
  const config = s.config
  const multiple = options.length > 1
  if (multiple && background) return deferReview(env, config, job, options)
  if (multiple) env.stage?.('选择单笔交易')
  const choice = multiple ? await env.pick(options.map((o) => summary(o.bill))) : 0
  if (!options[choice]) return stop('已取消选择')
  const { bill: original, issues, knownTime, noteWasTrimmed } = options[choice]
  if (multiple) {
    // Do not include a synthetic trigger time in a row's identity.
    const row = [original.type, original.currency, original.amount, original.merchant, knownTime ? original.time : '']
    job = { ...job, ids: [], fingerprint: hash(job.fingerprint + '|' + JSON.stringify(row)) }
    issues.push('核对所选交易')
    const existing = exact(s, job, env.now())
    if (existing) return existing
  }
  if (original.category === '退款' || options[choice].refund) return stop('退款不自动入账')
  let bill = { ...original }
  const near = similar(s.records, bill, knownTime, config)
  if (background && config.mode === 'live' && (issues.length || near.length))
    return deferReview(env, config, job, options)
  const checked = new Set(near.map((r) => r.id))
  if (near.length) issues.push('疑似重复，上次时间 ' + near[0].time + '，请核对后决定')
  const preview = config.mode !== 'live'
  if (preview) {
    return {
      ...result(
        'preview',
        '调试预览，未写入\n' +
          summary(bill) +
          '\n' +
          (issues.join('；') || (noteWasTrimmed ? '校验通过（已忽略无法核实的备注）' : '校验通过')) +
          '\n分支 ' +
          route(bill, config) +
          (job.mode ? '\n识别 ' + job.mode : '')
      ),
      ...(issues.length === 0 ? { fields: cookieFields(bill, job) } : {}),
      ...(job.mode ? { mode: job.mode } : {}),
    }
  }
  // A foreground handoff always requires explicit approval, even if a
  // previously similar record has since been cleared.
  if (issues.length || resumed) {
    env.stage?.('等待人工确认')
    const edits = await env.review({ ...bill }, issues, config, job)
    if (!edits) return stop('已取消记账')
    for (const key of ['type', 'category', 'currency', 'amount', 'time', 'note']) {
      if (typeof edits[key] === 'string') bill[key] = edits[key].trim()
    }
  }
  const invalid = validation(bill, job, config)
  if (invalid) return stop(invalid + '，未入账')
  bill.amount = (cents(bill.amount) / 100).toFixed(2)
  bill.time = parseTime(bill.time, job)
  const reliableTime = knownTime || bill.time !== original.time
  if (bill.currency !== 'CNY') return stop('外币未配置可靠映射，请在 Cookie 手动记录 ' + summary(bill))
  const nearAfter = similar(s.records, bill, reliableTime, config).find((r) => !checked.has(r.id))
  if (nearAfter) {
    if (!(await env.confirm('修改后疑似重复，上次时间 ' + nearAfter.time + '。仍要新增？', '确认新增')))
      return stop('已取消记账')
    checked.add(nearAfter.id)
  }
  // Nothing awaits inside this transaction. A durable unknown record must precede any permit.
  env.stage?.('登记提交')
  return env.change((state) => {
    if (JSON.stringify(config) !== JSON.stringify(state.config)) return stop('设置已改变，请重新识别')
    if (retryID && !state.pending.some((p) => p.id === retryID)) return stop('待处理记录已失效')
    const now = env.now()
    const existing = exact(state, job, now)
    if (existing) return existing
    if (similar(state.records, bill, reliableTime, config).some((r) => !checked.has(r.id)))
      return stop('刚刚提交过相似交易，请先核对')
    const id = env.id()
    const caption = summary(bill)
    const rec = {
      id,
      state: 'unknown',
      created: now,
      fingerprint: job.fingerprint,
      ids: job.ids,
      amount: cents(bill.amount),
      type: bill.type,
      currency: bill.currency,
      shop: bill.merchant ? hash(bill.merchant) : '',
      time: reliableTime ? bill.time : '',
      caption,
    }
    if (bill.merchant && bill.category !== original.category) {
      rec.correction = {
        type: bill.type,
        merchant: bill.merchant,
        product: bill.product,
        category: bill.category,
      }
    }
    state.records.push(rec)
    if (retryID) removePending(state, retryID)
    return {
      action: 'submit',
      id,
      route: route(bill, config),
      ...cookieFields(bill, job),
      message: caption,
    }
  })
}
async function run(env, input) {
  if (!input || typeof input !== 'object') return stop('需要快捷指令词典输入')
  if (input.action === 'receipt') return env.change((s) => receipt(s, input.id, input.outcome))
  if (input.action === 'review') return resumeReview(env, input.reviewId)
  if (input.action === 'retry') {
    const pending = env.read().pending
    if (!pending.length) return stop('没有待处理账单')
    const i = await env.pick(
      pending.map(
        (p) =>
          new Date(p.at).toLocaleString() + ' · ' + p.source + ' · ' + p.values.map((v) => v / 100).join('/')
      )
    )
    if (!pending[i]) return stop('已取消补记')
    return processJob(env, pending[i], { retryID: pending[i].id })
  }
  const background = input.action === 'scanBackground'
  if (input.action !== 'scan' && !background) return stop('未知快捷指令操作')
  env.stage?.('读取本机配置')
  // Always take the saved screenshot, so that a stale one is never reused by a later scan.
  const shot = env.takeImage ? await env.takeImage() : null
  const s = env.read()
  const keywords = [
    ...s.config.rules.map((r) => r.keyword),
    ...Object.keys(s.config.preferences).flatMap((k) => k.split('、')),
  ]
  env.stage?.('本地提取与脱敏')
  const prepared = prepare(input.text, env.now(), keywords)
  const image = shot && s.config.vision !== false && !prepared.hard ? shot : null
  const job = image ? { ...prepared, vision: observe(input.text) } : prepared
  const out = job.skip && !image ? stop(job.skip) : await processJob(env, job, { background, image })
  const count = s.records.filter((r) => r.state === 'unknown').length
  if (s.pending.length || count) out.reminder = '待处理 ' + s.pending.length + ' 笔，待核对 ' + count + ' 笔'
  return out
}
module.exports = { initial, expire, run, probe, receipt, removePending }
