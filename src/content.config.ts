import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';
import { PIN_SPOT_IDS } from './data/pin-spots';

const coverFocus = z.string().regex(/^\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%$/);

/**
 * One Markdown file per photo roll in src/content/trips/.
 * `kind` separates club photo outings (第N回撮影会) from members' personal shoots; both appear in the gallery.
 * The body is the report; `photos` lists the pictures shown on the film strip and in the gallery.
 */
const trips = defineCollection({
  loader: glob({ pattern: '*.md', base: './src/content/trips' }),
  schema: z
    .object({
      title: z.string(),
      /** Outing day for club outings; for personal shoots, the day the photos were published. */
      date: z.coerce.date(),
      /** `outing`: a club photo outing. `member-outing`: an outing planned by a member (個人企画撮影会). `event`: club event photography. `personal`: a member's own shoot. */
      kind: z.enum(['outing', 'member-outing', 'event', 'personal']).default('outing'),
      /** Outing number (第N回撮影会, or 第N回個人企画撮影会 for member outings), when known. */
      outing: z.number().int().positive().optional(),
      place: z.string(),
      spot: z.enum(PIN_SPOT_IDS).optional(),
      /** How many members came. */
      members: z.number().int().positive().optional(),
      /** One sentence for lists and link previews. */
      summary: z.string(),
      /** Development content; excluded from every public collection boundary. */
      sample: z.boolean().default(false),
      draft: z.boolean().default(false),
      /** Optional hero cover override on /trips/<slug>/: defaults to photos[0] centered. */
      cover: z
        .object({
          src: z.string(),
          title: z.enum(['top', 'middle', 'bottom']).default('middle'),
          focus: coverFocus.optional(),
        })
        .optional(),
      photos: z
        .array(
          z.object({
            src: z.string(),
            alt: z.string(),
            /** Photographer, credited as "© name / KUAS Photography Club (year)". */
            by: z.string(),
            caption: z.string().optional(),
            portrait: z.boolean().default(false),
            /** Optional per-photo 3D map pin override when one roll spans multiple pins. */
            spot: z.enum(PIN_SPOT_IDS).optional(),
            /** Unsplash photo page URL when published under the Unsplash License (free to use); omitted for standard member photos. */
            unsplash: z.url().optional(),
          }),
        )
        // An outing record can be created before its photos are added (写真準備中).
        .default([]),
    })
    .superRefine((data, ctx) => {
      if (data.cover && !data.photos.some((p) => p.src === data.cover!.src)) {
        ctx.addIssue({
          code: 'custom',
          path: ['cover', 'src'],
          message: `cover.src "${data.cover.src}" must match one of the trip's photos`,
        });
      }
    }),
});

/** The club guidelines, read straight from the repository's guidelines/ folder. */
const guidelines = defineCollection({
  loader: glob({
    pattern: ['club_guidelines.md', 'club_guidelines_en.md'],
    base: './guidelines',
    generateId: ({ entry }) => {
      const m = entry.match(/club_guidelines_([\w-]+)\.md$/);
      return m ? m[1] : 'ja';
    },
  }),
});

/**
 * One Markdown file per month in src/content/schedule/ (e.g. 2026-10.md).
 * Only explicitly confirmed events are published; legacy recurrence fields are retained for old files.
 */
/** YAML turns 2026-10-24 into a Date; keep dates as plain YYYY-MM-DD strings. */
const day = z.preprocess((v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v), z.string().regex(/^\d{4}-\d{2}-\d{2}$/));

const schedule = defineCollection({
  loader: glob({ pattern: '*.md', base: './src/content/schedule' }),
  schema: z.object({
    month: z.string().regex(/^\d{4}-\d{2}$/),
    weeklyMeeting: z.boolean().default(false),
    /** Fridays without the weekly meeting, as YYYY-MM-DD. */
    noMeeting: z.array(day).default([]),
    sample: z.boolean().default(false),
    draft: z.boolean().default(false),
    events: z
      .array(
        z.object({
          date: day,
          title: z.string(),
          titleEn: z.string().optional(),
          kind: z.enum(['meeting', 'trip', 'event', 'deadline', 'other']).default('event'),
          time: z.string().optional(),
          place: z.string().optional(),
          note: z.string().optional(),
          noteEn: z.string().optional(),
          link: z.string().optional(),
        }),
      )
      .default([]),
  }),
});

export const collections = { trips, guidelines, schedule };
