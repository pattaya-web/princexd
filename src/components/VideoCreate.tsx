"use client";

import { DictateButton } from "@/components/Dictate";

/* eslint-disable @next/next/no-img-element */

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type ApiError, useCollection, useLocalState } from "@/lib/client";
import { uploadFile, takeFiles, clipboardFiles, droppedFiles } from "@/lib/upload-client";
import { fmtInt, fmtUsdInEur } from "@/lib/format";
import { CREATION, UPSCALE_CREDITS_PER_SEC } from "@/lib/studio/config";
import { parseCreationScript, spokenSeconds } from "@/lib/studio/script-parse";
import type { CreateRequest, StudioCharacter, StudioJob } from "@/lib/studio/types";
import { toSupportedImage } from "./MediaField";
import { ErrorNote, Field, InfoNote, useToast } from "./ui";
import { ThumbImg } from "@/components/MediaThumb";

/**
 * Onglet « Création » : une vidéo depuis zéro, sans rien filmer.
 *
 * L'image de départ (faite dans l'onglet Image, ou n'importe quelle photo)
 * devient la première image de la vidéo. Seedance 2.5 l'anime et fait dire
 * le script à la personne, voix comprise. C'est le workflow des créatives
 * UGC « full IA » : une image soignée, puis image → vidéo avec dialogue.
 */

interface Media {
  url: string;
  name: string;
}

const isImageName = (n: string) => /\.(jpe?g|png|webp|jfif|jpe|avif|heic|heif|bmp)$/i.test(n);

function Chip({ active, onClick, children, disabled, title }: { active: boolean; onClick: () => void; children: React.ReactNode; disabled?: boolean; title?: string }) {
  return (
    <button type="button" className="btn btn-sm" onClick={onClick} disabled={disabled} title={title} style={active ? { borderColor: "var(--accent)", color: "var(--accent)" } : undefined}>
      {children}
    </button>
  );
}

const LANGUAGES: { id: string; label: string }[] = [
  { id: "fr", label: "Français" },
  { id: "en", label: "Anglais" },
  { id: "es", label: "Espagnol" },
  { id: "ar", label: "Arabe" },
  { id: "it", label: "Italien" },
  { id: "de", label: "Allemand" },
  { id: "pt", label: "Portugais" },
];

const DURATIONS: { value: number; label: string }[] = [
  { value: -1, label: "Auto" },
  { value: 5, label: "5 s" },
  { value: 10, label: "10 s" },
  { value: 15, label: "15 s" },
  { value: 20, label: "20 s" },
  { value: 30, label: "30 s" },
];

/** Numéro d'une photo envoyée en référence : c'est « photo N » dans le prompt. */
function RefBadge({ n }: { n: number }) {
  return (
    <span
      className="absolute top-1 left-1 z-[1] grid place-items-center rounded-full text-[10.5px] font-bold leading-none pointer-events-none"
      style={{ minWidth: 18, height: 18, padding: "0 4px", background: "var(--accent)", color: "var(--accent-on)" }}
    >
      {n}
    </span>
  );
}

/** `student` : Studio d'un élève, sans la dictée (transcription sur la clé OpenAI du compte). */
export function VideoCreate({ jobs, onQueued, student = false }: { jobs: StudioJob[]; onQueued: (jobs: StudioJob[]) => void; student?: boolean }) {
  const toast = useToast();
  const characters = useCollection<StudioCharacter>("studioCharacters");

  const [start, setStart] = useState<Media | null>(null);
  const [startBusy, setStartBusy] = useState(false);
  const [products, setProducts] = useState<Media[]>([]);
  const [productBusy, setProductBusy] = useState(false);
  const [productDescription, setProductDescription] = useState("");
  /* Réordonner les photos produit à la souris : leur ordre est celui de « photo 2 », « photo 3 »… dans le prompt. */
  const [dragProduct, setDragProduct] = useState<number | null>(null);
  const [overProduct, setOverProduct] = useState<number | null>(null);
  const moveProduct = (from: number, to: number) =>
    setProducts((arr) => {
      if (from === to || from < 0 || to < 0 || from >= arr.length || to >= arr.length) return arr;
      const next = arr.slice();
      const [it] = next.splice(from, 1);
      next.splice(to, 0, it);
      return next;
    });
  const [script, setScript] = useState("");
  const [language, setLanguage] = useLocalState<string>("create-language", "fr");
  const [scene, setScene] = useState("");
  const [duration, setDuration] = useLocalState<number>("create-duration", -1);
  const [resolution, setResolution] = useLocalState<"480p" | "720p" | "1080p">("create-resolution", "720p");
  const [aspect, setAspect] = useLocalState<"9:16" | "16:9" | "1:1" | "adaptive">("create-aspect", "9:16");
  const [variants, setVariants] = useState(1);
  /*
   * Finition reel : Seedance rend en 24 i/s ; 60 i/s par interpolation sur le
   * serveur, 1080p par l'upscale KIE (1,5 crédit/s, bien moins cher que de
   * générer en 1080p). Par défaut pour l'admin, rien pour un élève.
   */
  const [fps, setFps] = useLocalState<"" | "30" | "60">(student ? "create-fps-eleve" : "create-fps-reel", student ? "" : "60");
  const [upscale, setUpscale] = useLocalState<"" | "1080p">(student ? "create-upscale-eleve" : "create-upscale", student ? "" : "1080p");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const recentImages = useMemo(() => {
    const seen = new Set<string>(characters.rows.map((c) => c.imageUrl));
    const out: Media[] = [];
    for (const j of jobs) {
      if (!j.referenceImage || seen.has(j.referenceImage)) continue;
      seen.add(j.referenceImage);
      out.push({ url: j.referenceImage, name: j.referenceImageName || "image" });
      if (out.length >= 6) break;
    }
    return out;
  }, [jobs, characters.rows]);

  /* Ctrl+V : une capture devient l'image de départ. */
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || busyRef.current) return;
      const f = clipboardFiles(e).find((x) => x.type.startsWith("image/"));
      if (!f) return;
      e.preventDefault();
      void setStartFile(f);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setStartFile = async (f: File) => {
    if (!isImageName(f.name) && !f.type.startsWith("image/")) { toast("Choisis une image.", "err"); return; }
    setStartBusy(true);
    try {
      const up = await uploadFile(await toSupportedImage(f));
      setStart({ url: up.url, name: f.name });
    } catch (e) {
      toast((e as Error).message, "err");
    } finally {
      setStartBusy(false);
    }
  };

  const addProductFiles = async (files: File[]) => {
    const imgs = files.filter((f) => isImageName(f.name) || f.type.startsWith("image/")).slice(0, 4 - products.length);
    if (!imgs.length) return;
    setProductBusy(true);
    try {
      // En parallele, dans l'ordre choisi.
      const added: Media[] = await Promise.all(
        imgs.map(async (f) => ({ url: (await uploadFile(await toSupportedImage(f))).url, name: f.name })),
      );
      setProducts((p) => [...p, ...added].slice(0, 4));
    } catch (e) {
      toast((e as Error).message, "err");
    } finally {
      setProductBusy(false);
    }
  };

  /** Estimation : durée choisie, sinon 15 caractères par seconde de parole. */
  const parsed = parseCreationScript(script);
  const scriptSeconds = spokenSeconds(parsed.spoken);
  const seconds = duration > 0 ? duration : Math.min(CREATION.maxDurationSec, Math.max(CREATION.minDurationSec, scriptSeconds));
  const upscaleOn = upscale === "1080p" && resolution !== "1080p";
  const upscaleCredits = upscaleOn ? Math.round(UPSCALE_CREDITS_PER_SEC * seconds * variants) : 0;
  const credits = Math.round(CREATION.creditsPerSec[resolution] * seconds * variants) + upscaleCredits;
  const tooLongForDuration = duration > 0 && scriptSeconds > duration + 2;

  const ready = Boolean(start) && !startBusy && !productBusy && Boolean(parsed.spoken);
  // Sans photos produit, Seedance 2.5 part de l'image de départ (first frame)
  // et n'accepte que le format de cette image : les ratios fixes sont refusés.
  const firstFrame = products.length === 0;
  const effectiveAspect = firstFrame ? "adaptive" : aspect;

  const submit = async () => {
    if (!start) return;
    setBusy(true);
    setError(null);
    const body: CreateRequest = {
      requestId: typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      startImage: start.url,
      startImageName: start.name,
      productImages: products.map((p) => p.url),
      productDescription,
      script,
      language,
      scenePrompt: scene,
      durationSec: duration,
      resolution,
      aspectRatio: effectiveAspect,
      variants,
      fps,
      upscale: upscaleOn ? "1080p" : "",
    };
    try {
      // Le proxy répond 502 / 503 / 504 sans l'application (redéploiement, connexion coupée) :
      // on réessaie quelques fois avec le même requestId, le serveur ne relance rien en double.
      let r: { jobs: StudioJob[] } | null = null;
      for (let attempt = 1; ; attempt++) {
        try {
          r = await api<{ jobs: StudioJob[] }>("/api/studio/create", { method: "POST", body: JSON.stringify(body) });
          break;
        } catch (e) {
          if (!(e as ApiError).gateway || attempt >= 6) throw e;
          setError(`Le serveur redémarre, nouvel essai dans quelques secondes (${attempt}/6)…`);
          await new Promise((res) => setTimeout(res, 5_000));
        }
      }
      setError(null);
      onQueued(r.jobs);
      toast(r.jobs.length > 1 ? `${r.jobs.length} variantes lancées.` : "Vidéo lancée. Le résultat arrive dans Résultats.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const slotStyle = (filled: boolean) => ({
    border: `1.5px ${filled ? "solid" : "dashed"} var(--border-strong)`,
    background: "var(--surface-2)",
    cursor: busy ? "not-allowed" : "pointer",
  });

  return (
    <div className="flex flex-col gap-4 pt-1">
      <p className="dim text-[12.5px] leading-snug">
        Une image de départ et un script : Seedance 2.5 anime l&apos;image et fait parler la personne, voix comprise. Rien à filmer.
        Fais d&apos;abord l&apos;image dans l&apos;onglet <strong>Image</strong> (personnage, produit, décor, cadrage) : c&apos;est elle qui fait le réalisme.
      </p>

      {/* Image de depart */}
      <Field label="Image de départ" hint="La première image exacte de la vidéo : personne, tenue, produit, décor et cadrage tels que tu les veux. Format vertical pour un reel.">
        <div className="flex gap-3 items-start flex-wrap">
          <label
            className="rounded-[10px] overflow-hidden grid place-items-center shrink-0"
            style={{ width: 132, height: 165, ...slotStyle(Boolean(start)) }}
            title="Clique, dépose une image ici, ou colle une capture (Ctrl+V)"
            onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
            onDrop={(e) => { e.preventDefault(); e.stopPropagation(); if (busy) return; const f = droppedFiles(e).find((x) => x.type.startsWith("image/") || isImageName(x.name)); if (f) void setStartFile(f); }}
          >
            {startBusy ? <span className="spinner" /> : start ? <ThumbImg src={start.url} className="w-full h-full object-cover" /> : <span className="dim text-[12px] text-center px-2">+ Image</span>}
            {start && products.length > 0 && <RefBadge n={1} />}
            <input type="file" hidden accept="image/*,.jfif,.jpe,.heic,.heif,.avif" disabled={busy} onChange={async (e) => { const f = (await takeFiles(e.currentTarget))[0]; if (f) void setStartFile(f); }} />
          </label>
          {(characters.rows.length > 0 || recentImages.length > 0) && (
            <div className="flex flex-col gap-1.5">
              <span className="label-xs">Images récentes</span>
              <div className="flex gap-1.5 flex-wrap">
                {characters.rows.map((c) => (
                  <button key={c.id} type="button" className="rounded-[8px] overflow-hidden" style={{ width: 52, border: `2px solid ${start?.url === c.imageUrl ? "var(--accent)" : "var(--border)"}` }} title={c.name} onClick={() => setStart({ url: c.imageUrl, name: c.name })}>
                    <ThumbImg src={c.imageUrl} className="w-full object-cover" style={{ height: 62 }} />
                    <span className="block text-[9.5px] px-1 py-0.5 truncate" style={{ background: "var(--surface)" }}>{c.name}</span>
                  </button>
                ))}
                {recentImages.map((m) => (
                  <button key={m.url} type="button" className="rounded-[8px] overflow-hidden" style={{ width: 52, height: 62, border: `2px solid ${start?.url === m.url ? "var(--accent)" : "var(--border)"}` }} title={m.name} onClick={() => setStart(m)}>
                    <ThumbImg src={m.url} className="w-full h-full object-cover" />
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </Field>

      {/* Produit */}
      <Field label="Produit (optionnel)" hint="2 à 4 photos du produit seul, sous plusieurs angles : il reste identique quand la main bouge. Avec des photos, l'image de départ passe en référence (fidélité au cadrage un peu moindre).">
        <div className="flex gap-2 items-center flex-wrap">
          {products.map((p, i) => (
            <div
              key={p.url}
              className="relative rounded-[8px] overflow-hidden"
              style={{
                width: 56,
                height: 56,
                border: `1px solid ${overProduct === i && dragProduct !== null && dragProduct !== i ? "var(--accent)" : "var(--border)"}`,
                boxShadow: overProduct === i && dragProduct !== null && dragProduct !== i ? "0 0 0 2px var(--accent)" : undefined,
                opacity: dragProduct === i ? 0.35 : 1,
                cursor: products.length > 1 && !busy ? "grab" : undefined,
              }}
              title={`Photo ${i + 2} : « photo ${i + 2} » dans ton prompt.${products.length > 1 ? " Glisse pour changer l'ordre." : ""}`}
              draggable={products.length > 1 && !busy}
              onDragStart={(e) => {
                e.dataTransfer.setData("application/x-studio-product", String(i));
                e.dataTransfer.effectAllowed = "move";
                setDragProduct(i);
              }}
              onDragEnd={() => {
                setDragProduct(null);
                setOverProduct(null);
              }}
              onDragOver={(e) => {
                if (!Array.from(e.dataTransfer.types).includes("application/x-studio-product")) return;
                e.preventDefault();
                e.stopPropagation();
                if (overProduct !== i) setOverProduct(i);
              }}
              onDrop={(e) => {
                if (!Array.from(e.dataTransfer.types).includes("application/x-studio-product")) return;
                e.preventDefault();
                e.stopPropagation();
                const from = Number(e.dataTransfer.getData("application/x-studio-product"));
                if (Number.isFinite(from)) moveProduct(from, i);
                setDragProduct(null);
                setOverProduct(null);
              }}
            >
              <ThumbImg src={p.url} className="w-full h-full object-cover" />
              <RefBadge n={i + 2} />
              <button type="button" className="absolute top-0 right-0 text-[11px] px-1" style={{ background: "var(--surface)", borderRadius: "0 0 0 6px" }} title="Retirer" onClick={() => setProducts((arr) => arr.filter((_, k) => k !== i))} disabled={busy}>✕</button>
            </div>
          ))}
          {products.length < 4 && (
            <label
              className="rounded-[8px] grid place-items-center text-center"
              style={{ width: 56, height: 56, ...slotStyle(false) }}
              title="Photos du produit"
              onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
              onDrop={(e) => { e.preventDefault(); e.stopPropagation(); if (!busy) void addProductFiles(droppedFiles(e)); }}
            >
              {productBusy ? <span className="spinner" /> : <span className="dim text-[11px]">+</span>}
              <input type="file" hidden multiple accept="image/*,.jfif,.jpe,.heic,.heif,.avif" disabled={busy} onChange={async (e) => void addProductFiles(await takeFiles(e.currentTarget))} />
            </label>
          )}
          {products.length > 0 && start && (
            <span className="dim text-[11px] basis-full leading-snug">
              Dans ton prompt : « photo 1 » = l&apos;image de départ, « photo 2 », « photo 3 »… = les photos produit dans cet ordre{products.length > 1 ? " (glisse pour le changer)" : ""}.
            </span>
          )}
          {products.length > 0 && (
            <input className="input !w-auto !min-w-[220px]" placeholder="Ce que c'est : ex. bracelet en acier noir" value={productDescription} onChange={(e) => setProductDescription(e.target.value)} disabled={busy} />
          )}
        </div>
      </Field>

      {/* Script */}
      <Field
        label="Ce que la personne dit"
        hint="Mot pour mot, phrases courtes (15 caractères ≈ 1 s, 30 s ≈ 450 caractères). Ou colle un prompt complet : caméra, téléphone qui bouge, gestes, ambiance, puis la réplique entre guillemets après « She says: » ou « Elle dit : ». Seule la réplique est dite, le reste met en scène."
      >
        <div className="flex flex-col gap-2">
          <textarea
            className="textarea"
            style={{ minHeight: 130 }}
            placeholder={"Franchement, depuis que je porte ce bracelet à la salle, j'ai une énergie de dingue…\n\nOu un prompt complet : Handheld iPhone selfie video, she walks and moves the phone, lifts the bracelet to the lens. She says: \"Okay je suis obsédée par ce bracelet…\" Street ambient sound, no music."}
            value={script}
            onChange={(e) => setScript(e.target.value)}
            disabled={busy}
          />
          {!student && (
            <div className="flex justify-end -mt-1">
              <DictateButton onText={(t) => setScript((v) => (v ? `${v} ${t}` : t))} disabled={busy} />
            </div>
          )}
          {parsed.detected && (
            <InfoNote>
              Prompt détecté : <b>{parsed.spoken.length} caractères dits</b> (≈ {scriptSeconds} s). Le reste du texte pilote la caméra, les gestes et le son, et remplace les consignes par défaut.
            </InfoNote>
          )}
          <div className="flex items-center gap-2 flex-wrap">
            <span className="label-xs">Langue</span>
            {LANGUAGES.map((l) => <Chip key={l.id} active={language === l.id} onClick={() => setLanguage(l.id)} disabled={busy}>{l.label}</Chip>)}
            <span className="dim text-[11px] ml-auto">{parsed.spoken.length} caractères · ≈ {scriptSeconds} s de parole</span>
          </div>
        </div>
      </Field>

      <Field label="Attitude (optionnel)" hint="Une phrase : ton, rythme, gestes. Le décor et la personne viennent de l'image.">
        <input className="input" placeholder="Ex. posé et sûr de lui, montre le bracelet à la caméra au milieu, sourit à la fin" value={scene} onChange={(e) => setScene(e.target.value)} disabled={busy} />
      </Field>

      <div className="flex flex-wrap items-end gap-x-4 gap-y-2.5">
        <div className="flex flex-col gap-1">
          <span className="label-xs">Durée</span>
          <div className="flex gap-1.5 flex-wrap">
            {DURATIONS.map((d) => <Chip key={d.value} active={duration === d.value} onClick={() => setDuration(d.value)} disabled={busy} title={d.value === -1 ? "Le modèle choisit selon le script" : undefined}>{d.label}</Chip>)}
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <span className="label-xs">Résolution</span>
          <div className="flex gap-1.5">
            {CREATION.resolutions.map((r) => <Chip key={r} active={resolution === r} onClick={() => setResolution(r)} disabled={busy}>{r}</Chip>)}
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <span className="label-xs">Format</span>
          <div className="flex gap-1.5">
            {([["9:16", "9:16 vertical"], ["16:9", "16:9"], ["1:1", "1:1"], ["adaptive", "Comme l'image"]] as const).map(([v, l]) => (
              <Chip
                key={v}
                active={effectiveAspect === v}
                onClick={() => setAspect(v)}
                disabled={busy || (firstFrame && v !== "adaptive")}
                title={firstFrame && v !== "adaptive" ? "Sans photos produit, la vidéo suit le format de l'image de départ" : undefined}
              >
                {l}
              </Chip>
            ))}
          </div>
          {firstFrame && <span className="dim text-[11px] leading-snug">Format imposé par l'image : avec des photos produit, le format redevient libre.</span>}
        </div>
        <div className="flex flex-col gap-1" title="Images par seconde de la vidéo livrée. Seedance rend en 24 i/s : les images manquantes sont calculées à partir du mouvement (2 à 4 min de plus pour 10 s), la voix ne bouge pas.">
          <span className="label-xs">Images / seconde</span>
          <div className="flex gap-1.5">
            {([["", "Modèle (24)"], ["30", "30"], ["60", "60"]] as const).map(([v, l]) => (
              <Chip key={v || "model"} active={fps === v} onClick={() => setFps(v)} disabled={busy}>{l}</Chip>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-1" title={resolution === "1080p" ? "Déjà généré en 1080p" : "Finition 1080p : la vidéo passe par l'upscale vidéo de KIE, 1,5 crédit par seconde (≈ 0,10 € pour 15 s)."}>
          <span className="label-xs">Finition HD</span>
          <div className="flex gap-1.5">
            <Chip active={!upscaleOn && resolution !== "1080p"} onClick={() => setUpscale("")} disabled={busy || resolution === "1080p"}>Non</Chip>
            <Chip active={upscaleOn || resolution === "1080p"} onClick={() => setUpscale("1080p")} disabled={busy || resolution === "1080p"}>1080p</Chip>
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <span className="label-xs">Variantes</span>
          <div className="inline-flex items-center rounded-full" style={{ border: "1px solid var(--border)", background: "var(--surface)" }}>
            <button className="btn btn-sm btn-ghost !h-[30px] !px-2.5" disabled={busy || variants <= 1} onClick={() => setVariants((v) => Math.max(1, v - 1))}>−</button>
            <span className="num text-[13px] font-medium w-[22px] text-center">{variants}</span>
            <button className="btn btn-sm btn-ghost !h-[30px] !px-2.5" disabled={busy || variants >= 4} onClick={() => setVariants((v) => Math.min(4, v + 1))}>+</button>
          </div>
        </div>
      </div>

      {tooLongForDuration && (
        <ErrorNote>Le script fait environ {scriptSeconds} s de parole pour une vidéo de {duration} s : allonge la durée ou raccourcis le texte, sinon la fin sera coupée ou débitée trop vite.</ErrorNote>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}

      <div className="studio-sticky-actions flex items-center justify-between gap-3 pt-3 flex-wrap" style={{ borderTop: "1px solid var(--border)" }}>
        <span className="dim text-[12px] leading-snug">
          <span className="font-medium" style={{ color: "var(--text)" }}>≈ {fmtInt(credits)} crédits</span> · {fmtUsdInEur(credits * 0.005)}
          {variants > 1 && <> · {variants} vidéos</>}
          {upscaleCredits > 0 && <> · dont {fmtInt(upscaleCredits)} pour le 1080p</>}
          <br /><span className="opacity-80">{CREATION.label} · ≈ {seconds} s · {resolution}{upscaleOn ? " → 1080p" : ""}{fps ? ` · ${fps} i/s` : ""} · voix générée par le modèle · tarif estimé, à confirmer sur la première facture</span>
        </span>
        <button className="btn btn-primary" onClick={() => void submit()} disabled={!ready || busy}>
          {busy ? <span className="spinner" /> : "✦"} {variants > 1 ? `Créer ${variants} variantes` : "Créer la vidéo"}
        </button>
      </div>
    </div>
  );
}
