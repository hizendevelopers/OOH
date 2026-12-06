// One typed answer from the terminal. If the input ends (EOF, closed stdin, Ctrl+D) before an answer is given, the
// promise rejects with a clear message instead of hanging or continuing, so the run exits non-zero having changed nothing.
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export function ask(question: string, input: Readable = process.stdin, output: Writable = process.stdout): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input, output });
    let answered = false;
    rl.on("close", () => {
      if (!answered) reject(new Error("Input ended before the confirmation was typed; nothing was changed. Re-run in an interactive PowerShell window."));
    });
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    });
  });
}
