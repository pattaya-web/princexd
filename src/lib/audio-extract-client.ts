"use client";

/**
 * Piste audio d'une vidéo, extraite dans le navigateur avant l'envoi.
 *
 * Pour un transcript, seul le son compte : une vidéo 4K de 300 Mo donne
 * 2 Mo de son par minute (WAV 16 kHz mono, sans perte ; c'est la fréquence
 * à laquelle travaillent les moteurs de transcription). L'envoi passe en
 * quelques secondes même sur une connexion faible, au lieu de rester bloqué
 * sur la vidéo entière (2026-12-05 : 5 vidéos jamais arrivées).
 *
 * Renvoie null si le navigateur ne sait pas décoder le fichier (codec rare,
 * vidéo sans son, fichier trop lourd pour la mémoire) : on envoie alors la
 * vidéo telle quelle et le serveur extrait le son lui-même.
 */

const RATE = 16_000;
/** Au-delà, décoder en mémoire fait planter l'onglet : la vidéo part entière. */
const MAX_DECODE_BYTES = 1.2 * 1024 * 1024 * 1024;

export async function extractAudioWav(file: File): Promise<File | null> {
  if (file.size > MAX_DECODE_BYTES) return null;
  if (typeof window === "undefined" || typeof OfflineAudioContext === "undefined") return null;
  try {
    const source = await file.arrayBuffer();
    // decodeAudioData rééchantillonne à la fréquence du contexte.
    const ctx = new OfflineAudioContext(1, 1, RATE);
    const audio = await ctx.decodeAudioData(source);
    if (!audio.length) return null;

    const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
    const pcm = new Int16Array(audio.length);
    for (let i = 0; i < audio.length; i++) {
      let v = 0;
      for (const ch of channels) v += ch[i];
      v /= channels.length;
      pcm[i] = Math.max(-1, Math.min(1, v)) * 0x7fff;
    }

    const header = new DataView(new ArrayBuffer(44));
    const text = (at: number, s: string) => [...s].forEach((c, i) => header.setUint8(at + i, c.charCodeAt(0)));
    text(0, "RIFF");
    header.setUint32(4, 36 + pcm.byteLength, true);
    text(8, "WAVE");
    text(12, "fmt ");
    header.setUint32(16, 16, true);
    header.setUint16(20, 1, true); // PCM
    header.setUint16(22, 1, true); // mono
    header.setUint32(24, RATE, true);
    header.setUint32(28, RATE * 2, true);
    header.setUint16(32, 2, true);
    header.setUint16(34, 16, true);
    text(36, "data");
    header.setUint32(40, pcm.byteLength, true);

    const name = file.name.replace(/\.[^.]+$/, "") + ".wav";
    return new File([header.buffer, pcm.buffer], name, { type: "audio/wav" });
  } catch {
    return null;
  }
}
