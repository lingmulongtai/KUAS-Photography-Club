export function isLowPower() {
  if (typeof window === 'undefined') return false;
  return matchMedia('(max-width: 720px)').matches || (navigator.hardwareConcurrency ?? 8) <= 4;
}
