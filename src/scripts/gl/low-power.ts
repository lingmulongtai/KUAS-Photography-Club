export function isLowPower(): boolean {
  if (typeof window === 'undefined') return false;
  const cores = navigator.hardwareConcurrency ?? 8;
  const memoryGb = (navigator as { deviceMemory?: number }).deviceMemory;
  if ((memoryGb !== undefined && memoryGb <= 2) || cores <= 2) return true;
  const narrow = typeof matchMedia === 'function' && matchMedia('(max-width: 720px)').matches;
  return narrow && cores <= 4 && (memoryGb ?? 4) <= 4;
}
