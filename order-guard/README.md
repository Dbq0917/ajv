# order-guard · 单子字段校验与回放守卫

针对“夜里一点四十”那次三开关排查交付的修复层。它构建在仓库自带的 Ajv 8.20.0 之上
（子项目自带 `ajv` 与 `ajv-formats` 依赖，已安装到 `order-guard/node_modules`，
零外部服务、零数据库、无需联网即可复跑）。

## 要解决的四件事

1. 全关（严格拒绝）时，两百多字段的双分支单子被报“多了字段”，但错误位置是空串，
   看不出嫌的是哪个字段。根因：Ajv 的 `additionalProperties` 错误 `instancePath` 是
   `""`，字段名只放在 `params.additionalProperty`；而两个分支各自
   `additionalProperties:false`，互相把对方声明的字段当多余。
2. “只删”档把单子存成一条空记录，两百多字段一个不剩。根因：删除集合没有以
   “全量声明闭包”为准，删字段逻辑把已声明字段也删了。
3. “全删”档先把 `id` 抹掉，再报“缺 id”，报错缘故与事实相反。
4. `format:"email"` 没有真校验，乱串照样过（Ajv 核心只实现 format 关键字，
   格式表要靠 `ajv-formats` 注册；不注册时不能假装在校）。

## 三档字段开关的正确语义

| 开关位置 | `fieldPolicy` | 正确行为 |
| --- | --- | --- |
| 全关 / 严格 | `reject`（默认） | 不删任何字段；真多余字段逐条产出 `path=/字段名`、`rule=additionalProperties`、中文原因含字段名的错误并驳回；通过单返回与提交深相等的留存对象 |
| 只删 | `strip` | 先跑全部内容校验；只有类型/必填/格式都通过时，才删除“任何分支都没声明”的真多余键（删除清单 `removed` 全量记录）；所有声明字段（含 `id`）保留，删后重新校验；绝不可能存出空单 |
| 全删 | `purge` | 比 strip 更强，连开放对象路径上未登记的键也清理；删除集合同样来自全量声明闭包（`properties` 与 `required` 都计入），删后重验；`id` 永远在白名单内 |

关键不变量（测试与回放逐条断言）：

- 任何策略都不修改调用方传入的对象（内部先 `structuredClone`）。
- `reject` 档通过时，留存字段与提交逐条一致：键数相同且 `JSON.stringify` 相等。
- `strip`/`purge` 只删闭包认定的未声明键；内容类错误（format/type/required 等）
  存在时一律驳回，绝不靠删字段掩盖。
- 任何通过结果都不是空对象（提交非空时 `Object.keys(stored).length > 0`）。

## 格式开关

- `formatMode:"check"`（默认）：注册 `ajv-formats` 全套格式，`email` 等真校验；
  schema 里出现未注册 format 时 `compile()` 直接抛错，提示注册自定义格式或显式 ignore。
- `formatMode:"ignore"`：明确声明本层不校格式，准备阶段移除所有 `format` 关键字，
  并在结果的 `ignoredFormats` 与报告里登记（例如 `["email"]`），不装样子。
- `options.formats` 可注册自定义格式（正则或 Ajv Format 对象）。

## 目录

```
order-guard/
  package.json              子项目清单与脚本
  src/schema.js             213 字段双分支订单 schema（商家分支 103 + 履约分支 104 + 公共 6）
  src/order-validator.js    OrderGuard：schema 准备/闭包点名/三策略/format 双态/分支错误聚合
  src/oracle.js             独立纯 JS 参考判定器（不依赖 Ajv，金标交叉校验用）
  src/dataset.js           确定性 30000 条老单生成器（种子 20261210，百分桶故障注入）
  src/replay.js             回放引擎、金标比对、计时与报告产物
  src/scenarios.js          故事全部观察点的 39 条断言场景
  src/cli.js                命令行入口
  test/                     node:test 套件（核心行为 + 30000 金标/性能门）
  replay/golden-verdicts.jsonl  冻结的 30000 条历史判定金标
  out/                       回放报告与逐条拦截明细（运行后生成）
  scripts/verify-all.js      一键全量验证（测试 + 场景 + 三万回放）
```

## 一键复跑（推荐，约 10 秒内）

```bash
cd /home/feedback/feedback/uidreczz28jTPT6g2Ny/order-guard
npm run verify
```

它依次执行：

1. `npm test`（`node --test` 显式两个测试文件）：全部单元/边界/交叉判定测试，含 30000 条金标回放与性能门；
2. `node src/cli.js scenarios`：故事场景 39 条断言，逐条打印 `[PASS]` 与证据数字；
3. `node src/cli.js replay`：30000 条老单回放，输出 `out/replay-report.txt` 并按门限退出。

也可以分开跑：

```bash
npm test                 # node:test 全套
npm run scenarios        # 只看故事场景证据
npm run replay           # 三万条回放 + 金标比对 + 计时
npm run golden           # 用确定性生成器 + 独立 oracle 重新冻结金标
node src/cli.js validate --schema my-schema.json --data my-order.json
```

## 三万条回放口径与结果

数据由 `src/dataset.js` 用固定种子生成，按序号百分桶精确分布：

- 24600 条应通过：cross 全字段 16500、merchant 单分支 4500、fulfillment 单分支 3600；
- 5400 条注入故障应拦截：乱邮箱 1800（`format@email`）、真多余字段 1500
  （`additionalProperties` 并点名）、缺 id 900（`required/id`）、价格类型错 600
  （`type/price`）、两分支必填组都不满足 600（`unionRequired`，消息列出缺哪些字段）。

金标 `replay/golden-verdicts.jsonl` 来自故障注入标签并经独立 oracle 复核；
回放时 OrderGuard 的判定与金标逐条比对，要求 30000/30000 一致。每条拦截都写入
`out/blocked-orders.jsonl`，含订单号、画像、每条问题的 `path/field/rule/message`；
全量判定写入 `out/verdicts.jsonl`，汇总与计时写入 `out/replay-report.json` / `.txt`。

当前环境实测（机器同时在跑其它任务，属共享负载）：

- 回放总耗时约 5.9 秒（预算 40 秒）；
- 稳态基准（500 次预热 + 5000 次单份校验）avg ≈ 0.09ms、p99 ≈ 0.21ms，远低于单份 2ms；
- 流式回放单份 p99 约 1.2ms、99.67% 的单份 ≤ 2ms（尾部抖动来自共享机器调度/GC）；
- 金标一致 30000/30000，逐单往返不一致 0，空存储 0。

## 编程接口

```js
const {OrderGuard, FIELD_POLICIES, FORMAT_MODES} = require("./src/order-guard");
const {buildOrderSchema} = require("./src/schema");

const guard = new OrderGuard({
  fieldPolicy: FIELD_POLICIES.REJECT,   // reject | strip | purge
  formatMode: FORMAT_MODES.CHECK,      // check | ignore
});
const schema = buildOrderSchema();
const compiled = guard.compile(schema); // 大批量回放只编译一次
const result = guard.validateCompiled(compiled, order);
// result = { valid, data, issues: [{path, field, rule, message, params}],
//           removed, formatValidationEnabled, ignoredFormats }
```

## 与仓库 Ajv 本体的关系

没有修改 `lib/` 下的 Ajv 源码，也没有启用 `removeAdditional`（故事里三个坏开关的根源
正是对该选项与分支 schema 的错误组合）。修复放在独立子项目 `order-guard/`：
Ajv 负责类型/必填/格式等标准关键字的编译执行，字段闭包、跨分支并集、安全裁剪与
字段级错误命名由本层显式完成。仓库自带的 Ajv 测试套件不受影响。
