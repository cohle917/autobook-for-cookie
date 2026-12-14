const { initial, expire, run } = require('../src/engine')
const fs = require('node:fs')
const path = require('node:path')
const text = (f) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8')
const assets = {
  settings: require('../config.example.json'),
  categories: require('../config/categories.json'),
  system: text('prompt/system_prompt.md'),
  template: text('prompt/user_template.txt'),
}
const samples = text('test/samples.txt')
  .trim()
  .split(/\r?\n---\r?\n/)
const paid = '微信支付\n支付成功\n瑞幸咖啡\n¥18.90'
const base = {
  type: 'expense',
  category: '餐饮',
  merchant: '瑞幸咖啡',
  product: '',
  time: '',
  amount: '18.90',
  currency: 'CNY',
  needConfirm: false,
  confidence: 0.98,
}
const response = (...items) => JSON.stringify({ status: 'ok', items: items.map((i) => ({ ...base, ...i })) })
const day = 86400000
function setup(overrides = {}) {
  let clock = new Date(2026, 11, 13, 13, 15).getTime(),
    serial = 0
  let state = initial(assets)
  state.config.mode = 'live'
  const captures = { requests: [], reviews: [], permits: [], selections: [] }
  const env = {
    assets,
    now: () => clock,
    id: () => 'id' + ++serial,
    hasKey: () => true,
    read: () => structuredClone(expire(state, clock)),
    change: (cb) => {
      const next = env.read()
      const answer = cb(next)
      state = next
      return answer
    },
    model: async () => response({}),
    review: async () => null,
    confirm: async () => false,
    pick: async () => 0,
    ...overrides,
  }
  async function execute(input, reply) {
    const out = await run(
      {
        ...env,
        model: async (body) => {
          captures.requests.push(body)
          return reply ? response(reply) : env.model(body)
        },
        review: async (bill, issues, cfg, job) => {
          captures.reviews.push({ bill, issues })
          return env.review(bill, issues, cfg, job)
        },
        pick: async (options) => {
          captures.selections.push(options)
          return env.pick(options)
        },
      },
      input
    )
    if (out.action === 'submit') captures.permits.push(out)
    return out
  }
  return {
    env,
    ...captures,
    scan: (text = paid, item) => execute({ action: 'scan', text }, item),
    ack: (id, outcome = 'success') => execute({ action: 'receipt', id, outcome }),
    retry: () => execute({ action: 'retry' }),
    advance: (ms) => {
      clock += ms
    },
    update: (patch) => env.change((s) => Object.assign(s.config, patch)),
  }
}
module.exports = { setup, assets, paid, response, base, samples, day, text }
