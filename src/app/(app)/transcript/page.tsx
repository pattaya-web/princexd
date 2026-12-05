"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { formatBytes, takeFiles } from "@/lib/upload-client";
import * as tq from "@/lib/transcript-queue";
import type { Item, Result } from "@/lib/transcript-queue";
import { Card, InfoNote, PageHeader, useToast } from "@/components/ui";

/**
 * Transcript.
 *
 * On dépose une ou plusieurs vidéos (mp4, mov, ou un simple audio) : chacune
 * ressort en texte complet, mot pour mot, mis en paragraphes, puis traduite
 * en français si elle n'y est pas déjà (case cochée par défaut).
 *
 * Le son est extrait dans le navigateur et seul lui part au serveur (quelques
 * Mo au lieu de la vidéo). La file vit dans lib/transcript-queue : elle
 * continue quand on change de page dans l'outil, et une transcription lancée
 * reprend après un rechargement.
 */

const ACCEPT = /\.(mp4|mov|m4v|webm|mkv|avi|mp3|m4a|wav|aac|ogg)$/i;
const isMedia = (f: File) => ACCEPT.test(f.name) || f.type.startsWith("video/") || f.type.startsWith("audio/");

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
  const items = useSyncExternalStore(tq.subscribe, tq.getItems, tq.getServerItems);
  const autoFr = useSyncExternalStore(tq.subscribe, tq.getAutoFr, tq.getServerAutoFr);
  const [dragging, setDragging] = useState(false);

  useEffect(() => tq.start(), []);

  const add = (picked: File[]) => {
    const ok = picked.filter(isMedia);
    if (ok.length < picked.length) toast(`${picked.length - ok.length} fichier(s) ignoré(s) : ni vidéo ni audio.`);
    if (ok.length) tq.add(ok);
  };

  const retry = (id: string) => {
    if (!tq.retry(id)) toast("Le fichier n'est plus en mémoire : redépose la vidéo.");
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
        <Card title="Vidéos" subtitle="mp4, mov, webm ou un audio, autant que tu veux. Le son est extrait sur ton ordinateur : même une vidéo 4K de 500 Mo part en quelques secondes.">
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
              ElevenLabs Scribe v2, le meilleur moteur, contrôlé par gpt-4o-transcribe et whisper : une phrase ratée n&apos;est réinsérée que si les deux contrôles l&apos;ont entendue, jamais d&apos;invention. Seul le son est envoyé, les vidéos passent toutes en même temps (1 à 3 min). Tu peux changer de page pendant ce temps.
            </div>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept="video/*,audio/*,.mp4,.mov,.m4v,.webm,.mkv,.avi,.mp3,.m4a,.wav"
              className="hidden"
              onChange={async (e) => {
                // Après un await, React remet e.currentTarget à null : le champ est gardé avant.
                // (2026-12-05 : `e.currentTarget.value = ""` plantait ici, et aucune vidéo choisie au bouton ne partait.)
                const input = e.currentTarget;
                const picked = await takeFiles(input);
                try { input.value = ""; } catch { /* sans conséquence */ }
                add(picked);
              }}
            />
          </div>

          <div className="flex items-center gap-3 flex-wrap mt-3">
            <label className="flex items-center gap-2 text-[13px] cursor-pointer">
              <input
                type="checkbox"
                checked={autoFr}
                onChange={(e) => tq.setAutoFr(e.target.checked)}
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
            onTranslate={() => void tq.translate(item.id)}
            onRetry={() => retry(item.id)}
            onRemove={() => tq.remove(item.id)}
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
