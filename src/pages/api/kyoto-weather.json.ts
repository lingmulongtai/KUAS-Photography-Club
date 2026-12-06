import type { APIRoute } from 'astro';
import { fetchLiveKyotoWeather, type LiveKyotoWeather } from '../../lib/jma-weather';

export const prerender = false;

const CACHE_TTL_MS = 300_000;
const FAIL_BACKOFF_MS = 60_000;
let cached: LiveKyotoWeather | null = null;
let cachedAt = 0;
let lastFailedAt = 0;
let pending: Promise<LiveKyotoWeather> | null = null;

export const GET: APIRoute = async () => {
  const now = Date.now();
  const staleOk = Boolean(cached && now - cachedAt <= CACHE_TTL_MS);
  const inBackoff = Boolean(lastFailedAt && now - lastFailedAt < FAIL_BACKOFF_MS);
  if (staleOk || (inBackoff && cached)) {
    return Response.json(cached, {
      headers: {
        'Cache-Control': staleOk
          ? 'public, max-age=0, s-maxage=300, stale-while-revalidate=300'
          : 'public, max-age=0, s-maxage=60',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  if (inBackoff) {
    return Response.json(
      { error: 'weather_unavailable' },
      {
        status: 503,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      },
    );
  }
  try {
    pending ??= fetchLiveKyotoWeather().finally(() => { pending = null; });
    cached = await pending;
    cachedAt = Date.now();
    lastFailedAt = 0;
    return Response.json(cached, {
      headers: {
        'Cache-Control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=300',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    lastFailedAt = Date.now();
    if (cached) {
      return Response.json(cached, {
        headers: {
          'Cache-Control': 'public, max-age=0, s-maxage=60',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    // Never forward upstream JMA errors or headers to callers.
    return Response.json(
      { error: 'weather_unavailable' },
      {
        status: 503,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      },
    );
  }
};
