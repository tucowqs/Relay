import { utilityProcess, type UtilityProcess } from "electron";
import path from "node:path";
import { ROOT } from "../db.js";
import type { SpeechJob } from "./speechWorker.js";

type Ask = SpeechJob extends infer J ? (J extends SpeechJob ? Omit<J, "id"> : never) : never;

/** The app's side of speechWorker.ts. The process starts the first time a call needs it. */
export function createSpeechService(cache: string) {
  let worker: UtilityProcess | undefined;
  let nextId = 0;
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (e: Error) => void }>();

  function running(): UtilityProcess {
    if (worker) return worker;
    const child = utilityProcess.fork(path.join(ROOT, "dist", "src", "desktop", "speechWorker.js"), [cache], { serviceName: "Relay speech" });
    child.on("message", ({ id, value, error }) => {
      const job = waiting.get(id);
      waiting.delete(id);
      if (error) job?.reject(new Error(error));
      else job?.resolve(value);
    });
    child.on("exit", () => {
      if (worker === child) worker = undefined;
      for (const job of waiting.values()) job.reject(new Error("The speech models stopped"));
      waiting.clear();
    });
    return (worker = child);
  }

  const ask = <T>(job: Ask) => new Promise<T>((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, { resolve, reject });
    running().postMessage({ ...job, id });
  });

  return {
    ask,
    /** Frees the memory the models hold, once a call is over. */
    stop: () => void worker?.kill(),
  };
}
