# AutoBook for Cookie · Cookie 记账自动记账

> **专为 [Cookie 记账](https://apps.apple.com/cn/app/id1559943673) iOS App 适配。** 写入依赖 Cookie 在快捷指令中提供的「自定义记账」操作和它的分类对象，不适用于 iCost 等其他记账 App。不需要 Cookie 的 AI 记账会员，识别用你自己的 DeepSeek API Key。

在 iPhone 上打开微信、支付宝或电商订单的单笔交易详情，运行「自动记账」快捷指令。快捷指令截屏并在本机识别文字，Scriptable 把截图和文字一起交给你的 DeepSeek API（`deepseek-flash`）提取金额、日期、分类和备注，再用本机文字核对模型读出的金额、时间和商户，最后交给 Cookie 记账的「自定义记账」创建记录。

**截图识别默认开启，整张截图会上传给 DeepSeek。** 可在 AutoBookSettings 中关闭，关闭后只上传本机筛选的文字。核对不上的账单进入复核，不会直接入账。[隐私说明](docs/installation.md#4-运行数据与局限)

你可以通过操作按钮、轻点背面等方式运行快捷指令。触发时请让交易详情保持在屏幕上。[选择触发方式](docs/installation.md#选择触发方式)

**已在 iPhone 上用备忘录模拟交易，验证了后台识别、Cookie 创建、人工核实和成功通知。** 超过默认 500 元阈值的账单会打开 Scriptable 复核，取消后停止。真实支付 App 截屏和跨设备导入仍待验证。[真机验收记录](docs/device-checklist.md)

首次运行默认预览。正式模式下，本机的 Cookie 会显示创建确认卡。实测保存成功后返回的账单数量仍可能为 0，请在账本中确认后选择「已核实入账」，也可选择「稍后核对」。

## 从这里开始

1. 在 iPhone 安装「快捷指令」、Scriptable 和 Cookie 记账。下载项目 ZIP 并在「文件」中解压，打开 `scriptable/` 和 `shortcuts/` 两个目录。
2. 在 Scriptable 中保存下表两份脚本，名称分别为 `AutoBook` 和 `AutoBookSettings`。运行设置脚本，填写自己的 DeepSeek API Key，保持「调试预览」。识别会把本机筛选后的交易文字发给 DeepSeek，并消耗 API 用量。
3. 在「文件」中分别打开两份 `.shortcut` 文件，按提示添加。运行「记账诊断」，确认显示 `P9-08`。选好触发方式后，在备忘录中完成一次[无写入试跑](docs/installation.md#2-无写入试跑)。

| 手机端文件 | 用途 |
|---|---|
| [AutoBook.js](scriptable/AutoBook.js) | 由快捷指令以词典调用，负责识别、复核、去重和回执登记 |
| [AutoBookSettings.js](scriptable/AutoBookSettings.js) | 在 Scriptable 内直接运行，用于设置、测试连接、处理待办 |
| [自动记账.shortcut](shortcuts/自动记账.shortcut) | 完整的截图、识别、复核、分类查询、Cookie 写入与回执流程 |
| [记账诊断.shortcut](shortcuts/记账诊断.shortcut) | 显示脚本版本和最近一次运行阶段，可单独运行 |

两份快捷指令由测试设备导出。跨设备导入后，请按[安装说明](docs/installation.md)检查 AutoBook 脚本引用、Cookie 分类和币种。已配置同名指令的用户可直接保留原指令。需要手动调整或增加补记入口时，参阅[快捷指令搭建说明](docs/shortcuts.md)。

默认单笔超过 500 元需要确认。同内容拦截窗口 60 秒，同商家、同方向和币种、同金额的交易在 5 分钟内提示核对。个人转账始终询问，外币核对后转人工，未支付、全额退款、自有账户互转和还款不自动入账。系统无法读取 Cookie 里手工创建的历史记录。

## 本地开发

使用 Node.js 22.6+ 或 24，零运行时 npm 依赖。仓库已包含构建结果，手机端用户不需要安装 Node.js。

```powershell
node tools/build.js
npm.cmd run check
```

构建器将源模块、两份提示词、[初始配置](config.example.json) 和 [分类偏好](config/categories.json) 嵌入两份独立脚本。请修改源文件并重新构建，勿直接维护生成文件。初始配置仅在首次创建本机状态时加载。已有设置不会因替换脚本自动重置。

快捷指令在 iPhone 上维护。修改后从编辑器底部的分享按钮进入「选项」，选择「文件」和「任何人」，保存到「文件」，将导出原件放入 `shortcuts/`。构建脚本只生成 JavaScript。维护流程和验收记录见[技术规格](docs/auto-bookkeeping-spec.md)与[真机验收表](docs/device-checklist.md)。

- 本地提取与校验在 [ocr.js](src/ocr.js) 和 [decision.js](src/decision.js)。模型输入由白名单字段与匹配的规则组成。
- [engine.js](src/engine.js) 编排识别、核对、重试、重复检测和写入状态。测试使用相同入口。
- [ios.js](src/ios.js) 连接 Scriptable 的存储、网络、弹窗和通知。[settings.js](src/settings.js) 实现手机设置。
- [流水线测试](test/pipeline.test.js) 覆盖 A01～A18，[安装包测试](test/ios.test.js) 用模拟宿主执行实际生成的脚本。测试不使用真实账本或 API。旧 PowerShell 入口仅运行离线回归，不支持真实提交。

## 开源许可

项目采用 [MIT 许可证](LICENSE)。使用者需自行安装相关应用并配置自己的 DeepSeek API Key。
