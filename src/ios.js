const { initial, expire, run } = require('./engine')
const { validation, summary } = require('./decision')
const { types } = require('./ocr')
const KEY = 'apple-auto.deepseek.v1'
const BUILD = 'P9-08'
// The shortcut saves the resized screenshot here, in the Scriptable documents folder.
const IMAGE = 'AutoBook-scan.jpg'
const IMAGE_MAX_AGE = 120000
const IMAGE_MAX_BYTES = 6 * 1024 * 1024
const names = { expense: '支出', income: '收入' }
async function menu(title, labels, message = '') {
  const a = new Alert()
  a.title = title
  a.message = message
  labels.forEach((l) => a.addAction(l))
  a.addCancelAction('取消')
  return labels.length > 3 ? await a.presentSheet() : await a.presentAlert()
}
async function info(title, message = '') {
  const a = new Alert()
  a.title = title
  a.message = message
  a.addAction('好')
  await a.presentAlert()
}
async function fields(title, labels, values = [], secure = false) {
  const a = new Alert()
  a.title = title
  labels.forEach((l, i) => {
    if (secure) a.addSecureTextField(l, '')
    else a.addTextField(l, values[i] || '')
  })
  a.addAction('确定')
  a.addCancelAction('取消')
  if ((await a.presentAlert()) < 0) return null
  return labels.map((_, i) => a.textFieldValue(i).trim())
}
async function chooseCategory(cfg, type) {
  const labels = cfg[type].filter((c) => c !== '退款')
  if (!labels.length) return undefined
  return labels[await menu('选择' + names[type] + '分类', labels)]
}
async function review(bill, issues, config, job) {
  for (;;) {
    const error = validation(bill, job, config)
    const opts = ['收支与分类', '金额与币种', '日期与备注']
    if (!error) opts.push('确认这笔交易')
    const click = await menu(
      '请核对账单',
      opts,
      [summary(bill), issues.join('；'), error].filter(Boolean).join('\n')
    )
    if (click < 0) return null
    if (click === 3) return bill
    if (click === 0) {
      const type = types[await menu('收支方向', ['支出', '收入'])]
      if (type) {
        const category = await chooseCategory(config, type)
        if (category) Object.assign(bill, { type, category })
      }
    }
    if (click === 1) {
      const values = await fields('金额与币种', ['实付或实收', '币种代码'], [bill.amount, bill.currency])
      if (values) [bill.amount, bill.currency] = values
    }
    if (click === 2) {
      const values = await fields('日期与备注', ['YYYY-MM-DD HH:mm:ss', '备注'], [bill.time, bill.note])
      if (values) [bill.time, bill.note] = values
    }
  }
}
// Only synchronous reads and commits are locked. FileManager.copy must fail on an existing destination.
function storage(assets) {
  const fm = FileManager.local()
  const dir = fm.joinPath(fm.libraryDirectory(), 'AutoBook-v1')
  if (!fm.fileExists(dir)) fm.createDirectory(dir, true)
  const path = (name) => fm.joinPath(dir, name)
  const file = path('state.json'),
    lock = path('commit.lock'),
    seed = path('lock-source')
  if (!fm.fileExists(seed)) fm.writeString(seed, 'AutoBook')
  function change(fn) {
    fm.copy(seed, lock)
    try {
      fm.writeString(lock, 'AutoBook')
      const before = fm.fileExists(file) ? fm.readString(file) : null
      if (before === null && fm.fileExists(file)) throw Error('read')
      const state = expire(before === null ? initial(assets) : JSON.parse(before), Date.now())
      const value = fn(state)
      const data = JSON.stringify(state)
      if (data !== before) {
        fm.writeString(file, data)
        if (fm.readString(file) !== data) throw Error('commit')
      }
      return value
    } finally {
      fm.remove(lock)
    }
  }
  return {
    change,
    read: () => change((s) => s),
    recover: () => {
      if (fm.fileExists(lock) && Date.now() - fm.modificationDate(lock).getTime() > 120000) fm.remove(lock)
    },
  }
}
// Separate from state.json so an interrupted scan can be inspected without a ledger lock.
// Only internal stage labels and the time are kept. Nothing here is needed to authorize a write.
function scanTrace() {
  const fm = FileManager.local()
  const file = fm.joinPath(fm.libraryDirectory(), 'AutoBook-last-scan.json')
  let last = '初始化'
  const stage = (name) => {
    last = name
    try {
      fm.writeString(file, JSON.stringify({ at: Date.now(), stage: name }))
    } catch (_) {
      // A diagnostic write must never interrupt the actual workflow.
    }
  }
  const read = () => {
    if (!fm.fileExists(file)) return '没有扫描记录'
    const entry = JSON.parse(fm.readString(file))
    if (Date.now() - entry.at >= 7 * 86400000) {
      fm.remove(file)
      return '扫描记录已过期'
    }
    return new Date(entry.at).toLocaleString() + ' · ' + entry.stage
  }
  return { stage, read, last: () => last }
}
// Read once and always delete, fresh or not. An old file from an earlier, failed run
// must never be attributed to the current transaction.
async function takeImage(stage = () => {}) {
  const managers = []
  try {
    managers.push(FileManager.iCloud())
  } catch (_) {
    /* iCloud Drive is off for Scriptable. */
  }
  managers.push(FileManager.local())
  let found = null
  for (const fm of managers) {
    let path
    try {
      path = fm.joinPath(fm.documentsDirectory(), IMAGE)
      if (!fm.fileExists(path)) continue
    } catch (_) {
      continue
    }
    try {
      if (fm.isFileStoredIniCloud?.(path) && !fm.isFileDownloaded(path)) await fm.downloadFileFromiCloud(path)
      const age = Date.now() - fm.modificationDate(path).getTime()
      if (found === null && age >= -5000 && age < IMAGE_MAX_AGE) {
        const data = fm.read(path)
        const base64 = data && data.toBase64String()
        if (base64 && base64.length < (IMAGE_MAX_BYTES * 4) / 3) found = base64
      }
    } catch (_) {
      /* An unreadable image falls back to text recognition. */
    } finally {
      try {
        fm.remove(path)
      } catch (_) {
        /* Removal is retried on the next scan. */
      }
    }
  }
  stage(found ? '已读取截图' : '未使用截图')
  return found
}
async function model(body, stage = () => {}) {
  if (!Keychain.contains(KEY)) throw Error('key')
  const request = new Request('https://api.deepseek.com/chat/completions')
  request.method = 'POST'
  request.headers = { Authorization: 'Bearer ' + Keychain.get(KEY), 'Content-Type': 'application/json' }
  const withImage = Array.isArray(body.messages?.[1]?.content)
  request.timeoutInterval = withImage ? 25 : 12
  request.onRedirect = () => null
  request.body = JSON.stringify(body)
  stage('等待 DeepSeek 响应')
  const text = await request.loadString()
  const status = request.response.statusCode
  stage('收到 HTTP ' + status)
  if (status !== 200) throw Object.assign(Error('api'), { status })
  const choice = JSON.parse(text).choices[0]
  if (choice.finish_reason !== 'stop') throw Error('incomplete')
  return choice.message.content
}
function environment(assets) {
  return {
    ...storage(assets),
    assets,
    now: () => Date.now(),
    id: () => UUID.string(),
    hasKey: () => Keychain.contains(KEY),
    model,
    takeImage,
    review,
    confirm: async (message, label = '确认') => (await menu('再次核对', [label], message)) === 0,
    pick: (labels) => menu('请选择一笔交易', labels),
  }
}
async function main(assets) {
  let out, trace
  try {
    const input = args.shortcutParameter
    if (input?.action === 'diagnose') {
      out = { action: 'diagnose', message: BUILD + ' · ' + scanTrace().read() }
    } else {
      if (['scan', 'scanBackground', 'review'].includes(input?.action)) {
        trace = scanTrace()
        trace.stage('初始化本机存储')
      }
      const env = environment(assets)
      if (trace) {
        env.stage = trace.stage
        env.model = (body) => model(body, trace.stage)
        env.takeImage = () => takeImage(trace.stage)
      }
      out = await run(env, input)
    }
  } catch (_) {
    const phase = trace ? BUILD + ' · ' + trace.last() + ' · ' : ''
    if (trace) trace.stage('中断于' + trace.last())
    out = {
      action: 'stop',
      message: phase + '流程中断。若已提交，请先核对 Cookie 和设置中的待核对记录。',
    }
  }
  const { action, message, reminder } = out
  const body = [action === 'submit' ? '' : message, reminder].filter(Boolean).join('\n')
  // Shortcuts displays previews via Show Result. No modal alert in the script action.
  if (body && !['ignored', 'preview', 'diagnose', 'review'].includes(action)) {
    try {
      const n = new Notification()
      n.title = '自动记账'
      n.body = body
      await n.schedule()
    } catch (_) {
      /* The shortcut still receives the decision if notifications are denied. */
    }
  }
  if (trace && !trace.last().startsWith('中断于')) trace.stage('返回快捷指令 · ' + action)
  const output = action === 'submit' ? out : { action, message: body }
  if (action === 'review') output.reviewId = out.reviewId
  if (action === 'preview') {
    output.build = BUILD
    output.mode = out.mode || '未识别'
    Object.assign(output, out.fields)
  }
  Script.setShortcutOutput(output)
  Script.complete()
}
module.exports = { KEY, menu, fields, info, names, chooseCategory, environment, main }
