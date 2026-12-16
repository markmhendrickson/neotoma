import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";

const verdictStore = new AsyncLocalStorage<boolean>();

// Request classification stays in actions.ts with the canonical loopback and
// proxy helpers; this module only carries its verdict to shared store code.

/**
 * Enter the connection verdict for the rest of this request. Installed once,
 * first, on the HTTP app, so every file-path admission and read in the request
 * (REST, stateless MCP, session MCP, combined store) sees the same answer and
 * no later nested request scope can drop it.
 */
export function connectionLocality(classify: (req: Request) => boolean) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    verdictStore.run(classify(req), next);
  };
}

/** The verdict for the current HTTP request, or null off HTTP (stdio, CLI). */
export function getCallerOnThisMachine(): boolean | null {
  return verdictStore.getStore() ?? null;
}

/** Run `fn` as if the current call had arrived with this verdict (tests). */
export function runWithCallerOnThisMachine<T>(verdict: boolean, fn: () => T): T {
  return verdictStore.run(verdict, fn);
}
