'use strict';
/* INVENTARIO SINCRONIZZATO: accesso con Google e Firestore del progetto "vetrina-merch" (lo stesso della Vetrina Merch).
   Ogni cliente è un documento in vetrine/<id Google>/fima_inv/<id cliente>: le regole già pubblicate per la Vetrina
   (vetrine/{uid}/{document=**}) fanno leggere e scrivere solo all'account proprietario.
   Il browser tiene sempre la sua copia (fima_inv_v1), quindi senza accesso o senza rete l'inventario funziona lo stesso;
   collegandosi si uniscono le due parti: per ogni cliente vince la versione aggiornata per ultima (campo upd). */
window.Cloud = (function () {
  const CFG = {
    apiKey: 'AIzaSyChf_3YvySt6Y01j8xY9gP_hRPQRBjRt3k',
    authDomain: 'vetrina-merch.firebaseapp.com',
    projectId: 'vetrina-merch',
    storageBucket: 'vetrina-merch.firebasestorage.app',
    messagingSenderId: '705335581673',
    appId: '1:705335581673:web:d37dbdf0b15d48114d8978',
  };
  const FB = m => `https://www.gstatic.com/firebasejs/10.13.2/firebase-${m}.js`;
  const FLAG = 'fima_cloud_v1', TRY = 'fima_login_try';   // FLAG: qui si è già fatto l'accesso → all'avvio ci si ricollega da soli
  let fb = null, user = null, col = null, unsub = null, sent = {}, known = new Set(), state = 'off', err = '';
  // sent: ultima versione mandata o ricevuta di ogni cliente; known: clienti che il server ha confermato di avere
  // (solo questi, se spariscono, vuol dire che li ha eliminati un altro dispositivo: un cliente creato senza rete non si perde)
  // state: off (mai acceduto qui) · loading · on · login (accesso scaduto) · error

  const wait = (p, ms, dflt) => Promise.race([p, new Promise(r => setTimeout(() => r(dflt), ms))]);
  const changed = () => { if (window.invRemote) invRemote(); };
  const knownKey = () => 'fima_inv_known_v1_' + user.uid;
  function saveKnown() { if (user) lsSet(knownKey(), [...known]); }
  const ack = id => { known.add(id); saveKnown(); };
  const gone = id => { known.delete(id); saveKnown(); };
  function fail(e) { console.warn('Inventario online', e); state = 'error'; err = (e && (e.code || e.message)) || 'errore'; changed(); }
  // Brave e le finestre private a volte bloccano IndexedDB: in quel caso l'accesso si tiene in localStorage
  function idbWorks(ms = 1500) {
    return new Promise(res => {
      const t = setTimeout(() => res(false), ms);
      try {
        const r = indexedDB.open('fima_prova');
        r.onsuccess = () => { clearTimeout(t); try { r.result.close(); } catch (e) {} res(true); };
        r.onerror = r.onblocked = () => { clearTimeout(t); res(false); };
      } catch (e) { clearTimeout(t); res(false); }
    });
  }
  async function load() {
    if (fb) return fb;
    const mods = await wait(Promise.all([import(FB('app')), import(FB('auth')), import(FB('firestore'))]), 15000, null);
    if (!mods) throw new Error('Firebase non si carica');
    const [App, A, F] = mods;
    const app = App.getApps().length ? App.getApp() : App.initializeApp(CFG), idb = await idbWorks();
    let auth;
    try {
      auth = A.initializeAuth(app, { persistence: idb ? [A.indexedDBLocalPersistence, A.browserLocalPersistence] : [A.browserLocalPersistence, A.browserSessionPersistence],
        popupRedirectResolver: A.browserPopupRedirectResolver });
    } catch (e) { auth = A.getAuth(app); }
    let db;
    try { db = F.initializeFirestore(app, { localCache: F.memoryLocalCache() }); } catch (e) { db = F.getFirestore(app); }
    fb = { A, F, auth, db };
    return fb;
  }

  // collegamento: unisce browser e online, carica le differenze, poi ascolta le modifiche degli altri dispositivi
  async function connect(u) {
    user = u; state = 'loading'; changed();
    const { F, db } = fb;
    col = F.collection(db, 'vetrine', u.uid, 'fima_inv');
    const snap = await F.getDocs(col);
    const cloud = {};
    snap.forEach(d => { cloud[d.id] = d.data(); });
    const was = new Set(lsGet(knownKey(), [])), local = {};
    INV.forEach(c => { local[c.id] = c; });
    const out = Object.values(cloud).map(c => local[c.id] && (local[c.id].upd || '') > (c.upd || '') ? local[c.id] : c);
    // solo in questo browser: nuovo (va online) oppure già confermato online e poi eliminato da un altro dispositivo (si toglie)
    INV.forEach(c => { if (!cloud[c.id] && !was.has(c.id)) out.push(c); });
    sent = {};
    Object.values(cloud).forEach(c => { sent[c.id] = JSON.stringify(c); });
    known = new Set(Object.keys(cloud));
    saveKnown();
    INV = out;
    lsSet('fima_inv_v1', INV);
    try { localStorage.setItem(FLAG, '1'); } catch (e) {}
    state = 'on'; err = '';
    push();
    if (unsub) unsub();
    unsub = F.onSnapshot(col, remote, fail);
    changed();
  }
  // modifiche arrivate da un altro dispositivo (le proprie scritture ancora in viaggio si saltano)
  function remote(s) {
    let ch = false;
    s.docChanges().forEach(d => {
      if (d.doc.metadata.hasPendingWrites) return;
      const id = d.doc.id, i = INV.findIndex(x => x.id === id);
      if (d.type === 'removed') { delete sent[id]; gone(id); if (i >= 0) { INV.splice(i, 1); ch = true; } return; }
      known.add(id);
      const c = d.doc.data(), j = JSON.stringify(c);
      if (sent[id] === j && i >= 0) return;
      sent[id] = j;
      if (i < 0) { INV.push(c); ch = true; }
      else if ((INV[i].upd || '') <= (c.upd || '')) { INV[i] = c; ch = true; }
    });
    saveKnown();
    if (ch) { lsSet('fima_inv_v1', INV); changed(); }
  }
  // dopo ogni modifica dell'inventario (saveInv): scrive i clienti cambiati e cancella quelli eliminati
  function push() {
    if (!col || state !== 'on') return;
    const { F } = fb, ids = new Set();
    INV.forEach(c => {
      ids.add(c.id);
      const j = JSON.stringify(c);
      if (sent[c.id] !== j) { sent[c.id] = j; F.setDoc(F.doc(col, c.id), JSON.parse(j)).then(() => ack(c.id), fail); }
    });
    Object.keys(sent).forEach(id => { if (!ids.has(id)) { delete sent[id]; F.deleteDoc(F.doc(col, id)).then(() => gone(id), fail); } });
  }

  async function start() {
    state = 'loading'; changed();
    try { await load(); } catch (e) { return fail(e); }
    const { A, auth } = fb;
    try { await wait(A.getRedirectResult(auth), 8000); } catch (e) {}
    const u = await wait(new Promise(res => { const un = A.onAuthStateChanged(auth, x => { un(); res(x); }); }), 8000, null);
    let tried = false;
    try { tried = sessionStorage.getItem(TRY) === '1'; sessionStorage.removeItem(TRY); } catch (e) {}
    if (u) return connect(u).catch(fail);
    state = tried ? 'error' : 'login';
    err = tried ? 'il browser ha bloccato il ritorno da Google (Brave: spegni gli Shields per questo sito, oppure usa Chrome o Safari)' : '';
    changed();
  }
  async function login() {
    try { await load(); } catch (e) { return fail(e); }
    const { A, auth } = fb, prov = new A.GoogleAuthProvider();
    prov.setCustomParameters({ prompt: 'select_account' });
    try {
      const r = await A.signInWithPopup(auth, prov);
      await connect(r.user);
      toast('', 'Accesso fatto: ' + esc(r.user.email || ''));
    } catch (e) {
      // telefono: se la finestra di Google non si apre si va alla pagina di Google e poi si torna qui
      if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/cancelled-popup-request'].includes(e.code)) {
        try { sessionStorage.setItem(TRY, '1'); } catch (er) {}
        return A.signInWithRedirect(auth, prov);
      }
      if (e.code !== 'auth/popup-closed-by-user') fail(e);
    }
  }
  async function logout() {
    if (!fb || !confirm('Uscire dall\'account? L\'inventario resta in questo browser ma non si sincronizza più finché non accedi di nuovo.')) return;
    if (unsub) unsub();
    unsub = null; col = null; sent = {}; known = new Set();
    await fb.A.signOut(fb.auth);
    try { localStorage.removeItem(FLAG); } catch (e) {}
    user = null; state = 'off'; changed();
  }

  // "Riprova": con l'accesso ancora valido basta ricollegarsi, altrimenti si accede di nuovo
  function retry() { if (fb && user) connect(user).catch(fail); else login(); }

  let started = false;
  try { started = localStorage.getItem(FLAG) === '1' || sessionStorage.getItem(TRY) === '1'; } catch (e) {}
  if (started) start();
  return { push, login, logout, retry, info: () => ({ state, err, email: user ? user.email : '' }) };
})();
