/**
 * Node repositories wrapped so every write is checked by the
 * {@link NodeWriteOccupancyGuard} before it reaches SQLite. These three
 * repositories are the only places node rows and attribute values are written,
 * so GraphQL, REST, and MCP writes all pass through the same check, and each
 * write that lands is reported to the workspace event feed.
 */

import type {
	NodeWriteOccupancyGuard,
	NodeWriteReceipt,
} from "@/application/services/NodeWriteOccupancyGuard.js";
import type { Node } from "@/domain/entities/Node.js";
import type { NodeAttribute } from "@/domain/entities/NodeAttribute.js";
import type { INodeAttributeRepository } from "@/domain/repositories/INodeAttributeRepository.js";
import type {
	INodeMutationRepository,
	NodeFieldMutation,
} from "@/domain/repositories/INodeMutationRepository.js";
import type { INodeRepository } from "@/domain/repositories/INodeRepository.js";

type WriteChecks<T, R> = {
	[K in keyof T]?: NonNullable<T[K]> extends (
		...args: infer A
	) => Promise<unknown>
		? (...args: A) => R
		: never;
};

/**
 * Wraps `inner` so each listed method runs its check first; a check that
 * throws rejects the call without invoking the method. What the check returns
 * goes to `onWritten` once the method resolves. Every other member, including
 * ones outside the interface, is the inner repository's own.
 */
export function withWriteChecks<T extends object, R = void>(
	inner: T,
	checks: WriteChecks<T, R>,
	onWritten: (receipt: R) => void = () => {},
): T {
	const lookup = checks as Record<
		PropertyKey,
		((...args: unknown[]) => R) | undefined
	>;
	return new Proxy(inner, {
		get(target, key, receiver) {
			const value: unknown = Reflect.get(target, key, receiver);
			const check = lookup[key];
			if (typeof value !== "function" || !check) return value;
			return async (...args: unknown[]) => {
				const receipt = check(...args);
				const result: unknown = await value.apply(target, args);
				onWritten(receipt);
				return result;
			};
		},
	});
}

function guarded<T extends object>(
	inner: T,
	guard: NodeWriteOccupancyGuard,
	checks: WriteChecks<T, NodeWriteReceipt | null>,
): T {
	return withWriteChecks(inner, checks, (receipt) => guard.settleWrite(receipt));
}

function savedFields(node: Node) {
	return {
		id: node.getId(),
		tableId: String(node.getTableId()),
		fields: {
			content: node.getContent(),
			title: node.getTitle(),
			description: node.getDescription(),
			metadata: node.getMetadata(),
		},
	};
}

function attributeTarget(nodeAttribute: NodeAttribute) {
	return {
		nodeId: nodeAttribute.getNodeId(),
		attributeId: nodeAttribute.getAttributeId(),
	};
}

function setFields(fields: NodeFieldMutation): string[] {
	return Object.entries(fields)
		.filter(([, value]) => value !== undefined)
		.map(([field]) => field);
}

export function guardNodeRepository(
	inner: INodeRepository,
	guard: NodeWriteOccupancyGuard,
): INodeRepository {
	return guarded(inner, guard, {
		save: (node) => guard.checkNodeSaves([savedFields(node)]),
		saveMany: (nodes) => guard.checkNodeSaves(nodes.map(savedFields)),
		update: (id, updates) => guard.checkNodeFields(id, setFields(updates)),
		delete: (id) => guard.checkWholeNodes([id]),
		deleteByTableId: (tableId) => guard.checkTableNodes(tableId),
	});
}

export function guardNodeAttributeRepository(
	inner: INodeAttributeRepository,
	guard: NodeWriteOccupancyGuard,
): INodeAttributeRepository {
	return guarded(inner, guard, {
		save: (nodeAttribute) =>
			guard.checkAttributeWrites([attributeTarget(nodeAttribute)]),
		update: (nodeAttribute) =>
			guard.checkAttributeWrites([attributeTarget(nodeAttribute)]),
		saveMany: (nodeAttributes) =>
			guard.checkAttributeWrites(nodeAttributes.map(attributeTarget)),
		updateMany: (nodeAttributes) =>
			guard.checkAttributeWrites(nodeAttributes.map(attributeTarget)),
		setNodeAttribute: (nodeId, attributeId) =>
			guard.checkAttributeWrites([{ nodeId, attributeId }]),
		delete: (id) => guard.checkNodeAttributeRow(id),
		deleteByNodeId: (nodeId) => guard.checkWholeNodes([nodeId]),
		deleteByAttributeId: (attributeId) =>
			guard.checkAttributeColumn(attributeId),
	});
}

export function guardNodeMutationRepository(
	inner: INodeMutationRepository,
	guard: NodeWriteOccupancyGuard,
): INodeMutationRepository {
	return guarded(inner, guard, {
		create: (node) => guard.checkNodeSaves([savedFields(node)]),
		createMany: (entries) =>
			guard.checkNodeSaves(
				entries.map((entry) => savedFields(entry.node)),
			),
		update: (id, fields, attributes) =>
			guard.checkNodeUpdate(
				id,
				setFields(fields),
				attributes.map(({ attributeId }) => attributeId),
			),
		upsertAttributesBatch: (entries) =>
			guard.checkAttributeWrites(
				entries.map(({ nodeId, attributeId }) => ({ nodeId, attributeId })),
			),
	});
}
