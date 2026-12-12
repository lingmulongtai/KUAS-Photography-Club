# Hero 3D Performance Benchmark Harness

Repeatable headed-Edge benchmark for the Kyoto/Kansai 3D hero across three device profiles (`rtx`, `igpu`, `phone`), measuring both **cold** (empty shader/HTTP cache) and **warm** (second launch in the same persistent browser profile) runs.

## Requirements

- Microsoft Edge installed (Playwright launches `channel: 'msedge'`).
- `playwright-core` resolvable via either:
  - global `@playwright/cli` (`npm root -g`), or
  - `PLAYWRIGHT_CORE_DIR` pointing at a directory whose `node_modules` contains `playwright-core`.

## Usage

Build the site and serve `dist/client` locally (e.g. `http://127.0.0.1:4321/`), then run **one profile at a time**:

```bash
# High-end discrete GPU (passes --force_high_performance_gpu)
node tools/perf/bench.mjs "http://127.0.0.1:4321/#v=shogunzuka&t=840" rtx --mode=both --label=rtx

# Integrated GPU desktop (1440x900)
node tools/perf/bench.mjs "http://127.0.0.1:4321/#v=shogunzuka&t=840" igpu --mode=both --label=igpu

# Mobile profile (390x844 DPR 3, 4x CPU throttle, 9 Mbps / 60 ms network)
node tools/perf/bench.mjs "http://127.0.0.1:4321/#v=shogunzuka&t=840" phone --mode=both --label=phone
```

### Options

- `--mode=both|cold|warm`: Run cold only, warm only, or cold followed by warm (default: `both`).
- `--label=<name>`: Label recorded in JSON output and screenshot filenames.
- `--out=<path>`: Save JSON report to disk.
- `--screenshots=<dir>`: Capture three viewpoints (`*-home.png`, `*-explore.png`, `*-bird.png`) on the final run.
- `--quality=auto|light|standard|high`: Pre-seed `localStorage['kuas-hero-quality-v1']` before navigation.
- `--explore-sec=<n>`: Duration of Free Explore walk before sampling `performance.memory.usedJSHeapSize` (default: `30`).

### Reported Metrics

- `renderer`: Confirmed WebGL `UNMASKED_RENDERER_WEBGL` string.
- `readySec` / `firstFrameSec`: Time to `.explore-toggle:not([disabled])` and first rendered 3D frame (`hero:first-frame`).
- `MB_ready` / `MB_total`: Network bytes transferred by ready and by end of run.
- `idle`, `walk`, `bird`: Average FPS and worst single frame time (ms).
- `heapMB`: JS heap size (MB) after 30 s of Free Explore.
- `tier`, `preset`, `dpr`, `canvasPx`: Chosen runtime quality tier (`0`–`4`), active preset, effective DPR, and canvas backing dimensions.
