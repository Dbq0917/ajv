"use strict";

const assert = require("assert");
const Ajv = require("ajv");
const addFormats = require("ajv-formats");

const {OrderGuard, FIELD_POLICIES, FORMAT_MODES} = require("./order-validator");
const {buildOrderSchema, declaredFieldNames, EMAIL_INVALID_SAMPLES} = require("./schema");

function makeFlagshipOrder(overrides = {}) {
  const schema = buildOrderSchema();
  const names = declaredFieldNames(schema);
  const data = {
    id: "ORD-FLAGSHIP-0001",
    orderNo: "NO-FLAGSHIP-0001",
    status: "paid",
    createdAt: "2026-12-10T01:40:00+08:00",
    channel: "night-switch-test",
    remark: "两百多字段双分支单子",
  };
  data.name = "旗舰商户";
  data.contactName = "张三";
  data.phone = "13800138000";
  for (let i = 0; i < 100; i += 1) data[`m_${String(i).padStart(3, "0")}`] = `m${i}-v`;
  data.price = 1280.5;
  data.currency = "CNY";
  data.email = "ops@example.com";
  data.address = "上海市深夜校验路 1 号";
  for (let i = 0; i < 100; i += 1) data[`f_${String(i).padStart(3, "0")}`] = `f${i}-v`;
  return {schema, data, declaredCount: names.length, overrides};
}

/** 原始 Ajv 在“全关”档下的错误形状：instancePath 为空、字段名只在 params 里。 */
function diagnoseRawAjv() {
  const ajv = new Ajv({allErrors: true, strict: false});
  const validate = ajv.compile({
    type: "object",
    properties: {id: {type: "string"}},
    additionalProperties: false,
  });
  const data = {id: "x", ghostField: "?"};
  validate(data);
  const error = validate.errors[0];
  return {
    keyword: error.keyword,
    instancePath: JSON.stringify(error.instancePath),
    additionalProperty: error.params.additionalProperty,
    message: error.message,
  };
}

function runScenarios() {
  const lines = [];
  const log = (text) => lines.push(text);
  let passed = 0;
  const check = (name, condition, detail = "") => {
    if (!condition) throw new Error(`场景断言失败：${name} ${detail}`);
    passed += 1;
    log(`[PASS] ${name}${detail ? ` —— ${detail}` : ""}`);
  };

  log("================ 订单校验三开关修复 · 场景核对 ================");

  const raw = diagnoseRawAjv();
  log(
    `[根因对照] 原始 Ajv additionalProperties 错误：keyword=${raw.keyword} instancePath=${raw.instancePath} ` +
      `字段名只在 params.additionalProperty="${raw.additionalProperty}"，message="${raw.message}"`
  );
  check("原始错误位置为空且不含字段名", raw.instancePath === '""' && raw.additionalProperty === "ghostField");

  const {schema, data, declaredCount} = makeFlagshipOrder();
  log(`旗舰单声明字段并集数量：${declaredCount}（公共层 6 + 商家分支 103 + 履约分支 104）`);
  check("旗舰单确实是两百多字段", declaredCount >= 200, `declared=${declaredCount}`);
  check("旗舰单提交字段数与声明并集一致", Object.keys(data).length === declaredCount, `submitted=${Object.keys(data).length}`);

  // S1：默认 reject + check，乱邮箱必须被真格式校验拦下，且不得误报跨分支字段多余
  const guard = new OrderGuard({fieldPolicy: FIELD_POLICIES.REJECT, formatMode: FORMAT_MODES.CHECK});
  const compiled = guard.compile(schema);
  const badEmailData = structuredClone(data);
  badEmailData.email = EMAIL_INVALID_SAMPLES[0];
  const r1 = guard.validateCompiled(compiled, badEmailData);
  log(`S1 乱邮箱("${badEmailData.email}")：valid=${r1.valid}，问题=${r1.issues.map((i) => `${i.rule}@${i.path}`).join(" | ")}`);
  check("S1 乱邮箱被驳回", r1.valid === false);
  const emailIssue = r1.issues.find((issue) => issue.rule === "format" && issue.field === "email");
  check("S1 邮箱错误指到 email 字段且说明真校验", Boolean(emailIssue) && /email/.test(emailIssue.message), emailIssue?.message);
  check("S1 跨分支声明字段不被当成多余", !r1.issues.some((issue) => issue.rule === "additionalProperties"));

  // S2：合法旗舰单通过，留存与提交逐条一致
  const r2 = guard.validateCompiled(compiled, data);
  log(`S2 合法旗舰单：valid=${r2.valid}，留存字段数=${r2.data ? Object.keys(r2.data).length : "null"}`);
  check("S2 合法旗舰单通过", r2.valid === true, r2.issues.map((i) => i.message).join("; "));
  check("S2 留存字段数与提交完全一致", Object.keys(r2.data).length === declaredCount);
  check("S2 留存对象与提交深相等", JSON.stringify(r2.data) === JSON.stringify(data));
  check("S2 校验不修改入参", Object.keys(data).length === declaredCount && data.email === "ops@example.com");
  check("S2 通过结果不是空单", Object.keys(r2.data).length > 200);

  // S3：真多余字段按名字报出（修复“位置是空的”）
  const extraData = structuredClone(data);
  extraData.ghost = "没人声明的字段";
  const r3 = guard.validateCompiled(compiled, extraData);
  log(`S3 真多余字段 ghost：valid=${r3.valid}，问题=${JSON.stringify(r3.issues.map((i) => ({path: i.path, field: i.field, rule: i.rule, message: i.message})))}`);
  check("S3 含真多余字段被驳回", r3.valid === false);
  const ghostIssue = r3.issues.find((issue) => issue.rule === "additionalProperties" && issue.field === "ghost");
  check("S3 错误路径是 /ghost 而非空串", ghostIssue && ghostIssue.path === "/ghost");
  check("S3 报错信息直接点出字段名 ghost", Boolean(ghostIssue && ghostIssue.message.includes('"ghost"')));

  // S4：缺 id 如实报 required/id（没有任何删除动作参与）
  const missingId = structuredClone(data);
  delete missingId.id;
  const r4 = guard.validateCompiled(compiled, missingId);
  log(`S4 缺 id：valid=${r4.valid}，问题=${r4.issues.map((i) => `${i.rule}@${i.path}:${i.message}`).join(" | ")}`);
  check("S4 缺 id 被驳回", r4.valid === false);
  const idIssue = r4.issues.find((issue) => issue.rule === "required" && issue.field === "id" && issue.path === "/id");
  check("S4 缺 id 指到 /id 且原因真实", Boolean(idIssue), idIssue?.message);
  check("S4 入参确实没有 id（层没有偷偷删别的）", !("id" in missingId) && Object.keys(missingId).length === declaredCount - 1);

  // S5：formatMode=ignore 明说不校，乱邮箱也过，但登记 ignoredFormats
  const ignoring = new OrderGuard({fieldPolicy: FIELD_POLICIES.REJECT, formatMode: FORMAT_MODES.IGNORE});
  const compiledIgnore = ignoring.compile(schema);
  const r5 = ignoring.validateCompiled(compiledIgnore, badEmailData);
  log(`S5 format=ignore 乱邮箱：valid=${r5.valid}，formatEnabled=${r5.formatValidationEnabled}，ignored=${r5.ignoredFormats.join(",")}`);
  check("S5 显式 ignore 时乱邮箱放行", r5.valid === true, r5.issues.map((i) => i.message).join("; "));
  check("S5 明确登记被跳过的 email 格式", r5.ignoredFormats.includes("email"));
  check("S5 结果标明格式未真校验", r5.formatValidationEnabled === false);

  // S6：check 模式遇到未注册 format 直接抛错，不许装样子
  const weirdSchema = {
    type: "object",
    properties: {weird: {type: "string", format: "weird-x"}},
    additionalProperties: false,
  };
  let threw = null;
  try {
    new OrderGuard({formatMode: FORMAT_MODES.CHECK}).compile(weirdSchema);
  } catch (error) {
    threw = error.message;
  }
  log(`S6 未注册 format：抛错="${threw}"`);
  check("S6 未注册 format 编译期抛错并给出两条出路", Boolean(threw && threw.includes("weird-x") && threw.includes("formatMode")));

  // S6b：注册自定义 format 后真校验
  const custom = new OrderGuard({formats: {"weird-x": /^x-/}});
  const customCompiled = custom.compile(weirdSchema);
  const rc1 = custom.validateCompiled(customCompiled, {weird: "x-ok"});
  const rc2 = custom.validateCompiled(customCompiled, {weird: "no-prefix"});
  check("S6b 自定义 format 合规值通过", rc1.valid === true);
  check("S6b 自定义 format 违规值被拦", rc2.valid === false && rc2.issues.some((i) => i.rule === "format" && i.field === "weird"));

  // S7：strip 档只删真多余字段，213 个声明字段一个不少，绝不出空单
  const stripGuard = new OrderGuard({fieldPolicy: FIELD_POLICIES.STRIP});
  const stripCompiled = stripGuard.compile(schema);
  const stripInput = structuredClone(data);
  stripInput.ghost_a = "多余A";
  stripInput.ghost_b = "多余B";
  const r7 = stripGuard.validateCompiled(stripCompiled, stripInput);
  log(`S7 strip：valid=${r7.valid} removed=${JSON.stringify(r7.removed)} 留存字段数=${r7.data ? Object.keys(r7.data).length : "null"}`);
  check("S7 strip 后通过", r7.valid === true, r7.issues.map((i) => i.message).join("; "));
  check("S7 只删除两个真多余字段", JSON.stringify(r7.removed.sort()) === JSON.stringify(["/ghost_a", "/ghost_b"].sort()));
  check("S7 213 个声明字段全部留存", Object.keys(r7.data).length === declaredCount);
  check("S7 id 等关键字段未被删", r7.data.id === data.id && r7.data.email === data.email && r7.data.price === data.price);
  check("S7 留存中不含多余字段", !("ghost_a" in r7.data) && !("ghost_b" in r7.data));
  check("S7 strip 不会存出空单", Object.keys(r7.data).length > 200);
  check("S7 入参未被修改", "ghost_a" in stripInput && Object.keys(stripInput).length === declaredCount + 2);

  // S8：strip 档遇到真内容错误（乱邮箱）必须驳回，不许删字段掩盖
  const stripBad = structuredClone(badEmailData);
  stripBad.ghost = "x";
  const r8 = stripGuard.validateCompiled(stripCompiled, stripBad);
  check("S8 strip 遇格式错误仍驳回", r8.valid === false && r8.issues.some((i) => i.rule === "format" && i.field === "email"));

  // S9：purge 档清理所有未登记键（含开放对象里的），id 仍在，重验通过
  const purgeGuard = new OrderGuard({fieldPolicy: FIELD_POLICIES.PURGE});
  const purgeCompiled = purgeGuard.compile(schema);
  const purgeInput = structuredClone(data);
  purgeInput.unknown_root = 1;
  purgeInput.another_unknown = 2;
  purgeInput.nested_unknown = {anything: true};
  const r9 = purgeGuard.validateCompiled(purgeCompiled, purgeInput);
  log(`S9 purge：valid=${r9.valid} removed=${JSON.stringify(r9.removed)} 留存字段数=${r9.data ? Object.keys(r9.data).length : "null"}`);
  check("S9 purge 后通过", r9.valid === true, r9.issues.map((i) => i.message).join("; "));
  check("S9 purge 清掉全部三个未登记根键", r9.removed.includes("/unknown_root") && r9.removed.includes("/another_unknown") && r9.removed.includes("/nested_unknown"));
  check("S9 purge 后只剩 213 个声明字段", Object.keys(r9.data).length === declaredCount);
  check("S9 purge 后 id 仍在（杜绝先抹 id 再报缺 id）", r9.data.id === data.id);
  check("S9 purge 结果非空且与声明并集一致", JSON.stringify(Object.keys(r9.data).sort()) === JSON.stringify(declaredFieldNames(schema)));

  // S10：三档策略对同一份干净单都得到通过且留存字段一致
  for (const policy of [FIELD_POLICIES.REJECT, FIELD_POLICIES.STRIP, FIELD_POLICIES.PURGE]) {
    const guardX = new OrderGuard({fieldPolicy: policy});
    const resultX = guardX.validate(schema, data);
    check(`S10 策略 ${policy} 对干净旗舰单通过且逐字段一致`, resultX.valid && JSON.stringify(resultX.data) === JSON.stringify(data));
  }

  log("------------------------------------------------------------");
  log(`场景核对全部通过：${passed} 条断言。`);
  return {ok: true, lines, assertions: passed};
}

if (require.main === module) {
  try {
    const result = runScenarios();
    process.stdout.write(`${result.lines.join("\n")}\n`);
  } catch (error) {
    process.stdout.write(`场景核对失败：${error.stack || error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {runScenarios, makeFlagshipOrder, diagnoseRawAjv};
