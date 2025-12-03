// RHS 两块：Route Planner + Trends；最多 5 景点；无 Itinerary；按钮仅提示

const LEVEL_COLORS = {
    Low: "#7DD56F",
    Medium: "#FFD166",
    Busy: "#FCA311",
    "Very High": "#EF4444",
};

let map, markers = [];
let allData = [];
let selectedIds = [];            // up to 5
let trendChart;
let routePolyline = null;        // 存储路线折线

/* ---------- utils ---------- */
function dist(a,b){
    const toRad=d=>d*Math.PI/180, R=6371;
    const dLat=toRad(b.lat-a.lat), dLng=toRad(b.lng-a.lng);
    const s=Math.sin(dLat/2)**2 + Math.cos(toRad(a.lat))*Math.cos(toRad(b.lat))*Math.sin(dLng/2)**2;
    return 2*R*Math.asin(Math.sqrt(s));
}
function debounce(fn,wait=120){ let t; return (...args)=>{ clearTimeout(t); t=setTimeout(()=>fn.apply(this,args),wait); }; }
const invalidate=(()=>{ const run=()=>map&&map._loaded&&map.invalidateSize(false); const deb=debounce(run,120); return (immediate=false)=>immediate?run():deb(); })();

function showToast(msg){
    const old=document.querySelector('.toast'); if(old) old.remove();
    const n=document.createElement('div'); n.className='toast'; n.textContent=msg;
    document.body.appendChild(n); setTimeout(()=>n.remove(),2200);
}

/* ---------- data & map ---------- */
async function loadData(){
    const res = await fetch('data/attractions.json', { cache: 'no-store' });
    const json = await res.json();

    allData = (json.attractions || []).map(a => {
        const v = a.accessible;
        const normalized =
            (typeof v === 'boolean') ? v :
            (typeof v === 'number') ? v === 1 :
            (typeof v === 'string') ? v.trim().toLowerCase() === 'true' :
            false;

        return { ...a, accessible: normalized };
    });
}

function initMap(){
    map=L.map('map',{zoomControl:true}).setView([40.758,-73.9855],12);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{ attribution:'&copy; OpenStreetMap contributors' }).addTo(map);
    invalidate(true); setTimeout(()=>invalidate(true),350);
}

function markerIcon(color){
    const svg=encodeURIComponent(
        `<svg xmlns='http://www.w3.org/2000/svg' width='28' height='40' viewBox='0 0 28 40'>
      <path d='M14 0C6.27 0 0 6.27 0 14c0 10.5 14 26 14 26s14-15.5 14-26C28 6.27 21.73 0 14 0z' fill='${color}'/>
      <circle cx='14' cy='14' r='6' fill='white'/>
    </svg>`
    );
    return L.icon({ iconUrl:`data:image/svg+xml;charset=UTF-8,${svg}`, iconSize:[28,40], iconAnchor:[14,38], popupAnchor:[0,-30] });
}

function buildPopupHTML(a){
    const badge = a.accessible === true ? ' ♿' : '';
    return `
    <div class="popup-title">${a.name}${badge}</div>
    <div class="popup-row"><span>Level</span><strong>${a.crowd.current_level} (${a.crowd.relative_index})</strong></div>
    <div class="popup-row"><span>Avg stay</span><strong>${a.crowd.avg_stay_min} min</strong></div>
    <div class="popup-row"><span>Suggested entry</span><strong>${a.crowd.suggested_entry}</strong></div>
    <button class="add-btn" id="add-${a.id}" ${selectedIds.includes(a.id)?'disabled':''}>Add to route</button>
  `;
}

function wirePopupButtons(id){
    const btn=document.getElementById(`add-${id}`); if(!btn) return;
    btn.addEventListener('click', ()=>{
        if(selectedIds.includes(id)) return;
        if(selectedIds.length>=5){ showToast('You can select up to 5 attractions.'); return; }
        selectedIds.push(id);
        updatePlanner();
        renderMarkers(); // 刷新禁用态
        invalidate();
    });
}

function renderA11yList(list){
    const box=document.getElementById('attractionList') || document.querySelector('#a11y-list .list');
    if(!box) return; box.innerHTML='';
    list.forEach(a=>{
        const btn=document.createElement('button');
        btn.textContent=a.name + (a.accessible === true ? ' ♿' : '');
        btn.addEventListener('click',()=>{
            map.setView([a.lat,a.lng],15);
            const mk=markers.find(m=>{ const ll=m.getLatLng(); return Math.abs(ll.lat-a.lat)<1e-6 && Math.abs(ll.lng-a.lng)<1e-6; });
            if(mk) mk.openPopup();
        });
        box.appendChild(btn);
    });
}

function renderMarkers(){
    markers.forEach(m=>map.removeLayer(m)); markers=[];
    const cats=Array.from(document.querySelectorAll('input[name="cat"]:checked')).map(i=>i.value);
    const accessibleOnly=document.getElementById('onlyAccessible')?.checked;
    const filtered=allData.filter(a=>cats.includes(a.type) && (!accessibleOnly || a.accessible === true));

    filtered.forEach(a=>{
        const color=LEVEL_COLORS[a.crowd.current_level] || '#888';
        const mk=L.marker([a.lat,a.lng],{ icon:markerIcon(color), title:a.name });
        mk.bindPopup(buildPopupHTML(a),{keepInView:true});
        mk.on('popupopen',()=>wirePopupButtons(a.id));
        mk.addTo(map); markers.push(mk);
    });

    renderA11yList(filtered);
    invalidate();
}

/* ---------- planner core ---------- */
// 用全体均值作基线，用 p80 - p20 归一化；给出 0–45% 之间的更稳定值
function computeReduction(items){
  if (!items || items.length < 2) return 0;                // 少于 2 个不算
  const universe = allData.map(a => a.crowd?.relative_index).filter(v => Number.isFinite(v));
  if (!universe.length) return 0;

  const avgAll = universe.reduce((s,v)=>s+v,0) / universe.length;

  const sorted = [...universe].sort((a,b)=>a-b);
  const p = q => sorted[Math.min(sorted.length-1, Math.max(0, Math.floor(q * sorted.length)))];
  const p20 = p(0.20), p80 = p(0.80);
  const span = Math.max(1, p80 - p20);                     // 典型波动区间

  const selAvg = items.reduce((s,a)=>s + (a.crowd?.relative_index ?? 0), 0) / items.length;
  const raw = Math.max(0, avgAll - selAvg);                // 低于全体均值才算优化
  const norm = raw / span;                                 // 0~1 之间
  let percent = Math.round(norm * 100 * 0.6);              // 缩放到更保守的范围

  // 限幅 & 小幅度抬底（避免 1~2% 看起来像 0）
  percent = Math.min(45, percent);
  if (percent > 0 && percent < 3) percent = 3;
  return percent;
}

function orderItems(items,mode){
    if(mode==='least'){
        return [...items].sort((a,b)=>a.crowd.relative_index-b.crowd.relative_index);
    }
    if(items.length<=1) return [...items];
    const route=[items[0]], rest=items.slice(1);
    while(rest.length){
        rest.sort((a,b)=>dist(route[route.length-1],a)-dist(route[route.length-1],b));
        route.push(rest.shift());
    }
    return route;
}

function updatePlanner(){
    const wrap=document.getElementById('selected-list'); if(!wrap) return;
    wrap.innerHTML='';

    const mode=document.querySelector('input[name="mode"]:checked')?.value || 'least';
    const ordered=orderItems(selectedIds.map(id=>allData.find(a=>a.id===id)).filter(Boolean), mode);

    // cards
    ordered.forEach(a=>{
        const card=document.createElement('div');
        card.className='card';
        card.innerHTML=`
      <div class="name">${a.name}${a.accessible === true ? ' ♿' : ''}</div>
      <div class="meta">Level: <strong>${a.crowd.current_level}</strong> • Avg stay: ${a.crowd.avg_stay_min} min</div>
      <button class="remove" data-id="${a.id}">Remove</button>
    `;
        wrap.appendChild(card);
    });

    // empty slots up to 5
    for(let i=ordered.length;i<5;i++){
        const slot=document.createElement('div');
        slot.className='slot';
        slot.textContent='Empty slot — choose from the map popups';
        wrap.appendChild(slot);
    }

    wrap.querySelectorAll('.remove').forEach(btn=>{
        btn.addEventListener('click',e=>{
            const id=e.currentTarget.getAttribute('data-id');
            selectedIds=selectedIds.filter(x=>x!==id);
            clearRouteFromMap();  // 清除地图上的路线
            updatePlanner(); renderMarkers(); invalidate();
        });
    });

    // metrics
    const reduction=computeReduction(ordered);
    document.getElementById('queueReduction').textContent = ordered.length >= 2 ? `${reduction}%` : '—%';
    const totalMin = ordered.length ? ordered.reduce((s,a)=>s+(a.crowd.avg_stay_min||60),0) + (ordered.length-1)*15 : 0;
    document.getElementById('totalTime').textContent = ordered.length ? `${totalMin} min` : '— min';

    const gen=document.getElementById('btnGenerate');
    if(gen) gen.disabled=!(ordered.length>=2 && ordered.length<=5);

    const hint=document.getElementById('planner-hint');
    if(hint) hint.textContent='Select 2–5 attractions (from map popups) to enable.';

    invalidate();
}

/* ---------- filters & actions ---------- */
function wireUI(){
    document.querySelectorAll('input[name="cat"]').forEach(cb=>cb.addEventListener('change',()=>{renderMarkers();invalidate();}));
    document.getElementById('onlyAccessible')?.addEventListener('change',()=>{renderMarkers();invalidate();});
    document.querySelectorAll('input[name="mode"]').forEach(rb=>rb.addEventListener('change',()=>{
        clearRouteFromMap();  // 清除地图上的路线（因为排序改变了）
        updatePlanner();
        invalidate();
    }));

    const gen=document.getElementById('btnGenerate');
    if(gen){
        gen.addEventListener('click',()=>{
            const cnt=selectedIds.length;
            if(cnt>=2 && cnt<=5) {
                generateRouteModal();
            }
        });
    }

    document.getElementById('btnClearSelected')?.addEventListener('click',()=>{
        selectedIds=[]; 
        clearRouteFromMap();  // 清除地图上的路线
        updatePlanner(); 
        renderMarkers(); 
        invalidate();
    });

    // Route modal event listeners
    document.getElementById('closeModal')?.addEventListener('click', closeRouteModal);
    document.getElementById('copyRoute')?.addEventListener('click', copyRouteToClipboard);
    document.getElementById('downloadRoute')?.addEventListener('click', downloadRoute);
    
    // Close modal when clicking outside
    document.getElementById('routeModal')?.addEventListener('click', (e) => {
        if (e.target.id === 'routeModal') {
            closeRouteModal();
        }
    });
}

/* ---------- route drawing ---------- */
function drawRouteOnMap(orderedAttractions) {
    // 清除旧的路线
    clearRouteFromMap();
    
    if (orderedAttractions.length < 2) return;
    
    // 创建路径点数组 [[lat, lng], [lat, lng], ...]
    const latLngs = orderedAttractions.map(a => [a.lat, a.lng]);
    
    // 绘制折线
    routePolyline = L.polyline(latLngs, {
        color: '#2563EB',        // 蓝色
        weight: 4,               // 线条粗细
        opacity: 0.7,            // 透明度
        smoothFactor: 1,         // 平滑度
        lineJoin: 'round',       // 线条连接样式
        lineCap: 'round'         // 线条端点样式
    }).addTo(map);
    
    // 添加序号标记（圆圈数字）
    routePolyline._numberMarkers = [];
    orderedAttractions.forEach((attraction, index) => {
        const numberIcon = L.divIcon({
            className: 'route-number-marker',
            html: `<div class="route-number-circle">${index + 1}</div>`,
            iconSize: [24, 24],
            iconAnchor: [12, 12]
        });
        
        const numberMarker = L.marker([attraction.lat, attraction.lng], {
            icon: numberIcon,
            zIndexOffset: 1000  // 确保数字在最上层
        }).addTo(map);
        
        routePolyline._numberMarkers.push(numberMarker);
    });
    
    // 自动调整地图视野以显示完整路线
    const bounds = L.latLngBounds(latLngs);
    map.fitBounds(bounds, { padding: [50, 50] });
}

function clearRouteFromMap() {
    if (routePolyline) {
        // 清除序号标记
        if (routePolyline._numberMarkers) {
            routePolyline._numberMarkers.forEach(marker => map.removeLayer(marker));
            routePolyline._numberMarkers = [];
        }
        // 清除折线
        map.removeLayer(routePolyline);
        routePolyline = null;
    }
}

/* ---------- route modal ---------- */
function calculateTravelTime(from, to) {
    const distance = dist(from, to); // 公里
    const walkingDistance = distance * 1.3; // 考虑实际路径，增加30%
    
    if (walkingDistance <= 0.5) return 5 + Math.random() * 3; // 5-8分钟
    if (walkingDistance <= 1) return 8 + Math.random() * 4;   // 8-12分钟
    if (walkingDistance <= 2) return 12 + Math.random() * 8;  // 12-20分钟
    if (walkingDistance <= 3) return 20 + Math.random() * 10; // 20-30分钟
    return 30 + Math.random() * 15; // 30-45分钟
}

function parseSuggestedTime(suggestedEntry) {
    if (!suggestedEntry || !suggestedEntry.includes('–')) return null;
    const [startStr, endStr] = suggestedEntry.split('–');
    const parseTime = (timeStr) => {
        const [hours, minutes] = timeStr.trim().split(':').map(Number);
        return hours * 60 + minutes; // 转换为分钟数
    };
    return {
        start: parseTime(startStr),
        end: parseTime(endStr)
    };
}

function isTimeInSuggestedRange(arrivalMinutes, suggestedEntry) {
    if (!suggestedEntry) return null;
    const range = parseSuggestedTime(suggestedEntry);
    if (!range) return null;
    return arrivalMinutes >= range.start && arrivalMinutes <= range.end;
}

function getTimeStatus(arrivalMinutes, suggestedEntry) {
    if (!suggestedEntry) return null;
    const range = parseSuggestedTime(suggestedEntry);
    if (!range) return null;
    
    if (arrivalMinutes >= range.start && arrivalMinutes <= range.end) {
        return { status: 'good', message: 'Optimal time' };
    } else if (arrivalMinutes < range.start) {
        const diff = range.start - arrivalMinutes;
        return { status: 'early', message: `${diff} min early` };
    } else {
        const diff = arrivalMinutes - range.end;
        return { status: 'late', message: `${diff} min late` };
    }
}

function generateRouteModal(){
    const mode=document.querySelector('input[name="mode"]:checked')?.value || 'least';
    const ordered=orderItems(selectedIds.map(id=>allData.find(a=>a.id===id)).filter(Boolean), mode);
    
    if(ordered.length < 2) return;
    
    // 获取用户选择的开始时间
    const startTimeInput = document.getElementById('startTime');
    const startTimeValue = startTimeInput ? startTimeInput.value : '09:00';
    const [startHours, startMinutes] = startTimeValue.split(':').map(Number);
    
    // 计算总时长（包括基于距离的缓冲时间）
    let totalTime = ordered.reduce((s,a)=>s+(a.crowd.avg_stay_min||60),0);
    for(let i = 0; i < ordered.length - 1; i++) {
        const travelTime = calculateTravelTime(ordered[i], ordered[i+1]);
        totalTime += travelTime;
    }
    document.getElementById('totalDuration').textContent = Math.round(totalTime);
    
    // 生成路线列表
    const routeList = document.getElementById('routeList');
    routeList.innerHTML = '';
    
    let currentTime = new Date();
    currentTime.setHours(startHours, startMinutes, 0, 0);
    
    ordered.forEach((attraction, index) => {
        const routeItem = document.createElement('div');
        routeItem.className = 'route-item';
        
        const stayTime = attraction.crowd.avg_stay_min || 60;
        const startTime = new Date(currentTime);
        const endTime = new Date(currentTime.getTime() + stayTime * 60000);
        
        // 计算到达时间（分钟数，用于匹配建议时间）
        const arrivalMinutes = startTime.getHours() * 60 + startTime.getMinutes();
        
        // 获取时间匹配状态
        const timeStatus = getTimeStatus(arrivalMinutes, attraction.crowd?.suggested_entry);
        const suggestedEntry = attraction.crowd?.suggested_entry || '';
        
        let timeStatusHTML = '';
        if (timeStatus) {
            const statusClass = timeStatus.status === 'good' ? 'time-good' : 
                               timeStatus.status === 'early' ? 'time-early' : 'time-late';
            timeStatusHTML = `<div class="time-status ${statusClass}">${timeStatus.message}</div>`;
        }
        
        routeItem.innerHTML = `
            <div class="route-number">${index + 1}</div>
            <div class="route-info">
                <div class="route-name">${attraction.name}${attraction.accessible === true ? ' ♿' : ''}</div>
                <div class="route-duration">stay ${stayTime} min${suggestedEntry ? ` • Suggested: ${suggestedEntry}` : ''}</div>
                ${timeStatusHTML}
            </div>
            <div class="route-time">${formatTime(startTime)}-${formatTime(endTime)}</div>
        `;
        
        routeList.appendChild(routeItem);
        
        // 更新时间（加上停留时间和基于距离的缓冲时间）
        const travelTime = index < ordered.length - 1 ? calculateTravelTime(attraction, ordered[index + 1]) : 0;
        currentTime = new Date(endTime.getTime() + travelTime * 60000);
    });
    
    // 在地图上绘制路线
    drawRouteOnMap(ordered);
    
    // 显示弹窗
    document.getElementById('routeModal').style.display = 'flex';
}

function formatTime(date) {
    return date.toLocaleTimeString('en-US', { 
        hour: '2-digit', 
        minute: '2-digit',
        hour12: false 
    });
}

function closeRouteModal(){
    // 关闭弹窗（不清除地图上的路线，让用户可以继续查看）
    document.getElementById('routeModal').style.display = 'none';
}

function copyRouteToClipboard(){
    const ordered=orderItems(selectedIds.map(id=>allData.find(a=>a.id===id)).filter(Boolean), 'least');
    
    // 获取用户选择的开始时间
    const startTimeInput = document.getElementById('startTime');
    const startTimeValue = startTimeInput ? startTimeInput.value : '09:00';
    const [startHours, startMinutes] = startTimeValue.split(':').map(Number);
    
    // 计算总时长（包括基于距离的缓冲时间）
    let totalTime = ordered.reduce((s,a)=>s+(a.crowd.avg_stay_min||60),0);
    for(let i = 0; i < ordered.length - 1; i++) {
        const travelTime = calculateTravelTime(ordered[i], ordered[i+1]);
        totalTime += travelTime;
    }
    
    let routeText = `NYC Off-Peak Route (Total ~ ${Math.round(totalTime)} min)\n\n`;
    
    let currentTime = new Date();
    currentTime.setHours(startHours, startMinutes, 0, 0);
    
    ordered.forEach((attraction, index) => {
        const stayTime = attraction.crowd.avg_stay_min || 60;
        const startTime = new Date(currentTime);
        const endTime = new Date(currentTime.getTime() + stayTime * 60000);
        
        const suggestedEntry = attraction.crowd?.suggested_entry || '';
        const arrivalMinutes = startTime.getHours() * 60 + startTime.getMinutes();
        const timeStatus = getTimeStatus(arrivalMinutes, suggestedEntry);
        
        routeText += `${index + 1}. ${attraction.name}${attraction.accessible === true ? ' ♿' : ''}\n`;
        routeText += `   stay ${stayTime} min (${formatTime(startTime)}-${formatTime(endTime)})`;
        if (suggestedEntry) {
            routeText += `\n   Suggested: ${suggestedEntry}`;
            if (timeStatus) {
                routeText += ` ${timeStatus.status === 'good' ? '✓' : timeStatus.status === 'early' ? '⚠' : '⚠'} ${timeStatus.message}`;
            }
        }
        routeText += `\n\n`;
        
        const travelTime = index < ordered.length - 1 ? calculateTravelTime(attraction, ordered[index + 1]) : 0;
        currentTime = new Date(endTime.getTime() + travelTime * 60000);
    });
    
    navigator.clipboard.writeText(routeText).then(() => {
        showToast('Route copied to clipboard!');
    });
}

function downloadRoute(){
    const ordered=orderItems(selectedIds.map(id=>allData.find(a=>a.id===id)).filter(Boolean), 'least');
    
    // 获取用户选择的开始时间
    const startTimeInput = document.getElementById('startTime');
    const startTimeValue = startTimeInput ? startTimeInput.value : '09:00';
    const [startHours, startMinutes] = startTimeValue.split(':').map(Number);
    
    // 计算总时长（包括基于距离的缓冲时间）
    let totalTime = ordered.reduce((s,a)=>s+(a.crowd.avg_stay_min||60),0);
    for(let i = 0; i < ordered.length - 1; i++) {
        const travelTime = calculateTravelTime(ordered[i], ordered[i+1]);
        totalTime += travelTime;
    }
    
    let routeText = `NYC Off-Peak Route (Total ~ ${Math.round(totalTime)} min)\n\n`;
    
    let currentTime = new Date();
    currentTime.setHours(startHours, startMinutes, 0, 0);
    
    ordered.forEach((attraction, index) => {
        const stayTime = attraction.crowd.avg_stay_min || 60;
        const startTime = new Date(currentTime);
        const endTime = new Date(currentTime.getTime() + stayTime * 60000);
        
        const suggestedEntry = attraction.crowd?.suggested_entry || '';
        const arrivalMinutes = startTime.getHours() * 60 + startTime.getMinutes();
        const timeStatus = getTimeStatus(arrivalMinutes, suggestedEntry);
        
        routeText += `${index + 1}. ${attraction.name}${attraction.accessible === true ? ' ♿' : ''}\n`;
        routeText += `   stay ${stayTime} min (${formatTime(startTime)}-${formatTime(endTime)})`;
        if (suggestedEntry) {
            routeText += `\n   Suggested: ${suggestedEntry}`;
            if (timeStatus) {
                routeText += ` ${timeStatus.status === 'good' ? '✓' : timeStatus.status === 'early' ? '⚠' : '⚠'} ${timeStatus.message}`;
            }
        }
        routeText += `\n\n`;
        
        const travelTime = index < ordered.length - 1 ? calculateTravelTime(attraction, ordered[index + 1]) : 0;
        currentTime = new Date(endTime.getTime() + travelTime * 60000);
    });
    
    const blob = new Blob([routeText], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nyc-route-${new Date().toISOString().split('T')[0]}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    
    showToast('Route downloaded!');
}

/* ---------- trends ---------- */
function initTrends(){
    const sel=document.getElementById('trendSelect'); if(!sel) return;
    sel.innerHTML=allData.map(a=>`<option value="${a.id}">${a.name}</option>`).join('');
    sel.addEventListener('change',renderTrendChart);
    renderTrendChart();
}
function renderTrendChart(){
    const sel=document.getElementById('trendSelect');
    const a=allData.find(x=>x.id===sel?.value) || allData[0]; if(!a) return;
    const ctx=document.getElementById('trendChart').getContext('2d');
    const labels=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
    const data=a.trends.typical_week.map(v=>Math.max(0,Math.min(100,v)));
    if(trendChart) trendChart.destroy();
    trendChart=new Chart(ctx,{type:'line',data:{labels,datasets:[{label:'Relative busyness',data,fill:false,borderWidth:2,pointRadius:3,tension:.25}]},options:{responsive:true,plugins:{legend:{display:false}},scales:{y:{min:0,max:100,ticks:{stepSize:25}}}}});
    const insight=document.getElementById('trendInsight');
    if(insight) insight.textContent=`Best: ${a.trends.best_time}  •  Avoid: ${a.trends.avoid_time}  •  Avg wait: ${a.trends.avg_wait_min} min`;
    invalidate();
}

/* ---------- observers & cleanup ---------- */
function initObservers(){
    // 彻底移除任何遗留的 Itinerary DOM
    document.querySelectorAll('#planner .itinerary, #planner .hint.is-itinerary, #planner .itinerary-card')
        .forEach(n=>n.remove());

    const ro='ResizeObserver' in window ? new ResizeObserver(()=>invalidate()) : null;
    const mapPanel=document.getElementById('map-panel');
    const sidePanel=document.getElementById('side-panel');
    if(ro){ if(mapPanel) ro.observe(mapPanel); if(sidePanel) ro.observe(sidePanel); }
    window.addEventListener('resize',()=>invalidate());
    document.addEventListener('visibilitychange',()=>{ if(document.visibilityState==='visible') invalidate(true); });
    setTimeout(()=>invalidate(true),0);
    setTimeout(()=>invalidate(true),350);
}

/* ---------- boot ---------- */
async function main(){
    await loadData();
    initMap();
    wireUI();
    renderMarkers();
    updatePlanner();
    initTrends();
    initObservers();
}
main();