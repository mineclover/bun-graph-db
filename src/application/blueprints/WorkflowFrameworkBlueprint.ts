import {
  createSequenceLedgerBlueprint,
  ensureSequenceLedgerAttributeTypes,
} from '@/application/blueprints/SequenceLedgerBlueprint.js'
import {
  ARTIFACT_TYPE_DEFS_TABLE,
  REFERENCE_MASTERS_TABLE,
  UPSTREAM_PLAN_ITEMS_TABLE,
  UPSTREAM_PLANS_TABLE,
  WORKFLOW_ARCHETYPE_SPECS_TABLE,
} from '@/application/services/EavGovernanceGuard.js'
import type { InformationArchitectureBlueprint } from '@/application/services/InformationArchitectureTypes.js'
import { TableSchemaProjectionService } from '@/application/services/TableSchemaProjectionService.js'
import { AttributeType } from '@/domain/entities/AttributeType.js'
import type { IAttributeTypeRepository } from '@/domain/repositories/IAttributeTypeRepository.js'

interface CustomAttributeTypeDef {
  identifier: string
  jsonType: string
  format?: string
  description: string
  validationSchema?: string
  defaultValue?: string
}

const WORKFLOW_FRAMEWORK_ATTRIBUTE_TYPES: readonly CustomAttributeTypeDef[] = [
  {
    identifier: 'enum_workflow_archetype',
    jsonType: 'string',
    description: '4-stage framework logical archetype',
    validationSchema:
      '{"enum":["REFERENCE_MASTER","UPSTREAM_ARRANGEMENT","ATOMIC","DOWNSTREAM_ARRANGEMENT","LEDGER"]}',
  },
  {
    identifier: 'enum_master_status',
    jsonType: 'string',
    description: 'Reference master lifecycle status',
    validationSchema: '{"enum":["DRAFT","APPROVED","DEPRECATED"]}',
    defaultValue: '"DRAFT"',
  },
  {
    identifier: 'enum_plan_status',
    jsonType: 'string',
    description: 'Upstream arrangement plan lifecycle status',
    validationSchema: '{"enum":["PLANNING","APPROVED","ARCHIVED"]}',
    defaultValue: '"PLANNING"',
  },
  {
    identifier: 'enum_plan_item_status',
    jsonType: 'string',
    description: 'Upstream plan item materialization status',
    validationSchema: '{"enum":["CONCEPT","READY","MATERIALIZED","DROPPED"]}',
    defaultValue: '"CONCEPT"',
  },
  {
    identifier: 'master_code_id',
    jsonType: 'string',
    description: 'Reference master immutable identifier (e.g. CHAR-0001, ITEM-100)',
    validationSchema: '{"pattern":"^[A-Za-z][A-Za-z0-9_-]{1,63}$"}',
  },
  {
    identifier: 'nullable_string',
    jsonType: 'string',
    description: 'Nullable string value',
    validationSchema: '{"type":["string","null"]}',
    defaultValue: 'null',
  },
]

/**
 * Idempotently registers both Sequence Ledger and 4-Stage Workflow Framework
 * custom `attribute_types` (including upgrading `enum_artifact_category` with `'REFERENCE'`).
 */
export async function ensureWorkflowFrameworkAttributeTypes(
  attributeTypeRepository: IAttributeTypeRepository,
): Promise<void> {
  await ensureSequenceLedgerAttributeTypes(attributeTypeRepository)

  const existingCategory = await attributeTypeRepository.findByIdentifier(
    'enum_artifact_category',
  )
  if (
    existingCategory &&
    !(existingCategory.getValidationSchema() ?? '').includes('"REFERENCE"')
  ) {
    const upgraded = AttributeType.fromDatabase(
      String(existingCategory.getId()),
      existingCategory.getIdentifier(),
      existingCategory.getJsonType(),
      existingCategory.getFormat(),
      existingCategory.getDescription(),
      '{"enum":["PRIMARY","ATTACHMENT","ASSEMBLY","REFERENCE"]}',
      existingCategory.getReferenceConfig(),
      existingCategory.getDefaultValue(),
      existingCategory.getExamples(),
      existingCategory.getCreatedAt(),
      new Date(),
    )
    await attributeTypeRepository.save(upgraded)
    TableSchemaProjectionService.clearCache()
  }

  for (const def of WORKFLOW_FRAMEWORK_ATTRIBUTE_TYPES) {
    const existing = await attributeTypeRepository.findByIdentifier(def.identifier)
    if (existing) continue

    const created = AttributeType.create(
      def.identifier,
      def.jsonType,
      def.format,
      def.description,
      def.validationSchema,
      undefined,
      def.defaultValue,
    )
    await attributeTypeRepository.save(created)
  }
}

/**
 * Full 10-table EAV Information Architecture Blueprint extending the 6-table Sequence Ledger
 * with Stage 2/4 `workflow_archetype_specs`, `reference_masters` (기준 원형),
 * and `upstream_plans` + `upstream_plan_items` (전단 편성 원형).
 */
export function createWorkflowFrameworkBlueprint(): InformationArchitectureBlueprint {
  const base = createSequenceLedgerBlueprint()
  return {
    name: 'workflow-framework-v1',
    version: '1.0.0',
    description:
      '4-Stage Workflow Architecture Framework (Reference Master, Upstream Arrangement, Atomic, Downstream Arrangement, Ledger) on Typed EAV.',
    relationTypes: [
      ...(base.relationTypes ?? []),
      {
        identifier: 'bindsReference',
        description: 'Derivation #1: Read-only binding from Arrangement/Atomic to Reference Master',
        category: 'reference',
      },
      {
        identifier: 'materializedFrom',
        description: 'Derivation #2: Links materialized Atomic artifact back to Upstream Plan item',
        category: 'structural',
      },
      {
        identifier: 'plannedIn',
        description: 'Containment edge from Upstream Plan item to parent Upstream Plan',
        category: 'structural',
      },
    ],
    tables: [
      ...base.tables,
      {
        identifier: WORKFLOW_ARCHETYPE_SPECS_TABLE,
        description: 'Stage 4 — 5-column workflow archetype worksheet specifications',
        docs: [
          {
            category: 'spec',
            version: 1,
            content:
              'Stores each domain deliverable type mapped to one of the 5 logical archetypes with numbering boundaries, upstream causal lineage, and change isolation rules.',
          },
        ],
        attributes: [
          {
            identifier: 'spec_code',
            name: 'Spec Code',
            description: 'Unique specification identifier',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'slug', searchable: true, filterable: true, displayOrder: 1 },
          },
          {
            identifier: 'domain_profile',
            name: 'Domain Profile',
            description: 'Domain profile name (e.g. video-production, erp-procurement)',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'category', facetable: true, filterable: true, displayOrder: 2 },
          },
          {
            identifier: 'artifact_type_name',
            name: 'Artifact Type Name',
            description: 'Human-readable deliverable name',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'title', searchable: true, displayOrder: 3 },
          },
          {
            identifier: 'archetype',
            name: 'Archetype',
            description: 'Assigned logical archetype',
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
              displayOrder: 4,
            },
          },
          {
            identifier: 'numbering_boundary',
            name: 'Numbering Boundary',
            description: 'Event boundary at which immutable/scoped IDs are assigned',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'summary', displayOrder: 5 },
          },
          {
            identifier: 'id_pattern',
            name: 'ID Pattern',
            description: 'Regex pattern governing assigned identifiers',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'custom', displayOrder: 6 },
          },
          {
            identifier: 'upstream_ref_specs',
            name: 'Upstream Ref Specs',
            description: 'Ordered list of upstream spec_codes in the causal chain',
            typeIdentifier: 'array',
            isRequired: true,
            options: { role: 'custom', defaultValue: [], displayOrder: 7 },
          },
          {
            identifier: 'isolation_policy',
            name: 'Isolation Policy',
            description: 'Change isolation policy when edits occur',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'body', displayOrder: 8 },
          },
          {
            identifier: 'linked_type_code',
            name: 'Linked Tier 0 Type Code',
            description: 'Optional Tier 0 artifact_type_defs.type_code',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'custom', displayOrder: 9 },
          },
        ],
      },
      {
        identifier: REFERENCE_MASTERS_TABLE,
        description: 'Reference Master (기준 원형) — cross-workflow invariant standard assets',
        docs: [
          {
            category: 'spec',
            version: 1,
            content:
              'Stores versioned cross-workflow Reference Masters. Once APPROVED, payload/hash are immutable; updates require revision_no + 1.',
          },
        ],
        attributes: [
          {
            identifier: 'master_id',
            name: 'Master ID',
            description: 'Reference master UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'slug', filterable: true, displayOrder: 1 },
          },
          {
            identifier: 'master_code',
            name: 'Master Code',
            description: 'Immutable business code (e.g. CHAR-0001, ITEM-0100)',
            typeIdentifier: 'master_code_id',
            isRequired: true,
            options: { role: 'slug', searchable: true, filterable: true, displayOrder: 2 },
          },
          {
            identifier: 'type_code',
            name: 'Type Code',
            description: 'Referenced Tier 0 type_code',
            typeIdentifier: 'type_code_id',
            isRequired: true,
            options: { role: 'category', facetable: true, filterable: true, displayOrder: 3 },
          },
          {
            identifier: 'type_def_node_id',
            name: 'Type Def Node',
            description: 'Foreign key to artifact_type_defs node',
            typeIdentifier: 'string',
            isRequired: true,
            options: {
              role: 'reference',
              reference: {
                targetTable: ARTIFACT_TYPE_DEFS_TABLE,
                cardinality: 'N:1',
                onDelete: 'restrict',
                relationType: 'instanceOfType',
                syncRelation: true,
              },
              displayOrder: 4,
            },
          },
          {
            identifier: 'revision_no',
            name: 'Revision No',
            description: 'Monotonic revision (>= 1)',
            typeIdentifier: 'positive_integer',
            isRequired: true,
            options: { role: 'metric', sortable: true, displayOrder: 5 },
          },
          {
            identifier: 'status',
            name: 'Status',
            description: 'Lifecycle status (DRAFT, APPROVED, DEPRECATED)',
            typeIdentifier: 'enum_master_status',
            isRequired: true,
            options: {
              role: 'status',
              facetable: true,
              filterable: true,
              enumValues: ['DRAFT', 'APPROVED', 'DEPRECATED'],
              defaultValue: 'DRAFT',
              displayOrder: 6,
            },
          },
          {
            identifier: 'content_sha256',
            name: 'Content SHA-256',
            description: 'Canonical SHA-256 digest of master payload',
            typeIdentifier: 'sha256_hex',
            isRequired: true,
            options: { role: 'custom', displayOrder: 7 },
          },
          {
            identifier: 'payload',
            name: 'Payload',
            description: 'Master specification validated against Tier 0 payload_schema',
            typeIdentifier: 'json',
            isRequired: true,
            options: { role: 'body', displayOrder: 8 },
          },
        ],
      },
      {
        identifier: UPSTREAM_PLANS_TABLE,
        description: 'Upstream Arrangement (전단 편성 원형) — pre-materialization flow & time/budget plans',
        attributes: [
          {
            identifier: 'plan_id',
            name: 'Plan ID',
            description: 'Plan UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'slug', filterable: true, displayOrder: 1 },
          },
          {
            identifier: 'plan_code',
            name: 'Plan Code',
            description: 'Human-readable plan code (e.g. PLAN-EP01)',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'slug', searchable: true, filterable: true, displayOrder: 2 },
          },
          {
            identifier: 'title',
            name: 'Title',
            description: 'Plan title',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'title', searchable: true, displayOrder: 3 },
          },
          {
            identifier: 'status',
            name: 'Status',
            description: 'Plan status (PLANNING, APPROVED, ARCHIVED)',
            typeIdentifier: 'enum_plan_status',
            isRequired: true,
            options: {
              role: 'status',
              facetable: true,
              filterable: true,
              enumValues: ['PLANNING', 'APPROVED', 'ARCHIVED'],
              defaultValue: 'PLANNING',
              displayOrder: 4,
            },
          },
          {
            identifier: 'total_budget_ms',
            name: 'Total Budget (ms)',
            description: 'Target logical duration or resource budget',
            typeIdentifier: 'integer',
            isRequired: true,
            options: { role: 'metric', sortable: true, displayOrder: 5 },
          },
          {
            identifier: 'bound_master_ids',
            name: 'Bound Master IDs',
            description: 'Approved Reference Master UUIDs bound to this plan',
            typeIdentifier: 'array',
            isRequired: true,
            options: { role: 'custom', defaultValue: [], displayOrder: 6 },
          },
        ],
      },
      {
        identifier: UPSTREAM_PLAN_ITEMS_TABLE,
        description: 'Upstream Arrangement items prior to materialization into immutable Atomic Artifacts',
        attributes: [
          {
            identifier: 'item_id',
            name: 'Item ID',
            description: 'Plan item UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'slug', filterable: true, displayOrder: 1 },
          },
          {
            identifier: 'plan_id',
            name: 'Plan ID',
            description: 'Parent plan UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'custom', filterable: true, displayOrder: 2 },
          },
          {
            identifier: 'plan_node_id',
            name: 'Plan Node',
            description: 'Foreign key to upstream_plans node',
            typeIdentifier: 'string',
            isRequired: true,
            options: {
              role: 'reference',
              reference: {
                targetTable: UPSTREAM_PLANS_TABLE,
                cardinality: 'N:1',
                onDelete: 'cascade',
                relationType: 'plannedIn',
                syncRelation: true,
              },
              displayOrder: 3,
            },
          },
          {
            identifier: 'rank_key',
            name: 'Rank Key',
            description: 'ASCII LexoRank order within the upstream plan',
            typeIdentifier: 'lexorank',
            isRequired: true,
            options: { role: 'custom', sortable: true, displayOrder: 4 },
          },
          {
            identifier: 'title',
            name: 'Title',
            description: 'Conceptual beat/item title',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'title', searchable: true, displayOrder: 5 },
          },
          {
            identifier: 'budget_ms',
            name: 'Budget (ms)',
            description: 'Allocated time/resource budget',
            typeIdentifier: 'integer',
            isRequired: true,
            options: { role: 'metric', sortable: true, displayOrder: 6 },
          },
          {
            identifier: 'target_type_code',
            name: 'Target Type Code',
            description: 'Tier 0 type_code to instantiate upon materialization',
            typeIdentifier: 'type_code_id',
            isRequired: true,
            options: { role: 'category', filterable: true, displayOrder: 7 },
          },
          {
            identifier: 'draft_spec',
            name: 'Draft Spec',
            description: 'Pre-materialization payload specification',
            typeIdentifier: 'json',
            isRequired: true,
            options: { role: 'body', displayOrder: 8 },
          },
          {
            identifier: 'bound_master_ids',
            name: 'Bound Master IDs',
            description: 'Approved Reference Master UUIDs bound to this item',
            typeIdentifier: 'array',
            isRequired: true,
            options: { role: 'custom', defaultValue: [], displayOrder: 9 },
          },
          {
            identifier: 'status',
            name: 'Status',
            description: 'Item lifecycle status (CONCEPT, READY, MATERIALIZED, DROPPED)',
            typeIdentifier: 'enum_plan_item_status',
            isRequired: true,
            options: {
              role: 'status',
              facetable: true,
              filterable: true,
              enumValues: ['CONCEPT', 'READY', 'MATERIALIZED', 'DROPPED'],
              defaultValue: 'CONCEPT',
              displayOrder: 10,
            },
          },
          {
            identifier: 'materialized_artifact_id',
            name: 'Materialized Artifact ID',
            description: 'UUID of the materialized Tier 1 atomic artifact or null',
            typeIdentifier: 'nullable_uuid',
            isRequired: false,
            options: { role: 'custom', displayOrder: 11 },
          },
          {
            identifier: 'materialized_lineage_id',
            name: 'Materialized Lineage ID',
            description: 'Lineage ID assigned upon materialization or null',
            typeIdentifier: 'nullable_string',
            isRequired: false,
            options: { role: 'slug', displayOrder: 12 },
          },
        ],
      },
    ],
  }
}
