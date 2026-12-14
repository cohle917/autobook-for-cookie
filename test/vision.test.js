const test = require('node:test')
const assert = require('node:assert/strict')
const { setup, response } = require('./harness')

// Campus card payment page. iOS OCR may read the two columns label-first, keep the
// battery level under the clock, and print the date with en dashes.
const rows = [
  ['实付金额', '¥10.86'],
  ['支付渠道', '一卡通支付'],
  ['业务类型', '消费'],
  ['业务单号', '60012345'],
  ['交易时间', '2026–12–14 18:38:23'],
  ['商户名称', 'A12-2F5-星河企业管理有限公司'],
]
const header = '18:39\n5G\n100\n订单支付结果\n已成功\n'
const footer = '\n返回\n示例大学(北区)\n技术支持:示例科技'
const columns = header + rows.map((r) => r[0]).join('\n') + '\n' + rows.map((r) => r[1]).join('\n') + footer
const canteen = {
  amount: '10.86',
  category: '餐饮',
  merchant: '星河企业管理有限公司',
  time: '2026-12-14 18:38:23',
}
const IMAGE = 'aW1hZ2U='
const ONE_DAY_LATER = 105840000 // 2026-12-14 18:39, one minute after the payment
const withImage = (extra = {}) => setup({ takeImage: async () => IMAGE, ...extra })
const content = (r) => r.messages[1].content
const hasImage = (r) => Array.isArray(content(r)) && content(r).some((c) => c.type === 'image_url')

test('一卡通：先标签后数值的 OCR 不再把电量当金额，长破折号日期保留', async () => {
  const h = setup()
  h.advance(ONE_DAY_LATER)
  const b = await h.scan(columns, canteen)
  assert.equal(b.action, 'submit')
  assert.equal(b.amount, '10.86')
  assert.equal(b.time, '2026-12-14 18:38:23')
  assert.doesNotMatch(content(h.requests[0]), /\b100\b/)
})

test('截图识别：图片随请求发送，模型可见整页文字，本机核对金额与时间后自动提交', async () => {
  const h = withImage()
  h.advance(ONE_DAY_LATER)
  const b = await h.scan(columns, canteen)
  assert.equal(b.action, 'submit')
  assert.equal(b.note, '星河企业管理有限公司')
  assert.equal(b.time, '2026-12-14 18:38:23')
  assert.equal(h.reviews.length, 0)
  const req = h.requests[0]
  assert.ok(hasImage(req))
  assert.equal(content(req)[1].image_url.url, 'data:image/jpeg;base64,' + IMAGE)
  assert.match(content(req)[0].text, /一卡通支付/)
  assert.equal(req.response_format.type, 'json_object')
  assert.deepEqual(req.thinking, { type: 'disabled' })
})

test('截图识别：本机文字里找不到模型读出的金额时转人工，开关打开后才自动记', async () => {
  const h = withImage()
  h.advance(ONE_DAY_LATER)
  await h.scan(columns, { ...canteen, amount: '18.86' })
  assert.equal(h.permits.length, 0)
  assert.match(h.reviews[0].issues.join(), /金额未在本机识别文字中找到/)
  assert.equal(h.reviews[0].bill.amount, '18.86')

  const t = withImage()
  t.advance(ONE_DAY_LATER)
  t.update({ trustImage: true })
  assert.equal((await t.scan(columns, { ...canteen, amount: '18.86' })).action, 'submit')
})

test('截图识别：模型给出的时间或商户不在页面上时不得当作依据', async () => {
  const h = withImage()
  h.advance(ONE_DAY_LATER)
  await h.scan(columns, { ...canteen, time: '2026-12-14 12:00:00', merchant: '某某食堂' })
  assert.equal(h.permits.length, 0)
  const issues = h.reviews[0].issues.join()
  assert.match(issues, /核对交易时间/)
  assert.match(issues, /缺少商家或商品依据/)
})

test('截图识别：本地预筛无法判断的页面仍可识别，本地排除信号转为人工确认', async () => {
  const sparse = '已成功\n¥10.86\n一卡通支付\nA12-2F5-星河企业管理有限公司'
  const text = setup()
  assert.equal((await text.scan(sparse, canteen)).action, 'stop')
  assert.equal(text.requests.length, 0)

  const h = withImage()
  const b = await h.scan(sparse, { ...canteen, time: '' })
  assert.equal(b.action, 'submit')

  const unpaid = withImage()
  await unpaid.scan('订单详情\n待付款\n¥10.86\n星河企业管理有限公司', { ...canteen, time: '' })
  assert.equal(unpaid.permits.length, 0)
  assert.match(unpaid.reviews[0].issues.join(), /本机文字提示交易未完成/)
})

test('截图识别：图文请求失败后只用文字重试一次，失败记录标明阶段', async () => {
  let n = 0
  const h = withImage({
    model: async () => {
      if (!n++) throw Object.assign(Error('bad request'), { status: 400 })
      return response(canteen)
    },
  })
  h.advance(ONE_DAY_LATER)
  const b = await h.scan(columns)
  assert.equal(h.requests.length, 2)
  assert.ok(hasImage(h.requests[0]))
  assert.equal(typeof content(h.requests[1]), 'string')
  assert.equal(b.action, 'submit')
  assert.deepEqual(
    h.env.read().errors.map((e) => [e.stage, e.code]),
    [['图文识别', 'HTTP 400']]
  )
})

test('截图识别：待处理记录不保存整页文字或图片，补记按文字流程执行', async () => {
  const h = withImage({ model: async () => 'not json' })
  h.advance(ONE_DAY_LATER)
  assert.equal((await h.scan(columns, null)).action, 'pending')
  const { pending, errors } = h.env.read()
  assert.equal(pending.length, 1)
  assert.doesNotMatch(JSON.stringify([pending, errors]), /一卡通|60012345|示例大学|aW1hZ2U|vision|screen|flat/)
  h.env.model = async () => response(canteen)
  assert.equal((await h.retry()).action, 'submit')
  assert.ok(!hasImage(h.requests.at(-1)))
})

test('截图识别：关闭后不发送图片，取不到截图时按原文字流程', async () => {
  const off = withImage()
  off.advance(ONE_DAY_LATER)
  off.update({ vision: false })
  await off.scan(columns, canteen)
  assert.ok(!hasImage(off.requests[0]))
  const none = setup({ takeImage: async () => null })
  none.advance(ONE_DAY_LATER)
  await none.scan(columns, canteen)
  assert.ok(!hasImage(none.requests[0]))
})

const unsure = { ...canteen, category: '其他', needConfirm: true, confidence: 0.55 }
test('截图识别：分类拿不准时复核；用户规则与模型一致后不再因模型犹豫而复核', async () => {
  const h = withImage()
  h.advance(ONE_DAY_LATER)
  await h.scan(columns, unsure)
  assert.equal(h.permits.length, 0)
  assert.match(h.reviews[0].issues.join(), /模型不确定/)

  for (const keyword of ['星河企业', '一卡通']) {
    const r = withImage()
    r.advance(ONE_DAY_LATER)
    r.update({ rules: [{ keyword, type: 'expense', category: '餐饮' }] })
    const b = await r.scan(columns, { ...canteen, needConfirm: true, confidence: 0.6 })
    assert.equal(b.action, 'submit', keyword)
    assert.equal(r.reviews.length, 0)
    assert.ok(JSON.stringify(r.requests[0]).includes(keyword))
  }

  const conflict = withImage()
  conflict.advance(ONE_DAY_LATER)
  conflict.update({ rules: [{ keyword: '星河企业', type: 'expense', category: '餐饮' }] })
  await conflict.scan(columns, unsure)
  assert.equal(conflict.permits.length, 0)
  assert.match(conflict.reviews[0].issues.join(), /与个人偏好冲突/)
})

test('截图识别：复核时改成餐饮并核实入账后，同一商户下次直接提交', async () => {
  const h = withImage({ review: async (bill) => ({ ...bill, category: '餐饮' }) })
  h.advance(ONE_DAY_LATER)
  const first = await h.scan(columns, unsure)
  assert.equal(first.action, 'submit')
  assert.equal(first.category, '餐饮')
  await h.ack(first.id)
  assert.equal(h.env.read().learned.length, 1)

  h.advance(3600000)
  const lunch = columns.replace('¥10.86', '¥12.50').replace('18:38:23', '19:30:05')
  const next = await h.scan(lunch, {
    ...canteen, amount: '12.50', time: '2026-12-14 19:30:05', needConfirm: true, confidence: 0.6,
  })
  assert.equal(next.action, 'submit')
  assert.equal(h.reviews.length, 1)
})
