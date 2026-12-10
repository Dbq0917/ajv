"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {OrderGuard, FIELD_POLICIES, FORMAT_MODES} = require("../src/order-validator");
const {buildOrderSchema, declaredFieldNames, EMAIL_INVALID_SAMPLES} = require("../src/schema");
const {generateOrder} = require("../src/dataset");
const {oracleCheck} = require("../src/oracle");
const {runScenarios} = require("../src/scenarios");

function flagship() {
  const schema = buildOrderSchema();
  const names = declaredFieldNames(schema);
  const data = {
    id: "ORD-T-1",
    orderNo: "NO-T-1",
    status: "paid",
    createdAt: "2026-12-10T01:40:00+08:00",
    channel: "test",
    remark: "旗舰单",
    name: "旗舰商户",
    contactName: "张三",
    phone: "13800138000",
    price: 1280.5,
    currency: "CNY",
    email: "ops@example.com",
    address: "测试路 1 号",
  };
  for (let i = 0; i < 100; i += 1) data[`m_${String(i).padStart(3, "0")}`] = `m${i}`;
  for (let i = 0; i < 100; i += 1) data[`f_${String(i).padStart(3, "0")}`] = `f${i}`;
  return {schema, data, names};
}

test("schema 声明的字段并集是 213 个，旗舰单恰好两百多字段", () => {
  const {names, data} = flagship();
  assert.equal(names.length, 213);
  assert.equal(Object.keys(data).length, 213);
});

test("默认 reject：合法跨分支旗舰单通过，留存与提交逐字段一致", () => {
  const {schema, data} = flagship();
  const guard = new OrderGuard();
  const result = guard.validate(schema, data);
  assert.equal(result.valid, true, JSON.stringify(result.issues, null, 2));
  assert.equal(Object.keys(result.data).length, 213);
  assert.deepEqual(result.data, data);
  assert.notEqual(result.data, data);
  assert.equal(Object.keys(data).length, 213);
});

test("默认 reject：乱填邮箱被真格式校验拦下，错误指到 email", () => {
  const {schema, data} = flagship();
  data.email = EMAIL_INVALID_SAMPLES[0];
  const result = new OrderGuard().validate(schema, data);
  assert.equal(result.valid, false);
  const emailIssue = result.issues.find((issue) => issue.rule === "format" && issue.field === "email");
  assert.ok(emailIssue, `应有 email format 错误：${JSON.stringify(result.issues)}`);
  assert.match(emailIssue.message, /email/);
  assert.equal(result.issues.some((issue) => issue.rule === "additionalProperties"), false);
});

test("所有非法邮箱样本都被拦截，合法样本放行", () => {
  const {schema, data} = flagship();
  const guard = new OrderGuard();
  for (const bad of EMAIL_INVALID_SAMPLES) {
    const candidate = structuredClone(data);
    candidate.email = bad;
    const result = guard.validate(schema, candidate);
    assert.equal(result.valid, false, `非法邮箱应被拦：${bad}`);
    assert.ok(result.issues.some((issue) => issue.rule === "format" && issue.field === "email"), bad);
  }
  for (const good of ["ops@example.com", "shop@mall.cn", "a.b+tag@mail.example.co"]) {
    const candidate = structuredClone(data);
    candidate.email = good;
    const result = guard.validate(schema, candidate);
    assert.equal(result.valid, true, `合法邮箱应通过：${good} ${JSON.stringify(result.issues)}`);
  }
});

test("真多余字段按名字和路径报出，不再是空位置笼统错误", () => {
  const {schema, data} = flagship();
  data.ghost = "没人声明";
  data.totally_extra = 42;
  const result = new OrderGuard().validate(schema, data);
  assert.equal(result.valid, false);
  const ghost = result.issues.find((issue) => issue.field === "ghost");
  assert.ok(ghost);
  assert.equal(ghost.path, "/ghost");
  assert.equal(ghost.rule, "additionalProperties");
  assert.match(ghost.message, /ghost/);
  const extra = result.issues.find((issue) => issue.field === "totally_extra");
  assert.ok(extra && extra.path === "/totally_extra");
});

test("跨分支声明的字段（m_* 与 f_* 互见）不算多余", () => {
  const {schema, data} = flagship();
  const result = new OrderGuard().validate(schema, data);
  assert.equal(result.valid, true, JSON.stringify(result.issues));
  assert.equal(result.issues.filter((issue) => issue.rule === "additionalProperties").length, 0);
});

test("缺 id 报 required /id，原因与事实一致且层不删数据", () => {
  const {schema, data} = flagship();
  delete data.id;
  const result = new OrderGuard().validate(schema, data);
  assert.equal(result.valid, false);
  const idIssue = result.issues.find((issue) => issue.rule === "required" && issue.field === "id");
  assert.ok(idIssue);
  assert.equal(idIssue.path, "/id");
  assert.match(idIssue.message, /不是校验层删掉/);
  assert.equal("id" in data, false);
});

test("类型错误指到具体字段（price 写成字符串）", () => {
  const {schema, data} = flagship();
  data.price = "十二块";
  const result = new OrderGuard().validate(schema, data);
  assert.equal(result.valid, false);
  const typeIssue = result.issues.find((issue) => issue.rule === "type" && issue.field === "price");
  assert.ok(typeIssue, JSON.stringify(result.issues));
  assert.match(typeIssue.message, /number/);
});

test("formatMode=ignore 明确不校并登记被跳过的格式", () => {
  const {schema, data} = flagship();
  data.email = "乱七八糟###";
  const guard = new OrderGuard({formatMode: FORMAT_MODES.IGNORE});
  const compiled = guard.compile(schema);
  const result = guard.validateCompiled(compiled, data);
  assert.equal(result.valid, true, JSON.stringify(result.issues));
  assert.equal(result.formatValidationEnabled, false);
  assert.deepEqual(result.ignoredFormats, ["email"]);
});

test("check 模式遇到未注册 format 编译期抛错并给出出路", () => {
  const schema = {
    type: "object",
    properties: {weird: {type: "string", format: "weird-x"}},
    additionalProperties: false,
  };
  assert.throws(
    () => new OrderGuard({formatMode: FORMAT_MODES.CHECK}).compile(schema),
    /weird-x/
  );
  assert.doesNotThrow(() =>
    new OrderGuard({formatMode: FORMAT_MODES.IGNORE}).compile(schema)
  );
});

test("自定义 format 注册后真校验", () => {
  const schema = {type: "object", properties: {code: {type: "string", format: "x-code"}}};
  const guard = new OrderGuard({formats: {"x-code": /^x-\d+$/}});
  const compiled = guard.compile(schema);
  assert.equal(guard.validateCompiled(compiled, {code: "x-123"}).valid, true);
  const bad = guard.validateCompiled(compiled, {code: "nope"});
  assert.equal(bad.valid, false);
  assert.ok(bad.issues.some((issue) => issue.rule === "format" && issue.field === "code"));
});

test("strip 档只删真多余字段，声明字段全保留且绝不空单", () => {
  const {schema, data, names} = flagship();
  data.ghost_a = "a";
  data.ghost_b = "b";
  const guard = new OrderGuard({fieldPolicy: FIELD_POLICIES.STRIP});
  const result = guard.validate(schema, data);
  assert.equal(result.valid, true, JSON.stringify(result.issues));
  assert.deepEqual(result.removed.sort(), ["/ghost_a", "/ghost_b"]);
  assert.equal(Object.keys(result.data).length, names.length);
  assert.deepEqual(Object.keys(result.data).sort(), names);
  assert.equal(result.data.id, data.id);
  assert.equal(result.data.email, "ops@example.com");
  assert.ok(Object.keys(result.data).length > 200);
  assert.equal("ghost_a" in result.data, false);
  // 入参原样未动
  assert.equal("ghost_a" in data, true);
  assert.equal(Object.keys(data).length, names.length + 2);
});

test("strip 档遇到格式错误仍驳回，不删字段掩盖", () => {
  const {schema, data} = flagship();
  data.email = "坏邮箱";
  data.ghost = "x";
  const result = new OrderGuard({fieldPolicy: FIELD_POLICIES.STRIP}).validate(schema, data);
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((issue) => issue.rule === "format" && issue.field === "email"));
  assert.equal(result.data, null);
});

test("purge 档清理未登记键但保留 id 与全部声明字段，删除后重验通过", () => {
  const {schema, data, names} = flagship();
  data.unknown_root = 1;
  data.nested_unknown = {x: 1};
  const result = new OrderGuard({fieldPolicy: FIELD_POLICIES.PURGE}).validate(schema, data);
  assert.equal(result.valid, true, JSON.stringify(result.issues));
  assert.ok(result.removed.includes("/unknown_root"));
  assert.ok(result.removed.includes("/nested_unknown"));
  assert.equal(Object.keys(result.data).length, names.length);
  assert.deepEqual(Object.keys(result.data).sort(), names);
  assert.equal(result.data.id, "ORD-T-1");
});

test("三档策略对干净单都通过且留存与提交一致", () => {
  const {schema, data} = flagship();
  for (const policy of [FIELD_POLICIES.REJECT, FIELD_POLICIES.STRIP, FIELD_POLICIES.PURGE]) {
    const result = new OrderGuard({fieldPolicy: policy}).validate(schema, data);
    assert.equal(result.valid, true, policy);
    assert.deepEqual(result.data, data, policy);
  }
});

test("商家分支-only 与履约分支-only 老单都能通过", () => {
  const schema = buildOrderSchema();
  const merchantOnly = generateOrder(10, 777).data; // bucket 10%100=10 -> cross? index 10 bucket 10 <55 cross
  const m = generateOrder(60, 777).data; // 60 % 100 = 60 -> merchant
  const f = generateOrder(75, 777).data; // 75 -> fulfillment
  const guard = new OrderGuard();
  assert.equal(guard.validate(schema, m).valid, true, "merchant-only");
  assert.equal(guard.validate(schema, f).valid, true, "fulfillment-only");
  assert.equal(guard.validate(schema, merchantOnly).valid, true, "cross");
});

test("OrderGuard 与独立 oracle 在另一随机种子语料上判定一致", () => {
  const schema = buildOrderSchema();
  const guard = new OrderGuard();
  const seed = 424242;
  let compared = 0;
  const disagreements = [];
  for (let i = 0; i < 1500; i += 1) {
    const order = generateOrder(i, seed);
    const live = guard.validate(schema, order.data);
    const oracle = oracleCheck(schema, order.data);
    compared += 1;
    if (live.valid !== oracle.valid) {
      disagreements.push({
        id: order.id,
        fault: order.fault,
        live: live.valid,
        liveIssues: live.issues.map((issue) => `${issue.rule}:${issue.field}`),
        oracle: oracle.valid,
        oracleIssues: oracle.issues.map((issue) => `${issue.rule}:${issue.field}`),
      });
    }
  }
  assert.equal(compared, 1500);
  assert.deepEqual(disagreements, []);
});

test("故事场景套件 runScenarios 全部断言通过", () => {
  const result = runScenarios();
  assert.equal(result.ok, true);
  assert.ok(result.assertions >= 25);
});
