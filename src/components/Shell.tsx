"use client";

import Link from "next/link";
import { JobsDock } from "./JobsDock";
import { NewStudentChat } from "./NewStudentChat";
import { AlertsBell } from "./sales/AlertsBell";
import { gateProgress, type GateTabState } from "@/lib/formation-gate";
import { SalesCursor, SalesGalaxyBackdrop } from "@/components/sales/SalesGalaxy";
import { ScaleXBackdrop, ScaleXCursor, ScaleXLogo } from "./formation/ScaleXSkin";
import { useBrollFresh } from "./BrollLibrary";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { api, useLocalState } from "@/lib/client";
import { forgetSession, useSession } from "@/lib/sales/client";
import { ViewSwitcher } from "./sales/ViewSwitcher";
import { fmtInt, fmtMoney, fmtUsdInEur, setUsdToEur } from "@/lib/format";

/* --------------------------- Bascule de thème -------------------------- */

type Theme = "light" | "dark" | "system";

/**
 * Actualiser : recharge toute l'application, comme le bouton de Chrome.
 * L'app de bureau (Edge --app) n'a pas de barre d'adresse : sans ce bouton,
 * aucun moyen simple de forcer un rechargement apres une mise a jour.
 */
export function RefreshButton() {
  const [spinning, setSpinning] = useState(false);
  const go = () => {
    setSpinning(true);
    // reload() repasse par le serveur pour la page ; la version deployee est toujours la bonne.
    window.location.reload();
  };
  return (
    <button
      type="button"
      onClick={go}
      className="h-[30px] px-2.5 rounded-full text-[12px] font-medium flex items-center gap-1.5"
      style={{ background: "var(--surface-3)", color: "var(--text-2)" }}
      title="Actualiser toute l'application (F5)"
      aria-label="Actualiser"
    >
      <span className={spinning ? "animate-spin inline-block" : "inline-block"} aria-hidden>
        ↻
      </span>
      <span className="hidden sm:inline">Actualiser</span>
    </button>
  );
}

export function ThemeToggle() {
  const [theme, setTheme] = useLocalState<Theme>("mvp-theme", "system");

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
  }, [theme]);

  const options: { value: Theme; icon: string; title: string }[] = [
    { value: "light", icon: "☀", title: "Clair" },
    { value: "dark", icon: "☾", title: "Sombre" },
    { value: "system", icon: "◐", title: "Système" },
  ];

  return (
    <div
      className="flex gap-0.5 p-0.5 rounded-full"
      style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
    >
      {options.map((o) => (
        <button
          key={o.value}
          onClick={() => setTheme(o.value)}
          title={o.title}
          aria-label={`Thème ${o.title}`}
          aria-pressed={theme === o.value}
          className="w-[26px] h-[24px] rounded-full text-[12px] transition-colors"
          style={{
            background: theme === o.value ? "var(--accent)" : "transparent",
            color: theme === o.value ? "var(--accent-on)" : "var(--text-3)",
          }}
        >
          {o.icon}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------ Horloges ------------------------------- */

const ZONES = [
  { label: "Paris", tz: "Europe/Paris" },
  { label: "New York", tz: "America/New_York" },
  { label: "Dubaï", tz: "Asia/Dubai" },
];

// Formateurs construits une fois : en creer six par seconde etait inutile.
const CLOCK_FMT = ZONES.map((z) => ({
  time: new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: z.tz, hour12: false }),
  hour: new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hour12: false, timeZone: z.tz }),
}));

export function Clocks() {
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    setNow(new Date());
    // On n'affiche que les minutes : inutile de re-rendre a chaque seconde.
    const id = setInterval(
      () =>
        setNow((prev) => {
          const next = new Date();
          return prev && Math.floor(prev.getTime() / 60_000) === Math.floor(next.getTime() / 60_000) ? prev : next;
        }),
      1000,
    );
    return () => clearInterval(id);
  }, []);

  // Rendu vide au premier passage : l'heure serveur et l'heure client
  // ne coïncident pas et provoqueraient une erreur d'hydratation.
  if (!now) return <div style={{ height: 30 }} />;

  return (
    <div className="flex items-center gap-4">
      {ZONES.map((z, i) => {
        const time = CLOCK_FMT[i].time.format(now);
        const hour = Number(CLOCK_FMT[i].hour.format(now));
        const awake = hour >= 8 && hour < 23;
        return (
          <div key={z.tz} className="flex items-center gap-1.5" title={z.tz}>
            <span
              className="inline-block rounded-full shrink-0"
              style={{
                width: 5,
                height: 5,
                background: awake ? "var(--good)" : "var(--border-strong)",
              }}
            />
            <span className="label-xs hidden lg:inline">{z.label}</span>
            <span className="mono text-[12px]">{time}</span>
          </div>
        );
      })}
    </div>
  );
}

/* --------------------------- Widget crédits ---------------------------- */

interface CreditsPayload {
  credits: number | null;
  usd: number | null;
  eur: number | null;
  usdToEur?: number;
  error?: string;
}

export function CreditsWidget() {
  const { session } = useSession();
  // Élève et membre Studio posent leur propre clé : pas chez Réglages (fermés pour eux).
  const keyHref = session?.role === "student" ? "/formation/studio" : session?.role === "studio" ? "" : "/reglages";
  const [data, setData] = useState<CreditsPayload | null>(null);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const payload = await api<CreditsPayload>("/api/kie/credits");
      if (payload.usdToEur) setUsdToEur(payload.usdToEur);
      setData(payload);
    } catch (e) {
      setData({ credits: null, usd: null, eur: null, error: (e as Error).message });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // Un rafraîchissement toutes les 2 min suffit : le solde bouge peu.
    const id = setInterval(() => void load(), 120_000);
    // Membre Studio qui vient de poser ou changer sa clé KIE.
    const onKey = () => void load();
    window.addEventListener("kie:credits", onKey);
    return () => {
      clearInterval(id);
      window.removeEventListener("kie:credits", onKey);
    };
  }, []);

  const low = data?.credits !== null && data?.credits !== undefined && data.credits < 400;

  return (
    <div
      className="rounded-[12px] px-3.5 py-3"
      style={{
        background: "var(--surface)",
        border: `1px solid ${low ? "color-mix(in srgb, var(--warning) 45%, transparent)" : "var(--border)"}`,
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="label-xs">Crédits KIE</span>
        <button
          className="btn btn-ghost btn-sm !h-[20px] !px-1.5 !text-[11px]"
          onClick={() => void load()}
          disabled={loading}
          title="Rafraîchir"
        >
          {loading ? <span className="spinner" /> : "↻"}
        </button>
      </div>

      {data?.error ? (
        <p className="text-[12px] mt-1.5 leading-snug" style={{ color: "var(--warning)" }}>
          {data.error.includes("clé") || data.error.includes("cle") ? (
            keyHref ? (
              <>
                Clé API manquante —{" "}
                <Link href={keyHref} className="link">
                  configurer
                </Link>
              </>
            ) : (
              "Clé KIE à poser en haut du Studio."
            )
          ) : (
            data.error
          )}
        </p>
      ) : (
        <>
          <div className="flex items-baseline gap-1.5 mt-1.5">
            <span className="text-[22px] font-medium num" style={{ letterSpacing: "-0.03em" }}>
              {data?.credits !== null && data?.credits !== undefined ? fmtInt(data.credits) : "—"}
            </span>
            <span className="dim text-[11.5px]">crédits</span>
          </div>
          <div className="flex items-center justify-between gap-2 mt-0.5">
            <span className="mono text-[11.5px]" style={{ color: low ? "var(--warning)" : "var(--text-2)" }}>
              ≈ {data?.eur !== null && data?.eur !== undefined ? fmtMoney(data.eur, "EUR") : "—"}
            </span>
            {low && <span className="badge badge-warn !py-0">Bas</span>}
          </div>
          {/* Page de facturation KIE : recharger sans chercher dans leur menu. */}
          <a
            href="https://kie.ai/billing"
            target="_blank"
            rel="noreferrer"
            className={`btn btn-sm w-full mt-2 !h-[26px] !text-[11.5px] ${low ? "btn-primary" : ""}`}
            title="Ouvre la page Billing de kie.ai pour acheter des crédits"
          >
            Recharger ↗
          </a>
        </>
      )}
    </div>
  );
}

/* ------------------------ Widget solde Higgsfield ----------------------- */

interface HiggsfieldPayload {
  configured: boolean;
  balanceUsd: number | null;
  setAt: string;
  spentUsd: number;
  jobs: number;
  remainingUsd: number | null;
  secondsLeft720p: number | null;
  error?: string;
}

/**
 * Higgsfield n'a pas d'API de solde : on affiche le montant saisi moins les
 * rendus Genjutsu livres depuis. Le crayon permet de resaisir le vrai solde
 * lu sur console.higgsfield.ai.
 */
export function HiggsfieldWidget() {
  const [data, setData] = useState<HiggsfieldPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  const load = async () => {
    setLoading(true);
    try {
      setData(await api<HiggsfieldPayload>("/api/higgsfield/balance"));
    } catch (e) {
      setData({ configured: false, balanceUsd: null, setAt: "", spentUsd: 0, jobs: 0, remainingUsd: null, secondsLeft720p: null, error: (e as Error).message });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 120_000);
    return () => clearInterval(id);
  }, []);

  const save = async () => {
    const n = Number(draft.replace(",", "."));
    if (!Number.isFinite(n) || n < 0) return;
    setLoading(true);
    try {
      setData(await api<HiggsfieldPayload>("/api/higgsfield/balance", { method: "PATCH", body: JSON.stringify({ balanceUsd: n }) }));
      setEditing(false);
    } finally {
      setLoading(false);
    }
  };

  if (data && !data.configured) return null;

  const remaining = data?.remainingUsd ?? null;
  const low = remaining !== null && remaining < 5;

  return (
    <div
      className="rounded-[12px] px-3.5 py-3"
      style={{
        background: "var(--surface)",
        border: `1px solid ${low ? "color-mix(in srgb, var(--warning) 45%, transparent)" : "var(--border)"}`,
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="label-xs">Solde Higgsfield</span>
        <div className="flex items-center gap-1">
          <button
            className="btn btn-ghost btn-sm !h-[20px] !px-1.5 !text-[11px]"
            onClick={() => {
              setDraft(data?.balanceUsd !== null && data?.balanceUsd !== undefined ? String(data.balanceUsd) : "");
              setEditing((v) => !v);
            }}
            title="Saisir le solde en dollars lu sur console.higgsfield.ai (affiché ensuite en euros)"
          >
            ✎
          </button>
          <button className="btn btn-ghost btn-sm !h-[20px] !px-1.5 !text-[11px]" onClick={() => void load()} disabled={loading} title="Rafraîchir">
            {loading ? <span className="spinner" /> : "↻"}
          </button>
        </div>
      </div>

      {editing ? (
        <div className="flex items-center gap-1.5 mt-1.5">
          <input
            className="input num !h-[28px] !text-[12px] w-full"
            type="number"
            step="0.01"
            min="0"
            placeholder="Solde en $"
            value={draft}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void save();
              if (e.key === "Escape") setEditing(false);
            }}
          />
          <button className="btn btn-primary btn-sm !h-[28px]" onClick={() => void save()} disabled={loading}>
            OK
          </button>
        </div>
      ) : remaining === null ? (
        <p className="text-[12px] mt-1.5 leading-snug dim">
          Solde inconnu —{" "}
          <button className="link" onClick={() => setEditing(true)}>
            saisir
          </button>{" "}
          le montant de{" "}
          <a className="link" href="https://console.higgsfield.ai" target="_blank" rel="noreferrer">
            la console
          </a>
          .
        </p>
      ) : (
        <>
          <div className="flex items-baseline gap-1.5 mt-1.5">
            <span className="text-[22px] font-medium num" style={{ letterSpacing: "-0.03em" }}>
              {fmtUsdInEur(remaining)}
            </span>
            <span className="dim text-[11.5px]">estimés</span>
          </div>
          <div className="flex items-center justify-between gap-2 mt-0.5">
            <span className="mono text-[11.5px]" style={{ color: low ? "var(--warning)" : "var(--text-2)" }}>
              ≈ {data?.secondsLeft720p ?? 0} s Genjutsu 720p
            </span>
            {low && <span className="badge badge-warn !py-0">Bas</span>}
          </div>
          {data && data.jobs > 0 && (
            <p className="text-[11px] mt-1 dim leading-snug">
              {data.jobs} rendu{data.jobs > 1 ? "s" : ""} déduit{data.jobs > 1 ? "s" : ""} ({fmtUsdInEur(data.spentUsd)}) depuis ta saisie.
            </p>
          )}
        </>
      )}
    </div>
  );
}

/* -------------------------------- Nav ---------------------------------- */

interface Today {
  reelsDone: number;
  reelsGoal: number;
  channelDone: number;
  channelGoal: number;
  storyCount: number;
  photosDone: number;
  photosGoal: number;
  theme: string;
}

/** Pastille d'objectif : verte une fois atteint. */
function Goal({ label, done, goal }: { label: string; done: number; goal: number }) {
  const ok = done >= goal;
  return (
    <span
      className="inline-flex items-center gap-1.5 px-2 h-[22px] rounded-full mono text-[10.5px] uppercase whitespace-nowrap"
      style={{
        letterSpacing: "0.03em",
        background: ok ? "color-mix(in srgb, var(--emerald) 10%, var(--surface))" : "var(--surface)",
        border: `1px solid ${ok ? "color-mix(in srgb, var(--emerald) 30%, transparent)" : "var(--border)"}`,
        color: ok ? "var(--emerald)" : "var(--text-2)",
      }}
      title={`${label} : ${done} sur ${goal}`}
    >
      <span>{label}</span>
      <span style={{ color: ok ? "inherit" : "var(--text)" }}>
        {done}/{goal}
      </span>
      {ok && "✓"}
    </span>
  );
}

/**
 * Objectifs du jour, presents sur toutes les pages.
 *
 * Le Shell etant monte partout, la barre tape une route dediee et minuscule
 * plutot que de charger les collections completes a chaque navigation.
 */
function DailyBar() {
  const pathname = usePathname();
  const [today, setToday] = useState<Today | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/api/today", { cache: "no-store" })
      .then((r) => r.json())
      .then((d: Today) => { if (alive) setToday(d); })
      .catch(() => {});
    return () => { alive = false; };
    // Rechargé à chaque navigation : les compteurs bougent pendant la session.
  }, [pathname]);

  if (!today) return null;

  return (
    <Link href="/" className="flex items-center gap-1.5 min-w-0" title={today.theme}>
      <span className="label-xs hidden sm:inline mr-1">Aujourd&apos;hui</span>
      <Goal label="Reels" done={today.reelsDone} goal={today.reelsGoal} />
      <Goal label="Canal" done={today.channelDone} goal={today.channelGoal} />
      <Goal label="Photos/sem." done={today.photosDone} goal={today.photosGoal} />
      <span
        className="inline-flex items-center gap-1 px-2 h-[22px] rounded-full mono text-[10.5px] uppercase whitespace-nowrap"
        style={{
          letterSpacing: "0.03em",
          background: today.storyCount > 0
            ? "color-mix(in srgb, var(--emerald) 10%, var(--surface))"
            : "var(--surface)",
          border: `1px solid ${
            today.storyCount > 0 ? "color-mix(in srgb, var(--emerald) 30%, transparent)" : "var(--border)"
          }`,
          color: today.storyCount > 0 ? "var(--emerald)" : "var(--text-2)",
        }}
        title={today.storyCount > 0 ? `${today.storyCount} story en ligne` : "Aucune story aujourd'hui"}
      >
        Story {today.storyCount > 0 ? "✓" : "—"}
      </span>
      {today.theme && (
        <span className="dim text-[12px] truncate hidden lg:inline ml-1.5">{today.theme}</span>
      )}
    </Link>
  );
}

/**
 * Menu principal.
 *
 * La section « Sales » est la seule visible pour un setter ou un closer : le
 * reste du tool (studio IA, contenus, reglages) ne les concerne pas, et le
 * middleware leur en refuse de toute facon l'acces.
 */
const NAV: { section: string; items: { href: string; label: string; icon: string }[] }[] = [
  {
    section: "Sales",
    items: [
      { href: "/sales/dashboard", label: "Sales Dashboard", icon: "◎" },
      { href: "/sales/leads", label: "Leads", icon: "☏" },
      { href: "/sales/messages", label: "Messages", icon: "✉" },
      { href: "/sales/rendez-vous", label: "CRM", icon: "▤" },
      { href: "/meet", label: "Lien Meet", icon: "▶" },
      { href: "/sales/commissions", label: "Commissions", icon: "▦" },
      { href: "/va/outreach", label: "Outreach VA", icon: "✉" },
      { href: "/sales/guide", label: "Guide d'utilisation", icon: "?" },
    ],
  },
  {
    section: "Contenu",
    items: [
      { href: "/instagram", label: "Instagram", icon: "◈" },
      { href: "/insights", label: "Winning Format", icon: "◎" },
      { href: "/content", label: "Concurrence", icon: "◫" },
      { href: "/transcript", label: "Transcript", icon: "≡" },
      { href: "/swipe", label: "Swipe file", icon: "⇥" },
      { href: "/swipe/reels", label: "Tinder des Reels", icon: "♥" },
    ],
  },
  {
    section: "Content OS",
    items: [
      { href: "/content-os", label: "Aujourd'hui", icon: "☀" },
      { href: "/content-os/strategie", label: "Stratégie", icon: "◎" },
      { href: "/content-os/pipeline", label: "Pipeline", icon: "▦" },
      { href: "/content-os/ressources", label: "Ressources & roadmap", icon: "▤" },
    ],
  },
  {
    section: "Création",
    items: [
      { href: "/studio", label: "Studio IA", icon: "✦" },
      { href: "/acces-studio", label: "Accès Studio", icon: "⚿" },
      { href: "/montage-rapide", label: "Montage rapide", icon: "⏵" },
      { href: "/montage", label: "Espace monteur", icon: "✂" },
      { href: "/temoignages", label: "Témoignages", icon: "★" },
      { href: "/tournage", label: "Kit tournage", icon: "▶" },
      { href: "/youtube", label: "Vidéos YouTube", icon: "▶" },
    ],
  },
  {
    section: "Education",
    items: [
      { href: "/formation/suivi", label: "Suivi des élèves", icon: "◎" },
      { href: "/formation/eleves", label: "Accès élèves", icon: "⚿" },
      { href: "/formation/espace", label: "Espaces élèves", icon: "▦" },
      { href: "/formation", label: "Vue élève", icon: "▶" },
      { href: "/formation/ressources", label: "Ressources (PDF)", icon: "▣" },
    ],
  },
  {
    section: "Business",
    items: [
      { href: "/eleves", label: "Élèves", icon: "✓" },
      { href: "/eleves/nouveau", label: "Assistant (chat)", icon: "💬" },
      { href: "/eleves/onboarding", label: "Onboarding élèves", icon: "✉" },
      { href: "/boutiques", label: "Générateur boutique client", icon: "🛍" },
      { href: "/sales/agenda", label: "Agenda des calls", icon: "☏" },
      { href: "/pubs/creas", label: "Ads & Scripts", icon: "▶" },
      { href: "/mediabuying", label: "Meta Ads", icon: "◐" },
      { href: "/pubs", label: "Ads (saisie manuelle)", icon: "▤" },
      { href: "/equipe", label: "Équipe", icon: "⚇" },
    ],
  },
  {
    section: "Perso",
    items: [
      { href: "/marque", label: "Ma marque", icon: "◆" },
      { href: "/ressources", label: "Ressources", icon: "▤" },
      { href: "/todo", label: "To-do", icon: "☑" },
      { href: "/brouillons", label: "Brouillons", icon: "✎" },
      { href: "/reglages", label: "Réglages", icon: "⚙" },
    ],
  },
];

/**
 * Menu simple (par défaut depuis le 2026-10-22) : l'essentiel, cinq
 * sections. Le menu complet reste à un clic (« Tout le menu » en bas), rien
 * n'est supprimé : chaque page garde son adresse.
 */
const SIMPLE_NAV: typeof NAV = [
  {
    section: "Ventes",
    items: [
      { href: "/sales/dashboard", label: "Sales Dashboard", icon: "◎" },
      { href: "/sales/leads", label: "Leads", icon: "☏" },
      { href: "/sales/rendez-vous", label: "CRM", icon: "▤" },
      { href: "/eleves/nouveau", label: "Assistant (chat)", icon: "💬" },
    ],
  },
  {
    section: "Contenu",
    items: [
      { href: "/instagram", label: "Instagram", icon: "◈" },
      { href: "/insights", label: "Winning Format", icon: "◎" },
      { href: "/transcript", label: "Transcript", icon: "≡" },
      { href: "/swipe", label: "Swipe file", icon: "⇥" },
      { href: "/swipe/reels", label: "Tinder des Reels", icon: "♥" },
      { href: "/studio", label: "Studio IA", icon: "✦" },
      { href: "/content-os", label: "Content OS", icon: "☀" },
    ],
  },
  {
    section: "Élèves",
    items: [
      { href: "/formation/suivi", label: "Suivi des élèves", icon: "◎" },
      { href: "/formation/eleves", label: "Accès élèves", icon: "⚿" },
      { href: "/formation/espace", label: "Espaces élèves", icon: "▦" },
      { href: "/formation", label: "Vue élève", icon: "▶" },
      { href: "/eleves/onboarding", label: "Onboarding élèves", icon: "✉" },
      { href: "/boutiques", label: "Générateur boutique", icon: "🛍" },
    ],
  },
  {
    section: "Réglages",
    items: [
      { href: "/marque", label: "Ma marque", icon: "◆" },
      { href: "/brouillons", label: "Brouillons", icon: "✎" },
      { href: "/reglages", label: "Réglages", icon: "⚙" },
    ],
  },
];

const NAV_MODE_KEY = "princexd.nav.full";

/** Marque : carré ardoise + mot-symbole, réutilisé sur la page de connexion. */
export function Brand({ size = "md", mark = "MP", name = "MPGate" }: { size?: "md" | "lg"; mark?: string; name?: string }) {
  const box = size === "lg" ? 30 : 24;
  return (
    <span className="inline-flex items-center gap-2.5">
      <span
        className="grid place-items-center shrink-0 mono"
        style={{
          width: box,
          height: box,
          borderRadius: 8,
          background: "var(--grad-accent)",
          color: "var(--accent-on)",
          boxShadow: "0 4px 12px -4px color-mix(in srgb, var(--accent) 60%, transparent)",
          fontSize: size === "lg" ? 11 : 9.5,
          letterSpacing: "0.02em",
        }}
      >
        {mark}
      </span>
      <span
        className="font-medium"
        style={{ fontSize: size === "lg" ? 17 : 14.5, letterSpacing: "-0.025em" }}
      >
        {name}
      </span>
    </span>
  );
}

/**
 * Badge du membre connecte, avec sa sortie.
 *
 * Rien pour moi, et rien non plus en apercu : dans ce cas c'est le selecteur
 * de vue juste au-dessus qui sert a revenir, un second bouton de sortie
 * n'apporterait que de la confusion.
 */
const ROLE_LABEL: Record<string, string> = {
  owner: "propriétaire",
  admin: "admin",
  setter: "setter",
  closer: "closer",
  editor: "monteur",
  va: "VA outreach",
  student: "élève",
  studio: "Studio IA",
};

/**
 * Pastille « N » a cote du board du monteur : des B-roll ont ete ajoutes
 * depuis sa derniere visite de la bibliotheque. Visible depuis le Studio
 * aussi, pour qu'il ne passe pas a cote.
 */
function BrollNavBadge() {
  const { fresh } = useBrollFresh("editor");
  if (!fresh) return null;
  return (
    <span
      className="ml-auto rounded-full px-1.5 min-w-[18px] text-center text-[10.5px] font-semibold num"
      style={{ background: "var(--accent)", color: "var(--accent-on)" }}
      title={`${fresh} nouveau${fresh > 1 ? "x" : ""} B-roll`}
    >
      {fresh}
    </span>
  );
}

/**
 * Eleve qui est aussi le monteur : un gros bouton en bas de sa plateforme
 * qui bascule sa session vers l'espace monteur (et, cote monteur, le bouton
 * du retour). Bien visible : « il va me dire qu'il ne voit pas le bouton ».
 */
function EditorSwitch() {
  const { session } = useSession();
  const [busy, setBusy] = useState(false);
  if (!session) return null;
  const toEditor = session.role === "student" && session.editorAccess;
  const toStudent = session.role === "editor" && Boolean(session.studentId);
  if (!toEditor && !toStudent) return null;
  const go = async () => {
    setBusy(true);
    try {
      const r = await api<{ redirect: string }>("/api/formation/monteur", { method: toEditor ? "POST" : "DELETE" });
      forgetSession();
      window.location.href = r.redirect;
    } catch {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      className="btn btn-primary w-full justify-center mb-2.5 !h-[44px] !text-[14px] font-semibold"
      style={{ boxShadow: "0 0 0 3px color-mix(in srgb, var(--accent) 30%, transparent)" }}
      onClick={() => void go()}
      disabled={busy}
      title={toEditor ? "Ouvrir ton espace monteur (vidéos à monter, témoignages, Studio IA)" : "Revenir à ta formation Scale X"}
    >
      {busy ? "…" : toEditor ? "🎬 Espace monteur" : "🎓 Retour à Scale X"}
    </button>
  );
}

/**
 * Membre Studio en anglais : l'interface est traduite à l'affichage
 * (lib/dom-translate, chargé seulement pour lui).
 */
function DomTranslate() {
  useEffect(() => {
    let stop: (() => void) | null = null;
    let alive = true;
    void import("@/lib/dom-translate").then((m) => {
      if (alive) stop = m.startDomTranslation();
    });
    return () => {
      alive = false;
      stop?.();
    };
  }, []);
  return null;
}

function SessionBadge() {
  const { session } = useSession();
  if (!session || session.role === "anonyme") return null;
  // Le proprietaire n'a une sortie que s'il s'est connecte (site en ligne).
  if (session.role === "owner" && !session.canLogout) return null;
  if (session.impersonated) return null;

  const logout = async () => {
    await api("/api/sales/session", { method: "DELETE" }).catch(() => {});
    forgetSession();
    window.location.href = "/login";
  };

  return (
    <div className="flex items-center justify-between gap-2 mb-2.5 px-1">
      <span className="min-w-0">
        <span className="block text-[13px] font-medium truncate">{session.memberName}</span>
        <span className="label-xs">{ROLE_LABEL[session.role] ?? session.role}</span>
      </span>
      <button className="btn btn-ghost btn-sm shrink-0" onClick={() => void logout()} title="Se déconnecter">
        ⏻
      </button>
    </div>
  );
}

export function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  /* Ordinateur : barre de gauche repliable en un clic, ouverte par defaut, choix garde sur l'appareil. */
  const [sideHidden, setSideHidden] = useLocalState("mvp-sidebar-hidden", false);
  // Menu simple par défaut ; « Tout le menu » se souvient du choix sur cet appareil.
  const [fullNav, setFullNav] = useState(false);
  useEffect(() => {
    try {
      setFullNav(localStorage.getItem(NAV_MODE_KEY) === "1");
    } catch {
      // Stockage indisponible : menu simple.
    }
  }, []);
  const toggleNav = () => {
    const next = !fullNav;
    setFullNav(next);
    try {
      localStorage.setItem(NAV_MODE_KEY, next ? "1" : "0");
    } catch {
      // ignoré
    }
  };
  const { session, loading: sessionLoading } = useSession();

  // Referme le tiroir mobile dès qu'on change de page.
  useEffect(() => setOpen(false), [pathname]);

  // Un commercial ne voit que son espace : afficher des liens qui renvoient
  // vers une redirection est une fausse promesse.
  const isSalesOnly = session?.role === "setter" || session?.role === "closer";
  // Le monteur ne voit que ses deux outils : son board et le Studio IA.
  const isEditor = session?.role === "editor";
  // La VA de prospection ne voit qu'une page : la sienne.
  const isVa = session?.role === "va";
  // Un eleve ne voit que sa formation.
  const isStudent = session?.role === "student";
  // Membre Studio IA : le Studio seul, rien d'autre.
  const isMember = session?.role === "studio";
  /* Verrou du parcours élève : rechargé à chaque étape validée (événement formation:gate). */
  const [gateTabs, setGateTabs] = useState<GateTabState[]>([]);
  useEffect(() => {
    if (!isStudent) return;
    const load = () =>
      api<{ tabs: GateTabState[] }>("/api/formation/gate")
        .then((g) => setGateTabs(g.tabs))
        .catch(() => setGateTabs([]));
    load();
    window.addEventListener("formation:gate", load);
    return () => window.removeEventListener("formation:gate", load);
  }, [isStudent]);
  /* Habillage « galaxie » du Sales Dashboard (admin) : fond animé, curseur, vert émeraude / rouge sang. */
  const isSalesDash = !isStudent && pathname === "/sales/dashboard";
  const nav = isSalesOnly
    ? NAV.filter((g) => g.section === "Sales").map((g) => ({ ...g, items: g.items.filter((i) => i.href !== "/va/outreach" && i.href !== "/meet") }))
    : isVa
      ? [{ section: "Outreach", items: [{ href: "/va/outreach", label: "Instagram Outreach", icon: "✉" }] }]
      : isStudent
        ? [
            {
              section: "Scale X",
              items: [
                { href: "/formation", label: "Accueil", icon: "◈" },
                { href: "/formation/demarrage", label: "Démarrage", icon: "⚑" },
                { href: "/formation/produit", label: "Recherche produit · BrandSearch", icon: "◎" },
                { href: "/formation/creatives", label: "Créatives", icon: "✦" },
                { href: "/formation/boutique", label: "Ta boutique", icon: "⌂" },
                { href: "/formation/produit-instagram", label: "Recherche produit · Instagram", icon: "◉" },
                { href: "/formation/shopify", label: "Astuces Shopify", icon: "✚" },
                { href: "/formation/meta", label: "Campagnes Meta", icon: "▲" },
                { href: "/formation/studio", label: "Studio IA", icon: "◐" },
                { href: "/formation/espace", label: "Mon espace", icon: "▦" },
                { href: "/formation/etapes", label: "Mes étapes", icon: "☑" },
                { href: "/formation/sop", label: "SOP", icon: "≡" },
                { href: "/formation/sops", label: "Ressources", icon: "▤" },
                { href: "/formation/appel", label: "Réserver un appel", icon: "☏" },
                { href: "/formation/checklist", label: "Checklist avant de lancer", icon: "✓" },
              ],
            },
          ]
      : isMember
      ? [
          {
            section: "Studio IA",
            items: [
              { href: "/studio?kind=image", label: "Image", icon: "✦" },
              { href: "/studio?kind=video", label: "Vidéo", icon: "▶" },
              { href: "/studio?kind=swap", label: "Swap vidéo", icon: "⇄" },
              { href: "/studio?kind=create", label: "Création", icon: "◐" },
            ],
          },
        ]
      : isEditor
      ? [
          {
            section: "Montage",
            items: [
              { href: "/monteur", label: "Mes vidéos à monter", icon: "✂", extra: <BrollNavBadge /> },
              { href: "/monteur/temoignages", label: "Témoignages", icon: "★" },
              { href: "/studio?kind=swap", label: "Swap vidéo (IA)", icon: "✦" },
              { href: "/studio?kind=talk", label: "Photo qui parle", icon: "◉" },
            ],
          },
        ]
      : fullNav
        ? NAV
        : SIMPLE_NAV;

  return (
    <div className={`min-h-screen flex ${isStudent ? "sx-skin" : isSalesDash ? "sd-skin" : ""}`}>
      {isStudent && <ScaleXBackdrop />}
      {isStudent && <ScaleXCursor />}
      {isSalesDash && <SalesGalaxyBackdrop />}
      {isSalesDash && <SalesCursor />}
      {open && (
        <div
          className="fixed inset-0 z-30 md:hidden"
          style={{ background: "rgb(35 49 55 / 0.35)", backdropFilter: "blur(2px)" }}
          onClick={() => setOpen(false)}
        />
      )}

      {/*
        Barre latérale posée sur le fond de page, séparée par un simple
        liseré : le contenu et la navigation partagent la même surface, comme
        les sections de Qoves.
      */}
      <aside
        className={`fixed md:sticky top-0 z-40 h-screen w-[236px] shrink-0 flex flex-col transition-[transform,margin] duration-200 ${
          open ? "translate-x-0" : "-translate-x-full"
        } ${sideHidden ? "md:-translate-x-full md:-ml-[236px]" : "md:translate-x-0"}`}
        style={
          isStudent
            ? { background: "rgba(7, 11, 20, 0.55)", backdropFilter: "blur(16px)", WebkitBackdropFilter: "blur(16px)", borderRight: "1px solid var(--border)" }
            : isSalesDash
              ? { background: "color-mix(in srgb, var(--bg) 62%, transparent)", backdropFilter: "blur(16px)", WebkitBackdropFilter: "blur(16px)", borderRight: "1px solid var(--border)" }
              : { background: "var(--bg)", borderRight: "1px solid var(--border)" }
        }
      >
        <div className="pl-5 pr-2 h-[60px] flex items-center justify-between gap-2 shrink-0">
          {isStudent ? <ScaleXLogo height={22} /> : <Brand />}
          <button
            type="button"
            className="btn btn-ghost btn-sm hidden md:inline-flex shrink-0 !px-2"
            onClick={() => setSideHidden(true)}
            title="Fermer la barre de gauche"
            aria-label="Fermer la barre de gauche"
          >
            «
          </button>
        </div>
        {/* Élève : sa progression, 100 % quand ses campagnes sont lancées. */}
        {isStudent && gateTabs.length > 0 && (
          <div className="px-5 pb-3 shrink-0" title={`${gateTabs.filter((t) => t.done).length} étape${gateTabs.filter((t) => t.done).length > 1 ? "s" : ""} sur ${gateTabs.length}`}>
            <div className="flex items-center justify-between text-[11px]">
              <span className="label-xs">{gateProgress(gateTabs) === 100 ? "🚀 Lancé" : "Ta progression"}</span>
              <span className="num font-semibold" style={{ color: gateProgress(gateTabs) === 100 ? "var(--good)" : "var(--accent)" }}>
                {gateProgress(gateTabs)} %
              </span>
            </div>
            <div className="sx-progress mt-1.5" style={{ height: 6 }}>
              <span style={{ width: `${gateProgress(gateTabs)}%`, ...(gateProgress(gateTabs) === 100 ? { background: "var(--good)", animation: "none" } : {}) }} />
            </div>
          </div>
        )}

        <nav className="flex-1 overflow-y-auto px-3 pb-3">
          {/*
            Le menu attend la session : rendu tout de suite avec le menu
            complet, un monteur voyait vingt liens se prefetcher (autant de
            redirections inutiles) avant de se replier sur ses deux pages.
          */}
          {sessionLoading && !session ? (
            <div className="flex flex-col gap-2 px-3 pt-1" aria-hidden>
              {[88, 120, 96, 110, 72].map((w, i) => (
                <span key={i} className="skeleton block h-[14px] rounded-full" style={{ width: w, opacity: 0.6 }} />
              ))}
            </div>
          ) : null}
          {(!sessionLoading || session) && nav.map((group) => (
            <div key={group.section} className="mb-5">
              <div className="label-xs px-3 mb-2">{group.section}</div>
              <div className="flex flex-col gap-[3px]">
                {group.items.map((item) => {
                  // Le monteur a des liens avec paramètre (/studio?kind=swap) : on
                  // compare le chemin seul, et la query désigne l'onglet actif.
                  const [itemPath, itemQuery] = item.href.split("?");
                  const active =
                    pathname === itemPath &&
                    (!itemQuery || (typeof window !== "undefined" && window.location.search.includes(itemQuery)));
                  // Parcours élève : un onglet verrouillé se voit (cadenas) mais ne s'ouvre pas.
                  // En « Voir comme » (admin), tout s'ouvre : le cadenas reste, en info.
                  const gateTab = isStudent ? gateTabs.find((t) => t.href === itemPath) : undefined;
                  const previewLock = Boolean(gateTab?.unlocked && gateTab.blockedBy);
                  if (gateTab && !gateTab.unlocked) {
                    /* Verrou désactivé (LOCK_CHAIN = false) : texte inactif. */
                    return (
                      <span
                        key={item.href}
                        className="nav-link flex items-center gap-2.5 px-3 h-[34px] rounded-full text-[13.5px] cursor-not-allowed"
                        style={{ color: "var(--text-3)", opacity: 0.7 }}
                        title={gateTab.blockedBy?.kind === "approval" ? "S'ouvre quand Mady a validé ton formulaire d'onboarding" : gateTab.blockedBy?.kind === "tab" ? `Termine d'abord « ${gateTab.blockedBy.label} »` : "Verrouillé"}
                      >
                        <span className="w-[14px] text-center text-[12px]">🔒</span>
                        {item.label}
                      </span>
                    );
                  }
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      className="nav-link flex items-center gap-2.5 px-3 h-[34px] rounded-full text-[13.5px]"
                      data-active={active}
                      title={previewLock ? "Verrouillé pour l'élève (aperçu : ouvert pour toi)" : undefined}
                      style={{
                        color: active ? "var(--accent)" : "var(--text-2)",
                        fontWeight: active ? 600 : 400,
                      }}
                    >
                      <span
                        className="w-[14px] text-center text-[12px]"
                        style={{ color: active ? "var(--accent)" : "var(--text-3)" }}
                      >
                        {item.icon}
                      </span>
                      {item.label}
                      {gateTab?.done && (
                        <span className="ml-auto text-[11px]" style={{ color: "var(--good)" }}>
                          ✓
                        </span>
                      )}
                      {(item as { extra?: React.ReactNode }).extra}
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="p-3 shrink-0" style={{ borderTop: "1px solid var(--border)" }}>
          {!isSalesOnly && !isEditor && !isVa && !isStudent && !isMember && (
            <button type="button" className="btn btn-sm btn-ghost w-full justify-start mb-1 !text-[12px]" onClick={toggleNav}>
              {fullNav ? "◂ Menu simple" : "Tout le menu ▸"}
            </button>
          )}
          <ViewSwitcher />
          <EditorSwitch />
          <SessionBadge />
          {/* Le solde de credits IA ne concerne pas l'equipe commerciale. */}
          {!isSalesOnly && !isVa && <CreditsWidget />}
          {!isSalesOnly && !isVa && !isStudent && !isMember && <HiggsfieldWidget />}
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        <header
          className="sticky top-0 z-20 h-[60px] flex items-center justify-between gap-3 px-5 lg:px-8"
          style={{
            background: "color-mix(in srgb, var(--bg) 85%, transparent)",
            backdropFilter: "blur(12px)",
            borderBottom: "1px solid var(--border)",
          }}
        >
          {/* Téléphone : ouvre le menu par-dessus. Ordinateur : ferme / rouvre la barre de gauche. */}
          <button
            className="btn btn-ghost btn-sm shrink-0"
            onClick={() => (window.matchMedia("(min-width: 768px)").matches ? setSideHidden((v) => !v) : setOpen(true))}
            aria-label="Menu"
            title={sideHidden ? "Ouvrir la barre de gauche" : "Fermer la barre de gauche"}
          >
            ☰
          </button>
          {/* Sur téléphone, les objectifs du jour défilent horizontalement au lieu de déborder. */}
          <div className="min-w-0 flex-1 overflow-x-auto scroll-x">
            {/* Attendre la session : monté trop tôt, le monteur déclenchait un appel refusé à /api/today. */}
            {session && !isSalesOnly && !isEditor && !isVa && !isStudent && !isMember && <DailyBar />}
          </div>
          <div className="hidden md:block shrink-0">
            <Clocks />
          </div>
          {session && !isEditor && !isVa && !isStudent && !isMember && (
            <div className="shrink-0">
              <AlertsBell />
            </div>
          )}
          <div className="shrink-0">
            <RefreshButton />
          </div>
          <div className="shrink-0">
            <ThemeToggle />
          </div>
        </header>

        {/*
          Colonne centrée, bornée à 1240 px.
          En pleine largeur, un grand écran dispersait les cartes et les
          tableaux d'un bord à l'autre ; trop étroit, tout se tassait. Cette
          largeur garde les blocs lisibles d'un seul regard, comme les sections
          de Qoves, avec une respiration latérale qui grandit avec l'écran.
        */}
        <main className="relative z-[1] flex-1 w-full px-4 py-5 sm:px-6 sm:py-6 lg:px-8 lg:py-8">
          {/* La cle force le rejeu de l'animation a chaque page. */}
          {/* Leads et Messages sont plus larges (deux colonnes de leads), sans aller d'un bord a l'autre d'un ecran ultra-large. */}
          <div key={pathname} className={`rise w-full mx-auto ${pathname.startsWith("/sales/leads") || pathname.startsWith("/sales/messages") ? "max-w-[1560px]" : "max-w-[1240px]"}`}>{children}</div>
        </main>
      </div>

      {/* Hors du <main> : il ne doit pas etre remonte a chaque navigation. */}
      {!isVa && <JobsDock studioJobs />}
      {/* Chat « Nouvel élève » (admin seulement) : bulle en bas à droite, sauf sur la page du chat. */}
      {session?.isAdmin && !pathname.startsWith("/eleves/nouveau") && <NewStudentChat variant="widget" />}
      <NewVersionBanner />
      {session?.lang === "en" && <DomTranslate />}
    </div>
  );
}

/* ------------------------- Nouvelle version en ligne ------------------------ */

/**
 * Un onglet ouvert avant un deploiement garde l'ancien code : l'envoi de
 * fichiers d'un seul bloc, l'ancienne liste « A appeler »… et rien ne le
 * dit. On compare l'identifiant de build a celui du chargement, toutes les
 * cinq minutes et au retour sur l'onglet, et on propose de recharger.
 */
function NewVersionBanner() {
  const [stale, setStale] = useState(false);

  useEffect(() => {
    let initial = "";
    let alive = true;
    const check = async () => {
      try {
        const r = await fetch("/api/version", { cache: "no-store" });
        const { build } = (await r.json()) as { build?: string };
        if (!alive || !build || build === "dev") return;
        if (!initial) initial = build;
        else if (build !== initial) setStale(true);
      } catch {
        // Reseau coupe : on reessaiera au prochain tour.
      }
    };
    void check();
    const id = setInterval(() => void check(), 5 * 60_000);
    const wake = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => {
      alive = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
    };
  }, []);

  if (!stale) return null;
  return (
    <div
      className="fixed left-1/2 -translate-x-1/2 z-40 rise flex items-center gap-3 px-4 py-2.5 rounded-[10px]"
      style={{ top: 12, background: "var(--surface)", border: "1px solid var(--accent)", boxShadow: "var(--shadow-lg)" }}
    >
      <span className="text-[12.5px]">Une nouvelle version du tool est en ligne.</span>
      <button className="btn btn-sm btn-primary" onClick={() => window.location.reload()}>
        Recharger
      </button>
    </div>
  );
}
