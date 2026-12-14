const { KEY, menu, fields, info, names, chooseCategory, environment } = require('./ios')
const { probe, receipt, removePending } = require('./engine')
const { types, labelOK, cents } = require('./ocr')
async function api(env) {
  const choice = await menu(
    'DeepSeek · ' + (env.hasKey() ? '已配置' : '未设置'),
    ['输入或替换密钥', '测试连接', '切换模型', '移除密钥'],
    env.read().config.model
  )
  if (choice === 0) {
    const values = await fields('仅存入 Keychain', ['DeepSeek API Key'], [], true)
    if (!values) return
    if (!/^\S{8,}$/.test(values[0])) return info('密钥不能为空或含空格')
    Keychain.set(KEY, values[0])
  }
  if (choice === 1) await info('仅发送合成样例', (await probe(env)).message)
  if (choice === 2) {
    const models = ['deepseek-flash', 'deepseek-v4-pro']
    const selected = models[await menu('选择模型', models)]
    if (selected)
      env.change((s) => {
        s.config.model = selected
      })
  }
  if (choice === 3 && env.hasKey() && (await env.confirm('移除本机密钥？'))) Keychain.remove(KEY)
}
async function categories(env) {
  const type =
    types[await menu('维护本地分类', ['支出', '收入'], '请与 Cookie 保持同名。更改后会回到调试模式。')]
  if (!type) return
  const config = env.read().config
  const list = config[type]
  const i = await menu('选择分类', ['＋ 添加', ...list])
  if (i < 0) return
  const old = list[i - 1]
  const action = old ? await menu(old, ['改名', '移除']) : 0
  if (action < 0) return
  let next = ''
  if (action === 0) {
    const value = await fields('名称须与 Cookie 完全一致', ['分类名称'], [old])
    if (!value) return
    next = value[0]
    if (!labelOK(next) || list.includes(next) || next.includes('|')) return info('名称无效或已存在')
  } else if (list.length === 1 || !(await env.confirm('移除此本地分类及相关规则？'))) return
  env.change((s) => {
    const cfg = s.config
    const index = cfg[type].indexOf(old)
    if (old && index < 0) return
    if (old) {
      cfg[type].splice(index, 1)
      const keep = (r) => r.type !== type || r.category !== old
      cfg.rules = cfg.rules.filter(keep)
      s.learned = s.learned.filter(keep)
    }
    if (next) cfg[type].splice(old ? index : cfg[type].length, 0, next)
    cfg.mode = 'preview'
    cfg.variableCategories = false
  })
}
async function rules(env) {
  const cfg = env.read().config
  const i = await menu('商家或商品规则', [
    '＋ 添加',
    ...cfg.rules.map((r) => r.keyword + ' → ' + names[r.type] + ' · ' + r.category),
  ])
  if (i < 0) return
  if (i > 0) {
    const old = cfg.rules[i - 1]
    if (await env.confirm('移除这条规则？'))
      env.change((s) => {
        s.config.rules = s.config.rules.filter((r) => r.keyword !== old.keyword)
      })
    return
  }
  const value = await fields('只填写公开商家或商品名', ['匹配关键词'])
  if (!value) return
  const keyword = value[0]
  if (!labelOK(keyword) || keyword.length < 2) return info('请用至少两个字符，勿填个人信息')
  const type = types[await menu('方向', ['支出', '收入'])]
  if (!type) return
  const category = await chooseCategory(cfg, type)
  if (category)
    env.change((s) => {
      s.config.rules = s.config.rules.filter((r) => r.keyword !== keyword)
      s.config.rules.push({ keyword, type, category })
    })
}
async function history(env) {
  const learned = env.read().learned
  if (!learned.length) return info('还没有修正记录')
  const i = await menu('修正记录', [
    '清除全部修正',
    ...learned.map((r) => r.merchant + ' ' + r.product + ' → ' + names[r.type] + ' ' + r.category),
  ])
  if (i >= 0 && (await env.confirm(i === 0 ? '清空分类学习记录？' : '忘记此条修正？')))
    env.change((s) => {
      s.learned = i === 0 ? [] : s.learned.filter((r) => JSON.stringify(r) !== JSON.stringify(learned[i - 1]))
    })
}
async function thresholds(env) {
  const c = env.read().config
  const v = await fields(
    '大额（元） / 同内容（秒） / 相似（分钟）',
    ['大额确认阈值', '同内容拦截秒数', '相似提醒分钟数'],
    [c.threshold, c.exactSeconds, c.similarMinutes].map(String)
  )
  if (!v) return
  const [threshold, exactSeconds, similarMinutes] = v.map(Number)
  if (
    !cents(v[0]) ||
    ![exactSeconds, similarMinutes].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 86400)
  )
    return info('金额必须为正，时间窗请填正整数')
  env.change((s) => Object.assign(s.config, { threshold, exactSeconds, similarMinutes }))
}
async function backlog(env) {
  const s = env.read(),
    unknown = s.records.filter((r) => r.state === 'unknown')
  const entries = [...unknown, ...s.pending]
  if (!entries.length) return info('暂无待办')
  const i = await menu(
    '待核对与待处理',
    entries.map((r) =>
      r.state ? '待核对 · ' + r.caption : '待处理 · ' + r.source + ' ' + new Date(r.at).toLocaleString()
    ),
    '补记请运行连接 Cookie 的补记快捷指令。'
  )
  const item = entries[i]
  if (!item) return
  if (item.state) {
    const pick = await menu(
      '请先查看 Cookie 账本',
      ['核实已记', '核实未记'],
      item.caption + '\n核实未记后，需手动重新触发。'
    )
    if (pick < 0) return
    const saved = pick === 0
    const question = saved
      ? 'Cookie 里已有这笔账单？确认后将标记为已记。'
      : 'Cookie 里没有这笔账单？确认后可手动重新触发。'
    if (!(await env.confirm(item.caption + '\n' + question, saved ? '确认已记' : '确认未记'))) return
    const result = env.change((state) => receipt(state, item.id, saved ? 'success' : 'failed'))
    return info(result.message)
  }
  if (
    (await menu('请用补记快捷指令重新识别', ['放弃此条'], item.reason + '\n' + item.text)) === 0 &&
    (await env.confirm('放弃本机待处理记录？'))
  )
    env.change((state) => removePending(state, item.id))
}
async function settings(assets) {
  const env = environment(assets)
  for (;;) {
    const state = env.read()
    const c = state.config,
      preview = c.mode !== 'live'
    const count = state.pending.length + state.records.filter((r) => r.state === 'unknown').length
    const i = await menu(
      '自动记账 · ' + (preview ? '调试预览' : '正式模式'),
      [
        '待核对与待处理（' + count + '）',
        'DeepSeek 设置与连接',
        '分类清单',
        '商家或商品规则',
        '历史修正',
        '金额与去重窗口',
        '普通分类映射 · ' + (c.variableCategories ? '文本变量' : '固定分支'),
        preview ? '切到正式模式' : '切回调试预览',
        '错误记录',
        '截图识别 · ' + (c.vision !== false ? '开启' : '关闭'),
        '金额对不上时 · ' + (c.trustImage ? '仍自动记账' : '转人工确认'),
      ],
      '超过 ¥' + c.threshold + ' 确认 · ' + c.expense.length + ' 支出 / ' + c.income.length + ' 收入'
    )
    if (i < 0) break
    if (i < 6) await [backlog, api, categories, rules, history, thresholds][i](env)
    if (
      i === 6 &&
      (await env.confirm(
        c.variableCategories ? '恢复固定分支？' : '已真机验证普通分类文本和收支方向正确，启用文本变量？'
      ))
    )
      env.change((s) => {
        s.config.variableCategories = !c.variableCategories
        s.config.mode = 'preview'
      })
    if (i === 7) {
      if (preview && !env.hasKey()) {
        await info('请先设置 API Key')
        continue
      }
      if (!preview || (await env.confirm('正式模式将允许快捷指令真实记账。已配置安全分支及回执，确认继续？')))
        env.change((s) => {
          s.config.mode = preview ? 'live' : 'preview'
        })
    }
    if (
      i === 9 &&
      (await env.confirm(
        c.vision !== false
          ? '关闭后只上传本机筛选的文字，复杂页面更容易需要人工确认。'
          : '开启后会把整张截图上传给 DeepSeek，可能包含单号、姓名、卡号尾号等。仍要开启？',
        c.vision !== false ? '关闭截图识别' : '开启截图识别'
      ))
    )
      env.change((s) => {
        s.config.vision = c.vision === false
      })
    if (
      i === 10 &&
      (await env.confirm(
        c.trustImage
          ? '恢复：模型读出的金额在本机文字中找不到时，转人工确认。'
          : '模型从截图读出的金额在本机文字中找不到时，也直接记账。看错时不会被拦下，仍要开启？',
        c.trustImage ? '转人工确认' : '仍自动记账'
      ))
    )
      env.change((s) => {
        s.config.trustImage = !c.trustImage
      })
    if (i === 8)
      await info(
        '最近错误',
        state.errors
          .slice(-10)
          .map((r) => new Date(r.at).toLocaleString() + ' ' + r.stage + ' ' + r.code)
          .join('\n') || '暂无错误'
      )
  }
}
async function main(assets) {
  try {
    await settings(assets)
  } catch (_) {
    if (
      (await menu(
        '无法操作设置',
        ['尝试解除中断遗留的锁'],
        '请先确保没有脚本正在运行。仅处理超过两分钟的锁，账单数据不会被重置。'
      )) === 0
    )
      environment(assets).recover()
  }
  Script.complete()
}
module.exports = { main }
