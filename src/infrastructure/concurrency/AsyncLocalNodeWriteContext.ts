/**
 * Request-scoped {@link NodeWriteContext} carried through async calls with
 * `AsyncLocalStorage`, so repositories see the writer of the request that
 * reached them without every layer passing it along.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type {
	NodeWriteContext,
	NodeWriteContextSource,
} from "@/application/services/NodeWriteOccupancyGuard.js";

export class AsyncLocalNodeWriteContext implements NodeWriteContextSource {
	private readonly storage = new AsyncLocalStorage<NodeWriteContext>();

	current(): NodeWriteContext | undefined {
		return this.storage.getStore();
	}

	/** Runs `work` with `context` as the current write context. */
	run<T>(context: NodeWriteContext, work: () => T): T {
		return this.storage.run(context, work);
	}
}
