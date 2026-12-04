import type { JsonSchema } from '@/core/schema/TableSchemaProjection.js'

export type ArtifactCategory = 'PRIMARY' | 'ATTACHMENT' | 'ASSEMBLY' | 'REFERENCE'
export type ArtifactStatus = 'DRAFT' | 'SEALED' | 'DEPRECATED'
export type PinPolicy = 'PINNED' | 'TRACK_LATEST'
export type AnchorPoint = 'START' | 'END'

export interface DefineArtifactTypeInput {
  typeCode: string
  category: ArtifactCategory
  isTemporal?: boolean
  payloadSchema: JsonSchema
}

export interface UpdateArtifactTypeInput {
  category?: ArtifactCategory
  isTemporal?: boolean
  payloadSchema?: JsonSchema
}

export interface ArtifactTypeDefRecord {
  nodeId: string
  typeCode: string
  category: ArtifactCategory
  isTemporal: boolean
  payloadSchema: JsonSchema
  createdAt: string
  updatedAt: string
}

export interface CreateArtifactInput {
  artifactId?: string
  typeCode: string
  lineageId: string
  revisionNo?: number
  status?: ArtifactStatus
  intrinsicDurationMs?: number | null
  contentSha256?: string
  storageUri?: string | null
  payload: Record<string, unknown>
}

export interface UpdateArtifactDraftInput {
  intrinsicDurationMs?: number | null
  contentSha256?: string
  storageUri?: string | null
  payload?: Record<string, unknown>
}

export interface CreateArtifactRevisionInput {
  artifactId?: string
  status?: ArtifactStatus
  intrinsicDurationMs?: number | null
  contentSha256?: string
  storageUri?: string | null
  payload: Record<string, unknown>
}

export interface ImmutableAtomicArtifactContract {
  artifact_id: string
  type_code: string
  lineage_id: string
  revision_no: number
  status: ArtifactStatus
  intrinsic_duration_ms: number | null
  content_sha256: string
  storage_uri: string | null
  payload: Record<string, unknown>
}

export interface AtomicArtifactRecord {
  nodeId: string
  typeDefNodeId: string
  contract: ImmutableAtomicArtifactContract
  createdAt: string
  updatedAt: string
}

export interface CreateWorkspaceInput {
  workspaceId?: string
  workspaceCode: string
  baseSnapshotId?: string | null
  title: string
}

export interface SequenceWorkspaceRecord {
  nodeId: string
  workspaceId: string
  workspaceCode: string
  baseSnapshotId: string | null
  baseSnapshotNodeId: string | null
  title: string
  createdAt: string
  updatedAt: string
}

export interface InsertSlotInput {
  slotId?: string
  workspaceIdOrCode: string
  trackCode?: string
  rankKey?: string
  beforeSlotId?: string | null
  afterSlotId?: string | null
  lineageId: string
  pinnedArtifactId: string
  pinPolicy?: PinPolicy
  preGapMs?: number
  trimInMs?: number
  effectiveDurationMs: number
  slotOverrides?: Record<string, unknown>
}

export interface MoveSlotInput {
  slotId: string
  beforeSlotId?: string | null
  afterSlotId?: string | null
  rankKey?: string
}

export interface UpdateSlotInput {
  pinnedArtifactId?: string
  pinPolicy?: PinPolicy
  preGapMs?: number
  trimInMs?: number
  effectiveDurationMs?: number
  slotOverrides?: Record<string, unknown>
}

export interface AttachToSlotInput {
  attachmentId?: string
  parentSlotId: string
  artifactId: string
  roleCode: string
  anchorPoint?: AnchorPoint
  offsetMs?: number
  durationMs?: number | null
}

export interface MutableSlotAttachmentContract {
  attachment_id: string
  artifact_id: string
  role_code: string
  anchor_point: AnchorPoint
  offset_ms: number
  duration_ms: number | null
}

export interface MutablePlacementSlotContract {
  slot_id: string
  track_code: string
  rank_key: string
  lineage_id: string
  pinned_artifact_id: string
  pin_policy: PinPolicy
  pre_gap_ms: number
  trim_in_ms: number
  effective_duration_ms: number
  slot_overrides: Record<string, unknown>
  attachments: MutableSlotAttachmentContract[]
}

export interface PlacementSlotRecord {
  nodeId: string
  workspaceId: string
  workspaceNodeId: string
  pinnedArtifactNodeId: string
  contract: Omit<MutablePlacementSlotContract, 'attachments'>
  createdAt: string
  updatedAt: string
}

export interface SlotAttachmentRecord {
  nodeId: string
  parentSlotId: string
  parentSlotNodeId: string
  artifactNodeId: string
  contract: MutableSlotAttachmentContract
  createdAt: string
  updatedAt: string
}

export interface ResolvedAttachmentItem {
  attachment_id: string
  artifact_id: string
  content_sha256: string
  resolved_start_ms: number
  resolved_end_ms: number | null
}

export interface ResolvedTimelineItem {
  order_index: number
  slot_id: string
  artifact_id: string
  lineage_id: string
  revision_no: number
  content_sha256: string
  resolved_start_ms: number
  resolved_end_ms: number
  trim_in_ms: number
  resolved_attachments: ResolvedAttachmentItem[]
}

export interface BoundaryEdge {
  from_slot_id: string
  to_slot_id: string
  gap_ms: number
  edge_digest_sha256: string
}

export interface ResolvedTimelineSlotDetail extends ResolvedTimelineItem {
  rank_key: string
  track_code: string
  pin_policy: PinPolicy
  pre_gap_ms: number
  effective_duration_ms: number
  artifact_status: ArtifactStatus
  prev_artifact_sha256: string | null
}

export interface ResolvedTimelineResult {
  workspaceId: string
  workspaceCode: string
  trackCode: string
  totalDurationMs: number
  items: ResolvedTimelineSlotDetail[]
  boundaryEdges: BoundaryEdge[]
  warnings: string[]
}

export interface CommitSnapshotInput {
  workspaceIdOrCode: string
  trackCode?: string
  assemblyNo?: string
  parentSnapshotId?: string | null
  committedBy: string
}

export interface CommittedAssemblySnapshotContract {
  snapshot_id: string
  assembly_no: string
  workspace_id: string
  parent_snapshot_id: string | null
  total_duration_ms: number
  snapshot_sha256: string
  committed_at: string
  resolved_items: ResolvedTimelineItem[]
  boundary_edges: BoundaryEdge[]
}

export interface AssemblySnapshotRecord {
  nodeId: string
  workspaceNodeId: string
  parentSnapshotNodeId: string | null
  committedBy: string
  contract: CommittedAssemblySnapshotContract
  createdAt: string
  updatedAt: string
}

export interface BoundaryDiffResult {
  fromSnapshotId: string
  fromAssemblyNo: string
  toSnapshotId: string
  toAssemblyNo: string
  unchangedEdges: BoundaryEdge[]
  addedOrChangedEdges: BoundaryEdge[]
  removedEdges: BoundaryEdge[]
}

export interface RestoreSnapshotToWorkspaceInput {
  snapshotIdOrNo: string
  workspaceCode: string
  title: string
  trackCode?: string
}

export interface RestoreSnapshotToWorkspaceResult {
  workspace: SequenceWorkspaceRecord
  restoredSlotCount: number
  restoredAttachmentCount: number
}

export interface ArtifactUsageResult {
  artifact: AtomicArtifactRecord
  referencingSlots: PlacementSlotRecord[]
  referencingAttachments: SlotAttachmentRecord[]
  referencingWorkspaces: SequenceWorkspaceRecord[]
  freezingSnapshots: AssemblySnapshotRecord[]
}
