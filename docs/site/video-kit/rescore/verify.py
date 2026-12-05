"""Transcribe narration/final MP4 and enforce coverage and ending checks."""
from difflib import SequenceMatcher
from pathlib import Path
import json
import os
import re
import sys
import mlx_whisper

kit = Path(__file__).resolve().parents[1]
series = kit / "series-production"
work = Path(os.environ.get("NEMO_VIDEO_WORK_DIR", "/tmp/nemo-instruction-video-work"))
model_root = Path.home() / ".cache/huggingface/hub/models--mlx-community--whisper-small.en-mlx/snapshots"
models = sorted(model_root.glob("*")) if model_root.exists() else []
if not models:
    raise SystemExit(f"Whisper model not found under {model_root}")

mode, *episodes = sys.argv[1:]
if mode not in {"--audio", "--video"} or not episodes:
    raise SystemExit("Usage: verify.py --audio|--video <episode-id> [episode-id ...]")
stories = json.loads((series / "story.json").read_text())

def words(text):
    raw = re.findall(r"[a-z0-9]+", text.lower().replace("’", "'"))
    # Whisper commonly hears these provider terms phonetically. Normalize
    # recognition variants; do not lower the absent-speech thresholds.
    out = []
    index = 0
    replacements = {"cash": "cache", "rights": "writes"}
    while index < len(raw):
        if raw[index:index + 2] in (["anti", "gravity"], ["cloud", "code"]):
            out.append("antigravity" if raw[index] == "anti" else "claude")
            if raw[index] == "cloud":
                out.append("code")
            index += 2
            continue
        out.append(replacements.get(raw[index], {"nimo": "nemo", "codecs": "codex", "clod": "claude"}.get(raw[index], raw[index])))
        index += 1
    return out

reports = {}
for episode in episodes:
    expected = stories.get(episode)
    if expected is None:
        raise SystemExit(f"Unknown episode: {episode}")
    source = work / (f"{episode}.wav" if mode == "--audio" else f"rescore/{episode}.mp4")
    result = mlx_whisper.transcribe(str(source), path_or_hf_repo=str(models[-1]), language="en", condition_on_previous_text=False)
    transcript = result.get("text", "")
    expected_words = words(expected)
    transcript_words = words(transcript)
    matched = set()
    for a, b, size in SequenceMatcher(None, expected_words, transcript_words, autojunk=False).get_matching_blocks():
        matched.update(range(a, a + size))
    coverage = len(matched) / max(1, len(expected_words))
    tail_start = max(0, len(expected_words) - max(1, round(len(expected_words) * 0.12)))
    tail = sum(index in matched for index in range(tail_start, len(expected_words))) / max(1, len(expected_words) - tail_start)
    segments = [{"start": part["start"], "end": part["end"], "text": part["text"]} for part in result.get("segments", [])]
    reports[episode] = {"coverage": coverage, "tail": tail, "expected": expected, "transcript": transcript, "segments": segments}
    print(f"{episode}: coverage={coverage:.3f} tail={tail:.3f} ({len(expected_words)} words)", flush=True)
    if mode == "--audio":
        qc_path = work / "qc-parts.json"
        qc = json.loads(qc_path.read_text()) if qc_path.exists() else {}
        qc[episode] = {"coverage": coverage, "tail": tail, "segments": segments}
        qc_path.write_text(json.dumps(qc, indent=2, ensure_ascii=False) + "\n")
    if coverage < 0.94 or tail < 0.85:
        print(f"QC FAIL {episode}: requires coverage >= 0.94 and tail >= 0.85", flush=True)
        sys.exit(1)

report_path = work / ("audio-qc.json" if mode == "--audio" else "video-qc.json")
report_path.write_text(json.dumps(reports, indent=2, ensure_ascii=False) + "\n")
