# 任务交付入口：order-guard

本任务的修复与可执行验收全部在 `order-guard/` 子项目中，未改动 Ajv 的 `lib/` 源码。

一键验收（依赖已安装在 `order-guard/node_modules`，无需联网）：

```bash
cd /home/feedback/feedback/uidreczz28jTPT6g2Ny/order-guard && npm run verify
```

该命令依次运行 `node --test test/`、故事场景断言（39 条）和 30000 条老单金标回放，
全部通过才以退出码 0 结束。关键产物：

- `order-guard/README.md`：三开关语义、格式两态、接口与复跑说明；
- `order-guard/out/replay-report.txt`：三万条回放的判定分布、金标比对、往返一致性与耗时门；
- `order-guard/out/blocked-orders.jsonl`：每条被拦老单的订单号、字段路径、规则与原因；
- `order-guard/replay/golden-verdicts.jsonl`：冻结的 30000 条历史判定金标。

单独运行：`cd order-guard && npm test`、`npm run scenarios`、`npm run replay`。
