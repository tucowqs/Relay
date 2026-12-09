// Runs the speech models in a process of its own, so that thinking about audio never stalls the app or the hub in it.
import { createSpeech, type Voice } from "./speechModels.js";

export type SpeechJob = { id: number } & (
  | { what: "warmUp" }
  | { what: "transcribe"; audio: Float32Array }
  | { what: "synthesize"; text: string; voice: Voice });

const parent = (process as unknown as { parentPort: {
  on: (event: "message", fn: (e: { data: SpeechJob }) => void) => void; postMessage: (m: unknown) => void;
} }).parentPort;
const speech = createSpeech(process.argv[2]!);

// One at a time: two models fighting over the processor make both slower.
let queue = Promise.resolve();
parent.on("message", ({ data: job }) => {
  queue = queue.then(async () => {
    try {
      const value = job.what === "transcribe" ? await speech.transcribe(job.audio)
        : job.what === "synthesize" ? await speech.synthesize(job.text, job.voice)
        : await speech.warmUp();
      parent.postMessage({ id: job.id, value });
    } catch (e) {
      parent.postMessage({ id: job.id, error: e instanceof Error ? e.message.slice(0, 300) : "Speech failed" });
    }
  });
});
