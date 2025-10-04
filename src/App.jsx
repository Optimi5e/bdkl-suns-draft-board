import React, { useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import Papa from "papaparse";
import { Download, Upload, Shuffle, DollarSign, Gavel, Users, Trophy, Undo2, Plus, Minus, CirclePlay, Link as LinkIcon, Volume2, VolumeX } from "lucide-react";

/**
 * BDKL Suns Draft Board — Single-file React App
 *
 * NEW (per-family interfaces + auction clock/voice + realtime sync + ding)
 * - Family "Kiosk" views via ?family=BAK|DEH|KRI|LUT (or switcher in header)
 * - Only current picker can open an auction from their Kiosk
 * - All views switch into live bidding when an auction opens
 * - Quick "Bid +$10" button (min raise) and custom bids
 * - Auctioneer voice (speech synthesis) + **ding** on new bids
 * - Auto clock: Going once @30s, Going twice @40s, SOLD @45s (resets on each bid)
 * - Cross-tab sync on the SAME device via localStorage "storage" events
 * - **Cross-device realtime sync** (optional): paste Firebase config JSON and set a Session ID
 *
 * How to use
 * 1) Host loads schedule CSV (HOME games) in HOST view.
 * 2) (Optional) Open Sync panel → paste Firebase config JSON → set Session ID → Enable Sync.
 * 3) Share the Kiosk links in the header to each family (phones/tablets).
 * 4) Spin for order. When it’s your turn, your Kiosk can select a game and open bidding.
 * 5) During auctions, each Kiosk can tap Bid +$10 or enter a custom bid; voice + clock + ding run automatically.
 */

// ---- Constants ----
const START_BALANCE = 500; // BDKL Suns $
const MIN_BID = 100;
const MIN_GAMES = 10;
const BID_INCREMENT = 10; // minimum raise step for quick bids
const QUICK_RAISE = 10;   // +$10 button
const GOING_ONCE_AT = 30; // seconds since last bid
const GOING_TWICE_AT = 40;
const SOLD_AT = 45;

const DEFAULT_FAMILIES = [
  { id: "BAK", name: "Baker", color: "bg-orange-500" },
  { id: "DEH", name: "DeHoyos", color: "bg-purple-500" },
  { id: "KRI", name: "Krieger", color: "bg-amber-500" },
  { id: "LUT", name: "Lutz", color: "bg-fuchsia-500" },
];

// ---- Helpers ----
function uid() { return Math.random().toString(36).slice(2, 10); }
function cn(...a) { return a.filter(Boolean).join(" "); }
function formatCurrency(n) { return `$${Number(n||0).toFixed(0)}`; }
function param(name){ return new URLSearchParams(window.location.search).get(name); }
function makeGameId(g){ return (`${g.date_local||g.date||""}|${g.time_local||g.time||""}|${g.opponent_abbr||g.opponent||""}`).replace(/\s+/g, ""); }

// ---- Local Storage ----
const STORAGE_KEY = "bdkl_suns_draft_v3"; // bumped version
function loadState(){ try{ return JSON.parse(localStorage.getItem(STORAGE_KEY)||"null"); }catch{return null;} }
function saveState(state){ localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }

// ---- Sounds ----
function playDing(enabled=true){
  if(!enabled) return;
  try{
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.value = 1500;
    o.connect(g); g.connect(ctx.destination);
    const now = ctx.currentTime;
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.2, now + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
    o.start(now);
    o.stop(now + 0.15);
    setTimeout(()=> ctx.close(), 250);
  }catch{}
}

// ---- Speech ----
function speakOn(enabled, text){
  try{
    if(!enabled) return;
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.05; u.pitch = 1.0; u.lang = "en-US";
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(u);
  }catch{}
}

// ---- Firebase (dynamic import) ----
async function ensureFirebase(){
  try{
    const cfgStr = localStorage.getItem('bdkl_firebase_config') || '';
    const cfg = JSON.parse(cfgStr || '{}');
    if(!cfg || !cfg.apiKey) throw new Error('No Firebase config');
    const appmod = await import('firebase/app');
    const fsmod = await import('firebase/firestore');
    const app = appmod.getApps().length ? appmod.getApp() : appmod.initializeApp(cfg);
    const db = fsmod.getFirestore(app);
    return { appmod, fsmod, app, db };
  }catch(e){
    console.warn('Firebase init failed:', e);
    return null;
  }
}

// ---- Main App ----
export default function App(){
  const [families, setFamilies] = useState(()=> DEFAULT_FAMILIES.map(f=>({...f,balance:START_BALANCE,games:[]})));
  const [schedule, setSchedule] = useState([]);
  const [availableGames, setAvailableGames] = useState([]);

  const [order, setOrder] = useState([]);
  const [roundIndex, setRoundIndex] = useState(0);
  const [pickerIndex, setPickerIndex] = useState(0);
  const [snakeForward, setSnakeForward] = useState(true);

  const [auction, setAuction] = useState({ open:false, gameId:null, gameLabel:'', currentBid:0, currentBidder:null, bids:[], lastBidTs:0, calledOnce:false, calledTwice:false });

  const [bidInput, setBidInput] = useState("");
  const [toasts, setToasts] = useState([]);
  const [voiceOn, setVoiceOn] = useState(true);
  const [dingOn, setDingOn] = useState(true);

  // Realtime sync state
  const [sessionId, setSessionId] = useState(()=> localStorage.getItem('bdkl_session_id') || 'bdkl-2025');
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [syncStatus, setSyncStatus] = useState('Offline');
  const [showSync, setShowSync] = useState(false);
  const [firebaseConfigJson, setFirebaseConfigJson] = useState(()=> localStorage.getItem('bdkl_firebase_config') || '');

  const fbRef = useRef(null); // { appmod, fsmod, app, db }
  const syncDocRef = useRef(null); // firestore doc ref
  const applyingRemoteRef = useRef(false);
  const lastWriteTsRef = useRef(0);

  // View mode: HOST or a Family Kiosk (BAK/DEH/KRI/LUT)
  const initialView = (param('family')||'HOST').toUpperCase();
  const [clientFamilyId, setClientFamilyId] = useState(["HOST","BAK","DEH","KRI","LUT"].includes(initialView)?initialView:"HOST");

  // load existing state if present
  useEffect(()=>{
    const saved = loadState();
    if(saved && saved.version===3){
      setFamilies(saved.families); setSchedule(saved.schedule); setAvailableGames(saved.availableGames);
      setOrder(saved.order); setRoundIndex(saved.roundIndex); setPickerIndex(saved.pickerIndex); setSnakeForward(saved.snakeForward);
      setAuction(saved.auction); setVoiceOn(saved.voiceOn ?? true); setDingOn(saved.dingOn ?? true);
    }
  },[]);

  // save state
  useEffect(()=>{ saveState({version:3, families, schedule, availableGames, order, roundIndex, pickerIndex, snakeForward, auction, voiceOn, dingOn}); }, [families,schedule,availableGames,order,roundIndex,pickerIndex,snakeForward,auction,voiceOn,dingOn]);

  // cross-tab sync on same device
  useEffect(()=>{
    function onStorage(e){ if(e.key===STORAGE_KEY && e.newValue){ try{ const s=JSON.parse(e.newValue); if(s.version===3){
      setFamilies(s.families); setSchedule(s.schedule); setAvailableGames(s.availableGames);
      setOrder(s.order); setRoundIndex(s.roundIndex); setPickerIndex(s.pickerIndex); setSnakeForward(s.snakeForward);
      setAuction(s.auction); setVoiceOn(s.voiceOn ?? true); setDingOn(s.dingOn ?? true);
    }}catch{}} }
    window.addEventListener('storage', onStorage);
    return ()=> window.removeEventListener('storage', onStorage);
  },[]);

  // ---- Derived ----
  const pickerId = order[pickerIndex];
  const pickerFamily = families.find(f=>f.id===pickerId);
  const clientFamily = families.find(f=>f.id===clientFamilyId);

  const allAtLeastMinOrOut = useMemo(()=>{
    const active = families.filter(f=> f.balance>0 && f.games.length < MIN_GAMES);
    return active.length===0;
  },[families]);

  function isTemporarilySkipped(f){ if(allAtLeastMinOrOut) return false; return f.balance<=0 && f.games.length<MIN_GAMES; }

  // ---- Schedule Upload ----
  function onUploadCSV(file){
    Papa.parse(file,{ header:true, skipEmptyLines:true, complete:(res)=>{
      let rows = res.data.map(r=>({...r,id:makeGameId(r)})).filter(r=>r.id);
      if(rows.length && rows[0].home_away){ rows = rows.filter(r=> String(r.home_away).toUpperCase()==='HOME'); }
      const m = new Map(); rows.forEach(r=>{ if(!m.has(r.id)) m.set(r.id,r); });
      const list = [...m.values()];
      setSchedule(list); setAvailableGames(list); toast(`Loaded ${list.length} games from schedule.`);
    }});
  }

  // ---- Draft Order (Spin) ----
  function spinForOrder(){
    const shuffled = [...families].sort(()=>Math.random()-0.5).map(f=>f.id);
    setOrder(shuffled); setRoundIndex(0); setPickerIndex(0); setSnakeForward(true);
    toast(`Draft order set: ${shuffled.map(id=>families.find(f=>f.id===id).name).join(' → ')}`);
  }

  // ---- Picker Advance (Snake) ----
  function advancePicker(){
    if(order.length===0) return;
    let nextIndex = pickerIndex + (snakeForward?1:-1);
    if(nextIndex>=order.length){ setSnakeForward(false); setRoundIndex(r=>r+1); nextIndex = order.length-1; }
    else if(nextIndex<0){ setSnakeForward(true); setRoundIndex(r=>r+1); nextIndex = 0; }
    let safety=0;
    while(safety<10){
      const fid = order[nextIndex]; const fam = families.find(f=>f.id===fid);
      if(!isTemporarilySkipped(fam)) break;
      nextIndex += (snakeForward?1:-1);
      if(nextIndex>=order.length){ setSnakeForward(false); setRoundIndex(r=>r+1); nextIndex = order.length-1; }
      if(nextIndex<0){ setSnakeForward(true); setRoundIndex(r=>r+1); nextIndex = 0; }
      safety++;
    }
    setPickerIndex(nextIndex);
  }

  // ---- Open Auction ----
  function openAuctionForGame(game){
    if(!pickerFamily) return;
    if(auction.open) return toast("An auction is already open. Finish it first.");
    const label = labelGame(game);
    const opening = { open:true, gameId:game.id, gameLabel:label, currentBid:MIN_BID, currentBidder:pickerFamily.id, bids:[{id:uid(),bidder:pickerFamily.id,amount:MIN_BID,ts:Date.now()}], lastBidTs:Date.now(), calledOnce:false, calledTwice:false };
    setAuction(opening);
    speakOn(voiceOn, `${pickerFamily.name} opens at ${MIN_BID} dollars`);
    toast(`${pickerFamily.name} opened bidding on ${label} at ${formatCurrency(MIN_BID)}`);
  }

  // ---- Place Bid ----
  function placeBid(familyId, amount){
    if(!auction.open) return;
    const fam = families.find(f=>f.id===familyId); if(!fam) return;
    const minAllowed = Math.max(auction.currentBid + BID_INCREMENT, MIN_BID);
    if(amount < minAllowed) return toast(`Bid must be ≥ ${formatCurrency(minAllowed)}`);
    if(amount > fam.balance) return toast(`${fam.name} does not have enough Suns$`);
    setAuction(a=>({ ...a, currentBid:amount, currentBidder:familyId, bids:[...a.bids,{id:uid(),bidder:familyId,amount,ts:Date.now()}], lastBidTs:Date.now(), calledOnce:false, calledTwice:false }));
    speakOn(voiceOn, `${families.find(f=>f.id===familyId)?.name} at ${amount} dollars`);
  }

  // ---- Auto clock (once/twice/sold) ----
  const awardingRef = useRef(false);
  useEffect(()=>{
    awardingRef.current = false; // reset guard when component mounts
    const t = setInterval(()=>{
      if(!auction.open || !auction.lastBidTs) return;
      const elapsed = Math.floor((Date.now()-auction.lastBidTs)/1000);
      if(elapsed>=SOLD_AT && !awardingRef.current){
        awardingRef.current = true; // guard against double-award
        speakOn(voiceOn, `Sold!`);
        setTimeout(()=> awardAuction(), 400); // slight delay so speech can start
      } else if(elapsed>=GOING_TWICE_AT && !auction.calledTwice){
        setAuction(a=>({...a, calledTwice:true }));
        speakOn(voiceOn, `Going twice...`);
      } else if(elapsed>=GOING_ONCE_AT && !auction.calledOnce){
        setAuction(a=>({...a, calledOnce:true }));
        speakOn(voiceOn, `Going once...`);
      }
    }, 500);
    return ()=> clearInterval(t);
  }, [auction.open, auction.lastBidTs, auction.calledOnce, auction.calledTwice, voiceOn]);

  // ---- Ding on new bid (local or remote) ----
  const prevBidRef = useRef(0);
  useEffect(()=>{
    if(!auction.open){ prevBidRef.current = 0; return; }
    if(auction.currentBid > prevBidRef.current){ playDing(dingOn); }
    prevBidRef.current = auction.currentBid;
  }, [auction.currentBid, auction.open, dingOn]);

  // ---- Award Auction ----
  function awardAuction(){
    if(!auction.open) return;
    const game = availableGames.find(g=>g.id===auction.gameId);
    if(!game){ setAuction({ open:false, gameId:null, gameLabel:'', currentBid:0, currentBidder:null, bids:[], lastBidTs:0, calledOnce:false, calledTwice:false }); return; }
    const winnerId = auction.currentBidder; if(!winnerId) return toast("No valid bids yet.");
    setFamilies(prev => prev.map(f=>{
      if(f.id!==winnerId) return f;
      return { ...f, balance: f.balance - auction.currentBid, games:[...f.games, { id:game.id, label:labelGame(game), date:game.date_local||game.date, opponent: game.opponent||game.opponent_abbr }] };
    }));
    setAvailableGames(prev=> prev.filter(g=>g.id!==game.id));
    setAuction({ open:false, gameId:null, gameLabel:'', currentBid:0, currentBidder:null, bids:[], lastBidTs:0, calledOnce:false, calledTwice:false });
    toast(`Awarded ${labelGame(game)} to ${families.find(f=>f.id===winnerId)?.name} for ${formatCurrency(auction.currentBid)}`);
    speakOn(voiceOn, `Awarded at ${auction.currentBid} dollars`);
    advancePicker();
  }

  function labelGame(g){ const date=g.date_local||g.date||""; const time=g.time_local||g.time||""; const opp=g.opponent_abbr||g.opponent||""; return `${date} ${time} vs ${opp}`.trim(); }

  function resetAll(){ if(!confirm("Reset the entire draft?")) return; localStorage.removeItem(STORAGE_KEY);
    setFamilies(DEFAULT_FAMILIES.map(f=>({...f,balance:START_BALANCE,games:[]}))); setSchedule([]); setAvailableGames([]);
    setOrder([]); setRoundIndex(0); setPickerIndex(0); setSnakeForward(true);
    setAuction({ open:false, gameId:null, gameLabel:'', currentBid:0, currentBidder:null, bids:[], lastBidTs:0, calledOnce:false, calledTwice:false });
  }

  function exportState(){ const blob=new Blob([JSON.stringify({version:3,families,schedule,availableGames,order,roundIndex,pickerIndex,snakeForward,auction,voiceOn,dingOn},null,2)],{type:'application/json'}); const url=URL.createObjectURL(blob); const a=document.createElement('a'); a.href=url; a.download=`bdkl_suns_draft_state_${new Date().toISOString().slice(0,10)}.json`; a.click(); URL.revokeObjectURL(url); }
  function importState(file){ const r=new FileReader(); r.onload=()=>{ try{ const obj=JSON.parse(r.result); if(obj && obj.version>=1){ setFamilies(obj.families); setSchedule(obj.schedule); setAvailableGames(obj.availableGames); setOrder(obj.order); setRoundIndex(obj.roundIndex); setPickerIndex(obj.pickerIndex); setSnakeForward(obj.snakeForward); setAuction(obj.auction); if(obj.voiceOn!==undefined) setVoiceOn(obj.voiceOn); if(obj.dingOn!==undefined) setDingOn(obj.dingOn); toast('Draft state imported.'); } else toast('Invalid draft file.'); } catch{ toast('Could not read JSON.'); } }; r.readAsText(file); }

  // ---- Realtime Sync: Enable/Disable ----
  async function enableSync(){
    localStorage.setItem('bdkl_session_id', sessionId);
    localStorage.setItem('bdkl_firebase_config', firebaseConfigJson||'');
    const fb = await ensureFirebase();
    if(!fb){ toast('Firebase config invalid or missing.'); setSyncStatus('Error'); return; }
    fbRef.current = fb;
    const { fsmod, db } = fb;
    const d = fsmod.doc(db, 'bdkl_sessions', sessionId);
    syncDocRef.current = d;
    setSyncStatus('Connecting…');

    // Initial upsert & snapshot subscription
    try{
      const snap = await fsmod.getDoc(d);
      if(snap.exists()){
        const data = snap.data();
        if(data && data.payload){ applyingRemoteRef.current = true; applyRemote(data.payload); applyingRemoteRef.current = false; }
      } else {
        await fsmod.setDoc(d, { payload: currentPayload(), updatedAt: new Date().toISOString(), updatedBy: clientFamilyId, clientTs: Date.now() });
      }
    }catch(e){ console.warn(e); }

    const unsub = fsmod.onSnapshot(d, (snap2)=>{
      const data = snap2.data(); if(!data) return;
      if(data.clientTs && data.clientTs === lastWriteTsRef.current) { setSyncStatus('Synced'); return; }
      if(data.payload){ applyingRemoteRef.current = true; applyRemote(data.payload); applyingRemoteRef.current = false; setSyncStatus('Live'); }
    });
    // store unsub on ref for disable
    (syncDocRef.current).unsub = unsub;
    setSyncEnabled(true);
    setSyncStatus('Live');
  }

  function disableSync(){
    try{ (syncDocRef.current && syncDocRef.current.unsub) && syncDocRef.current.unsub(); }catch{}
    setSyncEnabled(false);
    setSyncStatus('Offline');
  }

  function currentPayload(){ return { version:3, families, schedule, availableGames, order, roundIndex, pickerIndex, snakeForward, auction, voiceOn, dingOn }; }
  function applyRemote(p){
    try{
      if(!p) return;
      setFamilies(p.families||[]); setSchedule(p.schedule||[]); setAvailableGames(p.availableGames||[]);
      setOrder(p.order||[]); setRoundIndex(p.roundIndex||0); setPickerIndex(p.pickerIndex||0); setSnakeForward(p.snakeForward??true);
      setAuction(p.auction||{ open:false }); if(p.voiceOn!==undefined) setVoiceOn(p.voiceOn); if(p.dingOn!==undefined) setDingOn(p.dingOn);
    }catch(e){ console.warn('applyRemote error', e); }
  }

  // Push to Firestore on local changes
  useEffect(()=>{
    if(!syncEnabled || !syncDocRef.current || applyingRemoteRef.current) return;
    const timer = setTimeout(async ()=>{
      try{
        const { fsmod, db } = fbRef.current || {};
        if(!fsmod || !db) return;
        lastWriteTsRef.current = Date.now();
        await fsmod.setDoc(syncDocRef.current, { payload: currentPayload(), updatedAt: new Date().toISOString(), updatedBy: clientFamilyId, clientTs: lastWriteTsRef.current });
        setSyncStatus('Synced');
      }catch(e){ console.warn('sync write error', e); setSyncStatus('Error'); }
    }, 150);
    return ()=> clearTimeout(timer);
  }, [families,schedule,availableGames,order,roundIndex,pickerIndex,snakeForward,auction,voiceOn,dingOn,syncEnabled,clientFamilyId]);

  // ---- Toast ----
  function toast(msg){ const t={id:uid(),msg}; setToasts(ts=>[...ts,t]); setTimeout(()=> setToasts(ts=> ts.filter(x=>x.id!==t.id)), 3500); }

  // ---- UI Layout ----
  const hostView = clientFamilyId === 'HOST';
  return (
    <div className="min-h-screen bg-gradient-to-b from-orange-50 to-purple-50 text-slate-900">
      <header className="sticky top-0 z-20 backdrop-blur border-b border-orange-200/60 bg-white/60">
        <div className="max-w-7xl mx-auto px-4 py-3 grid grid-cols-1 lg:grid-cols-3 gap-3 items-center">
          <div className="flex items-center gap-3">
            <Trophy className="text-orange-500" />
            <h1 className="text-2xl font-bold">BDKL Suns Draft Board</h1>
          </div>

          {/* Family links / kiosk switch */}
          <div className="flex flex-wrap items-center gap-2 text-xs justify-start lg:justify-center">
            <LinkBadge id="HOST" clientFamilyId={clientFamilyId} setClientFamilyId={setClientFamilyId}/>
            {DEFAULT_FAMILIES.map(f=> (<LinkBadge key={f.id} id={f.id} label={f.name} clientFamilyId={clientFamilyId} setClientFamilyId={setClientFamilyId}/>))}
          </div>

          {/* Actions */}
          <div className="flex items-center gap-2 justify-end">
            <button className="btn" onClick={()=>setVoiceOn(v=>!v)}>{voiceOn? <><Volume2 size={16}/> Voice On</> : <><VolumeX size={16}/> Voice Off</>}</button>
            <button className="btn" onClick={()=>setDingOn(v=>!v)}>{dingOn? 'Ding On' : 'Ding Off'}</button>
            <button className="btn" onClick={spinForOrder}><Shuffle size={16}/> Spin</button>
            <label className="btn cursor-pointer"><Upload size={16}/> Upload CSV
              <input type="file" accept=".csv" className="hidden" onChange={e=> e.target.files && onUploadCSV(e.target.files[0])} />
            </label>
            <button className="btn" onClick={exportState}><Download size={16}/> Export</button>
            <label className="btn cursor-pointer"><Upload size={16}/> Import
              <input type="file" accept="application/json" className="hidden" onChange={e=> e.target.files && importState(e.target.files[0])} />
            </label>
            <button className="btn" onClick={()=>setShowSync(s=>!s)}>{syncEnabled? `Session: ${sessionId} · ${syncStatus}` : 'Sync: Offline'}</button>
            <button className="btn btn-danger" onClick={resetAll}><Undo2 size={16}/> Reset</button>
          </div>
        </div>
      </header>

      {showSync && (
        <SyncPanel sessionId={sessionId} setSessionId={setSessionId}
                   firebaseConfigJson={firebaseConfigJson} setFirebaseConfigJson={setFirebaseConfigJson}
                   enableSync={enableSync} disableSync={disableSync} syncEnabled={syncEnabled} syncStatus={syncStatus} />
      )}

      {hostView ? (
        <HostLayout families={families} pickerId={pickerId} pickerIndex={pickerIndex} isTemporarilySkipped={isTemporarilySkipped}
                    availableGames={availableGames} openAuctionForGame={openAuctionForGame}
                    adjustBalance={(fid,delta)=> setFamilies(prev=> prev.map(f=> f.id===fid?{...f,balance:Math.max(0,f.balance+delta)}:f))}
                    auction={auction} familiesAll={families} bidInput={bidInput} setBidInput={setBidInput} placeBid={placeBid} awardAuction={awardAuction} />
      ) : (
        <FamilyKiosk clientFamily={clientFamily} pickerFamily={pickerFamily} availableGames={availableGames} openAuctionForGame={openAuctionForGame}
                     auction={auction} placeBid={placeBid} familiesAll={families} />
      )}

      {/* Toasts */}
      <div className="fixed bottom-4 left-1/2 -translate-x-1/2 space-y-2">
        <AnimatePresence>
          {toasts.map(t => (
            <motion.div key={t.id} initial={{opacity:0,y:10}} animate={{opacity:1,y:0}} exit={{opacity:0,y:-10}}
                        className="px-4 py-2 bg-slate-900 text-white rounded-full shadow-lg text-sm">
              {t.msg}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>

      <footer className="px-4 py-8 text-center text-xs text-slate-500">BDKL © 2025 — Suns Mode On ☀️</footer>

      <style>{`
        .btn { @apply inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-slate-300 bg-white shadow-sm text-sm hover:bg-slate-50 active:translate-y-px; }
        .btn-primary { @apply border-orange-500 bg-orange-500 text-white hover:bg-orange-600; }
        .btn-danger { @apply border-rose-500 bg-rose-500 text-white hover:bg-rose-600; }
        .input { @apply w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm; }
        .badge { @apply inline-flex items-center gap-1 px-2 py-1 rounded-full border text-xs; }
        .clockbar { @apply h-2 bg-orange-200 rounded-full overflow-hidden; }
        .panel { @apply max-w-4xl mx-auto mt-4 mb-2 p-4 rounded-2xl border bg-white shadow-sm; }
        textarea.input { @apply h-32 font-mono text-xs; }
      `}</style>
    </div>
  );
}

// ---- Subcomponents ----
function SyncPanel({ sessionId, setSessionId, firebaseConfigJson, setFirebaseConfigJson, enableSync, disableSync, syncEnabled, syncStatus }){
  return (
    <div className="panel">
      <h3 className="font-semibold mb-2">Realtime Sync</h3>
      <p className="text-xs text-slate-600 mb-3">Paste your Firebase Web App config JSON (from Project Settings → SDK setup). Example keys: <code>apiKey</code>, <code>authDomain</code>, <code>projectId</code>, <code>appId</code>.</p>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div>
          <label className="text-xs text-slate-600">Session ID</label>
          <input className="input" value={sessionId} onChange={e=>setSessionId(e.target.value)} placeholder="bdkl-2025" />
        </div>
        <div>
          <label className="text-xs text-slate-600">Status</label>
          <div className="input">{syncEnabled? `Enabled · ${syncStatus}` : 'Disabled'}</div>
        </div>
      </div>
      <div className="mt-3">
        <textarea className="input" value={firebaseConfigJson} onChange={e=>setFirebaseConfigJson(e.target.value)} placeholder='{"apiKey":"...","authDomain":"...","projectId":"...","appId":"..."}' />
      </div>
      <div className="mt-3 flex gap-2">
        {!syncEnabled ? (
          <button className="btn btn-primary" onClick={enableSync}>Enable Sync</button>
        ) : (
          <button className="btn btn-danger" onClick={disableSync}>Disable Sync</button>
        )}
      </div>
    </div>
  );
}

function LinkBadge({ id, label, clientFamilyId, setClientFamilyId }){
  const isActive = clientFamilyId === id;
  const href = `${location.origin}${location.pathname}?family=${id}`;
  return (
    <a href={href} onClick={(e)=>{ e.preventDefault(); setClientFamilyId(id); history.replaceState(null, '', `?family=${id}`); }}
       className={cn("badge", isActive?"border-orange-500 bg-orange-50":"border-slate-300 bg-white hover:bg-slate-50") }>
      <LinkIcon size={12}/> {label || id}
    </a>
  );
}

function HostLayout({ families, pickerId, pickerIndex, isTemporarilySkipped, availableGames, openAuctionForGame, adjustBalance, auction, familiesAll, bidInput, setBidInput, placeBid, awardAuction }){
  return (
    <main className="max-w-7xl mx-auto px-4 py-6 grid grid-cols-1 lg:grid-cols-3 gap-6">
      {/* LEFT: Order & Families */}
      <section className="lg:col-span-1 space-y-4">
        <Card>
          <div className="flex items-center gap-2 mb-2"><Users/><h2 className="font-semibold">Draft Order</h2></div>
          {families.length===0 ? <p className="text-sm text-slate-600">Add families</p> : (
            <ol className="space-y-2">
              {families.map((fam,i)=>{
                const isPicker = fam.id===pickerId;
                return (
                  <li key={fam.id} className={cn("p-2 rounded-xl border flex items-center gap-2", isPicker?"border-orange-400 bg-orange-50":"border-slate-200 bg-white") }>
                    <span className={cn("w-6 h-6 rounded-full", fam.color)}></span>
                    <span className="font-medium">{i+1}. {fam.name}</span>
                    {isTemporarilySkipped(fam) && (<span className="ml-auto text-xs text-rose-600">(skipped: $0 &lt; 10 games)</span>)}
                    {isPicker && (<span className="ml-auto text-xs text-orange-600">Picker</span>)}
                  </li>
                );
              })}
            </ol>
          )}
        </Card>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {families.map(f => (
            <FamilyCard key={f.id} family={f} adjust={(d)=>adjustBalance(f.id,d)} />
          ))}
        </div>
      </section>

      {/* CENTER: Auction */}
      <section className="lg:col-span-1 space-y-4">
        <AuctionPanel auction={auction} familiesAll={familiesAll} bidInput={bidInput} setBidInput={setBidInput} placeBid={placeBid} awardAuction={awardAuction} />

        <Card>
          <div className="flex items-center gap-2 mb-2"><DollarSign/><h2 className="font-semibold">Quick Bonus Suns$</h2></div>
          <div className="grid grid-cols-2 gap-3">
            {families.map(f => (
              <div key={f.id} className="p-3 rounded-xl border bg-white">
                <div className="flex items-center gap-2 mb-2">
                  <span className={cn("w-3 h-3 rounded-full", f.color)}></span>
                  <div className="font-medium">{f.name}</div>
                  <div className="ml-auto text-sm text-slate-600">{formatCurrency(f.balance)}</div>
                </div>
                <div className="flex gap-2">
                  <button className="btn" onClick={()=>adjustBalance(f.id, +25)}><Plus size={14}/> +25</button>
                  <button className="btn" onClick={()=>adjustBalance(f.id, +50)}>+50</button>
                  <button className="btn" onClick={()=>adjustBalance(f.id, -25)}><Minus size={14}/> -25</button>
                </div>
              </div>
            ))}
          </div>
        </Card>
      </section>

      {/* RIGHT: Games */}
      <section className="lg:col-span-1 space-y-4">
        <Card>
          <div className="flex items-center gap-2 mb-2"><CirclePlay/><h2 className="font-semibold">Available Games</h2></div>
          {availableGames.length === 0 ? (
            <p className="text-sm text-slate-600">Upload the HOME schedule CSV to begin.</p>
          ) : (
            <GameList games={availableGames} onPick={openAuctionForGame} pickerFamily={families.find(f=>f.id===pickerId)} />
          )}
        </Card>

        <Card>
          <h2 className="font-semibold mb-2">Families — Games Won</h2>
          <div className="space-y-3">
            {families.map(f => (
              <div key={f.id} className="rounded-xl border bg-white p-3">
                <div className="flex items-center gap-2">
                  <span className={cn("w-3 h-3 rounded-full", f.color)}></span>
                  <div className="font-medium">{f.name}</div>
                  <div className="ml-auto text-sm">Games: {f.games.length}</div>
                </div>
                {f.games.length ? (
                  <ul className="mt-2 text-sm list-disc pl-5 space-y-1">
                    {f.games.map(g => (<li key={g.id}>{g.label}</li>))}
                  </ul>
                ) : (<div className="mt-2 text-xs text-slate-500">No games yet.</div>)}
              </div>
            ))}
          </div>
        </Card>
      </section>
    </main>
  );
}

function FamilyKiosk({ clientFamily, pickerFamily, availableGames, openAuctionForGame, auction, placeBid, familiesAll }){
  if(!clientFamily) return <div className="max-w-3xl mx-auto p-6"><Card><p>Select a family from the header.</p></Card></div>;
  const isPicker = pickerFamily && clientFamily.id===pickerFamily.id;
  return (
    <main className="max-w-4xl mx-auto px-4 py-6 space-y-6">
      <Card>
        <div className="flex items-center gap-2"><span className={cn("w-3 h-3 rounded-full", clientFamily.color)}></span>
          <h2 className="font-semibold text-lg">{clientFamily.name} — Kiosk</h2>
          <div className="ml-auto text-sm">Balance: <b>{formatCurrency(clientFamily.balance)}</b> · Games: {clientFamily.games.length}</div>
        </div>
      </Card>

      <AuctionPanel auction={auction} familiesAll={familiesAll} quickBidFor={clientFamily} placeBid={placeBid} />

      <Card>
        <div className="flex items-center gap-2 mb-2"><CirclePlay/><h3 className="font-semibold">{isPicker? 'Your Turn — Pick a Game' : 'Available Games (view only)'}</h3></div>
        {availableGames.length===0? (<p className="text-sm text-slate-600">No games loaded yet.</p>): (
          <GameList games={availableGames} onPick={(g)=> isPicker? openAuctionForGame(g): null} pickerFamily={isPicker? clientFamily : null} />
        )}
      </Card>

      <Card>
        <h3 className="font-semibold mb-2">Your Games</h3>
        {clientFamily.games.length? (
          <ul className="text-sm list-disc pl-5 space-y-1">{clientFamily.games.map(g=> <li key={g.id}>{g.label}</li>)}</ul>
        ) : (<div className="text-xs text-slate-500">None yet.</div>)}
      </Card>
    </main>
  );
}

function AuctionPanel({ auction, familiesAll, bidInput, setBidInput, placeBid, awardAuction, quickBidFor }){
  return (
    <Card>
      <div className="flex items-center gap-2 mb-2"><Gavel/><h2 className="font-semibold">Auction</h2></div>
      {auction.open ? (
        <div>
          <AuctionGame auction={auction} />
          <AuctionClock auction={auction} />
          <div className="mt-3 p-3 bg-slate-50 rounded-xl border border-slate-200">
            <div className="text-sm text-slate-600">Current Bid</div>
            <div className="text-3xl font-bold">{formatCurrency(auction.currentBid)}</div>
            <div className="text-sm">by {familiesAll.find(f=>f.id===auction.currentBidder)?.name}</div>
          </div>

          <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
            {familiesAll.map(f => (
              <div key={f.id} className="p-3 rounded-xl border bg-white">
                <div className="flex items-center gap-2">
                  <span className={cn("w-3 h-3 rounded-full", f.color)}></span>
                  <div className="font-medium">{f.name}</div>
                  <div className="ml-auto text-sm text-slate-600">Bal: {formatCurrency(f.balance)}</div>
                </div>
                <div className="mt-2 flex gap-2">
                  {setBidInput ? (<input className="input" type="number" min={0} value={bidInput||""} onChange={e=>setBidInput(e.target.value)} placeholder={`≥ ${auction.currentBid + BID_INCREMENT}`} />) : null}
                  <button className="btn btn-primary" onClick={()=>{
                    const base = auction.currentBid + BID_INCREMENT;
                    const amt = quickBidFor && quickBidFor.id===f.id ? Math.max(base, (auction.currentBid + QUICK_RAISE)) : Math.max(base, Number((bidInput||0)));
                    placeBid(f.id, amt);
                  }}>Bid {quickBidFor && quickBidFor.id===f.id ? `+${QUICK_RAISE}` : ''}</button>
                </div>
              </div>
            ))}
          </div>

          {awardAuction && (
            <div className="mt-4 flex items-center gap-3">
              <button className="btn btn-primary" onClick={awardAuction}><Trophy size={16}/> Award to Winner</button>
            </div>
          )}

          <div className="mt-4">
            <h3 className="font-medium mb-2 text-sm">Bid History</h3>
            <ul className="space-y-1 text-sm">
              {auction.bids.slice().reverse().map(b => (
                <li key={b.id} className="flex justify-between border-b pb-1">
                  <span>{familiesAll.find(f=>f.id===b.bidder)?.name}</span>
                  <span>{formatCurrency(b.amount)}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : (
        <p className="text-sm text-slate-600">No auction running. When a game is opened, all kiosks switch here automatically.</p>
      )}
    </Card>
  );
}

function AuctionClock({ auction }){
  const [elapsed, setElapsed] = useState(0);
  useEffect(()=>{
    const t = setInterval(()=>{ if(!auction.open) return setElapsed(0); setElapsed(Math.max(0, Math.floor((Date.now()-auction.lastBidTs)/1000))); }, 250);
    return ()=> clearInterval(t);
  }, [auction.open, auction.lastBidTs]);
  const pct = Math.min(100, Math.round((elapsed / SOLD_AT) * 100));
  const label = elapsed>=SOLD_AT? 'SOLD' : elapsed>=GOING_TWICE_AT? 'Going twice' : elapsed>=GOING_ONCE_AT? 'Going once' : 'Live';
  return (
    <div className="mt-3">
      <div className="flex items-center justify-between text-xs mb-1"><span>Auction Clock</span><span>{elapsed}s · {label}</span></div>
      <div className="clockbar"><div style={{width:`${pct}%`}} className="h-2 bg-orange-500"></div></div>
    </div>
  );
}

function GameList({ games, onPick, pickerFamily }){
  const [q, setQ] = useState("");
  const filtered = games.filter(g=>{ const s=`${g.date_local||""} ${g.time_local||""} ${g.opponent||""} ${g.opponent_abbr||""}`.toLowerCase(); return s.includes(q.toLowerCase()); });
  return (
    <div>
      <input className="input mb-3" placeholder="Search date/opponent…" value={q} onChange={e=>setQ(e.target.value)} />
      <div className="max-h-[480px] overflow-auto space-y-2 pr-1">
        {filtered.map(g => (
          <div key={g.id} className="p-3 rounded-xl border hover:border-orange-400 bg-white">
            <div className="flex items-center gap-2">
              <div className="font-medium">{g.date_local || g.date} <span className="text-slate-500">{g.time_local}</span></div>
              <div className="ml-auto text-sm">vs <b>{g.opponent_abbr || g.opponent}</b></div>
            </div>
            <div className="text-xs text-slate-500">{g.arena || "PHX Arena"} · {g.dow_local || ""}</div>
            <div className="mt-2">
              <button className="btn btn-primary" onClick={()=> onPick && pickerFamily ? onPick(g) : null} disabled={!pickerFamily}>Open Bidding</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function FamilyCard({ family, adjust }){
  return (
    <div className="rounded-2xl border bg-white p-4">
      <div className="flex items-center gap-2">
        <span className={cn("w-3 h-3 rounded-full", family.color)}></span>
        <div className="font-medium">{family.name}</div>
        <div className="ml-auto text-sm text-slate-600">Balance: {formatCurrency(family.balance)}</div>
      </div>
      <div className="mt-2 text-xs text-slate-500">Games: {family.games.length} / {MIN_GAMES} min</div>
      <div className="mt-3 flex gap-2">
        <button className="btn" onClick={()=>adjust(+10)}>+10</button>
        <button className="btn" onClick={()=>adjust(+50)}>+50</button>
        <button className="btn" onClick={()=>adjust(-10)}>-10</button>
      </div>
    </div>
  );
}

function AuctionGame({ auction }){
  return (
    <div className="p-3 rounded-xl border bg-white">
      <div className="text-sm text-slate-600">Auctioning Game</div>
      <div className="text-xs text-slate-500">{auction.gameLabel || (`Game ID: ${auction.gameId}`)}</div>
    </div>
  );
}

function Card({ children }){ return <div className="p-4 rounded-2xl border bg-white shadow-sm">{children}</div>; }
