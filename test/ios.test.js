const test = require('node:test')
const assert = require('node:assert/strict')
const { text, response, paid } = require('./harness')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

// Run the exact generated source, with isolated Scriptable host APIs and no network.
function phone() {
  const disk = new Map(),
    secrets = new Map(),
    notices = [],
    messages = [],
    requests = []
  let count = 0
  const mtimes = new Map()
  const fm = {
    libraryDirectory: () => '/local',
    joinPath: (p, n) => p + '/' + n,
    fileExists: (k) => disk.has(k),
    createDirectory: (k) => disk.set(k, true),
    copy: (from, to) => {
      if (disk.has(to)) throw Error('locked')
      disk.set(to, disk.get(from))
    },
    readString: (k) => disk.get(k),
    writeString: (k, v) => disk.set(k, v),
    remove: (k) => disk.delete(k),
    documentsDirectory: () => '/docs',
    modificationDate: (k) => mtimes.get(k) || new Date(),
    read: (k) => ({ toBase64String: () => Buffer.from(disk.get(k)).toString('base64') }),
  }
  const state = { disk, secrets, notices, messages, requests, fm, mtimes, status: 200, reply: response({}) }
  async function execute(script, input, steps) {
    let output,
      completed = 0
    const api = {
      Notification: class {
        async schedule() {
          notices.push(this.body)
        }
      },
      UUID: { string: () => String(++count) },
      args: { shortcutParameter: input },
      Keychain: {
        get: (k) => secrets.get(k),
        contains: (k) => secrets.has(k),
        set: (k, v) => secrets.set(k, v),
        remove: (k) => secrets.delete(k),
      },
      Script: {
        setShortcutOutput: (x) => {
          output = x
        },
        complete: () => completed++,
      },
      FileManager: { local: () => fm },
      Request: class {
        constructor(url) {
          this.url = url
        }
        async loadString() {
          requests.push(this)
          if (state.onRequest) await state.onRequest()
          this.response = { statusCode: state.status }
          return JSON.stringify({ choices: [{ message: { content: state.reply }, finish_reason: 'stop' }] })
        }
      },
      Alert: class {
        actions = []
        addAction(label) {
          this.actions.push(label)
        }
        addCancelAction() {}
        addTextField() {}
        addSecureTextField() {
          this.secure = true
        }
        textFieldValue(i) {
          return this.entry[i]
        }
        presentAlert() {
          messages.push([this.title, this.message, this.actions])
          const answer = steps.shift() ?? -1
          if (Array.isArray(answer)) {
            this.entry = answer
            return 0
          }
          return answer
        }
        presentSheet() {
          return this.presentAlert()
        }
      },
    }
    await new AsyncFunction(...Object.keys(api), text('scriptable/' + script + '.js'))(...Object.values(api))
    assert.equal(completed, 1)
    assert.deepEqual(steps, [])
    return output
  }
  state.settings = (...steps) => execute('AutoBookSettings', null, steps)
  state.main = (input, ...steps) => execute('AutoBook', input, steps)
  state.scan = (...steps) => state.main({ action: 'scan', text: paid }, ...steps)
  state.live = () => state.settings(1, 0, ['sk-fake-only'], 7, 0, -1)
  return state
}
test('安装包：无输入和诊断词典均返回可辨别的结果，不调用 API', async () => {
  const p = phone()
  await p.settings(1, 0, ['sk-fake-only'], -1)
  for (const input of [null, undefined, '']) {
    assert.deepEqual(await p.main(input), { action: 'stop', message: '需要快捷指令词典输入' })
  }
  assert.deepEqual(await p.main({ action: 'probe' }), { action: 'stop', message: '未知快捷指令操作' })
  assert.equal(p.requests.length, 0)
})
test('D01：真机备忘录 OCR 中的页眉日期与末尾 00 不进入模型请求', async () => {
  const p = phone()
  await p.settings(1, 0, ['sk-fake-only'], -1)
  const input = [
    '20:45', ':.... 5G 100', '2026年12月13日 20:43', '支付宝', '支付成功', '-26.80',
    '星巴克咖啡', '商品：冰美式咖啡', '原价 ¥ 32.00', '优惠 ¥5.20', '支付时间 2026-12-12 14:35:20', '00',
  ]
  p.reply = response({
    amount: '26.80', merchant: '星巴克咖啡', product: '冰美式咖啡', time: '2026-12-12 14:35:20',
  })
  const result = await p.main({ action: 'scan', text: input.join('\n') })
  assert.equal(result.action, 'preview')
  assert.equal(result.build, 'P9-08')
  assert.match(result.message, /26\.80 · 餐饮 · 星巴克咖啡 冰美式咖啡 · 2026-12-12 14:35:20\n校验通过/)
  const request = JSON.parse(p.requests[0].body)
  const ocr = JSON.parse(request.messages[1].content.split('\n').at(-1)).ocr
  assert.doesNotMatch(ocr, /20:43|20:45|5G|100|^00$|32\.00|5\.20/m)
  assert.match(ocr, /交易时间 2026-12-12 14:35:20/)
})
test('D02：同一份多行模拟付款文本，仅 scan 进入识别和预览', async () => {
  const p = phone()
  await p.settings(1, 0, ['sk-fake-only'], -1)
  const sample = '微信支付\n支付成功\n瑞幸咖啡\n-18.90\n原价 ¥32.00\n优惠 ¥13.10\n支付方式 招商银行信用卡(1234)\n支付时间 2026-12-11 08:32:15'
  const input = (action) => JSON.parse(JSON.stringify({ action, text: sample }))
  assert.deepEqual(await p.main(input('probe')), { action: 'stop', message: '未知快捷指令操作' })
  assert.equal(p.requests.length, 0)
  const before = p.messages.length
  const preview = await p.main(input('scan'))
  assert.equal(preview.action, 'preview')
  assert.equal(preview.build, 'P9-08')
  assert.equal(p.messages.length, before)
  assert.match(preview.message, /18\.90.*餐饮.*瑞幸咖啡.*2026-12-11 08:32:15/)
  assert.equal(p.requests.length, 1)
})
test('D02：在途与结束阶段可独立读取，不重跑识别，不保存原文或密钥', async () => {
  const p = phone()
  const diagnose = () => p.main({ action: 'diagnose' })
  assert.match((await diagnose()).message, /没有扫描记录/)
  await p.settings(1, 0, ['sk-fake-only'], -1)
  let inFlight
  p.onRequest = async () => { inFlight = await diagnose() }
  await p.scan()
  assert.match(inFlight.message, /等待 DeepSeek 响应/)
  const result = await diagnose()
  assert.match(result.message, /P9-08.*返回快捷指令 · preview/)
  assert.equal(p.requests.length, 1)
  assert.equal(p.notices.length, 0)
  const path = '/local/AutoBook-last-scan.json'
  assert.doesNotMatch(p.disk.get(path), /瑞幸|18\.90|sk-fake/)
  p.disk.set(path, JSON.stringify({ at: 0, stage: '旧记录' }))
  assert.match((await diagnose()).message, /过期/)
  assert.equal(p.disk.has(path), false)
})
test('D02：预览多笔时不弹出选择框，不返回写入许可', async () => {
  const p = phone()
  await p.settings(1, 0, ['sk-fake-only'], -1)
  const before = p.messages.length
  p.reply = response({}, { amount: '22', merchant: '星巴克' })
  const result = await p.main({ action: 'scan', text: paid + '\n支付成功\n星巴克\n¥22' })
  assert.equal(result.action, 'preview')
  assert.match(result.message, /星巴克/)
  assert.equal(result.id, undefined)
  assert.equal(result.category, undefined)
  assert.equal(p.messages.length, before)
})
test('D03/D06：预览与正式提交的 Cookie 参数一致，预览没有提交许可', async () => {
  for (const [type, category, page] of [
    ['expense', '餐饮', paid],
    ['income', '工资', '工资到账 ¥18.90'],
    ['expense', 'App 订阅', '支付成功\nDeepSeek\n实付 ¥18.90'],
    ['expense', '红包', '发出红包 支付成功 ¥18.90'],
    ['income', '红包', '收到红包 已到账 ¥18.90'],
  ]) {
    const p = phone()
    await p.settings(1, 0, ['sk-fake-only'], -1)
    const merchant = category === '餐饮' ? '瑞幸咖啡' : category === 'App 订阅' ? 'DeepSeek' : ''
    const time = '2026-12-11 08:32:15'
    p.reply = response({ type, category, merchant, time })
    const input = { action: 'scan', text: page + '\n交易时间 ' + time }
    const dateEpochSeconds = Date.parse('2026-12-11T08:32:15') / 1000
    const expected = { type, category, amount: '18.90', amountValue: 18.9, currency: 'CNY', time, dateEpochSeconds, note: merchant }
    const preview = await p.main(input)
    assert.deepEqual(preview, { action: 'preview', build: 'P9-08', mode: '仅文字', message: preview.message, ...expected })
    assert.equal(JSON.parse(p.disk.get('/local/AutoBook-v1/state.json')).records.length, 0)
    await p.settings(7, 0, -1)
    const live = await p.main(input)
    assert.equal(live.action, 'submit')
    assert.ok(live.id)
    for (const key of Object.keys(expected)) assert.equal(live[key], preview[key])
  }
})
const salaryPage = {
  action: 'scan',
  text: '支付宝\n工资到账\n+268.00元\n到账时间 2026-12-12 10:15:20',
}
const salaryItem = {
  type: 'income', category: '工资', amount: '268.00', time: '2026-12-12 10:15:20',
  merchant: '支付宝', product: '工资到账',
}
test('D03：工资到账即使清理了无依据的备注，也能预览和查询收入分类', async () => {
  const p = phone()
  await p.settings(1, 0, ['sk-fake-only'], -1)
  p.reply = response(salaryItem)
  const preview = await p.main(salaryPage)
  assert.equal(preview.action, 'preview')
  assert.equal(preview.type, 'income')
  assert.equal(preview.category, '工资')
  assert.equal(preview.amount, '268.00')
  assert.equal(preview.amountValue, 268)
  assert.equal(preview.time, salaryItem.time)
  assert.equal(preview.note, '')
  assert.equal(preview.id, undefined)
  assert.equal(preview.route, undefined)
  assert.match(preview.message, /校验通过/)
  assert.doesNotMatch(preview.message, /支付宝|工资到账/)
  assert.equal(JSON.parse(p.disk.get('/local/AutoBook-v1/state.json')).records.length, 0)
  await p.settings(7, 0, -1)
  const live = await p.main(salaryPage)
  assert.equal(live.action, 'submit')
  assert.equal(live.type, 'income')
  assert.equal(live.note, '')
})
const backgroundScan = { action: 'scanBackground', text: paid }
const stateFile = '/local/AutoBook-v1/state.json'
test('后台识别：普通交易直接提交，预览、跳过和重复均不弹出复核菜单', async () => {
  const p = phone()
  await p.settings(1, 0, ['sk-fake-only'], -1)
  p.reply = response({ needConfirm: true })
  const preview = await p.main(backgroundScan)
  assert.equal(preview.action, 'preview')
  assert.equal(preview.reviewId, undefined)
  assert.equal(JSON.parse(p.disk.get(stateFile)).reviews, undefined)
  await p.settings(7, 0, -1)
  const before = p.messages.length
  p.reply = response({})
  const bill = await p.main(backgroundScan)
  assert.equal(bill.action, 'submit')
  assert.equal(bill.amountValue, 18.9)
  assert.equal((await p.main(backgroundScan)).action, 'unknown')
  assert.equal((await p.main({ ...backgroundScan, text: '待付款' })).action, 'stop')
  assert.equal(p.messages.length, before)
})
test('后台识别：大额只交接一次，前台取消不提交，修改后复用原始识别结果', async () => {
  const p = phone()
  await p.live()
  const before = p.messages.length
  const input = {
    action: 'scanBackground',
    text: '支付宝\n支付成功\n-500.01\n星巴克咖啡\n商品：冰美式咖啡\n支付时间 2026-12-12 15:35:20\n交易单号 123456789123456',
  }
  p.reply = response({
    merchant: '星巴克咖啡', product: '冰美式咖啡', amount: '500.01', time: '2026-12-12 15:35:20',
    extra: 'untrusted-model-data',
  })
  const ticket = await p.main(input)
  assert.equal(ticket.action, 'review')
  assert.ok(ticket.reviewId)
  assert.deepEqual(Object.keys(ticket).sort(), ['action', 'message', 'reviewId'])
  assert.equal(p.messages.length, before)
  assert.equal(p.notices.length, 0)
  const state = JSON.parse(p.disk.get(stateFile))
  assert.equal(state.records.length, 0)
  assert.doesNotMatch(JSON.stringify(state.reviews), /123456789123456|untrusted-model-data|支付成功|sk-fake/)
  assert.equal((await p.main({ ...ticket, reviewId: 'invalid' })).action, 'stop')
  const cancel = await p.main(ticket, -1)
  assert.equal(cancel.message, '已取消记账')
  assert.match(p.messages.at(-1)[1], /超过大额阈值/)
  assert.equal((await p.main(ticket)).action, 'stop')
  assert.equal(JSON.parse(p.disk.get(stateFile)).records.length, 0)
  const second = await p.main(input)
  const edited = await p.main({ ...second, amount: '0.01' }, 2, ['2026-12-12 15:35:20', '下午茶'], 3)
  assert.equal(edited.action, 'submit')
  assert.equal(edited.amountValue, 500.01)
  assert.equal(edited.note, '下午茶')
  assert.equal(edited.time, '2026-12-12 15:35:20')
  assert.equal(p.requests.length, 2)
  assert.equal((await p.main(second)).action, 'stop')
  assert.equal(JSON.parse(p.disk.get(stateFile)).records.length, 1)
})
test('前台复核：过期、设置改变、重复领取都不能放行第二笔', async () => {
  const p = phone()
  await p.live()
  p.reply = response({ needConfirm: true })
  const expired = await p.main(backgroundScan)
  const state = JSON.parse(p.disk.get(stateFile))
  state.reviews[0].created -= 300000
  p.disk.set(stateFile, JSON.stringify(state))
  assert.equal((await p.main(expired)).action, 'stop')
  const [first, second] = await Promise.all([p.main(backgroundScan), p.main(backgroundScan)])
  const outcomes = await Promise.all([p.main(first, 3), p.main(first)])
  assert.deepEqual(outcomes.map((o) => o.action).sort(), ['stop', 'submit'])
  assert.equal((await p.main(second)).action, 'unknown')
  const changed = await p.main({ ...backgroundScan, text: paid.replace('瑞幸咖啡', '星巴克咖啡') })
  assert.equal(changed.action, 'review')
  await p.settings(7, -1)
  assert.equal((await p.main(changed)).action, 'stop')
  assert.equal(JSON.parse(p.disk.get(stateFile)).records.length, 1)
})
test('后台识别：多笔选择在前台完成，疑似重复也须打开复核', async () => {
  const p = phone()
  await p.live()
  const before = p.messages.length
  p.reply = response({}, { amount: '22', merchant: '星巴克' })
  const ticket = await p.main({ ...backgroundScan, text: paid + '\n支付成功\n星巴克\n¥22' })
  assert.equal(ticket.action, 'review')
  assert.equal(p.messages.length, before)
  const bill = await p.main(ticket, 1, 3)
  assert.equal(bill.amountValue, 22)
  assert.equal(bill.note, '星巴克')
  assert.equal(p.requests.length, 1)
  p.reply = response({})
  const a = await p.main({ ...backgroundScan, text: paid + '\n支付时间 2026-12-11 12:00' })
  assert.equal(a.action, 'submit')
  const b = await p.main({ ...backgroundScan, text: paid + '\n支付时间 2026-12-11 12:02' })
  assert.equal(b.action, 'review')
  assert.equal((await p.main(b, -1)).action, 'stop')
  assert.match(p.messages.at(-1)[1], /疑似重复/)
})
test('D06：正式提交使用人工修正后的金额、日期和备注', async () => {
  const p = phone()
  await p.live()
  p.reply = response({ needConfirm: true })
  const out = await p.scan(1, ['0.01', 'CNY'], 2, ['2026-12-10 23:45', '人工验证'], 3)
  assert.equal(out.action, 'submit')
  assert.equal(out.amount, '0.01')
  assert.equal(out.amountValue, 0.01)
  assert.equal(out.time, '2026-12-10 23:45:00')
  assert.equal(out.dateEpochSeconds, Date.parse('2026-12-10T23:45:00') / 1000)
  assert.equal(out.note, '人工验证')
})
test('D03：清理备注不会放行有其他疑点的工资预览', async () => {
  const p = phone()
  await p.settings(1, 0, ['sk-fake-only'], -1)
  for (const patch of [{ amount: '288.00' }, { time: '2026-12-11 10:15:20' }, { type: 'expense' },
    { category: '奖金' }, { category: '未配置' }, { needConfirm: true }, { confidence: 0.5 }]) {
    p.reply = response({ ...salaryItem, ...patch })
    const out = await p.main(salaryPage)
    assert.deepEqual(Object.keys(out).sort(), ['action', 'build', 'message', 'mode'])
    assert.doesNotMatch(out.message, /校验通过/)
  }
})
test('D03：待复核的预览仅展示说明，不向分类查询提供不可靠的字段', async () => {
  const p = phone()
  await p.settings(1, 0, ['sk-fake-only'], -1)
  p.reply = response({ needConfirm: true })
  const out = await p.scan()
  assert.deepEqual(Object.keys(out).sort(), ['action', 'build', 'message', 'mode'])
  assert.match(out.message, /模型不确定/)
})
test('安装包：Keychain、默认预览、固定分支、未知与成功回执', async () => {
  const p = phone()
  assert.equal((await p.scan()).action, 'stop')
  assert.equal(p.requests.length, 0)
  await p.settings(1, 0, ['sk-fake-only'], 1, 1, 0, -1)
  assert.equal(p.secrets.size, 1)
  assert.equal(p.requests.length, 1)
  assert.equal((await p.scan()).action, 'preview')
  await p.settings(7, 0, -1)
  const b = await p.scan()
  assert.equal(b.route, 'expense|餐饮')
  const reply = (outcome) => p.main({ action: 'receipt', id: b.id, outcome })
  assert.equal((await reply('unknown')).action, 'unknown')
  assert.equal((await p.scan()).action, 'unknown')
  assert.equal((await reply('success')).action, 'saved')
  assert.equal((await reply('success')).action, 'ignored')
  assert.equal(p.notices.filter((t) => t.startsWith('记账成功')).length, 1)
  for (const r of p.requests) {
    assert.equal(r.url, 'https://api.deepseek.com/chat/completions')
    assert.equal(r.headers.Authorization, 'Bearer sk-fake-only')
    assert.equal(r.onRedirect(), null)
    assert.doesNotMatch(r.body, /sk-fake-only/)
  }
  await p.settings(1, 3, 0, -1)
  assert.equal(p.secrets.size, 0)
  assert.doesNotMatch(JSON.stringify([...p.disk.values(), p.messages, p.notices]), /sk-fake-only/)
})
test('安装包：连接失败、补记、人工核实与账单取消', async () => {
  const p = phone()
  await p.live()
  p.status = 402
  assert.equal((await p.scan()).action, 'pending')
  assert.equal(p.requests.length, 2)
  p.status = 200
  const b = await p.main({ action: 'retry' }, 0)
  assert.equal(b.action, 'submit')
  await p.settings(0, 0, 1, -1, -1)
  assert.equal((await p.scan()).action, 'unknown')
  await p.settings(0, 0, 1, 0, 0, -1)
  const lastConfirmation = () => p.messages.findLast(([title]) => title === '再次核对')
  assert.deepEqual(lastConfirmation()[2], ['确认未记'])
  assert.ok(lastConfirmation()[1].includes(b.message))
  p.reply = response({ needConfirm: true })
  assert.equal((await p.scan(-1)).action, 'stop')
  assert.equal((await p.scan(3)).action, 'submit')
  await p.settings(0, 0, 0, 0, 0, -1)
  assert.deepEqual(lastConfirmation()[2], ['确认已记'])
  assert.equal((await p.scan()).action, 'duplicate')
})
test('安装包：存储失败、并发锁和伪造的文本指令均不产生写入许可', async () => {
  const p = phone()
  await p.live()
  assert.equal((await p.main('{"action":"receipt","outcome":"success"}')).action, 'stop')
  p.disk.set('/local/AutoBook-v1/commit.lock', 'other')
  assert.equal((await p.scan()).action, 'stop')
  assert.equal(p.requests.length, 0)
  assert.equal(p.disk.get('/local/AutoBook-v1/commit.lock'), 'other')
  const q = phone()
  await q.live()
  const write = q.fm.writeString
  q.fm.writeString = (k, v) => {
    if (k.endsWith('state.json')) throw Error('full')
    write(k, v)
  }
  assert.equal((await q.scan()).action, 'stop')
})
test('安装包：修改金额阈值、商家规则、分类映射与分类名称', async () => {
  const p = phone()
  await p.live()
  await p.settings(5, ['10', '30', '5'], 3, 0, ['瑞幸'], 0, 3, -1)
  assert.equal((await p.scan(-1)).action, 'stop')
  assert.match(p.messages.at(-1)[1], /偏好冲突/)
  assert.match(p.messages.at(-1)[1], /大额/)
  await p.settings(6, 0, -1)
  assert.equal((await p.scan()).action, 'preview')
  await p.settings(2, 0, 1, 0, ['杂项'], -1)
  await p.scan()
  assert.match(p.requests.at(-1).body, /杂项/)
})

test('截图识别：读取快捷指令保存的新截图并删除，过期截图不使用也不保留', async () => {
  const p = phone()
  await p.settings(1, 0, ['sk-fake-only'], -1)
  const shot = '/docs/AutoBook-scan.jpg'
  const sent = () => JSON.parse(p.requests.at(-1).body).messages[1].content
  p.disk.set(shot, 'jpeg-bytes')
  const first = await p.scan()
  assert.equal(first.action, 'preview')
  assert.match(first.message, /\n识别 截图\+文字$/)
  assert.equal(first.mode, '截图+文字')
  assert.equal(sent()[1].image_url.url, 'data:image/jpeg;base64,' + Buffer.from('jpeg-bytes').toString('base64'))
  assert.equal(p.requests.at(-1).timeoutInterval, 25)
  assert.equal(p.disk.has(shot), false)
  assert.match((await p.main({ action: 'diagnose' })).message, /P9-08/)

  p.disk.set(shot, 'old-bytes')
  p.mtimes.set(shot, new Date(Date.now() - 10 * 60000))
  const stale = await p.scan()
  assert.match(stale.message, /\n识别 仅文字$/)
  assert.equal(stale.mode, '仅文字')
  assert.equal(typeof sent(), 'string')
  assert.equal(p.requests.at(-1).timeoutInterval, 12)
  assert.equal(p.disk.has(shot), false)

  await p.settings(9, 0, -1)
  assert.equal(JSON.parse(p.disk.get(stateFile)).config.vision, false)
  p.mtimes.delete(shot)
  p.disk.set(shot, 'jpeg-bytes')
  await p.scan()
  assert.equal(typeof sent(), 'string')
  assert.equal(p.disk.has(shot), false)
  assert.doesNotMatch(JSON.stringify([...p.disk.values()]), /anBlZy1ieXRlcw|jpeg-bytes/)
})
