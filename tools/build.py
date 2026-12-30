"""Build public/ from src/ and the voice clips.

    python -X utf8 tools/build.py                   # reuse the clips already in public/audio
    python -X utf8 tools/build.py --voices DIR      # import <lang>-<key>.voice files made by render.py

Writes public/index.html, public/sw.js and public/_headers (with CSP hashes for the inline
script and style), and stores each clip once as public/audio/<lang>-<key>-<hash>.voice.
"""
from pathlib import Path
import argparse, base64, hashlib, json, re

ROOT = Path(__file__).resolve().parent.parent
SRC, PUBLIC = ROOT / 'src', ROOT / 'public'
AUDIO = PUBLIC / 'audio'
LANGS = ('te', 'hi', 'en')
HEADERS = """/*
  Content-Security-Policy: default-src 'none'; script-src 'self' {script}; style-src {style}; img-src 'self' https://tile.openstreetmap.org; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: geolocation=(self), camera=(), microphone=(), payment=(), usb=()
  Cross-Origin-Opener-Policy: same-origin
/audio/*
  Cache-Control: public, max-age=31536000, immutable
/sw.js
  Cache-Control: no-cache
"""


def csp_hash(text):
    return "'sha256-" + base64.b64encode(hashlib.sha256(text.encode()).digest()).decode() + "'"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--voices', type=Path, help='folder with <lang>-<key>.voice files from render.py')
    args = parser.parse_args()
    keys = list(json.loads((ROOT / 'tools' / 'speech.json').read_text(encoding='utf-8')))
    AUDIO.mkdir(parents=True, exist_ok=True)
    existing = {}
    for file in AUDIO.glob('*.voice'):
        match = re.fullmatch(r'(te|hi|en)-(\w+)-([0-9a-f]{8})\.voice', file.name)
        if match:
            existing.setdefault(f'{match[1]}:{match[2]}', []).append(file)
    manifest = {}
    for key in keys:
        for lang in LANGS:
            name = f'{lang}:{key}'
            if args.voices:
                data = (args.voices / f'{lang}-{key}.voice').read_bytes()
                if len(data) < 4000:
                    raise SystemExit(f'{name}: clip is only {len(data)} bytes')
                out = AUDIO / f'{lang}-{key}-{hashlib.sha256(data).hexdigest()[:8]}.voice'
                if not out.exists():
                    out.write_bytes(data)
            else:
                found = existing.get(name, [])
                if len(found) != 1:
                    raise SystemExit(f'{name}: expected one clip in public/audio, found {len(found)}. Use --voices.')
                out = found[0]
            manifest[name] = '/audio/' + out.name
    keep = {Path(url).name for url in manifest.values()}
    removed = [file.unlink() or file.name for file in AUDIO.iterdir() if file.name not in keep]

    html = (SRC / 'index.html').read_text(encoding='utf-8')
    assert html.count('__AUDIO__') == 1 and html.count('__BUILD__') == 1
    html = html.replace('__AUDIO__', json.dumps(manifest, ensure_ascii=False, separators=(',', ':')))
    build = hashlib.sha256(html.encode()).hexdigest()[:10]
    html = html.replace('__BUILD__', build)
    (PUBLIC / 'index.html').write_text(html, encoding='utf-8', newline='\n')

    worker = (SRC / 'sw.js').read_text(encoding='utf-8')
    worker = worker.replace('__BUILD__', build).replace('__AUDIO__', json.dumps(sorted(manifest.values())))
    (PUBLIC / 'sw.js').write_text(worker, encoding='utf-8', newline='\n')

    scripts = re.findall(r'<script>(.*?)</script>', html, re.S)
    styles = re.findall(r'<style>(.*?)</style>', html, re.S)
    assert len(scripts) == 1 and len(styles) == 1
    headers = HEADERS.format(script=csp_hash(scripts[0]), style=csp_hash(styles[0]))
    (PUBLIC / '_headers').write_text(headers, encoding='utf-8', newline='\n')

    size = sum((AUDIO / name).stat().st_size for name in keep)
    print(f'build {build}: {len(manifest)} clips ({size / 1e6:.1f} MB), removed {len(removed)} old clips')


if __name__ == '__main__':
    main()
