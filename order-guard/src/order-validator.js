"use strict";

const Ajv = require("ajv");

let addFormats = null;
try {
  addFormats = require("ajv-formats");
} catch (_error) {
  addFormats = null;
}

const UNION_KEYWORDS = ["oneOf", "anyOf"];
const COMPOSITE_KEYWORDS = new Set([
  "oneOf",
  "anyOf",
  "allOf",
  "if",
  "then",
  "else",
  "$ref",
]);

/**
 * 字段处理三档（对应夜里拨过的三个开关，但每一档都修成安全语义）：
 * - reject（开关全关的正确形态）：发现真正多余的字段就按字段名逐个驳回，
 *   不改动、不落库；通过的单与提交逐字段一致。
 * - strip（“只删”的正确形态）：仅删除“任何分支都没声明”的真多余字段，
 *   声明过的字段（含 id）一个不碰；删后重新校验，绝不可能存出空单。
 * - purge（“全删”的正确形态）：比 strip 更强，连没有 additionalProperties
 *   约束的开放对象里未登记的键也一并清理；删除集合同样来自全量声明闭包，
 *   并在删除后重验，杜绝“先把 id 抹掉再报缺 id”。
 */
const FIELD_POLICIES = Object.freeze({
  REJECT: "reject",
  STRIP: "strip",
  PURGE: "purge",
});

/**
 * format 两态：
 * - check：接入 ajv-formats 真校验 email 等格式；遇到没注册的 format 直接报错，
 *   绝不把“写着 format”当摆设。
 * - ignore：明确声明本层不校格式，schema 中的 format 关键字被移除并登记到
 *   ignoredFormats，报告里写清“格式未校验”。
 */
const FORMAT_MODES = Object.freeze({
  CHECK: "check",
  IGNORE: "ignore",
});

function joinPath(base, segment) {
  if (segment === undefined || segment === null || segment === "") return base || "";
  const escaped = String(segment).replace(/~/g, "~0").replace(/\//g, "~1");
  return base ? `${base}/${escaped}` : `/${escaped}`;
}

function isPlainObject(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function describeType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function truncate(value, max = 80) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text === undefined) return String(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function collectDefinitions(root) {
  const defs = new Map();
  for (const bucketName of ["$defs", "definitions"]) {
    const bucket = root[bucketName];
    if (bucket && typeof bucket === "object") {
      for (const [name, schema] of Object.entries(bucket)) {
        if (schema && typeof schema === "object") {
          defs.set(`#/$defs/${name}`, schema);
          defs.set(`#/definitions/${name}`, schema);
        }
      }
    }
  }
  return defs;
}

function collectFormatNames(schema, acc = []) {
  if (Array.isArray(schema)) {
    for (const item of schema) collectFormatNames(item, acc);
  } else if (schema && typeof schema === "object") {
    if (typeof schema.format === "string") acc.push(schema.format);
    for (const value of Object.values(schema)) {
      if (value && typeof value === "object") collectFormatNames(value, acc);
    }
  }
  return acc;
}

/**
 * 把原始 schema 预备成可执行计划。不修改调用方的 schema：所有节点都浅拷贝，
 * 子结构在重建时替换。
 */
function prepareSchema(root, formatMode) {
  const ignoreFormats = formatMode === FORMAT_MODES.IGNORE;
  const rules = new Map();
  const unionSites = [];
  const ignoredFormats = new Set();
  const defs = collectDefinitions(root);

  function ruleAt(path) {
    let rule = rules.get(path);
    if (!rule) {
      rule = {allowed: new Set(), patterns: [], closed: false};
      rules.set(path, rule);
    }
    return rule;
  }

  function transform(node, path) {
    if (typeof node === "boolean") return node;
    if (!node || typeof node !== "object") return node;

    const clone = {...node};
    const rule = ruleAt(path);

    // required 里列了但 properties 里没写的字段同样属于“已声明”，
    // 否则 purge 可能把必填字段误删（故事里“自己先抹掉 id”的根因之一）。
    if (Array.isArray(clone.required)) {
      for (const field of clone.required) rule.allowed.add(String(field));
    }

    if (clone.properties && typeof clone.properties === "object") {
      const properties = {};
      for (const [field, subSchema] of Object.entries(clone.properties)) {
        rule.allowed.add(field);
        properties[field] = transform(subSchema, joinPath(path, field));
      }
      clone.properties = properties;
    }

    if (clone.patternProperties && typeof clone.patternProperties === "object") {
      const patternProperties = {};
      for (const [pattern, subSchema] of Object.entries(clone.patternProperties)) {
        if (!rule.patterns.includes(pattern)) rule.patterns.push(pattern);
        patternProperties[pattern] = transform(subSchema, `${path}/*${pattern}*`);
      }
      clone.patternProperties = patternProperties;
    }

    if (clone.additionalProperties === false) {
      rule.closed = true;
      // 多余字段改由闭包检查逐字段点名，Ajv 不再产出 instancePath 为空的笼统错误。
      delete clone.additionalProperties;
    } else if (clone.additionalProperties && typeof clone.additionalProperties === "object") {
      clone.additionalProperties = transform(clone.additionalProperties, `${path}/*`);
    }

    for (const keyword of UNION_KEYWORDS) {
      if (Array.isArray(clone[keyword])) {
        const rawBranches = clone[keyword];
        const branches = rawBranches.map((branch) => transform(branch, path));
        unionSites.push({
          path,
          keyword,
          branches: branches.filter((branch) => typeof branch === "object" && branch !== null),
          branchRequired: rawBranches.map((branch) =>
            branch && typeof branch === "object" && Array.isArray(branch.required)
              ? branch.required.map(String)
              : []
          ),
        });
        // 公共校验 schema 不保留互斥分支：分支约束由 unionSites 逐分支独立执行，
        // 否则跨分支补齐的单子会被 oneOf 的“命中多个”误杀。
        delete clone.oneOf;
        delete clone.anyOf;
      }
    }

    if (Array.isArray(clone.allOf)) {
      clone.allOf = clone.allOf.map((branch) => transform(branch, path));
    }
    for (const conditional of ["if", "then", "else"]) {
      if (clone[conditional] && typeof clone[conditional] === "object") {
        clone[conditional] = transform(clone[conditional], path);
      }
    }

    if (typeof clone.$ref === "string" && defs.has(clone.$ref)) {
      transform(defs.get(clone.$ref), path);
    }

    if (ignoreFormats && typeof clone.format === "string") {
      ignoredFormats.add(clone.format);
      delete clone.format;
    }

    return clone;
  }

  const commonSchema = transform(root, "");
  return {
    commonSchema,
    rules,
    unionSites,
    ignoredFormats: [...ignoredFormats].sort(),
    allFormatNames: collectFormatNames(root).sort(),
  };
}

function patternMatches(pattern, key) {
  try {
    return new RegExp(pattern).test(key);
  } catch (_error) {
    return false;
  }
}

function isKnownKey(rule, key) {
  if (!rule) return true;
  if (rule.allowed.has(key)) return true;
  return rule.patterns.some((pattern) => patternMatches(pattern, key));
}

/** 找出所有“在封闭对象路径上、未被任何声明覆盖”的真多余字段。 */
function collectExtraIssues(data, rules) {
  const found = [];
  const walk = (value, path) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}/${index}`));
      return;
    }
    if (!isPlainObject(value)) return;
    const rule = rules.get(path);
    if (rule?.closed) {
      for (const key of Object.keys(value)) {
        if (!isKnownKey(rule, key)) {
          found.push({path: joinPath(path, key), field: key, objectPath: path});
        }
      }
    }
    for (const [key, child] of Object.entries(value)) {
      walk(child, joinPath(path, key));
    }
  };
  walk(data, "");
  return found;
}

/**
 * 按策略裁剪数据，返回新对象与被移除字段的完整路径列表。
 * strip 只删封闭路径上的真多余键；purge 在所有已建模对象路径上删未登记键。
 */
function pruneUnknown(data, rules, policy) {
  const removed = [];
  const walk = (value, path) => {
    if (Array.isArray(value)) return value.map((item, index) => walk(item, `${path}/${index}`));
    if (!isPlainObject(value)) return value;
    const rule = rules.get(path);
    const result = {};
    for (const [key, child] of Object.entries(value)) {
      const childPath = joinPath(path, key);
      const known = isKnownKey(rule, key);
      const shouldRemove =
        policy === FIELD_POLICIES.PURGE
          ? Boolean(rule) && !known
          : policy === FIELD_POLICIES.STRIP
            ? Boolean(rule?.closed) && !known
            : false;
      if (shouldRemove) {
        removed.push(childPath);
        continue;
      }
      result[key] = walk(child, childPath);
    }
    return result;
  };
  return {data: walk(data, ""), removed};
}

function getAtPath(data, path) {
  let current = data;
  for (const segment of path.split("/").filter(Boolean)) {
    const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isPlainObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

function makeIssue({path, field, rule, message, params = {}}) {
  return {path: path || "", field: field || "", rule, message, params};
}

function mapAjvError(error, basePath = "", rootData) {
  if (!error || COMPOSITE_KEYWORDS.has(error.keyword)) return null;
  const instancePath = error.instancePath || "";
  const params = error.params || {};
  const dataValue =
    error.data !== undefined
      ? error.data
      : rootData
        ? getAtPath(rootData, instancePath)
        : undefined;
  let path = basePath ? joinPath(basePath, instancePath.replace(/^\//, "")) : instancePath;
  let field = path.split("/").filter(Boolean).pop() || "";
  let message = error.message || `违反 ${error.keyword} 规则`;

  switch (error.keyword) {
    case "required": {
      const missing = String(params.missingProperty || "");
      path = joinPath(path.replace(new RegExp(`/${escapeRegExp(missing)}$`), ""), missing);
      field = missing;
      message = `缺少必填字段 "${missing}"：提交里没有这个字段（不是校验层删掉的）`;
      break;
    }
    case "additionalProperties": {
      const additional = String(params.additionalProperty || "");
      path = joinPath(basePath || instancePath, additional);
      field = additional;
      message = `多余字段 "${additional}"：该字段没有在任何分支的 properties/required 中声明`;
      break;
    }
    case "format": {
      const formatName = String(params.format || "");
      message = `格式校验不通过：字段 "${field || instancePath}" 的值 ${truncate(dataValue)} 不符合 "${formatName}" 格式（已真校验）`;
      break;
    }
    case "type": {
      message = `类型不合法：字段 "${field}" 要求 ${String(params.type || "")}，实际是 ${describeType(dataValue)}（值 ${truncate(dataValue)}）`;
      break;
    }
    case "enum": {
      message = `取值不在允许范围内：字段 "${field}" 的值 ${truncate(dataValue)}，允许 ${JSON.stringify(params.allowedValues)}`;
      break;
    }
    case "pattern": {
      message = `格式不匹配：字段 "${field}" 的值 ${truncate(dataValue)} 不满足模式 ${String(params.pattern || "")}`;
      break;
    }
    case "minimum":
    case "maximum":
    case "minLength":
    case "maxLength": {
      message = `约束不满足：字段 "${field}"（${error.keyword} ${JSON.stringify(params[error.keyword] ?? params.limit)}，实际 ${truncate(dataValue)}）`;
      break;
    }
    default:
      message = `${error.keyword}：${message}（字段 "${field}"）`;
  }

  return makeIssue({path, field, rule: error.keyword, message, params: {...params, value: dataValue}});
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectDeclaredFields(schema) {
  const fields = new Set();
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (node.properties && typeof node.properties === "object") {
      Object.keys(node.properties).forEach((key) => fields.add(key));
    }
    if (Array.isArray(node.required)) node.required.forEach((key) => fields.add(String(key)));
    for (const [key, value] of Object.entries(node)) {
      if (key === "properties") continue;
      visit(value);
    }
  };
  visit(schema);
  return fields;
}

/**
 * 任一分支的 required 组合被完整满足，union 必填就算通过；
 * 一组都不满足时，返回每个分支缺失字段的并集描述，用于点名。
 */
function evaluateUnionRequired(target, branchRequired) {
  if (!branchRequired.length) return {satisfied: true, missingByBranch: []};
  const missingByBranch = branchRequired.map((required) =>
    required.filter((field) => !(field in target) || target[field] === undefined)
  );
  const satisfied = missingByBranch.some((missing) => missing.length === 0);
  return {satisfied, missingByBranch};
}

function aggregateBranchErrors(perBranch, sitePath, rule) {
  const declarationCount = new Map();
  for (const entry of perBranch) {
    for (const field of entry.declares) {
      declarationCount.set(field, (declarationCount.get(field) || 0) + 1);
    }
  }
  const counters = new Map();
  for (const entry of perBranch) {
    const seenInBranch = new Set();
    for (const issue of entry.issues) {
      if (!issue || issue.rule === "required" || issue.rule === "additionalProperties") continue;
      if (!entry.declares.has(issue.field)) continue;
      const dedupeKey = `${issue.rule}|${issue.path}|${JSON.stringify(issue.params)}`;
      if (seenInBranch.has(dedupeKey)) continue;
      seenInBranch.add(dedupeKey);
      const key = `${issue.rule}|${issue.field}|${JSON.stringify(issue.params)}`;
      const existing = counters.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        const fullPath = sitePath ? joinPath(sitePath, issue.path.replace(/^\//, "")) : issue.path;
        counters.set(key, {
          count: 1,
          issue: makeIssue({...issue, path: fullPath}),
        });
      }
    }
  }
  const result = [];
  for (const entry of counters.values()) {
    const total = declarationCount.get(entry.issue.field) || 1;
    // 只有“所有声明了该字段的分支”都拒绝它的值，才判定为真不合法；
    // 不认识该字段的分支没有投票权（跨分支字段不再互相否决）。
    if (entry.count === total) {
      if (!rule || rule.allowed.has(entry.issue.field)) result.push(entry.issue);
    }
  }
  return result;
}

function dedupeIssues(issues) {
  const seen = new Set();
  const result = [];
  for (const issue of issues) {
    const key = `${issue.rule}|${issue.path}|${JSON.stringify(issue.params)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(issue);
  }
  return result;
}

function sortIssues(issues) {
  return issues.sort((a, b) =>
    a.path === b.path ? a.field.localeCompare(b.field) : a.path < b.path ? -1 : 1
  );
}

class OrderGuard {
  constructor(options = {}) {
    this.fieldPolicy = options.fieldPolicy || FIELD_POLICIES.REJECT;
    this.formatMode = options.formatMode || FORMAT_MODES.CHECK;
    if (!Object.values(FIELD_POLICIES).includes(this.fieldPolicy)) {
      throw new Error(`未知 fieldPolicy: ${this.fieldPolicy}`);
    }
    if (!Object.values(FORMAT_MODES).includes(this.formatMode)) {
      throw new Error(`未知 formatMode: ${this.formatMode}`);
    }
    this.ajv = new Ajv({allErrors: true, strict: false});
    if (this.formatMode === FORMAT_MODES.CHECK) {
      if (!addFormats) {
        throw new Error("formatMode=check 需要 ajv-formats 依赖，请在 order-guard 目录执行 npm install");
      }
      addFormats(this.ajv);
    }
    for (const [name, format] of Object.entries(options.formats || {})) {
      if (format instanceof RegExp) {
        this.ajv.addFormat(name, {type: "string", validate: format});
      } else {
        this.ajv.addFormat(name, format);
      }
    }
    this.compiledCache = new WeakMap();
  }

  /** 编译并缓存 schema（以 schema 对象为键，适合三万条回放只编译一次）。 */
  compile(schema) {
    const cached = this.compiledCache.get(schema);
    if (cached) return cached;

    const prepared = prepareSchema(schema, this.formatMode);

    if (this.formatMode === FORMAT_MODES.CHECK) {
      const missing = [...new Set(prepared.allFormatNames)].filter(
        (name) => !this.ajv.formats || !this.ajv.formats[name]
      );
      if (missing.length) {
        throw new Error(
          `schema 使用了未注册的 format：${missing.join(", ")}。` +
            "要么通过 options.formats 注册真校验器，要么显式设置 formatMode:\"ignore\" 声明本层不校格式；不允许静默跳过。"
        );
      }
    }

    const commonValidator = this.ajv.compile(prepared.commonSchema);
    const unionSites = prepared.unionSites.map((site) => ({
      ...site,
      branchValidators: site.branches.map((branch) => this.ajv.compile(branch)),
    }));

    const compiled = {
      schema,
      commonValidator,
      unionSites,
      rules: prepared.rules,
      ignoredFormats: prepared.ignoredFormats,
      allFormatNames: prepared.allFormatNames,
      formatValidationEnabled: this.formatMode === FORMAT_MODES.CHECK,
      fieldPolicy: this.fieldPolicy,
    };
    this.compiledCache.set(schema, compiled);
    return compiled;
  }

  validate(schema, data) {
    return this.validateCompiled(this.compile(schema), data);
  }

  /** 只跑检查、不做策略裁剪，返回去重排序后的全部问题。 */
  runChecks(compiled, data) {
    const issues = [];

    for (const extra of collectExtraIssues(data, compiled.rules)) {
      issues.push(
        makeIssue({
          path: extra.path,
          field: extra.field,
          rule: "additionalProperties",
          message: `多余字段 "${extra.field}"：该字段没有在任何分支的 properties/required 中声明`,
          params: {additionalProperty: extra.field, objectPath: extra.objectPath},
        })
      );
    }

    const copy = structuredClone(data);
    const commonOk = compiled.commonValidator(copy);
    if (!commonOk) {
      for (const error of compiled.commonValidator.errors || []) {
        const issue = mapAjvError(error, "", copy);
        if (issue) issues.push(issue);
      }
    }

    for (const site of compiled.unionSites) {
      const target = site.path === "" ? copy : getAtPath(copy, site.path);
      if (!isPlainObject(target)) continue;

      const unionRequired = evaluateUnionRequired(target, site.branchRequired);
      if (!unionRequired.satisfied) {
        const detail = unionRequired.missingByBranch
          .map((missing, index) => (missing.length ? `分支${index + 1}缺少 ${missing.map((f) => `"${f}"`).join("、")}` : `分支${index + 1}必填已满足`))
          .join("；");
        const missingFields = [...new Set(unionRequired.missingByBranch.flat())];
        issues.push(
          makeIssue({
            path: site.path,
            field: missingFields[0] || "",
            rule: "unionRequired",
            message: `订单未满足任何一个声明分支的必填组合：${detail}`,
            params: {missingByBranch: unionRequired.missingByBranch},
          })
        );
      }

      const perBranch = site.branchValidators.map((validator) => {
        const branchOk = validator(target);
        return {
          ok: branchOk,
          issues: (validator.errors || []).map((error) => mapAjvError(error, site.path, target)).filter(Boolean),
          declares: collectDeclaredFields(validator.schema),
        };
      });
      issues.push(...aggregateBranchErrors(perBranch, site.path, compiled.rules.get(site.path)));
    }

    return sortIssues(dedupeIssues(issues));
  }

  /**
   * 校验一条订单。
   * 返回 {valid, data, issues, removed, formatValidationEnabled, ignoredFormats}。
   * 任何策略下都不修改调用方传入的 data。
   */
  validateCompiled(compiled, data) {
    const issues = this.runChecks(compiled, data);
    const extraIssues = issues.filter((issue) => issue.rule === "additionalProperties");
    const contentIssues = issues.filter((issue) => issue.rule !== "additionalProperties");

    if (this.fieldPolicy === FIELD_POLICIES.REJECT) {
      if (issues.length) {
        return {
          valid: false,
          data: null,
          issues,
          removed: [],
          formatValidationEnabled: compiled.formatValidationEnabled,
          ignoredFormats: compiled.ignoredFormats,
        };
      }
      return {
        valid: true,
        // 通过即原样留存：与提交逐条一致，一个不多一个不少。
        data: structuredClone(data),
        issues: [],
        removed: [],
        formatValidationEnabled: compiled.formatValidationEnabled,
        ignoredFormats: compiled.ignoredFormats,
      };
    }

    // strip / purge：内容类错误（类型、必填、格式等）优先驳回，
    // 绝不靠删字段把真问题藏起来。
    if (contentIssues.length) {
      return {
        valid: false,
        data: null,
        issues,
        removed: [],
        formatValidationEnabled: compiled.formatValidationEnabled,
        ignoredFormats: compiled.ignoredFormats,
      };
    }

    const pruned = pruneUnknown(data, compiled.rules, this.fieldPolicy);
    const recheckIssues = this.runChecks(compiled, pruned.data);
    if (recheckIssues.length) {
      return {
        valid: false,
        data: null,
        issues: recheckIssues,
        removed: pruned.removed,
        formatValidationEnabled: compiled.formatValidationEnabled,
        ignoredFormats: compiled.ignoredFormats,
      };
    }

    return {
      valid: true,
      data: pruned.data,
      issues: [],
      removed: pruned.removed,
      extraIssues: extraIssues.map((issue) => ({path: issue.path, field: issue.field})),
      formatValidationEnabled: compiled.formatValidationEnabled,
      ignoredFormats: compiled.ignoredFormats,
    };
  }
}

module.exports = {
  OrderGuard,
  FIELD_POLICIES,
  FORMAT_MODES,
  prepareSchema,
  collectExtraIssues,
  pruneUnknown,
  mapAjvError,
  joinPath,
  isPlainObject,
};
