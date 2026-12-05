import type { RequestHandler } from 'express';

/** Bind address. An empty HOST would make listen() bind every interface, so it is an error. */
export function resolveHost(host: string | undefined): string {
  if (host === undefined) return '127.0.0.1';
  if (host.trim() === '') throw new Error('HOST is set but empty; refusing to bind every interface');
  return host;
}

export function resolvePort(port: string | undefined): number {
  return port ? Number(port) : 3000;
}

/**
 * The page's own origin: that of FLIGHTTRUTH_URL, or http://HOST:PORT when it is unset. Requests
 * that change something or can reach a paid source are taken only from this origin.
 */
export function pageOrigin(env: NodeJS.ProcessEnv): string {
  if (env.FLIGHTTRUTH_URL) return new URL(env.FLIGHTTRUTH_URL).origin;
  const host = resolveHost(env.HOST);
  const bracketed = host.includes(':') ? `[${host}]` : host;
  return new URL(`http://${bracketed}:${resolvePort(env.PORT)}`).origin;
}

/** A Host header as the URL parser normalises it (case, default port), or null if it isn't one. */
function normaliseHost(header: string | undefined, protocol: string): string | null {
  if (!header) return null;
  try {
    return new URL(`${protocol}//${header}`).host;
  } catch {
    return null;
  }
}

const READ_METHODS = new Set(['GET', 'HEAD']);

const mediaType = (header: string | undefined) => (header ?? '').split(';')[0].trim().toLowerCase();

/**
 * Three checks in front of every route, in this order:
 * - a Host that is not the page's own is refused with 421, so a rebound DNS name can't read the page;
 * - anything but GET or HEAD must carry Origin exactly equal to the page's origin, else 403
 *   (a missing Origin and `Origin: null` included);
 * - a POST's body must be JSON, else 415, so a cross-site form can't send one without a preflight.
 */
export function pageGuard(origin: string): RequestHandler {
  const { host, protocol } = new URL(origin);
  return (req, res, next) => {
    if (normaliseHost(req.headers.host, protocol) !== host) {
      res.status(421).json({ error: 'wrong Host: open the page at its own address (FLIGHTTRUTH_URL, or HOST:PORT)' });
      return;
    }
    if (READ_METHODS.has(req.method)) {
      next();
      return;
    }
    if (req.headers.origin !== origin) {
      res.status(403).json({ error: 'changes are taken only from the page itself' });
      return;
    }
    if (req.method === 'POST' && mediaType(req.headers['content-type']) !== 'application/json') {
      res.status(415).json({ error: 'the body must be JSON (Content-Type: application/json)' });
      return;
    }
    next();
  };
}
