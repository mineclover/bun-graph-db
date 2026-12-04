import {
  ARTIFACT_TYPE_DEFS_TABLE,
  ASSEMBLY_SNAPSHOTS_TABLE,
  ATOMIC_ARTIFACTS_TABLE,
  PLACEMENT_SLOTS_TABLE,
  SEQUENCE_WORKSPACES_TABLE,
  SLOT_ATTACHMENTS_TABLE,
} from '@/application/services/EavGovernanceGuard.js'
import type { InformationArchitectureBlueprint } from '@/application/services/InformationArchitectureTypes.js'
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

const SEQUENCE_LEDGER_ATTRIBUTE_TYPES: readonly CustomAttributeTypeDef[] = [
  {
    identifier: 'signed_integer',
    jsonType: 'integer',
    description: 'Signed integer allowing negative overlaps/offsets (pre_gap_ms, offset_ms)',
    defaultValue: '0',
  },
  {
    identifier: 'positive_integer',
    jsonType: 'integer',
    description: 'Strictly positive integer (> 0)',
    validationSchema: '{"exclusiveMinimum":0}',
    defaultValue: '1',
  },
  {
    identifier: 'nullable_integer',
    jsonType: 'integer',
    description: 'Nullable non-negative integer',
    validationSchema: '{"type":["integer","null"],"minimum":0}',
    defaultValue: 'null',
  },
  {
    identifier: 'nullable_uri',
    jsonType: 'string',
    format: 'uri',
    description: 'Nullable RFC 3986 URI string',
    validationSchema: '{"type":["string","null"]}',
    defaultValue: 'null',
  },
  {
    identifier: 'nullable_uuid',
    jsonType: 'string',
    format: 'uuid',
    description: 'Nullable UUID v4 string',
    validationSchema: '{"type":["string","null"]}',
    defaultValue: 'null',
  },
  {
    identifier: 'sha256_hex',
    jsonType: 'string',
    description: 'Lowercase 64-char SHA-256 hex digest',
    validationSchema: '{"pattern":"^[a-f0-9]{64}$"}',
  },
  {
    identifier: 'lexorank',
    jsonType: 'string',
    description: 'ASCII byte-ordered LexoRank key (1..128 alphanumeric chars)',
    validationSchema: '{"pattern":"^[0-9a-zA-Z]+$","minLength":1,"maxLength":128}',
    defaultValue: '"U"',
  },
  {
    identifier: 'type_code_id',
    jsonType: 'string',
    description: 'Tier 0 artifact type code (e.g. SHOT, SUBTITLE, SFX)',
    validationSchema: '{"pattern":"^[A-Z][A-Z0-9_]{1,31}$"}',
  },
  {
    identifier: 'lineage_id_code',
    jsonType: 'string',
    description: 'Position-agnostic immutable lineage identifier (e.g. SHOT-0014)',
    validationSchema: '{"pattern":"^[A-Za-z]+-[0-9]{4,8}$"}',
  },
  {
    identifier: 'assembly_no_code',
    jsonType: 'string',
    description: 'Committed assembly snapshot ledger number (e.g. SEQ-2026-0003)',
    validationSchema: '{"pattern":"^SEQ-[0-9]{4}-[0-9]{4,8}$"}',
  },
  {
    identifier: 'enum_artifact_category',
    jsonType: 'string',
    description: 'Tier 0 artifact category',
    validationSchema: '{"enum":["PRIMARY","ATTACHMENT","ASSEMBLY","REFERENCE"]}',
  },
  {
    identifier: 'enum_artifact_status',
    jsonType: 'string',
    description: 'Tier 1 artifact lifecycle status',
    validationSchema: '{"enum":["DRAFT","SEALED","DEPRECATED"]}',
    defaultValue: '"DRAFT"',
  },
  {
    identifier: 'enum_pin_policy',
    jsonType: 'string',
    description: 'Tier 2 slot artifact revision binding policy',
    validationSchema: '{"enum":["PINNED","TRACK_LATEST"]}',
    defaultValue: '"PINNED"',
  },
  {
    identifier: 'enum_anchor_point',
    jsonType: 'string',
    description: 'Tier 2 attachment anchor point relative to parent slot',
    validationSchema: '{"enum":["START","END"]}',
    defaultValue: '"START"',
  },
]

/**
 * Idempotently registers custom Draft 2020-12 `attribute_types` required by
 * the 3-tier Sequence Ledger EAV tables (`signed_integer`, `nullable_*`, `lexorank`, etc.).
 */
export async function ensureSequenceLedgerAttributeTypes(
  attributeTypeRepository: IAttributeTypeRepository,
): Promise<void> {
  for (const def of SEQUENCE_LEDGER_ATTRIBUTE_TYPES) {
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
 * 6-table EAV Information Architecture Blueprint implementing:
 * - Tier 0 (`artifact_type_defs`): constitutional type registry & payload_schema
 * - Tier 1 (`atomic_artifacts`): immutable position-agnostic artifacts (`lineage_id` + `revision_no`)
 * - Tier 2 (`sequence_workspaces`, `placement_slots`, `slot_attachments`): mutable LexoRank & relative timing
 * - Tier 3 (`assembly_snapshots`): append-only committed timeline ledger with `boundary_edges`
 */
export function createSequenceLedgerBlueprint(): InformationArchitectureBlueprint {
  return {
    name: 'sequence-ledger-v1',
    version: '1.0.0',
    description:
      '3-Tier + Tier 0 Sequence Ledger EAV architecture separating immutable atomic artifacts, mutable LexoRank placement slots, and append-only assembly snapshots.',
    relationTypes: [
      { identifier: 'instanceOfType', description: 'Tier 1 artifact conforms to Tier 0 type definition', category: 'structural' },
      { identifier: 'revises', description: 'Links new Tier 1 revision to its preceding revision', category: 'structural' },
      { identifier: 'branchedFrom', description: 'Tier 2 workspace branched from a Tier 3 assembly snapshot', category: 'reference' },
      { identifier: 'placedInWorkspace', description: 'Tier 2 placement slot belongs to a workspace', category: 'structural' },
      { identifier: 'pinsArtifact', description: 'Tier 2 placement slot pins/tracks a Tier 1 artifact', category: 'reference' },
      { identifier: 'attachedToSlot', description: 'Tier 2 attachment anchored to a parent placement slot', category: 'structural' },
      { identifier: 'usesArtifact', description: 'Tier 2 attachment binds a Tier 1 artifact', category: 'reference' },
      { identifier: 'committedFromWorkspace', description: 'Tier 3 snapshot committed from a Tier 2 workspace', category: 'structural' },
      { identifier: 'supersedesSnapshot', description: 'Tier 3 snapshot lineage parent pointer', category: 'structural' },
      { identifier: 'freezesArtifact', description: 'Tier 3 snapshot freezes exact Tier 1 artifact revisions', category: 'reference' },
    ],
    tables: [
      {
        identifier: ARTIFACT_TYPE_DEFS_TABLE,
        description: 'Tier 0 — Constitutional artifact type definitions and payload schemas',
        docs: [
          {
            category: 'spec',
            version: 1,
            content:
              'Tier 0 defines artifact types (SHOT, SUBTITLE, SFX) and secondary Draft 2020-12 payload_schema contracts. Breaking updates and deletes are blocked once atomic_artifacts instances exist.',
          },
        ],
        attributes: [
          {
            identifier: 'type_code',
            name: 'Type Code',
            description: 'Unique uppercase artifact type code',
            typeIdentifier: 'type_code_id',
            isRequired: true,
            options: { role: 'slug', searchable: true, filterable: true, displayOrder: 1 },
          },
          {
            identifier: 'category',
            name: 'Category',
            description: 'Artifact category (PRIMARY, ATTACHMENT, ASSEMBLY, REFERENCE)',
            typeIdentifier: 'enum_artifact_category',
            isRequired: true,
            options: {
              role: 'category',
              facetable: true,
              filterable: true,
              enumValues: ['PRIMARY', 'ATTACHMENT', 'ASSEMBLY', 'REFERENCE'],
              displayOrder: 2,
            },
          },
          {
            identifier: 'is_temporal',
            name: 'Is Temporal',
            description: 'Whether instances carry intrinsic temporal duration',
            typeIdentifier: 'boolean',
            isRequired: true,
            options: { role: 'status', filterable: true, defaultValue: true, displayOrder: 3 },
          },
          {
            identifier: 'payload_schema',
            name: 'Payload Schema',
            description: 'JSON Schema Draft 2020-12 validating Tier 1 payload objects',
            typeIdentifier: 'json',
            isRequired: true,
            options: { role: 'custom', displayOrder: 4 },
          },
        ],
      },
      {
        identifier: ATOMIC_ARTIFACTS_TABLE,
        description: 'Tier 1 — Immutable atomic artifacts (lineage_id + revision_no) with zero timeline position fields',
        docs: [
          {
            category: 'spec',
            version: 1,
            content:
              'Tier 1 holds position-agnostic atomic artifacts. Once status reaches SEALED, content/duration/hash/URI/payload are immutable; edits require inserting revision_no + 1.',
          },
        ],
        attributes: [
          {
            identifier: 'artifact_id',
            name: 'Artifact ID',
            description: 'Artifact UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'slug', filterable: true, displayOrder: 1 },
          },
          {
            identifier: 'type_code',
            name: 'Type Code',
            description: 'Referenced Tier 0 type_code',
            typeIdentifier: 'type_code_id',
            isRequired: true,
            options: { role: 'category', facetable: true, filterable: true, displayOrder: 2 },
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
              displayOrder: 3,
            },
          },
          {
            identifier: 'lineage_id',
            name: 'Lineage ID',
            description: 'Immutable position-free lineage identifier (e.g. SHOT-0014)',
            typeIdentifier: 'lineage_id_code',
            isRequired: true,
            options: { role: 'slug', searchable: true, filterable: true, displayOrder: 4 },
          },
          {
            identifier: 'revision_no',
            name: 'Revision No',
            description: 'Monotonic integer revision (>= 1)',
            typeIdentifier: 'positive_integer',
            isRequired: true,
            options: { role: 'metric', sortable: true, filterable: true, displayOrder: 5 },
          },
          {
            identifier: 'status',
            name: 'Status',
            description: 'Lifecycle status (DRAFT, SEALED, DEPRECATED)',
            typeIdentifier: 'enum_artifact_status',
            isRequired: true,
            options: {
              role: 'status',
              facetable: true,
              filterable: true,
              enumValues: ['DRAFT', 'SEALED', 'DEPRECATED'],
              defaultValue: 'DRAFT',
              displayOrder: 6,
            },
          },
          {
            identifier: 'intrinsic_duration_ms',
            name: 'Intrinsic Duration (ms)',
            description: 'Intrinsic media duration in milliseconds or null',
            typeIdentifier: 'nullable_integer',
            isRequired: false,
            options: { role: 'metric', sortable: true, displayOrder: 7 },
          },
          {
            identifier: 'content_sha256',
            name: 'Content SHA-256',
            description: '64-char hex SHA-256 content digest',
            typeIdentifier: 'sha256_hex',
            isRequired: true,
            options: { role: 'custom', filterable: true, displayOrder: 8 },
          },
          {
            identifier: 'storage_uri',
            name: 'Storage URI',
            description: 'External object storage URI or null',
            typeIdentifier: 'nullable_uri',
            isRequired: false,
            options: { role: 'custom', displayOrder: 9 },
          },
          {
            identifier: 'payload',
            name: 'Payload',
            description: 'Domain payload validated against Tier 0 payload_schema',
            typeIdentifier: 'json',
            isRequired: true,
            options: { role: 'body', displayOrder: 10 },
          },
        ],
      },
      {
        identifier: SEQUENCE_WORKSPACES_TABLE,
        description: 'Tier 2 — Mutable editorial sequence workspaces branched from optional Tier 3 snapshots',
        docs: [
          {
            category: 'usage',
            version: 1,
            content: 'Each workspace isolates mutable placement_slots tracks and optional base_snapshot_id lineage.',
          },
        ],
        attributes: [
          {
            identifier: 'workspace_id',
            name: 'Workspace ID',
            description: 'Workspace UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'slug', filterable: true, displayOrder: 1 },
          },
          {
            identifier: 'workspace_code',
            name: 'Workspace Code',
            description: 'Human-readable workspace code (e.g. WS-EP01-MAIN)',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'slug', searchable: true, filterable: true, displayOrder: 2 },
          },
          {
            identifier: 'base_snapshot_id',
            name: 'Base Snapshot ID',
            description: 'Optional Tier 3 snapshot UUID this workspace branched from',
            typeIdentifier: 'nullable_uuid',
            isRequired: false,
            options: { role: 'custom', displayOrder: 3 },
          },
          {
            identifier: 'base_snapshot_node_id',
            name: 'Base Snapshot Node',
            description: 'Foreign key to assembly_snapshots node',
            typeIdentifier: 'string',
            isRequired: false,
            options: {
              role: 'reference',
              reference: {
                targetTable: ASSEMBLY_SNAPSHOTS_TABLE,
                cardinality: 'N:1',
                onDelete: 'restrict',
                relationType: 'branchedFrom',
                syncRelation: true,
              },
              displayOrder: 4,
            },
          },
          {
            identifier: 'title',
            name: 'Title',
            description: 'Workspace title',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'title', searchable: true, displayOrder: 5 },
          },
        ],
      },
      {
        identifier: PLACEMENT_SLOTS_TABLE,
        description: 'Tier 2 — Mutable LexoRank placement slots storing relative timing (never absolute timestamps)',
        docs: [
          {
            category: 'spec',
            version: 1,
            content:
              'Stores ASCII LexoRank rank_key, pre_gap_ms (negative allowed for J/L-cuts), trim_in_ms, and effective_duration_ms. Reordering mutates only the target slot rank_key.',
          },
        ],
        attributes: [
          {
            identifier: 'slot_id',
            name: 'Slot ID',
            description: 'Slot UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'slug', filterable: true, displayOrder: 1 },
          },
          {
            identifier: 'workspace_id',
            name: 'Workspace ID',
            description: 'Owning workspace UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'custom', filterable: true, displayOrder: 2 },
          },
          {
            identifier: 'workspace_node_id',
            name: 'Workspace Node',
            description: 'Foreign key to sequence_workspaces node',
            typeIdentifier: 'string',
            isRequired: true,
            options: {
              role: 'reference',
              reference: {
                targetTable: SEQUENCE_WORKSPACES_TABLE,
                cardinality: 'N:1',
                onDelete: 'cascade',
                relationType: 'placedInWorkspace',
                syncRelation: true,
              },
              displayOrder: 3,
            },
          },
          {
            identifier: 'track_code',
            name: 'Track Code',
            description: 'Track identifier (default MAIN)',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'category', facetable: true, filterable: true, defaultValue: 'MAIN', displayOrder: 4 },
          },
          {
            identifier: 'rank_key',
            name: 'Rank Key',
            description: 'ASCII LexoRank ordering key',
            typeIdentifier: 'lexorank',
            isRequired: true,
            options: { role: 'custom', sortable: true, displayOrder: 5 },
          },
          {
            identifier: 'lineage_id',
            name: 'Lineage ID',
            description: 'Lineage identifier of placed artifact',
            typeIdentifier: 'lineage_id_code',
            isRequired: true,
            options: { role: 'slug', filterable: true, displayOrder: 6 },
          },
          {
            identifier: 'pinned_artifact_id',
            name: 'Pinned Artifact ID',
            description: 'Pinned Tier 1 artifact UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'custom', filterable: true, displayOrder: 7 },
          },
          {
            identifier: 'pinned_artifact_node_id',
            name: 'Pinned Artifact Node',
            description: 'Foreign key to atomic_artifacts node',
            typeIdentifier: 'string',
            isRequired: true,
            options: {
              role: 'reference',
              reference: {
                targetTable: ATOMIC_ARTIFACTS_TABLE,
                cardinality: 'N:1',
                onDelete: 'restrict',
                relationType: 'pinsArtifact',
                syncRelation: true,
              },
              displayOrder: 8,
            },
          },
          {
            identifier: 'pin_policy',
            name: 'Pin Policy',
            description: 'PINNED or TRACK_LATEST',
            typeIdentifier: 'enum_pin_policy',
            isRequired: true,
            options: {
              role: 'status',
              facetable: true,
              filterable: true,
              enumValues: ['PINNED', 'TRACK_LATEST'],
              defaultValue: 'PINNED',
              displayOrder: 9,
            },
          },
          {
            identifier: 'pre_gap_ms',
            name: 'Pre-Gap (ms)',
            description: 'Gap before slot; negative values create J/L-cut overlap',
            typeIdentifier: 'signed_integer',
            isRequired: true,
            options: { role: 'metric', defaultValue: 0, displayOrder: 10 },
          },
          {
            identifier: 'trim_in_ms',
            name: 'Trim In (ms)',
            description: 'Non-negative media in-point trim offset',
            typeIdentifier: 'integer',
            isRequired: true,
            options: { role: 'metric', defaultValue: 0, displayOrder: 11 },
          },
          {
            identifier: 'effective_duration_ms',
            name: 'Effective Duration (ms)',
            description: 'Positive slot duration in milliseconds (> 0)',
            typeIdentifier: 'positive_integer',
            isRequired: true,
            options: { role: 'metric', sortable: true, displayOrder: 12 },
          },
          {
            identifier: 'slot_overrides',
            name: 'Slot Overrides',
            description: 'Slot-local non-destructive override metadata',
            typeIdentifier: 'json',
            isRequired: false,
            options: { role: 'custom', defaultValue: {}, displayOrder: 13 },
          },
        ],
      },
      {
        identifier: SLOT_ATTACHMENTS_TABLE,
        description: 'Tier 2 — Secondary artifacts anchored relative to parent placement slot START or END',
        attributes: [
          {
            identifier: 'attachment_id',
            name: 'Attachment ID',
            description: 'Attachment UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'slug', filterable: true, displayOrder: 1 },
          },
          {
            identifier: 'parent_slot_id',
            name: 'Parent Slot ID',
            description: 'Parent placement slot UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'custom', filterable: true, displayOrder: 2 },
          },
          {
            identifier: 'parent_slot_node_id',
            name: 'Parent Slot Node',
            description: 'Foreign key to placement_slots node',
            typeIdentifier: 'string',
            isRequired: true,
            options: {
              role: 'reference',
              reference: {
                targetTable: PLACEMENT_SLOTS_TABLE,
                cardinality: 'N:1',
                onDelete: 'cascade',
                relationType: 'attachedToSlot',
                syncRelation: true,
              },
              displayOrder: 3,
            },
          },
          {
            identifier: 'artifact_id',
            name: 'Artifact ID',
            description: 'Attached Tier 1 artifact UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'custom', filterable: true, displayOrder: 4 },
          },
          {
            identifier: 'artifact_node_id',
            name: 'Artifact Node',
            description: 'Foreign key to atomic_artifacts node',
            typeIdentifier: 'string',
            isRequired: true,
            options: {
              role: 'reference',
              reference: {
                targetTable: ATOMIC_ARTIFACTS_TABLE,
                cardinality: 'N:1',
                onDelete: 'restrict',
                relationType: 'usesArtifact',
                syncRelation: true,
              },
              displayOrder: 5,
            },
          },
          {
            identifier: 'role_code',
            name: 'Role Code',
            description: 'Attachment role (e.g. SUBTITLE, SFX, QC_GATE)',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'category', facetable: true, filterable: true, displayOrder: 6 },
          },
          {
            identifier: 'anchor_point',
            name: 'Anchor Point',
            description: 'Parent slot anchor edge (START or END)',
            typeIdentifier: 'enum_anchor_point',
            isRequired: true,
            options: {
              role: 'status',
              enumValues: ['START', 'END'],
              defaultValue: 'START',
              displayOrder: 7,
            },
          },
          {
            identifier: 'offset_ms',
            name: 'Offset (ms)',
            description: 'Signed relative offset from anchor_point in milliseconds',
            typeIdentifier: 'signed_integer',
            isRequired: true,
            options: { role: 'metric', defaultValue: 0, displayOrder: 8 },
          },
          {
            identifier: 'duration_ms',
            name: 'Duration (ms)',
            description: 'Optional attachment duration in milliseconds',
            typeIdentifier: 'nullable_integer',
            isRequired: false,
            options: { role: 'metric', displayOrder: 9 },
          },
        ],
      },
      {
        identifier: ASSEMBLY_SNAPSHOTS_TABLE,
        description: 'Tier 3 — Append-only committed assembly snapshot ledger with frozen timestamps and boundary edges',
        docs: [
          {
            category: 'spec',
            version: 1,
            content:
              'Tier 3 is strictly append-only. Updates and deletes are blocked; rollbacks restore items into a workspace and commit a new monotonic SEQ-YYYY-NNNN snapshot.',
          },
        ],
        attributes: [
          {
            identifier: 'snapshot_id',
            name: 'Snapshot ID',
            description: 'Snapshot UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'slug', filterable: true, displayOrder: 1 },
          },
          {
            identifier: 'assembly_no',
            name: 'Assembly No',
            description: 'Committed assembly ledger number (SEQ-YYYY-NNNN)',
            typeIdentifier: 'assembly_no_code',
            isRequired: true,
            options: { role: 'slug', searchable: true, filterable: true, displayOrder: 2 },
          },
          {
            identifier: 'workspace_id',
            name: 'Workspace ID',
            description: 'Source workspace UUID',
            typeIdentifier: 'uuid',
            isRequired: true,
            options: { role: 'custom', filterable: true, displayOrder: 3 },
          },
          {
            identifier: 'workspace_node_id',
            name: 'Workspace Node',
            description: 'Foreign key to sequence_workspaces node',
            typeIdentifier: 'string',
            isRequired: true,
            options: {
              role: 'reference',
              reference: {
                targetTable: SEQUENCE_WORKSPACES_TABLE,
                cardinality: 'N:1',
                onDelete: 'restrict',
                relationType: 'committedFromWorkspace',
                syncRelation: true,
              },
              displayOrder: 4,
            },
          },
          {
            identifier: 'parent_snapshot_id',
            name: 'Parent Snapshot ID',
            description: 'Optional preceding snapshot UUID',
            typeIdentifier: 'nullable_uuid',
            isRequired: false,
            options: { role: 'custom', displayOrder: 5 },
          },
          {
            identifier: 'parent_snapshot_node_id',
            name: 'Parent Snapshot Node',
            description: 'Optional foreign key to preceding assembly_snapshots node',
            typeIdentifier: 'string',
            isRequired: false,
            options: {
              role: 'reference',
              reference: {
                targetTable: ASSEMBLY_SNAPSHOTS_TABLE,
                cardinality: 'N:1',
                onDelete: 'restrict',
                relationType: 'supersedesSnapshot',
                syncRelation: true,
              },
              displayOrder: 6,
            },
          },
          {
            identifier: 'total_duration_ms',
            name: 'Total Duration (ms)',
            description: 'Total resolved sequence duration in milliseconds',
            typeIdentifier: 'integer',
            isRequired: true,
            options: { role: 'metric', sortable: true, displayOrder: 7 },
          },
          {
            identifier: 'snapshot_sha256',
            name: 'Snapshot SHA-256',
            description: 'Canonical SHA-256 digest of frozen resolved_manifest',
            typeIdentifier: 'sha256_hex',
            isRequired: true,
            options: { role: 'custom', displayOrder: 8 },
          },
          {
            identifier: 'resolved_manifest',
            name: 'Resolved Manifest',
            description: 'Frozen resolved_items and boundary_edges payload',
            typeIdentifier: 'json',
            isRequired: true,
            options: { role: 'body', displayOrder: 9 },
          },
          {
            identifier: 'committed_by',
            name: 'Committed By',
            description: 'Actor or agent identifier that committed this snapshot',
            typeIdentifier: 'string',
            isRequired: true,
            options: { role: 'owner', filterable: true, displayOrder: 10 },
          },
          {
            identifier: 'committed_at',
            name: 'Committed At',
            description: 'ISO 8601 UTC commit timestamp',
            typeIdentifier: 'datetime',
            isRequired: true,
            options: { role: 'date', sortable: true, displayOrder: 11 },
          },
        ],
      },
    ],
  }
}
