import { useEffect, useRef, useState } from 'react';
import { Mic } from 'lucide-react';
import { encodeVoiceWav, voiceSampleRate, voiceSeconds } from '../shared/voice';

type Capture = {
  controller: AbortController;
  recorder?: MediaRecorder;
  timer?: number;
};

function release(capture: Capture) {
  window.clearTimeout(capture.timer);
  if (capture.recorder?.state === 'recording') capture.recorder.stop();
  capture.recorder?.stream.getTracks().forEach((track) => track.stop());
}

export function VoiceSticky({ board, userId, active, connected, onAdd, onDiagram }: {
  board: string;
  userId: string;
  active: boolean;
  connected: boolean;
  onAdd: (text: string) => boolean;
  onDiagram?: (text: string) => void;
}) {
  const capture = useRef<Capture | null>(null);
  const [phase, setPhase] = useState<'idle' | 'opening' | 'recording' | 'transcribing'>('idle');
  const [clip, setClip] = useState<Blob | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!active) setPhase('idle');
    return () => {
      if (!capture.current) return;
      capture.current.controller.abort();
      release(capture.current);
      capture.current = null;
    };
  }, [active]);

  function cancel() {
    if (capture.current) {
      capture.current.controller.abort();
      release(capture.current);
      capture.current = null;
    }
    setPhase('idle');
    setClip(null);
    setError('');
  }

  async function record() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('Microphone recording is unavailable in this browser. You can still type a note.');
      return;
    }
    const current: Capture = { controller: new AbortController() };
    capture.current = current;
    setError('');
    setPhase('opening');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (current.controller.signal.aborted) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream);
      } catch (error) {
        stream.getTracks().forEach((track) => track.stop());
        throw error;
      }
      current.recorder = recorder;
      const chunks: Blob[] = [];
      recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
      recorder.onerror = () => {
        if (current.controller.signal.aborted) return;
        cancel();
        setError('Recording failed. Try again or type your note.');
      };
      recorder.onstop = () => {
        release(current);
        if (current.controller.signal.aborted) return;
        capture.current = null;
        setPhase('idle');
        if (chunks.length) setClip(new Blob(chunks, { type: recorder.mimeType }));
        else setError('No audio was recorded. Try again or type your note.');
      };
      recorder.start();
      current.timer = window.setTimeout(() => release(current), voiceSeconds * 1000);
      setPhase('recording');
    } catch (cause) {
      if (current.controller.signal.aborted) return;
      cancel();
      setError(cause instanceof DOMException && cause.name === 'NotAllowedError'
        ? 'Microphone permission was denied. Allow access or type your note.'
        : 'Unable to start recording. Check your microphone or type your note.');
    }
  }

  async function transcribe() {
    if (!clip) return;
    const current: Capture = { controller: new AbortController() };
    capture.current = current;
    const signal = AbortSignal.any([current.controller.signal, AbortSignal.timeout(30_000)]);
    setError('');
    setPhase('transcribing');
    try {
      const context = new OfflineAudioContext(1, 1, voiceSampleRate);
      const decoded = await context.decodeAudioData(await clip.arrayBuffer());
      signal.throwIfAborted();
      const wav = encodeVoiceWav(Array.from({ length: decoded.numberOfChannels }, (_, i) => decoded.getChannelData(i)));
      const response = await fetch(`/api/boards/${board}/voice`, {
        method: 'POST', signal, body: wav,
        headers: { 'content-type': 'audio/wav', 'x-mirro-identity': userId },
      });
      if (!response.ok) throw new Error((await response.text()).slice(0, 250) || 'Transcription failed.');
      const result: unknown = await response.json();
      if (!result || typeof result !== 'object' || !('text' in result) || typeof result.text !== 'string' || !result.text.trim()) {
        throw new Error('Workers AI did not return a transcript.');
      }
      signal.throwIfAborted();
      setDraft(result.text);
      setClip(null);
    } catch (cause) {
      if (!current.controller.signal.aborted) setError(signal.aborted
        ? 'Transcription took too long. Try again or type your note.'
        : cause instanceof Error && !(cause instanceof DOMException) ? cause.message : 'Unable to transcribe this recording.');
    } finally {
      if (capture.current === current) {
        capture.current = null;
        setPhase('idle');
      }
    }
  }

  return <section className="form ai-card" aria-label="Voice to sticky note">
    <h2><Mic size={16} /> Voice to sticky note</h2>
    <p>Record up to {voiceSeconds} seconds. Only Transcribe sends the clip to Cloudflare Workers AI.</p>
    {error && <p className="error" role="alert">{error}</p>}
    {(phase === 'opening' || phase === 'transcribing') &&
      <p role="status">{phase === 'opening' ? 'Waiting for microphone…' : 'Transcribing…'}</p>}
    {phase === 'recording' && <>
      <p role="status">Recording…</p>
      <button type="button" onClick={() => capture.current && release(capture.current)}>Stop recording</button>
    </>}
    {phase === 'idle' && !clip && draft === null && <button type="button" disabled={!connected}
      onClick={() => void record()}>Start recording</button>}
    {phase === 'idle' && clip && <button type="button" disabled={!connected}
      onClick={() => void transcribe()}>Transcribe</button>}
    {(phase !== 'idle' || clip) && <button type="button" onClick={cancel}>Discard recording</button>}
    {draft !== null && <>
      <label>Transcript<textarea value={draft} onChange={(event) => setDraft(event.target.value)} /></label>
      <button type="button" className="primary" disabled={!draft.trim()} onClick={() => {
        if (onAdd(draft.trim())) setDraft(null);
      }}>Add sticky note</button>
      {onDiagram && <button type="button" disabled={!draft.trim() || draft.trim().length > 4000}
        onClick={() => onDiagram(draft.trim())}>Use transcript for diagram</button>}
      <button type="button" onClick={() => setDraft(null)}>Discard transcript</button>
    </>}
  </section>;
}
