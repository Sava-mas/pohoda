"use strict";
// Долина й хребет: температура, вітер і вологість на висоті вершини з рівнів тиску кількох моделей.
// Це краще за сталі «−0,6° на 100 м»: видно інверсії та справжній вітер на висоті.
const RIDGE_MODELS = ["ecmwf_ifs025","icon_seamless","ukmo_seamless","gfs_seamless","meteofrance_seamless"];
const RIDGE_LV = [925,900,850,800,700];
let RIDGE = null;

const peakOf = p => PLACES.find(x=>x.id===p.id)?.peak || null;
function ridgeUrl(id){
  const v=RIDGE_LV.flatMap(l=>["temperature","relative_humidity","wind_speed","geopotential_height"].map(n=>`${n}_${l}hPa`)).join(",");
  return `https://api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LON}&hourly=${v}&models=${id}&timezone=auto&forecast_days=5&wind_speed_unit=ms`;
}
// стовп повітря: рівні з усіма потрібними значеннями, знизу вгору
function column(H,i){
  return RIDGE_LV.map(l=>({z:H[`geopotential_height_${l}hPa`]?.[i], t:H[`temperature_${l}hPa`]?.[i], rh:H[`relative_humidity_${l}hPa`]?.[i], w:H[`wind_speed_${l}hPa`]?.[i]}))
    .filter(c=>[c.z,c.t,c.rh,c.w].every(v=>v!=null)).sort((a,b)=>a.z-b.z);
}
function atHeight(col,z){
  for(let k=1;k<col.length;k++){ const a=col[k-1], b=col[k];
    if(z>=a.z && z<=b.z){ const f=(z-a.z)/(b.z-a.z); return {t:lerp(a.t,b.t,f), rh:lerp(a.rh,b.rh,f), w:lerp(a.w,b.w,f)}; } }
  return null;
}
// висота, вище якої падає сніг: найвищий перетин +1° (null — тепло на всіх рівнях; 0 — сніг і в долині)
function snowLine(col, zv, tv){
  const c=[{z:zv,t:tv},...col.filter(x=>x.z>zv+50)];
  for(let k=c.length-1;k>0;k--) if(c[k].t<=1 && c[k-1].t>1) return c[k-1].z+(c[k].z-c[k-1].z)*(c[k-1].t-1)/(c[k-1].t-c[k].t);
  return c.every(x=>x.t<=1)? 0 : null;
}
async function loadRidge(){
  const el=document.getElementById("ridge"), pk=peakOf(PLACE), vp=PLACE;
  RIDGE=null; if(!pk){ el.hidden=true; return; }
  const res=(await Promise.all(RIDGE_MODELS.map(id=>getJSON(ridgeUrl(id))))).filter(d=>d&&d.hourly&&(d.hourly.temperature_850hPa||[]).some(v=>v!=null));
  if(vp!==PLACE || !CONS) return;
  if(!res.length){ el.hidden=false; el.innerHTML=`<h2>Долина й хребет</h2><div class="sub">Дані з висот зараз недоступні.</div>`; return; }
  const zv=RES.find(Boolean).elevation ?? 500;
  RIDGE={pk, zv, h:CONS.h.map(c=>{
    if(c.temp==null) return null;
    const cols=res.map(d=>{ const i=d.hourly.time.indexOf(c.t); return i<0? [] : column(d.hourly,i); });
    const v=cols.map(x=>atHeight(x,pk.elev)).filter(Boolean); if(v.length<2) return null;
    const t=mean(v.map(x=>x.t)), w=mean(v.map(x=>x.w)), sl=cols.filter(x=>x.length>1).map(x=>snowLine(x,zv,c.temp)).filter(x=>x!=null);
    // сніг: 0,7 см на 1 мм; між 0 і 1,5° — частково
    const sf=Math.min(1,Math.max(0,(1.5-t)/1.5));
    return {t:c.t, temp:t, w, feel:feels(t,w), cloud:v.filter(x=>x.rh>=96).length/v.length, wet:(c.pr||0)>=0.1, sf, sn:(c.pr||0)*0.7*sf, pr:c.pr||0, vt:c.temp, vw:c.ws, line:sl.length>=2? median(sl) : null};
  })};
  renderRidge();
}
function renderRidge(){
  const el=document.getElementById("ridge"), {pk,zv,h}=RIDGE, hs=h.slice(CONS.now).filter(Boolean);
  if(hs.length<6){ el.hidden=true; return; }
  const span=(a,k)=>{ const lo=Math.min(...a.map(x=>x[k])), hi=Math.max(...a.map(x=>x[k])); return Math.round(lo)===Math.round(hi)? deg(hi) : `${deg(lo).replace("°","")}…${deg(hi)}`; };
  const today=NOWISO.slice(0,10), days=[...new Set(hs.map(x=>x.t.slice(0,10)))].filter(d=>hs.filter(x=>x.t.startsWith(d)).length>=(d===today?3:20)).slice(0,4);
  const wind=v=>`<span class="${v>=15?"wbad":v>=10?"wwarn":""}">💨 до ${Math.round(v)} м/с</span>`;
  const rows=days.map(d=>{
    const a=hs.filter(x=>x.t.startsWith(d)), wet=a.filter(x=>x.wet), sn=a.reduce((s,x)=>s+x.sn,0), pr=wet.reduce((s,x)=>s+x.pr,0);
    const fe=Math.min(...a.map(x=>x.feel)), mn=Math.min(...a.map(x=>x.temp)), cl=a.filter(x=>x.cloud>=.5).length/a.length;
    const lines=wet.map(x=>x.line).filter(v=>v!=null), ln=lines.length? median(lines) : null, V=daySummary(d);
    const vsn=a.reduce((s,x)=>s+(CONS.h[CONS.time.indexOf(x.t)].sn||0),0);
    const inv=a.filter(x=>x.temp-x.vt>=2).length>=3;
    const ridge=[wind(Math.max(...a.map(x=>x.w)))];
    if(mn-fe>=3) ridge.push(`🥶 як ${deg(fe)}`);
    if(sn>=0.5) ridge.push(`🌨 ~${cmf(sn)} см`); else if(pr>=0.5) ridge.push(`☔ ${pr.toFixed(1).replace(".",",")} мм`);
    if(cl>=.3) ridge.push(cl>=.7? "☁️ у хмарі майже весь час" : "☁️ часом у хмарі");
    const valley=[wind(Math.max(...a.map(x=>x.vw||0)))];
    if(vsn>=0.5) valley.push(`🌨 ~${cmf(vsn)} см`); else if(pr>=0.5) valley.push(`☔ ${pr.toFixed(1).replace(".",",")} мм`);
    const notes=[];
    if(inv) notes.push("Інверсія: якийсь час на хребті тепліше, ніж у долині.");
    if(pr>=0.5 && ln!=null) notes.push(ln<=zv+50? "Сніг і в долині, і на хребті." : ln<pk.elev+400? `Сніг замість дощу — вище ~${Math.round(ln/50)*50} м.` : "Дощ і на хребті.");
    const ds = d===today? "Решта сьогодні" : dayName(d);
    return `<div class="rd"><div class="rday">${ds[0].toUpperCase()+ds.slice(1)}</div>
      <div class="rc"><b>${span(a,"vt")}</b>${valley.map(x=>`<span>${x}</span>`).join("")}</div>
      <div class="rc"><b>${span(a,"temp")}</b>${ridge.map(x=>`<span>${x}</span>`).join("")}</div>
      ${notes.length? `<div class="rnote">${notes.join(" ")}</div>`:""}</div>`;
  }).join("");
  el.hidden=false;
  el.innerHTML=`<h2>Долина й хребет</h2><div class="rhead"><span>Долина · ${Math.round(zv)} м</span><span>${esc(pk.name)} · ${pk.elev} м</span></div>${rows}
    <details class="sm"><summary>Звідки ці дані</summary><div class="sub">Середнє кількох моделей на висоті вершини у вільному повітрі. На самому гребені пориви бувають сильніші, а снігу зазвичай випадає більше, ніж тут. Лавинної небезпеки сторінка не оцінює: перед виходом у гори перевіряйте попередження рятувальників.</div></details>`;
}
