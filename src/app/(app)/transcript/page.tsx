"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/client";
import { formatBytes, takeFiles, uploadFile } from "@/lib/upload-client";
import { Card, InfoNote, PageHeader, useToast } from "@/components/ui";

/**
 * Transcript.
 *
 * On dépose une ou plusieurs vidéos (mp4, mov, ou un simple audio) : chacune
 * ressort en texte complet, mot pour mot, mis en paragraphes, puis traduite
 * en français si elle n'y est pas déjà (case cochée par défaut). Les vidéos
 * passent deux par deux ; les résultats restent dans le navigateur pour ne
 * pas les perdre sur un rechargement.
 *
 * Tout ce qui est long (transcription, traduction) tourne en tâche de fond
 * côté serveur ; la page suit l'avancement toutes les 3 s.
 */

const KEY = "princexd:transcripts";
const OLD_KEY = "princexd:transcript";
const AUTO_KEY = "princexd:transcript-auto-fr";
/** Vidéos traitées en même temps : au-delà, l'envoi sature la connexion. */
const PARALLEL = 2;

interface Result {
  text: string;
  language: "fr" | "en" | "autre";
  model: string;
  sizeMb: number;
}

interface Item {
  id: string;
  name: string;
  size: number;
  state: "waiting" | "working" | "done" | "error";
  step?: string;
  error?: string;
  result?: Result;
  translation?: string;
  translating?: boolean;
}

const ACCEPT = /\.(mp4|mov|m4v|webm|mkv|avi|mp3|m4a|wav|aac|ogg)$/i;
const isMedia = (f: File) => ACCEPT.test(f.name) || f.type.startsWith("video/") || f.type.startsWith("audio/");

/** Suit une tâche de fond jusqu'au résultat ; tolère les 502 passagers de Cloudflare. */
async function followJob<T>(jobId: string, onStep: (step: string, elapsed: number) => void): Promise<T> {
  let failures = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    const res = await fetch(`/api/transcript?job=${encodeURIComponent(jobId)}`, { cache: "no-store" }).catch(() => null);
    const body = res ? ((await res.json().catch(() => null)) as { status?: string; step?: string; elapsed?: number; result?: T; error?: string } | null) : null;
    if (!res || (res.status >= 500 && body?.status !== "error")) {
      if (++failures > 10) throw new Error(res ? `Erreur ${res.status}` : "connexion perdue");
      continue;
    }
    if (!res.ok || !body) throw new Error(body?.error ?? `Erreur ${res.status}`);
    failures = 0;
    if (body.status === "done" && body.result) return body.result;
    onStep(body.step ?? "", body.elapsed ?? 0);
  }
}

function download(name: string, text: string) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const baseName = (name: string) => name.replace(/\.[^.]+$/, "");
const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
const langLabel = (l: Result["language"]) => (l === "en" ? "anglais" : l === "fr" ? "français" : "langue à vérifier");

/** Tout le lot en un seul texte : titre de la vidéo, transcript, traduction. */
function bundle(items: Item[]): string {
  return items
    .filter((i) => i.result)
    .map((i) => {
      const parts = [`=== ${baseName(i.name)} ===`, "", i.result!.text];
      if (i.translation) parts.push("", "--- Traduction française ---", "", i.translation);
      return parts.join("\n");
    })
    .join("\n\n\n");
}

export default function TranscriptPage() {
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [autoFr, setAutoFr] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const files = useRef(new Map<string, File>());
  const running = useRef(0);
  const autoFrRef = useRef(autoFr);
  autoFrRef.current = autoFr;

  useEffect(() => {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) {
        // Une tâche coupée par un rechargement ne reprendra pas : on le dit.
        const list = (JSON.parse(raw) as Item[]).map((i) =>
          i.state === "done" || i.state === "error" ? { ...i, translating: false } : { ...i, state: "error" as const, error: "Interrompu par un rechargement de la page : redépose la vidéo." },
        );
        setItems(list);
      } else {
        // Ancienne page à une seule vidéo : on reprend son dernier résultat.
        const old = localStorage.getItem(OLD_KEY);
        if (old) {
          const s = JSON.parse(old) as { name: string; result: Result; translation?: string };
          setItems([{ id: "ancien", name: s.name, size: 0, state: "done", result: s.result, translation: s.translation }]);
        }
      }
      const auto = localStorage.getItem(AUTO_KEY);
      if (auto !== null) setAutoFr(auto === "1");
    } catch {
      /* navigateur sans stockage : on repart de zéro */
    }
    setLoaded(true);
  }, []);

  useEffect(() => {
    if (!loaded) return;
    try {
      localStorage.setItem(KEY, JSON.stringify(items));
    } catch {
      /* sans conséquence */
    }
  }, [items, loaded]);

  const patch = (id: string, p: Partial<Item>) => setItems((list) => list.map((i) => (i.id === id ? { ...i, ...p } : i)));

  const translate = async (id: string, text: string) => {
    patch(id, { translating: true, step: "Traduction en français…" });
    try {
      const { jobId } = await api<{ jobId: string }>("/api/transcript", { method: "POST", body: JSON.stringify({ action: "translate", text }) });
      const out = await followJob<{ text: string }>(jobId, (step, s) => patch(id, { step: `${step} ${s} s` }));
      patch(id, { translation: out.text, translating: false, step: undefined });
    } catch (e) {
      patch(id, { translating: false, step: `Traduction impossible : ${(e as Error).message}` });
    }
  };

  const runItem = async (id: string) => {
    const file = files.current.get(id);
    if (!file) return;
    const size = formatBytes(file.size);
    patch(id, { state: "working", step: `Envoi (${size})… 0 %`, error: undefined });
    try {
      const up = await uploadFile(file, (f) => patch(id, { step: `Envoi (${size})… ${Math.round(f * 100)} %` }));
      patch(id, { step: "Vidéo reçue, lancement de la transcription…" });
      const { jobId } = await api<{ jobId: string }>("/api/transcript", { method: "POST", body: JSON.stringify({ url: up.url }) });
      const result = await followJob<Result>(jobId, (step, s) => patch(id, { step: `${step} ${s} s` }));
      files.current.delete(id);
      patch(id, { state: "done", result, step: undefined });
      if (autoFrRef.current && result.language !== "fr") await translate(id, result.text);
    } catch (e) {
      patch(id, { state: "error", error: (e as Error).message, step: undefined });
    }
  };

  /** File d'attente (ids), hors de l'état React : un lancement n'a lieu qu'une fois. */
  const queue = useRef<string[]>([]);

  /** Lance les vidéos en attente, deux à la fois. */
  const pump = () => {
    while (running.current < PARALLEL && queue.current.length) {
      const id = queue.current.shift()!;
      if (!files.current.has(id)) continue;
      running.current++;
      void runItem(id).finally(() => {
        running.current--;
        pump();
      });
    }
  };

  const add = (picked: File[]) => {
    const ok = picked.filter(isMedia);
    if (ok.length < picked.length) toast(`${picked.length - ok.length} fichier(s) ignoré(s) : ni vidéo ni audio.`);
    if (!ok.length) return;
    const fresh: Item[] = ok.map((f) => {
      const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      files.current.set(id, f);
      return { id, name: f.name, size: f.size, state: "waiting" };
    });
    // Les plus récentes en haut ; traitées dans l'ordre où elles ont été choisies.
    setItems((list) => [...fresh, ...list]);
    queue.current.push(...fresh.map((i) => i.id));
    pump();
  };

  const retry = (id: string) => {
    if (!files.current.has(id)) {
      toast("Le fichier n'est plus en mémoire : redépose la vidéo.");
      return;
    }
    patch(id, { state: "waiting", error: undefined });
    queue.current.push(id);
    pump();
  };

  const remove = (id: string) => {
    files.current.delete(id);
    setItems((list) => list.filter((i) => i.id !== id));
  };

  // Ctrl+V de vidéos copiées depuis l'explorateur.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const pasted = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith("video/") || f.type.startsWith("audio/"));
      if (!pasted.length) return;
      e.preventDefault();
      add(pasted);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast("Copié.");
    } catch {
      toast("Copie impossible : sélectionne le texte à la main.");
    }
  };

  const done = items.filter((i) => i.result);
  const pending = items.filter((i) => i.state === "waiting" || i.state === "working").length;

  return (
    <>
      <PageHeader
        title="Transcript"
        subtitle="Dépose une ou plusieurs vidéos d'un coup : tu récupères tout ce qui est dit, mot pour mot, et la traduction en français."
      />

      <div className="flex flex-col gap-4">
        <Card title="Vidéos" subtitle="mp4, mov, webm ou un audio, autant que tu veux. Les gros fichiers passent aussi : seul le son est envoyé à la transcription.">
          <div
            className="rounded-[12px] p-6 sm:p-8 text-center cursor-pointer"
            style={{
              border: `2px dashed ${dragging ? "var(--accent)" : "var(--border)"}`,
              background: dragging ? "color-mix(in srgb, var(--accent) 8%, transparent)" : "var(--surface-2)",
            }}
            onClick={() => inputRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              add(Array.from(e.dataTransfer.files));
            }}
          >
            <div className="text-[15px] font-medium">Glisse tes vidéos ici (plusieurs d&apos;un coup), clique pour les choisir, ou Ctrl+V</div>
            <div className="dim text-[12.5px] mt-1.5">
              Trois moteurs en parallèle (ElevenLabs Scribe, gpt-4o-transcribe, whisper) : toute phrase entendue par l&apos;un et ratée par l&apos;autre est réinsérée. Compte 1 à 3 minutes par vidéo, deux vidéos à la fois.
            </div>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept="video/*,audio/*,.mp4,.mov,.m4v,.webm,.mkv,.avi,.mp3,.m4a,.wav"
              className="hidden"
              onChange={async (e) => {
                const picked = await takeFiles(e.currentTarget);
                e.currentTarget.value = "";
                add(picked);
              }}
            />
          </div>

          <div className="flex items-center gap-3 flex-wrap mt-3">
            <label className="flex items-center gap-2 text-[13px] cursor-pointer">
              <input
                type="checkbox"
                checked={autoFr}
                onChange={(e) => {
                  setAutoFr(e.target.checked);
                  try { localStorage.setItem(AUTO_KEY, e.target.checked ? "1" : "0"); } catch { /* sans conséquence */ }
                }}
              />
              Traduire automatiquement en français (si la vidéo n&apos;y est pas déjà)
            </label>
            {pending > 0 && (
              <span className="dim text-[12.5px] flex items-center gap-1.5">
                <span className="spinner" /> {pending} vidéo{pending > 1 ? "s" : ""} en cours ou en attente
              </span>
            )}
            {done.length > 1 && (
              <span className="flex gap-2 ml-auto">
                <button className="btn btn-sm" onClick={() => void copy(bundle(items))}>Tout copier ({done.length})</button>
                <button className="btn btn-sm" onClick={() => download("transcripts.txt", bundle(items))}>⬇ Tout en .txt</button>
              </span>
            )}
          </div>
        </Card>

        {items.map((item) => (
          <TranscriptCard
            key={item.id}
            item={item}
            onCopy={copy}
            onTranslate={() => item.result && void translate(item.id, item.result.text)}
            onRetry={() => retry(item.id)}
            onRemove={() => remove(item.id)}
          />
        ))}

        {!items.length && (
          <InfoNote>
            Le transcript garde les tics de langage et les hésitations : c&apos;est voulu, il est fidèle à ce qui est dit. Pour une vidéo muette ou seulement musicale, tu auras un message « aucune parole détectée ».
          </InfoNote>
        )}
      </div>
    </>
  );
}

function TranscriptCard({
  item,
  onCopy,
  onTranslate,
  onRetry,
  onRemove,
}: {
  item: Item;
  onCopy: (t: string) => void;
  onTranslate: () => void;
  onRetry: () => void;
  onRemove: () => void;
}) {
  const [tab, setTab] = useState<"original" | "fr">("original");
  const r = item.result;
  const showFr = tab === "fr" && item.translation;
  const text = showFr ? item.translation! : r?.text ?? "";
  const name = baseName(item.name);

  useEffect(() => {
    // La traduction arrive : on l'affiche directement.
    if (item.translation) setTab("fr");
  }, [item.translation]);

  return (
    <Card
      title={
        <span className="flex items-center gap-2 flex-wrap">
          <span className="truncate max-w-[420px]">{item.name}</span>
          {r && (
            <span className="text-[11px] font-medium rounded-full px-2 py-0.5" style={{ background: "var(--surface-3)", border: "1px solid var(--border)", color: "var(--text-2)" }}>
              {langLabel(r.language)}
            </span>
          )}
        </span>
      }
      subtitle={
        r
          ? `${words(r.text)} mots · ${r.model}`
          : item.state === "waiting"
            ? "En attente…"
            : item.state === "error"
              ? "Échec"
              : item.size
                ? formatBytes(item.size)
                : undefined
      }
      actions={
        <>
          {r && (
            <>
              <button className="btn btn-sm" onClick={() => onCopy(text)}>Copier</button>
              <button className="btn btn-sm" onClick={() => download(`${name}-${showFr ? "traduction" : "transcript"}.txt`, text)}>⬇ .txt</button>
              {!item.translation && (
                <button className={`btn btn-sm ${r.language !== "fr" ? "btn-primary" : "btn-ghost"}`} onClick={onTranslate} disabled={item.translating}>
                  {item.translating ? <span className="spinner" /> : r.language === "fr" ? "Traduire quand même" : "Traduire en français"}
                </button>
              )}
            </>
          )}
          {item.state === "error" && <button className="btn btn-sm" onClick={onRetry}>Réessayer</button>}
          {item.state !== "working" && <button className="btn btn-sm btn-ghost" onClick={onRemove}>Effacer</button>}
        </>
      }
    >
      {(item.state === "working" || item.state === "waiting" || item.translating || (item.step && item.state === "done")) && (
        <div className="dim text-[13px] flex items-center gap-2 mb-2">
          {(item.state !== "done" || item.translating) && <span className="spinner" />}
          {item.step ?? "En attente de son tour…"}
        </div>
      )}
      {item.state === "error" && (
        <div className="rounded-[10px] px-3.5 py-2.5 text-[13px]" style={{ background: "color-mix(in srgb, var(--critical) 10%, transparent)", border: "1px solid color-mix(in srgb, var(--critical) 40%, transparent)" }}>
          {item.error}
        </div>
      )}
      {r && (
        <>
          {item.translation && (
            <div className="flex gap-1.5 mb-2">
              <button className={`btn btn-sm ${tab === "fr" ? "btn-primary" : "btn-ghost"}`} onClick={() => setTab("fr")}>Français</button>
              <button className={`btn btn-sm ${tab === "original" ? "btn-primary" : "btn-ghost"}`} onClick={() => setTab("original")}>Original ({langLabel(r.language)})</button>
            </div>
          )}
          <textarea className="input w-full text-[14px] leading-relaxed" readOnly value={text} style={{ minHeight: 240, resize: "vertical", whiteSpace: "pre-wrap" }} />
        </>
      )}
    </Card>
  );
}
