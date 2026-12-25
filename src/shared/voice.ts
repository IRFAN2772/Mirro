export const voiceSeconds = 30;
export const voiceSampleRate = 16_000;
const headerBytes = 44;
export const maxVoiceBytes = headerBytes + voiceSeconds * voiceSampleRate * 2;

function wavHeader(view: DataView, pcmBytes: number) {
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, 36 + pcmBytes, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, voiceSampleRate, true);
  view.setUint32(28, voiceSampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, pcmBytes, true);
}

export function encodeVoiceWav(channels: Float32Array[]) {
  const frames = Math.min(channels[0]?.length ?? 0, voiceSeconds * voiceSampleRate);
  const wav = new ArrayBuffer(headerBytes + frames * 2);
  const view = new DataView(wav);
  wavHeader(view, frames * 2);
  for (let i = 0; i < frames; i++) {
    const sample = channels.reduce((sum, channel) => sum + channel[i], 0) / channels.length;
    view.setInt16(headerBytes + i * 2, Math.max(-1, Math.min(1, sample)) * 32767, true);
  }
  return wav;
}

export function isVoiceWav(wav: Uint8Array) {
  if (wav.length <= headerBytes || wav.length > maxVoiceBytes || wav.length % 2) return false;
  const expected = new Uint8Array(headerBytes);
  wavHeader(new DataView(expected.buffer), wav.length - headerBytes);
  return expected.every((byte, index) => wav[index] === byte);
}
