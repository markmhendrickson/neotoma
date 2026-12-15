import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage } from "node:http";
import type { NextFunction, Request, Response } from "express";

/** Headers a proxy or tunnel adds when it passes a request on for someone else. */
const FORWARDING_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "forwarded",
  "via",
];

function isLoopbackAddress(value: string | undefined): boolean {
  const address = (value ?? "").trim().toLowerCase();
  return address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
}

/**
 * True only when this request's own connection and headers show the caller is on
 * this machine: both ends of the socket are loopback and no proxy marked the
 * request as forwarded. Anything missing or unreadable counts as not local, so an
 * entry point that skips the listener setup cannot widen what a caller may read.
 */
export function requestArrivedOnThisMachine(req: IncomingMessage): boolean {
  const socket = req.socket;
  if (!socket) return false;
  if (!isLoopbackAddress(socket.localAddress) || !isLoopbackAddress(socket.remoteAddress)) {
    return false;
  }
  return FORWARDING_HEADERS.every((name) => req.headers[name] === undefined);
}

const verdictStore = new AsyncLocalStorage<boolean>();

/**
 * Enter the connection verdict for the rest of this request. Installed once,
 * first, on the HTTP app, so every file-path admission and read in the request
 * (REST, stateless MCP, session MCP, combined store) sees the same answer and
 * no later nested request scope can drop it.
 */
export function connectionLocality() {
  return (req: Request, _res: Response, next: NextFunction): void => {
    verdictStore.run(requestArrivedOnThisMachine(req), next);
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
