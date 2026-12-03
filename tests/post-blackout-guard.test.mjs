import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('adaptive DPR changes are deferred until before the next draw and resize always forces a paint', () => {
  const scene = read('src/scripts/hero/scene.ts');
  const renderIdx = scene.indexOf('render(t) {');
  assert.ok(renderIdx > 0);
  const renderBody = scene.slice(renderIdx);

  // Resize must mark mustPaint so frameQueue.available() cannot leave a freshly cleared canvas blank.
  const resizeBody = scene.slice(scene.indexOf('resize(w, h, d)'), renderIdx);
  assert.match(resizeBody, /pendingPixelRatio\s*=\s*null;/);
  assert.match(resizeBody, /mustPaint\s*=\s*true;/);
  assert.match(renderBody, /if\s*\(!loading\.canDraw\s*\|\|\s*\(!mustPaint\s*&&\s*!frameQueue\.available\(\)\)\)\s*return;/);

  // Pending DPR resize must execute before placeCamera / drawScene / compose, never after compose.
  const applyIdx = renderBody.indexOf('if (pendingPixelRatio !== null)');
  const drawIdx = renderBody.indexOf('drawScene();');
  const adaptiveIdx = renderBody.indexOf('adaptiveQuality.step(');
  assert.ok(applyIdx > 0 && applyIdx < drawIdx, 'pending pixel ratio is applied before rendering the frame');
  assert.ok(drawIdx < adaptiveIdx, 'adaptive quality observes the finished frame after rendering');
  const tail = renderBody.slice(adaptiveIdx);
  assert.match(tail, /pendingPixelRatio\s*=\s*qualityState\.pixelRatio;/);
  assert.doesNotMatch(tail, /setResolution\(/, 'setResolution must never run after compose()');
});

test('bloom bright-pass, finish pass, and cloud passes sanitize non-finite values and guard denominators', () => {
  const post = read('src/scripts/hero/post.ts');
  assert.match(post, /vec3 bright\(vec2 uv\)\{[\s\S]*?isnan\(c\)[\s\S]*?return vec3\(0\.\);/);
  assert.match(post, /length\(view\.xyz\)\s*\/\s*max\(abs\(view\.w\),\s*1e-6\)/);
  assert.match(post, /FinishShader[\s\S]*?isnan\(c\)[\s\S]*?isnan\(around\)/);

  const cloudHistory = read('src/scripts/hero/cloud-history.ts');
  assert.match(cloudHistory, /bool pastOk = vPast\.z > 1e-4;/);
  assert.match(cloudHistory, /bool presOk = vPresent\.z > 1e-4;/);
  assert.match(cloudHistory, /isnan\(rgb\)/);

  const cloudBlur = read('src/scripts/hero/cloud-blur.ts');
  assert.match(cloudBlur, /isnan\(rgb\)/);

  const clouds = read('src/scripts/hero/clouds.ts');
  assert.match(clouds, /pow\(max\(d,\s*0\.\),\s*1\.15\)/);
  assert.match(clouds, /isnan\(rgb\)/);

  const highClouds = read('src/scripts/hero/high-clouds.ts');
  assert.match(highClouds, /float d = max\(1\. \+ g \* g - 2\. \* g \* mu,\s*1e-5\);/);

  const sunRays = read('src/scripts/hero/sun-rays.ts');
  assert.match(sunRays, /isnan\(rgb\)/);
  assert.match(sunRays, /max\(abs\(vp\.w\),\s*1e-6\)/);
  assert.match(sunRays, /max\(abs\(viewFar\.w\),\s*1e-6\)/);
  assert.match(sunRays, /max\(abs\(sc\.w\),\s*1e-6\)/);
});
