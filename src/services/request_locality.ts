import type { IncomingMessage } from "node:http";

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
