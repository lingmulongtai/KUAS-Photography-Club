import { getCollection, type CollectionEntry } from 'astro:content';
import { club } from '../data/club';
import { isPublicContent } from './public-content';
import { spotPlaceholders, type ReelCard } from '../data/reel-placeholders';
import { memberPhotos } from '../data/member-photos';
import type { HeroTrip } from '../scripts/hero/labels';

export type Trip = CollectionEntry<'trips'>;
export type TripPhoto = Trip['data']['photos'][number];

/** All trips, newest first. */
export async function getTrips(): Promise<Trip[]> {
  const trips = await getCollection('trips', isPublicContent);
  return trips.sort((a, b) => b.data.date.getTime() - a.data.date.getTime());
}

export const formatDate = (d: Date) =>
  `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;

export const formatDateJa = (d: Date) => `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;

/** Credit line required by the club guidelines (§6). */
export const credit = (photo: TripPhoto, date: Date) => `© ${photo.by} / ${club.name}（${date.getFullYear()}）`;

/** Photos for film strips: newest trips first, spread over up to three strips. */
export function stripsFrom(trips: Trip[], perStrip = 8, count = 3) {
  const all = trips.flatMap((t) => t.data.photos.map((p) => ({ src: p.src, date: t.data.date, portrait: p.portrait })));
  const strips = Array.from({ length: count }, (_, i) => all.slice(i * perStrip, (i + 1) * perStrip));
  return strips.filter((s) => s.length > 0);
}

export const MAX_REEL_PHOTOS = 36;

/**
 * Cards for the reel at the top of the trips page: published photos, one from each trip in turn
 * so neighbouring cards come from different outings. Until something is published, drawn cards
 * for the places the club photographs stand in (see reel-placeholders.ts).
 */
export async function reelPhotos(lang: 'ja' | 'en' = 'ja'): Promise<{ photos: ReelCard[]; placeholder: boolean; members?: boolean }> {
  const published = await getTrips();
  if (!published.length && memberPhotos.length) {
    // members' photos stand in until outing records are published (see member-photos.ts)
    return {
      photos: memberPhotos.map((p) => ({
        src: p.src,
        alt: p.alt,
        title: lang === 'en' ? p.placeEn ?? p.place : p.place,
        meta: `© ${p.by}`,
        href: lang === 'en' ? '/en/trips/' : '/trips/',
      })),
      placeholder: false,
      members: true,
    };
  }
  if (!published.length) return { photos: spotPlaceholders(lang), placeholder: true };
  const lists = published.map((t) =>
    t.data.photos.map((p) => ({
      src: p.src,
      alt: p.alt,
      title: t.data.title,
      meta: `${formatDate(t.data.date)} · ${t.data.place}`,
      href: `/trips/${t.id}/`,
    })),
  );
  const photos: ReelCard[] = [];
  for (let i = 0; lists.some((l) => i < l.length) && photos.length < MAX_REEL_PHOTOS; i++) {
    for (const l of lists) {
      if (i < l.length) {
        photos.push(l[i]);
        if (photos.length >= MAX_REEL_PHOTOS) break;
      }
    }
  }
  return { photos, placeholder: false };
}

/** Build 3D map pin previews from trips, honoring per-photo `spot` overrides before the roll's `spot`. */
export function pinTripsFrom(trips: Trip[]): HeroTrip[] {
  const ordered = [...trips].sort((a, b) => b.data.date.getTime() - a.data.date.getTime());
  const out: HeroTrip[] = [];
  for (const trip of ordered) {
    const firstByPin = new Map<string, TripPhoto>();
    for (const photo of trip.data.photos) {
      const pin = photo.spot ?? trip.data.spot;
      if (pin && !firstByPin.has(pin)) firstByPin.set(pin, photo);
    }
    for (const [pin, photo] of firstByPin) {
      out.push({
        spot: pin,
        title: trip.data.title,
        href: `/trips/${encodeURIComponent(trip.id)}/`,
        src: photo.src,
        alt: photo.alt,
        credit: credit(photo, trip.data.date),
        sample: trip.data.sample,
      });
    }
  }
  return out;
}
