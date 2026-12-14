// (R69) The packed map layers: the era border files (public/data/territories/<era>.pack.json), admin.pack.json and
// cells.pack.json, written by scripts/geo-pack.mjs beside the GeoJSON files the build has always written (which the
// tools and tests still read). A packed file holds every distinct stretch of line once ("arcs", as in TopoJSON): an
// era's borders redraw the same edges in every feature and every span of time (tang: 557,778 points, 11,194 distinct).
// unpack() gives back exactly the GeoJSON of the build, coordinate for coordinate (tools/sourcing/bench/geo-pack.test.mjs).
//
// This one file is read in three places: the page (src/api.ts, which unpacks what it fetches), MapLibre's workers
// (loaded with importScriptInWorkers by src/map/MapView.tsx; it registers the atlas-pack:// scheme there, so a worker
// fetches and unpacks an era's borders itself and the page never copies them across), and the build (the encoder's
// self-check). It must stay plain JavaScript with no imports: the workers load it as it is, an .mjs, with import().
//
// The format: { type: 'AtlasPack', v: 1, s, a, f }
//   s  the scale: every coordinate is an integer number of 1/s degrees (s = 1000 for the build's 3 decimals)
//   a  the arcs: each a flat list [x0, y0, dx1, dy1, ...] in those integers, the first point whole, the rest as steps
//   f  the features: [properties, geometry type, g] (and the feature's id fourth, when it has one), where g is, by type,
//        Point [x, y] · MultiPoint [[x, y], ...] · LineString line · MultiLineString / Polygon [line, ...] ·
//        MultiPolygon [[line, ...], ...] · a null geometry: type and g null
//      and a line is a list of arc numbers (~n for arc n read backwards), each arc after the first beginning where the
//      one before it ended; an empty line or ring is an empty list.

/** a packed file's arcs as lists of [x, y] in degrees */
function arcsOf(doc) {
  const s = doc.s;
  return doc.a.map((flat) => {
    const out = new Array(flat.length / 2);
    let x = 0, y = 0;
    for (let k = 0; k < flat.length; k += 2) {
      x += flat[k];
      y += flat[k + 1];
      out[k / 2] = [x / s, y / s];
    }
    return out;
  });
}

/** Back to the GeoJSON FeatureCollection the build wrote (fresh arrays throughout, as JSON.parse would give). */
export function unpack(doc, lazy = false) {
  if (!doc || doc.type !== 'AtlasPack' || doc.v !== 1) throw new Error('not an atlas pack (v1)');
  const s = doc.s;
  const arcs = arcsOf(doc);
  const line = (refs) => {
    const out = [];
    for (let i = 0; i < refs.length; i++) {
      const r = refs[i];
      const arc = arcs[r < 0 ? ~r : r];
      const n = arc.length;
      for (let j = i === 0 ? 0 : 1; j < n; j++) {
        const p = arc[r < 0 ? n - 1 - j : j];
        out.push([p[0], p[1]]);
      }
    }
    return out;
  };
  const pt = (p) => [p[0] / s, p[1] / s];
  const decode = (type, g) => {
    let geometry = null;
    if (type !== null) {
      let coordinates;
      if (type === 'Point') coordinates = pt(g);
      else if (type === 'MultiPoint') coordinates = g.map(pt);
      else if (type === 'LineString') coordinates = line(g);
      else if (type === 'MultiLineString' || type === 'Polygon') coordinates = g.map(line);
      else if (type === 'MultiPolygon') coordinates = g.map((poly) => poly.map(line));
      else throw new Error(`atlas pack: unknown geometry type ${type}`);
      geometry = { type, coordinates };
    }
    return geometry;
  };
  const features = doc.f.map((entry) => {
    const [properties, type, g] = entry;
    const feature = entry.length > 3 ? { type: 'Feature', id: entry[3], properties } : { type: 'Feature', properties };
    if (!lazy) feature.geometry = decode(type, g);
    else {
      // The page normally needs only properties. Materialize each geometry
      // once if an effect, nominal outline or local edit actually reads it.
      const save = value => Object.defineProperty(feature, 'geometry', { value, enumerable: true, writable: true, configurable: true });
      Object.defineProperty(feature, 'geometry', {
        enumerable: true, configurable: true, set: save,
        get() { const value = decode(type, g); save(value); return value; },
      });
    }
    return feature;
  });
  return { type: 'FeatureCollection', features };
}

/** the scheme a packed file is asked for by, in MapLibre (a GeoJSON source's data given as an address) */
export const PACK_SCHEME = 'atlas-pack';
const PREFIX = `${PACK_SCHEME}://pack/`;

/** The address MapLibre is given for a packed file at `url` (absolute): the file's own address, escaped, after the scheme. */
export const packedSourceUrl = (url) => PREFIX + encodeURIComponent(url);

/** the packed file's own address back from packedSourceUrl's, or null for any other address */
export const packedFileUrl = (sourceUrl) => (typeof sourceUrl === 'string' && sourceUrl.startsWith(PREFIX) ? decodeURIComponent(sourceUrl.slice(PREFIX.length)) : null);

/** the GeoJSON a packed file was made from: the same address with .geojson for .pack.json (the query kept) */
export const geojsonUrlOf = (url) => url.replace(/\.pack\.json(?=$|[?#])/, '.geojson');

/**
 * Fetches a packed file and gives back its GeoJSON; if the pack cannot be fetched or unpacked (missing, a server error,
 * cut short, not a pack), the GeoJSON it was made from is fetched instead, so a broken pack costs bytes, never the map.
 * An abort is passed on as it is. With both gone, the pack's own error is thrown. Returns { data, response }.
 */
export async function fetchUnpacked(fetchFn, url, signal) {
  const get = async (u) => {
    const response = await fetchFn(u, { signal, headers: { Accept: 'application/json' } });
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status} ${u}`);
      err.status = response.status;
      err.url = u;
      throw err;
    }
    return response;
  };
  try {
    const response = await get(url);
    return { data: unpack(await response.json()), response };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    try {
      const response = await get(geojsonUrlOf(url));
      return { data: await response.json(), response };
    } catch (again) {
      if (signal?.aborted || again?.name === 'AbortError') throw again;
      throw err;
    }
  }
}

/**
 * The atlas-pack:// handler: fetches the packed file (with `fetchFn`, the scope's own fetch) and answers MapLibre with
 * the GeoJSON, in the shape of MapLibre's own makeFetchRequest (util/ajax.ts); the era's GeoJSON if the pack fails.
 */
export function packHandler(fetchFn) {
  return async (params, abortController) => {
    const url = packedFileUrl(params.url);
    if (!url) throw new Error(`atlas pack: not a packed address ${params.url}`);
    const signal = abortController?.signal;
    const { data, response } = await fetchUnpacked(fetchFn, url, signal);
    if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError');
    const h = response.headers;
    return { data, cacheControl: h?.get?.('Cache-Control') ?? null, expires: h?.get?.('Expires') ?? null, etag: h?.get?.('ETag') ?? null };
  };
}

/** Registers the atlas-pack:// scheme in a worker scope that has MapLibre's addProtocol. Returns whether it did. */
export function installPack(scope) {
  try {
    if (typeof scope.addProtocol !== 'function' || typeof scope.fetch !== 'function') return false;
    scope.addProtocol(PACK_SCHEME, packHandler((url, init) => scope.fetch(url, init)));
    return true;
  } catch {
    return false;
  }
}

if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) installPack(self);
