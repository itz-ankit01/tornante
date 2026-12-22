# Render sandbox frame times (quiet GPU)

Measured 2026-12-22 at about 00:20, after the owner paused another project that had been holding the GPU at 100%.

- **Machine:** Apple M4, 16 GB, Chrome (WebGPU and forced WebGL2), headless via Playwright.
- **Scene:** the rendering lane's sandbox with the placeholder forest (640 full-detail trees, 61,440 leaf cards, 2.23M triangles, about 253 draw calls, no level of detail) and the placeholder car.
- **Window:** 1280×800 CSS pixels; 240 frames per run, chase view, animated.
- **Command:** `node dev/render/capture.mjs --backend=<b> --tier=<t> --view=chase --animate=1 --width=1280 --height=800 --dpr=<d> --measure=240` with `npx vite --port 5174 --strictPort` running.
- **Caveat:** GPU utilisation was 5% before the runs, but our own build agents were still using the CPU (load average 27–47) and some GPU, so treat these as slightly pessimistic.

| Backend | Tier | Device pixel ratio | Frame time p50 / p95 (ms) | GPU time mean / p95 (ms) | Render scale | Frame rate |
|---|---|---|---|---|---|---|
| WebGPU | high | 2 (2560×1600 output) | 33.3 / 33.4 | 24.1 / 29.4 | 0.6 (floor) | 30 fps |
| WebGPU | medium | 2 | 16.7 / 16.8 | 14.4 / 15.6 | 0.6 | 60 fps |
| WebGPU | low | 2 | 16.7 / 16.8 | 11.3 / 12.2 | 1.0 | 60 fps |
| WebGL2 | high | 2 | 33.3 / 50.0 | 52.7 / 67.5 | 0.6 | 30 fps |
| WebGPU | high | 1 (1280×800 output) | 16.7 / 33.3 | 15.1 / 17.9 | 0.6 | mostly 60 fps |

## Reading
- Medium and low hold 60 fps. High misses it at Retina resolution and locks to 30 fps.
- High still costs about 15 ms of GPU time at a 768×480 internal resolution. The cost is therefore in geometry and extra passes (depth prepass, three shadow cascades, the shaft shadow pass), not in pixel count.
- The fix for high is fewer triangles per pass: simplified tree proxies in the shadow passes, level of detail (the real forest already has it), fewer cascades at distance, and updating the shaft shadow every second frame.
- WebGL2 is about twice as slow on the GPU as WebGPU on high.

The real forest (world lane) measured 9–11 ms per frame at 1600×900 with one shadow map, 156 draw calls and 2.95M triangles, on a contended GPU. The integrated game needs its own measurement in `docs/perf.md`.
