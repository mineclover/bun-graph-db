// Search query parser for converting query strings to SearchQuery objects

import type { RangeValue, SearchFilter, SearchQuery } from '@/domain/value-objects/SearchFilter.js'
import { LogicalOperator, SearchOperator, SearchQueryBuilder } from '@/domain/value-objects/SearchFilter.js'
import { ValidationException } from '@/shared/exceptions/DomainException.js'

export interface AttributeTypeInfo {
  id?: string
  identifier: string
  dataType: string
}

type SearchValueType = SearchFilter['valueType']

export class SearchQueryParser {
  constructor(private readonly availableAttributes: AttributeTypeInfo[]) {}

  private normalizeValueType(dataType: string): SearchValueType {
    switch (dataType) {
      case 'integer':
        return 'number'
      case 'date':
      case 'date-time':
        return 'datetime'
      case 'number':
      case 'datetime':
      case 'json':
      case 'boolean':
      case 'string':
        return dataType
      default:
        return 'string'
    }
  }

  parse(queryString: string): SearchQuery {
    if (!queryString || queryString.trim().length === 0) {
      return SearchQueryBuilder.create().build()
    }

    const builder = SearchQueryBuilder.create()

    // Split by logical operators (AND, OR)
    const parts = this.splitByLogicalOperators(queryString.trim())

    let currentLogicalOperator: LogicalOperator = LogicalOperator.AND

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]?.trim()
      if (!part) continue

      if (part === 'AND' || part === 'OR') {
        currentLogicalOperator = part === 'AND' ? LogicalOperator.AND : LogicalOperator.OR
        if (i < parts.length - 1) {
          builder.addCondition(currentLogicalOperator)
        }
        continue
      }

      // Parse individual filter
      const filter = this.parseFilter(part)
      if (filter) {
        builder.addFilter(filter.field, filter.operator, filter.value, filter.valueType)
      }
    }

    return builder.build()
  }

  private splitByLogicalOperators(query: string): string[] {
    const parts: string[] = []
    let start = 0
    let inQuotes = false
    const flush = (end: number) => {
      const value = query.slice(start, end).trim()
      if (value) parts.push(value)
    }
    for (let i = 0; i < query.length; i += 1) {
      const ch = query[i]
      if (ch === '"') {
        let slashCount = 0
        for (let j = i - 1; j >= 0 && query[j] === '\\'; j -= 1) slashCount += 1
        if (slashCount % 2 === 0) inQuotes = !inQuotes
        continue
      }
      if (inQuotes || (i > 0 && !/\s/.test(query[i - 1] ?? ''))) continue
      const word = query.slice(i).match(/^(AND|OR)(?=\s|$)/)?.[1]
      if (!word) continue
      flush(i)
      parts.push(word)
      start = i + word.length
      i += word.length - 1
    }
    flush(query.length)
    return parts.length > 0 ? parts : [query]
  }

  private unescapeQuoted(value: string): string {
    return value.replace(/\\([\\"])/g, '$1')
  }

  private parseFilter(filterString: string): SearchFilter | null {
    const trimmed = filterString.trim()

    // Handle quoted text search (general content search)
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return {
        field: '_text_search',
        operator: SearchOperator.CONTAINS,
        value: this.unescapeQuoted(trimmed.slice(1, -1)),
        valueType: 'string',
      }
    }

    // Handle attribute-based filters (field:value)
    const colonIndex = trimmed.indexOf(':')
    if (colonIndex === -1) {
      // No colon found, treat as general text search
      return {
        field: '_text_search',
        operator: SearchOperator.CONTAINS,
        value: trimmed,
        valueType: 'string',
      }
    }

    const field = trimmed.substring(0, colonIndex).trim()
    const valueString = trimmed.substring(colonIndex + 1).trim()

    // Find attribute type
    const attributeInfo = this.availableAttributes.find((attr) => attr.identifier === field)
    if (!attributeInfo) {
      throw new ValidationException(`Unknown attribute: ${field}`)
    }

    // Parse value and operator based on attribute type
    return this.parseValueAndOperator(field, valueString, this.normalizeValueType(attributeInfo.dataType))
  }

  private parseValueAndOperator(field: string, valueString: string, dataType: SearchValueType): SearchFilter {
    // Handle comparison operators for numbers and dates
    if (dataType === 'number' || dataType === 'datetime') {
      if (valueString.startsWith('>=')) {
        return {
          field,
          operator: SearchOperator.GREATER_THAN_OR_EQUAL,
          value: this.parseValue(valueString.substring(2).trim(), dataType),
          valueType: dataType,
        }
      } else if (valueString.startsWith('<=')) {
        return {
          field,
          operator: SearchOperator.LESS_THAN_OR_EQUAL,
          value: this.parseValue(valueString.substring(2).trim(), dataType),
          valueType: dataType,
        }
      } else if (valueString.startsWith('>')) {
        return {
          field,
          operator: SearchOperator.GREATER_THAN,
          value: this.parseValue(valueString.substring(1).trim(), dataType),
          valueType: dataType,
        }
      } else if (valueString.startsWith('<')) {
        return {
          field,
          operator: SearchOperator.LESS_THAN,
          value: this.parseValue(valueString.substring(1).trim(), dataType),
          valueType: dataType,
        }
      } else if (valueString.includes('..')) {
        // Range: 80..95
        const [min, max] = valueString.split('..').map((v) => this.parseValue(v.trim(), dataType))
        return {
          field,
          operator: SearchOperator.RANGE,
          value: { min, max } as RangeValue,
          valueType: dataType,
        }
      }
    }

    // Handle wildcard for strings
    if (dataType === 'string' && valueString.includes('*')) {
      if (valueString.endsWith('*')) {
        return {
          field,
          operator: SearchOperator.STARTS_WITH,
          value: this.unescapeQuoted(valueString.slice(0, -1)),
          valueType: 'string',
        }
      } else if (valueString.startsWith('*')) {
        return {
          field,
          operator: SearchOperator.ENDS_WITH,
          value: this.unescapeQuoted(valueString.slice(1)),
          valueType: 'string',
        }
      } else {
        return {
          field,
          operator: SearchOperator.CONTAINS,
          value: this.unescapeQuoted(valueString.replace(/\*/g, '')),
          valueType: 'string',
        }
      }
    }

    // Handle quoted strings
    if (valueString.startsWith('"') && valueString.endsWith('"')) {
      return {
        field,
        operator: SearchOperator.EQUALS,
        value: this.unescapeQuoted(valueString.slice(1, -1)),
        valueType: dataType,
      }
    }

    // Default: exact match
    return {
      field,
      operator: SearchOperator.EQUALS,
      value: this.parseValue(valueString, dataType),
      valueType: dataType,
    }
  }

  private parseValue(value: string, dataType: SearchValueType): unknown {
    switch (dataType) {
      case 'number': {
        const num = Number(value)
        if (Number.isNaN(num)) {
          throw new ValidationException(`Invalid number: ${value}`)
        }
        return num
      }

      case 'boolean':
        if (value.toLowerCase() === 'true') return true
        if (value.toLowerCase() === 'false') return false
        throw new ValidationException(`Invalid boolean: ${value}`)

      case 'datetime': {
        const date = new Date(value)
        if (Number.isNaN(date.getTime())) {
          throw new ValidationException(`Invalid date: ${value}`)
        }
        return date.toISOString()
      }

      case 'json':
        try {
          return JSON.parse(value)
        } catch {
          // If not valid JSON, treat as string for JSON field search
          return value
        }
      default:
        return value
    }
  }
}
