/**
 * AudioWorkletProcessor that mixes incoming microphone audio to mono Float32
 * and posts fixed-size blocks with the AudioContext currentTime of the block's
 * first sample. Served as a static file from public/.
 */
class AudioCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._batchSize = 512;
    this._buffer = new Float32Array(this._batchSize);
    this._offset = 0;
    this._blockStartTime = 0;
    this._stopped = false;

    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'stop') {
        this._stopped = true;
      }
    };
  }

  process(inputs) {
    if (this._stopped) {
      return false;
    }

    const input = inputs[0];
    if (!input || input.length === 0) {
      return true;
    }

    const channelCount = input.length;
    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) {
      return true;
    }

    const frames = ch0.length;
    for (let i = 0; i < frames; i++) {
      if (this._offset === 0) {
        // currentTime is the exact AudioContext time of frame 0 of this render quantum
        this._blockStartTime = currentTime + i / sampleRate;
      }

      let sample = ch0[i];
      if (channelCount > 1) {
        for (let c = 1; c < channelCount; c++) {
          sample += input[c][i];
        }
        sample /= channelCount;
      }

      this._buffer[this._offset] = sample;
      this._offset += 1;

      if (this._offset >= this._batchSize) {
        const out = this._buffer;
        this.port.postMessage(
          {
            samples: out,
            contextTime: this._blockStartTime,
          },
          [out.buffer],
        );
        this._buffer = new Float32Array(this._batchSize);
        this._offset = 0;
      }
    }

    return true;
  }
}

registerProcessor('audio-capture-processor', AudioCaptureProcessor);
