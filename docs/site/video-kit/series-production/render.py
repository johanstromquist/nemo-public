from pathlib import Path
import os
import json
from math import hypot
import re
import subprocess
import sys
import textwrap
from PIL import Image, ImageDraw, ImageFont

root=Path(__file__).resolve().parent
repo=root.parents[3]
output=Path(os.environ.get("NEMO_VIDEO_WORK_DIR","/tmp/nemo-instruction-video-work"))/"render"
kit=root.parent
output.mkdir(parents=True,exist_ok=True)
work=Path(os.environ.get("NEMO_VIDEO_WORK_DIR","/tmp/nemo-instruction-video-work"))
data=json.loads((root/"episodes.json").read_text())
timings_path=work/"timings.json"
timings=json.loads((timings_path if timings_path.exists() else root/"timings.json").read_text())
qc_path=work/"qc-parts.json"
if not qc_path.exists():
    raise SystemExit(f"Run rescore/verify.py --audio first; missing {qc_path}")
qc=json.loads(qc_path.read_text())
face="/System/Library/Fonts/Supplemental/Arial Bold.ttf"
regular="/System/Library/Fonts/Supplemental/Arial.ttf"
mint=(153,251,213)
white=(239,248,245)
muted=(174,207,200)
size=(960,540)
W,H=size
background=Image.new("RGB",(240,135))
background.putdata([tuple(int(base+gain*max(0,1-hypot((x-178)/130,(y-63)/99)))
                          for base,gain in zip((10,20,25),(8,36,33))) for y in range(135) for x in range(240)])
background=background.resize(size,Image.Resampling.BICUBIC).convert("RGBA")
large=ImageFont.truetype(face,51)
medium=ImageFont.truetype(face,24)
small=ImageFont.truetype(face,16)
plain=ImageFont.truetype(regular,23)
intro=kit/"nemo-intro-animated.mp4"
outro=kit/"nemo-outro-animated.mp4"
intro_time=2.5
outro_time=4.0
def run(*args):
    subprocess.run(["ffmpeg","-v","error","-y",*map(str,args)],check=True)
def duration(file):
    return float(subprocess.check_output(["ffprobe","-v","error","-show_entries","format=duration",
                                          "-of","csv=p=0",str(file)],text=True))
def ease(t):
    return 1-(1-max(0,min(1,t)))**3
def stamp(seconds):
    millis=round(1000*seconds)
    return f"{millis//3600000:02}:{millis//60000%60:02}:{millis//1000%60:02}.{millis%1000:03}"
def wrap_pixels(text, font, max_width):
    lines=[]
    line=""
    for word in text.split():
        trial=f"{line} {word}".strip()
        if line and font.getlength(trial)>max_width:
            lines.append(line)
            line=word
        else:
            line=trial
    if line:
        lines.append(line)
    return lines

def animated_panel(file, seconds, episode, ending):
    renderer=subprocess.Popen(["ffmpeg","-v","error","-y","-f","rawvideo","-pix_fmt","rgb24","-s","960x540",
        "-r","15","-i","-","-vf","scale=1280:720,fps=30,format=yuv420p","-c:v","libx264",
        "-crf","23","-preset","fast","-video_track_timescale","90000",str(file)],stdin=subprocess.PIPE)
    assert renderer.stdin
    for frame_index in range(round(seconds*15)):
        t=frame_index/15
        layer=Image.new("RGBA",size)
        draw=ImageDraw.Draw(layer)
        for radius in (135,185,235,285):
            sweep=radius+t*19
            draw.arc((755-radius,270-radius,755+radius,270+radius),sweep,sweep+225,fill=(*mint,45),width=2)
        fade=round(255*ease(t/0.55))
        draw.text((58,82),"TAKEAWAY" if ending else "NEMO VIDEO GUIDE",font=small,fill=(*mint,fade))
        draw.line((58,120,58+80*ease(t/0.62),120),fill=mint,width=2)
        wrapped=wrap_pixels(episode["title"],large,450)
        for i,line in enumerate(wrapped):
            draw.text((55,156+i*62),line,font=large,fill=(*white,fade))
        if ending:
            for i,line in enumerate(wrap_pixels(episode["summary"],plain,445)):
                draw.text((58,371+i*30),line,font=plain,fill=(*muted,fade))
        for i,step in enumerate(episode["steps"]):
            progress=ease((t-0.18-i*0.16)/0.67)
            x=round(526+42*(1-progress));y=130+i*98
            draw.rounded_rectangle((x,y,x+372,y+76),radius=14,
                    fill=(16,36,42,round(244*progress)),outline=(*mint,round(112*progress)),width=2)
            if ending:
                draw.line((x+15,y+39,x+21,y+44,x+33,y+31),fill=(*mint,round(255*progress)),width=3,joint="curve")
            else:
                draw.text((x+24,y+39),str(i+1),font=small,anchor="mm",fill=(*mint,round(255*progress)))
            for l,line in enumerate(wrap_pixels(step,medium,310)):
                draw.text((x+47,y+12+l*26),line,font=medium,fill=(*white,round(255*progress)))
        renderer.stdin.write(Image.alpha_composite(background,layer).convert("RGB").tobytes())
    renderer.stdin.close()
    if renderer.wait():
        raise SystemExit("Animated panel render failed")

for stem,episode in data.items():
    if len(sys.argv)>1 and stem not in sys.argv[1:]:
        continue
    narration=work/f"{stem}.wav"
    report=qc[stem]
    assert report["coverage"]>=.94 and report["tail"]>=.85, stem
    voice_time=duration(narration)
    opening=4.2
    closing=3.4
    body=max(12,voice_time+0.65)
    screen=body-opening-closing
    opening_mp4=work/f"{stem}-opening.mp4"
    closing_mp4=work/f"{stem}-closing.mp4"
    animated_panel(opening_mp4,opening,episode,False)
    animated_panel(closing_mp4,closing,episode,True)
    capture=work/f"{stem}.webm"
    start=max(0.1,timings[stem]["start"]-0.25)
    end=min(duration(capture)-0.07,timings[stem]["end"]-0.25)
    factor=min(1.38,screen/(end-start))
    overlay=Image.new("RGBA",(1280,720))
    draw=ImageDraw.Draw(overlay)
    draw.text((19,10),"NEMO  /  "+episode["title"].upper(),font=small,fill=mint)
    draw.text((1260,10),"SIMULATED PROVIDER",font=small,fill=muted,anchor="ra")
    overlay_path=work/f"{stem}-label.png"
    overlay.save(overlay_path)
    screen_mp4=work/f"{stem}-screen.mp4"
    run("-i",capture,"-i",overlay_path,"-filter_complex",
        f"[0:v]trim=start={start}:end={end},setpts={factor:.6f}*(PTS-STARTPTS),scale=1094:684,"
        f"pad=1280:720:93:33:color=0x0c1518,fps=30,tpad=stop_mode=clone:stop_duration={screen},"
        f"trim=duration={screen}[base];[base][1:v]overlay=format=auto,format=yuv420p[video]",
        "-map","[video]","-an","-c:v","libx264","-crf","22","-preset","fast","-video_track_timescale","90000",screen_mp4)
    for name,file in [("intro",intro),("outro",outro)]:
        target=work/f"{name}-720.mp4"
        if not target.exists():
            run("-i",file,"-map","0:v","-vf","scale=1280:720","-an","-c:v","libx264","-crf","23","-preset","fast","-video_track_timescale","90000",target)
    files=[work/"intro-720.mp4",opening_mp4,screen_mp4,closing_mp4,work/"outro-720.mp4"]
    concat=work/f"{stem}-concat.txt"
    concat.write_text("".join(f"file '{file.name}'\n" for file in files))
    picture=work/f"{stem}-picture.mp4"
    run("-f","concat","-safe","0","-i",concat,"-c","copy",picture)
    postroll=sum(duration(file) for file in files[:-1])
    total=postroll+outro_time
    delay=intro_time+0.20
    lines=["WEBVTT",""]
    for segment in report["segments"]:
        text=segment["text"].strip()
        text=re.sub(r"\bnemo\b","Nemo",text,flags=re.IGNORECASE)
        text=re.sub(r"\bnimo\b","Nemo",text,flags=re.IGNORECASE)
        text=re.sub(r"\bnima\b","Nemo",text,flags=re.IGNORECASE)
        text=re.sub(r"\bcloud code\b|\bclod code\b","Claude Code",text,flags=re.IGNORECASE)
        text=re.sub(r"\bcodecs\b","Codex",text,flags=re.IGNORECASE)
        text=re.sub(r"\banti[- ]gravity\b","Antigravity",text,flags=re.IGNORECASE)
        text=re.sub(r"\bcash reads\b","cache reads",text,flags=re.IGNORECASE)
        text=re.sub(r"\bcash rights\b","cache writes",text,flags=re.IGNORECASE)
        text=re.sub(r"\bfull access\b","Full access",text,flags=re.IGNORECASE)
        text=re.sub(r"\bread only\b","Read-only",text,flags=re.IGNORECASE)
        text=re.sub(r"\btool tip\b","tooltip",text,flags=re.IGNORECASE)
        text=re.sub(r"\beffort selector\b","Effort selector",text,flags=re.IGNORECASE)
        text=re.sub(r"\boverview\b","Overview",text,flags=re.IGNORECASE)
        text=re.sub(r"\bbrowse\b","Browse",text,flags=re.IGNORECASE)
        text=re.sub(r"\busage tab\b","Usage tab",text,flags=re.IGNORECASE)
        text=re.sub(r"\bteam lead\b","Team lead",text,flags=re.IGNORECASE)
        text=re.sub(r"\bdefault worker\b","Default Worker",text,flags=re.IGNORECASE)
        text=re.sub(r"\bNemo control\b","Nemo Control",text,flags=re.IGNORECASE)
        text=re.sub(r"\bCodex need sign-in\b","Codex needs sign-in",text,flags=re.IGNORECASE)
        text=re.sub(r"\bno usage reported\b","No usage reported",text,flags=re.IGNORECASE)
        text=re.sub(r"project route","project root",text,flags=re.IGNORECASE)
        text=re.sub(r"Nemo[, ]+control","Nemo Control",text,flags=re.IGNORECASE)
        text=text.replace("Artifacts","Artefacts").replace("artifact","artefact").replace("harnesses native", "harness’s native")
        lines += [f"{stamp(delay+segment['start'])} --> {stamp(delay+segment['end'])}",textwrap.fill(text,width=46),""]
    vtt=output/f"{stem}.en.vtt"
    vtt.write_text("\n".join(lines)+"\n")
    mix=(f"[1:a]loudnorm=I=-18:TP=-1.5:LRA=11,aresample=48000,adelay={round(delay*1000)}:all=1[voice];"
         f"[2:a]volume=0.62,atrim=duration={body},afade=t=in:d=0.22,afade=t=out:st={body-0.36}:d=0.36,adelay=2500:all=1[bed];"
         f"[3:a]volume=0.80[intro];[4:a]volume=0.80,adelay={round(postroll*1000)}:all=1[outro];"
         "[voice][bed][intro][outro]amix=inputs=4:normalize=0,alimiter=limit=0.95[audio]")
    run("-i",picture,"-i",narration,"-stream_loop","-1","-i",kit/"nemo-score.wav","-i",intro,"-i",outro,
        "-filter_complex",mix,"-map","0:v","-map","[audio]","-c:v","copy","-c:a","aac","-b:a","112k",
        "-t",f"{total:.3f}","-movflags","+faststart",output/f"{stem}.mp4")
    print(f"{stem}: {total:.1f} s",flush=True)
