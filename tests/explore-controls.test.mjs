import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const sceneSrc = readFileSync(path.resolve(process.cwd(), 'src/scripts/hero/scene.ts'), 'utf8');

test('scene.ts exports HeroTelemetry and wires MapLibre free-explore pan/zoom, twist, presets, and telemetry', () => {
  assert.match(sceneSrc, /export interface HeroTelemetry\s*\{/);
  assert.match(sceneSrc, /onTelemetry\?:\s*\(t:\s*HeroTelemetry\)\s*=>\s*void/);
  assert.match(sceneSrc, /panExplorerOnGround\(/);
  assert.match(sceneSrc, /stepExplorerInertia\(/);
  assert.match(sceneSrc, /zoomExplorerTowardRay\(/);
  assert.match(sceneSrc, /applyAltitudePreset\(/);
  assert.match(sceneSrc, /function getTelemetry\(\):\s*HeroTelemetry/);
  assert.match(sceneSrc, /function setAnglePreset\(/);
  assert.match(sceneSrc, /function setAltitudePreset\(/);
  assert.match(sceneSrc, /get autoOrbit\s*\(\)/);
});
