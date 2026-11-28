import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./catalogue.js";
import app from "./index.js";
import {
  cancelManagement,
  confirmManagement,
  prepareManagement,
  readManagementStatus,
} from "./manage.js";
import { runPriceQuery } from "./query.js";

/** Private RPC entrypoint. The public fetch and scheduled handlers stay on the default export. */
export class PriceQuery extends WorkerEntrypoint<Env> {
  async query(input: unknown): Promise<unknown> {
    return runPriceQuery(this.env, input);
  }

  async prepare(input: unknown): Promise<unknown> {
    return prepareManagement(this.env, input);
  }

  async confirm(input: unknown): Promise<unknown> {
    return confirmManagement(this.env, input);
  }

  async cancel(input: unknown): Promise<unknown> {
    return cancelManagement(this.env, input);
  }

  async status(input: unknown): Promise<unknown> {
    return readManagementStatus(this.env, input);
  }
}

export default app;
