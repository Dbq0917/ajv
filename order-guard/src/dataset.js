"use strict";

const {
  buildOrderSchema,
  EMAIL_VALID_SAMPLES,
  EMAIL_INVALID_SAMPLES,
} = require("./schema");

/** 确定性伪随机：同 seed + 同序号永远生成同一批老单，回放可复现。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pad3(value) {
  return String(value).padStart(3, "0");
}

/**
 * 三万条老单的构成本身就是“以前库里的样子”：
 * 按序号百分桶精确分配画像与故障，保证每类数量固定、报告可核对。
 *
 * 百分桶（每桶 1%，N=30000 时每桶 300 条）：
 *   0-54   cross 全字段跨分支干净单            55%  accept
 *   55-69  merchant 仅商家分支干净单           15%  accept
 *   70-81  fulfillment 仅履约分支干净单        12%  accept
 *   82-87  badEmail 乱填邮箱（旧系统假校验放过） 6%  reject format/email
 *   88-92  extraField 真多余字段              5%  reject additionalProperties
 *   93-95  missingId 缺 id（公共必填）          3%  reject required/id
 *   96-97  badType 价格类型错                  2%  reject type/price
 *   98-99  missingGroup 两个分支必填组都不满足  2%  reject unionRequired
 */
function bucketOf(index) {
  const bucket = index % 100;
  if (bucket < 55) return {profile: "cross", fault: null};
  if (bucket < 70) return {profile: "merchant", fault: null};
  if (bucket < 82) return {profile: "fulfillment", fault: null};
  if (bucket < 88) return {profile: "cross", fault: "badEmail"};
  if (bucket < 93) return {profile: "cross", fault: "extraField"};
  if (bucket < 96) return {profile: "cross", fault: "missingId"};
  if (bucket < 98) return {profile: "cross", fault: "badType"};
  return {profile: "fulfillment", fault: "missingGroup"};
}

function addMerchantFields(data, index, rng) {
  data.name = `商户名称_${String(index).padStart(7, "0")}`;
  data.contactName = `联系人${index % 500}`;
  data.phone = `138${String(10000000 + Math.floor(rng() * 89999999))}`;
  for (let i = 0; i < 100; i += 1) {
    data[`m_${pad3(i)}`] = `m${pad3(i)}-${index % 10000}-${Math.floor(rng() * 1000)}`;
  }
}

function addFulfillmentFields(data, index, rng, emailValue) {
  data.price = Math.round((1 + rng() * 9999) * 100) / 100;
  data.currency = ["CNY", "USD", "HKD"][Math.floor(rng() * 3)];
  data.email = emailValue || EMAIL_VALID_SAMPLES[index % EMAIL_VALID_SAMPLES.length];
  data.address = `上海市回放路 ${index % 999} 号`;
  for (let i = 0; i < 100; i += 1) {
    data[`f_${pad3(i)}`] = `f${pad3(i)}-${index % 10000}-${Math.floor(rng() * 1000)}`;
  }
}

/** 生成第 index 条老单（0-based）。返回 {id, data, expected}。 */
function generateOrder(index, seed = 20261210) {
  const rng = mulberry32((seed + Math.imul(index + 1, 2654435761)) >>> 0);
  const {profile, fault} = bucketOf(index);
  const id = `ORD-${String(index + 1).padStart(7, "0")}`;
  const data = {
    id,
    orderNo: `NO-${seed}-${String(index + 1).padStart(7, "0")}`,
    status: ["created", "paid", "shipped", "closed"][index % 4],
    createdAt: `2026-0${1 + (index % 9)}-${String(1 + (index % 27)).padStart(2, "0")}T01:40:00+08:00`,
    channel: "legacy-db-replay",
    remark: `三万条老单回放#${index + 1}`,
  };

  if (profile === "merchant") {
    addMerchantFields(data, index, rng);
  } else if (profile === "fulfillment") {
    addFulfillmentFields(data, index, rng);
  } else {
    addMerchantFields(data, index, rng);
    addFulfillmentFields(data, index, rng);
  }

  const expected = {accept: true, rules: [], fields: [], reason: "clean"};

  if (fault === "badEmail") {
    data.email = EMAIL_INVALID_SAMPLES[index % EMAIL_INVALID_SAMPLES.length];
    expected.accept = false;
    expected.rules = ["format"];
    expected.fields = ["email"];
    expected.reason = `email 格式不合法：${data.email}`;
  } else if (fault === "extraField") {
    const extraKey = `ghost_${index}`;
    data[extraKey] = "这个字段没有任何分支声明";
    data.unexpected_extra = true;
    expected.accept = false;
    expected.rules = ["additionalProperties"];
    expected.fields = [extraKey, "unexpected_extra"];
    expected.reason = `真多余字段：${expected.fields.join("、")}`;
  } else if (fault === "missingId") {
    delete data.id;
    expected.accept = false;
    expected.rules = ["required"];
    expected.fields = ["id"];
    expected.reason = "缺少公共必填字段 id";
  } else if (fault === "badType") {
    data.price = "十二块";
    expected.accept = false;
    expected.rules = ["type"];
    expected.fields = ["price"];
    expected.reason = "price 应为 number，实际是 string";
  } else if (fault === "missingGroup") {
    delete data.email;
    expected.accept = false;
    expected.rules = ["unionRequired"];
    expected.fields = ["name", "email"];
    expected.reason = "商家组缺 name、履约组缺 email，两个分支必填组合都不满足";
  }

  return {id, index, profile, fault, data, expected};
}

/** 流式生成 count 条；onOrder 每条调用一次，便于回放不常驻三万份大对象。 */
function forEachOrder(count, seed, onOrder) {
  for (let index = 0; index < count; index += 1) {
    onOrder(generateOrder(index, seed));
  }
}

module.exports = {
  buildOrderSchema,
  generateOrder,
  forEachOrder,
  bucketOf,
  mulberry32,
};
