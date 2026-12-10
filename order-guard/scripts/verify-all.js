"use strict";

const {spawnSync} = require("child_process");
const path = require("path");

const pkgRoot = path.join(__dirname, "..");

function runStep(title, command, args) {
  process.stdout.write(`\n########## ${title} ##########\n`);
  const result = spawnSync(command, args, {
    cwd: pkgRoot,
    stdio: "inherit",
    env: {...process.env, FORCE_COLOR: "0"},
  });
  if (result.status !== 0) {
    process.stderr.write(`\n[verify-all] 步骤失败：${title}（exit=${result.status}）\n`);
    process.exit(result.status || 1);
  }
}

// 1) 内置 node:test 套件（单元/边界/交叉判定/三万条金标与性能门）
runStep("单元与回放测试 node --test", process.execPath, [
  "--test",
  "test/order-validator.test.js",
  "test/replay-golden.test.js",
]);

// 2) 故事里的全部场景断言（三开关、命名报错、真格式、往返一致）
runStep("故事场景核对 scenarios", process.execPath, ["src/cli.js", "scenarios"]);

// 3) 三万条老单回放 + 金标 + 计时 + 产物
runStep("三万条回放 replay", process.execPath, ["src/cli.js", "replay"]);

process.stdout.write(
  "\n============================================================\n" +
    " ORDER-GUARD VERIFY ALL PASSED\n" +
    " 测试套件、故事场景、30000 条金标回放与性能门全部通过。\n" +
    " 报告：order-guard/out/replay-report.txt\n" +
    "============================================================\n"
);
