---
name: nemo-instruction-videos
description: Record, narrate, render, rescore, and verify Nemo's project-site walkthrough videos using the tracked Nemo video kit.
---

# Nemo instruction videos

Use the tracked kit to make the episode videos and their English captions and JPG posters. Keep only source scripts, manifests, and reusable score/title assets in Git; keep captures, narration WAVs, renders, logs, and QC intermediates in a temporary working directory.

## Tracked kit

The production kit is in `docs/site/video-kit/`:

- `series-production/record.mjs` and `fixture.mjs` record reproducible dashboard scenes with a simulated runtime.
- `series-production/story.json`, `episodes.json`, and `timings.json` define narration, scenes, titles, and capture timings.
- `series-production/narrate.py` generates voice clips from `story.json` through Chatterbox after an approved voice is configured.
- `series-production/render.py` edits capture video, creates title panels and captions, and mixes narration with the original score and intro/outro.
- `rescore/remix.py` replaces the looped bed with the continuous score. `rescore/verify.py` checks narration against its script and checks the final mix. `rescore/check-playback.mjs` checks browser playback and captions.
- `nemo-score-continuous.wav` is the continuous 12-second Nemo score. The kit also contains the earlier `nemo-score.wav`, animated intro/outro, and timed sound effects needed by the render and rescore scripts.

Do not commit generated `.webm`, narration `.wav`, rendered intermediate videos, subtitle timing dumps, or temporary QC output. Final outputs are `docs/site/videos/<episode>.mp4`, `<episode>.jpg`, and `<episode>.en.vtt`.

## Requirements and Chatterbox

Use Node.js 22.23.5, Python 3.11 with Pillow, NumPy, SciPy, `mlx-whisper`, and `mlx-whisper`'s `mlx-community/whisper-small.en-mlx` model, Playwright, and FFmpeg. Chatterbox runs on mini-ai at `http://127.0.0.1:15556/synthesize`. Use the approved male Chatterbox clone `italy-narrator`, based on `italy-narrator.wav`. The Samantha voice is never allowed for Nemo videos. Never use a macOS voice or Spark. When the local tunnel is not already available, establish the approved tunnel:

```sh
ssh -f -N -o ExitOnForwardFailure=yes -L 15556:127.0.0.1:5556 mini-ai
curl --fail http://127.0.0.1:15556/health
curl --fail http://127.0.0.1:15556/voices
```

Stop if the endpoint check fails. Confirm `italy-narrator` appears in `/voices` before synthesis. Synthesis uses `exaggeration=0.35` and `cfg_weight=0.5`; `narrate.py` is fixed to `italy-narrator`. Do not change the voice until Johan approves it.

## Record and render

Run commands from the repository root with Node 22.23.5. Install Playwright into a temporary location once per machine if it is not already available. Set `PLAYWRIGHT_MODULE` to its absolute ESM entrypoint; `NODE_PATH` is not used by Node's ESM resolver. Set `CHROME_PATH` only when you need a specific installed browser. Without it, the kit checks standard Chrome locations and then uses Playwright's bundled Chromium.

```sh
npm install --prefix /tmp/nemo-video-deps playwright
export PLAYWRIGHT_MODULE=/tmp/nemo-video-deps/node_modules/playwright/index.mjs
# Optional: export CHROME_PATH=/absolute/path/to/Chrome
python3.11 -m venv /tmp/nemo-video-python
/tmp/nemo-video-python/bin/pip install pillow numpy scipy mlx-whisper
export NEMO_VIDEO_PYTHON=/tmp/nemo-video-python/bin/python
export NEMO_VIDEO_WORK_DIR=/tmp/nemo-instruction-video-work
```

`fixture.mjs` is support code imported by `record.mjs`; it starts a disposable simulated Nemo app/runtime in `NEMO_VIDEO_WORK_DIR`, seeds demonstration data, and is closed by the recorder. Do not start it separately. The recorder accepts scene IDs as filters. For one episode or every configured scene:

```sh
node docs/site/video-kit/series-production/record.mjs usage
node docs/site/video-kit/series-production/record.mjs
```

When using the shared Chatterbox service on mini-ai, split narration into short takes of one or two sentences and send one synthesis request at a time; do not run two narration jobs concurrently. Successful takes are cached by text. If a request resets, stop, wait 60 seconds, confirm the service is healthy, and retry only the failed take once. Never substitute another voice or service.

Generate narration for one episode or all scene IDs, then run audio QC before rendering:

```sh
$NEMO_VIDEO_PYTHON docs/site/video-kit/series-production/narrate.py usage
$NEMO_VIDEO_PYTHON docs/site/video-kit/rescore/verify.py --audio usage
```

Render and rescore one episode or all rendered episode IDs:

```sh
$NEMO_VIDEO_PYTHON docs/site/video-kit/series-production/render.py usage
$NEMO_VIDEO_PYTHON docs/site/video-kit/rescore/remix.py usage
$NEMO_VIDEO_PYTHON docs/site/video-kit/rescore/verify.py --video usage
```

For all episodes configured in the manifests, run the no-ID command for each stage. For this four-episode refresh, the exact filtered commands are:

```sh
node docs/site/video-kit/series-production/record.mjs setup workspace models usage
$NEMO_VIDEO_PYTHON docs/site/video-kit/series-production/narrate.py setup workspace models usage
$NEMO_VIDEO_PYTHON docs/site/video-kit/rescore/verify.py --audio setup workspace models usage
$NEMO_VIDEO_PYTHON docs/site/video-kit/series-production/render.py setup workspace models usage
$NEMO_VIDEO_PYTHON docs/site/video-kit/rescore/remix.py setup workspace models usage
$NEMO_VIDEO_PYTHON docs/site/video-kit/rescore/verify.py --video setup workspace models usage
```

`record.mjs`, `narrate.py`, `render.py`, `remix.py`, and `verify.py` accept optional episode IDs. The no-ID recorder follows its scene blocks; narration and render follow `story.json` and `episodes.json`.

Copy only verified outputs to the published video directory. Make the JPG poster from a clear dashboard frame after the title panel and before the outro, and keep the VTT next to its MP4:

```sh
cp "$NEMO_VIDEO_WORK_DIR/rescore/usage.mp4" docs/site/videos/usage.mp4
cp "$NEMO_VIDEO_WORK_DIR/render/usage.en.vtt" docs/site/videos/usage.en.vtt
ffmpeg -hide_banner -loglevel error -ss 10 -i docs/site/videos/usage.mp4 -frames:v 1 -q:v 2 docs/site/videos/usage.jpg
```

Update the IDs above when rendering another episode. Keep the requested output names equal to the episode ID.

## Output and quality checks

Use 1280×720, 30 fps H.264 video and AAC 48 kHz stereo audio. Target approximately −18.1 LUFS integrated loudness; keep the narration clear over the lower score bed and let the score rise at the outro. Include the same 2.5-second animated intro, four-second animated outro, and continuous score `nemo-score-continuous.wav`. Publish English VTT captions and the JPG poster with each MP4.

Before replacing a clip, compare it with an unchanged reference such as `docs/site/videos/install.mp4`:

1. Use `ffprobe` to check dimensions, frame rate, codecs, sample rate, and channels. Use FFmpeg `ebur128` for integrated loudness, loudness range, and true peak. Compare voice level and score balance; do not lower or gate speech to meet a target.
2. Run `rescore/verify.py` against the generated narration and final video. It transcribes the result with Whisper and requires at least 0.94 word coverage and 0.85 coverage in the final 12% of the script. Fix and rerun any clip that misses either threshold.
3. Generate final VTT cues from Whisper word alignment on the finished MP4 with `rescore/verify.py --video`. Each sentence cue starts at its first aligned spoken word and ends at its last aligned word. Do not place cues on a fixed or evenly spaced grid. Compare each VTT cue with the reported sentence alignment, and check that all spoken words are captioned. Check the first, middle, and final video frames against the unchanged reference for dimensions, title treatment, legibility, and a clean ending.
4. Serve the built `docs/` site locally and run `node docs/site/video-kit/rescore/check-playback.mjs http://127.0.0.1:<port>/index.html`. Verify that playback and English captions load. Do not publish a clip that fails a check.

For a multi-clip update, produce and compare one clip first. Report its measured audio and visual comparison before rendering the remaining clips.
