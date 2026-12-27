'use strict';

// Finds the pauses in a recording and writes a copy without them. Everything runs
// on the device: Mediabunny reads and writes the file, WebCodecs does the coding.
// The library is only loaded once there's a recording to look at.
let mediabunny = null;
const loadMediabunny = () => {
  mediabunny ||= import('./vendor/mediabunny.min.mjs').catch((err) => {
    mediabunny = null;
    throw err;
  });
  return mediabunny;
};

const canTrim = () => ['VideoDecoder', 'VideoEncoder', 'AudioDecoder', 'AudioEncoder'].every((name) => name in window);

const LEVEL_STEP = 0.01; // Seconds of sound behind each level.
const SILENCE = -80; // dB; anything quieter counts as this.
const MIN_SOUND = 0.06; // A click shorter than this doesn't end a pause.
const MIN_CUT = 0.1; // Cuts shorter than this aren't worth the jump.
const FADE = 0.005; // Fade on each side of a cut, so it doesn't click.

/* ---------- Finding the pauses ---------- */

// Media code in browsers can stop answering instead of failing. Runs `work`, which
// calls alive() as it gets along, and gives up when it goes quiet for `ms`.
async function watched(ms, work, outer) {
  const inner = new AbortController();
  outer?.addEventListener('abort', () => inner.abort());
  let timer = 0;
  try {
    return await new Promise((resolve, reject) => {
      const alive = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          reject(new Error(`No answer for ${ms / 1000} seconds`));
          inner.abort();
        }, ms);
      };
      alive();
      work({ alive, signal: inner.signal }).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
  }
}

// Reads the sound once and keeps its loudness, in dB, every LEVEL_STEP seconds. That's
// all the sliders need, so moving them never touches the file again. Resolves to null
// when there's no sound.
async function readLevels(file) {
  try {
    return await watched(8000, (watch) => decodeLevels(file, watch));
  } catch (err) {
    // Another decoder, that takes the whole file at once.
    note('Reading the sound failed, trying the other way', err);
    return watched(20_000, () => decodeLevelsWhole(file));
  }
}

async function decodeLevels(file, { alive, signal }) {
  const { Input, BlobSource, AudioSampleSink, MP4, WEBM } = await loadMediabunny();
  const input = new Input({ source: new BlobSource(file), formats: [MP4, WEBM] });
  try {
    const audio = await input.getPrimaryAudioTrack();
    if (!audio) return null;
    if (!(await audio.canDecode())) throw new Error(`Can't decode ${await audio.getCodecParameterString()}`);

    const meter = levelMeter(await input.computeDuration());
    let plane = new Float32Array(0);
    for await (const sample of new AudioSampleSink(audio).samples()) {
      if (signal.aborted) return null;
      const { numberOfFrames: frames, numberOfChannels: channels, sampleRate, timestamp } = sample;
      if (plane.length < frames) plane = new Float32Array(frames);
      for (let c = 0; c < channels; c++) {
        sample.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
        meter.add(plane, frames, timestamp, sampleRate);
      }
      sample.close();
      alive();
    }
    // Some decoders fail by handing over nothing at all.
    const sound = meter.read();
    if (!sound) throw new Error('The decoder returned no sound');
    return sound;
  } finally {
    input.dispose();
  }
}

async function decodeLevelsWhole(file) {
  const sound = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(await file.arrayBuffer());
  const meter = levelMeter(sound.duration);
  for (let c = 0; c < sound.numberOfChannels; c++) meter.add(sound.getChannelData(c), sound.length, 0, sound.sampleRate);
  return meter.read();
}

function levelMeter(duration) {
  const count = Math.ceil(duration / LEVEL_STEP);
  const power = new Float32Array(count);
  const heard = new Uint32Array(count);
  return {
    add(plane, frames, timestamp, sampleRate) {
      for (let i = 0; i < frames; i++) {
        const slot = Math.floor((timestamp + i / sampleRate) / LEVEL_STEP);
        if (slot < 0 || slot >= count) continue;
        power[slot] += plane[i] * plane[i];
        heard[slot]++;
      }
    },
    read() {
      const levels = new Float32Array(count).fill(SILENCE);
      const known = [];
      for (let i = 0; i < count; i++) {
        if (!heard[i]) continue;
        levels[i] = Math.max(SILENCE, 10 * Math.log10(power[i] / heard[i] + 1e-12));
        known.push(levels[i]);
      }
      if (!known.length) return null;
      known.sort((a, b) => a - b);
      const at = (part) => known[Math.floor(part * (known.length - 1))];
      // The room's own noise, and how loud the voice gets.
      return { levels, duration, noise: at(0.1), voice: at(0.95) };
    },
  };
}

// The stretches to take out, as [start, end] in seconds. `cut` goes from 0 to 100: more
// takes out shorter pauses, and quieter sounds such as breaths. `room` is the silence, in
// seconds, left before and after each stretch of speech.
function findCuts({ levels, duration, noise, voice }, { cut, room }) {
  // Speech and silence about as loud as each other: there's nothing to tell apart.
  if (voice - noise < 10) return [];
  const amount = cut / 100;
  const shortest = 1.5 * (0.2 / 1.5) ** amount;
  const threshold = Math.min(noise + (voice - noise) * (0.25 + 0.2 * amount), voice - 12);

  const pauses = [];
  let start = -1;
  for (let i = 0; i <= levels.length; i++) {
    const quiet = i < levels.length && levels[i] < threshold;
    if (quiet && start < 0) start = i;
    if (quiet || start < 0) continue;
    const last = pauses[pauses.length - 1];
    if (last && (start - last[1]) * LEVEL_STEP < MIN_SOUND) last[1] = i;
    else pauses.push([start, i]);
    start = -1;
  }

  return pauses
    .map(([from, to]) => [from * LEVEL_STEP, Math.min(to * LEVEL_STEP, duration)])
    .filter(([from, to]) => to - from >= shortest)
    // Nothing is said before a pause that opens the video, or after one that ends it.
    .map(([from, to]) => [from <= 0 ? 0 : from + room, to >= duration ? duration : to - room])
    .filter(([from, to]) => to - from >= MIN_CUT);
}

// What stays, and where each part lands in the shorter video.
function keptParts(cuts, duration) {
  const parts = [];
  let at = 0;
  let from = 0;
  for (const [start, end] of [...cuts, [duration, duration]]) {
    if (start > from) {
      parts.push({ start: from, end: start, at });
      at += start - from;
    }
    from = end;
  }
  return parts;
}

/* ---------- Writing the shorter video ---------- */

// Encodes the kept parts into a new file. Both tracks are read once from start to end,
// since a decoder that jumps around has to start over at every cut. Resolves to
// { blob, mimeType }, or null when `signal` is aborted.
async function writeCut(file, parts, { signal, onProgress, onStep, hardwareAcceleration = 'no-preference' }) {
  const {
    Input, BlobSource, MP4, WEBM, Output, BufferTarget, Mp4OutputFormat, WebMOutputFormat, Quality,
    VideoSampleSink, AudioSampleSink, VideoSampleSource, AudioSampleSource, AudioSample,
    getFirstEncodableVideoCodec, getFirstEncodableAudioCodec,
  } = await loadMediabunny();

  const input = new Input({ source: new BlobSource(file), formats: [MP4, WEBM] });
  let output = null;
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    const [width, height] = [await video.getDisplayWidth(), await video.getDisplayHeight()];
    const [rate, channels] = [await audio.getSampleRate(), await audio.getNumberOfChannels()];

    // Same container and, where the browser can write them, same codecs as the recording.
    const mp4 = file.type === 'video/mp4';
    const videoQuality = new Quality({ bitrate: Math.round(width * height * 30 * 0.2) });
    const audioQuality = new Quality({ bitrate: channels > 1 ? 192000 : 128000 });
    const videoCodec = await getFirstEncodableVideoCodec(
      [...new Set([await video.getCodec(), ...(mp4 ? ['avc', 'hevc', 'vp9'] : ['vp9', 'vp8'])])],
      { width, height, quality: videoQuality },
    );
    const audioCodec = await getFirstEncodableAudioCodec(
      mp4 ? ['aac', 'opus'] : ['opus'],
      { numberOfChannels: channels, sampleRate: rate, quality: audioQuality },
    );
    if (!videoCodec || !audioCodec) throw new Error('No encoder for this recording');

    output = new Output({
      format: mp4 ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(),
      target: new BufferTarget(),
    });
    const videoOut = new VideoSampleSource({ codec: videoCodec, quality: videoQuality, hardwareAcceleration });
    const audioOut = new AudioSampleSource({ codec: audioCodec, quality: audioQuality });
    output.addVideoTrack(videoOut);
    output.addAudioTrack(audioOut);
    await output.start();

    const last = parts[parts.length - 1];
    const total = last.at + last.end - last.start;

    // Sound is counted in frames, so that cuts are exact and the parts join seamlessly.
    // Any hole in the recording becomes silence, which keeps the voice on the lips.
    const spans = parts.map(({ start, end, at }) => {
      const from = Math.round(start * rate);
      return { from, to: Math.round(end * rate), at: Math.round(at * rate) };
    });
    const fade = Math.round(FADE * rate);
    const sourceEnd = spans[spans.length - 1].to;
    let written = 0;
    let pictured = 0;
    const writeSound = async (planes, frames) => {
      const data = new Float32Array(frames * channels);
      planes?.forEach((plane, c) => data.set(plane, c * frames));
      const sample = new AudioSample({
        data, format: 'f32-planar', numberOfChannels: channels, sampleRate: rate, timestamp: written / rate,
      });
      await audioOut.add(sample);
      sample.close();
      written += frames;
    };
    const padSound = async (to) => {
      while (written < to) await writeSound(null, Math.min(to - written, rate));
    };

    let position = null;
    const cutSound = async (sample) => {
      const frames = sample.numberOfFrames;
      const stamp = Math.round(sample.timestamp * rate);
      // Timestamps are rounded, so follow the frames unless the two really part ways.
      if (position === null || Math.abs(stamp - position) > 0.03 * rate) position = stamp;
      const first = position;
      position += frames;

      const planes = [];
      for (const span of spans) {
        const from = Math.max(first, span.from, span.from + written - span.at);
        const to = Math.min(first + frames, span.to);
        if (from >= to) continue;
        if (!planes.length) {
          for (let c = 0; c < channels; c++) {
            planes.push(new Float32Array(frames));
            sample.copyTo(planes[c], { planeIndex: c, format: 'f32-planar' });
          }
        }
        await padSound(span.at + from - span.from);
        await writeSound(planes.map((plane) => {
          const piece = plane.slice(from - first, to - first);
          for (let i = 0; i < piece.length; i++) {
            const frame = from + i;
            if (span.from > 0) piece[i] *= Math.min(1, (frame - span.from) / fade);
            if (span.to < sourceEnd) piece[i] *= Math.min(1, (span.to - frame) / fade);
          }
          return piece;
        }), to - from);
      }
    };

    const cutPicture = async (sample) => {
      const start = sample.timestamp;
      const end = start + (sample.duration || 1 / 30);
      for (const part of parts) {
        const from = Math.max(start, part.start);
        const to = Math.min(end, part.end);
        // Slivers under 2 ms are rounding, not frames.
        if (to - from < 0.002) continue;
        const frame = sample.clone();
        frame.setTimestamp(part.at + from - part.start);
        frame.setDuration(to - from);
        await videoOut.add(frame);
        pictured++;
        frame.close();
        onProgress?.(Math.min(1, (part.at + to - part.start) / total));
      }
    };

    // Feed both encoders side by side, so neither track piles up in memory.
    const pictures = new VideoSampleSink(video, { hardwareAcceleration }).samples();
    const sounds = new AudioSampleSink(audio).samples();
    let picture = await pictures.next();
    let sound = await sounds.next();
    try {
      while (!picture.done || !sound.done) {
        onStep?.();
        if (signal?.aborted) {
          await output.cancel();
          return null;
        }
        if (!sound.done && (picture.done || sound.value.timestamp <= picture.value.timestamp)) {
          await cutSound(sound.value);
          sound.value.close();
          sound = await sounds.next();
        } else {
          await cutPicture(picture.value);
          picture.value.close();
          picture = await pictures.next();
        }
      }
    } finally {
      picture.value?.close();
      sound.value?.close();
      // Not awaited: a decoder that stopped answering would hold everything up.
      pictures.return().catch(() => {});
      sounds.return().catch(() => {});
    }

    if (!pictured || !written) throw new Error(`The decoder returned ${pictured} pictures and ${(written / rate).toFixed(1)} s of sound`);
    const mimeType = await output.getMimeType();
    await output.finalize();
    return { blob: new Blob([output.target.buffer], { type: file.type }), mimeType };
  } catch (err) {
    if (output && output.state !== 'finalized' && output.state !== 'canceled') await output.cancel().catch(() => {});
    if (signal?.aborted) return null;
    throw err;
  } finally {
    input.dispose();
  }
}

/* ---------- Files that don't play ---------- */

// Writes the same picture and sound, untouched, into a new file with a proper index.
// Mediabunny reads recordings that a browser's own player gives up on.
async function rebuild(file) {
  const {
    Input, BlobSource, MP4, WEBM, Output, BufferTarget, Mp4OutputFormat, WebMOutputFormat, Conversion,
  } = await loadMediabunny();
  const input = new Input({ source: new BlobSource(file), formats: [MP4, WEBM] });
  try {
    const mp4 = file.type === 'video/mp4';
    const output = new Output({
      format: mp4 ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(), target: new BufferTarget(),
    });
    const conversion = await Conversion.init({ input, output, showWarnings: false });
    if (!conversion.isValid) throw new Error('Nothing in the file can be read');
    await conversion.execute();
    return new File([output.target.buffer], file.name, { type: file.type });
  } finally {
    input.dispose();
  }
}

// What's inside a file, for the report.
async function inspect(file) {
  const { Input, BlobSource, MP4, WEBM } = await loadMediabunny();
  const input = new Input({ source: new BlobSource(file), formats: [MP4, WEBM] });
  try {
    const lines = [];
    for (const track of await input.getTracks()) {
      const { packetCount, averagePacketRate } = await track.computePacketStats();
      lines.push(`${track.type} ${await track.getCodecParameterString()}, ${packetCount} packets at ${averagePacketRate.toFixed(1)}/s, `
        + `${(await track.getFirstTimestamp()).toFixed(2)} to ${(await track.computeDuration()).toFixed(2)} s, decodable: ${await track.canDecode()}`);
    }
    return lines.join('\n') || 'no tracks';
  } finally {
    input.dispose();
  }
}
