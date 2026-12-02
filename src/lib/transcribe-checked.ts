import { formatTranscript } from "./format";
import { askText } from "./kie";
import { padAudioStart } from "./audio-pad";
import { getElevenLabsKey, scribeTranscribe } from "./elevenlabs-stt";
import { OpenAiError, transcribe } from "./openai";

/** Le plus juste mot à mot chez OpenAI. */
export const PRECISE_MODEL = "gpt-4o-transcribe";
/** Le contrôleur : moins fin, mais il ne saute presque jamais de phrase. */
export const CHECK_MODEL = "whisper-1";

const MERGE_SYSTEM = `Tu reçois plusieurs transcriptions automatiques du MÊME audio, faites par des moteurs différents.
A est la plus fiable : c'est ta base. Les autres (B, C) servent de contrôle : chaque moteur peut sauter une phrase entière (souvent la toute première) ou un passage.

Ta tâche : rendre la transcription COMPLÈTE, sans aucune phrase manquante.
- Tu pars de A, mot pour mot. Tu ne reformules rien, tu ne corriges ni la grammaire ni les tics de langage.
- Toute phrase ou tout passage présent dans B ou C et absent de A, tu l'insères à sa place exacte, dans la langue d'origine, avec les mots du moteur qui l'a entendu.
- Exception : les formules de fin inventées par les moteurs sur un silence ou de la musique (« Thanks for watching », « Merci d'avoir regardé », « Sous-titres réalisés par… », « Subscribe ») ne sont insérées que si au moins deux transcriptions les contiennent.
- Quand les transcriptions disent la même chose avec des mots légèrement différents, tu gardes la version de A.
- Pas de traduction, pas de titre, pas de commentaire, pas de guillemets autour du texte.
Tu ne réponds QUE par la transcription finale.`;

const count = (t: string) => (t.match(/[\p{L}\p{N}']+/gu) ?? []).length;

/** Mots de `b` (en séquences de 3) absents de `a` : mesure de ce que A a raté. */
function missingShare(a: string, b: string): number {
  const norm = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const wa = norm(a);
  const wb = norm(b);
  if (wb.length < 3) return 0;
  const grams = new Set<string>();
  for (let i = 0; i + 2 < wa.length; i++) grams.add(`${wa[i]} ${wa[i + 1]} ${wa[i + 2]}`);
  let missing = 0;
  let total = 0;
  for (let i = 0; i + 2 < wb.length; i++) {
    total++;
    if (!grams.has(`${wb[i]} ${wb[i + 1]} ${wb[i + 2]}`)) missing++;
  }
  return total ? missing / total : 0;
}

/**
 * Plus longue suite de mots de B absente de A. Les écarts de formulation
 * entre modèles donnent des trous courts et épars ; une phrase sautée donne
 * une longue suite d'un seul tenant, même dans une vidéo de vingt minutes.
 */
function longestMissingRun(a: string, b: string): number {
  const norm = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const wa = norm(a);
  const wb = norm(b);
  const grams = new Set<string>();
  for (let i = 0; i + 2 < wa.length; i++) grams.add(`${wa[i]} ${wa[i + 1]} ${wa[i + 2]}`);
  let run = 0;
  let best = 0;
  for (let i = 0; i + 2 < wb.length; i++) {
    run = grams.has(`${wb[i]} ${wb[i + 1]} ${wb[i + 2]}`) ? 0 : run + 1;
    best = Math.max(best, run);
  }
  return best;
}

/** Vrai quand le début de B (sa première phrase) n'apparaît pas dans A. */
function startMissing(a: string, b: string): boolean {
  const first = (b.match(/^[^.!?\n]{8,}?[.!?\n]/)?.[0] ?? b.slice(0, 80)).toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  if (first.length < 3) return false;
  const head = new Set((a.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []).slice(0, first.length + 25));
  const found = first.filter((w) => head.has(w)).length;
  return found / first.length < 0.6;
}

/** Vrai quand `other` contient un passage que `base` n'a pas. */
function hasGap(base: string, other: string): boolean {
  return startMissing(base, other) || missingShare(base, other) >= 0.12 || longestMissingRun(base, other) >= 6 || count(base) < count(other) * 0.92;
}

interface Take {
  text: string;
  language: string;
  model: string;
}

/**
 * Transcription contrôlée : aucune phrase ne doit manquer.
 *
 * Trois moteurs tournent en parallèle sur le même audio, précédé d'une
 * seconde de silence (lib/audio-pad) : ElevenLabs Scribe (le plus complet,
 * au niveau de TurboScribe), gpt-4o-transcribe et whisper-1. Le premier qui
 * répond dans cet ordre sert de base. Si un autre moteur a entendu le début
 * ou un passage que la base n'a pas, un modèle texte fusionne : la base reste
 * mot pour mot, les phrases manquantes sont réinsérées à leur place. Si la
 * fusion échoue ou paraît incomplète, on garde la plus longue transcription.
 */
export async function transcribeChecked(
  data: ArrayBuffer,
  filename: string,
  opts: { prompt?: string; setStep?: (s: string) => void } = {},
): Promise<Take> {
  const step = opts.setStep ?? (() => {});

  // Silence de tête une seule fois pour les trois moteurs.
  const padded = await padAudioStart(data, filename);
  const audio = padded ?? { data, filename };
  const isPadded = Boolean(padded);

  const runs = await Promise.allSettled([
    getElevenLabsKey()
      ? scribeTranscribe(audio.data, audio.filename).then((r) => ({ ...r, model: `ElevenLabs ${r.model}` }))
      : Promise.reject(new OpenAiError("ElevenLabs non configuré", 401)),
    transcribe(audio.data, audio.filename, { model: PRECISE_MODEL, prompt: opts.prompt, padded: isPadded }).then((r) => ({ ...r, model: PRECISE_MODEL })),
    transcribe(audio.data, audio.filename, { model: CHECK_MODEL, prompt: opts.prompt, padded: isPadded }).then((r) => ({ ...r, model: CHECK_MODEL })),
  ]);

  const takes: Take[] = runs.flatMap((r) => (r.status === "fulfilled" && r.value.text.trim() ? [r.value] : []));
  if (!takes.length) {
    // Le message le plus parlant : celui d'OpenAI (clé, taille, aucune parole).
    const errs = runs.map((r) => (r.status === "rejected" ? (r.reason as Error) : null));
    throw errs[1] ?? errs[2] ?? errs[0] ?? new OpenAiError("Transcription impossible.", 502);
  }
  // gpt-4o-transcribe dit « aucune parole » et seul whisper répond : c'est une hallucination sur de la musique.
  const preciseRun = runs[1];
  if (preciseRun.status === "rejected" && (preciseRun.reason as OpenAiError).code === 422 && takes.length === 1 && takes[0].model === CHECK_MODEL) {
    throw preciseRun.reason;
  }

  const [base, ...others] = takes;
  const language = takes.find((t) => t.language)?.language ?? "";
  const missing = others.filter((o) => hasGap(base.text, o.text));
  if (!missing.length) return { text: base.text, language, model: base.model };

  step(`Contrôle : ${missing.map((m) => m.model).join(" et ")} a entendu un passage absent de ${base.model}, fusion…`);
  const longest = takes.reduce((a, b) => (count(b.text) > count(a.text) ? b : a));
  const letters = ["B", "C"];
  try {
    const prompt = [`A (${base.model}) :\n${base.text}`, ...others.map((o, i) => `${letters[i]} (${o.model}) :\n${o.text}`)].join("\n\n---\n\n");
    const merged = (await askText(prompt, MERGE_SYSTEM, 16000)).trim().replace(/^```[a-z]*\n?|```$/g, "").trim();
    // Garde-fou : la fusion couvre au moins la base, et comble les trous repérés.
    const ok =
      merged &&
      count(merged) >= count(base.text) * 0.98 &&
      missing.every((m) => longestMissingRun(merged, m.text) < 6 || longestMissingRun(merged, m.text) < longestMissingRun(base.text, m.text));
    if (ok) {
      return { text: formatTranscript(merged), language, model: `${base.model} + ${missing.map((m) => m.model).join(" + ")} (phrases manquantes réinsérées)` };
    }
  } catch {
    /* fusion impossible : on garde la plus complète */
  }
  return { text: longest.text, language, model: `${longest.model} (la plus complète)` };
}
