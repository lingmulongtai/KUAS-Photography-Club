import type { DirectionalLight, SpotLight } from 'three';

/** Keep the light in the shader while it is off, without redrawing its shadow map. */
export function setShadowActive(light: DirectionalLight | SpotLight, active: boolean, size: number) {
  const shadow = light.shadow;
  shadow.autoUpdate = active;
  shadow.intensity = active ? 1 : 0;
  if (active) {
    shadow.mapSize.set(size, size);
  } else if (!shadow.map) {
    // PCF shadow samplers still need a valid depth texture on the first draw.
    shadow.mapSize.set(1, 1);
    shadow.needsUpdate = true;
  }
}
