import type { AudioCaptureApi } from '../../preload/audioCapturePreload';
import {
  closeSegment,
  createSegmenter,
  float32ToInt16,
  FRAME_SAMPLES,
  pushFrame,
  SAMPLE_RATE,
  type Segment,
  type Segmenter,
} from './segmenter';

declare global {
  interface Window {
    audioCapture: AudioCaptureApi;
  }
}

interface Pipeline {
  speaker: 'you' | 'others';
  context: AudioContext;
  processor: ScriptProcessorNode;
  source: MediaStreamAudioSourceNode;
  stream: MediaStream;
  segmenter: Segmenter;
}

let pipelines: Pipeline[] = [];
// Chromium's desktop loopback ties the audio track's lifecycle to the paired
// video track in this legacy chromeMediaSource capture path: stopping (or
// never rendering) the video track can silently starve the audio track with
// no error and no data, even though the stream/track objects look "live".
// Keeping it playing in a hidden <video> sink avoids that.
let systemVideoSink: HTMLVideoElement | null = null;

function send(pipeline: Pipeline, segment: Segment | null): void {
  if (!segment) return;
  const int16 = float32ToInt16(segment.samples);
  // capturedAt marks the end of the captured speech, so main can report true
  // end-to-end latency rather than just its own processing time.
  window.audioCapture.sendChunk(pipeline.speaker, int16.buffer, {
    capturedAt: Date.now(),
    durationMs: segment.durationMs,
  });
}

function attachPipeline(speaker: 'you' | 'others', stream: MediaStream): Pipeline {
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(FRAME_SAMPLES, 1, 1);
  const silentGain = context.createGain();
  silentGain.gain.value = 0;

  const pipeline: Pipeline = { speaker, context, processor, source, stream, segmenter: createSegmenter() };

  processor.onaudioprocess = (event) => {
    const frame = new Float32Array(event.inputBuffer.getChannelData(0));
    send(pipeline, pushFrame(pipeline.segmenter, frame));
  };

  source.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(context.destination);

  return pipeline;
}

async function startCapture(): Promise<void> {
  if (pipelines.length > 0) return;

  try {
    // The modern, actively-maintained Electron API for system-audio loopback:
    // the main process answers this via session.setDisplayMediaRequestHandler
    // (see main/windows/audioCaptureWindow.ts), handing back the primary
    // screen plus Electron's 'loopback' audio sentinel. The older
    // chromeMediaSource "mandatory" getUserMedia constraints never delivered
    // a single audio sample for this source in testing, even with the paired
    // video track kept alive.
    const systemStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    if (systemStream.getAudioTracks().length === 0) {
      throw new Error('getUserMedia retornou sem faixa de áudio (sem suporte a loopback nesta máquina/driver?).');
    }
    // Do NOT stop the throwaway 1x1 video track - keep it attached to a
    // hidden, playing <video> so the audio loopback track keeps flowing.
    systemVideoSink = document.createElement('video');
    systemVideoSink.muted = true;
    systemVideoSink.srcObject = systemStream;
    void systemVideoSink.play().catch(() => undefined);
    pipelines.push(attachPipeline('others', systemStream));
    window.audioCapture.reportDiagnostic('info', 'others', 'Captura de áudio do sistema (loopback) iniciada.');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[audio-capture] failed to capture system audio loopback:', err);
    window.audioCapture.reportDiagnostic('error', 'others', message);
  }

  try {
    // Chromium's own processing stays on: its noise suppression and AGC make
    // the level-based segmentation far more reliable on a laptop mic.
    const micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    pipelines.push(attachPipeline('you', micStream));
    window.audioCapture.reportDiagnostic('info', 'you', 'Captura de microfone iniciada.');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[audio-capture] failed to capture microphone:', err);
    window.audioCapture.reportDiagnostic('error', 'you', message);
  }
}

function stopCapture(): void {
  for (const pipeline of pipelines) {
    send(pipeline, closeSegment(pipeline.segmenter, true));
    pipeline.processor.disconnect();
    pipeline.source.disconnect();
    pipeline.stream.getTracks().forEach((t) => t.stop());
    pipeline.context.close();
  }
  pipelines = [];

  if (systemVideoSink) {
    systemVideoSink.pause();
    systemVideoSink.srcObject = null;
    systemVideoSink = null;
  }
}

window.audioCapture.onStart(() => {
  startCapture();
});
window.audioCapture.onStop(() => {
  stopCapture();
});
// Lets the "answer the recent question" shortcut force the in-progress segment
// out for transcription immediately instead of waiting for the speaker's next
// pause - otherwise words spoken right before the shortcut was pressed might
// not be transcribed yet when the recent-transcript window is read.
window.audioCapture.onFlushNow(() => {
  for (const pipeline of pipelines) send(pipeline, closeSegment(pipeline.segmenter, true));
});
