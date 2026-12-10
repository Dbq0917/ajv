"use strict";

const fs = require("fs");
const {runScenarios} = require("./scenarios");
const {runReplay} = require("./replay");
const {OrderGuard} = require("./order-validator");

function printHelp() {
  process.stdout.write(
    [
      "order-guard CLI",
      "",
      "用法：",
      "  node src/cli.js scenarios                 运行故事全部场景断言并打印证据",
      "  node src/cli.js replay [选项]             三万条老单回放 + 金标比对 + 计时",
      "    --count N            回放条数（默认 30000）",
      "    --seed N             随机种子（默认 20261210）",
      "    --update-golden      重新生成 replay/golden-verdicts.jsonl",
      "    --out DIR            报告输出目录（默认 out/）",
      "  node src/cli.js validate --schema F --data D",
      "                         用 JSON schema 文件校验一条 JSON 数据，打印结果",
      "",
      "也可以直接：npm test / npm run scenarios / npm run replay / npm run verify",
    ].join("\n") + "\n"
  );
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return {flags, positional};
}

function runValidate(flags) {
  if (!flags.schema || !flags.data) {
    printHelp();
    process.exitCode = 2;
    return;
  }
  const schema = JSON.parse(fs.readFileSync(flags.schema, "utf8"));
  const data = JSON.parse(fs.readFileSync(flags.data, "utf8"));
  const guard = new OrderGuard({
    fieldPolicy: flags.policy || "reject",
    formatMode: flags["format-mode"] || "check",
  });
  const result = guard.validate(schema, data);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.valid ? 0 : 1;
}

function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const {flags} = parseFlags(argv.slice(1));

  if (!command || command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }
  if (command === "scenarios") {
    const result = runScenarios();
    process.stdout.write(`${result.lines.join("\n")}\n`);
    return;
  }
  if (command === "replay") {
    const report = runReplay({
      count: flags.count ? Number(flags.count) : undefined,
      seed: flags.seed ? Number(flags.seed) : undefined,
      updateGolden: Boolean(flags["update-golden"]),
      outDir: flags.out,
    });
    process.stdout.write(fs.readFileSync(report.artifacts.reportTxt, "utf8"));
    process.exitCode = report.gates.allPass ? 0 : 1;
    return;
  }
  if (command === "validate") {
    runValidate(flags);
    return;
  }
  process.stderr.write(`未知命令：${command}\n`);
  printHelp();
  process.exitCode = 2;
}

main();
