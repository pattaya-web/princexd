import { NextRequest, NextResponse } from "next/server";
import { readDB, writeDB } from "@/lib/db";
import { MAX_UPLOAD_BYTES, transcribe } from "@/lib/openai";
import { transcribeChecked } from "@/lib/transcribe-checked";
import { DownloadError, downloadAudio, isSupportedUrl, toArrayBuffer } from "@/lib/ytdlp";
import { ensureCreatorVideo, extractAudio } from "@/lib/video-source";
import { jobStatusResponse, respondAsJobBuffered } from "@/lib/bg-jobs";
import { hasGemini, transcribeYoutubeWithGemini } from "@/lib/gemini";
import { parseVideoId } from "@/lib/youtube";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Lexique metier passe au modele. Une LISTE, jamais une phrase :
    une phrase est recrachee telle quelle sur un audio sans parole. */
const TRANSCRIBE_VOCAB =
  "Shopify, AliExpress, e-commerce, dropshipping, Meta Ads, tunnel, ROAS, IA, ChatGPT, Claude, coaching";

/**
 * Transcription d'une video a partir de son URL publique.
 *
 * Meta ne livre pas le fichier des reels qui ne t'appartiennent pas : on passe
 * donc par yt-dlp pour recuperer la piste audio, puis par OpenAI.
 */
async function handlePost(req: NextRequest) {
  const { url, savedId, force } = (await req.json().catch(() => ({}))) as {
    url?: string;
    savedId?: string;
    force?: boolean;
  };

  if (!url?.trim()) return NextResponse.json({ error: "URL manquante." }, { status: 400 });
  if (!isSupportedUrl(url)) {
    return NextResponse.json(
      { error: "Seules les URL Instagram, TikTok et YouTube sont acceptees." },
      { status: 400 },
    );
  }

  // Une transcription deja obtenue n'est pas refacturee.
  if (savedId && !force) {
    const known = readDB().saved.find((r) => r.id === savedId);
    if (known?.transcript?.trim()) {
      return NextResponse.json({ transcript: known.transcript, cached: true });
    }
  }

  try {
    /*
     * La video d'abord par l'API officielle (cache local, voir
     * lib/video-source), puis sa piste audio en mp3 leger. yt-dlp ne sert
     * plus qu'en dernier recours : bloque par Instagram depuis le serveur,
     * il rendait la transcription impossible en ligne.
     */
    let audio: { data: Buffer; filename: string };
    try {
      const name = await ensureCreatorVideo(url);
      audio = await extractAudio(name);
    } catch {
      try {
        audio = await downloadAudio(url);
      } catch (e) {
        // YouTube refuse le serveur (« not a bot ») : Gemini lit la vidéo chez Google.
        if (parseVideoId(url) && hasGemini()) {
          const g = await transcribeYoutubeWithGemini(url);
          if (savedId) {
            const db = readDB();
            const row = db.saved.find((r) => r.id === savedId);
            if (row) {
              row.transcript = g.text;
              writeDB(db);
            }
          }
          return NextResponse.json({ transcript: g.text, language: g.language, cached: false, via: "gemini" });
        }
        throw e;
      }
    }
    const { data, filename } = audio;
    if (data.byteLength > MAX_UPLOAD_BYTES) {
      return NextResponse.json(
        {
          error: `Fichier de ${(data.byteLength / 1024 / 1024).toFixed(1)} Mo : au-dessus de la limite OpenAI de 25 Mo.`,
        },
        { status: 413 },
      );
    }

    const { text, language } = await transcribeChecked(toArrayBuffer(data), filename, {
      prompt: TRANSCRIBE_VOCAB,
    });

    if (savedId) {
      const db = readDB();
      const row = db.saved.find((r) => r.id === savedId);
      if (row) {
        row.transcript = text;
        writeDB(db);
      }
    }

    return NextResponse.json({
      transcript: text,
      language,
      cached: false,
      sizeMb: Number((data.byteLength / 1024 / 1024).toFixed(2)),
    });
  } catch (e) {
    const err = e as DownloadError;
    return NextResponse.json({ error: err.message }, { status: err.code ?? 502 });
  }
}

/*
 * Avec l'en-tete `x-bg-job: 1` (option `job: true` de api()), la reponse est
 * produite en fond et rejouee au `GET ?job=` : le proxy ne coupe plus les
 * traitements longs. Sans l'en-tete, la route repond comme avant.
 */
export async function POST(req: NextRequest) {
  return respondAsJobBuffered(req, undefined, (r, c) => handlePost(r));
}

export async function GET(req: NextRequest) {
  return jobStatusResponse(req) ?? Response.json({ error: "Méthode non prise en charge." }, { status: 405 });
}
