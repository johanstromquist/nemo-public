"""Transcribe narration/final MP4 and enforce coverage and ending checks."""
from difflib import SequenceMatcher
from pathlib import Path
import json
import os
import re
import sys
import textwrap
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

def normalize(raw, sources):
    # Whisper commonly hears these provider terms phonetically. Normalize
    # recognition variants; do not lower the absent-speech thresholds.
    out = []
    out_sources = []
    index = 0
    replacements = {"cash": "cache", "rights": "writes"}
    while index < len(raw):
        if raw[index:index + 2] in (["anti", "gravity"], ["cloud", "code"]):
            out.append("antigravity" if raw[index] == "anti" else "claude")
            out_sources.append(sources[index])
            if raw[index] == "cloud":
                out.append("code")
                out_sources.append(sources[index + 1])
            index += 2
            continue
        out.append(replacements.get(raw[index], {"nimo": "nemo", "codecs": "codex", "clod": "claude"}.get(raw[index], raw[index])))
        out_sources.append(sources[index])
        index += 1
    return out, out_sources

def raw_words(text):
    return re.findall(r"[a-z0-9]+", text.lower().replace("’", "'"))

def words(text):
    raw = raw_words(text)
    return normalize(raw, list(range(len(raw))))[0]

def aligned_words(entries):
    raw = []
    sources = []
    for index, entry in enumerate(entries):
        pieces = raw_words(entry.get("word", ""))
        raw.extend(pieces)
        sources.extend([index] * len(pieces))
    return normalize(raw, sources)

def sentence_cues(script, timed_words, expected_words, transcript_words, transcript_sources):
    word_map = {}
    for expected_index, transcript_index, size in SequenceMatcher(
        None, expected_words, transcript_words, autojunk=False
    ).get_matching_blocks():
        for offset in range(size):
            word_map[expected_index + offset] = transcript_sources[transcript_index + offset]
    sentences = [part.strip() for part in re.split(r"(?<=[.!?])\s+", script.strip()) if part.strip()]
    cues = []
    expected_offset = 0
    for sentence in sentences:
        count = len(words(sentence))
        matched = [word_map[index] for index in range(expected_offset, expected_offset + count) if index in word_map]
        if not matched:
            raise SystemExit(f"Whisper word alignment did not locate sentence: {sentence}")
        first = timed_words[min(matched)]
        last = timed_words[max(matched)]
        cues.append({"start": first["start"], "end": last["end"], "text": sentence})
        expected_offset += count
    return cues

def stamp(seconds):
    millis = round(1000 * seconds)
    return f"{millis // 3600000:02}:{millis // 60000 % 60:02}:{millis // 1000 % 60:02}.{millis % 1000:03}"

def write_aligned_vtt(episode, cues):
    target = work / "render" / f"{episode}.en.vtt"
    target.parent.mkdir(parents=True, exist_ok=True)
    lines = ["WEBVTT", ""]
    for cue in cues:
        lines += [f"{stamp(cue['start'])} --> {stamp(cue['end'])}", textwrap.fill(cue["text"], width=46), ""]
    target.write_text("\n".join(lines).rstrip() + "\n")

reports = {}
for episode in episodes:
    expected = stories.get(episode)
    if expected is None:
        raise SystemExit(f"Unknown episode: {episode}")
    source = work / (f"{episode}.wav" if mode == "--audio" else f"rescore/{episode}.mp4")
    result = mlx_whisper.transcribe(str(source), path_or_hf_repo=str(models[-1]), language="en",
                                    condition_on_previous_text=False, word_timestamps=True)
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
    timed_words = [word for part in result.get("segments", []) for word in part.get("words", [])
                   if word.get("word", "").strip() and "start" in word and "end" in word]
    if not timed_words:
        raise SystemExit(f"Whisper did not return word timestamps for {episode}")
    aligned_transcript, transcript_sources = aligned_words(timed_words)
    cues = sentence_cues(expected, timed_words, expected_words, aligned_transcript, transcript_sources)
    reports[episode] = {"coverage": coverage, "tail": tail, "expected": expected, "transcript": transcript,
                        "segments": segments, "sentenceCues": cues}
    print(f"{episode}: coverage={coverage:.3f} tail={tail:.3f} ({len(expected_words)} words)", flush=True)
    if mode == "--audio":
        qc_path = work / "qc-parts.json"
        qc = json.loads(qc_path.read_text()) if qc_path.exists() else {}
        qc[episode] = {"coverage": coverage, "tail": tail, "segments": segments, "sentenceCues": cues}
        qc_path.write_text(json.dumps(qc, indent=2, ensure_ascii=False) + "\n")
    else:
        write_aligned_vtt(episode, cues)
    if coverage < 0.94 or tail < 0.85:
        print(f"QC FAIL {episode}: requires coverage >= 0.94 and tail >= 0.85", flush=True)
        sys.exit(1)

report_path = work / ("audio-qc.json" if mode == "--audio" else "video-qc.json")
report_path.write_text(json.dumps(reports, indent=2, ensure_ascii=False) + "\n")
