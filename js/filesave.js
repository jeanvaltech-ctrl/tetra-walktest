// filesave.js — enregistrer le fichier projet sans jamais perdre la mesure.
//
// Pourquoi : dans un dossier Dropbox (ou OneDrive, antivirus…), un autre programme retouche le fichier
// juste après chaque enregistrement. Edge refuse alors d'écrire par le handle gardé en mémoire :
// InvalidStateError « An operation that depends on state cached in an interface object was made but
// the state had changed since it was read from disk ». « Enregistrer sous » marche, car il crée un
// handle neuf.
//
// Ordre de la reprise (aucune décision n'est dans app.js, tout est testable ici) :
//   1. copie de secours dans le navigateur, AVANT toute écriture ;
//   2. écriture par le handle gardé ;
//   3. si InvalidStateError : nouvelle tentative sur un handle rafraîchi (repris du dossier projet,
//      à condition que ce soit bien le même fichier), puis une seconde fois après une pause ;
//   4. sinon : « Enregistrer sous » proposé sur le même nom.
// Toute autre erreur (permission refusée, disque plein…) remonte telle quelle.

export const INVALID_STATE_RE = /state cached in an interface object/i;

export function isInvalidState(e) {
  return !!e && (e.name === 'InvalidStateError' || INVALID_STATE_RE.test(String(e.message || '')));
}

const sleep = ms => new Promise(ok => setTimeout(ok, ms));
export const RETRY_DELAYS_MS = [0, 600];   // pauses avant les nouvelles tentatives (Dropbox finit sa synchronisation)

/** Handle à jour du même fichier, repris du dossier projet ; null si impossible ou si ce n'est pas le même fichier. */
async function refreshHandle(dir, handle) {
  if (!dir || !handle || !handle.name) return null;
  try {
    const fresh = await dir.getFileHandle(handle.name);   // sans { create: true } : ne crée jamais un autre fichier
    if (fresh.isSameEntry && !await fresh.isSameEntry(handle)) return null;
    return fresh;
  } catch { return null; }
}

/**
 * Écrit le projet dans `handle`, avec reprise sur InvalidStateError.
 *   handle      : fichier déjà ouvert / enregistré (FileSystemFileHandle)
 *   dir         : dossier projet ouvert (pour rafraîchir le handle), ou absent
 *   makeBlob    : produit le contenu
 *   write       : (handle, blob) => écrit et ferme
 *   backup      : copie de secours dans le navigateur (est attendue avant toute écriture)
 *   pickSaveAs  : (nom) => nouveau handle (boîte « Enregistrer sous ») ; AbortError si annulée
 *   wait        : (ms) => pause (remplaçable dans les tests)
 * Renvoie { handle, how, backupOk } avec how :
 *   'direct'   écrit du premier coup
 *   'retried'  écrit après une nouvelle tentative (handle rafraîchi ou pause)
 *   'saveas'   écrit via « Enregistrer sous » (même nom proposé)
 *   'notsaved' « Enregistrer sous » annulé ou impossible : rien n'est écrit (handle = null), la copie de secours reste
 */
export async function writeProjectFile({ handle, dir = null, makeBlob, write, backup, pickSaveAs, wait = sleep }) {
  let backupOk = true;
  try { await backup(); } catch (e) { backupOk = false; console.warn('Copie de secours avant enregistrement :', e); }
  const blob = await makeBlob();

  try {
    await write(handle, blob);
    return { handle, how: 'direct', backupOk };
  } catch (e) { if (!isInvalidState(e)) throw e; }

  for (const delay of RETRY_DELAYS_MS) {
    if (delay) await wait(delay);
    const candidate = (await refreshHandle(dir, handle)) || handle;
    try {
      await write(candidate, blob);
      return { handle: candidate, how: 'retried', backupOk };
    } catch (e) { if (!isInvalidState(e)) throw e; }
  }

  // Reprise impossible : « Enregistrer sous » sur le même nom. La mesure est déjà dans la copie de secours.
  try {
    const picked = await pickSaveAs(handle.name);
    await write(picked, blob);
    return { handle: picked, how: 'saveas', backupOk };
  } catch (e) {
    // annulée, ou le navigateur refuse d'ouvrir la boîte sans nouveau clic : rien n'est écrit
    if (e && (e.name === 'AbortError' || e.name === 'SecurityError' || e.name === 'NotAllowedError')) {
      return { handle: null, how: 'notsaved', backupOk, reason: e.name };
    }
    throw e;
  }
}
