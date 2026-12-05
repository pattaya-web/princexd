import { formatTranscript } from "./format";
import { askText } from "./kie";
import { padAudioStart } from "./audio-pad";
import { getElevenLabsKey, scribeTranscribe } from "./elevenlabs-stt";
import { OpenAiError, transcribe } from "./openai";

/** Le plus juste mot à mot chez OpenAI. */
export const PRECISE_MODEL = "gpt-4o-transcribe";
/** Le contrôleur : moins fin, mais il ne saute presque jamais de phrase. */
export const CHECK_MODEL = "whisper-1";

const MERGE_SYSTEM = `Tu reçois trois transcriptions automatiques du MÊME audio, faites par trois moteurs différents.
A (ElevenLabs Scribe) est la plus fiable : c'est ta base, mot pour mot.
B et C sont des contrôles. Ils peuvent aussi INVENTER des phrases qui n'ont jamais été dites (sur un silence, une musique, un bruit) : une phrase présente dans un seul des deux n'est donc PAS une preuve.

Ta tâche : rendre la transcription complète, sans phrase manquante et sans phrase inventée.
- Tu pars de A, mot pour mot. Tu ne reformules rien, tu ne corriges ni la grammaire ni les tics de langage.
- Un passage absent de A n'est inséré QUE s'il est présent à la fois dans B ET dans C (même sens, à la même place). Tu l'insères à sa place exacte, dans la langue d'origine, avec les mots de B.
- Un passage présent dans un seul des contrôles (B ou C) est ignoré.
- Quand les transcriptions disent la même chose avec des mots légèrement différents, tu gardes la version de A.
- Pas de traduction, pas de titre, pas de commentaire, pas de guillemets autour du texte.
Tu ne réponds QUE par la transcription finale.`;

const count = (t: string) => (t.match(/[\p{L}\p{N}']+/gu) ?? []).length;

const words = (t: string) =>
  t
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .match(/[\p{L}\p{N}']+/gu) ?? [];

function trigrams(w: string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 2 < w.length; i++) out.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
  return out;
}

/** Part des séquences de 3 mots de `b` absentes de `a` (0 = mêmes mots, 1 = rien en commun). */
function missingShare(a: string, b: string): number {
  const ga = trigrams(words(a));
  const gb = [...trigrams(words(b))];
  return gb.length ? gb.filter((g) => !ga.has(g)).length / gb.length : 0;
}

/**
 * Plus longue suite de mots de B absente de A mais présente dans C : un
 * passage que la base a sauté et que DEUX autres moteurs ont entendu. Un
 * moteur seul peut inventer une phrase entière sur un silence ou une musique
 * (gpt-4o-transcribe a sorti « Le secteur du digital est en pleine expansion »
 * sur une vidéo qui ne le disait pas, 2026-12-05) : sans second témoin, rien
 * n'est ajouté.
 */
function corroboratedGap(a: string, b: string, c: string): number {
  const ga = trigrams(words(a));
  const gc = trigrams(words(c));
  const wb = words(b);
  let run = 0;
  let best = 0;
  for (let i = 0; i + 2 < wb.length; i++) {
    const g = `${wb[i]} ${wb[i + 1]} ${wb[i + 2]}`;
    run = !ga.has(g) && gc.has(g) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

/** Vrai quand le début de B (sa première phrase) n'apparaît pas au début de A. */
function startMissing(a: string, b: string): boolean {
  const first = words(b.match(/^[^.!?\n]{8,}?[.!?\n]/)?.[0] ?? b.slice(0, 80));
  if (first.length < 3) return false;
  const head = new Set(words(a).slice(0, first.length + 25));
  return first.filter((w) => head.has(w)).length / first.length < 0.6;
}

/**
 * Vrai quand la base a raté un passage que B et C ont entendu tous les deux.
 *
 * Un mot entendu autrement (« un mec qui faisait » contre « un matrix ») ne
 * compte pas : la base n'est pas plus courte. Une phrase sautée, si : il
 * manque à la base au moins quelques mots par rapport aux deux contrôles.
 */
function baseMissesCorroborated(base: string, b: string, c: string): boolean {
  const shorter = count(base) <= Math.min(count(b), count(c)) - 4;
  if (!shorter) return false;
  // Première phrase sautée : B la dit, C aussi, la base non.
  if (startMissing(base, b) && !startMissing(c, b)) return true;
  if (startMissing(base, c) && !startMissing(b, c)) return true;
  // Une suite d'au moins 6 mots (4 séquences de 3) entendue par les deux contrôles.
  if (corroboratedGap(base, b, c) >= 4 || corroboratedGap(base, c, b) >= 4) return true;
  // Base tronquée : les deux contrôles, d'accord entre eux, sont bien plus longs.
  return count(base) < Math.min(count(b), count(c)) * 0.75 && missingShare(b, c) < 0.4;
}

interface Take {
  text: string;
  language: string;
  model: string;
}

/**
 * Transcription contrôlée : aucune phrase manquante, aucune phrase inventée.
 *
 * Trois moteurs tournent en parallèle sur le même audio, précédé d'une
 * seconde de silence (lib/audio-pad) : ElevenLabs Scribe v2 (le plus juste et
 * le plus complet, au niveau de TurboScribe), gpt-4o-transcribe et whisper-1.
 * Scribe est la base, mot pour mot. Les deux autres ne servent que de
 * témoins : un passage absent de la base n'est réinséré que si les DEUX l'ont
 * entendu. En cas de doute ou d'échec de la fusion, on rend la base telle
 * quelle, jamais la transcription la plus longue (qui peut être inventée).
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
    // Sans lexique : whisper-1 a tendance à recracher les mots de la consigne
    // (« Comment créer un tunnel de vente » sur une vidéo qui n'en parlait pas).
    transcribe(audio.data, audio.filename, { model: CHECK_MODEL, padded: isPadded }).then((r) => ({ ...r, model: CHECK_MODEL })),
  ]);

  const takes: Take[] = runs.flatMap((r) => (r.status === "fulfilled" && r.value.text.trim() ? [r.value] : []));
  if (!takes.length) {
    // Le message le plus parlant : celui d'ElevenLabs ou d'OpenAI (clé, taille, aucune parole).
    const errs = runs.map((r) => (r.status === "rejected" ? (r.reason as Error) : null));
    throw errs[0] ?? errs[1] ?? errs[2] ?? new OpenAiError("Transcription impossible.", 502);
  }
  // Scribe dit « aucune parole » : un moteur OpenAI seul qui répond invente sur la musique.
  const scribeRun = runs[0];
  if (scribeRun.status === "rejected" && (scribeRun.reason as { code?: number }).code === 422 && takes.length < 3) {
    throw scribeRun.reason;
  }

  const [base, b, c] = takes;
  const language = takes.find((t) => t.language)?.language ?? "";
  if (!b || !c || !baseMissesCorroborated(base.text, b.text, c.text)) {
    return { text: base.text, language, model: base.model };
  }

  step(`Contrôle : ${b.model} et ${c.model} ont entendu un passage absent de ${base.model}, fusion…`);
  try {
    const prompt = [`A (${base.model}) :\n${base.text}`, `B (${b.model}) :\n${b.text}`, `C (${c.model}) :\n${c.text}`].join("\n\n---\n\n");
    const merged = (await askText(prompt, MERGE_SYSTEM, 16000)).trim().replace(/^```[a-z]*\n?|```$/g, "").trim();
    // Garde-fous : la fusion garde les mots de la base (elle ne fait qu'ajouter),
    // elle est plus longue, et n'ajoute pas plus que ce que les contrôles ont entendu.
    const ok =
      merged &&
      count(merged) > count(base.text) &&
      count(merged) <= Math.max(count(b.text), count(c.text)) * 1.05 &&
      missingShare(merged, base.text) < 0.02;
    if (ok) {
      return { text: formatTranscript(merged), language, model: `${base.model}, phrases manquantes réinsérées (confirmées par ${b.model} et ${c.model})` };
    }
  } catch {
    /* fusion impossible : la base reste la référence */
  }
  return { text: base.text, language, model: base.model };
}
