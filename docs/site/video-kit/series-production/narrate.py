"""Synthesize cached episode narration with the Nemo Chatterbox voice contract."""
from hashlib import sha256
from pathlib import Path
import json
import os
import re
import urllib.request
import wave

root = Path(__file__).resolve().parent
work = Path(os.environ.get("NEMO_VIDEO_WORK_DIR", "/tmp/nemo-instruction-video-work"))
parts = work / ".parts"
parts.mkdir(parents=True, exist_ok=True)
stories = json.loads((root / "story.json").read_text())
endpoint = os.environ.get("NEMO_TTS_ENDPOINT", "http://127.0.0.1:15556/synthesize")
# The unapproved Samantha voice is prohibited; use only the approved male clone.
voice = "italy-narrator"


def split_script(text, limit=180, max_sentences=2):
    sentences = re.split(r"(?<=[.!?])\s+", text.strip())
    chunks = []
    current = []
    for sentence in sentences:
        if len(sentence) > limit:
            if current:
                chunks.append(" ".join(current))
                current = []
            words = sentence.split()
            part = ""
            for word in words:
                candidate = f"{part} {word}".strip()
                if part and len(candidate) > limit:
                    chunks.append(part)
                    part = word
                else:
                    part = candidate
            if part:
                chunks.append(part)
            continue
        candidate = " ".join([*current, sentence])
        if current and (len(candidate) > limit or len(current) >= max_sentences):
            chunks.append(" ".join(current))
            current = [sentence]
        else:
            current.append(sentence)
    if current:
        chunks.append(" ".join(current))
    return chunks


def synthesize(text, output):
    if output.exists():
        return
    print(f"Synthesizing {output.name} ({len(text)} characters)", flush=True)
    request = urllib.request.Request(
        endpoint,
        data=json.dumps({"text": text, "voice": voice, "exaggeration": 0.35, "cfg_weight": 0.5}).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=180) as response:
        payload = response.read()
    if not payload.startswith(b"RIFF"):
        raise RuntimeError(f"Chatterbox returned a non-WAV response for {output.name}")
    output.write_bytes(payload)


def join_wavs(files, output):
    params = None
    frames = []
    for file in files:
        with wave.open(str(file), "rb") as source:
            current = source.getparams()
            if params is None:
                params = current
            elif (current.nchannels, current.sampwidth, current.framerate, current.comptype) != (params.nchannels, params.sampwidth, params.framerate, params.comptype):
                raise RuntimeError(f"Inconsistent narration WAV format in {file}")
            frames.append(source.readframes(source.getnframes()))
    with wave.open(str(output), "wb") as target:
        target.setparams(params)
        target.writeframes(b"".join(frames))


selected = set(os.sys.argv[1:])
for episode, script in stories.items():
    if selected and episode not in selected:
        continue
    audio_parts = []
    for index, text in enumerate(split_script(script), 1):
        digest = sha256(text.encode()).hexdigest()[:12]
        audio = parts / f"{episode}-{index:02}-{digest}.wav"
        synthesize(text, audio)
        audio_parts.append(audio)
    output = work / f"{episode}.wav"
    join_wavs(audio_parts, output)
    print(f"{episode}: {len(audio_parts)} part(s), {output}", flush=True)
