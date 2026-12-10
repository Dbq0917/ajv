"use strict";

/**
 * 独立参考判定器：只用一个小型 schema 子集检查器实现同一套业务口径，
 * 不调用 Ajv、不复用 order-validator 的准备逻辑。
 * 用途：
 * 1. 生成金标时与故障注入标签互相印证；
 * 2. 测试里与 OrderGuard 在随机语料上做判定一致性交叉验证。
 * 它不是被测试对象，只是“以前那套判定口径”的可执行快照。
 */

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;

function isPlainObject(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function typeMatches(type, value) {
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "boolean") return typeof value === "boolean";
  if (type === "object") return isPlainObject(value);
  if (type === "array") return Array.isArray(value);
  return true;
}

function checkConstraints(schema, value, path, issues) {
  if (schema.type && !typeMatches(schema.type, value)) {
    issues.push({rule: "type", path, field: path.split("/").pop() || "", message: `type mismatch at ${path}`});
    return;
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      issues.push({rule: "minLength", path, field: path.split("/").pop() || "", message: "minLength"});
    }
    if (schema.format === "email" && !EMAIL_RE.test(value)) {
      issues.push({rule: "format", path, field: path.split("/").pop() || "", message: "email format"});
    }
    if (schema.pattern) {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          issues.push({rule: "pattern", path, field: path.split("/").pop() || "", message: "pattern"});
        }
      } catch (_error) {
        // 忽略无效正则（测试 schema 均合法）
      }
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      issues.push({rule: "enum", path, field: path.split("/").pop() || "", message: "enum"});
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push({rule: "minimum", path, field: path.split("/").pop() || "", message: "minimum"});
    }
  }
}

function checkObjectNode(schema, data, path, issues, options = {}) {
  if (!isPlainObject(data)) {
    if (schema.type === "object") {
      issues.push({rule: "type", path, field: path.split("/").pop() || "", message: "object expected"});
    }
    return;
  }

  const properties = schema.properties || {};
  for (const requiredField of schema.required || []) {
    if (!(requiredField in data) || data[requiredField] === undefined) {
      const fieldPath = path ? `${path}/${requiredField}` : `/${requiredField}`;
      issues.push({rule: "required", path: fieldPath, field: requiredField, message: `missing ${requiredField}`});
    }
  }
  for (const [key, subSchema] of Object.entries(properties)) {
    if (key in data) {
      const childPath = path ? `${path}/${key}` : `/${key}`;
      checkConstraints(subSchema, data[key], childPath, issues);
      if (subSchema.type === "object" && isPlainObject(data[key])) {
        checkObjectNode(subSchema, data[key], childPath, issues, options);
      }
    }
  }

  if (schema.additionalProperties === false && options.enforceAdditional !== false) {
    const declared = new Set([...Object.keys(properties), ...(schema.required || [])]);
    for (const key of Object.keys(data)) {
      if (!declared.has(key)) {
        const fieldPath = path ? `${path}/${key}` : `/${key}`;
        issues.push({rule: "additionalProperties", path: fieldPath, field: key, message: `extra ${key}`});
      }
    }
  }
}

/**
 * 针对本任务“根公共层 + oneOf 互补分支”口径的独立判定。
 * 返回 {valid, issues}，issue 形状与 OrderGuard 的 FieldIssue 对齐到 rule/path/field。
 */
function oracleCheck(orderSchema, data) {
  const issues = [];
  if (!isPlainObject(data)) {
    return {valid: false, issues: [{rule: "type", path: "", field: "", message: "root object expected"}]};
  }

  // 公共层（根 properties / required）
  checkObjectNode(orderSchema, data, "", issues, {enforceAdditional: false});

  const branches = Array.isArray(orderSchema.oneOf) ? orderSchema.oneOf : [];
  const declaredUnion = new Set([
    ...Object.keys(orderSchema.properties || {}),
    ...(orderSchema.required || []),
  ]);
  let anyBranchGroupSatisfied = false;

  for (const branch of branches) {
    for (const key of Object.keys(branch.properties || {})) declaredUnion.add(key);
    for (const key of branch.required || []) declaredUnion.add(key);
  }

  // 闭包多余字段：任一分支封闭即按并集点名
  const closed = branches.some((branch) => branch.additionalProperties === false);
  if (closed) {
    for (const key of Object.keys(data)) {
      if (!declaredUnion.has(key)) {
        issues.push({
          rule: "additionalProperties",
          path: `/${key}`,
          field: key,
          message: `extra ${key}`,
        });
      }
    }
  }

  // 逐分支约束（只校该分支声明的字段），并判断必填组合是否至少满足一组
  const groupResults = branches.map((branch) => {
    const branchIssues = [];
    checkObjectNode(branch, data, "", branchIssues, {enforceAdditional: false});
    const requiredOk = (branch.required || []).every(
      (field) => field in data && data[field] !== undefined
    );
    return {requiredOk, issues: branchIssues.filter((issue) => issue.rule !== "required")};
  });

  anyBranchGroupSatisfied = groupResults.some((group) => group.requiredOk);
  if (!anyBranchGroupSatisfied) {
    const missingByBranch = branches.map((branch) =>
      (branch.required || []).filter((field) => !(field in data) || data[field] === undefined)
    );
    issues.push({
      rule: "unionRequired",
      path: "",
      field: (missingByBranch.flat()[0] || ""),
      message: "no branch required group satisfied",
      params: {missingByBranch},
    });
  } else {
    // 只有“声明该字段的分支都拒绝”的叶子错误才成立（与 OrderGuard 聚合口径一致）
    const declarationCount = new Map();
    groupResults.forEach((group, index) => {
      for (const field of Object.keys(branches[index].properties || {})) {
        declarationCount.set(field, (declarationCount.get(field) || 0) + 1);
      }
    });
    const voted = new Map();
    groupResults.forEach((group) => {
      const seen = new Set();
      for (const issue of group.issues) {
        if (!declarationCount.has(issue.field)) continue;
        const key = `${issue.rule}|${issue.field}|${JSON.stringify(issue.params || {})}`;
        if (seen.has(key)) continue;
        seen.add(key);
        voted.set(key, (voted.get(key) || 0) + 1);
      }
    });
    for (const [key, count] of voted) {
      const [rule, field] = key.split("|");
      if (count === declarationCount.get(field)) {
        const sample = groupResults
          .flatMap((group) => group.issues)
          .find((issue) => issue.rule === rule && issue.field === field);
        if (sample) issues.push(sample);
      }
    }
  }

  const dedupKey = (issue) => `${issue.rule}|${issue.path}|${JSON.stringify(issue.params || {})}`;
  const seen = new Set();
  const deduped = issues.filter((issue) => {
    const key = dedupKey(issue);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {valid: deduped.length === 0, issues: deduped};
}

module.exports = {oracleCheck, EMAIL_RE};
