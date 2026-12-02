import { execFile } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";

const run = promisify(execFile);

/** Silence ajouté devant la parole, en millisecondes. */
const LEAD_SILENCE_MS = 1000;

/**
 * Piste audio seule (m4a mono), précédée d'une seconde de silence.
 *
 * gpt-4o-transcribe et gpt-4o-mini-transcribe sautent la première phrase quand
 * la parole démarre dès la première milliseconde du fichier (constaté sur un
 * reel qui commence par « How to fix society » : transcription partie de la
 * deuxième phrase). Le silence en tête leur laisse le temps d'accrocher.
 *
 * Renvoie null si ffmpeg échoue : on transcrit alors le fichier d'origine.
 */
export async function padAudioStart(
  data: ArrayBuffer,
  filename: string,
): Promise<{ data: ArrayBuffer; filename: string } | null> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "princexd-pad-"));
  const ext = path.extname(filename).toLowerCase().replace(/[^.a-z0-9]/g, "") || ".mp4";
  const source = path.join(dir, `source${ext}`);
  const target = path.join(dir, "padded.m4a");
  try {
    await fs.writeFile(source, Buffer.from(data));
    await run(
      "ffmpeg",
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-i", source,
        "-vn", "-ac", "1",
        "-af", `adelay=${LEAD_SILENCE_MS}:all=1`,
        "-c:a", "aac", "-b:a", "64k",
        target,
      ],
      { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const buf = await fs.readFile(target);
    if (!buf.byteLength) return null;
    return {
      data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
      filename: "audio.m4a",
    };
  } catch (e) {
    console.warn(`[transcription] silence de tête impossible, fichier d'origine envoyé : ${(e as Error).message.slice(0, 160)}`);
    return null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
