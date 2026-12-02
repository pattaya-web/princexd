import { formatTranscript } from "./format";
import { askText } from "./kie";
import { OpenAiError, transcribe } from "./openai";

/** Le plus juste mot à mot chez OpenAI. */
export const PRECISE_MODEL = "gpt-4o-transcribe";
/** Le contrôleur : moins fin, mais il ne saute presque jamais de phrase. */
export const CHECK_MODEL = "whisper-1";

const MERGE_SYSTEM = `Tu reçois deux transcriptions automatiques du MÊME audio.
A vient du modèle le plus précis mais il lui arrive de sauter une phrase entière (souvent la toute première) ou un passage.
B vient d'un second modèle, moins précis sur les mots, mais qui ne saute presque rien.

Ta tâche : rendre la transcription complète.
- Tu pars de A, mot pour mot. Tu ne reformules rien, tu ne corriges ni la grammaire ni les tics de langage.
- Toute phrase ou tout passage présent dans B et absent de A, tu l'insères à sa place exacte, dans la langue d'origine, avec les mots de B.
- Si A contient un passage absent de B, tu le gardes.
- Quand A et B disent la même chose avec des mots légèrement différents, tu gardes la version de A.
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

/**
 * Transcription contrôlée : aucune phrase ne doit manquer.
 *
 * Les deux modèles tournent en parallèle sur le même audio (déjà précédé
 * d'une seconde de silence, voir lib/audio-pad). Si le texte précis a raté
 * le début ou un passage que whisper a entendu, un modèle texte fusionne les
 * deux : la base reste le texte précis, les phrases manquantes sont
 * réinsérées à leur place. Si la fusion échoue ou paraît incomplète, on garde
 * la plus longue des deux transcriptions.
 */
export async function transcribeChecked(
  data: ArrayBuffer,
  filename: string,
  opts: { prompt?: string; setStep?: (s: string) => void } = {},
): Promise<{ text: string; language: string; model: string }> {
  const step = opts.setStep ?? (() => {});
  const [precise, check] = await Promise.allSettled([
    transcribe(data, filename, { model: PRECISE_MODEL, prompt: opts.prompt }),
    transcribe(data, filename, { model: CHECK_MODEL, prompt: opts.prompt }),
  ]);

  if (precise.status === "rejected") {
    const err = precise.reason as OpenAiError;
    // Clé refusée, fichier trop lourd ou aucune parole : whisper ne fera pas mieux.
    if ([401, 413, 422].includes(err.code) || check.status === "rejected") throw err;
    return { text: check.value.text, language: check.value.language, model: CHECK_MODEL };
  }
  if (check.status === "rejected") {
    return { text: precise.value.text, language: precise.value.language, model: PRECISE_MODEL };
  }

  const a = precise.value.text;
  const b = check.value.text;
  const language = precise.value.language || check.value.language;
  const gaps = missingShare(a, b);
  const startGap = startMissing(a, b);

  // Les deux disent la même chose : rien n'a été sauté.
  // 6 trigrammes manquants d'affilée ≈ 8 mots qu'A n'a pas : une phrase sautée.
  if (!startGap && gaps < 0.12 && longestMissingRun(a, b) < 6 && count(a) >= count(b) * 0.92) {
    return { text: a, language, model: PRECISE_MODEL };
  }

  step("Contrôle : le modèle précis a sauté un passage, fusion des deux transcriptions…");
  const longest = count(a) >= count(b) ? { text: a, model: PRECISE_MODEL } : { text: b, model: CHECK_MODEL };
  try {
    const merged = (
      await askText(`A :\n${a}\n\n---\n\nB :\n${b}`, MERGE_SYSTEM, 12000)
    ).trim().replace(/^```[a-z]*\n?|```$/g, "").trim();
    // Garde-fou : la fusion doit couvrir au moins les deux textes.
    if (merged && count(merged) >= Math.max(count(a), count(b)) * 0.95 && missingShare(merged, b) <= gaps) {
      return { text: formatTranscript(merged), language, model: `${PRECISE_MODEL} + ${CHECK_MODEL} (phrases manquantes réinsérées)` };
    }
  } catch {
    /* fusion impossible : on garde la plus complète */
  }
  return { text: longest.text, language, model: `${longest.model} (le plus complet des deux)` };
}
