"use strict";
// Спільний прогноз: зважене середнє моделей із поправками за вимірами станції + розкид ансамблю ECMWF.
// Поправки рахує scripts/verify.py на GitHub двічі на добу; їх беремо лише для місць поблизу станції.

const VERIFY_URL = "https://raw.githubusercontent.com/Sava-mas/pohoda/data/verify.json";
const STATION_KM = 20, VERIFY_MAX_AGE = 7*864e5, TAPER = 18; // TAPER — годин, за які вага моделі плавно спадає перед кінцем її прогнозу
let VER = null, CONS = null;

async function getVerify(){
  try{ const r = await fetch(VERIFY_URL); if(!r.ok) return null; const d = await r.json();
    return d && d.stations && Date.now()-Date.parse(d.updated) < VERIFY_MAX_AGE ? d : null;
  }catch(e){ return null; }
}
function distKm(a,b,c,d){ const r=Math.PI/180, x=(d-b)*r*Math.cos((a+c)/2*r), y=(c-a)*r; return 6371*Math.hypot(x,y); }
function station(){
  if(!VER) return null;
  let best=null;
  Object.values(VER.stations).forEach(s=>{ const km=distKm(LAT,LON,s.lat,s.lon); if(km<=STATION_KM && (!best||km<best.km)) best={...s,km}; });
  return best && best.nObs>0 ? best : null;
}
const wavg = a => { let s=0,w=0; a.forEach(([v,k])=>{ if(v!=null&&Number.isFinite(v)&&k>0){ s+=v*k; w+=k; } }); return w>0? s/w : null; };
const quant = (a,q) => { if(!a.length) return null; const b=[...a].sort((x,y)=>x-y), i=(b.length-1)*q, l=Math.floor(i); return b[l]+(b[Math.min(l+1,b.length-1)]-b[l])*(i-l); };
const lerp = (a,b,k) => a+(b-a)*k;

// вітрохолод (стандартна формула) — лише для прохолодної погоди з вітром
function feels(t, ws, app){
  if(t==null) return null;
  const v=(ws||0)*3.6;
  if(t<=10) return v>4.8 ? Math.min(t, 13.12+0.6215*t-11.37*v**0.16+0.3965*t*v**0.16) : t;
  return app!=null ? app : t;
}

function buildConsensus(){
  const base=RES.find(Boolean), bt=base.hourly.time, off=Math.round(base.utc_offset_seconds/3600);
  const now=Math.max(0, bt.findIndex(t=>t.slice(0,13)===NOWISO)), st=station();
  const chk = st && st.check || {}, useB = !!(chk.d1 && chk.d1.use);
  const js=MODELS.map((m,j)=>j).filter(j=>MODELS[j].grp!=="extra" && RES[j]);
  const info=js.map(j=>{ const H=RES[j].hourly; let end=-1; H.temperature_2m.forEach((v,i)=>{ if(v!=null) end=i; });
    return {j, H, end, full:end>=bt.length-7, map:new Map(H.time.map((t,i)=>[t,i])), v: useB && st.models[MODELS[j].id] || null}; });
  const W=(o,i)=>{ // вага моделі на годину i
    let w=1;
    if(useB){ // модель без історії порівнянь отримує малу вагу
      const a=o.v&&o.v.d1, b=o.v&&o.v.d3, k=Math.min(1,Math.max(0,(i-now-24)/48));
      w = a? lerp(a.w, (b||a).w, k) : 0.3; }
    if(!o.full) w*=Math.min(1, Math.max(0,(o.end-i+1)/TAPER));
    return w; };
  const B=(o,i)=>{ if(!o.v||!o.v.d1) return 0;
    const q=Math.floor((((+bt[i].slice(11,13)-off)%24+24)%24)/6), k=Math.min(1,Math.max(0,(i-now-24)/48));
    return lerp(o.v.d1.b[q], (o.v.d3||o.v.d1).b[q], k); };
  const C={time:bt, now, station:st, corrected:useB, check:chk.d1||null, js, h:[]};
  bt.forEach((t,i)=>{
    const L=info.map(o=>({o,k:o.map.get(t)})).filter(x=>x.k!=null && x.o.H.temperature_2m[x.k]!=null).map(x=>({...x,w:W(x.o,i)}));
    const col=n=>L.map(x=>[x.o.H[n]?.[x.k], x.w]);
    const share=f=>{ let a=0,b=0; L.forEach(x=>{ const r=f(x.o.H,x.k); if(r==null) return; b+=x.w; if(r) a+=x.w; }); return b? a/b : 0; };
    const T=wavg(L.map(x=>[x.o.H.temperature_2m[x.k]-B(x.o,i), x.w]));
    const codes={}; L.forEach(x=>{ const c=x.o.H.weather_code?.[x.k]; if(c!=null) codes[c]=(codes[c]||0)+x.w; });
    const ws=wavg(col("wind_speed_10m"));
    const dep=L.map(x=>x.o.H.snow_depth?.[x.k]).filter(v=>v!=null);
    C.h.push({t, temp:T, pr:wavg(col("precipitation")), sn:wavg(col("snowfall")), ws, g:wavg(col("wind_gusts_10m")),
      feel:feels(T,ws,wavg(col("apparent_temperature"))), depth:dep.length? median(dep)*100 : null,
      wc: Object.keys(codes).length? +Object.entries(codes).sort((a,b)=>b[1]-a[1])[0][0] : null,
      snf:share((H,k)=>H.snowfall?.[k]==null? null : H.snowfall[k]>0), snow:share((H,k)=>H.weather_code?.[k]==null? null : isSnow(H.weather_code[k]))>0.5,
      fog:share((H,k)=>H.weather_code?.[k]==null? null : isFog(H.weather_code[k])||(H.visibility?.[k]!=null&&H.visibility[k]<1000)),
      ice:share((H,k)=>H.precipitation? WARN_DEFS[0].test(H,k) : null)});
  });
  CONS=C;
}

// ===== ансамбль: діапазони =====
const ensKeys = v => ENS? Object.keys(ENS.hourly).filter(k=>k===v||k.startsWith(v+"_member")) : [];
// 80 % прогонів лежать між lo і hi; зсуваємо на спільний прогноз, бо сітка ансамблю груба
function shifted(vals, center){ const m=quant(vals,.5); return {lo:center+quant(vals,.1)-m, hi:center+quant(vals,.9)-m}; }
function ensHourRange(i){
  const c=CONS.h[i]; if(!c||c.temp==null) return null;
  const k=ENS? ENS.hourly.time.indexOf(c.t) : -1; if(k<0) return null;
  const v=ensKeys("temperature_2m").map(n=>ENS.hourly[n][k]).filter(x=>x!=null);
  return v.length>=10? shifted(v,c.temp) : null;
}
function daySummary(day){
  const hs=CONS.h.filter(h=>h.t.startsWith(day)&&h.temp!=null); if(hs.length<12) return null;
  const mx=Math.max(...hs.map(h=>h.temp)), mn=Math.min(...hs.map(h=>h.temp));
  const idx=ENS? ENS.hourly.time.map((t,i)=>t.startsWith(day)?i:-1).filter(i=>i>=0) : [];
  const per=(n,f)=>ensKeys(n).map(k=>idx.map(i=>ENS.hourly[k][i]).filter(v=>v!=null)).filter(a=>a.length>=12).map(f);
  const ma=per("temperature_2m",a=>Math.max(...a)), mi=per("temperature_2m",a=>Math.min(...a));
  const sn=per("snowfall",a=>a.reduce((s,v)=>s+v,0));
  const sum=k=>hs.reduce((s,h)=>s+(h[k]||0),0), dep=hs.map(h=>h.depth).filter(v=>v!=null);
  return {mx, mn, rmx:ma.length>=10? shifted(ma,mx):null, rmn:mi.length>=10? shifted(mi,mn):null, pr:sum("pr"), sn:sum("sn"),
    snLo:sn.length>=10? quant(sn,.1):null, snHi:sn.length>=10? quant(sn,.9):null, snP:sn.length>=10? Math.round(100*sn.filter(v=>v>=0.5).length/sn.length):null,
    depth:dep.length? dep[dep.length-1]:null, g:Math.max(...hs.map(h=>h.g||0)), ws:Math.max(...hs.map(h=>h.ws||0)), feel:Math.min(...hs.map(h=>h.feel))};
}
const deg = v => { const r=Math.round(v); return (r<0? "−"+(-r) : (r||0))+"°"; };
const rng = r => r && Math.round(r.lo)!==Math.round(r.hi) ? `${deg(r.lo).replace("°","")}…${deg(r.hi)}` : "";
const cmf = v => v<0.05? "0" : v<1? v.toFixed(1).replace(".",",") : String(Math.round(v));

// ===== підсумок одним реченням =====
function headline(){
  const H0=+NOWISO.slice(11,13), today=NOWISO.slice(0,10), tomorrow=new Date(Date.parse(today+"T12:00Z")+864e5).toISOString().slice(0,10);
  const isT=H0<16, d=isT? today : tomorrow, from=isT? Math.max(H0,6) : 6;
  const hs=CONS.h.filter(h=>h.t.startsWith(d) && +h.t.slice(11,13)>=from && h.temp!=null); if(hs.length<4) return "";
  const hr=h=>+h.t.slice(11,13), parts=[];
  // години з опадами: ансамбль (кроки по 3 год) або спільний прогноз
  const off=Math.round(RES.find(Boolean).utc_offset_seconds/3600);
  const isWet=h=>{ let p=null; for(let q=0;q<3&&p==null;q++){ const i=CONS.time.indexOf(h.t)+q, t=CONS.time[i]; if(t && (((+t.slice(11,13)-off)%24+24)%24)%3===0) p=ensProbHour(t,3); }
    return p==null? (h.pr||0)>=0.1 : p>=50 && (h.pr||0)>=0.03; };
  const kindOf=w=>{ const sn=w.filter(h=>h.snf>=.5).length/w.length, tm=mean(w.map(h=>h.temp)); return sn>=.75? (tm>0.5?"мокрий сніг":"сніг") : sn>=.25? "дощ зі снігом" : "дощ"; };
  const wet=hs.filter(isWet);
  if(!isT){ // ніч перед завтрашнім днем
    const nt=CONS.h.slice(CONS.now).filter(h=>h.temp!=null && h.t<d+"T06"), nw=nt.filter(isWet), am=nw.reduce((s,h)=>s+(h.pr||0),0);
    if(nw.length>=2) parts.push(`вночі ${am<1?"невеликий ":am>=10?"значний ":""}${kindOf(nw)}`); }
  const dd=parts.length? "вдень " : "";
  if(wet.length){
    const amt=wet.reduce((s,h)=>s+(h.pr||0),0);
    const kind = kindOf(wet);
    const a=hr(wet[0]), b=hr(wet[wet.length-1]), pre=amt<1? "невеликий " : amt>=10? "значний " : "";
    const when = wet.length>=hs.length*.8? "майже весь день" : b-a+1>wet.length*1.6? "часом" : a<=from+1&&b>=21? "з перервами" : a<=from+1? `до ${b+1}:00` : b>=21? `після ${a}:00` : `${a}:00–${b+1}:00`;
    parts.push(`${when==="майже весь день"?"":dd}${pre}${kind} ${when}`);
  } else { const dc={}; hs.filter(h=>hr(h)<=18||hs.length<8).forEach(h=>{ const g=h.wc==null?null:h.wc<=1?"ясно":h.wc===2?"мінлива хмарність":"хмарно"; if(g) dc[g]=(dc[g]||0)+1; });
    const top=Object.entries(dc).sort((a,b)=>b[1]-a[1])[0]; parts.push(`${dd}${top? top[0]+", " : ""}без істотних опадів`); }
  const lo=Math.min(...hs.map(h=>h.temp)), hi=Math.max(...hs.map(h=>h.temp));
  parts.push(Math.round(lo)===Math.round(hi)? deg(hi) : `від ${deg(lo)} до ${deg(hi)}`);
  const seg=f=>{ const n=[["зранку",6,10],["вдень",11,16],["увечері",17,23]].filter(([,a,b])=>{ const x=hs.filter(h=>hr(h)>=a&&hr(h)<=b); return x.length && x.filter(f).length>=Math.max(2,x.length*.4); }).map(x=>x[0]);
    return n.length===3? "увесь день" : n.join(" і "); };
  const ice=seg(h=>h.ice>=.5), fog=seg(h=>h.fog>=.4), g=Math.max(...hs.map(h=>h.g||0));
  if(ice) parts.push(`${ice} може бути слизько`);
  if(fog) parts.push(`${fog} туман`);
  if(g>=15) parts.push(`пориви вітру до ${Math.round(g)} м/с`);
  return `${isT?"Сьогодні":"Завтра"}: ${parts.join(", ")}.`;
}

// ===== точність за вимірами станції =====
function renderStation(){
  const el=document.getElementById("vstation"), s=CONS&&CONS.station;
  if(!s){ el.innerHTML=`<div class="vsum">${VER? "Поблизу цього місця немає станції з відкритими даними (є для Львова, Івано-Франківська й Тернополя), тому прогноз тут — звичайне середнє моделей без поправок.":"Дані вимірів зараз недоступні, тому прогноз — звичайне середнє моделей без поправок."}</div>`; return; }
  const rows=MODELS.map(m=>({m,...(s.models[m.id]||{})})).filter(r=>r.d1).sort((a,b)=>a.d1.mae-b.d1.mae);
  const f2=v=>v.toFixed(2).replace(".",","), f=v=>v.toFixed(1).replace(".",","), sg=v=>(v>=.05?"+":v<=-.05?"−":"")+f(Math.abs(v)), c=s.check&&s.check.d1;
  const last=s.lastObs? new Date(s.lastObs+"Z").toLocaleString("uk-UA",{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}) : "—";
  el.innerHTML=`<div class="vsum">Станція: <b>${esc(s.name)}</b> (${Math.round(s.km)} км), ${s.nObs} вимірів, останній — ${last}.<br>`+
    (c? `Прогноз на добу наперед за останні 30 днів: просте середнє моделей помилялося на <b>${f2(c.raw)}°</b>, з поправками — на <b>${f2(c.cor)}°</b>. ${c.use?"Поправки ввімкнено.":"Поправки не дають відчутної користі, тому їх вимкнено."}`:"Вимірів ще замало, щоб перевірити поправки, тому їх вимкнено.")+`</div>`+
    (rows.length? `<div style="overflow-x:auto"><table><thead><tr><th>Модель</th><th>похибка</th><th>зсув</th><th>на 3 доби</th></tr></thead><tbody>${rows.map(r=>`<tr><td>${short(r.m)}</td><td>±${f(r.d1.mae)}°</td><td>${sg(r.d1.bias)}°</td><td>${r.d3? "±"+f(r.d3.mae)+"°":'<span class="na">—</span>'}</td></tr>`).join("")}</tbody></table></div><div class="sub">Зсув: «+» — модель зазвичай тепліша за дійсність, «−» — холодніша.</div>`:"");
}
