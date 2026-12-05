/**
 * Reverse geocoding with a persistent cache and polite upstream rate limiting.
 * Providers: Nominatim (default, no key), Geoapify, MapTiler, Mapbox.
 * The API key never leaves the server — the browser only calls /api/geocode/reverse.
 */
import crypto from 'node:crypto';
import { config } from '../config.js';
import * as db from '../lib/db.js';
import { AppError, tooMany } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

export class GeocodeError extends Error {
  constructor(message, code = 'GEOCODE_FAILED', status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const lastCallByIp = new Map(); // per-client-ip politeness for Nominatim
let lastGlobalCall = 0;

function roundCoord(n) {
  return Math.round(n * 10000) / 10000; // ~11 m — plenty for address lookup, good cache hit rate
}

function cacheKey(lat, lng) {
  return `${roundCoord(lat)},${roundCoord(lng)}`;
}

function pickFirst(...values) {
  for (const v of values) if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
  return null;
}

/** Normalize provider responses into one stable shape. */
function normalize(provider, lat, lng, raw) {
  const addr = raw.address || raw.properties || raw.features?.[0]?.properties || {};
  const road = pickFirst(
    addr.road, addr.pedestrian, addr.footway, addr.cycleway, addr.path, addr.street,
    addr.highway, addr.residential, addr.lane, addr.streetname,
  );
  const neighbourhood = pickFirst(
    addr.neighbourhood, addr.suburb, addr.quarter, addr.hamlet, addr.locality,
    addr.residential, addr.city_district, addr.district, addr.borough,
  );
  const city = pickFirst(addr.city, addr.town, addr.village, addr.municipality, addr.county, addr.state_district);
  const state = pickFirst(addr.state, addr.region, addr.province);
  const country = pickFirst(addr.country, addr.country_name);
  const countryCode = pickFirst(addr.country_code, addr.country_code_upper, addr.countryCode);
  const postalCode = pickFirst(addr.postcode, addr.zip, addr.postal_code);
  const name = pickFirst(
    raw.name, addr.name, addr.building, addr.amenity, addr.shop, addr.tourism,
    raw.display_name?.split(',')?.[0], raw.properties?.name,
  );
  let displayName = null;
  if (typeof raw.display_name === 'string') displayName = raw.display_name;
  else if (raw.properties?.label) displayName = raw.properties.label;
  else if (raw.features?.[0]?.properties?.label) displayName = raw.features[0].properties.label;
  else {
    displayName = [name, road, neighbourhood, city, state, postalCode, country].filter(Boolean).join(', ');
  }

  const parts = [road, neighbourhood, city, postalCode].filter(Boolean);
  const shortLabel = parts.length ? parts.join(' · ') : (name || displayName || `${lat.toFixed(4)}, ${lng.toFixed(4)}`);

  // Nearby context: a couple of meaningful POIs already present in the payload.
  const nearby = [];
  for (const key of ['amenity', 'shop', 'tourism', 'leisure', 'office', 'school', 'hospital']) {
    if (addr[key]) nearby.push({ type: key, name: String(addr[key]) });
  }

  return {
    provider,
    latitude: lat,
    longitude: lng,
    displayName: displayName || null,
    name: name || null,
    road,
    neighbourhood,
    city,
    state,
    postalCode,
    country,
    countryCode: countryCode ? countryCode.toUpperCase() : null,
    shortLabel,
    nearby: nearby.slice(0, 4),
    cachedAt: null,
  };
}

async function callNominatim(lat, lng) {
  const url = new URL('/reverse', config.geocode.nominatimUrl);
  url.searchParams.set('lat', String(lat));
  url.searchParams.set('lon', String(lng));
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('zoom', '18');
  url.searchParams.set('addressdetails', '1');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.geocode.timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': config.geocode.userAgent,
        'Accept-Language': 'en',
        Referer: config.geocode.userAgent,
      },
    });
    if (res.status === 429) throw new GeocodeError('Address lookup is busy right now. Try again in a moment.', 'GEOCODE_BUSY', 429);
    if (!res.ok) throw new GeocodeError(`Address provider returned ${res.status}.`, 'GEOCODE_UPSTREAM', 502);
    const data = await res.json();
    return normalize('nominatim', lat, lng, data);
  } catch (err) {
    if (err instanceof GeocodeError) throw err;
    if (err.name === 'AbortError') throw new GeocodeError('Address lookup timed out.', 'GEOCODE_TIMEOUT', 504);
    throw new GeocodeError('Address lookup is unavailable right now.', 'GEOCODE_UNAVAILABLE', 503);
  } finally {
    clearTimeout(timer);
  }
}

async function callGeoapify(lat, lng) {
  const url = new URL('https://api.geoapify.com/v1/geocode/reverse');
  url.searchParams.set('lat', String(lat));
  url.searchParams.set('lon', String(lng));
  url.searchParams.set('format', 'json');
  url.searchParams.set('apiKey', config.geocode.apiKey);
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new GeocodeError(`Address provider returned ${res.status}.`, 'GEOCODE_UPSTREAM', 502);
  const data = await res.json();
  return normalize('geoapify', lat, lng, data.results?.[0] || {});
}

async function callMapTiler(lat, lng) {
  const url = new URL(`https://api.maptiler.com/geocoding/${lng},${lat}.json`);
  url.searchParams.set('key', config.geocode.apiKey);
  url.searchParams.set('limit', '1');
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new GeocodeError(`Address provider returned ${res.status}.`, 'GEOCODE_UPSTREAM', 502);
  const data = await res.json();
  return normalize('maptiler', lat, lng, data.features?.[0] || {});
}

async function callMapbox(lat, lng) {
  const url = new URL(`https://api.mapbox.com/geocoding/v5/mapbox.places/${lng},${lat}.json`);
  url.searchParams.set('access_token', config.geocode.apiKey);
  url.searchParams.set('limit', '1');
  url.searchParams.set('types', 'address,place,locality,neighborhood,poi,postcode');
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new GeocodeError(`Address provider returned ${res.status}.`, 'GEOCODE_UPSTREAM', 502);
  const data = await res.json();
  const f = data.features?.[0];
  if (!f) return normalize('mapbox', lat, lng, { address: {} });
  const addr = {};
  for (const ctx of f.context || []) {
    if (/postcode/.test(ctx.id)) addr.postcode = ctx.text;
    if (/place/.test(ctx.id)) addr.city = ctx.text;
    if (/neighborhood|locality/.test(ctx.id)) addr.neighbourhood = ctx.text;
    if (/region/.test(ctx.id)) addr.state = ctx.text;
    if (/country/.test(ctx.id)) addr.country = ctx.text;
  }
  if (f.place_type?.includes('address') && f.text) addr.road = f.text;
  return normalize('mapbox', lat, lng, { name: f.text, display_name: f.place_name, address: addr });
}

async function callProvider(lat, lng, clientIp) {
  const now = Date.now();
  if (now - lastGlobalCall < config.geocode.minIntervalMs) {
    // serialise politely instead of hammering upstream
    await new Promise((r) => setTimeout(r, config.geocode.minIntervalMs - (now - lastGlobalCall)));
  }
  const perIp = lastCallByIp.get(clientIp) || 0;
  if (clientIp && now - perIp < 250) {
    throw new GeocodeError('Please wait a moment before requesting another address.', 'GEOCODE_THROTTLED', 429);
  }
  if (clientIp) lastCallByIp.set(clientIp, Date.now());
  lastGlobalCall = Date.now();

  switch (config.geocode.provider) {
    case 'geoapify': return callGeoapify(lat, lng);
    case 'maptiler': return callMapTiler(lat, lng);
    case 'mapbox': return callMapbox(lat, lng);
    case 'none': throw new GeocodeError('Reverse geocoding is disabled.', 'GEOCODE_DISABLED', 503);
    case 'nominatim':
    default: return callNominatim(lat, lng);
  }
}

export async function reverseGeocode(lat, lng, { clientIp = 'internal', skipCache = false } = {}) {
  const key = cacheKey(lat, lng);
  if (!skipCache) {
    const cached = await db.get('SELECT payload, expires_at FROM geocode_cache WHERE cache_key = ?', [key]);
    if (cached && new Date(cached.expires_at).getTime() > Date.now()) {
      const payload = JSON.parse(cached.payload);
      return { ...payload, cached: true, cachedAt: cached.expires_at };
    }
  }
  const result = await callProvider(lat, lng, clientIp);
  const expires = db.now(config.geocode.cacheTtlSeconds * 1000);
  try {
    await db.run(
      `INSERT INTO geocode_cache (cache_key, payload, created_at, expires_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (cache_key) DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at, expires_at = excluded.expires_at`,
      [key, JSON.stringify(result), db.now(), expires],
    );
  } catch (err) {
    logger.warn('geocode cache write failed', { error: err.message });
  }
  // opportunistic cleanup
  if (Math.random() < 0.02) await purgeGeocodeCache().catch(() => {});
  return { ...result, cached: false };
}

export async function purgeGeocodeCache() {
  await db.run('DELETE FROM geocode_cache WHERE expires_at < ?', [db.now()]);
}

export function geocodeHealth() {
  return {
    provider: config.geocode.provider,
    cacheTtlSeconds: config.geocode.cacheTtlSeconds,
    configured: config.geocode.provider === 'nominatim' || Boolean(config.geocode.apiKey),
    requiresKey: ['geoapify', 'maptiler', 'mapbox'].includes(config.geocode.provider),
  };
}

export { tooMany, AppError };
