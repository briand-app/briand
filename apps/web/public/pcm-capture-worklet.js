// Minimal same-origin AudioWorkletProcessor that forwards mono PCM frames
// to the main thread for live speech-to-text streaming (CSP script-src 'self').
// Outputs silence so connecting to a zero-gain sink keeps Chrome/Safari pumping steadily.
class BriandPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Float32Array(2048);
    this._offset = 0;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    if (outputs[0]) {
      for (let ch = 0; ch < outputs[0].length; ch++) {
        outputs[0][ch].fill(0);
      }
    }
    if (!input || !input.length) return true;
    const channel = input[0];
    if (!channel || !channel.length) return true;

    let idx = 0;
    while (idx < channel.length) {
      const space = this._buffer.length - this._offset;
      const take = Math.min(space, channel.length - idx);
      this._buffer.set(channel.subarray(idx, idx + take), this._offset);
      this._offset += take;
      idx += take;
      if (this._offset >= this._buffer.length) {
        const out = this._buffer;
        this.port.postMessage(out, [out.buffer]);
        this._buffer = new Float32Array(2048);
        this._offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('briand-pcm-capture', BriandPcmCaptureProcessor);
