import type { ArtifactCategory } from '@/application/services/SequenceLedgerTypes.js'
import type {
  IaAttributeSpec,
  IaTableSpec,
  InformationArchitectureBlueprint,
} from '@/application/services/InformationArchitectureTypes.js'
import type { JsonSchema } from '@/core/schema/TableSchemaProjection.js'
import {
  type KeyCheckDigitMode,
  type KeyGapPolicy,
  type KeyResetPolicy,
  type KeyRuleDefinition,
  type KeyScope,
  validateKeyRuleDefinition,
} from '@/domain/services/KeyDesignGovernance.js'
import {
  detectAtomicPositionPollution,
  type DomainTier0TypeTemplate,
  WORKFLOW_ARCHETYPES,
  type WorkflowArchetype,
  type WorkflowArchetypeSpecInput,
} from '@/domain/services/WorkflowArchetypeGrammar.js'
import {
  COLUMN_REFERENCE_CARDINALITIES,
  type ColumnReferenceCardinality,
  COLUMN_REFERENCE_DELETE_ACTIONS,
  type ColumnReferenceDeleteAction,
  COLUMN_SEMANTIC_ROLES,
  type ColumnConfig,
  type ColumnSemanticRole,
} from '@/domain/value-objects/ColumnConfig.js'
import { ValidationException } from '@/shared/exceptions/DomainException.js'
import type { SafeJsonValue } from '@/shared/utils/safeJson.js'

export const TYPESPEC_CODEC_VERSION = '1.0.0'

const JSON_SCHEMA_DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema'
const VALID_ARTIFACT_CATEGORIES = new Set<ArtifactCategory>(['PRIMARY', 'ATTACHMENT', 'ASSEMBLY'])
const VALID_ARCHETYPES = new Set<string>(WORKFLOW_ARCHETYPES)
const VALID_COLUMN_ROLES = new Set<string>(COLUMN_SEMANTIC_ROLES)
const VALID_CARDINALITIES = new Set<string>(COLUMN_REFERENCE_CARDINALITIES)
const VALID_DELETE_ACTIONS = new Set<string>(COLUMN_REFERENCE_DELETE_ACTIONS)
const TYPE_CODE_REGEX = /^[A-Z][A-Z0-9_]{1,31}$/
const EAV_ATTRIBUTE_IDENTIFIER_REGEX = /^[a-z][a-z0-9_]*$/

export interface TypeSpecDiagnostic {
  severity: 'error' | 'warning'
  code: string
  message: string
  line?: number
  column?: number
  symbol?: string
}

export interface TypeSpecEnumDef {
  name: string
  doc?: string
  members: Array<{ name: string; value: string }>
}

export interface TypeSpecSchemaBundle {
  codecVersion: string
  namespace: string
  doc?: string
  enums: TypeSpecEnumDef[]
  tier0Types: DomainTier0TypeTemplate[]
  workflowSpecs: WorkflowArchetypeSpecInput[]
  keyRules?: KeyRuleDefinition[]
  blueprint?: InformationArchitectureBlueprint
}

export interface ParseTypeSpecResult {
  ok: boolean
  bundle: TypeSpecSchemaBundle
  diagnostics: TypeSpecDiagnostic[]
}

export interface EmitTypeSpecOptions {
  namespace?: string
  headerDoc?: string
  includeHeaderComment?: boolean
}

type TokenKind =
  | 'ident'
  | 'string'
  | 'number'
  | 'punct'
  | 'eof'

interface Token {
  kind: TokenKind
  value: string
  line: number
  column: number
}

interface ParsedDecorator {
  name: string
  args: unknown[]
  line: number
  column: number
}

type TypeAstNode =
  | { kind: 'named'; name: string; typeArgs?: TypeAstNode[] }
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'array'; element: TypeAstNode }
  | { kind: 'union'; members: TypeAstNode[] }

interface ParsedField {
  name: string
  optional: boolean
  typeAst: TypeAstNode
  defaultValue?: unknown
  hasDefault: boolean
  decorators: ParsedDecorator[]
  line: number
  column: number
}

interface ParsedModel {
  name: string
  decorators: ParsedDecorator[]
  fields: ParsedField[]
  line: number
  column: number
}

interface ParsedEnum {
  name: string
  doc?: string
  members: Array<{ name: string; value: string }>
  line: number
  column: number
}

interface CompiledTypeInfo {
  schema: JsonSchema
  typeIdentifier: string
  enumValues?: string[]
  formatHint?: string
}

const SINGLE_PUNCT_CHARS = new Set([
  '@',
  '.',
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  '<',
  '>',
  ';',
  ',',
  ':',
  '?',
  '=',
  '|',
])

function tokenize(source: string): { tokens: Token[]; diagnostics: TypeSpecDiagnostic[] } {
  const tokens: Token[] = []
  const diagnostics: TypeSpecDiagnostic[] = []
  let index = 0
  let line = 1
  let column = 1

  const advance = (count = 1): void => {
    for (let i = 0; i < count; i += 1) {
      if (source[index] === '\n') {
        line += 1
        column = 1
      } else {
        column += 1
      }
      index += 1
    }
  }

  while (index < source.length) {
    const ch = source[index]
    if (!ch) break

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance()
      continue
    }

    if (ch === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') {
        advance()
      }
      continue
    }

    if (ch === '/' && source[index + 1] === '*') {
      const startLine = line
      const startCol = column
      advance(2)
      let closed = false
      while (index < source.length) {
        if (source[index] === '*' && source[index + 1] === '/') {
          advance(2)
          closed = true
          break
        }
        advance()
      }
      if (!closed) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_UNTERMINATED_COMMENT',
          message: 'Unterminated block comment',
          line: startLine,
          column: startCol,
        })
      }
      continue
    }

    if (ch === '"') {
      const startLine = line
      const startCol = column
      if (source.slice(index, index + 3) === '"""') {
        advance(3)
        let value = ''
        let closed = false
        while (index < source.length) {
          if (source.slice(index, index + 3) === '"""') {
            advance(3)
            closed = true
            break
          }
          value += source[index]
          advance()
        }
        if (!closed) {
          diagnostics.push({
            severity: 'error',
            code: 'TSP_UNTERMINATED_STRING',
            message: 'Unterminated triple-quoted string literal',
            line: startLine,
            column: startCol,
          })
        }
        tokens.push({ kind: 'string', value, line: startLine, column: startCol })
        continue
      }

      advance()
      let value = ''
      let closed = false
      while (index < source.length) {
        const cur = source[index]
        if (cur === '"') {
          advance()
          closed = true
          break
        }
        if (cur === '\\') {
          advance()
          const esc = source[index]
          if (esc === undefined) break
          if (esc === 'n') value += '\n'
          else if (esc === 'r') value += '\r'
          else if (esc === 't') value += '\t'
          else value += esc
          advance()
          continue
        }
        if (cur === '\n') {
          break
        }
        value += cur
        advance()
      }
      if (!closed) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_UNTERMINATED_STRING',
          message: 'Unterminated string literal',
          line: startLine,
          column: startCol,
        })
      }
      tokens.push({ kind: 'string', value, line: startLine, column: startCol })
      continue
    }

    const nextCh = source[index + 1]
    if (
      (ch >= '0' && ch <= '9') ||
      (ch === '-' && nextCh !== undefined && nextCh >= '0' && nextCh <= '9')
    ) {
      const startLine = line
      const startCol = column
      let raw = ch
      advance()
      while (index < source.length) {
        const curNum = source[index]
        if (curNum === undefined || !((curNum >= '0' && curNum <= '9') || curNum === '.')) {
          break
        }
        raw += curNum
        advance()
      }
      if (!/^-?\d+(?:\.\d+)?$/.test(raw)) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_INVALID_NUMBER',
          message: `Invalid numeric literal '${raw}'`,
          line: startLine,
          column: startCol,
        })
      }
      tokens.push({ kind: 'number', value: raw, line: startLine, column: startCol })
      continue
    }

    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      const startLine = line
      const startCol = column
      let ident = ''
      while (index < source.length) {
        const curId = source[index]
        if (
          curId === undefined ||
          !(
            (curId >= 'A' && curId <= 'Z') ||
            (curId >= 'a' && curId <= 'z') ||
            (curId >= '0' && curId <= '9') ||
            curId === '_'
          )
        ) {
          break
        }
        ident += curId
        advance()
      }
      tokens.push({ kind: 'ident', value: ident, line: startLine, column: startCol })
      continue
    }

    if (SINGLE_PUNCT_CHARS.has(ch)) {
      tokens.push({ kind: 'punct', value: ch, line, column })
      advance()
      continue
    }

    diagnostics.push({
      severity: 'error',
      code: 'TSP_UNEXPECTED_CHAR',
      message: `Unexpected character '${ch}'`,
      line,
      column,
    })
    advance()
  }

  tokens.push({ kind: 'eof', value: '', line, column })
  return { tokens, diagnostics }
}

class TokenCursor {
  private pos = 0

  constructor(
    private readonly tokens: Token[],
    readonly diagnostics: TypeSpecDiagnostic[],
  ) {}

  peek(offset = 0): Token {
    const target = this.tokens[this.pos + offset]
    if (target) return target
    const last = this.tokens[this.tokens.length - 1]
    return last ?? { kind: 'eof', value: '', line: 1, column: 1 }
  }

  next(): Token {
    const tok = this.peek()
    if (tok.kind !== 'eof') {
      this.pos += 1
    }
    return tok
  }

  is(kind: TokenKind, value?: string): boolean {
    const tok = this.peek()
    if (tok.kind !== kind) return false
    return value === undefined || tok.value === value
  }

  consumePunct(value: string): boolean {
    if (this.is('punct', value)) {
      this.next()
      return true
    }
    return false
  }

  expectIdent(context: string): Token | null {
    const tok = this.peek()
    if (tok.kind === 'ident') {
      this.next()
      return tok
    }
    this.diagnostics.push({
      severity: 'error',
      code: 'TSP_SYNTAX_ERROR',
      message: `Expected identifier ${context}, found '${tok.value || tok.kind}'`,
      line: tok.line,
      column: tok.column,
    })
    return null
  }

  expectPunct(value: string, context: string): boolean {
    if (this.consumePunct(value)) return true
    const tok = this.peek()
    this.diagnostics.push({
      severity: 'error',
      code: 'TSP_SYNTAX_ERROR',
      message: `Expected '${value}' ${context}, found '${tok.value || tok.kind}'`,
      line: tok.line,
      column: tok.column,
    })
    return false
  }

  skipUntilRecovery(): void {
    while (!this.is('eof')) {
      const tok = this.peek()
      if (tok.kind === 'punct' && (tok.value === ';' || tok.value === '}')) {
        if (tok.value === ';') this.next()
        return
      }
      this.next()
    }
  }
}

function parseLiteralValue(cursor: TokenCursor): unknown {
  const tok = cursor.peek()
  if (tok.kind === 'string') {
    cursor.next()
    return tok.value
  }
  if (tok.kind === 'number') {
    cursor.next()
    return Number(tok.value)
  }
  if (tok.kind === 'ident') {
    cursor.next()
    if (tok.value === 'true') return true
    if (tok.value === 'false') return false
    if (tok.value === 'null') return null
    return tok.value
  }
  if (tok.kind === 'punct' && tok.value === '[') {
    cursor.next()
    const items: unknown[] = []
    while (!cursor.is('eof') && !cursor.is('punct', ']')) {
      items.push(parseLiteralValue(cursor))
      if (!cursor.consumePunct(',')) {
        break
      }
    }
    cursor.expectPunct(']', 'to close array literal')
    return items
  }
  cursor.diagnostics.push({
    severity: 'error',
    code: 'TSP_SYNTAX_ERROR',
    message: `Expected literal value, found '${tok.value || tok.kind}'`,
    line: tok.line,
    column: tok.column,
  })
  cursor.next()
  return undefined
}

function parseDecoratorList(cursor: TokenCursor): ParsedDecorator[] {
  const decorators: ParsedDecorator[] = []
  while (cursor.is('punct', '@')) {
    const atTok = cursor.next()
    const first = cursor.expectIdent('for decorator name')
    if (!first) {
      break
    }
    let name = first.value
    while (cursor.consumePunct('.')) {
      const part = cursor.expectIdent('in dotted decorator name')
      if (!part) break
      name = `${name}.${part.value}`
    }
    const args: unknown[] = []
    if (cursor.consumePunct('(')) {
      while (!cursor.is('eof') && !cursor.is('punct', ')')) {
        args.push(parseLiteralValue(cursor))
        if (!cursor.consumePunct(',')) {
          break
        }
      }
      cursor.expectPunct(')', `to close '@${name}' argument list`)
    }
    decorators.push({
      name,
      args,
      line: atTok.line,
      column: atTok.column,
    })
  }
  return decorators
}

function parseTypeAtom(cursor: TokenCursor): TypeAstNode {
  const tok = cursor.peek()
  let base: TypeAstNode

  if (tok.kind === 'string') {
    cursor.next()
    base = { kind: 'literal', value: tok.value }
  } else if (tok.kind === 'number') {
    cursor.next()
    base = { kind: 'literal', value: Number(tok.value) }
  } else if (tok.kind === 'ident') {
    cursor.next()
    if (tok.value === 'null') {
      base = { kind: 'literal', value: null }
    } else if (tok.value === 'true') {
      base = { kind: 'literal', value: true }
    } else if (tok.value === 'false') {
      base = { kind: 'literal', value: false }
    } else {
      let name = tok.value
      while (cursor.consumePunct('.')) {
        const part = cursor.expectIdent('in qualified type name')
        if (!part) break
        name = `${name}.${part.value}`
      }
      let typeArgs: TypeAstNode[] | undefined
      if (cursor.consumePunct('<')) {
        typeArgs = []
        while (!cursor.is('eof') && !cursor.is('punct', '>')) {
          typeArgs.push(parseTypeExpr(cursor))
          if (!cursor.consumePunct(',')) break
        }
        cursor.expectPunct('>', 'to close generic type arguments')
      }
      base = { kind: 'named', name, ...(typeArgs ? { typeArgs } : {}) }
    }
  } else if (cursor.consumePunct('(')) {
    base = parseTypeExpr(cursor)
    cursor.expectPunct(')', 'to close parenthesized type expression')
  } else {
    cursor.diagnostics.push({
      severity: 'error',
      code: 'TSP_SYNTAX_ERROR',
      message: `Unexpected token '${tok.value || tok.kind}' in type expression`,
      line: tok.line,
      column: tok.column,
    })
    cursor.next()
    return { kind: 'named', name: 'unknown' }
  }

  while (cursor.is('punct', '[') && cursor.peek(1).kind === 'punct' && cursor.peek(1).value === ']') {
    cursor.next()
    cursor.next()
    base = { kind: 'array', element: base }
  }

  return base
}

function parseTypeExpr(cursor: TokenCursor): TypeAstNode {
  const first = parseTypeAtom(cursor)
  if (!cursor.is('punct', '|')) {
    return first
  }
  const members: TypeAstNode[] = [first]
  while (cursor.consumePunct('|')) {
    members.push(parseTypeAtom(cursor))
  }
  return { kind: 'union', members }
}

function parseEnumDeclaration(
  cursor: TokenCursor,
  decorators: ParsedDecorator[],
): ParsedEnum | null {
  const nameTok = cursor.expectIdent('for enum name')
  if (!nameTok) {
    cursor.skipUntilRecovery()
    return null
  }
  if (!cursor.expectPunct('{', `to open enum '${nameTok.value}'`)) {
    cursor.skipUntilRecovery()
    return null
  }

  const members: Array<{ name: string; value: string }> = []
  while (!cursor.is('eof') && !cursor.is('punct', '}')) {
    parseDecoratorList(cursor)
    if (cursor.is('punct', '}')) break
    const memberTok = cursor.expectIdent(`for member in enum '${nameTok.value}'`)
    if (!memberTok) {
      cursor.skipUntilRecovery()
      break
    }
    let memberVal = memberTok.value
    if (cursor.consumePunct(':')) {
      const valTok = cursor.peek()
      if (valTok.kind === 'string' || valTok.kind === 'number') {
        cursor.next()
        memberVal = valTok.value
      } else {
        cursor.diagnostics.push({
          severity: 'error',
          code: 'TSP_SYNTAX_ERROR',
          message: `Expected enum member value for '${memberTok.value}'`,
          line: valTok.line,
          column: valTok.column,
        })
      }
    }
    members.push({ name: memberTok.value, value: memberVal })
    cursor.consumePunct(',') || cursor.consumePunct(';')
  }
  cursor.expectPunct('}', `to close enum '${nameTok.value}'`)

  const docDec = decorators.find((d) => d.name === 'doc')
  const doc = typeof docDec?.args[0] === 'string' ? docDec.args[0] : undefined
  return {
    name: nameTok.value,
    doc,
    members,
    line: nameTok.line,
    column: nameTok.column,
  }
}

function parseModelDeclaration(
  cursor: TokenCursor,
  decorators: ParsedDecorator[],
): ParsedModel | null {
  const nameTok = cursor.expectIdent('for model name')
  if (!nameTok) {
    cursor.skipUntilRecovery()
    return null
  }
  if (cursor.consumePunct(';')) {
    return {
      name: nameTok.value,
      decorators,
      fields: [],
      line: nameTok.line,
      column: nameTok.column,
    }
  }
  if (!cursor.expectPunct('{', `to open model '${nameTok.value}'`)) {
    cursor.skipUntilRecovery()
    return null
  }

  const fields: ParsedField[] = []
  while (!cursor.is('eof') && !cursor.is('punct', '}')) {
    const fieldDecorators = parseDecoratorList(cursor)
    if (cursor.is('punct', '}')) break

    const fieldTok = cursor.peek()
    let fieldName: string
    if (fieldTok.kind === 'ident') {
      cursor.next()
      fieldName = fieldTok.value
    } else if (fieldTok.kind === 'string') {
      cursor.next()
      fieldName = fieldTok.value
    } else {
      cursor.diagnostics.push({
        severity: 'error',
        code: 'TSP_SYNTAX_ERROR',
        message: `Expected field name in model '${nameTok.value}', found '${fieldTok.value || fieldTok.kind}'`,
        line: fieldTok.line,
        column: fieldTok.column,
      })
      cursor.next()
      continue
    }

    const optional = cursor.consumePunct('?')
    if (!cursor.expectPunct(':', `after field '${fieldName}' in model '${nameTok.value}'`)) {
      cursor.skipUntilRecovery()
      continue
    }

    const typeAst = parseTypeExpr(cursor)
    let hasDefault = false
    let defaultValue: unknown
    if (cursor.consumePunct('=')) {
      hasDefault = true
      defaultValue = parseLiteralValue(cursor)
    }

    fields.push({
      name: fieldName,
      optional,
      typeAst,
      ...(hasDefault ? { defaultValue } : {}),
      hasDefault,
      decorators: fieldDecorators,
      line: fieldTok.line,
      column: fieldTok.column,
    })

    cursor.consumePunct(';') || cursor.consumePunct(',')
  }

  cursor.expectPunct('}', `to close model '${nameTok.value}'`)

  return {
    name: nameTok.value,
    decorators,
    fields,
    line: nameTok.line,
    column: nameTok.column,
  }
}

function parseDeclarations(
  cursor: TokenCursor,
  state: {
    namespace: string
    doc?: string
    enums: ParsedEnum[]
    models: ParsedModel[]
  },
  stopAtClosingBrace: boolean,
): void {
  while (!cursor.is('eof')) {
    if (stopAtClosingBrace && cursor.is('punct', '}')) {
      return
    }
    const decorators = parseDecoratorList(cursor)
    if (stopAtClosingBrace && cursor.is('punct', '}')) {
      return
    }
    const tok = cursor.peek()
    if (tok.kind === 'eof') break

    if (tok.kind === 'ident' && tok.value === 'import') {
      cursor.next()
      if (cursor.is('string')) cursor.next()
      cursor.consumePunct(';')
      continue
    }

    if (tok.kind === 'ident' && tok.value === 'using') {
      cursor.next()
      while (!cursor.is('eof') && !cursor.is('punct', ';')) {
        cursor.next()
      }
      cursor.consumePunct(';')
      continue
    }

    if (tok.kind === 'ident' && tok.value === 'namespace') {
      cursor.next()
      const first = cursor.expectIdent('for namespace')
      if (!first) {
        cursor.skipUntilRecovery()
        continue
      }
      let nsName = first.value
      while (cursor.consumePunct('.')) {
        const part = cursor.expectIdent('in dotted namespace')
        if (!part) break
        nsName = `${nsName}.${part.value}`
      }
      const docDec = decorators.find((d) => d.name === 'doc')
      if (typeof docDec?.args[0] === 'string' && !state.doc) {
        state.doc = docDec.args[0]
      }
      state.namespace = nsName
      if (cursor.consumePunct('{')) {
        parseDeclarations(cursor, state, true)
        cursor.expectPunct('}', `to close namespace '${nsName}'`)
      } else {
        cursor.expectPunct(';', `after namespace '${nsName}'`)
      }
      continue
    }

    if (tok.kind === 'ident' && tok.value === 'enum') {
      cursor.next()
      const parsedEnum = parseEnumDeclaration(cursor, decorators)
      if (parsedEnum) state.enums.push(parsedEnum)
      continue
    }

    if (tok.kind === 'ident' && tok.value === 'model') {
      cursor.next()
      const parsedModel = parseModelDeclaration(cursor, decorators)
      if (parsedModel) state.models.push(parsedModel)
      continue
    }

    cursor.diagnostics.push({
      severity: 'error',
      code: 'TSP_UNEXPECTED_DECLARATION',
      message: `Unexpected top-level token '${tok.value || tok.kind}'`,
      line: tok.line,
      column: tok.column,
    })
    cursor.next()
  }
}

function mergeJsonTypeWithNull(baseType: string, nullable: boolean): string | string[] {
  return nullable ? [baseType, 'null'] : baseType
}

function compileTypeAst(
  typeAst: TypeAstNode,
  enumMap: ReadonlyMap<string, TypeSpecEnumDef>,
  diagnostics: TypeSpecDiagnostic[],
  line: number,
  column: number,
): CompiledTypeInfo {
  if (typeAst.kind === 'union') {
    let nullable = false
    const nonNull: TypeAstNode[] = []
    for (const member of typeAst.members) {
      if (member.kind === 'literal' && member.value === null) {
        nullable = true
      } else {
        nonNull.push(member)
      }
    }

    if (nonNull.length === 0) {
      return {
        schema: { type: 'null' },
        typeIdentifier: 'string',
      }
    }

    const singleNonNull = nonNull[0]
    if (nonNull.length === 1 && singleNonNull) {
      const inner = compileTypeAst(singleNonNull, enumMap, diagnostics, line, column)
      if (!nullable) return inner
      const schema: JsonSchema = { ...inner.schema }
      if (typeof schema.type === 'string') {
        schema.type = [schema.type, 'null']
      } else if (Array.isArray(schema.type) && !schema.type.includes('null')) {
        schema.type = [...schema.type, 'null']
      } else if (!schema.type) {
        schema.type = ['string', 'null']
      }
      if (Array.isArray(schema.enum) && !schema.enum.includes(null)) {
        schema.enum = [...schema.enum, null]
      }
      return {
        ...inner,
        schema,
      }
    }

    const stringLiterals = nonNull.every(
      (member): member is Extract<TypeAstNode, { kind: 'literal' }> =>
        member.kind === 'literal' && typeof member.value === 'string',
    )
    if (stringLiterals) {
      const values = nonNull.map((member) => String(member.value))
      return {
        schema: {
          type: mergeJsonTypeWithNull('string', nullable),
          enum: nullable ? [...values, null] : values,
        },
        typeIdentifier: 'string',
        enumValues: values,
      }
    }

    diagnostics.push({
      severity: 'error',
      code: 'TSP_UNSUPPORTED_UNION',
      message: 'Only nullable unions (T | null) or string literal unions ("A" | "B") are supported',
      line,
      column,
    })
    return { schema: { type: 'string' }, typeIdentifier: 'string' }
  }

  if (typeAst.kind === 'array') {
    const item = compileTypeAst(typeAst.element, enumMap, diagnostics, line, column)
    return {
      schema: {
        type: 'array',
        items: item.schema,
      },
      typeIdentifier: 'json',
    }
  }

  if (typeAst.kind === 'literal') {
    if (typeof typeAst.value === 'string') {
      return {
        schema: { type: 'string', enum: [typeAst.value] },
        typeIdentifier: 'string',
        enumValues: [typeAst.value],
      }
    }
    if (typeof typeAst.value === 'number') {
      return {
        schema: { type: Number.isInteger(typeAst.value) ? 'integer' : 'number', enum: [typeAst.value] },
        typeIdentifier: Number.isInteger(typeAst.value) ? 'integer' : 'number',
      }
    }
    if (typeof typeAst.value === 'boolean') {
      return {
        schema: { type: 'boolean', enum: [typeAst.value] },
        typeIdentifier: 'boolean',
      }
    }
    return { schema: { type: 'null' }, typeIdentifier: 'string' }
  }

  const shortName = typeAst.name.includes('.')
    ? typeAst.name.slice(typeAst.name.lastIndexOf('.') + 1)
    : typeAst.name

  const matchedEnum = enumMap.get(typeAst.name) ?? enumMap.get(shortName)
  if (matchedEnum) {
    const values = matchedEnum.members.map((m) => m.value)
    return {
      schema: {
        type: 'string',
        enum: values,
      },
      typeIdentifier: 'string',
      enumValues: values,
    }
  }

  switch (shortName) {
    case 'string':
    case 'bytes':
      return { schema: { type: 'string' }, typeIdentifier: 'string' }
    case 'int32':
    case 'int64':
    case 'integer':
    case 'safeint':
    case 'uint32':
    case 'uint64':
    case 'int16':
    case 'uint16':
    case 'int8':
    case 'uint8':
      return { schema: { type: 'integer' }, typeIdentifier: 'integer' }
    case 'float32':
    case 'float64':
    case 'numeric':
    case 'decimal':
    case 'decimal128':
      return { schema: { type: 'number' }, typeIdentifier: 'number' }
    case 'boolean':
      return { schema: { type: 'boolean' }, typeIdentifier: 'boolean' }
    case 'utcDateTime':
    case 'offsetDateTime':
      return {
        schema: { type: 'string', format: 'date-time' },
        typeIdentifier: 'datetime',
        formatHint: 'date-time',
      }
    case 'plainDate':
      return {
        schema: { type: 'string', format: 'date' },
        typeIdentifier: 'date',
        formatHint: 'date',
      }
    case 'url':
      return {
        schema: { type: 'string', format: 'uri' },
        typeIdentifier: 'url',
        formatHint: 'uri',
      }
    case 'Record':
    case 'object':
      return {
        schema: { type: 'object', additionalProperties: true },
        typeIdentifier: 'json',
      }
    case 'Array': {
      const innerAst = typeAst.typeArgs?.[0] ?? { kind: 'named', name: 'unknown' }
      const inner = compileTypeAst(innerAst, enumMap, diagnostics, line, column)
      return {
        schema: { type: 'array', items: inner.schema },
        typeIdentifier: 'json',
      }
    }
    case 'unknown':
      return { schema: {}, typeIdentifier: 'json' }
    default:
      diagnostics.push({
        severity: 'error',
        code: 'TSP_UNKNOWN_TYPE',
        message: `Unknown TypeSpec type '${typeAst.name}'`,
        line,
        column,
        symbol: typeAst.name,
      })
      return { schema: { type: 'string' }, typeIdentifier: 'string' }
  }
}

function applyFieldConstraintDecorators(
  decorators: ParsedDecorator[],
  schema: JsonSchema,
  diagnostics: TypeSpecDiagnostic[],
): { doc?: string; format?: string } {
  let doc: string | undefined
  let format: string | undefined

  for (const dec of decorators) {
    const arg0 = dec.args[0]
    switch (dec.name) {
      case 'doc':
        if (typeof arg0 === 'string') {
          doc = arg0
          schema.description = arg0
        }
        break
      case 'pattern':
        if (typeof arg0 === 'string') {
          schema.pattern = arg0
        } else {
          diagnostics.push({
            severity: 'error',
            code: 'TSP_INVALID_DECORATOR_ARG',
            message: '@pattern requires a string regular expression',
            line: dec.line,
            column: dec.column,
          })
        }
        break
      case 'minValue':
        if (typeof arg0 === 'number') schema.minimum = arg0
        break
      case 'maxValue':
        if (typeof arg0 === 'number') schema.maximum = arg0
        break
      case 'minValueExclusive':
        if (typeof arg0 === 'number') schema.exclusiveMinimum = arg0
        break
      case 'maxValueExclusive':
        if (typeof arg0 === 'number') schema.exclusiveMaximum = arg0
        break
      case 'minLength':
        if (typeof arg0 === 'number' && Number.isInteger(arg0) && arg0 >= 0) {
          schema.minLength = arg0
        }
        break
      case 'maxLength':
        if (typeof arg0 === 'number' && Number.isInteger(arg0) && arg0 >= 0) {
          schema.maxLength = arg0
        }
        break
      case 'minItems':
        if (typeof arg0 === 'number' && Number.isInteger(arg0) && arg0 >= 0) {
          schema.minItems = arg0
        }
        break
      case 'maxItems':
        if (typeof arg0 === 'number' && Number.isInteger(arg0) && arg0 >= 0) {
          schema.maxItems = arg0
        }
        break
      case 'format':
        if (typeof arg0 === 'string') {
          format = arg0
          schema.format = arg0
        }
        break
      default:
        break
    }
  }

  return { doc, format }
}

function buildColumnConfigFromDecorators(
  decorators: ParsedDecorator[],
  compiled: CompiledTypeInfo,
  hasDefault: boolean,
  defaultValue: unknown,
  diagnostics: TypeSpecDiagnostic[],
): ColumnConfig | undefined {
  const config: ColumnConfig = {}
  let touched = false

  if (compiled.enumValues && compiled.enumValues.length > 0) {
    config.enumValues = compiled.enumValues
    touched = true
  }
  if (hasDefault && defaultValue !== undefined) {
    config.defaultValue = defaultValue as SafeJsonValue
    touched = true
  }

  for (const dec of decorators) {
    switch (dec.name) {
      case 'columnRole': {
        const role = dec.args[0]
        if (typeof role === 'string' && VALID_COLUMN_ROLES.has(role)) {
          config.role = role as ColumnSemanticRole
          touched = true
        } else {
          diagnostics.push({
            severity: 'error',
            code: 'TSP_INVALID_COLUMN_ROLE',
            message: `Invalid @columnRole '${String(role)}'; expected one of ${COLUMN_SEMANTIC_ROLES.join(', ')}`,
            line: dec.line,
            column: dec.column,
          })
        }
        break
      }
      case 'fk': {
        const targetTable = dec.args[0]
        const cardinality = dec.args[1]
        const onDelete = dec.args[2]
        const relationType = dec.args[3]
        if (typeof targetTable !== 'string' || targetTable.trim().length === 0) {
          diagnostics.push({
            severity: 'error',
            code: 'TSP_INVALID_FK',
            message: '@fk requires a non-empty targetTable string',
            line: dec.line,
            column: dec.column,
          })
          break
        }
        if (cardinality !== undefined && (typeof cardinality !== 'string' || !VALID_CARDINALITIES.has(cardinality))) {
          diagnostics.push({
            severity: 'error',
            code: 'TSP_INVALID_FK',
            message: `Invalid @fk cardinality '${String(cardinality)}'`,
            line: dec.line,
            column: dec.column,
          })
          break
        }
        if (onDelete !== undefined && (typeof onDelete !== 'string' || !VALID_DELETE_ACTIONS.has(onDelete))) {
          diagnostics.push({
            severity: 'error',
            code: 'TSP_INVALID_FK',
            message: `Invalid @fk onDelete '${String(onDelete)}'`,
            line: dec.line,
            column: dec.column,
          })
          break
        }
        config.reference = {
          targetTable: targetTable.trim(),
          ...(typeof cardinality === 'string'
            ? { cardinality: cardinality as ColumnReferenceCardinality }
            : {}),
          ...(typeof onDelete === 'string'
            ? { onDelete: onDelete as ColumnReferenceDeleteAction }
            : {}),
          ...(typeof relationType === 'string' && relationType.trim().length > 0
            ? { relationType: relationType.trim() }
            : {}),
        }
        if (!config.role) {
          config.role = 'reference'
        }
        touched = true
        break
      }
      case 'searchable':
        config.searchable = dec.args[0] === undefined ? true : Boolean(dec.args[0])
        touched = true
        break
      case 'facetable':
        config.facetable = dec.args[0] === undefined ? true : Boolean(dec.args[0])
        touched = true
        break
      case 'filterable':
        config.filterable = dec.args[0] === undefined ? true : Boolean(dec.args[0])
        touched = true
        break
      case 'sortable':
        config.sortable = dec.args[0] === undefined ? true : Boolean(dec.args[0])
        touched = true
        break
      case 'hidden':
        config.hidden = dec.args[0] === undefined ? true : Boolean(dec.args[0])
        touched = true
        break
      default:
        break
    }
  }

  return touched ? config : undefined
}

function normalizeUpstreamRefSpecs(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim()).filter(Boolean)
  }
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  }
  return []
}

function defaultDomainProfileFromNamespace(namespace: string): string {
  const leaf = namespace.includes('.')
    ? namespace.slice(namespace.lastIndexOf('.') + 1)
    : namespace
  const normalized = leaf
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^A-Za-z0-9-]+/g, '-')
    .toLowerCase()
    .replace(/^-+|-+$/g, '')
  return normalized || 'custom'
}

/**
 * Parses a TypeSpec (`.tsp`) schema document into Tier 0 artifact types,
 * Stage 4 workflow archetype specifications, and custom EAV blueprint tables.
 * Pure TypeScript with zero external dependencies and zero `node:*` imports.
 */
export function parseTypeSpecToSchema(tspSource: string): ParseTypeSpecResult {
  const { tokens, diagnostics } = tokenize(tspSource)
  const cursor = new TokenCursor(tokens, diagnostics)
  const state = {
    namespace: 'BunGraphDb.Custom',
    doc: undefined as string | undefined,
    enums: [] as ParsedEnum[],
    models: [] as ParsedModel[],
  }

  parseDeclarations(cursor, state, false)

  const enumMap = new Map<string, TypeSpecEnumDef>()
  const enums: TypeSpecEnumDef[] = []
  for (const parsedEnum of state.enums) {
    if (enumMap.has(parsedEnum.name)) {
      diagnostics.push({
        severity: 'error',
        code: 'TSP_DUPLICATE_ENUM',
        message: `Duplicate enum '${parsedEnum.name}'`,
        line: parsedEnum.line,
        column: parsedEnum.column,
        symbol: parsedEnum.name,
      })
      continue
    }
    const def: TypeSpecEnumDef = {
      name: parsedEnum.name,
      ...(parsedEnum.doc ? { doc: parsedEnum.doc } : {}),
      members: parsedEnum.members,
    }
    enumMap.set(parsedEnum.name, def)
    enums.push(def)
  }

  const tier0Types: DomainTier0TypeTemplate[] = []
  const workflowSpecs: WorkflowArchetypeSpecInput[] = []
  const keyRules: KeyRuleDefinition[] = []
  const blueprintTables: IaTableSpec[] = []
  const seenTypeCodes = new Set<string>()
  const seenSpecCodes = new Set<string>()
  const seenKeyRuleCodes = new Set<string>()
  const seenTables = new Set<string>()
  const fallbackDomainProfile = defaultDomainProfileFromNamespace(state.namespace)

  for (const model of state.models) {
    const modelDocDec = model.decorators.find((d) => d.name === 'doc')
    const modelDoc = typeof modelDocDec?.args[0] === 'string' ? modelDocDec.args[0] : undefined
    const artifactDec = model.decorators.find((d) => d.name === 'artifactType')
    const workflowDec = model.decorators.find((d) => d.name === 'workflowSpec')
    const keyRuleDec = model.decorators.find((d) => d.name === 'keyRule')
    const eavTableDec = model.decorators.find((d) => d.name === 'eavTable')
    const isOpenModel = model.decorators.some((d) => d.name === 'openModel')

    let linkedTypeCodeFromArtifact: string | undefined
    let linkedSpecCodeFromModel: string | null = null
    let targetTableFromModel: string | null = null

    if (artifactDec) {
      const typeCode = typeof artifactDec.args[0] === 'string' ? artifactDec.args[0].trim() : ''
      const categoryRaw = typeof artifactDec.args[1] === 'string' ? artifactDec.args[1].trim() : 'PRIMARY'
      const isTemporal = artifactDec.args[2] === undefined ? true : Boolean(artifactDec.args[2])

      if (!TYPE_CODE_REGEX.test(typeCode)) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_INVALID_TYPE_CODE',
          message: `@artifactType typeCode '${typeCode}' in model '${model.name}' must match ^[A-Z][A-Z0-9_]{1,31}$`,
          line: artifactDec.line,
          column: artifactDec.column,
          symbol: model.name,
        })
      } else if (!VALID_ARTIFACT_CATEGORIES.has(categoryRaw as ArtifactCategory)) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_INVALID_CATEGORY',
          message: `@artifactType category '${categoryRaw}' must be PRIMARY, ATTACHMENT, or ASSEMBLY`,
          line: artifactDec.line,
          column: artifactDec.column,
          symbol: model.name,
        })
      } else if (seenTypeCodes.has(typeCode)) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_DUPLICATE_TYPE_CODE',
          message: `Duplicate @artifactType typeCode '${typeCode}'`,
          line: artifactDec.line,
          column: artifactDec.column,
          symbol: typeCode,
        })
      } else {
        seenTypeCodes.add(typeCode)
        linkedTypeCodeFromArtifact = typeCode

        const properties: Record<string, JsonSchema> = {}
        const required: string[] = []
        for (const field of model.fields) {
          const compiled = compileTypeAst(
            field.typeAst,
            enumMap,
            diagnostics,
            field.line,
            field.column,
          )
          const propSchema: JsonSchema = { ...compiled.schema }
          applyFieldConstraintDecorators(field.decorators, propSchema, diagnostics)
          if (field.hasDefault && field.defaultValue !== undefined) {
            propSchema.default = field.defaultValue
          }
          properties[field.name] = propSchema
          if (!field.optional) {
            required.push(field.name)
          }
        }

        const payloadSchema: JsonSchema = {
          $schema: JSON_SCHEMA_DRAFT_2020_12,
          type: 'object',
          properties,
          ...(required.length > 0 ? { required } : {}),
          additionalProperties: isOpenModel,
        }

        tier0Types.push({
          typeCode,
          category: categoryRaw as ArtifactCategory,
          isTemporal,
          payloadSchema,
        })
      }
    }

    if (workflowDec) {
      const specCode = typeof workflowDec.args[0] === 'string' ? workflowDec.args[0].trim() : ''
      const archetypeRaw = typeof workflowDec.args[1] === 'string' ? workflowDec.args[1].trim() : ''
      const numberingBoundary =
        typeof workflowDec.args[2] === 'string' ? workflowDec.args[2].trim() : ''
      const idPattern = typeof workflowDec.args[3] === 'string' ? workflowDec.args[3].trim() : ''
      const upstreamRefSpecs = normalizeUpstreamRefSpecs(workflowDec.args[4])
      const isolationPolicy =
        typeof workflowDec.args[5] === 'string' && workflowDec.args[5].trim().length > 0
          ? workflowDec.args[5].trim()
          : 'Isolated by workflow boundary'
      const domainProfile =
        typeof workflowDec.args[6] === 'string' && workflowDec.args[6].trim().length > 0
          ? workflowDec.args[6].trim()
          : fallbackDomainProfile
      const explicitLinkedType =
        workflowDec.args[7] === null
          ? null
          : typeof workflowDec.args[7] === 'string' && workflowDec.args[7].trim().length > 0
            ? workflowDec.args[7].trim()
            : undefined

      if (!specCode) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_INVALID_WORKFLOW_SPEC',
          message: `@workflowSpec in model '${model.name}' requires a non-empty specCode`,
          line: workflowDec.line,
          column: workflowDec.column,
          symbol: model.name,
        })
      } else if (!VALID_ARCHETYPES.has(archetypeRaw)) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_INVALID_ARCHETYPE',
          message: `Invalid @workflowSpec archetype '${archetypeRaw}' in '${specCode}'`,
          line: workflowDec.line,
          column: workflowDec.column,
          symbol: specCode,
        })
      } else if (!numberingBoundary || !idPattern) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_INVALID_WORKFLOW_SPEC',
          message: `@workflowSpec '${specCode}' requires non-empty numberingBoundary and idPattern`,
          line: workflowDec.line,
          column: workflowDec.column,
          symbol: specCode,
        })
      } else if (seenSpecCodes.has(specCode)) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_DUPLICATE_WORKFLOW_SPEC',
          message: `Duplicate @workflowSpec specCode '${specCode}'`,
          line: workflowDec.line,
          column: workflowDec.column,
          symbol: specCode,
        })
      } else {
        seenSpecCodes.add(specCode)
        linkedSpecCodeFromModel = specCode
        const archetype = archetypeRaw as WorkflowArchetype
        const linkedTypeCode =
          explicitLinkedType !== undefined
            ? explicitLinkedType
            : (linkedTypeCodeFromArtifact ?? null)

        const matchingTier0 = linkedTypeCode
          ? tier0Types.find((td) => td.typeCode === linkedTypeCode)
          : undefined

        if (archetype === 'ATOMIC') {
          const probeObj: Record<string, unknown> = {}
          for (const field of model.fields) {
            probeObj[field.name] = true
          }
          const polluted = detectAtomicPositionPollution(probeObj)
          if (polluted.length > 0) {
            diagnostics.push({
              severity: 'error',
              code: 'ATOMIC_POSITION_POLLUTION',
              message: `Atomic model '${model.name}' (${specCode}) contains forbidden positional/time fields: ${polluted.join(', ')}`,
              line: model.line,
              column: model.column,
              symbol: specCode,
            })
          }
        }

        workflowSpecs.push({
          specCode,
          domainProfile,
          artifactTypeName: modelDoc ?? model.name,
          archetype,
          numberingBoundary,
          idPattern,
          upstreamRefSpecs,
          isolationPolicy,
          linkedTypeCode,
          ...(matchingTier0 ? { payloadSchema: matchingTier0.payloadSchema } : {}),
        })
      }
    }

    if (eavTableDec) {
      const tableIdentifier =
        typeof eavTableDec.args[0] === 'string' && eavTableDec.args[0].trim().length > 0
          ? eavTableDec.args[0].trim()
          : model.name
      const description =
        typeof eavTableDec.args[1] === 'string' && eavTableDec.args[1].trim().length > 0
          ? eavTableDec.args[1].trim()
          : modelDoc

      if (seenTables.has(tableIdentifier)) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_DUPLICATE_TABLE',
          message: `Duplicate @eavTable identifier '${tableIdentifier}'`,
          line: eavTableDec.line,
          column: eavTableDec.column,
          symbol: tableIdentifier,
        })
      } else {
        seenTables.add(tableIdentifier)
        targetTableFromModel = tableIdentifier
        const attributes: IaAttributeSpec[] = []
        for (const field of model.fields) {
          if (!EAV_ATTRIBUTE_IDENTIFIER_REGEX.test(field.name)) {
            diagnostics.push({
              severity: 'error',
              code: 'TSP_INVALID_EAV_ATTRIBUTE_IDENTIFIER',
              message: `@eavTable '${tableIdentifier}' column '${field.name}' must match ^[a-z][a-z0-9_]*$ (lowercase snake_case)`,
              line: field.line,
              column: field.column,
              symbol: field.name,
            })
            continue
          }
          const compiled = compileTypeAst(
            field.typeAst,
            enumMap,
            diagnostics,
            field.line,
            field.column,
          )
          const propSchema: JsonSchema = { ...compiled.schema }
          const { doc: fieldDoc, format: explicitFormat } = applyFieldConstraintDecorators(
            field.decorators,
            propSchema,
            diagnostics,
          )
          const options = buildColumnConfigFromDecorators(
            field.decorators,
            compiled,
            field.hasDefault,
            field.defaultValue,
            diagnostics,
          )
          const resolvedFormat = explicitFormat ?? compiled.formatHint
          const typeIdentifier =
            resolvedFormat === 'email'
              ? 'email'
              : resolvedFormat === 'uuid'
                ? 'uuid'
                : resolvedFormat === 'uri'
                  ? 'url'
                  : resolvedFormat === 'date-time'
                    ? 'datetime'
                    : resolvedFormat === 'date'
                      ? 'date'
                      : compiled.typeIdentifier

          attributes.push({
            identifier: field.name,
            name: field.name,
            ...(fieldDoc ? { description: fieldDoc } : {}),
            typeIdentifier,
            isRequired: !field.optional,
            ...(options ? { options } : {}),
          })
        }

        blueprintTables.push({
          identifier: tableIdentifier,
          ...(description ? { description } : {}),
          attributes,
        })
      }
    }

    if (keyRuleDec) {
      const ruleCode =
        typeof keyRuleDec.args[0] === 'string'
          ? keyRuleDec.args[0].trim().toUpperCase()
          : ''
      const archetypeRaw =
        typeof keyRuleDec.args[1] === 'string' ? keyRuleDec.args[1].trim() : ''
      const prefix =
        typeof keyRuleDec.args[2] === 'string'
          ? keyRuleDec.args[2].trim().toUpperCase()
          : ''
      const scopeRaw =
        typeof keyRuleDec.args[3] === 'string'
          ? keyRuleDec.args[3].trim().toUpperCase()
          : 'GLOBAL'
      const paddingWidth =
        typeof keyRuleDec.args[4] === 'number' ? keyRuleDec.args[4] : 4
      const resetPolicyRaw =
        typeof keyRuleDec.args[5] === 'string'
          ? keyRuleDec.args[5].trim().toUpperCase()
          : 'NEVER'
      const gapPolicyRaw =
        typeof keyRuleDec.args[6] === 'string'
          ? keyRuleDec.args[6].trim().toUpperCase()
          : 'GAP_ALLOWED'
      const checkDigitRaw =
        typeof keyRuleDec.args[7] === 'string'
          ? keyRuleDec.args[7].trim().toUpperCase()
          : 'NONE'
      const targetColumn =
        typeof keyRuleDec.args[8] === 'string' && keyRuleDec.args[8].trim().length > 0
          ? keyRuleDec.args[8].trim()
          : null

      if (!ruleCode || !archetypeRaw || !prefix) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_INVALID_KEY_RULE',
          message: `@keyRule in model '${model.name}' requires non-empty ruleCode, archetype, and prefix`,
          line: keyRuleDec.line,
          column: keyRuleDec.column,
          symbol: model.name,
        })
      } else if (seenKeyRuleCodes.has(ruleCode)) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_DUPLICATE_KEY_RULE',
          message: `Duplicate @keyRule ruleCode '${ruleCode}'`,
          line: keyRuleDec.line,
          column: keyRuleDec.column,
          symbol: ruleCode,
        })
      } else {
        seenKeyRuleCodes.add(ruleCode)
        const ruleDef: KeyRuleDefinition = {
          ruleCode,
          archetype: archetypeRaw as WorkflowArchetype,
          prefix,
          scope: scopeRaw as KeyScope,
          paddingWidth,
          resetPolicy: resetPolicyRaw as KeyResetPolicy,
          gapPolicy: gapPolicyRaw as KeyGapPolicy,
          checkDigit: checkDigitRaw as KeyCheckDigitMode,
          separator: '-',
          targetTable: targetTableFromModel,
          targetColumn,
          linkedSpecCode: linkedSpecCodeFromModel,
          ...(modelDoc ? { description: modelDoc } : {}),
        }

        const ruleIssues = validateKeyRuleDefinition(ruleDef)
        let hasRuleError = false
        for (const issue of ruleIssues) {
          diagnostics.push({
            severity: issue.severity,
            code: issue.code,
            message: issue.message,
            line: keyRuleDec.line,
            column: keyRuleDec.column,
            symbol: ruleCode,
          })
          if (issue.severity === 'error') {
            hasRuleError = true
          }
        }

        if (!hasRuleError) {
          keyRules.push(ruleDef)
        }
      }
    }
  }

  const bundle: TypeSpecSchemaBundle = {
    codecVersion: TYPESPEC_CODEC_VERSION,
    namespace: state.namespace,
    ...(state.doc ? { doc: state.doc } : {}),
    enums,
    tier0Types,
    workflowSpecs,
    keyRules,
    ...(blueprintTables.length > 0
      ? {
          blueprint: {
            name: state.namespace,
            ...(state.doc ? { description: state.doc } : {}),
            tables: blueprintTables,
          },
        }
      : {}),
  }

  return {
    ok: diagnostics.every((d) => d.severity !== 'error'),
    bundle,
    diagnostics,
  }
}

export function parseTypeSpecToSchemaOrThrow(tspSource: string): TypeSpecSchemaBundle {
  const result = parseTypeSpecToSchema(tspSource)
  if (!result.ok) {
    const first = result.diagnostics.find((d) => d.severity === 'error')
    throw new ValidationException(
      `Invalid TypeSpec schema${first?.line ? ` at line ${first.line}:${first.column ?? 1}` : ''}: ${first?.message ?? 'parse error'}`,
      { diagnostics: result.diagnostics },
    )
  }
  return result.bundle
}

function escapeTspString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
}

function quoteTsp(value: string): string {
  return `"${escapeTspString(value)}"`
}

function formatTspLiteral(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return quoteTsp(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTspLiteral(item)).join(', ')}]`
  }
  return quoteTsp(JSON.stringify(value))
}

function toPascalIdent(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join('')
  const base = cleaned || fallback
  return /^[A-Za-z_]/.test(base) ? base : `M${base}`
}

function formatJsonSchemaTypeExpr(schema: JsonSchema): string {
  const types = Array.isArray(schema.type)
    ? schema.type
    : typeof schema.type === 'string'
      ? [schema.type]
      : []
  const nullable = types.includes('null')
  const nonNullType = types.find((t) => t !== 'null')

  let expr: string
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const nonNullEnum = schema.enum.filter((item) => item !== null)
    if (nonNullEnum.every((item) => typeof item === 'string')) {
      expr = nonNullEnum.map((item) => quoteTsp(String(item))).join(' | ')
    } else if (nonNullEnum.length > 0) {
      expr = nonNullEnum.map((item) => formatTspLiteral(item)).join(' | ')
    } else {
      expr = 'null'
    }
  } else if (nonNullType === 'array') {
    const itemExpr = schema.items ? formatJsonSchemaTypeExpr(schema.items) : 'unknown'
    const needsParens = itemExpr.includes('|')
    expr = `${needsParens ? `(${itemExpr})` : itemExpr}[]`
  } else if (nonNullType === 'object') {
    expr = 'Record<unknown>'
  } else if (nonNullType === 'integer') {
    expr = 'int32'
  } else if (nonNullType === 'number') {
    expr = 'float64'
  } else if (nonNullType === 'boolean') {
    expr = 'boolean'
  } else if (nonNullType === 'string') {
    if (schema.format === 'date-time') expr = 'utcDateTime'
    else if (schema.format === 'date') expr = 'plainDate'
    else if (schema.format === 'uri') expr = 'url'
    else expr = 'string'
  } else if (nonNullType === 'null') {
    return 'null'
  } else {
    expr = 'unknown'
  }

  return nullable ? `${expr} | null` : expr
}

function emitJsonSchemaField(name: string, schema: JsonSchema, required: boolean): string[] {
  const lines: string[] = []
  if (schema.description) lines.push(`  @doc(${quoteTsp(schema.description)})`)
  if (schema.pattern) lines.push(`  @pattern(${quoteTsp(schema.pattern)})`)
  if (schema.minLength !== undefined) lines.push(`  @minLength(${schema.minLength})`)
  if (schema.maxLength !== undefined) lines.push(`  @maxLength(${schema.maxLength})`)
  if (schema.minimum !== undefined) lines.push(`  @minValue(${schema.minimum})`)
  if (schema.exclusiveMinimum !== undefined) lines.push(`  @minValueExclusive(${schema.exclusiveMinimum})`)
  if (schema.maximum !== undefined) lines.push(`  @maxValue(${schema.maximum})`)
  if (schema.exclusiveMaximum !== undefined) lines.push(`  @maxValueExclusive(${schema.exclusiveMaximum})`)
  if (schema.minItems !== undefined) lines.push(`  @minItems(${schema.minItems})`)
  if (schema.maxItems !== undefined) lines.push(`  @maxItems(${schema.maxItems})`)

  const implicitFormat =
    schema.format === 'date-time' || schema.format === 'date' || schema.format === 'uri'
  if (schema.format && !implicitFormat) {
    lines.push(`  @format(${quoteTsp(schema.format)})`)
  }

  const safeFieldName = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : quoteTsp(name)
  const typeExpr = formatJsonSchemaTypeExpr(schema)
  const defaultSuffix =
    schema.default !== undefined ? ` = ${formatTspLiteral(schema.default)}` : ''
  lines.push(`  ${safeFieldName}${required ? '' : '?'}: ${typeExpr}${defaultSuffix};`)
  return lines
}

function mapEavAttrToTypeExpr(attr: IaAttributeSpec): {
  typeExpr: string
  extraDecorators: string[]
} {
  const extraDecorators: string[] = []
  if (attr.options?.enumValues && attr.options.enumValues.length > 0) {
    return {
      typeExpr: attr.options.enumValues.map((v) => quoteTsp(v)).join(' | '),
      extraDecorators,
    }
  }

  switch (attr.typeIdentifier) {
    case 'integer':
      return { typeExpr: 'int32', extraDecorators }
    case 'number':
      return { typeExpr: 'float64', extraDecorators }
    case 'boolean':
      return { typeExpr: 'boolean', extraDecorators }
    case 'datetime':
      return { typeExpr: 'utcDateTime', extraDecorators }
    case 'date':
      return { typeExpr: 'plainDate', extraDecorators }
    case 'url':
      return { typeExpr: 'url', extraDecorators }
    case 'email':
      extraDecorators.push('@format("email")')
      return { typeExpr: 'string', extraDecorators }
    case 'uuid':
      extraDecorators.push('@format("uuid")')
      return { typeExpr: 'string', extraDecorators }
    case 'json':
      return { typeExpr: 'Record<unknown>', extraDecorators }
    default:
      return { typeExpr: 'string', extraDecorators }
  }
}

function allocateModelName(
  candidate: string,
  usedNames: Set<string>,
): string {
  if (!usedNames.has(candidate)) {
    usedNames.add(candidate)
    return candidate
  }
  let suffix = 2
  while (usedNames.has(`${candidate}${suffix}`)) {
    suffix += 1
  }
  const unique = `${candidate}${suffix}`
  usedNames.add(unique)
  return unique
}

/**
 * Emits a canonical, deterministically formatted TypeSpec (`.tsp`) schema document
 * that round-trips cleanly back through `parseTypeSpecToSchema`.
 */
export function emitTypeSpecFromSchema(
  bundle: TypeSpecSchemaBundle,
  options: EmitTypeSpecOptions = {},
): string {
  const namespace = options.namespace?.trim() || bundle.namespace || 'BunGraphDb.Custom'
  const doc = options.headerDoc ?? bundle.doc
  const lines: string[] = []

  if (options.includeHeaderComment !== false) {
    lines.push(`// Generated by bun-graph-db TypeSpec Bidirectional Codec v${TYPESPEC_CODEC_VERSION}`)
  }
  if (doc) {
    lines.push(`@doc(${quoteTsp(doc)})`)
  }
  lines.push(`namespace ${namespace};`)

  const usedModelNames = new Set<string>()
  for (const enumDef of bundle.enums) {
    usedModelNames.add(enumDef.name)
  }

  const sortedEnums = [...bundle.enums].sort((a, b) => a.name.localeCompare(b.name))
  for (const enumDef of sortedEnums) {
    lines.push('')
    if (enumDef.doc) lines.push(`@doc(${quoteTsp(enumDef.doc)})`)
    lines.push(`enum ${enumDef.name} {`)
    for (const member of enumDef.members) {
      if (member.value === member.name) {
        lines.push(`  ${member.name},`)
      } else {
        lines.push(`  ${member.name}: ${quoteTsp(member.value)},`)
      }
    }
    lines.push('}')
  }

  const tier0ByCode = new Map(bundle.tier0Types.map((td) => [td.typeCode, td]))
  const consumedTier0 = new Set<string>()
  const sortedKeyRules = [...(bundle.keyRules ?? [])].sort((a, b) =>
    a.ruleCode.localeCompare(b.ruleCode),
  )
  const consumedKeyRules = new Set<string>()
  const formatKeyRuleDecorator = (rule: KeyRuleDefinition): string => {
    const args: string[] = [
      quoteTsp(rule.ruleCode),
      quoteTsp(rule.archetype),
      quoteTsp(rule.prefix),
      quoteTsp(rule.scope),
      String(rule.paddingWidth ?? 4),
      quoteTsp(rule.resetPolicy ?? 'NEVER'),
      quoteTsp(rule.gapPolicy ?? 'GAP_ALLOWED'),
      quoteTsp(rule.checkDigit ?? 'NONE'),
    ]
    if (rule.targetColumn) {
      args.push(quoteTsp(rule.targetColumn))
    }
    return `@keyRule(${args.join(', ')})`
  }
  const sortedSpecs = [...bundle.workflowSpecs].sort((a, b) => a.specCode.localeCompare(b.specCode))

  for (const spec of sortedSpecs) {
    lines.push('')
    const linkedTier0 = spec.linkedTypeCode ? tier0ByCode.get(spec.linkedTypeCode) : undefined
    if (linkedTier0) {
      consumedTier0.add(linkedTier0.typeCode)
    }

    const effectiveSchema = linkedTier0?.payloadSchema ?? spec.payloadSchema
    if (spec.artifactTypeName) {
      lines.push(`@doc(${quoteTsp(spec.artifactTypeName)})`)
    }
    const upstreamLiteral = `[${spec.upstreamRefSpecs.map((ref) => quoteTsp(ref)).join(', ')}]`
    lines.push(
      `@workflowSpec(${quoteTsp(spec.specCode)}, ${quoteTsp(spec.archetype)}, ${quoteTsp(spec.numberingBoundary)}, ${quoteTsp(spec.idPattern)}, ${upstreamLiteral}, ${quoteTsp(spec.isolationPolicy)}, ${quoteTsp(spec.domainProfile)}, ${spec.linkedTypeCode ? quoteTsp(spec.linkedTypeCode) : 'null'})`,
    )
    const linkedKeyRule = sortedKeyRules.find(
      (rule) => rule.linkedSpecCode === spec.specCode && !consumedKeyRules.has(rule.ruleCode),
    )
    if (linkedKeyRule) {
      consumedKeyRules.add(linkedKeyRule.ruleCode)
      lines.push(formatKeyRuleDecorator(linkedKeyRule))
    }
    if (linkedTier0) {
      lines.push(
        `@artifactType(${quoteTsp(linkedTier0.typeCode)}, ${quoteTsp(linkedTier0.category)}, ${String(linkedTier0.isTemporal)})`,
      )
      if (linkedTier0.payloadSchema.additionalProperties !== false) {
        lines.push('@openModel')
      }
    }

    const modelName = allocateModelName(toPascalIdent(spec.specCode, 'WorkflowSpec'), usedModelNames)
    const properties = effectiveSchema?.properties ?? {}
    const requiredSet = new Set(effectiveSchema?.required ?? [])
    const propKeys = Object.keys(properties).sort()
    if (propKeys.length === 0) {
      lines.push(`model ${modelName} {}`)
    } else {
      lines.push(`model ${modelName} {`)
      for (const propName of propKeys) {
        const propSchema = properties[propName]
        if (!propSchema) continue
        lines.push(...emitJsonSchemaField(propName, propSchema, requiredSet.has(propName)))
      }
      lines.push('}')
    }
  }

  const standaloneTier0 = [...bundle.tier0Types]
    .filter((td) => !consumedTier0.has(td.typeCode))
    .sort((a, b) => a.typeCode.localeCompare(b.typeCode))

  for (const td of standaloneTier0) {
    lines.push('')
    lines.push(
      `@artifactType(${quoteTsp(td.typeCode)}, ${quoteTsp(td.category)}, ${String(td.isTemporal)})`,
    )
    if (td.payloadSchema.additionalProperties !== false) {
      lines.push('@openModel')
    }
    const modelName = allocateModelName(toPascalIdent(td.typeCode, 'ArtifactType'), usedModelNames)
    const properties = td.payloadSchema.properties ?? {}
    const requiredSet = new Set(td.payloadSchema.required ?? [])
    const propKeys = Object.keys(properties).sort()
    if (propKeys.length === 0) {
      lines.push(`model ${modelName} {}`)
    } else {
      lines.push(`model ${modelName} {`)
      for (const propName of propKeys) {
        const propSchema = properties[propName]
        if (!propSchema) continue
        lines.push(...emitJsonSchemaField(propName, propSchema, requiredSet.has(propName)))
      }
      lines.push('}')
    }
  }

  const sortedTables = [...(bundle.blueprint?.tables ?? [])].sort((a, b) =>
    a.identifier.localeCompare(b.identifier),
  )

  for (const table of sortedTables) {
    lines.push('')
    if (table.description) {
      lines.push(`@doc(${quoteTsp(table.description)})`)
      lines.push(`@eavTable(${quoteTsp(table.identifier)}, ${quoteTsp(table.description)})`)
    } else {
      lines.push(`@eavTable(${quoteTsp(table.identifier)})`)
    }
    const tableKeyRule = sortedKeyRules.find(
      (rule) => rule.targetTable === table.identifier && !consumedKeyRules.has(rule.ruleCode),
    )
    if (tableKeyRule) {
      consumedKeyRules.add(tableKeyRule.ruleCode)
      lines.push(formatKeyRuleDecorator(tableKeyRule))
    }

    const modelName = allocateModelName(
      `${toPascalIdent(table.identifier, 'Eav')}Table`,
      usedModelNames,
    )
    const attrs = [...(table.attributes ?? [])].sort((a, b) =>
      a.identifier.localeCompare(b.identifier),
    )

    if (attrs.length === 0) {
      lines.push(`model ${modelName} {}`)
      continue
    }

    lines.push(`model ${modelName} {`)
    for (const attr of attrs) {
      if (attr.description) lines.push(`  @doc(${quoteTsp(attr.description)})`)
      const { typeExpr, extraDecorators } = mapEavAttrToTypeExpr(attr)
      for (const extra of extraDecorators) {
        lines.push(`  ${extra}`)
      }
      const opts = attr.options
      if (opts?.role) {
        lines.push(`  @columnRole(${quoteTsp(opts.role)})`)
      }
      if (opts?.reference) {
        const fkArgs = [quoteTsp(opts.reference.targetTable)]
        if (opts.reference.cardinality || opts.reference.onDelete || opts.reference.relationType) {
          fkArgs.push(quoteTsp(opts.reference.cardinality ?? 'N:1'))
        }
        if (opts.reference.onDelete || opts.reference.relationType) {
          fkArgs.push(quoteTsp(opts.reference.onDelete ?? 'restrict'))
        }
        if (opts.reference.relationType) {
          fkArgs.push(quoteTsp(opts.reference.relationType))
        }
        lines.push(`  @fk(${fkArgs.join(', ')})`)
      }
      if (opts?.searchable) lines.push('  @searchable')
      if (opts?.facetable) lines.push('  @facetable')
      if (opts?.filterable) lines.push('  @filterable')
      if (opts?.sortable) lines.push('  @sortable')
      if (opts?.hidden) lines.push('  @hidden')

      const safeIdent = /^[A-Za-z_][A-Za-z0-9_]*$/.test(attr.identifier)
        ? attr.identifier
        : quoteTsp(attr.identifier)
      const defaultSuffix =
        opts?.defaultValue !== undefined ? ` = ${formatTspLiteral(opts.defaultValue)}` : ''
      lines.push(`  ${safeIdent}${attr.isRequired ? '' : '?'}: ${typeExpr}${defaultSuffix};`)
    }
    lines.push('}')
  }

  const standaloneKeyRules = sortedKeyRules.filter(
    (rule) => !consumedKeyRules.has(rule.ruleCode),
  )
  for (const rule of standaloneKeyRules) {
    lines.push('')
    if (rule.description) {
      lines.push(`@doc(${quoteTsp(rule.description)})`)
    }
    lines.push(formatKeyRuleDecorator(rule))
    const modelName = allocateModelName(
      `${toPascalIdent(rule.ruleCode, 'KeyRule')}KeyRule`,
      usedModelNames,
    )
    lines.push(`model ${modelName} {}`)
  }

  lines.push('')
  return lines.join('\n')
}
