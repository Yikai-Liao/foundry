// SPDX-License-Identifier: BSD-2-Clause

import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

const commandLog = new AsyncLocalStorage<number>();

export function diagnostic(message: string) {
  const fd = commandLog.getStore();
  if (fd === undefined) process.stderr.write(`${message}\n`);
  else writeSync(fd, `${message}\n`);
}

export async function withCommandLog<T>(path: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true });
  const log = await open(path, "w");
  try {
    return await commandLog.run(log.fd, operation);
  } finally {
    await log.close();
  }
}

export function repositoryRoot(cwd?: string): Promise<string> {
  return command("git", ["rev-parse", "--show-toplevel"], { cwd, capture: true });
}

export function resultDirectory(root: string, out?: string): string {
  return out
    ? resolve(root, out)
    : resolve(root, "bench/results", new Date().toISOString().replaceAll(":", "-"));
}

export async function runTask<T>(
  out: string,
  verbose: boolean,
  operation: () => Promise<T>,
  log = `${out}.log`,
): Promise<T> {
  await mkdir(dirname(out), { recursive: true });
  try {
    const result = verbose ? await operation() : await withCommandLog(log, operation);
    console.log(
      JSON.stringify({ out, ...(verbose ? {} : { log }), result: result ?? "completed" }),
    );
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(verbose ? message : `${message}; log: ${log}`, { cause: error });
  }
}

export class CommandCancelledError extends Error {
  constructor(signal: NodeJS.Signals) {
    super(`Operation cancelled by ${signal}`);
    this.name = "CommandCancelledError";
  }
}

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  capture?: boolean;
  interact?: (exchange: (request: string) => Promise<string>) => Promise<void>;
}

export function command(
  program: string,
  args: string[],
  options: CommandOptions = {},
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const ownsGroup = process.platform !== "win32" && process.env.FOUNDRY_COMMAND_GROUP !== "1";
    const child = spawn(program, args, {
      detached: ownsGroup,
      cwd: options.cwd,
      env: { ...process.env, ...options.env, FOUNDRY_COMMAND_GROUP: "1" },
      stdio: [
        options.interact ? "pipe" : "ignore",
        options.capture || options.interact ? "pipe" : (commandLog.getStore() ?? "inherit"),
        commandLog.getStore() ?? "inherit",
      ],
    });

    let output = "";
    if (!options.interact) {
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
    }

    const terminate = (signal: NodeJS.Signals) => {
      if (!ownsGroup) child.kill(signal);
      else if (child.pid) {
        try {
          process.kill(-child.pid, signal);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "EPERM") child.kill(signal);
          else if (code !== "ESRCH") throw error;
        }
      }
    };

    let interactionError: unknown;
    const interaction = options.interact
      ? (async () => {
          const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
          try {
            await options.interact!(async (request) => {
              child.stdin!.write(`${request}\n`);
              const line = await lines.next();
              if (line.done) throw new Error(`${program} closed its IPC response stream early`);
              return line.value;
            });
          } catch (error) {
            interactionError = error;
            terminate("SIGKILL");
          } finally {
            child.stdin!.end();
          }
        })()
      : Promise.resolve();

    child.stdin?.on("error", (error) => {
      interactionError ??= error;
    });

    let cancelled: CommandCancelledError | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const interrupt = (signal: NodeJS.Signals) => {
      if (cancelled) {
        terminate("SIGKILL");
        return;
      }
      cancelled = new CommandCancelledError(signal);
      terminate("SIGTERM");
      escalation = setTimeout(() => terminate("SIGKILL"), 1000);
      escalation.unref();
    };

    const cleanupListeners = () => {
      if (escalation) clearTimeout(escalation);
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
    };

    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    child.once("error", (err) => {
      cleanupListeners();
      rejectPromise(err);
    });
    child.once("close", async (code, signal) => {
      await interaction;
      if (cancelled) terminate("SIGKILL");
      cleanupListeners();
      if (cancelled) rejectPromise(cancelled);
      else if (interactionError) rejectPromise(interactionError);
      else if (code === 0) resolvePromise(output.trim());
      else {
        if (output) diagnostic(output.trimEnd());
        rejectPromise(new Error(`${program} exited with ${signal ?? code}`));
      }
    });
  });
}
