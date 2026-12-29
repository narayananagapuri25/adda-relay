"""Render the voice prompts in tools/speech.json with Indic Tiny TTS (offline).

Windows only: uses the ONNX Runtime that ships with Windows (C:\\Windows\\System32\\onnxruntime.dll)
through ctypes, plus NumPy. Run it from a scratch folder that holds the downloaded model files
(see README "Regenerating voices"):

    python -X utf8 path\\to\\tools\\render.py te      # also: hi, en

Each prompt becomes <lang>-<key>.voice: 12 kHz mono, 8-bit log-companded samples.
Existing .voice files are skipped, so delete a file (or use a new key) after changing its text.
"""
from pathlib import Path
import ctypes as c, json, math, sys, unicodedata
import numpy as np

ptr=c.c_void_p
api=c.POINTER(ptr)
ort=c.WinDLL(r'C:\Windows\System32\onnxruntime.dll')
ort.OrtGetApiBase.restype=api
v=c.WINFUNCTYPE(api,c.c_uint)(ort.OrtGetApiBase()[0])(17)
def call(idx,*args):
    rc=c.WINFUNCTYPE(ptr,*([ptr]*len(args)))(v[idx])(*args)
    if rc:
        error=c.WINFUNCTYPE(c.c_char_p,ptr)(v[2])(rc)
        free(93,rc)
        raise RuntimeError(error.decode())
def free(idx,handle):
    c.WINFUNCTYPE(None,ptr)(v[idx])(handle)
def create(idx,*args):
    out=ptr()
    call(idx,*args,c.byref(out))
    return out
env=create(3,3,b'adda')
call(6,env)
opt=create(10)
call(24,opt,2)
mem=create(69,1,0)
def load(name):
    content=Path(name+'.onnx').read_bytes()
    # These opset-18 graphs use no IR 10 features. Target the IR 9 reader in Windows ONNX Runtime.
    assert content.startswith(b'\x08\x0a\x12\x07pytorch')
    content=b'\x08\x09'+content[2:]
    return create(8,env,content,len(content),opt)
def names(keys):
    return (c.c_char_p*len(keys))(*(k.encode() for k in keys))
def run(sess,outputs,**kw):
    arr=[np.ascontiguousarray(t) for t in kw.values()]
    items=(ptr*len(arr))()
    out=(ptr*len(outputs))()
    result=[]
    try:
        for i,a in enumerate(arr):
            assert a.dtype in (np.int64,np.float32)
            items[i]=create(49,mem,a.ctypes.data,a.nbytes,(c.c_int64*a.ndim)(*a.shape),a.ndim,7 if a.dtype==np.int64 else 1)
        call(9,sess,None,names(kw),items,len(items),names(outputs),len(out),out)
        for p in out:
            info=create(65,p)
            shape=(c.c_int64*create(61,info).value)()
            call(62,info,shape,len(shape))
            free(99,info)
            data=c.cast(create(51,p),c.POINTER(c.c_float))
            result.append(np.ctypeslib.as_array(data,shape=(math.prod(shape),)).reshape(tuple(shape)).copy())
    finally:
        for p in [*items,*out]:
            if p: free(96,p)
    return result

def audio(mel):
    a,b=run(voc,['real','imag'],mel=mel)
    window=np.hanning(1025)[:-1]
    frames=np.fft.irfft((a[0]+1j*b[0]).T)*window
    out=np.zeros(768+256*len(frames))
    norm=np.zeros_like(out)
    for i,frame in enumerate(frames):
        j=i*256
        out[j:j+1024]+=frame
        norm[j:j+1024]+=window**2
    return out[512:-512]/norm[512:-512]

def prepare(lang):
    global cfg,enc,dec,lookup
    cfg=json.loads(Path(lang+'.json').read_text(encoding='utf-8-sig'))
    lookup={s[2:]:i for i,s in enumerate(cfg['vocab']['symbols']) if s.startswith('c:')}
    enc=load(lang+'-encoder')
    dec=load(lang+'-decoder')
def generate(text):
    speaker=cfg['voices']['female']
    ids=cfg['ids']
    tokens=[0]
    for ch in unicodedata.normalize('NFC',text):
        tokens.extend([lookup[ch],0])
    a,w,cond=run(enc,['mu_x','logw','cond'],tokens=np.array([tokens],np.int64),token_lengths=[len(tokens)],
        language=[ids['language']],speaker=[ids['speakers'][speaker]],style=[ids['styles']['read']])
    durations=np.ceil(np.exp(w.ravel()))*cfg['synthesis']['length_scale'][speaker]/.94
    ends=durations.cumsum()
    n=int(ends[-1])
    assert 12<n<1900,(n,text)
    size=n+n%2
    mask=(np.arange(size)<n).astype(np.float32)[None,None]
    mu=np.take(a,np.minimum(ends.searchsorted(np.arange(size),side='right'),len(tokens)-1),axis=2)*mask
    x=np.random.default_rng(3).normal(0,cfg['synthesis']['temperature'],mu.shape).astype('f')
    steps=cfg['synthesis']['n_timesteps']
    for i in range(steps):
        delta,=run(dec,['v'],x=x,mask=mask,mu=mu,t=np.array([i/steps],'f'),cond=cond)
        x+=delta/steps
    mean,sd=cfg['mel_stats']
    signal=audio(x[:,:,:n]*sd+mean)
    assert np.isfinite(signal).all() and np.std(signal)>.001
    # Band-limit before downsampling to 12 kHz, then compand voice samples to 8 bits.
    h=np.sinc(.46*np.arange(-20,21))*np.hamming(41)
    signal=np.convolve(signal,h/h.sum(),mode='same')[::2]
    signal=np.clip(signal*(.88/max(.12,np.abs(signal).max())),-1,1)
    return (128+np.round(127*np.sign(signal)*np.log1p(255*np.abs(signal))/np.log(256))).astype('uint8').tobytes()

if __name__=='__main__':
    lang=sys.argv[1]
    phrases=json.loads(Path(__file__).with_name('speech.json').read_text(encoding='utf-8-sig'))
    column=['te','hi','en'].index(lang)
    prepare(lang)
    unknown={ch for p in phrases.values() for ch in unicodedata.normalize('NFC',p[column]) if ch not in lookup}
    if unknown:
        sys.exit(f'{lang}: characters missing from the voice model: {sorted(unknown)}')
    voc=load('vocoder')
    for key,p in phrases.items():
        out=Path(f'{lang}-{key}.voice')
        if out.exists():continue
        data=generate(p[column])
        out.write_bytes(data)
        print(key,round(len(data)/12000,2),flush=True)
