// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The questions `init` asks (K-099), on the terminal `docker run -it` hands it.
 *
 * Secrets are read with the echo switched off and never printed: a password that
 * appears on screen also ends up in a screenshot, a log capture and a shared
 * terminal. Nothing is remembered here — the value goes back to the caller, which
 * keeps it only as long as the run needs it.
 */

import { createInterface } from "node:readline";
import type { InitIo } from "./init-run.ts";

function readLine(question: string, output: NodeJS.WriteStream): Promise<string> {
  return new Promise((resolve) => {
    const readline = createInterface({ input: process.stdin, output });
    readline.question(`${question}: `, (answer) => {
      readline.close();
      resolve(answer);
    });
  });
}

function readSecret(question: string, output: NodeJS.WriteStream): Promise<string> {
  const stdin = process.stdin;
  if (stdin.isTTY !== true) {
    // A pipe has no echo to switch off; reading the line is all that can be done.
    return readLine(`${question} (input is not a terminal, the value is not hidden)`, output);
  }
  output.write(`${question}: `);
  return new Promise((resolve, reject) => {
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const stop = (): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      output.write("\n");
    };
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          stop();
          resolve(value);
          return;
        }
        if (char === "\u0003" || char === "\u0004") {
          stop();
          reject(new Error(char === "\u0003" ? "aborted (Ctrl+C)" : "aborted (Ctrl+D)"));
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };
    stdin.on("data", onData);
  });
}

/** The terminal as `InitIo`; nothing typed for a secret is echoed. */
export function createTerminalIo(): InitIo {
  return {
    write(line: string): void {
      process.stdout.write(`${line}\n`);
    },
    ask(question: string): Promise<string> {
      return readLine(question, process.stdout);
    },
    askSecret(question: string): Promise<string> {
      return readSecret(question, process.stdout);
    },
  };
}

/**
 * The same shape for a run that may not ask (`--non-interactive`): a question
 * here means an answer is missing, and the message names the variable.
 */
export function createClosedIo(): InitIo {
  return {
    write(line: string): void {
      process.stdout.write(`${line}\n`);
    },
    ask(question: string): Promise<string> {
      return Promise.reject(new Error(`${question}: this run is non-interactive; the value has to come from the environment`));
    },
    askSecret(question: string): Promise<string> {
      return Promise.reject(new Error(`${question}: this run is non-interactive; the value has to come from the environment`));
    },
  };
}
