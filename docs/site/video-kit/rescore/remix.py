from pathlib import Path
import os
import subprocess as sp
import numpy as np
from scipy.signal import correlate
import sys

kit=Path(__file__).resolve().parents[1]
work=Path(os.environ.get('NEMO_VIDEO_WORK_DIR','/tmp/nemo-instruction-video-work'))
media=work/'render'
rate=48000

def decode(path):
    data=sp.check_output(['ffmpeg','-v','error','-i',str(path),'-map','0:a:0','-ar',str(rate),'-ac','2','-f','f32le','-'])
    return np.frombuffer(data,dtype='<f4').reshape(-1,2).copy()

def frames(seconds): return round(rate*seconds)
def duration(path):
    return float(sp.check_output(['ffprobe','-v','error','-select_streams','v:0','-show_entries','stream=duration','-of','csv=p=0',str(path)]))

def pad_filter(x, fin=0, fout=0):
    x=x.copy()
    if fin:
        n=frames(fin); x[:n]*=np.linspace(0,1,n)[:,None]
    if fout:
        n=frames(fout); x[-n:]*=np.linspace(1,0,n)[:,None]
    return x

def loop(x, at, n):
    return x[(np.arange(n)+frames(at))%len(x)]

def match(y,x,at,guard=.085):
    offset=frames(guard)
    xa=x[offset:-offset]
    segment=y[at:at+len(x)]
    correlation=sum(correlate(segment[:,i],xa[:,i],mode='valid',method='fft') for i in range(2))
    peak=int(np.argmax(correlation))
    section=segment[peak:peak+len(xa)]
    scale=float(np.sum(section*xa)/np.sum(xa*xa))
    certainty=float(np.sum(section*xa)/np.sqrt(np.sum(xa*xa)*np.sum(section*section)))
    return peak-offset,scale,certainty

old=decode(kit/'nemo-score.wav')
new=decode(kit/'nemo-score-continuous.wav')
intro_effect=decode(kit/'nemo-intro-swooshes.wav')
outro_effect=decode(kit/'nemo-outro-swooshes.wav')
outdir=work/'rescore'
outdir.mkdir(parents=True,exist_ok=True)
for path in sorted(media.glob('*.mp4')):
    if len(sys.argv)>1 and path.stem not in sys.argv[1:]: continue
    y=decode(path)
    end=frames(duration(path))
    # Body music starts at 2.5 seconds and the four-second outro follows it.
    body_start=frames(2.5)
    outro_start=round((duration(path)-4)*1000)*48
    body_n=outro_start-body_start
    intro=pad_filter(1.15*old[:len(intro_effect)]+intro_effect,fout=.36)
    outro=pad_filter(1.15*loop(old,8,len(outro_effect))+outro_effect,fout=.36)
    body=pad_filter(loop(old,0,body_n),fin=.22,fout=.36)
    pairs=[
        (0,intro,pad_filter(1.15*new[:len(intro_effect)]+intro_effect,fout=.36)),
        (body_start,body,pad_filter(loop(new,0,body_n),fin=.22,fout=.36)),
        (outro_start,outro,pad_filter(1.15*loop(new,8,len(outro_effect))+outro_effect,fout=.36)),
    ]
    voice_dir=kit/'episode-01-production/ash'
    if path.stem == 'setup' and all((voice_dir/f'{name}.wav').exists() for name in ('opening','root','models','review','closing')):
        # The setup export was mono and used a different mix. Rebuild from its saved Ash takes.
        timings=[2.700,18.833,34.267,53.300,67.533]
        clips=['opening','root','models','review','closing']
        voice=np.zeros((end,2),dtype=np.float32)
        for stamp,name in zip(timings,clips):
            clip=decode(voice_dir/f'{name}.wav') * np.sqrt(2)
            offset=frames(stamp)
            voice[offset:offset+len(clip)]+=clip
        raw=outdir/'setup-voice.f32le'
        mastered=outdir/'setup-master.f32le'
        voice.astype('<f4').tofile(raw)
        sp.run(['ffmpeg','-nostdin','-v','error','-y','-f','f32le','-ar',str(rate),'-ac','2','-i',str(raw),
            '-af','loudnorm=I=-18:TP=-1.5:LRA=11','-ar',str(rate),'-f','f32le',str(mastered)],check=True,timeout=60)
        out=np.fromfile(mastered,dtype='<f4').reshape(-1,2)[:end]
        out[:len(intro_effect)]+=.80*pad_filter(intro_effect,fout=.36)
        n=min(len(outro_effect),end-outro_start)
        out[outro_start:outro_start+n]+=.80*pad_filter(outro_effect,fout=.36)[:n]
    else:
        delta=np.zeros_like(y)
        for i,(start,original,_) in enumerate(pairs):
            lag,scale,certainty=match(y,original,start)
            print(path.stem,round(start/rate,3),lag,round(scale,4),round(certainty,4),flush=True)
            assert abs(lag-239)<=1 and certainty>(.35 if i==1 else .98), (path.stem,i)
            # Original FFmpeg limiter adds 239 samples of latency and 1/0.95 gain.
            score=[pad_filter(1.15*old[:len(intro_effect)],fout=.36),
                   body,pad_filter(1.15*loop(old,8,len(outro_effect)),fout=.36)][i]
            gain=(.62 if i==1 else .80)/.95
            first=start+239
            stop=min(len(y),first+len(score))
            delta[first:stop]-=gain*score[:stop-first]
        out=(y+delta)[:end]
    # Run the new bed at one continuous phase through the opening, demo and outro.
    x=np.arange(len(out))
    gain=np.interp(x,[0,frames(.15),frames(2.15),frames(2.80),
        outro_start-frames(.28),outro_start+frames(.25),end-frames(.40),end],
        [0,.80*1.15/.95,.80*1.15/.95,.62/.95,.62/.95,.80*1.15/.95,.80*1.15/.95,0])
    out+=gain[:,None]*loop(new,0,len(out))
    peak=float(np.max(np.abs(out)))
    print(path.stem,'new peak',round(peak,3),flush=True)
    if peak>.98:
        out*=.98/peak
    sp.run(['ffmpeg','-v','error','-y','-i',str(path),'-f','f32le','-ar',str(rate),'-ac','2','-i','-',
        '-map','0:v:0','-map','1:a:0','-map','0:s?','-c','copy','-c:a','aac','-b:a','144k',
        '-movflags','+faststart',str(outdir/path.name)],input=out.astype('<f4').tobytes(),check=True)
