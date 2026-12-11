import type {ErrorObject} from "../types"

/**
 * A validation error mapped to the form cell that owns the value.
 * `field` is the dot/bracket path relative to the validated document
 * (e.g. "amount", "items[0].reason"), "" means the whole form.
 */
export interface FormError {
  field: string
  keyword: string
  message: string
  instancePath: string
}

/**
 * Convert a JSON Pointer (AJV `instancePath`) into a dot/bracket field path.
 *
 * @param {string} instancePath - JSON Pointer from an AJV error
 * @returns {string} dot/bracket path relative to the validated document
 */
export function instancePathToField(instancePath: string): string {
  if (!instancePath) return ""
  const segments = instancePath.split("/").slice(1)
  let field = ""
  for (const raw of segments) {
    const segment = raw.replace(/~1/g, "/").replace(/~0/g, "~")
    field += /^\d+$/.test(segment) ? `[${segment}]` : `${field ? "." : ""}${segment}`
  }
  return field
}

/**
 * Convert AJV errors into one {@link FormError} per form cell.
 *
 * Two problems from the on-call incident are fixed here:
 *  - errors produced inside a shared `$defs` block keep pointing at the *data*
 *    cell (`instancePath`), never at the internal `schemaPath`, so the
 *    front-end lookup table (which only has form columns) always resolves them;
 *  - `allErrors` reports every failing keyword on the same cell. A single
 *    actionable error per cell keeps the UI from flagging unrelated controls
 *    (e.g. missing `reason` no longer also paints `kind`).
 *
 * @param {ErrorObject[]} [errors] - raw AJV errors, or null when it passed
 * @param {Object} [options] - `onePerField` keeps the first error per cell
 * @returns {FormError[]} form-cell errors in report order
 */
export function toFormErrors(
  errors: ErrorObject[] | null | undefined,
  options: {onePerField?: boolean} = {}
): FormError[] {
  if (!errors) return []
  const {onePerField = true} = options
  const result: FormError[] = []
  const seen = new Set<string>()
  for (const err of errors) {
    const field = resolveField(err)
    if (onePerField) {
      if (seen.has(field)) continue
      seen.add(field)
    }
    result.push({
      field,
      keyword: err.keyword,
      message: err.message || err.keyword,
      instancePath: err.instancePath,
    })
  }
  return result
}

/**
 * Resolve the owning form cell. Most keywords use `instancePath`, but
 * `required`/`propertyNames` describe a property name carried in `params`,
 * so the error must land on that specific cell instead of the parent object.
 *
 * @param {ErrorObject} err - a single AJV error object
 * @returns {string} dot/bracket path of the owning cell
 */
function resolveField(err: ErrorObject): string {
  const params = err.params as {missingProperty?: unknown; propertyName?: unknown}
  if (err.keyword === "required" && typeof params.missingProperty == "string") {
    return joinField(instancePathToField(err.instancePath), params.missingProperty)
  }
  if (err.keyword === "propertyNames" && typeof params.propertyName == "string") {
    return joinField(instancePathToField(err.instancePath), params.propertyName)
  }
  return instancePathToField(err.instancePath)
}

/**
 * Join a parent field path with a property segment.
 *
 * @param {string} parent - dot/bracket path of the parent object
 * @param {string} segment - the child property name
 * @returns {string} the combined field path
 */
function joinField(parent: string, segment: string): string {
  return parent ? `${parent}.${segment}` : segment
}

/**
 * Filter mapped errors down to those owned by one form cell.
 *
 * @param {ErrorObject[]} [errors] - raw AJV errors, or null when it passed
 * @param {string} field - dot/bracket field path to keep
 * @returns {FormError[]} the form errors on that cell
 */
export function errorsForField(
  errors: ErrorObject[] | null | undefined,
  field: string
): FormError[] {
  return toFormErrors(errors, {onePerField: false}).filter((err) => err.field === field)
}
