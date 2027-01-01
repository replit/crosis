import * as urllib from 'url';
import type { ConnectOptions, GovalMetadata } from '../types';
import CrosisError from './CrosisError';

const BACKOFF_FACTOR = 1.7;
const MAX_BACKOFF = 15000;

/**
 * Calculates the backoff for the nth retry
 */
export function defaultGetNextRetryDelay(retryNumber: number): number {
  const randomMs = Math.floor(Math.random() * 500);
  const backoff = BACKOFF_FACTOR ** retryNumber * 1000;

  return Math.min(backoff, MAX_BACKOFF) + randomMs;
}

function isWebSocket(w: unknown): w is WebSocket {
  if (typeof w !== 'object' && typeof w !== 'function') {
    return false;
  }

  if (!w) {
    return false;
  }

  return 'OPEN' in w && (w as WebSocket).OPEN === 1;
}

/**
 * Gets a websocket class from the global scope, or asserts if the supplied websocket follows the standard
 */
export function getWebSocketClass(
  WebSocketClass: ConnectOptions<unknown>['WebSocketClass'],
): typeof WebSocket {
  if (WebSocketClass) {
    if (!isWebSocket(WebSocketClass)) {
      throw new CrosisError('Passed in WebSocket does not look like a standard WebSocket');
    }

    return WebSocketClass;
  }

  if (typeof WebSocket !== 'undefined') {
    if (!isWebSocket(WebSocket)) {
      throw new CrosisError('Global WebSocket does not look like a standard WebSocket');
    }

    return WebSocket;
  }

  throw new CrosisError('Please pass in a WebSocket class or add it to global');
}

/**
 * Given connection metadata, creates a websocket connection string. Will
 * fallback to polling if `pollingHost` is provided.
 */
export function getConnectionStr(connectionMetadata: GovalMetadata, pollingHost?: string): string {
  if (pollingHost) {
    const gurl = urllib.parse(connectionMetadata.wsURL);
    gurl.hostname = pollingHost;
    gurl.host = pollingHost;
    gurl.pathname += `/${encodeURIComponent(connectionMetadata.gurl)}`;

    return urllib.format(gurl);
  }

  return connectionMetadata.wsURL;
}

/**
 * Given an original URL, replace its host / hostname with the redirect URL.
 */
export function getRedirectURL(wsURL: string, redirectURL: string): string {
  const parsed = urllib.parse(wsURL);
  const override = urllib.parse(redirectURL);
  parsed.hostname = override.hostname;
  parsed.host = override.host;

  return urllib.format(parsed);
}
