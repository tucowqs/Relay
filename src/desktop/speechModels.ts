/**
 * The two speech models a call uses, both run on this computer: Whisper turns this person's voice into text, and
 * Kokoro gives each Claude a voice. They are downloaded once, the first time a call needs them, and kept in `cache`.
 */
const HEARING = "onnx-community/whisper-base.en";
const SPEAKING = "onnx-community/Kokoro-82M-v1.0-ONNX";
/** Kokoro voices that are easy to tell apart. Each Claude on a call gets one by its name. */
export const VOICES = ["af_heart", "am_michael", "bf_emma", "bm_george", "af_bella", "am_fenrir", "bm_fable", "af_nicole"] as const;
export type Voice = (typeof VOICES)[number];
export const SAMPLE_RATE = 16_000;

export function createSpeech(cache: string) {
  const library = async () => {
    const lib = await import("@huggingface/transformers");
    lib.env.cacheDir = cache;
    return lib;
  };
  /** Loads once; a failed load (no internet yet) is tried again next time. */
  const once = <T>(load: () => Promise<T>) => {
    let loading: Promise<T> | undefined;
    return () => (loading ??= load().catch((e) => {
      loading = undefined;
      throw e;
    }));
  };

  const hearing = once(async () => (await library()).pipeline("automatic-speech-recognition", HEARING, { dtype: "q8", device: "cpu" }));
  const speaking = once(async () => {
    await library();
    const { KokoroTTS } = await import("kokoro-js");
    return KokoroTTS.from_pretrained(SPEAKING, { dtype: "q8", device: "cpu" });
  });

  return {
    /** 16 kHz mono audio to text. */
    async transcribe(audio: Float32Array): Promise<string> {
      const result = (await (await hearing())(audio)) as { text?: string };
      return cleanTranscript(result.text ?? "");
    },
    async synthesize(text: string, voice: Voice): Promise<{ audio: Float32Array; rate: number }> {
      const out = await (await speaking()).generate(text, { voice });
      return { audio: out.audio as Float32Array, rate: out.sampling_rate };
    },
    /** Downloads and loads both, so the first sentence of a call is not the slow one. */
    async warmUp(): Promise<void> {
      await Promise.all([hearing(), speaking()]);
    },
  };
}

/** Whisper writes what it hears in noise as "[BLANK_AUDIO]", "(coughs)" and the like, or as a lone "you". */
export function cleanTranscript(text: string): string {
  const said = text.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, " ").replace(/\s+/g, " ").trim();
  return /^(you|\.+|!+)?\.?$/i.test(said) ? "" : said;
}
