# Adda Relay

**Free daily work near you.** Adda Relay connects daily-wage workers who wait at a
morning labour point (an *adda* or *naka*) with people who need workers for a day.
It is built for people who cannot read: every screen has pictures and a spoken
prompt in **Telugu, Hindi and English**, and every choice is one big button.

* No sign-up, no app store, no fees, no ads, no commission.
* Works in any phone browser and on a computer. Can be added to the home screen.
* Free for everyone to use, copy and run (MIT licence).

## How it works

**Employer (needs workers)** — pick the work picture → how many people → daily pay per
person → today or tomorrow → tap the pin at the work place → type a phone number →
check and send. Pick a suggested rate or tap the pencil **Enter amount** to enter
₹1–₹99,999 in whole rupees. On the review screen, **Edit pay** changes the rate and
recalculates the total before sending. **My posted work** shows how many workers have
accepted. Tap **Refresh** for an update, or **Enough people** to close early.

**Worker (wants work)** — pick the work picture (or all work) → tap the pin. The app
shows work within 10 km, nearest first, today before tomorrow. Each card can be read
aloud. **Call** contacts the employer but does not reserve work. Agree on pay, hours
and the location first. Tap **Accept work** and then **Yes, I'll come** to take one
place. **My accepted work** on this browser keeps the work, pay, day and map.

**Pay** — the employer pays the worker directly. After receiving the wage, the
worker taps **I got paid** on that job. Tap **Undo** to correct a mistake. This
checkmark stays in the worker's browser until the work day ends (India time).
It does not transfer money, verify payment or send anything to the employer.

For a two-person job, the first acceptance leaves one place for other workers.
The last acceptance closes the job and clears the employer's number in the same
D1 transaction. New searches exclude it immediately. Open job cards refresh every
15 seconds while visible and when the worker returns. A stale card cannot book a
filled job. Each browser saves a random key per job to make retries safe. This
does not verify a person's identity across devices or confirm that a call connected.

Work types: painting, cleaning, moving things, building helper.

## Installing and returning

Open the site and choose **Install app** or **Add to Home Screen** in your browser.
On each fresh start, choose **I want work** or **I need workers**. One installation
can do both. There is no account, and an employer's phone number is not a login.

The app remembers the language, employer phone number, private keys to manage posts,
and accepted work on this browser or installation. Anyone sharing it can access
those records. There is no sync or recovery on another phone, in another browser
profile, or after clearing site data. Some home-screen installations, including
those on iPhone, use separate storage. Use the same installation for ongoing work.

## Safety and privacy

* The app never asks for or handles money. Every work card says *never pay anyone to
  get work*, and the About section gives the emergency number 112.
* Workers' locations are used only to search and are never stored.
* An employer's number is shown only to a worker who taps **Call**, and is erased when
  the last place is taken or the employer taps **Enough people**. The server keeps a
  hash of each reservation key, not a worker's number. Jobs expire at the end of the
  work day (India time). The next POST clears expired posts, reservations and counters.
* Anyone can report fake work; posts reported by 3 different people are hidden.
* Abuse limits per network per day: 5 posts, 40 calls, 20 acceptance attempts, 10 reports; at most 3 open posts
  per phone number. Limits use a one-way daily hash of the network address, deleted the
  next day.
* Strict Content-Security-Policy, no third-party scripts, fonts, trackers or cookies.

## Run it for free on Cloudflare

Everything fits the Cloudflare free plan: Pages serves the site, Pages Functions run
the small API in [`src/api.js`](src/api.js), and D1 stores the day's posts.

1. Fork or push this repository to GitHub.
2. Cloudflare dashboard → **Storage & databases → D1** → *Create* a database named
   `adda-relay`. (Tables are created automatically on first use.)
3. **Workers & Pages → Create → Pages → Connect to Git** and pick the repository.
   * Framework preset: **None**. Build command: *leave empty*. Build output directory:
     **`public`**.
4. Open the new project → **Settings → Bindings → Add → D1 database**:
   variable name **`DB`**, database **`adda-relay`**.
5. Optional **Settings → Variables and secrets**:
   * `HELP_PHONE` — a 10-digit Indian mobile number for the *Call a helper* button.
   * `SALT` (secret) — any long random text, used for the daily abuse-limit hash.
6. **Deployments → Retry deployment** so the binding takes effect. The site is live at
   `https://<project>.pages.dev`. Every push to `main` redeploys automatically.

`GET /api/config` answers without a database; the other API calls return
`{"error":"setup"}` until the `DB` binding exists.

## Develop locally

Needs Node.js 22.13+ (uses the built-in `node:sqlite`) and Python 3.10+. No packages to
install.

```sh
python -X utf8 tools/build.py   # src/ → public/index.html, public/sw.js, public/_headers
npm run dev                     # http://localhost:8788 with an SQLite stand-in for D1
npm test                        # API tests
```

`npm run dev -- --memory` keeps the database in memory; set `HELP_PHONE` in the
environment to try the help call button.

Edit the page in [`src/index.html`](src/index.html) and the service worker in
[`src/sw.js`](src/sw.js), then run the build. Never edit the generated files in
`public/` directly: the build fills in the voice-clip list and the CSP hashes for the
inline script and style.

## Voice prompts

All spoken prompts are listed in [`tools/speech.json`](tools/speech.json) as
`key: [Telugu, Hindi, English]`. They were generated offline once and are committed as
small `.voice` files (12 kHz, 8-bit log-companded mono, about 10 MB in total), so the
site needs no speech service and no build step. Suggested rates have full recordings;
other amounts are announced in rupees, digit by digit, in the selected language.

To change or add a prompt:

1. Download the Telugu, Hindi and English Indic Tiny TTS ONNX models (encoder, decoder,
   config JSON) and the shared vocoder into one folder.
2. Edit `tools/speech.json`, then from that folder run
   `python -X utf8 path/to/tools/render.py te` (and `hi`, `en`). The renderer needs
   Windows 10/11 (it calls the ONNX Runtime built into Windows) and `numpy`.
3. `python -X utf8 tools/build.py --voices <that folder>` copies new clips into
   `public/audio` with content hashes and removes clips that are no longer used.

The prompts are synthetic. Please have native speakers listen to them before a wide
launch and open an issue for anything that sounds wrong.

## Voice credits

Voices generated with Sulabh Katiyar's Indic Tiny TTS
([Telugu](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-telugu),
[Hindi](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-hindi),
[Indian English](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-english)).
Telugu and Hindi training data: AI4Bharat [Rasa](https://huggingface.co/datasets/ai4bharat/Rasa)
(Praveen Srinivasa Varadhan, Ashwin Sankar, Giri Raju and Mitesh M. Khapra,
INTERSPEECH 2024). English training data:
[SYSPIN / LIMMITS 2024](https://ee.iisc.ac.in/limmitsdataset/SYSPIN-Dataset-Terms.pdf),
SPIRE Lab, Indian Institute of Science, Bangalore. Models and datasets are released
under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); Vocos vocoder by
Charactr (MIT). The clips were slowed slightly, downsampled and compressed.

## Licence

Code: [MIT](LICENSE) © 2026 Narayana Nagapuri. Voice clips: CC BY 4.0, with the credits
above.
