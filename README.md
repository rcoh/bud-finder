# Bud Finder

Find a lost Bluetooth earbud with your phone: https://rcoh.github.io/bud-finder/

The page plays tones through the (still connected) earbud and listens with the phone's microphone.

- **Auto-tune**: a 7 s stepped sweep (1.5–19.5 kHz) measures which pitches this earbud + phone pass best. The best one is played alone at full volume (v5 played 4 at once, which cost ~8–9 dB of sensitivity); after 8 s with nothing heard it steps to the next-best pitch, in case of an echo dead spot.
- **Detector** (`worklet.js` + `dsp.js`): each tone and reference bands ±400 Hz are mixed to baseband every 10 ms, integrated coherently over 100 ms after a Doppler velocity search (±1.5 m/s). Tone vs. reference power gives an unbiased SNR; the winning velocity is the phone's speed toward/away from the bud.
- **Direction**: "Scan around" logs signal vs. compass heading (DeviceOrientation) while you turn in place with the phone against your chest; body shadowing makes the bud's direction the loudest.
- **Traces**: with Record on, the page saves one `.wav`: mono 16-bit mic audio plus a `bfjs` RIFF chunk holding JSON `{meta, events}` (tuning result, every reading, orientation/motion samples, steps, scans, notes, "found it" marks, and audio-frame sync points).

## Replaying a trace

```
node tools/replay.js budtrace-2026-12-17T13-56-59.wav --csv out.csv
node tools/replay.js trace.wav --tones 4000,6000,8000   # try a different tone set on the same audio
```

Prints the trace's events, reruns the detector on each multitone segment, and compares it with what the phone computed live.
