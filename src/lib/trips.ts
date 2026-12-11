import { getCollection, type CollectionEntry } from 'astro:content';
import { club } from '../data/club';
import { isPublicContent } from './public-content';
import { spotPlaceholders, type ReelCard } from '../data/reel-placeholders';
import { memberPhotos } from '../data/member-photos';
import type { HeroTrip } from '../scripts/hero/labels';

export type Trip = CollectionEntry<'trips'>;
export type TripPhoto = Trip['data']['photos'][number];
export type CoverTitlePosition = 'top' | 'middle' | 'bottom';

export interface ResolvedTripCover {
  photo: TripPhoto;
  titlePos: CoverTitlePosition;
  focus: string;
  focusPhone?: string;
}

/** Cover photo for a trip page: honors front-matter `cover`, defaulting to `photos[0]` centered. */
export function resolveCover(trip: Trip): ResolvedTripCover | null {
  const { photos, cover } = trip.data;
  if (!photos.length) return null;
  let photo = photos[0];
  if (cover) {
    const matched = photos.find((p) => p.src === cover.src);
    if (!matched) {
      throw new Error(`Trip "${trip.id}": cover.src "${cover.src}" must match one of the trip's photos`);
    }
    photo = matched;
  }
  return {
    photo,
    titlePos: cover?.title ?? 'middle',
    focus: cover?.focus ?? '50% 50%',
    focusPhone: cover?.focusPhone,
  };
}

/** All trips, newest first. */
export async function getTrips(): Promise<Trip[]> {
  const trips = await getCollection('trips', isPublicContent);
  return trips.sort((a, b) => b.data.date.getTime() - a.data.date.getTime());
}

/** A club photo outing (第N回撮影会 or a member-planned one), as opposed to event photography or a personal shoot. */
export const isOuting = (trip: Trip) => trip.data.kind === 'outing' || trip.data.kind === 'member-outing';

/** Club photo outings only, newest first. */
export async function getOutings(): Promise<Trip[]> {
  return (await getTrips()).filter(isOuting);
}

/** Short label for a roll: 「第5回撮影会」, 「個人撮影」… */
export function rollLabel(trip: Trip, lang: 'ja' | 'en' = 'ja') {
  const { kind, outing } = trip.data;
  const en = lang === 'en';
  if (kind === 'personal') return en ? 'Personal shoot' : '個人撮影';
  if (kind === 'event') return en ? 'Event photography' : 'イベント撮影';
  if (kind === 'member-outing') {
    if (outing) return en ? `Member-planned outing #${outing}` : `第${outing}回個人企画撮影会`;
    return en ? 'Member-planned outing' : '個人企画撮影会';
  }
  if (outing) return en ? `Club outing #${outing}` : `第${outing}回撮影会`;
  return en ? 'Club outing' : '撮影会';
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
export async function reelPhotos(
  lang: 'ja' | 'en' = 'ja',
  { outingsOnly = false }: { outingsOnly?: boolean } = {},
): Promise<{ photos: ReelCard[]; placeholder: boolean; members?: boolean }> {
  const all = await getTrips();
  const published = outingsOnly ? all.filter(isOuting) : all;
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
      meta: t.data.kind === 'personal' ? t.data.place : `${rollLabel(t, lang)} · ${formatDate(t.data.date)}`,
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
    const photosByPin = new Map<string, TripPhoto[]>();
    for (const photo of trip.data.photos) {
      const pin = photo.spot ?? trip.data.spot;
      if (!pin) continue;
      let list = photosByPin.get(pin);
      if (!list) {
        list = [];
        photosByPin.set(pin, list);
      }
      list.push(photo);
    }
    for (const [pin, matching] of photosByPin) {
      const first = matching[0];
      const dedicated = matching.length === trip.data.photos.length;
      out.push({
        spot: pin,
        title: trip.data.title,
        href: dedicated ? `/trips/${encodeURIComponent(trip.id)}/` : `/trips/spots/${encodeURIComponent(pin)}/`,
        src: first.src,
        alt: first.alt,
        credit: credit(first, trip.data.date),
        sample: trip.data.sample,
        photos: matching.slice(0, 6).map((p) => ({
          src: p.src,
          alt: p.alt,
          credit: credit(p, trip.data.date),
        })),
        photoCount: matching.length,
        dedicated,
      });
    }
  }
  return out;
}
