export type SoundMode = 'off' | 'soft' | 'on';

export const SOUND_STORAGE_KEY = 'kuas-hero-sound-v1';

export function parseSoundMode(value: unknown): SoundMode {
  if (value === 'off' || value === 'soft' || value === 'on') return value;
  return 'on';
}
