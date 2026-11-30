import type { NodeId, RelationTypeId, TableId } from "@/core/types/CommonTypes.js";
import { NodeRelation } from "@/domain/entities/NodeRelation.js";
import { RelationType } from "@/domain/entities/RelationType.js";
import type { IAttributeRepository } from "@/domain/repositories/IAttributeRepository.js";
import type { INodeRelationRepository } from "@/domain/repositories/INodeRelationRepository.js";
import type { INodeRepository } from "@/domain/repositories/INodeRepository.js";
import type { IRelationTypeRepository } from "@/domain/repositories/IRelationTypeRepository.js";
import type { ITableRepository } from "@/domain/repositories/ITableRepository.js";
import {
	type ColumnReferenceConfig,
	extractColumnConfig,
} from "@/domain/value-objects/ColumnConfig.js";
import { ValidationException } from "@/shared/exceptions/DomainException.js";

export interface ForeignKeyIntegrityDeps {
	tableRepository: ITableRepository;
	attributeRepository: IAttributeRepository;
	nodeRepository: INodeRepository;
	nodeRelationRepository?: INodeRelationRepository;
	relationTypeRepository?: IRelationTypeRepository;
}

function extractTargetIds(rawValue: unknown): string[] {
	if (rawValue === undefined || rawValue === null) return [];
	if (Array.isArray(rawValue)) {
		return rawValue
			.map((v) => (v === null || v === undefined ? "" : String(v).trim()))
			.filter(Boolean);
	}
	if (typeof rawValue === "number") {
		return Number.isFinite(rawValue) ? [String(rawValue)] : [];
	}
	if (typeof rawValue === "string") {
		const trimmed = rawValue.trim();
		if (!trimmed) return [];
		if (trimmed.startsWith("[")) {
			try {
				const parsed = JSON.parse(trimmed);
				if (Array.isArray(parsed)) {
					return parsed.map((v) => String(v).trim()).filter(Boolean);
				}
			} catch {
				// treat as scalar ID
			}
		}
		return [trimmed];
	}
	return [String(rawValue).trim()].filter(Boolean);
}

/**
 * Validates declarative ColumnConfig.reference foreign keys and optionally
 * mirrors FK references into first-class `node_relations` edges.
 * Zero Node.js or external dependencies so it runs identically in Core/Web/DO/Node.
 *
 * @doc [[SchemaFkGraphologySpec#REQ-FK-001]]
 * @responsibility ColumnConfig.reference 선언적 외래 키 무결성 검증 및 node_relations 엣지 자동 동기화
 * @invariants 존재하지 않는 대상 테이블이나 잘못된 대상 노드를 참조하는 레코드는 쓰기 시점에 차단한다
 */
export class ForeignKeyIntegrityService {
	constructor(private readonly deps: ForeignKeyIntegrityDeps) {}

	private async loadForeignKeyAttributes(
		tableId: TableId,
	): Promise<Array<{ identifier: string; reference: ColumnReferenceConfig }>> {
		const attrsPage = await this.deps.attributeRepository.findByTableId(tableId, {
			limit: 500,
			offset: 0,
		});
		const attrs = attrsPage.data ?? attrsPage.nodes ?? [];
		const result: Array<{
			identifier: string;
			reference: ColumnReferenceConfig;
		}> = [];
		for (const attr of attrs) {
			const cfg = extractColumnConfig(attr.getParsedMetadata());
			if (cfg?.reference?.targetTable) {
				result.push({
					identifier: attr.getIdentifier(),
					reference: cfg.reference,
				});
			}
		}
		return result;
	}

	async validateForeignKeys(
		tableId: TableId,
		attributes: Record<string, unknown> | undefined,
	): Promise<void> {
		if (!attributes || Object.keys(attributes).length === 0) return;
		const fkCols = await this.loadForeignKeyAttributes(tableId);
		if (fkCols.length === 0) return;

		for (const { identifier, reference } of fkCols) {
			if (!(identifier in attributes)) continue;
			const targetIds = extractTargetIds(attributes[identifier]);
			if (targetIds.length === 0) continue;

			const targetTable = await this.deps.tableRepository.findByIdentifier(
				reference.targetTable,
			);
			if (!targetTable) {
				throw new ValidationException(
					`Foreign key '${identifier}' references missing table '${reference.targetTable}'`,
					{ field: `attributes.${identifier}`, targetTable: reference.targetTable },
				);
			}

			for (const targetNodeId of targetIds) {
				const targetNode = await this.deps.nodeRepository.findById(
					targetNodeId as NodeId,
				);
				if (!targetNode) {
					throw new ValidationException(
						`Foreign key '${identifier}' target node '${targetNodeId}' does not exist in '${reference.targetTable}'`,
						{
							field: `attributes.${identifier}`,
							targetTable: reference.targetTable,
							targetNodeId,
						},
					);
				}
				if (String(targetNode.getTableId()) !== String(targetTable.id)) {
					throw new ValidationException(
						`Foreign key '${identifier}' node '${targetNodeId}' belongs to another table instead of '${reference.targetTable}'`,
						{
							field: `attributes.${identifier}`,
							targetTable: reference.targetTable,
							targetNodeId,
						},
					);
				}
			}
		}
	}

	async syncForeignKeyRelations(
		tableId: TableId,
		sourceNodeId: NodeId,
		attributes: Record<string, unknown> | undefined,
	): Promise<void> {
		if (
			!attributes ||
			!this.deps.nodeRelationRepository ||
			!this.deps.relationTypeRepository
		) {
			return;
		}
		const fkCols = await this.loadForeignKeyAttributes(tableId);
		if (fkCols.length === 0) return;

		for (const { identifier, reference } of fkCols) {
			if (reference.syncRelation === false) continue;
			if (!(identifier in attributes)) continue;
			const targetIds = extractTargetIds(attributes[identifier]);
			if (targetIds.length === 0) continue;

			const relTypeIdent = reference.relationType?.trim() || `fk_${identifier}`;
			let relType =
				await this.deps.relationTypeRepository.findByIdentifier(relTypeIdent);
			if (!relType) {
				const createdRt = RelationType.create(
					relTypeIdent,
					`Foreign key relation for ${identifier} -> ${reference.targetTable}`,
					"fk",
				);
				await this.deps.relationTypeRepository.save(createdRt);
				relType =
					await this.deps.relationTypeRepository.findByIdentifier(relTypeIdent);
			}
			const relationTypeId = (relType?.getId() ?? relTypeIdent) as RelationTypeId;

			const existingRels =
				await this.deps.nodeRelationRepository.findBySourceNodeIdAndRelationType(
					sourceNodeId,
					relationTypeId,
				);
			const desiredTargetIds = new Set(targetIds);
			const existingTargetIds = new Set<string>();
			for (const existingRel of existingRels) {
				const tgtId = String(existingRel.getTargetNodeId() ?? "");
				const props = existingRel.getProperties();
				if (
					props?.syncedByForeignKey === true &&
					props?.column === identifier &&
					!desiredTargetIds.has(tgtId)
				) {
					await this.deps.nodeRelationRepository.delete(existingRel.getId());
					continue;
				}
				if (tgtId) {
					existingTargetIds.add(tgtId);
				}
			}

			for (const targetNodeId of targetIds) {
				if (existingTargetIds.has(targetNodeId)) continue;
				const rel = NodeRelation.create(
					tableId,
					sourceNodeId,
					"internal",
					targetNodeId as NodeId,
					"internal",
					relationTypeId,
					{
						syncedByForeignKey: true,
						column: identifier,
						targetTable: reference.targetTable,
					},
					4,
					4,
				);
				await this.deps.nodeRelationRepository.save(rel);
			}
		}
	}
}
