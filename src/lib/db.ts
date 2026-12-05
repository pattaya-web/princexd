import fs from "fs";
import path from "path";
import { AsyncLocalStorage } from "node:async_hooks";
import type { CollectionName, DB, Settings } from "./types";
import { applySoloCloser, purgeSalim } from "./sales/closers";
import { seedFreeStudent } from "./eleves/seed-student";

const DATA_DIR = path.join(process.cwd(), "data");
const DB_PATH = path.join(DATA_DIR, "db.json");

export const DEFAULT_SETTINGS: Settings = {
  kieApiKey: "",
  kieTextModel: "gemini-3-pro",
  creditUsdRate: 0.005,
  usdToEur: 0.92,
  followersGoal: 10000,
  followersStart: 9500,
  igHandle: "",
  igAccessToken: "",
  igUserId: "",
  igVerified: true,
  igChannelMembers: 0,
  igUnfollows: {},
  postFilterKeywords: "commente",
  openaiApiKey: "",
  transcribeModel: "gpt-4o-mini-transcribe",
  elevenLabsApiKey: "",
  higgsfieldKeyId: "",
  higgsfieldKeySecret: "",
  igProfile: null,
  timezones: [
    { label: "Paris", tz: "Europe/Paris" },
    { label: "New York", tz: "America/New_York" },
    { label: "Dubaï", tz: "Asia/Dubai" },
  ],
  iclosedApiKey: "",
  iclosedIcsUrl: "",
  brandContext:
    "Je vends du coaching e-commerce (Shopify). Ma cible : des gens qui veulent lancer ou scaler une boutique. " +
    "Mon contenu Instagram sert à générer des appels de vente. Ton : direct, concret, preuve par les chiffres, zéro bullshit.",
  storyPlan: {
    "1": ["value", "daily-life", "cta-call"],
    "2": ["proof-shopify", "lifestyle", "engagement"],
    "3": ["value", "coulisses", "cta-call"],
    "4": ["temoignage", "daily-life", "engagement"],
    "5": ["proof-shopify", "value", "cta-call"],
    "6": ["lifestyle", "daily-life", "engagement"],
    "0": ["coulisses", "value", "cta-call"],
  },
  weekPlan: {
    "1": { theme: "Dashboard Shopify + CTA call", objectif: "Preuve + prise de calls" },
    "2": { theme: "Lifestyle + résultat élève", objectif: "Personal brand + social proof" },
    "3": { theme: "Value e-commerce + dashboard", objectif: "Autorité / expertise" },
    "4": { theme: "Case study élève + CTA coaching", objectif: "Conversion" },
    "5": { theme: "Résultats de la semaine + lifestyle", objectif: "Crédibilité + aspiration" },
    "6": { theme: "Tips créa, Meta Ads, Shopify", objectif: "Éduquer + chauffer l'audience" },
    "0": { theme: "Story perso + bilan + CTA call", objectif: "Connexion + remplir les calls" },
  },
  dailyReelsGoal: 3,
  dailyChannelGoal: 6,
  weeklyPhotoGoal: 4,
  editorAccessCode: "",
  editorName: "Monteur",
  salesCurrency: "EUR",
  salesAutoImport: false,
  salesDefaultSetterId: "",
  salesDefaultCloserId: "",
  salesOwnerMemberId: "",
  // Calendrier iClosed de l'admin : chaque setter recoit ce lien signe a son nom.
  salesBookingUrl: "https://app.iclosed.io/e/mvdyprince/appel-individuel-royalscale",
  salesLastSyncAt: "",
  weeklyReelTargets: { TOFU: 15, MOFU: 5, BOFU: 5 },
  shopThemeZip: null,
};

const EMPTY_DB: DB = {
  settings: DEFAULT_SETTINGS,
  outreachLists: [],
  outreachContacts: [],
  posts: [],
  stories: [],
  followers: [],
  leads: [],
  students: [],
  calls: [],
  resources: [],
  todos: [],
  ads: [],
  team: [],
  swipes: [],
  generations: [],
  studioMarkers: [],
  edits: [],
  creators: [],
  creatorPosts: [],
  saved: [],
  redo: [],
  adFolders: [],
  studioJobs: [],
  studioCharacters: [],
  studioMembers: [],
  uiTranslations: [],
  appointments: [],
  sales: [],
  followUps: [],
  commissionRules: [],
  commissionPayments: [],
  commissionAdjustments: [],
  activityLogs: [],
  callReviews: [],
  reels: [],
  shifts: [],
  workSessions: [],
  testimonials: [],
  investments: [],
  taskChecks: [],
  broll: [],
  adBoards: [],
  courseModules: [],
  courseResources: [],
  courseFaq: [],
  courseSteps: [],
  shops: [],
  shopBuilds: [],
  ytVideos: [],
  contentItems: [],
  metaConnections: [],
  mbSnapshots: [],
  mbSettings: [],
  mbCampaignData: [],
  mbAdData: [],
  mbAuditLogs: [],
  mbDrafts: [],
  messageTemplates: [],
  utmLinks: [],
  settingExamples: [],
  setterTasks: [],
  meetLinks: [],
  drafts: [],
  studentWorkspaces: [],
  salesTasks: [],
  salesReports: [],
};

function ensureFile() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_PATH)) fs.writeFileSync(DB_PATH, JSON.stringify(EMPTY_DB, null, 2), "utf8");
}

/*
 * Cache memoire de la base.
 *
 * db.json pese plusieurs Mo : le relire et le re-parser a chaque requete
 * bloquait le serveur 20 a 40 ms par appel. Un tableau de bord qui charge
 * six collections, plus le sondage des generations toutes les 3 s, suffisait
 * a rendre l'interface saccadee. On garde donc la base parsee en memoire,
 * partagee entre tous les modules via globalThis (Next recharge les modules
 * a chaud en dev), et on ne relit le fichier que si quelqu'un d'autre l'a
 * modifie (mtime).
 *
 * Les ecritures sont regroupees : une rafale d'insertions ne produit qu'un
 * seul fichier, ecrit quelques millisecondes plus tard, et de maniere
 * atomique. Le cache est la source de verite entre deux ecritures.
 */
interface Cache {
  db: DB | null;
  mtimeMs: number;
  flush: ReturnType<typeof setTimeout> | null;
  dirty: boolean;
  hooked: boolean;
}
const g = globalThis as unknown as { __princexdDb?: Cache };
const cache: Cache = (g.__princexdDb ??= { db: null, mtimeMs: 0, flush: null, dirty: false, hooked: false });

function parseFile(): DB {
  let parsed: Partial<DB> = {};
  try {
    parsed = JSON.parse(fs.readFileSync(DB_PATH, "utf8")) as Partial<DB>;
  } catch {
    // Fichier corrompu : on repart d'une base vide plutôt que de crasher le tool.
    parsed = {};
  }
  // Merge avec la structure par défaut pour que l'ajout d'une collection
  // ne casse pas une base existante.
  return {
    ...EMPTY_DB,
    ...parsed,
    settings: { ...DEFAULT_SETTINGS, ...(parsed.settings ?? {}) },
  };
}

export function readDB(): DB {
  ensureFile();
  // Tant qu'une ecriture est en attente, la memoire fait foi : le fichier
  // est en retard sur elle, pas l'inverse.
  if (cache.db && cache.dirty) return cache.db;
  const mtimeMs = fs.statSync(DB_PATH).mtimeMs;
  if (!cache.db || mtimeMs !== cache.mtimeMs) {
    cache.db = parseFile();
    cache.mtimeMs = mtimeMs;
  }
  /*
   * Une collection ajoutee au code apres le chargement de la base en memoire
   * (serveur de dev qui recharge un module, base ancienne) n'existe pas
   * encore : on la cree vide plutot que de planter sur un `unshift`.
   */
  const db = cache.db as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(EMPTY_DB)) {
    if (db[k] === undefined) db[k] = Array.isArray(v) ? [] : v;
  }
  /*
   * Bascule unique en euros (2026-10-06).
   *
   * Les bases creees avant tournaient en USD par defaut sans que personne ne
   * l'ait choisi ; l'equipe vend en euros. On ne force qu'une fois, puis la
   * date sert de verrou : un passage volontaire en USD dans Reglages est
   * ensuite respecte.
   */
  const settings = cache.db.settings;
  if (!settings.salesCurrencyEurAt) {
    if (settings.salesCurrency === "USD") settings.salesCurrency = "EUR";
    settings.salesCurrencyEurAt = new Date().toISOString();
    writeDB(cache.db);
  }
  // Les ventes, regles et versements portent leur propre devise : les
  // montants saisis etaient deja des euros, seule l'etiquette etait fausse.
  if (!settings.salesEurRecordsAt) {
    const fix = (rows: { currency: string }[]) => {
      for (const r of rows) if (r.currency === "USD") r.currency = "EUR";
    };
    fix(cache.db.sales);
    fix(cache.db.commissionRules);
    fix(cache.db.commissionPayments);
    settings.salesEurRecordsAt = new Date().toISOString();
    writeDB(cache.db);
  }
  /*
   * Une vente par rendez-vous (2026-10-10).
   *
   * Avant le 2026-10-05, re-enregistrer « closé » sur le meme call creait une
   * seconde vente : la fiche montrait l'une, le CRM et le dashboard l'autre.
   * On garde, par rendez-vous, la vente mise a jour le plus recemment (celle
   * que la fiche affiche) et on annule les autres, une seule fois.
   */
  if (!settings.salesDedupedAt) {
    const byAppt = new Map<string, typeof cache.db.sales>();
    for (const s of cache.db.sales) {
      if (s.status === "cancelled" || !s.appointmentId) continue;
      byAppt.set(s.appointmentId, [...(byAppt.get(s.appointmentId) ?? []), s]);
    }
    const now = new Date().toISOString();
    for (const group of byAppt.values()) {
      if (group.length < 2) continue;
      const keep = [...group].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      for (const s of group) {
        if (s === keep) continue;
        s.status = "cancelled";
        s.notes = `${s.notes ? `${s.notes}\n` : ""}Doublon annulé automatiquement le ${now.slice(0, 10)} : la vente ${keep.id} fait foi.`;
        s.updatedAt = now;
      }
    }
    settings.salesDedupedAt = now;
    writeDB(cache.db);
  }
  /*
   * Closer unique (2026-10-13).
   *
   * Salim quitte l'equipe et, tant qu'aucun closer n'est recrute, le
   * proprietaire close lui-meme : son compte devient le seul closer et le
   * closer par defaut, tout ce qui est encore ouvert passe sous son nom.
   * Voir lib/sales/closers.ts ; la date sert de verrou.
   */
  if (!settings.salesSoloCloserAt) {
    const now = new Date().toISOString();
    const lines = applySoloCloser(cache.db, newId, now);
    cache.db.activityLogs.unshift({
      id: newId(),
      at: now,
      actorId: "",
      actorName: "Système",
      action: "team.solo-closer",
      entity: "member",
      entityId: cache.db.settings.salesOwnerMemberId ?? "",
      summary: `Équipe réorganisée : ${lines.join(" · ")}`,
    });
    settings.salesSoloCloserAt = now;
    writeDB(cache.db);
  }
  /*
   * Salim supprime de partout (2026-10-25) : ses ventes, rendez-vous, leads
   * et relances passent sous mon nom, sa fiche sort de l'equipe. Voir
   * lib/sales/closers.ts ; la date sert de verrou.
   */
  if (!settings.salesSalimPurgedAt) {
    const now = new Date().toISOString();
    const lines = purgeSalim(cache.db, now);
    if (lines.length) {
      cache.db.activityLogs.unshift({
        id: newId(),
        at: now,
        actorId: "",
        actorName: "Système",
        action: "team.purged",
        entity: "member",
        entityId: cache.db.settings.salesOwnerMemberId ?? "",
        summary: `Équipe nettoyée : ${lines.join(" · ")}`,
      });
    }
    settings.salesSalimPurgedAt = now;
    writeDB(cache.db);
  }
  /*
   * Lucas (2026-10-28) : eleve ajoute gratuitement par Mady (il fait son
   * montage video), sans vente. Bascule unique, la date sert de verrou.
   */
  if (!settings.studentLucasAddedAt) {
    const now = new Date().toISOString();
    seedFreeStudent(cache.db, now, newId, { name: "Lucas Menteur", username: "lucas", notes: "Accès offert : il fait le montage vidéo de Mady. Ajouté le 2026-10-28 sans vente." });
    settings.studentLucasAddedAt = now;
    writeDB(cache.db);
  }
  /* Alex (2026-12-05) : élève, accès demandé par Mady, identifiant « alex » sans mot de passe. */
  if (!settings.studentAlexAddedAt) {
    const now = new Date().toISOString();
    seedFreeStudent(cache.db, now, newId, { name: "Alex", username: "alex", notes: "Accès plateforme posé le 2026-12-05 à la demande de Mady, sans vente." });
    settings.studentAlexAddedAt = now;
    writeDB(cache.db);
  }
  // Lucas est aussi le monteur : son bouton « Espace monteur » est ouvert.
  if (!settings.studentLucasEditorAt) {
    const lucas = cache.db.students.find((s) => (s.username ?? "").toLowerCase() === "lucas");
    if (lucas) lucas.editorAccess = true;
    settings.studentLucasEditorAt = new Date().toISOString();
    writeDB(cache.db);
  }
  // Son prenom s'ecrit Luca, sans s : identifiant « luca » et fiche corrigee.
  if (!settings.studentLucaRenamedAt) {
    const lucas = cache.db.students.find((st) => (st.username ?? "").toLowerCase() === "lucas");
    const taken = cache.db.students.some((st) => (st.username ?? "").toLowerCase() === "luca") || cache.db.team.some((m) => (m.username ?? "").toLowerCase() === "luca");
    if (lucas && !taken) {
      lucas.username = "luca";
      lucas.name = lucas.name.replace(/^Lucas/, "Luca");
    }
    settings.studentLucaRenamedAt = new Date().toISOString();
    writeDB(cache.db);
  }
  return cache.db;
}

function flushNow() {
  if (cache.flush) {
    clearTimeout(cache.flush);
    cache.flush = null;
  }
  if (!cache.dirty || !cache.db) return;
  ensureFile();
  // Écriture atomique : on passe par un fichier temporaire pour éviter
  // de laisser un db.json tronqué si le process meurt en plein write.
  const tmp = `${DB_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cache.db, null, 2), "utf8");
  fs.renameSync(tmp, DB_PATH);
  cache.dirty = false;
  cache.mtimeMs = fs.statSync(DB_PATH).mtimeMs;
}

export function writeDB(db: DB) {
  cache.db = db;
  cache.dirty = true;
  if (!cache.flush) cache.flush = setTimeout(flushNow, 40);
}

// Rien ne doit rester en memoire si le process s'arrete entre deux flushs.
if (!cache.hooked) {
  cache.hooked = true;
  process.on("exit", flushNow);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      flushNow();
      process.exit(0);
    });
  }
}

export function getSettings(): Settings {
  return readDB().settings;
}

/*
 * Cle KIE de la requete en cours.
 *
 * Un eleve travaille dans le Studio avec SA cle (sur ses credits) : la route
 * enveloppe son traitement dans `withKieKey`, et tout ce qui appelle
 * `getApiKey()` en dessous (createTask, getTask, uploadToKie, askText…)
 * recoit cette cle sans qu'on la passe de main en main.
 */
const kieKeyContext = new AsyncLocalStorage<string>();

export function withKieKey<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
  return Promise.resolve(kieKeyContext.run(key, fn));
}

/** Clé effective : celle de la requête (élève), sinon la variable d'env, sinon celle saisie dans l'UI. */
export function getApiKey(): string {
  const scoped = kieKeyContext.getStore();
  if (scoped !== undefined) return scoped;
  return process.env.KIE_API_KEY?.trim() || getSettings().kieApiKey.trim();
}

export function newId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function list<K extends CollectionName>(name: K): DB[K] {
  return readDB()[name];
}

export function insert<K extends CollectionName>(name: K, item: Record<string, unknown>) {
  const db = readDB();
  const row = { ...item, id: newId(), createdAt: new Date().toISOString() };
  (db[name] as unknown[]).unshift(row);
  writeDB(db);
  return row;
}

export function update<K extends CollectionName>(name: K, id: string, patch: Record<string, unknown>) {
  const db = readDB();
  const arr = db[name] as unknown as Record<string, unknown>[];
  const i = arr.findIndex((r) => r.id === id);
  if (i === -1) return null;
  arr[i] = { ...arr[i], ...patch, id };
  writeDB(db);
  return arr[i];
}

export function remove<K extends CollectionName>(name: K, id: string) {
  return removeMany(name, [id]);
}

/**
 * Suppression groupee, en une seule ecriture.
 *
 * Enchainer N suppressions unitaires relit et reecrit la base N fois : une
 * interruption au milieu laisse des enregistrements orphelins. C'est deja
 * arrive sur les createurs.
 */
export function removeMany<K extends CollectionName>(name: K, ids: string[]) {
  const doomed = new Set(ids);
  if (!doomed.size) return { ok: true, removed: 0 };

  const db = readDB();
  const arr = db[name] as unknown as Record<string, unknown>[];
  const next = arr.filter((r) => !doomed.has(String(r.id)));
  const removed = arr.length - next.length;
  (db[name] as unknown) = next;
  writeDB(db);
  return { ok: true, removed };
}

export function saveSettings(patch: Partial<Settings>) {
  const db = readDB();
  db.settings = { ...db.settings, ...patch };
  writeDB(db);
  return db.settings;
}
