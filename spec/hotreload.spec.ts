import chai from "./chai"
import {
  HotReloadValidator,
  instancePathToField,
  toFormErrors,
  DefinitionMap,
} from "../lib/hotreload"
import Ajv from "../lib/ajv"
import {spawnSync} from "child_process"
import {writeFileSync, rmSync} from "fs"
import {tmpdir} from "os"
import {join} from "path"

const should = chai.should()
const {expect} = chai

interface Order {
  kind: string
  amount: number
  reason?: string
}

function refundToolSchema(): object {
  return {
    type: "object",
    properties: {
      kind: {type: "string"},
      amount: {$ref: "#/$defs/refundAmount"},
      reason: {type: "string"},
    },
    required: ["kind", "amount", "reason"],
  }
}

// Deterministic traffic generator: same seed always yields the same 30000 rows.
function generateTraffic(n: number): Order[] {
  let seed = 20261212
  const rand = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const traffic: Order[] = []
  for (let i = 0; i < n; i++) {
    const amount = Math.round(rand() * 20000) / 100 // 0 .. 200
    const order: Order = {kind: rand() > 0.5 ? "refund" : "sale", amount}
    if (rand() > 0.1) order.reason = "reason-" + i
    traffic.push(order)
  }
  return traffic
}

describe("HotReloadValidator", () => {
  describe("shared definition hot reload", () => {
    it("applies a pushed definition without restarting, within 1s", () => {
      const svc = new HotReloadValidator()
      svc.registerDefinition("refundAmount", {type: "number", minimum: 0.01})
      svc.registerTool("refund", refundToolSchema())

      const fiveYuan = {kind: "refund", amount: 5, reason: "r"}
      svc.validate("refund", fiveYuan).valid.should.equal(true)

      const result = svc.reloadDefinitions({refundAmount: {type: "number", minimum: 100}})

      result.failed.should.have.length(0)
      result.durationMs.should.be.below(1000)
      svc.validate("refund", fiveYuan).valid.should.equal(false)
    })

    it("replays 30000 rows identically to a fresh validator built on the new definition", () => {
      const traffic = generateTraffic(30000)
      const newDefs: DefinitionMap = {refundAmount: {type: "number", minimum: 100}}

      // Reference: a brand-new validator compiled straight from the new definition.
      const referenceAjv = new Ajv({allErrors: true})
      const referenceSchema = {...refundToolSchema(), $defs: newDefs}
      const referenceValidate = referenceAjv.compile(referenceSchema)

      const svc = new HotReloadValidator()
      svc.registerDefinition("refundAmount", {type: "number", minimum: 0.01})
      svc.registerTool("refund", refundToolSchema())
      svc.reloadDefinitions(newDefs)

      let blocked = 0
      traffic.forEach((order, i) => {
        const hot = svc.validate("refund", order)
        const expected = referenceValidate(order)
        hot.valid.should.equal(expected, `row ${i} mismatch`)
        if (!hot.valid) blocked++
      })

      // The 5-yuan style sub-threshold refunds must now be intercepted.
      blocked.should.be.above(0)
    })
  })

  describe("rebuild performance and stability", () => {
    const TOOL_COUNT = 400
    const COLD_START_LIMIT_MS = 200
    const FULL_REBUILD_LIMIT_MS = 120
    const ALL_AFFECTED_LIMIT_MS = 150 // worst case: every tool references the changed def
    const RUNS = 5

    function median(values: number[]): number {
      const sorted = [...values].sort((a, b) => a - b)
      return sorted[Math.floor(sorted.length / 2)]
    }

    function buildService(): HotReloadValidator {
      const svc = new HotReloadValidator({reloadTimeoutMs: FULL_REBUILD_LIMIT_MS})
      svc.registerDefinition("refundAmount", {type: "number", minimum: 0.01})
      for (let i = 0; i < TOOL_COUNT; i++) {
        svc.registerTool("tool-" + i, refundToolSchema())
      }
      return svc
    }

    // Warm up the JIT/compiler paths so timing reflects steady-state service
    // behaviour rather than first-run interpreter overhead.
    before(() => buildService())

    it("cold-compiles 400 tools under 200ms (median) with no crash", () => {
      const samples: number[] = []
      for (let run = 0; run < RUNS; run++) {
        const start = Date.now()
        const svc = buildService()
        samples.push(Date.now() - start)
        svc.listTools().should.have.length(TOOL_COUNT)
      }
      const result = median(samples)
      // eslint-disable-next-line no-console
      console.log(
        `cold start 400 tools median ${result}ms, runs ${samples} (limit ${COLD_START_LIMIT_MS})`
      )
      expect(result).to.be.below(COLD_START_LIMIT_MS)
    })

    it("rebuild of all 400 affected tools stays bounded (median), no 5xx, keeps serving", () => {
      const samples: number[] = []
      for (let run = 0; run < RUNS; run++) {
        const svc = buildService()
        const result = svc.reloadDefinitions({refundAmount: {type: "number", minimum: 50 + run}})
        result.failed.should.have.length(0)
        result.compiled.should.equal(TOOL_COUNT)
        samples.push(result.durationMs)
      }
      const elapsed = median(samples)
      // eslint-disable-next-line no-console
      console.log(
        `rebuild 400 tools median ${elapsed}ms, runs ${samples.map((n) =>
          n.toFixed(1)
        )} (limit ${ALL_AFFECTED_LIMIT_MS})`
      )
      expect(elapsed).to.be.below(ALL_AFFECTED_LIMIT_MS)
    })

    it("incrementally recompiles only tools referencing the changed definition", () => {
      const svc = buildService()
      const order = {kind: "refund", amount: 5, reason: "r"}

      // All tools reference refundAmount, so a content change recompiles all.
      const all = svc.reloadDefinitions({refundAmount: {type: "number", minimum: 100}})
      all.compiled.should.equal(TOOL_COUNT)
      all.skipped.should.equal(0)

      // An unrelated definition change recompiles nothing: zero-downtime path.
      svc.registerDefinition("other", {type: "string"})
      const none = svc.reloadDefinitions({other: {type: "string", maxLength: 10}})
      none.compiled.should.equal(0)
      none.skipped.should.equal(TOOL_COUNT)
      expect(none.durationMs).to.be.below(FULL_REBUILD_LIMIT_MS)

      // Process is alive and enforcement switched over for every tool.
      for (let i = 0; i < TOOL_COUNT; i++) {
        svc.validate("tool-" + i, order).valid.should.equal(false)
      }
    })

    it("hot-pushes one definition to the affected subset well under 120ms", () => {
      const AFFECTED = 50
      const unrelated = {
        type: "object",
        properties: {name: {type: "string"}},
        required: ["name"],
      }
      const svc = new HotReloadValidator({reloadTimeoutMs: FULL_REBUILD_LIMIT_MS})
      svc.registerDefinition("refundAmount", {type: "number", minimum: 1})
      for (let i = 0; i < TOOL_COUNT; i++) {
        svc.registerTool("tool-" + i, i < AFFECTED ? refundToolSchema() : unrelated)
      }
      svc.reloadDefinitions({refundAmount: {type: "number", minimum: 50}}) // warm up

      const samples: number[] = []
      for (let run = 0; run < RUNS; run++) {
        samples.push(
          svc.reloadDefinitions({refundAmount: {type: "number", minimum: 60 + run}}).durationMs
        )
      }
      const elapsed = median(samples)
      // eslint-disable-next-line no-console
      console.log(
        `hot push to ${AFFECTED}/${TOOL_COUNT} affected tools median ${elapsed.toFixed(
          1
        )}ms (limit ${FULL_REBUILD_LIMIT_MS})`
      )
      expect(elapsed).to.be.below(FULL_REBUILD_LIMIT_MS)
      svc.lastReload?.compiled.should.equal(AFFECTED)
      svc.lastReload?.skipped.should.equal(TOOL_COUNT - AFFECTED)
    })
  })

  describe("form-cell error mapping", () => {
    it("points $ref errors at the data cell, not at the internal $defs path", () => {
      const svc = new HotReloadValidator()
      svc.registerDefinition("refundAmount", {type: "number", minimum: 100})
      svc.registerTool("refund", refundToolSchema())

      const outcome = svc.validate("refund", {kind: "refund", amount: 5, reason: "r"})
      const amountError = outcome.formErrors.find((e) => e.field === "amount")

      should.exist(amountError)
      amountError?.keyword.should.equal("minimum")
      // Raw AJV schemaPath points into $defs; the mapped field stays on the form cell.
      outcome.errors?.[0].schemaPath.should.include("$defs")
    })

    it("a missing reason only flags the reason cell, never kind", () => {
      const svc = new HotReloadValidator()
      svc.registerDefinition("refundAmount", {type: "number", minimum: 100})
      svc.registerTool("refund", refundToolSchema())

      const outcome = svc.validate("refund", {kind: "refund", amount: 150})
      const fields = outcome.formErrors.map((e) => e.field)

      fields.should.include("reason")
      fields.should.not.include("kind")
    })

    it("maps instancePath JSON pointers to field paths", () => {
      instancePathToField("").should.equal("")
      instancePathToField("/amount").should.equal("amount")
      instancePathToField("/items/0/reason").should.equal("items[0].reason")
    })

    it("deduplicates to one actionable error per cell", () => {
      const errors = [
        {keyword: "type", instancePath: "/amount", schemaPath: "#/t", params: {}},
        {keyword: "minimum", instancePath: "/amount", schemaPath: "#/m", params: {}},
      ] as any
      toFormErrors(errors).should.have.length(1)
    })
  })

  describe("compile-time schema safety", () => {
    it("rejects a misspelled `require` keyword at compile time", () => {
      const svc = new HotReloadValidator()
      expect(() =>
        svc.registerTool("typo", {
          type: "object",
          require: ["a"],
          properties: {a: {type: "number"}},
        })
      ).to.throw(/unknown keyword: "require"/)
    })

    it("keeps the previous validator when a pushed definition fails to compile", () => {
      const svc = new HotReloadValidator()
      svc.registerDefinition("refundAmount", {type: "number", minimum: 100})
      svc.registerTool("refund", refundToolSchema())

      const result = svc.reloadDefinitions({refundAmount: {type: "number", minimum: "oops"}})

      result.failed.length.should.be.above(0)
      svc.validate("refund", {kind: "refund", amount: 5, reason: "r"}).valid.should.equal(false)
    })
  })

  describe("resident memory", () => {
    it("stays under 90MB resident at steady state and does not leak across reloads", function () {
      this.timeout(15000)
      // Measure in a bare Node process against the built dist: ts-node/mocha
      // resident heap (~100MB) would otherwise dwarf the service itself.
      const script = join(tmpdir(), `ajv-hotreload-mem-${process.pid}.js`)
      writeFileSync(
        script,
        `
        const {HotReloadValidator} = require(${JSON.stringify(require.resolve("../dist/ajv"))})
        const schema = ${JSON.stringify(refundToolSchema())}
        const svc = new HotReloadValidator()
        svc.registerDefinition("refundAmount", {type: "number", minimum: 0.01})
        for (let i = 0; i < 400; i++) svc.registerTool("tool-" + i, schema)
        global.gc()
        const steady = process.memoryUsage()
        for (let r = 0; r < 10; r++) {
          svc.reloadDefinitions({refundAmount: {type: "number", minimum: r}})
        }
        global.gc()
        const afterReload = process.memoryUsage()
        console.log(JSON.stringify({
          steadyRSSMB: steady.rss / 1048576,
          steadyHeapMB: steady.heapUsed / 1048576,
          heapMB: afterReload.heapUsed / 1048576,
          heapGrowthMB: (afterReload.heapUsed - steady.heapUsed) / 1048576,
        }))
        `
      )
      try {
        const proc = spawnSync(process.execPath, ["--expose-gc", script], {encoding: "utf8"})
        expect(proc.status, proc.stderr).to.equal(0)
        const usage = JSON.parse(proc.stdout.trim().split("\n").pop() as string)
        // eslint-disable-next-line no-console
        console.log(
          `400 tools -> steady RSS ${usage.steadyRSSMB.toFixed(
            1
          )}MB, heap ${usage.steadyHeapMB.toFixed(1)}MB; ` +
            `growth after 10 reloads ${usage.heapGrowthMB.toFixed(2)}MB`
        )
        // Resident footprint of the long-lived service stays under the 90MB budget.
        expect(usage.steadyRSSMB).to.be.below(90)
        // A genuine leak would grow the live heap on every reload; allow only
        // a small constant bookkeeping margin, not per-reload accumulation.
        expect(usage.heapGrowthMB).to.be.below(5)
      } finally {
        rmSync(script, {force: true})
      }
    })
  })
})
