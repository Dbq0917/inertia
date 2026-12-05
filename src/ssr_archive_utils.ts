/*
 * @adonisjs/inertia
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import { createHash } from 'node:crypto'

import type { SsrArchiveKeyInput, SsrRenderSnapshot } from './types.ts'

/**
 * Separator used inside archive keys. A NUL character cannot appear in page
 * components or build numbers, so the three key segments stay unambiguous.
 */
export const SSR_ARCHIVE_KEY_SEPARATOR = '\u0000'

/**
 * Canonical JSON serialization with object keys sorted, so the same parameters
 * produce the same digest regardless of insertion order. Page props are a JSON
 * contract; dates and maps are normalized deterministically.
 */
export function stableStringify(value: unknown): string {
  return canonicalize(value)
}

function canonicalize(value: unknown): string {
  if (value === undefined || value === null) {
    return 'null'
  }
  const type = typeof value
  if (type === 'string') {
    return JSON.stringify(value)
  }
  if (type === 'number' || type === 'boolean' || type === 'bigint') {
    return JSON.stringify(String(value))
  }
  if (type === 'function' || type === 'symbol') {
    return 'null'
  }
  if (value instanceof Date) {
    return JSON.stringify({ $date: value.toISOString() })
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`
  }
  if (value instanceof Map) {
    const pairs = [...value.entries()].sort(([keyA], [keyB]) =>
      String(keyA) < String(keyB) ? -1 : String(keyA) > String(keyB) ? 1 : 0
    )
    return `{${pairs.map(([key, item]) => `${JSON.stringify(String(key))}:${canonicalize(item)}`).join(',')}}`
  }
  if (type === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(',')}}`
  }
  return 'null'
}

/**
 * Returns a stable sha256 digest of the render parameters.
 */
export function hashSsrParams(params: unknown): string {
  return createHash('sha256').update(stableStringify(params)).digest('hex')
}

/**
 * Builds the archive key from the page component, the build number and a
 * digest of the render parameters.
 */
export function createSsrCacheKey(input: SsrArchiveKeyInput): string {
  return [input.component, String(input.build), hashSsrParams(input.params)].join(
    SSR_ARCHIVE_KEY_SEPARATOR
  )
}

/**
 * Validates an archived render result against the SSR contract. Entries that
 * do not match (for example a legacy record whose field structure changed
 * after a new package) are treated as corrupt and discarded entirely.
 */
export function isValidSsrRenderResult(value: unknown): value is SsrRenderSnapshot {
  if (!value || typeof value !== 'object') {
    return false
  }
  const result = value as Record<string, unknown>
  return (
    typeof result.body === 'string' &&
    Array.isArray(result.head) &&
    result.head.every((item) => typeof item === 'string')
  )
}
