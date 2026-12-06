import type { APIRoute } from 'astro';
import { fetchLiveKyotoWeather, type LiveKyotoWeather } from '../../lib/jma-weather';

export const prerender = false;

const CACHE_TTL_MS = 300_000;
let cached: LiveKyotoWeather | null = null;
let cachedAt = 0;
let pending: Promise<LiveKyotoWeather> | null = null;

export const GET: APIRoute = async () => {
  try {
    const now = Date.now();
    if (!cached || now - cachedAt > CACHE_TTL_MS) {
      pending ??= fetchLiveKyotoWeather().finally(() => { pending = null; });
      cached = await pending;
      cachedAt = Date.now();
    }
    return Response.json(cached, {
      headers: {
        'Cache-Control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=300',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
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
