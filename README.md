# Whose noise

Monitors in Goa show how loud the noise at a home is, but not which club it comes from.
Whose noise puts one phone at each club and one at the neighbour's home, lines up the
recordings, and works out how much of the sound at the home came from club A, club B and "other".

> **This is a practice prototype, made before Goa Buildathon '27.** The event entry will be
> written fresh during the 36 hours, because the event's rules require that.

**Demo:** https://whose-noise.vercel.app (works by itself, no phones or laptop needed)

## How it works

1. **Line up.** Each club's recording is cross-correlated with the home recording to find its delay.
2. **Fit.** The sound is cut into short overlapping windows. For each frequency, the home signal is
   fitted as a mix of both clubs at once (multi-reference least squares). This allows for what
   walls and distance do to the sound.
3. **Keep it fair.** A plain fit always "explains" a little noise and so blames clubs that are silent.
   We fit two separate halves of the audio and only count what both agree on.
4. **Report.** Each source gets an estimated level in dB and a share of the sound energy.
   What the clubs don't explain is "other".
5. **Can't tell.** If the two club recordings are too alike, such as the same song in both, the answer is
   "can't tell", with only the clubs' combined share.

Bars show share of energy, because dB values don't add up. The code is in
[`whosenoise/split.py`](whosenoise/split.py). The demo, live mode and the tests all run that same code.

## Test results

All audio here is **generated**: synthetic songs, echoes, wall damping, traffic noise, crowd noise in the
club phones, unknown microphone gain, clock offset and drift. The true levels come from the parts before
they are mixed. No real recordings from clubs or homes have been tested.

100 scenes per row. dB error is median / 95th percentile / worst.

| Scene | Right answer | Clubs, dB error | Other, dB error |
|---|---|---|---|
| A louder | 100/100 | 0.4 / 0.9 / 1.5 | 2.1 / 3.7 / 3.9 |
| B louder | 100/100 | 0.4 / 0.8 / 1.7 | 1.9 / 3.1 / 4.7 |
| A slightly louder | 99/100 | 0.4 / 0.9 / 2.0 | 1.7 / 2.5 / 2.9 |
| Same song in both | 100/100 | - | - |
| Club B off | 100/100 | 0.4 / 0.8 / 1.4 | 2.0 / 3.2 / 4.1 |
| Both clubs off | 100/100 | - | 0.0 / 0.0 / 0.1 |
| Different songs, same tempo | 100/100 | 0.5 / 1.1 / 1.9 | 2.3 / 3.9 / 4.2 |
| Silent club's phone overhears A | 100/100 | 0.4 / 0.8 / 1.2 | 2.0 / 3.2 / 3.7 |
| Fast clock drift (50 ppm) | 100/100 | 0.5 / 1.1 / 2.3 | 2.6 / 4.1 / 4.7 |

- **Clubs:** typically within 0.5 dB.
- **"Other" reads too high,** by about 2 dB when it is small. Crowd noise at the club phone and long echoes
  look like sound the clubs didn't make. So a club's share is, if anything, slightly understated.
- Errors count sources with at least 10% of the energy. Under about 1.5%, a club is shown as "not heard".

Run them:

```bash
uv sync
```
```bash
uv run --python 3.12 pytest -q
```
```bash
uv run --python 3.12 python tests/report.py
```
```bash
npm --prefix web test
```

## Live demo with phones

You need a Mac or Linux laptop with [uv](https://docs.astral.sh/uv/) and Node, and three phones on the
**same Wi-Fi**. Guest and campus networks often block devices from reaching each other. A phone hotspot works instead.

1. Once: build the pages.
   ```bash
   npm --prefix web ci && npm --prefix web run build
   ```
2. Start the server.
   ```bash
   uv run --python 3.12 python -m server
   ```
3. **Mac firewall:** if macOS asks whether Python may accept incoming connections, choose **Allow**.
   If it doesn't ask and phones time out, open System Settings > Network > Firewall > Options and allow `python3.12`.
4. On the laptop, open `https://localhost:8443`. Accept the certificate warning: the server makes its own
   certificate, because phones only allow the microphone over HTTPS.
5. Scan the QR code with each phone and accept the same warning. Pick **club A**, **club B** or **home**,
   press **Start** and allow the microphone. Keep the screens on.
6. Play different music near the club A and club B phones, with the home phone where it hears both.
   The first result comes about 10 seconds after the phones connect, then one every 2 seconds.
7. The club page is at `/club` on any of the phones. Press Ctrl+C on the laptop to stop.

In one room, keep each club phone right next to its own speaker. If both club phones hear both speakers
well, the honest answer is "can't tell".

## What runs where

| | Hosted link | Laptop |
|---|---|---|
| Demo (real algorithm, generated audio) | yes | yes |
| Club page | from the demo | from live phones |
| Recorder | local waveform preview, sends nothing | yes |
| Live split | no | yes |

Nothing in the app needs an API key, an AI model or a command-line agent.

## Privacy

- Live audio stays in the laptop's memory, about 12 seconds at most, and is never written to disk.
  Audio the next split no longer needs is dropped after each split. Stopping a phone wipes its audio at once.
- Only levels are kept, for the last 300 results, until the server stops.
- The hosted link never receives audio.
- Live mode has no sign-in: anyone on the same network can open it. Use it for demos only.

## Choices made

- **Python for the split everywhere,** also in the hosted demo, so there is only one algorithm.
- **8 kHz mono, 50 to 3000 Hz.** Music that reaches a home through walls is mostly bass.
- **8-second windows.** Longer ones were not clearly better, and answers got slower.
- **Estimated dB = digital level + 110.** Phones aren't calibrated, so compare sources with each other, not with legal limits.
- **"Both"** means the clubs are within 1.5 dB of each other. **"Partly you"** on the club page means at least 20%.
- **A club phone more than 20 dB quieter than the other, hearing the same music,** is treated as a silent club overhearing its neighbour.
- **No phone at a club** shows as "no phone", never as "not heard". Its sound is inside "other".
- **WebSocket first, plain HTTPS as fallback,** because iPhones may refuse WebSockets with a home-made certificate.
- **Design:** antimattr-style colours and type. No full copy of the system was found on the Mac, so the values from the brief were used.

## Limits

- Not tested yet: real phones, real rooms, real clubs. Live mode was checked with three Chrome browsers on one Mac,
  fed generated audio through the real microphone code, over WebSocket and over the fallback.
- Two clubs only. Sound travel plus clock error must stay under 1.5 seconds, roughly 400 m.
- Phones that force noise suppression on will distort the result. The recorder warns when it can detect this.
- Mixes that share a beat, or two rooms playing very similar tracks, can move towards "can't tell".

## Layout

`whosenoise/` split and scene generator · `server/` laptop server and demo API · `api/` Vercel entry ·
`web/` pages · `tests/` tests and accuracy report · [`docs/CONTRACT.md`](docs/CONTRACT.md) data formats
