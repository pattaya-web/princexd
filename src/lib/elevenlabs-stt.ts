import { getSettings } from "./db";

/**
 * Transcription ElevenLabs Scribe (POST /v1/speech-to-text).
 *
 * Moteur principal de la transcription contrôlée (lib/transcribe-checked) :
 * c'est celui qui rate le moins de phrases, au niveau de TurboScribe.
 * Clé : ELEVENLABS_API_KEY, sinon celle des Réglages.
 */

const BASE = "https://api.elevenlabs.io/v1/speech-to-text";
/** Le plus récent d'abord ; scribe_v1 si le compte n'a pas encore le v2. */
const MODELS = ["scribe_v2", "scribe_v1"];

export class ScribeError extends Error {
  code: number;
  constructor(message: string, code = 500) {
    super(message);
    this.code = code;
  }
}

export function getElevenLabsKey(): string {
  return process.env.ELEVENLABS_API_KEY?.trim() || (getSettings().elevenLabsApiKey ?? "").trim();
}

export async function scribeTranscribe(
  data: ArrayBuffer,
  filename: string,
): Promise<{ text: string; language: string; model: string }> {
  const key = getElevenLabsKey();
  if (!key) throw new ScribeError("Aucune clé ElevenLabs configurée.", 401);

  let last: ScribeError | null = null;
  for (const model of MODELS) {
    const form = new FormData();
    form.append("file", new Blob([data], { type: "audio/mp4" }), filename);
    form.append("model_id", model);
    // Pas de « (rires) », « (musique) » dans le texte : uniquement ce qui est dit.
    form.append("tag_audio_events", "false");

    let res: Response;
    try {
      res = await fetch(BASE, {
        method: "POST",
        headers: { "xi-api-key": key },
        body: form,
        cache: "no-store",
        signal: AbortSignal.timeout(240_000),
      });
    } catch (e) {
      throw new ScribeError(`Impossible de joindre ElevenLabs : ${(e as Error).message}`, 504);
    }

    const raw = await res.text();
    if (!res.ok) {
      last = new ScribeError(`Erreur ElevenLabs (HTTP ${res.status}) : ${raw.slice(0, 200)}`, res.status);
      // Modèle inconnu du compte : on tente le suivant. Toute autre erreur est définitive.
      if ((res.status === 400 || res.status === 422) && /model/i.test(raw)) continue;
      throw last;
    }

    let json: { text?: string; language_code?: string };
    try {
      json = JSON.parse(raw) as typeof json;
    } catch {
      throw new ScribeError(`Réponse ElevenLabs illisible : ${raw.slice(0, 200)}`, 502);
    }
    const text = (json.text ?? "").trim();
    if (!text) throw new ScribeError("ElevenLabs n'a renvoyé aucun texte : la vidéo n'a peut-être pas de parole.", 422);
    return { text, language: json.language_code ?? "", model };
  }
  throw last ?? new ScribeError("Aucun modèle ElevenLabs disponible.", 502);
}
