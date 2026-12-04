import { ensureWorkflowFrameworkAttributeTypes } from '@/application/blueprints/WorkflowFrameworkBlueprint.js'
import {
  KEY_COUNTERS_TABLE,
  KEY_ISSUANCE_LEDGER_TABLE,
  KEY_RULES_TABLE,
} from '@/application/services/EavGovernanceGuard.js'
import type { InformationArchitectureBlueprint } from '@/application/services/InformationArchitectureTypes.js'
import { AttributeType } from '@/domain/entities/AttributeType.js'
import type { IAttributeTypeRepository } from '@/domain/repositories/IAttributeTypeRepository.js'

interface CustomAttributeTypeDef {
  identifier: string
  jsonType: string
  description: string
  validationSchema?: string
  defaultValue?: string
}

const KEY_ISSUANCE_ATTRIBUTE_TYPES: readonly CustomAttributeTypeDef[] = [
  {
    identifier: 'enum_key_scope',
    jsonType: 'string',
    description: 'Counter bucket scope (GLOBAL, YEARLY, MONTHLY, DOMAIN)',
    validationSchema: '{"enum":["GLOBAL","YEARLY","MONTHLY","DOMAIN"]}',
    defaultValue: '"GLOBAL"',
  },
  {
    identifier: 'enum_key_reset_policy',
    jsonType: 'string',
    description: 'Counter reset policy (NEVER, YEARLY, MONTHLY)',
    validationSchema: '{"enum":["NEVER","YEARLY","MONTHLY"]}',
    defaultValue: '"NEVER"',
  },
  {
    identifier: 'enum_key_gap_policy',
    jsonType: 'string',
    description: 'Sequence gap policy (GAP_ALLOWED, GAPLESS_STRICT)',
    validationSchema: '{"enum":["GAP_ALLOWED","GAPLESS_STRICT"]}',
    defaultValue: '"GAP_ALLOWED"',
  },
  {
    identifier: 'enum_key_issuance_status',
    jsonType: 'string',
    description: 'Issued key lifecycle state (RESERVED, COMMITTED, VOIDED)',
    validationSchema: '{"enum":["RESERVED","COMMITTED","VOIDED"]}',
    defaultValue: '"COMMITTED"',
  },
  {
    identifier: 'enum_key_check_digit',
    jsonType: 'string',
    description: 'Check digit algorithm (NONE, MOD36)',
    validationSchema: '{"enum":["NONE","MOD36"]}',
    defaultValue: '"NONE"',
  },
]

/**
 * Idempotently registers attribute types required by the Key Issuance System.
 */
export async function ensureKeyIssuanceAttributeTypes(
  attributeTypeRepository: IAttributeTypeRepository,
): Promise<void> {
  await ensureWorkflowFrameworkAttributeTypes(attributeTypeRepository)

  for (const def of KEY_ISSUANCE_ATTRIBUTE_TYPES) {
    const existing = await attributeTypeRepository.findByIdentifier(def.identifier)
    if (existing) continue

    const created = AttributeType.create(
      def.identifier,
      def.jsonType,
      undefined,
      def.description,
      def.validationSchema,
      undefined,
      def.defaultValue,
    )
    await attributeTypeRepository.save(created)
  }
}

/**
 * 3-table EAV Information Architecture Blueprint for governed Key Design & Issuance:
 * - `key_rules`: SSOT declarative numbering policy registry
 * - `key_counters`: monotonic per-rule+scope counters
 * - `key_issuance_ledger`: append-only issuance, reservation, commit, and void audit log
 */
export function createKeyIssuanceBlueprint(): InformationArchitectureBlueprint {
  return {
    name: 'key-issuance-v1',
    version: '1.0.0',
    description:
      'Governed Key Design & Monotonic Key Issuance System (Rules, Counters, Append-Only Audit Ledger) aligned with the 4-Stage Workflow Archetypes.',
    relationTypes: [
      {
        identifier: 'allocatedByRule',
        description: 'Links an issued key ledger record to its governing key rule',
        category: 'reference',
      },
      {
        identifier: 'boundToTarget',
        description: 'Links an issued key ledger record to the target EAV entity node',
        category: 'reference',
      },
    ],
    tables: [
      {
        identifier: KEY_RULES_TABLE,
        description: 'Key Issuance Rule Registry (SSOT)',
        docs: [
          {
            category: 'spec',
            version: 1,
            content:
              'Stores archetype-validated key formatting, scope, reset, gap, check-digit, and target table/column bindings.',
          },
        ],
        attributes: [
          {
            identifier: 'rule_code',
            name: 'Rule Code',
            description: 'Unique uppercase rule code',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'slug', searchable: true, sortable: true, displayOrder: 1 },
          },
          {
            identifier: 'archetype',
            name: 'Archetype',
            description: 'Workflow archetype governed by this key rule',
            typeIdentifier: 'enum_workflow_archetype',
            isRequired: true,
            options: {
              role: 'category',
              facetable: true,
              filterable: true,
              enumValues: [
                'REFERENCE_MASTER',
                'UPSTREAM_ARRANGEMENT',
                'ATOMIC',
                'DOWNSTREAM_ARRANGEMENT',
                'LEDGER',
              ],
              displayOrder: 2,
            },
          },
          {
            identifier: 'prefix',
            name: 'Prefix',
            description: 'Leading alphanumeric prefix',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'custom', filterable: true, displayOrder: 3 },
          },
          {
            identifier: 'scope',
            name: 'Scope',
            description: 'Bucket scope (GLOBAL, YEARLY, MONTHLY, DOMAIN)',
            typeIdentifier: 'enum_key_scope',
            isRequired: true,
            options: {
              role: 'category',
              facetable: true,
              enumValues: ['GLOBAL', 'YEARLY', 'MONTHLY', 'DOMAIN'],
              defaultValue: 'GLOBAL',
              displayOrder: 4,
            },
          },
          {
            identifier: 'padding_width',
            name: 'Padding Width',
            description: 'Zero-padded sequence width (2..10)',
            typeIdentifier: 'positive_integer',
            isRequired: true,
            options: { role: 'metric', defaultValue: 4, displayOrder: 5 },
          },
          {
            identifier: 'reset_policy',
            name: 'Reset Policy',
            description: 'Counter reset policy (NEVER, YEARLY, MONTHLY)',
            typeIdentifier: 'enum_key_reset_policy',
            isRequired: true,
            options: {
              role: 'custom',
              enumValues: ['NEVER', 'YEARLY', 'MONTHLY'],
              defaultValue: 'NEVER',
              displayOrder: 6,
            },
          },
          {
            identifier: 'gap_policy',
            name: 'Gap Policy',
            description: 'Number gap policy (GAP_ALLOWED, GAPLESS_STRICT)',
            typeIdentifier: 'enum_key_gap_policy',
            isRequired: true,
            options: {
              role: 'custom',
              enumValues: ['GAP_ALLOWED', 'GAPLESS_STRICT'],
              defaultValue: 'GAP_ALLOWED',
              displayOrder: 7,
            },
          },
          {
            identifier: 'check_digit',
            name: 'Check Digit',
            description: 'Optional check digit mode (NONE, MOD36)',
            typeIdentifier: 'enum_key_check_digit',
            isRequired: true,
            options: {
              role: 'custom',
              enumValues: ['NONE', 'MOD36'],
              defaultValue: 'NONE',
              displayOrder: 8,
            },
          },
          {
            identifier: 'separator',
            name: 'Separator',
            description: 'Token separator (- or _)',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'custom', defaultValue: '-', displayOrder: 9 },
          },
          {
            identifier: 'id_pattern',
            name: 'ID Pattern',
            description: 'Derived anchored regex pattern',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'custom', displayOrder: 10 },
          },
          {
            identifier: 'target_table',
            name: 'Target Table',
            description: 'Bound target table identifier or null',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'custom', filterable: true, displayOrder: 11 },
          },
          {
            identifier: 'target_column',
            name: 'Target Column',
            description: 'Bound target column identifier or null',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'custom', displayOrder: 12 },
          },
          {
            identifier: 'linked_spec_code',
            name: 'Linked Workflow Spec',
            description: 'Linked workflow_archetype_specs specCode or null',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'custom', displayOrder: 13 },
          },
          {
            identifier: 'description',
            name: 'Description',
            description: 'Rule description',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'body', displayOrder: 14 },
          },
        ],
      },
      {
        identifier: KEY_COUNTERS_TABLE,
        description: 'Monotonic Per-Rule Scope Counters',
        docs: [
          {
            category: 'spec',
            version: 1,
            content:
              'Tracks strictly non-decreasing sequence high-water marks per (rule_code, scope_bucket).',
          },
        ],
        attributes: [
          {
            identifier: 'counter_key',
            name: 'Counter Key',
            description: 'Composite key (<rule_code>::<scope_bucket>)',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'slug', searchable: true, displayOrder: 1 },
          },
          {
            identifier: 'rule_code',
            name: 'Rule Code',
            description: 'Governing rule code',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'category', filterable: true, displayOrder: 2 },
          },
          {
            identifier: 'scope_bucket',
            name: 'Scope Bucket',
            description: 'Resolved bucket identifier (GLOBAL, YYYY, YYYYMM, DOMAIN...)',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'custom', filterable: true, displayOrder: 3 },
          },
          {
            identifier: 'next_value',
            name: 'Last Allocated Sequence',
            description: 'Strictly non-decreasing integer sequence watermark',
            typeIdentifier: 'integer',
            isRequired: true,
            options: { role: 'metric', sortable: true, defaultValue: 0, displayOrder: 4 },
          },
          {
            identifier: 'last_issued_key',
            name: 'Last Issued Key',
            description: 'Most recently issued key in this bucket',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'custom', displayOrder: 5 },
          },
          {
            identifier: 'updated_at_iso',
            name: 'Updated At',
            description: 'ISO-8601 timestamp of last sequence advance',
            typeIdentifier: 'datetime',
            isRequired: true,
            options: { role: 'date', sortable: true, displayOrder: 6 },
          },
        ],
      },
      {
        identifier: KEY_ISSUANCE_LEDGER_TABLE,
        description: 'Append-Only Key Issuance & Audit Ledger',
        docs: [
          {
            category: 'spec',
            version: 1,
            content:
              'Immutable issuance history tracking RESERVED -> COMMITTED / VOIDED transitions, idempotency keys, and entity bindings.',
          },
        ],
        attributes: [
          {
            identifier: 'issuance_id',
            name: 'Issuance ID',
            description: 'Unique issuance record UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'custom', hidden: true, displayOrder: 1 },
          },
          {
            identifier: 'rule_code',
            name: 'Rule Code',
            description: 'Key rule that produced this key',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'category', facetable: true, filterable: true, displayOrder: 2 },
          },
          {
            identifier: 'archetype',
            name: 'Archetype',
            description: 'Logical archetype',
            typeIdentifier: 'enum_workflow_archetype',
            isRequired: true,
            options: {
              role: 'category',
              facetable: true,
              enumValues: [
                'REFERENCE_MASTER',
                'UPSTREAM_ARRANGEMENT',
                'ATOMIC',
                'DOWNSTREAM_ARRANGEMENT',
                'LEDGER',
              ],
              displayOrder: 3,
            },
          },
          {
            identifier: 'scope_bucket',
            name: 'Scope Bucket',
            description: 'Bucket string used for counter allocation',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'custom', filterable: true, displayOrder: 4 },
          },
          {
            identifier: 'sequence_no',
            name: 'Sequence No',
            description: 'Monotonic integer allocated inside the bucket',
            typeIdentifier: 'positive_integer',
            isRequired: true,
            options: { role: 'metric', sortable: true, displayOrder: 5 },
          },
          {
            identifier: 'issued_key',
            name: 'Issued Key',
            description: 'Formatted canonical identifier',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'slug', searchable: true, sortable: true, displayOrder: 6 },
          },
          {
            identifier: 'status',
            name: 'Status',
            description: 'RESERVED | COMMITTED | VOIDED',
            typeIdentifier: 'enum_key_issuance_status',
            isRequired: true,
            options: {
              role: 'status',
              facetable: true,
              filterable: true,
              enumValues: ['RESERVED', 'COMMITTED', 'VOIDED'],
              defaultValue: 'COMMITTED',
              displayOrder: 7,
            },
          },
          {
            identifier: 'idempotency_key',
            name: 'Idempotency Key',
            description: 'Caller idempotency token for retry safety',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'custom', filterable: true, displayOrder: 8 },
          },
          {
            identifier: 'target_table',
            name: 'Target Table',
            description: 'Bound entity table identifier',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'custom', filterable: true, displayOrder: 9 },
          },
          {
            identifier: 'target_column',
            name: 'Target Column',
            description: 'Bound entity column identifier',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'custom', displayOrder: 10 },
          },
          {
            identifier: 'target_node_id',
            name: 'Target Node ID',
            description: 'Bound EAV node ID',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'custom', displayOrder: 11 },
          },
          {
            identifier: 'issued_by',
            name: 'Issued By',
            description: 'Actor or subsystem that requested allocation',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'custom', displayOrder: 12 },
          },
          {
            identifier: 'expires_at',
            name: 'Expires At',
            description: 'Reservation expiry timestamp (ISO-8601) or null',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'date', displayOrder: 13 },
          },
          {
            identifier: 'committed_at',
            name: 'Committed At',
            description: 'Commit timestamp (ISO-8601) or null',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'date', displayOrder: 14 },
          },
          {
            identifier: 'voided_at',
            name: 'Voided At',
            description: 'Void timestamp (ISO-8601) or null',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'date', displayOrder: 15 },
          },
          {
            identifier: 'void_reason',
            name: 'Void Reason',
            description: 'Reason for voiding/expiring a reservation',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'body', displayOrder: 16 },
          },
        ],
      },
    ],
  }
}
