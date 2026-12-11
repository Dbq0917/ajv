import Ajv, {Options} from "../ajv"
import type {AnySchemaObject, ErrorObject, ValidateFunction} from "../types"
import {toFormErrors, FormError} from "./errors"

export interface DefinitionMap {
  [name: string]: AnySchemaObject
}

export interface ToolMap {
  [toolId: string]: AnySchemaObject | undefined
}

export interface HotReloadOptions {
  /** AJV options. Strict schema validation is forced on so misspelled
   *  keywords (e.g. `require` instead of `required`) fail at compile time. */
  ajvOptions?: Options
  /** Soft cap for a reload, in milliseconds. A slower reload is reported via
   *  `timedOut` but never throws or crashes the process. */
  reloadTimeoutMs?: number
}

export interface ReloadFailure {
  toolId: string
  error: Error
}

export interface ReloadResult {
  /** Wall-clock time of the reload (ms). */
  durationMs: number
  /** Number of validators that were (re)compiled in this reload. */
  compiled: number
  /** Number of tools that were skipped because they do not use a changed
   *  definition (incremental invalidation). */
  skipped: number
  /** Tool ids that failed to compile; the previous validator stays active. */
  failed: ReloadFailure[]
  /** True when the reload exceeded `reloadTimeoutMs`. */
  timedOut: boolean
}

export interface ValidationOutcome {
  valid: boolean
  /** Raw AJV errors of the active validator. */
  errors: ErrorObject[] | null
  /** Errors mapped to the owning form cell, one per cell. */
  formErrors: FormError[]
}

const STRICT_DEFAULTS: Options = {
  allErrors: true,
  strict: true,
  strictSchema: true,
}

/**
 * Deep-clone a plain JSON-compatible value.
 *
 * @param {T} value - the value to clone
 * @returns {T} an independent deep copy
 */
function clone<T>(value: T): T {
  if (typeof structuredClone == "function") return structuredClone(value)
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * Collect the shared-definition names referenced by a schema via local
 * `$ref: "#/$defs/<name>..."`. Used for incremental invalidation.
 *
 * @param {AnySchemaObject} schema - the tool schema to inspect
 * @returns {Set<string>} the shared-definition names it references
 */
function referencedDefinitions(schema: AnySchemaObject): Set<string> {
  const refs = new Set<string>()
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    if (!node || typeof node !== "object") return
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string") {
        const match = /^#\/\$defs\/([^/]+)/.exec(value)
        if (match) refs.add(match[1])
      } else {
        walk(value)
      }
    }
  }
  walk(schema)
  return refs
}

/**
 * Long-lived validation service supporting hot reload of shared definitions
 * without restarting the process.
 *
 * Each reload builds a fresh {@link Ajv} generation. Only tools referencing a
 * changed definition are recompiled (incremental invalidation); untouched
 * validators are carried over and keep serving with zero downtime. On success
 * the new generation is swapped in atomically and the previous one (including
 * its codegen scope, which otherwise grows without bound) is released for
 * garbage collection. A failed compilation leaves the previous generation
 * fully active, so a bad push never blanks enforcement or crashes the process.
 */
export class HotReloadValidator {
  private ajv: Ajv
  private readonly reloadTimeoutMs: number
  private tools: {[toolId: string]: AnySchemaObject} = {}
  private definitions: DefinitionMap = {}
  private validators = new Map<string, ValidateFunction>()
  private dependencies = new Map<string, Set<string>>()
  lastReload: ReloadResult | undefined

  /**
   * Create the service.
   *
   * @param {HotReloadOptions} options - AJV and reload-timing options
   */
  constructor(options: HotReloadOptions = {}) {
    this.reloadTimeoutMs = options.reloadTimeoutMs ?? 1000
    this.ajv = this.newAjv(options.ajvOptions)
  }

  /**
   * Register (or replace) a tool schema and compile it immediately.
   *
   * @param {string} toolId - stable identifier of the tool
   * @param {AnySchemaObject} schema - JSON Schema (without the shared `$defs` block)
   * @returns {ValidateFunction} the compiled validator
   */
  registerTool(toolId: string, schema: AnySchemaObject): ValidateFunction {
    this.tools[toolId] = clone(schema)
    this.dependencies.set(toolId, referencedDefinitions(this.tools[toolId]))
    const validator = this.compileTool(this.ajv, toolId)
    this.validators.set(toolId, validator)
    return validator
  }

  /**
   * Register (or replace) a shared definition, e.g. a refund amount rule.
   *
   * @param {string} name - definition name referenced as `#/$defs/<name>`
   * @param {AnySchemaObject} definition - the definition schema
   */
  registerDefinition(name: string, definition: AnySchemaObject): void {
    this.definitions[name] = clone(definition)
  }

  /**
   * List every registered tool id.
   *
   * @returns {string[]} the tool ids
   */
  listTools(): string[] {
    return Object.keys(this.tools)
  }

  /**
   * Get the active validator for a tool.
   *
   * @param {string} toolId - the tool identifier
   * @returns {ValidateFunction} its current validator
   */
  getValidator(toolId: string): ValidateFunction {
    const validator = this.validators.get(toolId)
    if (!validator) throw new Error(`unknown tool "${toolId}"`)
    return validator
  }

  /**
   * Validate a document against a tool and map errors to form cells.
   *
   * @param {string} toolId - the tool identifier
   * @param {unknown} data - the document to validate
   * @returns {ValidationOutcome} validity plus raw and form-cell errors
   */
  validate(toolId: string, data: unknown): ValidationOutcome {
    const validator = this.getValidator(toolId)
    const valid = validator(data)
    const errors = validator.errors ?? null
    return {valid, errors, formErrors: toFormErrors(errors)}
  }

  /**
   * Push new shared definitions. Only tools referencing a definition whose
   * content actually changed are recompiled; the rest keep serving untouched.
   *
   * @param {DefinitionMap} nextDefinitions - the replacement definitions
   * @returns {ReloadResult} timing, counts and per-tool failures
   */
  reloadDefinitions(nextDefinitions: DefinitionMap): ReloadResult {
    const start = nowMs()
    const incoming = clone(nextDefinitions)
    const changed = this.changedDefinitionNames(incoming)
    const affected = this.toolsAffectedBy(changed)
    return this.rebuild(affected, start, () => {
      this.definitions = {...this.definitions, ...incoming}
    })
  }

  /**
   * Push replacement tool schemas and recompile those tools only.
   *
   * @param {ToolMap} nextTools - map of tool id to replacement schema
   * @returns {ReloadResult} timing, counts and per-tool failures
   */
  reloadTools(nextTools: ToolMap): ReloadResult {
    const start = nowMs()
    const affected: string[] = []
    const previousTools = {...this.tools}
    const previousDependencies = new Map(this.dependencies)
    for (const [toolId, schema] of Object.entries(nextTools)) {
      if (!schema) continue
      this.tools[toolId] = clone(schema)
      this.dependencies.set(toolId, referencedDefinitions(this.tools[toolId]))
      affected.push(toolId)
    }
    const result = this.rebuild(affected, start)
    if (result.failed.length) {
      this.tools = previousTools
      this.dependencies = previousDependencies
    }
    return result
  }

  /**
   * Build a new generation on a fresh {@link Ajv} instance. Only `affected`
   * tools are recompiled; validators of untouched tools are carried over. On
   * success the new instance is swapped in atomically, releasing the previous
   * generation. On failure the state is rolled back and the previous
   * generation keeps serving.
   *
   * @param {string[]} affected - tool ids that must be recompiled
   * @param {number} start - reload start timestamp in milliseconds
   * @param {Function} [applyState] - optional state mutation applied first
   * @returns {ReloadResult} timing, counts and per-tool failures
   */
  private rebuild(affected: string[], start: number, applyState?: () => void): ReloadResult {
    const previousDefinitions = this.definitions
    applyState?.()
    const nextAjv = this.newAjv()
    const nextValidators = new Map(this.validators)
    const failed: ReloadFailure[] = []

    for (const toolId of affected) {
      try {
        nextValidators.set(toolId, this.compileTool(nextAjv, toolId))
      } catch (error) {
        failed.push({toolId, error: error as Error})
      }
    }

    if (failed.length === 0) {
      this.ajv = nextAjv
      this.validators = nextValidators
      return this.recordReload(
        start,
        affected.length,
        this.listTools().length - affected.length,
        failed
      )
    }
    this.definitions = previousDefinitions
    return this.recordReload(start, 0, this.listTools().length, failed)
  }

  /**
   * Find definitions whose content differs from the active generation.
   *
   * @param {DefinitionMap} incoming - candidate replacement definitions
   * @returns {Set<string>} names of definitions that changed
   */
  private changedDefinitionNames(incoming: DefinitionMap): Set<string> {
    const changed = new Set<string>()
    for (const [name, definition] of Object.entries(incoming)) {
      if (JSON.stringify(definition) !== JSON.stringify(this.definitions[name])) {
        changed.add(name)
      }
    }
    return changed
  }

  /**
   * Select tools that reference at least one of the changed definitions.
   *
   * @param {Set<string>} definitionNames - names of changed definitions
   * @returns {string[]} ids of tools that must be recompiled
   */
  private toolsAffectedBy(definitionNames: Set<string>): string[] {
    return Object.keys(this.tools).filter((toolId) => {
      const deps = this.dependencies.get(toolId)
      if (!deps) return false
      for (const name of definitionNames) if (deps.has(name)) return true
      return false
    })
  }

  /**
   * Compile one tool on a given instance.
   *
   * @param {Ajv} ajv - the target Ajv instance
   * @param {string} toolId - the tool identifier
   * @returns {ValidateFunction} the compiled validator
   */
  private compileTool(ajv: Ajv, toolId: string): ValidateFunction {
    return ajv.compile(this.materialize(toolId))
  }

  /**
   * Inject the current shared `$defs` into a tool's schema.
   *
   * @param {string} toolId - the tool identifier
   * @returns {AnySchemaObject} a schema carrying the active definitions
   */
  private materialize(toolId: string): AnySchemaObject {
    const merged = clone(this.tools[toolId])
    merged.$defs = {...clone(this.definitions), ...(merged.$defs ?? {})}
    return merged
  }

  /**
   * Build and store the reload result.
   *
   * @param {number} start - reload start timestamp in milliseconds
   * @param {number} compiled - number of validators recompiled
   * @param {number} skipped - number of validators left untouched
   * @param {ReloadFailure[]} failed - per-tool compilation failures
   * @returns {ReloadResult} the assembled reload result
   */
  private recordReload(
    start: number,
    compiled: number,
    skipped: number,
    failed: ReloadFailure[]
  ): ReloadResult {
    const durationMs = nowMs() - start
    const result: ReloadResult = {
      durationMs,
      compiled,
      skipped,
      failed,
      timedOut: durationMs > this.reloadTimeoutMs,
    }
    this.lastReload = result
    return result
  }

  /**
   * Construct a fresh Ajv instance with strict defaults.
   *
   * @param {Options} [extra] - caller-supplied AJV options
   * @returns {Ajv} the configured instance
   */
  private newAjv(extra: Options = {}): Ajv {
    return new Ajv({...STRICT_DEFAULTS, ...extra})
  }
}

/**
 * Monotonic millisecond timer, using high-resolution time when available.
 *
 * @returns {number} elapsed milliseconds from an arbitrary origin
 */
function nowMs(): number {
  if (typeof process != "undefined" && typeof process.hrtime == "function") {
    const hr = process.hrtime()
    return hr[0] * 1000 + hr[1] / 1e6
  }
  return Date.now()
}
