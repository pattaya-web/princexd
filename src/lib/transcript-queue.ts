"use client";

import { api } from "./client";
import { extractAudioWav } from "./audio-extract-client";
import { formatBytes, uploadFile } from "./upload-client";

/**
 * File d'attente de la page Transcript, hors de React.
 *
 * Avant (2026-12-05) la file vivait dans la page : aller voir une autre page
 * de l'outil pendant les 1 à 3 minutes de traitement tuait tout, et au
 * retour les vidéos étaient marquées « interrompu ». Ici, la file survit à la
 * navigation dans l'outil ; l'état est recopié dans le navigateur
 * (localStorage) et une transcription déjà lancée côté serveur reprend même
 * après un rechargement (on garde l'identifiant de la tâche).
 */

export interface Result {
  text: string;
  language: "fr" | "en" | "autre";
  model: string;
  sizeMb: number;
}

export interface Item {
  id: string;
  name: string;
  size: number;
  state: "waiting" | "working" | "done" | "error";
  step?: string;
  error?: string;
  result?: Result;
  translation?: string;
  translating?: boolean;
  /** Tâche de transcription côté serveur : de quoi reprendre après un rechargement. */
  jobId?: string;
  /** Tâche de traduction côté serveur. */
  translateJobId?: string;
}

const KEY = "princexd:transcripts";
const OLD_KEY = "princexd:transcript";
const AUTO_KEY = "princexd:transcript-auto-fr";
/** Vidéos traitées en même temps : le son seul est léger, les cinq partent ensemble. */
const PARALLEL = 5;

let items: Item[] = [];
let autoFr = true;
let started = false;
const files = new Map<string, File>();
const queue: string[] = [];
let running = 0;
const listeners = new Set<() => void>();

function emit() {
  try {
    localStorage.setItem(KEY, JSON.stringify(items));
  } catch {
    /* sans conséquence */
  }
  for (const fn of listeners) fn();
}

function patch(id: string, p: Partial<Item>) {
  items = items.map((i) => (i.id === id ? { ...i, ...p } : i));
  emit();
}

const find = (id: string) => items.find((i) => i.id === id);

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export const getItems = () => items;
const EMPTY: Item[] = [];
export const getServerItems = () => EMPTY;
export const getAutoFr = () => autoFr;
export const getServerAutoFr = () => true;

export function setAutoFr(on: boolean) {
  autoFr = on;
  try {
    localStorage.setItem(AUTO_KEY, on ? "1" : "0");
  } catch {
    /* sans conséquence */
  }
  emit();
}

/** Vidéos encore à envoyer : les perdre en fermant l'onglet, il faut le dire. */
export const hasUnsentFiles = () => items.some((i) => files.has(i.id) && (i.state === "waiting" || (i.state === "working" && !i.jobId)));

/** Suit une tâche de fond jusqu'au résultat ; tolère les 502 passagers de Cloudflare. */
async function followJob<T>(jobId: string, onStep: (step: string, elapsed: number) => void): Promise<T> {
  let failures = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    const res = await fetch(`/api/transcript?job=${encodeURIComponent(jobId)}`, { cache: "no-store" }).catch(() => null);
    const body = res ? ((await res.json().catch(() => null)) as { status?: string; step?: string; elapsed?: number; result?: T; error?: string } | null) : null;
    if (!res || (res.status >= 500 && body?.status !== "error")) {
      if (++failures > 20) throw new Error(res ? `Erreur ${res.status}` : "connexion perdue");
      continue;
    }
    if (!res.ok || !body) throw new Error(body?.error ?? `Erreur ${res.status}`);
    failures = 0;
    if (body.status === "done" && body.result) return body.result;
    onStep(body.step ?? "", body.elapsed ?? 0);
  }
}

async function followTranslation(id: string, jobId: string) {
  try {
    const out = await followJob<{ text: string }>(jobId, (step, s) => patch(id, { step: `${step} ${s} s` }));
    patch(id, { translation: out.text, translating: false, translateJobId: undefined, step: undefined });
  } catch (e) {
    patch(id, { translating: false, translateJobId: undefined, step: `Traduction impossible : ${(e as Error).message}` });
  }
}

export async function translate(id: string) {
  const text = find(id)?.result?.text;
  if (!text) return;
  patch(id, { translating: true, step: "Traduction en français…" });
  try {
    const { jobId } = await api<{ jobId: string }>("/api/transcript", { method: "POST", body: JSON.stringify({ action: "translate", text }) });
    patch(id, { translateJobId: jobId });
    await followTranslation(id, jobId);
  } catch (e) {
    patch(id, { translating: false, step: `Traduction impossible : ${(e as Error).message}` });
  }
}

async function followTranscription(id: string, jobId: string) {
  const result = await followJob<Result>(jobId, (step, s) => patch(id, { step: `${step} ${s} s` }));
  files.delete(id);
  patch(id, { state: "done", result, jobId: undefined, step: undefined });
  if (autoFr && result.language !== "fr") await translate(id);
}

/** Une seule extraction à la fois : décoder cinq vidéos d'un coup sature la mémoire de l'onglet. */
let decoding: Promise<unknown> = Promise.resolve();
function extractInTurn(file: File): Promise<File | null> {
  const run = decoding.then(() => extractAudioWav(file));
  decoding = run.catch(() => null);
  return run;
}

async function runItem(id: string) {
  const file = files.get(id);
  if (!file) return;
  patch(id, { state: "working", step: "Extraction du son de la vidéo…", error: undefined });
  try {
    // Le son seul (quelques Mo) plutôt que la vidéo entière ; sinon la vidéo telle quelle.
    const audio = file.type.startsWith("audio/") && file.size < 25 * 1024 * 1024 ? null : await extractInTurn(file);
    const toSend = audio ?? file;
    const label = audio ? `Envoi du son (${formatBytes(toSend.size)})` : `Envoi de la vidéo (${formatBytes(toSend.size)})`;
    patch(id, { step: `${label}… 0 %` });
    const up = await uploadFile(toSend, (f, note) => patch(id, { step: note ? `${label} : ${note}` : `${label}… ${Math.round(f * 100)} %` }));
    patch(id, { step: "Son reçu, lancement de la transcription…" });
    const { jobId } = await api<{ jobId: string }>("/api/transcript", { method: "POST", body: JSON.stringify({ url: up.url }) });
    patch(id, { jobId });
    await followTranscription(id, jobId);
  } catch (e) {
    patch(id, { state: "error", error: (e as Error).message, jobId: undefined, step: undefined });
  }
}

function pump() {
  while (running < PARALLEL && queue.length) {
    const id = queue.shift()!;
    if (!files.has(id)) continue;
    running++;
    void runItem(id).finally(() => {
      running--;
      pump();
    });
  }
}

export function add(picked: File[]) {
  const fresh: Item[] = picked.map((f) => {
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    files.set(id, f);
    return { id, name: f.name, size: f.size, state: "waiting" };
  });
  // Les plus récentes en haut ; traitées dans l'ordre où elles ont été choisies.
  items = [...fresh, ...items];
  emit();
  queue.push(...fresh.map((i) => i.id));
  pump();
}

/** Faux si le fichier n'est plus en mémoire (page rechargée). */
export function retry(id: string): boolean {
  if (!files.has(id)) return false;
  patch(id, { state: "waiting", error: undefined });
  queue.push(id);
  pump();
  return true;
}

export function remove(id: string) {
  files.delete(id);
  const q = queue.indexOf(id);
  if (q >= 0) queue.splice(q, 1);
  items = items.filter((i) => i.id !== id);
  emit();
}

/**
 * Première ouverture de la page dans cet onglet : relit l'état enregistré et
 * reprend le suivi des tâches serveur encore en cours.
 */
export function start() {
  if (started || typeof window === "undefined") return;
  started = true;
  try {
    const auto = localStorage.getItem(AUTO_KEY);
    if (auto !== null) autoFr = auto === "1";
    const raw = localStorage.getItem(KEY);
    if (raw) {
      items = (JSON.parse(raw) as Item[]).map((i) => {
        if (i.state === "done") return i.translating && !i.translateJobId ? { ...i, translating: false, step: undefined } : i;
        if (i.state === "error") return i;
        if (i.state === "working" && i.jobId) return i;
        return { ...i, state: "error" as const, step: undefined, error: "Envoi coupé par la fermeture ou le rechargement de la page : redépose la vidéo." };
      });
    } else {
      // Ancienne page à une seule vidéo : on reprend son dernier résultat.
      const old = localStorage.getItem(OLD_KEY);
      if (old) {
        const s = JSON.parse(old) as { name: string; result: Result; translation?: string };
        items = [{ id: "ancien", name: s.name, size: 0, state: "done", result: s.result, translation: s.translation }];
      }
    }
  } catch {
    /* navigateur sans stockage : on repart de zéro */
  }
  emit();
  for (const i of items) {
    if (i.state === "working" && i.jobId) {
      const jobId = i.jobId;
      void followTranscription(i.id, jobId).catch((e) =>
        patch(i.id, { state: "error", jobId: undefined, step: undefined, error: `${(e as Error).message} : redépose la vidéo.` }),
      );
    } else if (i.translating && i.translateJobId) {
      void followTranslation(i.id, i.translateJobId);
    }
  }
  window.addEventListener("beforeunload", (e) => {
    if (!hasUnsentFiles()) return;
    e.preventDefault();
    e.returnValue = "";
  });
}
