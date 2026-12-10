"use strict";

/**
 * 订单领域 schema。
 *
 * 背景（对应夜里那次排查）：一份两百多字段的单子由两个历史分支共同声明——
 * 商家分支认 id/名称与一批 m_* 字段，履约分支认价格/邮箱与一批 f_* 字段。
 * 两个分支各自带着 additionalProperties:false，于是任何一个分支都会把
 * 另一个分支声明过的字段当成“多余字段”。这里保留真实的双分支结构，
 * 由 OrderGuard 在准备阶段把各分支声明的字段取并集，而不是让分支互相否决。
 */

const MERCHANT_EXT_FIELDS = 100;
const FULFILLMENT_EXT_FIELDS = 100;

const EMAIL_VALID_SAMPLES = [
  "ops@example.com",
  "shop-service@mall.cn",
  "a.b+tag@mail.example.co",
  "order.2026@feedback-test.io",
];

const EMAIL_INVALID_SAMPLES = [
  "这根本不是邮箱###",
  "乱七八糟一串",
  "not-an-email",
  "no-at-sign.example.com",
  "@@@",
  "a b@example.com",
  "坏邮箱@",
];

function buildMerchantProperties() {
  const properties = {
    name: {type: "string", minLength: 1, description: "商户名称（商家分支声明）"},
    contactName: {type: "string"},
    phone: {type: "string", pattern: "^[0-9+\\- ]{6,20}$"},
  };
  for (let i = 0; i < MERCHANT_EXT_FIELDS; i += 1) {
    properties[`m_${String(i).padStart(3, "0")}`] = {type: "string"};
  }
  return properties;
}

function buildFulfillmentProperties() {
  const properties = {
    price: {type: "number", minimum: 0, description: "成交价格（履约分支声明）"},
    currency: {type: "string", enum: ["CNY", "USD", "HKD"]},
    email: {type: "string", format: "email", description: "对账邮箱（要求真校验）"},
    address: {type: "string"},
  };
  for (let i = 0; i < FULFILLMENT_EXT_FIELDS; i += 1) {
    properties[`f_${String(i).padStart(3, "0")}`] = {type: "string"};
  }
  return properties;
}

/**
 * 返回一份全新的订单 schema（调用方可随意持有；OrderGuard 不会修改入参）。
 */
function buildOrderSchema() {
  return {
    $schema: "http://json-schema.org/draft-07/schema#",
    title: "OrderRecord",
    type: "object",
    // id 是全单公共必填：任何模式下都不允许被“删字段”逻辑抹掉。
    required: ["id"],
    properties: {
      id: {type: "string", minLength: 1},
      orderNo: {type: "string"},
      status: {type: "string", enum: ["created", "paid", "shipped", "closed", "refunded"]},
      createdAt: {type: "string"},
      channel: {type: "string"},
      remark: {type: "string"},
    },
    oneOf: [
      {
        title: "MerchantBranch",
        type: "object",
        properties: buildMerchantProperties(),
        additionalProperties: false,
        required: ["name"],
      },
      {
        title: "FulfillmentBranch",
        type: "object",
        properties: buildFulfillmentProperties(),
        additionalProperties: false,
        required: ["price", "email"],
      },
    ],
  };
}

/** 所有分支 + 公共层声明过的字段名并集（旗舰全字段单的字段数）。 */
function declaredFieldNames(schema = buildOrderSchema()) {
  const names = new Set();
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (node.properties && typeof node.properties === "object") {
      Object.keys(node.properties).forEach((key) => names.add(key));
    }
    if (Array.isArray(node.required)) node.required.forEach((key) => names.add(key));
    for (const [key, value] of Object.entries(node)) {
      if (key === "properties") continue;
      visit(value);
    }
  };
  visit(schema);
  return [...names].sort();
}

module.exports = {
  buildOrderSchema,
  declaredFieldNames,
  MERCHANT_EXT_FIELDS,
  FULFILLMENT_EXT_FIELDS,
  EMAIL_VALID_SAMPLES,
  EMAIL_INVALID_SAMPLES,
};
