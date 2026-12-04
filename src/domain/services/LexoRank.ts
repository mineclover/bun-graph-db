import { ValidationException } from '@/shared/exceptions/DomainException.js'

/**
 * ASCII byte-ordered base-62 alphabet ('0'..'9' < 'A'..'Z' < 'a'..'z')
 * matching PostgreSQL `COLLATE "C"` and SQLite `COLLATE BINARY`.
 */
export const LEXORANK_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
export const LEXORANK_MAX_LENGTH = 128

const BASE = LEXORANK_ALPHABET.length
const MID_CHAR = 'U'
const RANK_KEY_REGEX = /^[0-9a-zA-Z]{1,128}$/

const CHAR_INDEX = new Map<string, number>(
  Array.from(LEXORANK_ALPHABET).map((ch, index) => [ch, index]),
)

export function isValidRankKey(key: string): boolean {
  return typeof key === 'string' && RANK_KEY_REGEX.test(key)
}

/**
 * Pure ASCII code-point comparison (`COLLATE "C"` / `COLLATE BINARY`),
 * never `localeCompare`.
 */
export function compareRankKeys(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

function charIdx(ch: string): number {
  const index = CHAR_INDEX.get(ch)
  if (index === undefined) {
    throw new ValidationException(`Invalid LexoRank character '${ch}'`, {
      field: 'rank_key',
    })
  }
  return index
}

function rankAfter(prev: string): string {
  for (let i = 0; i < prev.length; i += 1) {
    const pIdx = charIdx(prev[i] ?? '0')
    if (pIdx < BASE - 1) {
      const mid = Math.floor((pIdx + BASE) / 2)
      const candidate = `${prev.slice(0, i)}${LEXORANK_ALPHABET[mid]}`
      if (candidate.length <= LEXORANK_MAX_LENGTH && compareRankKeys(prev, candidate) < 0) {
        return candidate
      }
    }
  }
  const appended = `${prev}${MID_CHAR}`
  if (appended.length > LEXORANK_MAX_LENGTH) {
    throw new ValidationException(
      'Rank key exceeded maximum length (128); call rebalanceTrackRanks to compact track keys',
      { field: 'rank_key' },
    )
  }
  return appended
}

function rankBefore(next: string): string {
  let prefix = ''
  for (let i = 0; i < next.length; i += 1) {
    const nIdx = charIdx(next[i] ?? '0')
    if (nIdx > 1) {
      const mid = Math.floor(nIdx / 2)
      const candidate = `${prefix}${LEXORANK_ALPHABET[mid]}`
      if (candidate.length <= LEXORANK_MAX_LENGTH) {
        return candidate
      }
    }
    if (nIdx === 1) {
      const candidate = `${prefix}0${MID_CHAR}`
      if (candidate.length > LEXORANK_MAX_LENGTH) {
        throw new ValidationException(
          'Rank key exceeded maximum length (128); call rebalanceTrackRanks to compact track keys',
          { field: 'rank_key' },
        )
      }
      return candidate
    }
    prefix += '0'
  }

  throw new ValidationException(
    `Cannot insert rank before boundary key '${next}'; call rebalanceTrackRanks to compact track keys`,
    { field: 'rank_key', next },
  )
}

/**
 * Generates an ASCII-ordered LexoRank string strictly between `prev` and `next`.
 */
export function generateRankBetween(prev?: string | null, next?: string | null): string {
  const normalizedPrev = prev?.trim() || undefined
  const normalizedNext = next?.trim() || undefined

  if (normalizedPrev !== undefined && !isValidRankKey(normalizedPrev)) {
    throw new ValidationException(`Invalid previous rank_key '${normalizedPrev}'`, {
      field: 'rank_key',
    })
  }
  if (normalizedNext !== undefined && !isValidRankKey(normalizedNext)) {
    throw new ValidationException(`Invalid next rank_key '${normalizedNext}'`, {
      field: 'rank_key',
    })
  }

  if (!normalizedPrev && !normalizedNext) {
    return MID_CHAR
  }
  if (normalizedPrev && !normalizedNext) {
    return rankAfter(normalizedPrev)
  }
  if (!normalizedPrev && normalizedNext) {
    return rankBefore(normalizedNext)
  }

  const left = normalizedPrev as string
  const right = normalizedNext as string
  if (compareRankKeys(left, right) >= 0) {
    throw new ValidationException(
      `Previous rank_key '${left}' must be strictly less than next rank_key '${right}'`,
      { field: 'rank_key', prev: left, next: right },
    )
  }

  let prefix = ''
  let divergedFromNext = false

  for (let i = 0; i < LEXORANK_MAX_LENGTH; i += 1) {
    const pIdx = i < left.length ? charIdx(left[i] ?? '0') : -1

    if (divergedFromNext) {
      if (pIdx === -1) {
        const candidate = `${prefix}${MID_CHAR}`
        if (candidate.length <= LEXORANK_MAX_LENGTH) return candidate
        break
      }
      if (pIdx < BASE - 1) {
        const mid = Math.floor((pIdx + BASE) / 2)
        const candidate = `${prefix}${LEXORANK_ALPHABET[mid]}`
        if (candidate.length <= LEXORANK_MAX_LENGTH) return candidate
        break
      }
      prefix += LEXORANK_ALPHABET[BASE - 1]
      continue
    }

    const nIdx = i < right.length ? charIdx(right[i] ?? '0') : BASE

    if (pIdx === -1 && nIdx === 0) {
      if (i + 1 < right.length) {
        prefix += '0'
        continue
      }
      throw new ValidationException(
        `Cannot insert rank between '${left}' and '${right}'; call rebalanceTrackRanks to compact track keys`,
        { field: 'rank_key', prev: left, next: right },
      )
    }

    if (nIdx - pIdx > 1) {
      if (pIdx === -1 && nIdx === 1) {
        prefix += '0'
        divergedFromNext = true
        continue
      }
      const lower = pIdx === -1 ? 0 : pIdx
      const mid = Math.floor((lower + nIdx) / 2)
      const candidate = `${prefix}${LEXORANK_ALPHABET[mid]}`
      if (candidate.length <= LEXORANK_MAX_LENGTH) {
        return candidate
      }
      break
    }

    if (nIdx === pIdx) {
      prefix += LEXORANK_ALPHABET[pIdx]
      continue
    }

    // nIdx - pIdx === 1 with pIdx >= 0
    prefix += LEXORANK_ALPHABET[pIdx]
    divergedFromNext = true
  }

  throw new ValidationException(
    `Rank key between '${left}' and '${right}' exceeded maximum length (${LEXORANK_MAX_LENGTH}); call rebalanceTrackRanks`,
    { field: 'rank_key', prev: left, next: right },
  )
}

/**
 * Generates `count` evenly spaced, strictly ascending ASCII LexoRank keys
 * avoiding boundary `'0'`-suffixed values so subsequent head/tail/mid inserts stay compact.
 */
export function generateBalancedRanks(count: number): string[] {
  if (!Number.isInteger(count) || count < 0) {
    throw new ValidationException('Count must be a non-negative integer')
  }
  if (count === 0) return []

  // Keep each key in [1..BASE-2] suffix range to avoid boundary '0' and 'z' saturation.
  const usableFirst = BASE - 2 // 1..60
  let width = 2
  while (usableFirst ** width < count + 2 && width < 8) {
    width += 1
  }

  const totalCapacity = usableFirst ** width
  const step = Math.max(1, Math.floor(totalCapacity / (count + 1)))
  const ranks: string[] = []

  for (let i = 1; i <= count; i += 1) {
    let value = Math.min(totalCapacity - 1, i * step)
    const chars = new Array<string>(width)
    for (let pos = width - 1; pos >= 0; pos -= 1) {
      const digit = (value % usableFirst) + 1
      chars[pos] = LEXORANK_ALPHABET[digit] ?? '1'
      value = Math.floor(value / usableFirst)
    }
    ranks.push(chars.join(''))
  }

  return ranks
}
