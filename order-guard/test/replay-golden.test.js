"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {runReplay, writeGolden, GOLDEN_PATH} = require("../src/replay");

test("金标文件存在且为 30000 条", () => {
  assert.ok(fs.existsSync(GOLDEN_PATH), "先运行 npm run golden 生成金标");
  const lines = fs.readFileSync(GOLDEN_PATH, "utf8").trim().split("\n");
  assert.equal(lines.length, 30000);
});

test("三万条回放：判定与金标一处不差、往返一致、无空存储", () => {
  const report = runReplay({count: 30000});
  assert.equal(report.totals.processed, 30000);
  assert.equal(report.golden.exact, true, JSON.stringify(report.golden.mismatches.slice(0, 3), null, 2));
  assert.equal(report.golden.mismatches.length, 0);
  assert.equal(report.roundTrip.mismatches, 0);
  assert.equal(report.roundTrip.emptyStored, 0);
  assert.equal(report.gates.everyBlockedNamed, true);
  assert.ok(report.totals.rejected > 0, "应确实拦截了注入的故障单");
  assert.ok(report.totals.accepted > 20000, "绝大多数老单应通过");
});

test("性能门：三万条 40 秒内，基准 p99 单份 ≤ 2ms", () => {
  const report = runReplay({count: 30000});
  assert.ok(report.timing.wallMs <= 40000, `回放耗时 ${report.timing.wallMs}ms 超 40s`);
  assert.ok(report.bench.p99Ms <= 2, `基准 p99=${report.bench.p99Ms}ms 超 2ms`);
  // 流式回放含生成/克隆/错误映射与整机调度噪声，给宽松 sanity 上界；硬指标看稳态基准。
  assert.ok(report.timing.perRecord.p99Ms <= 10, `回放 p99=${report.timing.perRecord.p99Ms}ms 异常偏高`);
  assert.ok(report.timing.within2msPct >= 95, `单份≤2ms 占比 ${report.timing.within2msPct}% 过低`);
});

test("拦截明细文件每条都有字段+规则+原因，且数量与报告一致", () => {
  const report = runReplay({count: 30000});
  const blockedPath = path.join(__dirname, "..", "out", "blocked-orders.jsonl");
  const lines = fs.readFileSync(blockedPath, "utf8").trim().split("\n");
  assert.equal(lines.length, report.totals.rejected);
  for (const line of lines) {
    const record = JSON.parse(line);
    assert.ok(record.id);
    assert.ok(Array.isArray(record.issues) && record.issues.length >= 1);
    for (const issue of record.issues) {
      assert.ok(issue.rule);
      assert.ok(issue.message);
      if (issue.rule !== "unionRequired") assert.ok(issue.field, `${record.id} 的 ${issue.rule} 缺字段名`);
    }
  }
});

test("writeGolden 可重新生成且 oracle 与标签一致", () => {
  const result = writeGolden(300, 999);
  assert.equal(result.count, 300);
  const lines = fs.readFileSync(result.path, "utf8").trim().split("\n");
  assert.equal(lines.length, 300);
  // 恢复标准金标，避免影响其它测试读取
  writeGolden(30000, 20261210);
});
