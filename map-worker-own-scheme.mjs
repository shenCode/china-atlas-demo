// (WIN-PERF-ERA) Loaded into MapLibre's workers with importScriptInWorkers, only where the site is served from its own
// scheme (the desktop app's app://atlas/; see src/map/workerScheme.ts, which loads it, and what removing it costs).
// MapLibre 6.18.0 sends every worker fetch of an address that is not http(s): or file: to the main thread
// (util/ajax.ts, makeRequest → MessageType.getResource), so an era's border file (7–9.5 MB) was fetched, parsed,
// walked and copied across on the main thread at every era change; and the worker sent the parsed GeoJSON back
// (geojson_worker_source.ts: `if (params.request) result.data = params.data;`), unpacked on the main thread again.
// This script (a) fetches the site's own scheme in the worker, and (b) stops a GeoJSON loaded by address being sent
// back. Pinned against the installed MapLibre source by tools/sourcing/bench/worker-scheme.test.mjs.
// It must stay an .mjs file: MapLibre's worker loads .mjs addresses with import() (source/worker.ts, loadScript).

const STOCK = new Set(['http', 'https', 'file']);

/** what MapLibre's own makeFetchRequest (util/ajax.ts) does, for the worker's own scheme */
function ownSchemeHandler(scope) {
  return async (params, abortController) => {
    const signal = abortController?.signal;
    // (the page's address as referrer is left out: on the site's own scheme it means nothing)
    const headers = new Headers(params.headers ?? undefined);
    if (params.type === 'json' && !headers.has('Accept')) headers.set('Accept', 'application/json');
    const init = {
      method: params.method || 'GET',
      body: params.body,
      credentials: params.credentials,
      headers,
      cache: params.cache,
      referrerPolicy: params.referrerPolicy,
      signal,
    };
    const response = await scope.fetch(params.url, init);
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status} ${response.statusText ?? ''} ${params.url}`.replace(/\s+/g, ' '));
      err.status = response.status;
      err.url = params.url;
      throw err;
    }
    let data;
    if (params.type === 'arrayBuffer' || params.type === 'image') data = await response.arrayBuffer();
    else if (params.type === 'json') data = await response.json();
    else data = await response.text();
    if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError');
    const h = response.headers;
    return { data, cacheControl: h?.get('Cache-Control') ?? null, expires: h?.get('Expires') ?? null, etag: h?.get('ETag') ?? null };
  };
}

/** wraps the worker actor's loadData ('LD') handler: a GeoJSON loaded by address goes back without its data */
function dropReturnedData(scope) {
  try {
    const actor = scope.worker?.actor;
    const orig = actor?.messageHandlers?.LD;
    if (typeof orig !== 'function' || typeof actor.registerMessageHandler !== 'function') return false;
    if (orig.ownSchemeWrapped) return true;
    const wrapped = async (mapId, params, abortController) => {
      const result = await orig(mapId, params, abortController);
      if (params?.request && result && typeof result === 'object' && 'data' in result) {
        const rest = { ...result };
        delete rest.data;
        return rest;
      }
      return result;
    };
    wrapped.ownSchemeWrapped = true;
    actor.registerMessageHandler('LD', wrapped);
    return true;
  } catch {
    return false;
  }
}

/**
 * Installs both parts in a worker scope. Returns what was done, for the tests:
 * { scheme: the scheme registered or null, wrapped: whether the LD handler was wrapped }.
 */
export function installOwnScheme(scope, scriptUrl) {
  let scheme = null;
  try {
    const s = new URL(scriptUrl).protocol.slice(0, -1);
    if (!STOCK.has(s) && typeof scope.addProtocol === 'function') {
      scope.addProtocol(s, ownSchemeHandler(scope));
      scheme = s;
    }
  } catch {
    scheme = null;
  }
  const wrapped = scheme ? dropReturnedData(scope) : false;
  return { scheme, wrapped };
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) installOwnScheme(self, import.meta.url);
