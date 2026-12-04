/* Авторизация (email + пароль) и облачная синхронизация состояния через Supabase.
   Подключается ПОСЛЕ основного скрипта index.html и vendor/supabase.js.
   Если Supabase не настроен (placeholder в supabase-config.js) — модуль ничего
   не делает, приложение остаётся полностью оффлайн, как раньше. */
(function(){
  var CFG = window.SUPABASE_CONFIG || {};
  var configured = CFG.url && CFG.anonKey &&
    CFG.url.indexOf('YOUR_') < 0 && CFG.anonKey.indexOf('YOUR_') < 0;

  var STORE_KEY = 'trustboard.v4';   // тот же ключ, что и в основном скрипте
  function gate(){ return document.getElementById('authGate'); }
  function showGate(){ var g=gate(); if(g) g.style.display='flex'; }
  function hideGate(){ var g=gate(); if(g) g.style.display='none'; }
  function setMsg(t,err){ var m=document.getElementById('authMsg'); if(m){ m.textContent=t||''; m.style.color=err?'#e05555':'var(--muted)'; } }

  if(!configured){
    // Оффлайн-режим: убираем экран входа, приложение работает без аккаунта.
    document.addEventListener('DOMContentLoaded', hideGate);
    if(document.readyState!=='loading') hideGate();
    return;
  }

  if(typeof supabase==='undefined' || !supabase.createClient){
    console.warn('[auth] supabase-js не загружен — вход недоступен');
    document.addEventListener('DOMContentLoaded', hideGate);
    return;
  }

  var client = supabase.createClient(CFG.url, CFG.anonKey, {
    auth:{ persistSession:true, autoRefreshToken:true, storageKey:'john.auth' }
  });
  window._sb = client;

  var currentUser = null, syncTimer = null;

  /* ---------- синхронизация ---------- */
  function localState(){ try{ return localStorage.getItem(STORE_KEY); }catch(e){ return null; } }

  var lastSync = null;                    // updated_at облачной версии, которую мы уже применили/записали
  try{ lastSync = localStorage.getItem('tb.lastSync'); }catch(e){}
  var _stampFail=false;
  function _stampSync(s){ lastSync=s; _stampFail=false; try{ localStorage.setItem('tb.lastSync', s); }catch(e){ _stampFail=true; } }
  // v2.90: tb.lastSync общий для вкладок десктопа (соседняя могла отправить/принять) — перед сверкой перечитываем.
  // Не записался (нет места) — верим памяти: иначе старая метка дала бы ложный конфликт.
  function _rdSync(){ if(_stampFail) return; try{ lastSync=localStorage.getItem('tb.lastSync'); }catch(e){} }
  // v2.85: PostgREST отдаёт timestamptz как '…T10:00:00.28+00:00', а push штампует toISOString() '…T10:00:00.280Z' —
  // строки не совпадают никогда, сравнивать только моменты времени (иначе ложные конфликты и затёртый conflictBackup)
  function _sameTs(a,b){ if(!a||!b) return false; var x=Date.parse(a), y=Date.parse(b); return !isNaN(x) && x===y; }
  function _hasContent(raw){   // есть ли в состоянии что-то пользовательское (пустой seed v2.85 — нет)
    try{ var d=JSON.parse(raw); return ['people','meetings','tasks','boards','coproj','secCmds'].some(function(k){ return Array.isArray(d[k]) && d[k].length; }); }
    catch(e){ return !!raw; } }
  // v2.88: нет места под данные аккаунта (QuotaExceeded). Копии в localStorage НЕ удаляем (могут быть единственным экземпляром
  // неотправленного; данные аккаунта и так в облаке). Облако не применилось → _noSpace (только для этой страницы: тост один раз,
  // дневная копия/календарь молчат). Главная защита — в push(): поверх изменившегося облака отправляем, только сохранив его копию,
  // поэтому старый экран не затрёт облако ни после перезагрузки, ни из другой вкладки. Флаг сбрасывается при входе/выходе.
  var _noSpace=false, _noSpaceWarned=false;
  function _noSpaceToast(m){ if(_noSpaceWarned) return; _noSpaceWarned=true; try{ if(typeof toast==='function') toast(m); }catch(e){} }
  // v2.84: «локальные данные принадлежат текущему аккаунту» подтверждено. Пока false — НИЧЕГО не отправляем в облако
  // (app_state, дневная копия, общий календарь): на устройстве могут лежать данные прошлого пользователя (случай dan, 14.09).
  var _ownerOK = false;
  var _switching = false;   // идёт _switchAccount / страница ждёт перезагрузки — никаких pull/push/входов
  function busyEditing(){
    var a=document.activeElement;
    return !!(a && (a.tagName==='INPUT'||a.tagName==='TEXTAREA'||a.isContentEditable));
    // v2.93: открытая шторка приём НЕ откладывает (v2.92 откладывала: забытая при сворачивании шторка пропускала приём
    // на возврате, и следующая правка затирала работу с другого устройства) — pull закрывает шторки перед load()
  }

  async function pull(initial){
    if(!currentUser || _switching) return;
    // v2.89: ответ мог прийти, когда вошёл уже другой аккаунт (выход A и вход B на той же странице) — тогда ничего не применяем:
    // иначе данные A записывались с tb.lastUser=B и уходили в облако B
    var uid=currentUser.id, _gone=function(){ return !currentUser || currentUser.id!==uid || _switching; };
    _rdSync();
    if(!_ownerOK) initial=true;   // владение ещё не подтверждено (напр. первый запрос упал) — сверяемся как при входе
    try{
      if(initial){
        var _lu=null; try{ _lu=localStorage.getItem('tb.lastUser'); }catch(e){}
        if(!_lu && !lastSync){ _lu=currentUser.id; try{ localStorage.setItem('tb.lastUser',_lu); }catch(e){} }   // v2.85: первый вход владеет несинхронизированным
        if(_lu===currentUser.id && lastSync){ _ownerOK=true; }   // свои, уже синхронизированные данные — всё как раньше
        else if(_lu && _lu!==currentUser.id){ await _switchAccount(_lu); return; }   // данные другого аккаунта
        else if(!_lu && lastSync){   // старое устройство без lastUser: своё доказывает ТОЧНОЕ совпадение версии облака
          var own=await client.from('app_state').select('updated_at').eq('user_id',uid).maybeSingle();
          if(own.error || _gone()) return;
          if(own.data && _sameTs(own.data.updated_at,lastSync)){ _ownerOK=true; try{ localStorage.setItem('tb.lastUser',currentUser.id); }catch(e){} }
          else { await _switchAccount(null); return; }
        }
        try{ if(localStorage.getItem('tb.dirty')==='1' && lastSync){ await push(); if(!_gone()){ try{localStorage.setItem('tb.lastUser',uid);}catch(e){} } return; } }catch(e){}
      }
      var _seq=_pushSeq, _ls0=lastSync;
      var res = await client.from('app_state').select('data,updated_at').eq('user_id', uid).maybeSingle();
      if(_gone()) return;
      if(res.error){ console.warn('[auth] pull', res.error.message); return; }
      // v2.89/2.90: пока ждали ответ, прошла отправка (наша или соседней вкладки — метка сменилась) или она ещё идёт —
      // снимок может быть старее её и откатил бы правку; сверится следующий pull
      _rdSync();
      if(_seq!==_pushSeq || _pushing || lastSync!==_ls0) return;
      if(res.data && res.data.data){
        // v2.90: правку, сделанную, пока шёл первый запрос (экран уже доступен), — отправить, а не затереть облаком
        if(initial){ try{ if(_ownerOK && lastSync && localStorage.getItem('tb.dirty')==='1'){ push(); return; } }catch(e){} }
        var stamp = res.data.updated_at || '';
        if(!initial){
          if(syncTimer) return;                   // отправка уже запланирована
          // v2.85: dirty — раньше проверки версии и «печатает»: правка, сделанная без сети (отправка упала), уходит сама,
          // как только livePull достучался до облака (отправка экран не меняет, поэтому фокус в поле ей не мешает)
          try{ if(localStorage.getItem('tb.dirty')==='1'){ push(); return; } }catch(e){}
          if(busyEditing()) return;               // юзер печатает — облако поверх не применяем
          if(_sameTs(stamp,lastSync)) return;     // облако не менялось с прошлого раза
        }
        var raw = (typeof res.data.data==='string') ? res.data.data : JSON.stringify(res.data.data);
        // страховка перед перезаписью облаком: копия нужна только НЕСИНХРОНИЗИРОВАННОМУ (dirty / ни разу не синхронизировано) —
        // синхронизированное = прошлая версия облака (v2.88: лишняя копия своих же данных забивала память). Не влезла — облако не применяем.
        var cur=null, uns=false; try{ cur=localStorage.getItem(STORE_KEY); uns=!!(cur && cur!==raw && cur.length>200 && _hasContent(cur) && (localStorage.getItem('tb.dirty')==='1' || !lastSync)); }catch(e){}
        if(uns){
          var _bkOk=false; try{ localStorage.setItem('tb.preloginBackup', JSON.stringify({at:Date.now(),data:cur})); _bkOk=true; }catch(e){}
          if(!_bkOk){ _noSpace=true; _ownerOK=false; console.warn('[auth] pull: нет места для копии несинхронизированного'); _noSpaceToast('⚠ Нет места в памяти устройства — данные аккаунта не загружены'); return; }
        }
        if(raw===localState()){   // содержимое совпадает — только отметим версию
          _stampSync(stamp); _lastPushed=raw; _ownerOK=true; try{ localStorage.setItem('tb.lastUser',uid); }catch(e){}
          return; }   // v2.90: память отставшей вкладки здесь НЕ перечитываем (load() под открытым редактором терял правки) — её ловит save() в index.html
        var _wrote=false; try{ localStorage.setItem(STORE_KEY, raw); _wrote=true; }catch(e){}
        if(!_wrote){   // не влезло — версию не штампуем, владение снимаем (следующий pull сверится заново)
          _noSpace=true; _ownerOK=false;
          console.warn('[auth] pull: нет места для данных аккаунта');
          _noSpaceToast('⚠ Нет места в памяти устройства — данные аккаунта не загружены');
          return;
        }
        _noSpace=false;
        _stampSync(stamp); _lastPushed=raw;
        try{ window._lastSaved=raw; }catch(e){}  // кэш дедупликации save() в главном скрипте
        try{ localStorage.removeItem('tb.dirty'); }catch(e){}
        try{ localStorage.setItem('tb.lastUser',uid); }catch(e){}
        _ownerOK=true;
        _lastSharedPub=null;   // v2.93: календарь этой версии публиковало другое устройство — дедуп по своей прошлой публикации неверен
        // v2.93: открытые шторки — закрыть ДО load(): их обработчики держат ссылки на объекты из памяти, load() подменит их,
        // и запись ушла бы в старый объект (тост «сохранено», а данных нет)
        var _shut=false; try{ if(typeof _closeSheetsForSync==='function') _shut=_closeSheetsForSync(); }catch(e){}
        if(typeof load==='function') load();
        if(typeof renderAll==='function') renderAll();
        if(_shut){ try{ if(typeof toast==='function') toast('Данные обновились с другого устройства — окно закрыто'); }catch(e){} }
      }else{
        // на сервере пусто — заливаем текущее локальное как первое состояние. Сюда попадаем только со СВОИМИ данными:
        // тот же lastUser или устройство, где аккаунтом ещё не пользовались (чужие уходят в _switchAccount).
        _ownerOK=true; try{ localStorage.setItem('tb.lastUser',uid); }catch(e){}
        await push(true);   // первое состояние уходит и без правок (dirty)
      }
    }catch(e){ console.warn('[auth] pull ex', e); }
  }

  // v2.84: на устройстве данные ДРУГОГО (или неизвестного) аккаунта. Их никогда не отправляем в текущий: копия → tb.prevUserBackup
  // (в UI не показывается), на устройство — облако текущего аккаунта или чистая установка, затем перезагрузка страницы:
  // в памяти основного скрипта остались чужие встречи/дела/secKey/кэши, сбросить их надёжно может только новая страница.
  async function _switchAccount(prevUser){
    if(_switching) return; _switching=true;
    var uid=currentUser.id;   // currentUser может смениться повторным входом, пока ждём сеть
    _ownerOK=false; window._johnNoSave=true;   // save() основного скрипта — no-op до перезагрузки
    if(syncTimer){ clearTimeout(syncTimer); syncTimer=null; }
    showGate(); setMsg('Загружаю данные аккаунта…');   // чужие данные на экране не показываем
    var cur=localState(), need=false;
    // v2.87: копия нужна только тому, чего нет в облаке прошлого: неотправленные правки (dirty) или ни разу не синхронизированное.
    // Синхронизированное лежит в его облаке — лишние копии только забивали память (и без копии нет утечки: данные просто убираются).
    try{ need=!!(cur && cur.length>200 && _hasContent(cur) && (localStorage.getItem('tb.dirty')==='1' || !localStorage.getItem('tb.lastSync'))); }catch(e){}
    try{ localStorage.removeItem(STORE_KEY); }catch(e){}   // сначала убрать чужое (и освободить место)
    if(need){   // слот на каждого прошлого пользователя; другие слоты не трогаем никогда
      var bk='tb.prevUserBackup.'+(prevUser||'unknown'), bv=JSON.stringify({at:Date.now(),user:prevUser||null,data:cur}), ok=false;
      try{ localStorage.setItem(bk,bv); ok=true; }catch(e){}
      var _held={};
      if(!ok){   // копии прошлого аккаунта всё равно удаляются ниже — освободить место ими и повторить (при откате вернём)
        ['tb.preloginBackup','tb.conflictBackup','tb.restoreBackup'].forEach(function(k){ try{ var v=localStorage.getItem(k); if(v!=null){ _held[k]=v; localStorage.removeItem(k); } }catch(e){} });
        try{ localStorage.setItem(bk,bv); ok=true; }catch(e){}
      }
      if(!ok){   // некуда сохранить единственный экземпляр — возвращаем как было (lastUser/dirty/lastSync ещё не тронуты) и выходим
        try{ localStorage.setItem(STORE_KEY, cur); }catch(e){}
        Object.keys(_held).forEach(function(k){ try{ localStorage.setItem(k,_held[k]); }catch(e){} });
        await _signOutHard(); currentUser=null; _switching=false; window._johnNoSave=false;
        try{ updateAccountUI(); }catch(e){} showGate();
        setMsg('Нет места в памяти устройства для неотправленных данных прошлого аккаунта. Войдите прежним аккаунтом — они уйдут в его облако — или освободите место.', true);
        return;
      }
    }
    // копии прошлого аккаунта: preloginBackup предлагается кнопкой «Вернуть данные из локальной копии» → ушёл бы в новый аккаунт
    // tb.apikey — личный ключ ИИ прошлого пользователя (иначе запросы нового шли бы с его ключом)
    ['tb.preloginBackup','tb.conflictBackup','tb.restoreBackup','tb.sharePending','tb.dirty','tb.lastSync','tb.locOn','tb.myFeatNow','tb.apikey'].forEach(function(k){ try{ localStorage.removeItem(k); }catch(e){} });
    lastSync=null; _lastPushed=null;
    // сразу: другие вкладки (десктоп) получат событие storage и перезагрузятся; прерванное переключение
    // (закрыли приложение, пока ждём сеть) продолжится обычным входом uid без чужих данных
    try{ localStorage.setItem('tb.lastUser', uid); }catch(e){}
    try{ if(window.johnLoc && johnLoc._mirrorNative) await johnLoc._mirrorNative(false); }catch(e){}   // натив не шлёт позицию под прошлым аккаунтом
    try{
      var res=await client.from('app_state').select('data,updated_at').eq('user_id', uid).maybeSingle();
      if(!res.error && res.data && res.data.data && currentUser && currentUser.id===uid){
        var raw=(typeof res.data.data==='string') ? res.data.data : JSON.stringify(res.data.data);
        try{ localStorage.setItem(STORE_KEY, raw); localStorage.setItem('tb.lastSync', res.data.updated_at||''); }
        catch(e){ try{ localStorage.removeItem(STORE_KEY); localStorage.removeItem('tb.lastSync'); }catch(_){} }   // не влезло — после перезагрузки pull
      }
      // нет строки или сеть упала — чистая установка; после перезагрузки обычный вход сверит облако ДО любой отправки
    }catch(e){}
    location.reload();
  }

  var _lastPushed=null,_pushing=false,_pushSeq=0,_lastTried=null,_lastTriedU=null;
  async function push(force){
    if(!currentUser || !_ownerOK || _switching) return;   // v2.84: пока не подтверждено, что локальные данные — этого аккаунта
    // v2.89: нет правок — нечего отправлять (сворачивание/выход заливали то же самое с новой меткой: ложный конфликт на другом
    // устройстве, а без копии конфликта там стояла отправка). force — только первое состояние в пустое облако.
    // v2.91: правку могла отправить соседняя вкладка — тогда календарь команды (из памяти) публикует эта, если её память свежая
    if(!force){ try{ if(localStorage.getItem('tb.dirty')!=='1'){ if(localStorage.getItem('tb.sharePending')==='1' || _calChanged()) _pubPending(); return; } }catch(e){} }
    if(_pushing) return; // не гоняем два push параллельно
    var uid=currentUser.id, _gone=function(){ return !currentUser || currentUser.id!==uid || _switching; };   // v2.89: см. pull
    _rdSync();
    var payload = localState();
    if(payload==null) return;
    // v2.90: без пропуска «payload===_lastPushed → уже в облаке»: облако могло уйти дальше (потерянный ответ отправки,
    // отправка соседней вкладки), и откат правки к прежнему значению не уходил. dirty есть — отправляем.
    _pushing=true;
    try{
      // конфликт: облако менялось после нашей последней синхронизации (другое устройство)?
      // v2.88: чужую версию затираем, ТОЛЬКО сохранив её в tb.conflictBackup; не вышло (нет сети/места) — не отправляем
      // (dirty остаётся, повторим позже). Иначе старый экран (облако не влезло/не применилось) молча уничтожал новую версию.
      var chk = await client.from('app_state').select('updated_at').eq('user_id', uid).maybeSingle();
      if(chk.error || _gone()) return;
      if(chk.data && chk.data.updated_at && !_sameTs(chk.data.updated_at,lastSync)){
        var full = await client.from('app_state').select('data').eq('user_id', uid).maybeSingle();
        if(full.error || _gone()) return;
        var rw=(full.data && full.data.data)?((typeof full.data.data==='string')?full.data.data:JSON.stringify(full.data.data)):null;
        // v2.89: версия, которую отправляли мы сами (ответ upsert потерялся, а сервер записал), — не чужая: её копия затёрла бы копию чужой
        if(rw && rw.length>200 && rw!==_lastPushed && rw!==payload && !(_lastTriedU===uid && rw===_lastTried) && _hasContent(rw)){
          var _cOk=false; try{ localStorage.setItem('tb.conflictBackup', JSON.stringify({at:Date.now(),data:rw})); _cOk=true; }catch(e){}
          if(!_cOk){ console.warn('[auth] push: нет места для копии версии облака — отправка отложена'); _noSpaceToast('⚠ Нет места в памяти устройства — отправка в облако остановлена'); return; }
        }
      }
      var stamp = new Date().toISOString();
      if(_gone()) return;
      _lastTried=payload; _lastTriedU=uid;
      var res = await client.from('app_state').upsert(
        { user_id: uid, data: payload, updated_at: stamp },
        { onConflict: 'user_id' }
      );
      if(_gone()) return;
      if(res.error) console.warn('[auth] push', res.error.message);
      else{
        _stampSync(stamp); _lastPushed=payload; _pushSeq++;
        if(localState()===payload){ try{ localStorage.removeItem('tb.dirty'); }catch(e){} } // за время отправки могли появиться новые правки
        else setTimeout(scheduleSync,0);   // v2.89: появились — отправить и их (повтор push во время отправки просто выходил)
        try{ localStorage.setItem('tb.lastUser',uid); }catch(e){}
        try{ publishSharedCal(); }catch(e){}
      }
    }catch(e){ console.warn('[auth] push ex', e); }
    finally{ _pushing=false; }
  }

  /* ---------- команда: календарная выжимка для ролей (v1.83) ---------- */
  var _teamShareNeeded=null,_lastSharedPub=null;
  async function _refreshShareNeeded(){
    try{
      if(!currentUser){_teamShareNeeded=false;return;}
      var r=await client.from('team_links').select('share,status').eq('owner_id',currentUser.id).eq('status','accepted');
      if(r.error){ _teamShareNeeded=null; return; }   // v2.93: сбой сети — «неизвестно» (спросим снова), а не «никому не нужен»
      _teamShareNeeded=(r.data||[]).some(function(x){return String(x.share||'').indexOf('calendar')>=0;});
    }catch(e){_teamShareNeeded=null;}
  }
  function _buildSharedCal(){
    try{
      var now=Date.now(),H=60*86400000,evs=[];
      var MM=(typeof meetings!=='undefined'&&Array.isArray(meetings))?meetings:[];
      var TT=(typeof tasks!=='undefined'&&Array.isArray(tasks))?tasks:[];
      var PP=(typeof people!=='undefined'&&Array.isArray(people))?people:[];
      MM.forEach(function(m){ if(m.done||!m.at)return; if(m.at<now-86400000||m.at>now+H)return; evs.push({k:m.call?'созвон':'встреча',t:String(m.t||''),at:m.at,end:m.end||null,loc:String(m.loc||'')}); });
      TT.forEach(function(t){ if(t.done||!t.due)return; if(t.due<now-86400000||t.due>now+H)return; evs.push({k:'дело',t:String(t.text||''),at:t.due,end:t.dend||null}); });
      evs.sort(function(a,b){return a.at-b.at;});
      var bds=[];
      PP.forEach(function(p){ if(!p.born)return; var b=String(p.born).split('-'); if(b.length<3)return; var d=(typeof daysToBday==='function')?daysToBday(p.born):null; bds.push({nm:String(p.nm||''),born:String(p.born),days:(d==null?9999:d)}); });
      bds.sort(function(a,b){return a.days-b.days;});
      return {evs:evs.slice(0,100),bds:bds.slice(0,300)};
    }catch(e){ return null; }
  }
  // v2.92: «публикация должна догнать» — общий для вкладок флаг: пропустила устаревшая вкладка или не дошёл upsert
  function _sharePend(on){ try{ if(on) localStorage.setItem('tb.sharePending','1'); else localStorage.removeItem('tb.sharePending'); }catch(e){} }
  // v2.92: догоняющая публикация (из push без правок) — только если память страницы = последняя версия облака;
  // иначе (облако ушло дальше с другого устройства) выложили бы старый календарь поверх свежего. v2.91 публиковала на каждом
  // сворачивании без проверки — iPhone со старой памятью затирал календарь, опубликованный Mac'ом.
  // v2.93: календарь в памяти отличается от последней публикации этой страницы (принята чужая версия — _lastSharedPub
  // сброшен, или сменилась дата: «через N дн», окно событий) — догнать при сворачивании (через ту же сверку с облаком)
  function _calChanged(){
    try{ if(!_teamShareNeeded||!currentUser||!_ownerOK||_switching||_noSpace) return false;
      if(window._lastSaved!==localState()) return false;
      var c=_buildSharedCal(); return !!c && JSON.stringify(c)!==_lastSharedPub;
    }catch(e){ return false; }
  }
  async function _pubPending(){
    if(!currentUser||!_ownerOK||_switching||_noSpace)return;
    var uid=currentUser.id;
    try{
      var c=await client.from('app_state').select('updated_at').eq('user_id',uid).maybeSingle();
      if(c.error||!c.data||!currentUser||currentUser.id!==uid||_switching)return;
      _rdSync();
      if(!_sameTs(c.data.updated_at,lastSync))return;
      if(localStorage.getItem('tb.dirty')==='1')return;
      await publishSharedCal();
    }catch(e){}
  }
  async function publishSharedCal(force){
    if(!currentUser||!_ownerOK||_switching||_noSpace)return;
    var uid=currentUser.id;
    if(_teamShareNeeded===null)await _refreshShareNeeded();
    if(!currentUser||currentUser.id!==uid||_switching||!_ownerOK)return;   // v2.89: пока ждали — сменился аккаунт
    if(_teamShareNeeded===null) return;   // v2.93: не узнали (сеть) — флаг догоняющей публикации не трогаем
    if(!_teamShareNeeded){ _sharePend(false); return; }
    if(window._lastSaved!==localState()){ _sharePend(true); return; }   // v2.91: память этой вкладки устарела — опубликует свежая (v2.92: по флагу)
    var cal=_buildSharedCal(); if(!cal)return;
    var key=JSON.stringify(cal);   // v2.92: дедуп без метки времени (at:Date.now() в сравнении делал его бесполезным)
    if(!force&&key===_lastSharedPub){ _sharePend(false); return; }
    try{
      var r=await client.from('shared_cal').upsert({owner_id:uid,data:JSON.stringify({evs:cal.evs,bds:cal.bds,at:Date.now()}),updated_at:new Date().toISOString()},{onConflict:'owner_id'});
      if(!r.error){ _lastSharedPub=key; _sharePend(false); } else _sharePend(true);
    }catch(e){ _sharePend(true); }
  }

  /* ---------- команда: приглашения и просмотр (v1.81) ---------- */
  window.johnLoc={
    _t:null,
    _geo:function(){ var C=window.Capacitor; return C&&C.Plugins&&C.Plugins.Geolocation; },
    ensurePerm: async function(){
      try{ var G=this._geo(); if(!G)return false;
        var p=await G.checkPermissions();
        if(p.location==='prompt'||p.location==='prompt-with-rationale')p=await G.requestPermissions();
        return p.location==='granted';
      }catch(e){ return false; }
    },
    _once: async function(){
      try{ var G=this._geo(); if(!G||!currentUser)return;
        var pos=await G.getCurrentPosition({enableHighAccuracy:true,timeout:15000});
        await client.from('locations').upsert({user_id:currentUser.id,lat:pos.coords.latitude,lng:pos.coords.longitude,acc:pos.coords.accuracy,sharing:true,updated_at:new Date().toISOString()},{onConflict:'user_id'});
        this._recHist(pos.coords);
      }catch(e){}
    },
    _watchId:null,_lastPush:0,_bgWatch:null,_hb:null,_lastCoords:null,_lastGood:null,_rej:0,_lastNet:0,_natKey:null,_liveMode:false,_liveChk:0,
    _bg:function(){ var C=window.Capacitor; return C&&C.Plugins&&C.Plugins.BackgroundGeolocation; },
    _prefs:function(){ var C=window.Capacitor; return C&&C.Plugins&&C.Plugins.Preferences; },
    _rand:function(){ try{ var a=new Uint8Array(32); (window.crypto||crypto).getRandomValues(a); return Array.prototype.map.call(a,function(b){return ('0'+b.toString(16)).slice(-2);}).join(''); }catch(e){ return 'k'+Date.now()+Math.random().toString(36).slice(2); } },
    // Долгоживущий ключ устройства для НАТИВНОЙ отправки позиции при выгрузке приложения.
    // Один ключ на пользователя (PK user_id): первое устройство создаёт, остальные читают тот же.
    _ensureKey: async function(){
      if(!currentUser)return null;
      if(this._natKey)return this._natKey;
      try{
        var r=await client.from('locator_keys').select('key').eq('user_id',currentUser.id).maybeSingle();
        if(!r || r.error) return null;   // v2.87: без сети не выдумывать ключ — натив слал бы несуществующий (loc-ingest → 401)
        var key=r.data&&r.data.key;
        if(!key){
          key=this._rand();
          var ins=await client.from('locator_keys').upsert({user_id:currentUser.id,key:key,updated_at:new Date().toISOString()},{onConflict:'user_id'}).select('key').maybeSingle();
          if(ins&&ins.error){ var r2=await client.from('locator_keys').select('key').eq('user_id',currentUser.id).maybeSingle(); key=(r2&&!r2.error&&r2.data&&r2.data.key)||null; } // гонка двух устройств
        }
        if(key) this._natKey=key; return key;
      }catch(e){ return null; }
    },
    // Зеркалим key/url/on в нативное хранилище (Capacitor Preferences → UserDefaults),
    // откуда AppDelegate читает их на пробуждении CoreLocation (даже после force-quit).
    _mirrorNative: async function(on){
      try{ var P=this._prefs(); if(!P)return;
        if(on){
          var key=await this._ensureKey(); if(!key)return;
          var url=(window.SUPABASE_CONFIG&&window.SUPABASE_CONFIG.url)||'';
          await P.set({key:'locator.key',value:String(key)});
          await P.set({key:'locator.url',value:String(url)});
          await P.set({key:'locator.on',value:'1'});
        } else { await P.set({key:'locator.on',value:'0'}); }
      }catch(e){}
    },
    // location-push токен (его выдаёт натив через startMonitoringLocationPushes, кладёт в Preferences).
    // Грузим в location_push_tokens — по нему сервер шлёт location-пуш, будящий закрытое приложение.
    _lastPushTok:null,
    _uploadPushToken: async function(){
      try{ var P=this._prefs(); if(!P||!currentUser)return;
        var r=await P.get({key:'locator.pushtoken'}); var tok=r&&r.value;
        if(!tok||this._lastPushTok===tok)return; this._lastPushTok=tok;
        // v2.85: claim_location_push_token (SECURITY DEFINER) снимает этот токен у других аккаунтов — на общем телефоне
        // location-пуш будит только того, кто вошёл последним. Нет функции на сервере / ошибка → прежняя запись своей строки.
        var cr=await client.rpc('claim_location_push_token',{p_token:tok});
        if(cr&&cr.error) await client.from('location_push_tokens').upsert({user_id:currentUser.id,token:tok,updated_at:new Date().toISOString()},{onConflict:'user_id'});
      }catch(e){}
    },
    // Владелец, пока смотрит карту, зовёт это со списком видимых — сервер ставит им «живой режим».
    reqLive: async function(targets){
      try{ if(!currentUser||!targets||!targets.length)return;
        var s=await client.auth.getSession(); var tok=s&&s.data&&s.data.session&&s.data.session.access_token; if(!tok)return;
        var url=((window.SUPABASE_CONFIG&&window.SUPABASE_CONFIG.url)||'')+'/functions/v1/live-req';
        await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+tok},body:JSON.stringify({targets:targets})});
      }catch(e){}
    },
    _pushLoc:function(lat,lng,acc){
      try{ if(!currentUser||_switching)return;
        // «Живой режим»: если за мной сейчас следят (владелец открыл карту) — пишем чаще (~2с), иначе 8с.
        // Проверяем не чаще раза в 15с; работает и в фоне (натив зовёт _pushLoc на каждый фикс).
        var _n0=Date.now();
        if(_n0-(this._liveChk||0)>15000){ this._liveChk=_n0; var _self=this;
          client.from('live_watch').select('until').eq('target_id',currentUser.id).maybeSingle().then(function(r){
            var u=r&&r.data&&r.data.until; _self._liveMode=!!(u&&new Date(u).getTime()>Date.now());
          },function(){}); }
        // РЭБ/GPS-спуфинг: отсекаем явный мусор и «телепорты», но НЕ замораживаем реально движущегося.
        if(acc!=null && acc>2000) return;                      // явный мусор (Wi-Fi/соты ~100-500м проходят)
        var now=Date.now(), lg=this._lastGood, teleport=false;
        if(lg){ var d=this._dist(lg.lat,lg.lng,lat,lng), dt=Math.max(1,(now-lg.t)/1000); if(d>150 && d/dt>35) teleport=true; } // прыжок на нереальной скорости
        if(teleport){
          this._rej=(this._rej||0)+1;
          if(this._rej>=2 && now-(this._lastNet||0)>20000){ this._lastNet=now; this._netFix(); } // сверимся с Wi-Fi/сотами
          if(this._rej<5) return;                              // держим последнюю достоверную; 5 подряд → перемещение реальное, переякориваемся
        }
        this._rej=0;
        this._lastGood={lat:lat,lng:lng,t:now};
        this._lastCoords={lat:lat,lng:lng,acc:acc};
        if(now-(this._lastPush||0)<(this._liveMode?2000:8000))return; this._lastPush=now;
        client.from('locations').upsert({user_id:currentUser.id,lat:lat,lng:lng,acc:acc,sharing:true,updated_at:new Date().toISOString()},{onConflict:'user_id'}).then(function(){});
        this._recHist({latitude:lat,longitude:lng,accuracy:acc});
      }catch(e){}
    },
    // Когда GPS глушат (фиксы подряд отвергаются) — берём грубую позицию по Wi-Fi/сотам:
    // её РЭБ не подменяет. Проходит через тот же фильтр правдоподобности (телепорт/мусор отсекутся).
    _netFix:function(){ var self=this, G=this._geo(); if(!G||!G.getCurrentPosition)return;
      try{ var p=G.getCurrentPosition({enableHighAccuracy:false,timeout:8000,maximumAge:0});
        if(p&&p.then)p.then(function(pos){ try{ if(pos&&pos.coords)self._pushLoc(pos.coords.latitude,pos.coords.longitude,pos.coords.accuracy); }catch(e){} },function(){}); }catch(e){}
    },
    // Heartbeat: пере-штампует последнюю позицию раз в ~45с, чтобы «на связи» оставалось свежим,
    // даже если охранник стоит на месте (в фоне непрерывность держит натив distanceFilter:0).
    _heartbeat:function(){
      try{ if(!currentUser||_switching||!this._lastCoords)return; var now=Date.now(); if(now-(this._lastPush||0)<40000)return; this._lastPush=now;
        var L=this._lastCoords;
        client.from('locations').upsert({user_id:currentUser.id,lat:L.lat,lng:L.lng,acc:L.acc,sharing:true,updated_at:new Date().toISOString()},{onConflict:'user_id'}).then(function(){});
      }catch(e){}
    },
    start: async function(){
      var self=this; self._lastPush=0; self._lastGood=null; self._lastCoords=null; self._lastHist=null; self._rej=0; self._lastNet=0; // сброс кэша — heartbeat не опубликует старую/чужую
      self._lastPushTok=null; // v2.85: выход удаляет строку location_push_tokens — новый start обязан залить токен заново точку
      try{localStorage.setItem('tb.locOn','1');}catch(e){} // запомнить — авто-возобновление при перезапуске
      try{ self._mirrorNative(true); }catch(e){} // ключ+url в натив — чтобы натив слал позицию, когда приложение выгружено
      try{ setTimeout(function(){ self._uploadPushToken(); },3500); }catch(e){} // location-push токен (натив регистрирует async)
      if(self._hb){clearInterval(self._hb);self._hb=null;}
      self._hb=setInterval(function(){ self._heartbeat(); },45000);
      // ФОНОВАЯ геолокация — обновляет позицию даже когда телефон заблокирован / приложение свёрнуто
      var BG=this._bg();
      if(BG&&BG.addWatcher){
        try{
          if(self._bgWatch){ try{await BG.removeWatcher({id:self._bgWatch});}catch(e){} self._bgWatch=null; }
          self._bgWatch=await BG.addWatcher({
            backgroundMessage:'Локатор включён — служба безопасности видит вас',
            backgroundTitle:'John · вы на связи',
            // distanceFilter:0 → натив шлёт фиксы непрерывно даже стоя на месте (плагин: 0 = kCLDistanceFilterNone);
            // частоту записей в БД ограничивает троттл 8с в _pushLoc.
            requestPermissions:true, stale:false, distanceFilter:0
          },function(loc,err){
            try{
              if(err){ if(err.code==='NOT_AUTHORIZED'){ try{if(window.toast)window.toast('Разрешите геолокацию «Всегда» в Настройках');}catch(_){}} return; }
              if(!loc)return;
              self._pushLoc(loc.latitude,loc.longitude,loc.accuracy);
            }catch(e){}
          });
          return true;
        }catch(e){ /* если фоновый плагин не поднялся — обычный foreground-путь ниже */ }
      }
      // fallback: обычный foreground-watch (обновляет только пока приложение открыто)
      var ok=await this.ensurePerm(); if(!ok){ if(self._hb){clearInterval(self._hb);self._hb=null;} return false; }
      var G=this._geo(); if(!G)return false;
      await this._once();
      if(self._watchId){ try{await G.clearWatch({id:self._watchId});}catch(e){} self._watchId=null; }
      if(self._t){clearInterval(self._t);self._t=null;}
      try{
        self._watchId=await G.watchPosition({enableHighAccuracy:true,timeout:30000},function(pos,err){
          try{ if(err||!pos||!currentUser)return; self._pushLoc(pos.coords.latitude,pos.coords.longitude,pos.coords.accuracy); }catch(e){}
        });
      }catch(e){ self._t=setInterval(function(){ self._once(); },30000); }
      return true;
    },
    stop: async function(){
      try{localStorage.removeItem('tb.locOn');}catch(e){} // выключили вручную — не возобновлять
      try{ this._mirrorNative(false); }catch(e){} // натив тоже перестаёт слать (locator.on=0)
      this._natKey=null;
      if(this._hb){clearInterval(this._hb);this._hb=null;}
      var BG=this._bg();
      if(this._bgWatch&&BG&&BG.removeWatcher){ try{await BG.removeWatcher({id:this._bgWatch});}catch(e){} this._bgWatch=null; }
      var G=this._geo();
      if(this._watchId&&G){ try{await G.clearWatch({id:this._watchId});}catch(e){} this._watchId=null; }
      if(this._t){clearInterval(this._t);this._t=null;}
      this._lastCoords=null;this._lastHist=null;this._lastGood=null;this._rej=0; // не оставлять кэш координат между сессиями/пользователями
      try{ if(currentUser)await client.from('locations').update({sharing:false,updated_at:new Date().toISOString()}).eq('user_id',currentUser.id); }catch(e){}
    },
    isSharing: async function(){
      try{ if(!currentUser)return false; var r=await client.from('locations').select('sharing').eq('user_id',currentUser.id); return !!(r.data&&r.data[0]&&r.data[0].sharing); }catch(e){ return false; }
    },
    others: async function(){
      try{ var r=await client.from('locations').select('*').eq('sharing',true).neq('user_id',currentUser?currentUser.id:''); return r.data||[]; }catch(e){ return []; }
    },
    allShared: async function(){
      try{ var r=await client.from('locations').select('*').eq('sharing',true); return r.data||[]; }catch(e){ return []; }
    },
    // все видимые (свои + участники по RLS), включая offline (sharing=false) — для «последнее место»
    allKnown: async function(){
      try{ var r=await client.from('locations').select('*'); return r.data||[]; }catch(e){ return []; }
    },
    // ——— История передвижений ———
    _lastHist:null,
    _dist:function(a,b,c,d){ var R=6371000,p=Math.PI/180;
      var s1=Math.sin((c-a)*p/2),s2=Math.sin((d-b)*p/2);
      var h=s1*s1+Math.cos(a*p)*Math.cos(c*p)*s2*s2;
      return 2*R*Math.asin(Math.min(1,Math.sqrt(h))); },
    _recHist:function(coords){
      try{
        if(!currentUser||!coords)return;
        var now=Date.now(),lh=this._lastHist;
        if(lh){ var far=this._dist(lh.lat,lh.lng,coords.latitude,coords.longitude)>25; var old=(now-lh.ts)>90000; if(!far&&!old)return; }
        this._lastHist={lat:coords.latitude,lng:coords.longitude,ts:now};
        client.from('location_history').insert({user_id:currentUser.id,lat:coords.latitude,lng:coords.longitude,acc:coords.accuracy}).then(function(){},function(){});
      }catch(e){}
    },
    // точки маршрута между fromISO..toISO (RLS отдаёт только видимых мне пользователей)
    history: async function(fromISO,toISO){
      try{ if(!currentUser)return [];
        var q=client.from('location_history').select('user_id,lat,lng,ts').order('ts',{ascending:true}).limit(5000);
        if(fromISO)q=q.gte('ts',fromISO);
        if(toISO)q=q.lte('ts',toISO);
        var r=await q; return r.data||[];
      }catch(e){ return []; }
    },
    myId: function(){ return currentUser?currentUser.id:null; }
  };
  // первый вход: спросить уведомления и геолокацию
  window.johnFirstRunPerms=async function(){
    try{ if(localStorage.getItem('tb.permsAsked')==='1')return; }catch(e){}
    try{ localStorage.setItem('tb.permsAsked','1'); }catch(e){}
    try{ if(window.johnPush&&johnPush.register)await johnPush.register(); }catch(e){}
    try{ if(window.johnLoc&&johnLoc.ensurePerm)await johnLoc.ensurePerm(); }catch(e){}
  };
  window.johnPush={
    register: async function(){
      try{
        var C=window.Capacitor,PN=C&&C.Plugins&&C.Plugins.PushNotifications;
        if(!PN||!currentUser)return;
        var st=await PN.checkPermissions();
        if(st.receive==='prompt'||st.receive==='prompt-with-rationale')st=await PN.requestPermissions();
        if(st.receive!=='granted')return;
        if(window.johnPush._lsn){ await PN.register(); return; }
        window.johnPush._lsn=true;
        PN.addListener('registration',function(t){
          try{ localStorage.setItem('tb.pushDbg','token '+String(t.value||'').slice(0,10)); localStorage.setItem('tb.pushTok',String(t.value||'')); }catch(e){}
          // v2.85: claim_push_token (SECURITY DEFINER) снимает этот токен у других аккаунтов: сигналы прошлого
          // пользователя телефона не звонят новому, даже если его выход не дошёл до сети. Нет функции / ошибка → прежний upsert.
          try{ if(!currentUser)return; var u=currentUser.id, tv=t.value;
            client.rpc('claim_push_token',{p_token:tv,p_platform:'ios'}).then(function(r){
              if(r&&r.error) client.from('push_tokens').upsert({user_id:u,token:tv,platform:'ios',updated_at:new Date().toISOString()},{onConflict:'user_id,token'}).then(function(){});
            });
          }catch(e){}
        });
        PN.addListener('registrationError',function(e){ try{ localStorage.setItem('tb.pushDbg','err '+JSON.stringify(e).slice(0,120)); }catch(_){} });
        PN.addListener('pushNotificationReceived',function(n){ try{ if(typeof window._secOnPush==='function')window._secOnPush(n); }catch(e){} });
        await PN.register();
      }catch(e){}
    },
    sendAlert: async function(code){
      try{
        var s=await client.auth.getSession();
        var tok=s&&s.data&&s.data.session&&s.data.session.access_token;
        if(!tok)return {ok:false};
        var r=await fetch(CFG.url+'/functions/v1/sec-alert',{method:'POST',headers:{'Content-Type':'application/json',apikey:CFG.anonKey,Authorization:'Bearer '+tok},body:JSON.stringify({code:code})});
        var j=null;try{j=await r.json();}catch(e){}
        return r.ok?(j||{ok:true}):{ok:false,error:j&&j.error};
      }catch(e){ return {ok:false}; }
    }
  };
  window.johnTeam={
    me:function(){ return currentUser?{id:currentUser.id,email:currentUser.email}:null; },
    invite:async function(email){
      if(!currentUser) return {error:'нет входа'};
      email=String(email||'').trim().toLowerCase();
      if(!email||email.indexOf('@')<1) return {error:'Введите корректный email'};
      if(email===String(currentUser.email||'').toLowerCase()) return {error:'Это ваш собственный email'};
      var r=await client.from('team_links').insert({owner_id:currentUser.id,owner_email:currentUser.email,member_email:email});
      if(r.error){ if(/duplicate|unique/i.test(r.error.message)) return {error:'Этот email уже приглашён'}; return {error:r.error.message}; }
      return {ok:true};
    },
    list:async function(){
      if(!currentUser) return {mine:[],forMe:[]};
      var mine=await client.from('team_links').select('*').eq('owner_id',currentUser.id).order('created_at');
      var forMe=await client.from('team_links').select('*').eq('member_email',String(currentUser.email||'').toLowerCase()).neq('owner_id',currentUser.id).order('created_at');
      return {mine:(mine.data||[]),forMe:(forMe.data||[])};
    },
    respond:async function(id,accept){
      if(!currentUser) return false;
      var upd=accept?{status:'accepted',member_id:currentUser.id,accepted_at:new Date().toISOString()}:{status:'declined',member_id:currentUser.id};
      var r=await client.from('team_links').update(upd).eq('id',id);
      return !r.error;
    },
    setLink:async function(id,fields){
      if(!currentUser) return false;
      var upd={};
      ['access','share','features','role_label'].forEach(function(k){ if(fields&&fields[k]!==undefined) upd[k]=fields[k]; });
      var r=await client.from('team_links').update(upd).eq('id',id).eq('owner_id',currentUser.id);
      try{ _teamShareNeeded=null; _refreshShareNeeded().then(function(){publishSharedCal(true);}); }catch(e){}
      return !r.error;
    },
    remove:async function(id){
      if(!currentUser) return false;
      var r=await client.from('team_links').delete().eq('id',id);
      try{ _teamShareNeeded=null; _refreshShareNeeded(); }catch(e){}
      return !r.error;
    },
    ownerCal:async function(ownerId){
      if(!currentUser) return null;
      try{
        var r=await client.from('shared_cal').select('data,updated_at').eq('owner_id',ownerId).maybeSingle();
        if(r.error||!r.data||!r.data.data) return null;
        var raw=(typeof r.data.data==='string')?r.data.data:JSON.stringify(r.data.data);
        return {cal:JSON.parse(raw),updated_at:r.data.updated_at};
      }catch(e){ return null; }
    },
    logAction:async function(ownerId,kind,payload){
      if(!currentUser) return false;
      try{
        var r=await client.from('team_actions').insert({owner_id:ownerId,member_id:currentUser.id,member_email:currentUser.email,kind:kind,payload:payload||{}});
        return !r.error;
      }catch(e){ return false; }
    },
    myActions:async function(ownerId){
      if(!currentUser) return [];
      try{
        var r=await client.from('team_actions').select('*').eq('member_id',currentUser.id).eq('owner_id',ownerId).order('created_at',{ascending:false}).limit(100);
        return r.data||[];
      }catch(e){ return []; }
    },
    ownerActions:async function(){
      if(!currentUser) return [];
      try{
        var r=await client.from('team_actions').select('*').eq('owner_id',currentUser.id).order('created_at',{ascending:false}).limit(50);
        return r.data||[];
      }catch(e){ return []; }
    },
    markActionsSeen:async function(){
      if(!currentUser) return;
      try{ await client.from('team_actions').update({seen:true}).eq('owner_id',currentUser.id).eq('seen',false); }catch(e){}
    },
    createUser:async function(email,password,access,roleLabel,share,features){
      if(!currentUser) return {error:'нет входа'};
      email=String(email||'').trim().toLowerCase();
      if(!email||email.indexOf('@')<1) return {error:'Введите корректный email'};
      if(!password||String(password).length<6) return {error:'Пароль минимум 6 символов'};
      if(email===String(currentUser.email||'').toLowerCase()) return {error:'Это ваш собственный email'};
      var tmp;
      try{ tmp=supabase.createClient(CFG.url,CFG.anonKey,{auth:{persistSession:false,autoRefreshToken:false,storageKey:'john.tmp'}}); }
      catch(e){ return {error:'Не удалось подготовить клиент'}; }
      var su=await tmp.auth.signUp({email:email,password:String(password)});
      if(su.error){
        if(/already registered|already been/i.test(su.error.message)) return {error:'exists'};
        return {error:errText(su.error)};
      }
      if(!su.data||!su.data.session||!su.data.user) return {error:'Аккаунт создан, но без сессии — проверьте, что подтверждение email выключено'};
      var memberId=su.data.user.id;
      var ins=await client.from('team_links').insert({owner_id:currentUser.id,owner_email:currentUser.email,member_email:email,access:access||'',role_label:roleLabel||null,share:share||'',features:features||''}).select().maybeSingle();
      if(ins.error&&/features/.test(ins.error.message)){ // колонка ещё не добавлена — создаём без ограничений функций
        ins=await client.from('team_links').insert({owner_id:currentUser.id,owner_email:currentUser.email,member_email:email,access:access||'',role_label:roleLabel||null,share:share||''}).select().maybeSingle();
      }
      if(ins.error||!ins.data){ try{await tmp.auth.signOut();}catch(e){} return {error:'Аккаунт создан, но связка не записана'+(ins.error?': '+ins.error.message:'')}; }
      var acc=await tmp.from('team_links').update({status:'accepted',member_id:memberId,accepted_at:new Date().toISOString()}).eq('id',ins.data.id);
      try{ await tmp.auth.signOut(); }catch(e){}
      try{ _teamShareNeeded=null; _refreshShareNeeded().then(function(){publishSharedCal(true);}); }catch(e){}
      if(acc.error) return {ok:true,warn:'Доступ активируется, когда коллега войдёт и подтвердит'};
      return {ok:true};
    },
    memberState:async function(uid){
      if(!currentUser) return null;
      var r=await client.from('app_state').select('data,updated_at').eq('user_id',uid).maybeSingle();
      if(r.error||!r.data||!r.data.data) return null;
      var raw=(typeof r.data.data==='string')?r.data.data:JSON.stringify(r.data.data);
      try{ return {state:JSON.parse(raw),updated_at:r.data.updated_at}; }catch(e){ return null; }
    }
  };
  async function checkTeamInvites(){
    try{
      if(!currentUser) return;
      var forMe=await client.from('team_links').select('*').eq('member_email',String(currentUser.email||'').toLowerCase()).eq('status','pending');
      var rows=(forMe.data||[]).filter(function(x){return x.owner_id!==currentUser.id;});
      if(!rows.length) return;
      var inv=rows[0];
      if(typeof uiConfirm==='function'){
        uiConfirm('Пользователь '+inv.owner_email+' приглашает вас в команду. Он получит доступ ПРОСМОТРА всех ваших данных в этом приложении (проекты, дела, встречи, люди). Принять?',
          function(){ window.johnTeam.respond(inv.id,true).then(function(ok){ if(typeof toast==='function') toast(ok?'Приглашение принято':'Не удалось принять'); }); });
      }
    }catch(e){}
  }

  /* ---------- ежедневная резервная копия (одна строка, обновляется раз в день) ---------- */
  var BK_HOUR=9, _bkBusy=false, _bkLastCheck=0;
  function _bkDueTs(){ var d=new Date(); d.setHours(BK_HOUR,0,0,0); if(Date.now()<d.getTime()) d.setDate(d.getDate()-1); return d.getTime(); }
  async function dailyBackupTick(){
    if(!currentUser||!_ownerOK||_switching||_noSpace||_bkBusy) return;
    var now=Date.now(); if(now-_bkLastCheck<15*60*1000) return; _bkLastCheck=now; // проверяем не чаще раза в 15 минут
    _bkBusy=true;
    try{
      var due=_bkDueTs();
      var st=await client.from('app_state_daily').select('updated_at').eq('user_id',currentUser.id).maybeSingle();
      if(st.error) return;
      if(st.data&&st.data.updated_at&&new Date(st.data.updated_at).getTime()>=due) return; // копия за этот день уже есть (с любого устройства)
      var payload=localState(); if(payload==null||payload.length<200) return;
      await client.from('app_state_daily').upsert(
        {user_id:currentUser.id,data:payload,updated_at:new Date().toISOString()},{onConflict:'user_id'});
    }catch(e){}
    finally{_bkBusy=false;}
  }
  window.johnDailyBackup={
    hour:BK_HOUR,
    status:async function(){ if(!currentUser)return null;
      try{var r=await client.from('app_state_daily').select('updated_at').eq('user_id',currentUser.id).maybeSingle();
        return (r.data&&r.data.updated_at)?r.data.updated_at:null;}catch(e){return null;} },
    restore:async function(){ if(!currentUser||!_ownerOK||_switching)return false;
      var uid=currentUser.id;
      try{
        var r=await client.from('app_state_daily').select('data').eq('user_id',uid).maybeSingle();
        if(!currentUser||currentUser.id!==uid||_switching||!_ownerOK) return false;   // v2.91: ответ пришёл, когда вошёл уже другой аккаунт
        if(!r.data||!r.data.data) return false;
        var raw=(typeof r.data.data==='string')?r.data.data:JSON.stringify(r.data.data);
        // v2.92: страховочная копия текущего — в СВОЙ ключ tb.restoreBackup (v2.91 писала в tb.preloginBackup и затирала
        // единственную копию данных до первого входа; tb.conflictBackup через секунду перезаписывала отправка). Её возвращает
        // кнопка «Вернуть данные из локальной копии». Не влезла — не восстанавливаем; не записались данные — ключ как был.
        var _rb0=null; try{ _rb0=localStorage.getItem('tb.restoreBackup'); }catch(e){}
        try{var cur=localStorage.getItem(STORE_KEY);if(cur&&cur.length>200&&cur!==raw)localStorage.setItem('tb.restoreBackup',JSON.stringify({at:Date.now(),data:cur}));}catch(e){return false;}
        var _dw=null; try{ _dw=localStorage.getItem('tb.dirty'); }catch(e){}
        try{ localStorage.setItem('tb.dirty','1'); localStorage.setItem(STORE_KEY,raw); }   // метка — до данных (как save())
        catch(e){ if(_dw!=='1'){ try{ localStorage.removeItem('tb.dirty'); }catch(_){} }
          try{ localStorage.removeItem('tb.restoreBackup'); if(_rb0!=null) localStorage.setItem('tb.restoreBackup',_rb0); }catch(_){}
          return false; }
        try{window._lastSaved=raw;}catch(e){}
        _lastPushed=null;
        if(typeof load==='function')load();
        if(typeof renderAll==='function')renderAll();
        push(); // восстановленное становится текущим и уезжает в облако (второе устройство подтянет)
        return true;
      }catch(e){return false;} }
  };

  function scheduleSync(){
    if(!currentUser) return;
    if(syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(function(){ syncTimer=null; push(); }, 1500);
  }

  // Перехватываем save() основного скрипта — после каждой записи планируем отправку.
  if(typeof window.save==='function'){
    var _origSave = window.save;
    window.save = function(){ var r=_origSave.apply(this, arguments); try{ if(r!==false) scheduleSync(); }catch(e){} return r; };
  }
  document.addEventListener('visibilitychange', function(){ if(document.visibilityState==='hidden') push(); });
  // v2.84, десктоп: вкладки делят localStorage. Если в другой вкладке сменился аккаунт, память ЭТОЙ страницы
  // (данные, currentUser) принадлежит другому — её save()/push() записали бы чужое. Только перезагрузка.
  window.addEventListener('storage', function(e){ try{
    if(!e || e.key!=='tb.lastUser' || !e.newValue) return;
    if(currentUser && e.newValue===currentUser.id) return;
    _ownerOK=false; _switching=true; window._johnNoSave=true;
    if(syncTimer){ clearTimeout(syncTimer); syncTimer=null; }
    location.reload();
  }catch(_){} });

  // Живая синхронизация: подтягиваем облако при возврате в приложение и раз в минуту фоном.
  var lastPullAt = 0;
  function livePull(){ if(!currentUser) return; var now=Date.now(); if(now-lastPullAt<8000) return; lastPullAt=now; pull(); }
  // Возврат в приложение: если локатор включён — пере-арм вотчер (оживляет молча умерший фон-трекер), троттл 30с.
  var _locRearmAt=0;
  function _locRearm(){ try{ if(currentUser && window.johnLoc && localStorage.getItem('tb.locOn')==='1'){ var n=Date.now(); if(n-_locRearmAt>30000){ _locRearmAt=n; johnLoc.start(); } } }catch(e){} }
  document.addEventListener('visibilitychange', function(){ if(document.visibilityState==='visible'){ livePull(); _locRearm(); } });
  window.addEventListener('focus', function(){ livePull(); _locRearm(); });
  try{ if(window.Capacitor&&Capacitor.Plugins&&Capacitor.Plugins.App){ Capacitor.Plugins.App.addListener('appStateChange',function(st){ if(st&&st.isActive){ livePull(); _locRearm(); } }); } }catch(e){}
  var _featLastCheck=0;
  setInterval(function(){ if(document.visibilityState!=='hidden'){ livePull(); try{dailyBackupTick();}catch(e){}
    if(Date.now()-_featLastCheck>5*60*1000){ _featLastCheck=Date.now(); try{applyMyFeatures();}catch(e){} try{loadHelpOwners();}catch(e){} } } }, 60000);

  /* ---------- поток авторизации ---------- */
  // v2.85: release_device_tokens (SECURITY DEFINER) снимает токены этого устройства (APNs и location-push) у ДРУГИХ аккаунтов.
  // Нужно на каждом входе: claim срабатывает, только если новый пользователь разрешил пуши / включил локатор.
  // Нет функции на сервере — ничего (RLS не даёт тронуть чужие строки).
  async function _releaseDeviceTokens(){
    if(!currentUser || _switching) return;
    try{ var pt=null; try{ pt=localStorage.getItem('tb.pushTok'); }catch(e){}
      var lt=null; var P=window.johnLoc&&johnLoc._prefs&&johnLoc._prefs();
      if(P){ try{ var r=await P.get({key:'locator.pushtoken'}); lt=r&&r.value; }catch(e){} }
      if(pt||lt) await client.rpc('release_device_tokens',{p_push:pt||null,p_loc:lt||null});
    }catch(e){}
  }
  async function onAuthed(){ _noSpace=false; _noSpaceWarned=false; _applyCachedFeatures(); hideGate(); updateAccountUI(); await pull(true); try{dailyBackupTick();}catch(e){} try{setTimeout(checkTeamInvites,1200);}catch(e){} try{_refreshShareNeeded().then(function(){publishSharedCal();});}catch(e){} try{applyMyFeatures();}catch(e){} try{loadHelpOwners();}catch(e){} try{ if(typeof window.johnMergeGiftActs==='function') setTimeout(window.johnMergeGiftActs,2500); }catch(e){} try{ setTimeout(function(){ if(window.johnFirstRunPerms)window.johnFirstRunPerms(); },1500); }catch(e){} try{ setTimeout(function(){ if(window.johnPush&&johnPush.register)johnPush.register(); },1800); }catch(e){} try{ setTimeout(_releaseDeviceTokens,1200); }catch(e){} try{ setTimeout(function(){ try{ if(localStorage.getItem('tb.locOn')==='1'&&window.johnLoc)johnLoc.start(); }catch(e){} },2200); }catch(e){} }
  async function loadHelpOwners(){
    try{
      if(!currentUser)return;
      var r=await client.from('team_links').select('owner_id,owner_email,share,status').eq('member_email',String(currentUser.email||'').toLowerCase()).eq('status','accepted');
      var rows=(r.data||[]).filter(function(x){return String(x.share||'').indexOf('calendar')>=0;});
      window.johnHelpOwners=rows.map(function(x){return {id:x.owner_id,email:x.owner_email};});
      if(typeof window.johnMountHelpNav==='function')window.johnMountHelpNav();
      // выжимка владельца — в общий календарь сотрудника
      if(rows.length&&window.johnTeam){
        var o=rows[0];
        var cal=await window.johnTeam.ownerCal(o.owner_id);
        if(cal&&cal.cal){
          window._helpCal={ownerId:o.owner_id,email:o.owner_email,evs:cal.cal.evs||[],bds:cal.cal.bds||[],at:cal.updated_at};
          try{ if(typeof renderCal==='function'&&typeof currentView!=='undefined'&&currentView==='cal')renderCal(); }catch(e){}
        }
      }else{ window._helpCal=null; }
    }catch(e){}
  }
  function _featKey(){ return 'tb.myFeat.'+String((currentUser&&currentUser.email)||'').toLowerCase(); }
  async function applyMyFeatures(){
    try{
      if(!currentUser)return;
      var key=_featKey();
      var r=await client.from('team_links').select('features,status').eq('member_email',String(currentUser.email||'').toLowerCase()).eq('status','accepted');
      var rows=(r.data||[]);
      if(!rows.length){ try{localStorage.setItem(key,'unlimited');localStorage.setItem('tb.myFeatNow','unlimited');}catch(e){} try{if(typeof window.johnResetFeatures==='function')window.johnResetFeatures();}catch(e){} return; }
      var anyUnlimited=rows.some(function(x){return !String(x.features||'').trim();});
      if(anyUnlimited){ try{localStorage.setItem(key,'unlimited');localStorage.setItem('tb.myFeatNow','unlimited');}catch(e){} try{if(typeof window.johnResetFeatures==='function')window.johnResetFeatures();}catch(e){} return; } // связка без ограничений — полное приложение
      var un={};rows.forEach(function(x){String(x.features||'').split(',').filter(Boolean).forEach(function(f){un[f]=1;});});
      var list=Object.keys(un);
      try{localStorage.setItem(key,list.join(','));localStorage.setItem('tb.myFeatNow',list.join(','));}catch(e){}
      if(list.length&&typeof window.johnApplyFeatures==='function')window.johnApplyFeatures(list.join(','));
      if(un['sec'])try{ window.johnPush.register(); }catch(e){}
      if(un['sec'])try{ if(typeof window._secStartPoll==='function')window._secStartPoll(); }catch(e){}
    }catch(e){}
  }
  function _applyCachedFeatures(){
    try{
      var mf=localStorage.getItem(_featKey());
      if(mf&&mf!=='unlimited'&&typeof window.johnApplyFeatures==='function')window.johnApplyFeatures(mf);
    }catch(e){}
  }

  function updateAccountUI(){
    var box=document.getElementById('acctBox');
    var em=document.getElementById('acctEmail');
    if(em) em.textContent = currentUser ? (currentUser.email||'') : '';
    if(box) box.style.display = currentUser ? 'flex' : 'none';
  }

  function errText(e){
    var m=(e&&e.message)||'Ошибка';
    if(/Invalid login/i.test(m)) return 'Неверный email или пароль';
    if(/already registered|already been registered/i.test(m)) return 'Этот email уже зарегистрирован';
    if(/at least 6|Password should be/i.test(m)) return 'Пароль минимум 6 символов';
    if(/valid email|Unable to validate email/i.test(m)) return 'Введите корректный email';
    if(/rate limit|too many/i.test(m)) return 'Слишком много попыток, подождите';
    if(/expired|invalid.*otp|otp.*invalid|token has expired/i.test(m)) return 'Код неверный или устарел — запросите новый';
    if(/user not found|signups not allowed/i.test(m)) return 'Аккаунт с таким email не найден';
    return m;
  }

  function creds(){
    var e=(document.getElementById('authEmail')||{}).value||'';
    var p=(document.getElementById('authPass')||{}).value||'';
    return { email:e.trim(), pass:p };
  }

  async function doLogin(){
    if(_switching){ setMsg('Подождите — загружаю данные аккаунта…'); return; }
    var c=creds(); if(!c.email||!c.pass){ setMsg('Введите email и пароль', true); return; }
    setMsg('Вход…');
    var r = await client.auth.signInWithPassword({ email:c.email, password:c.pass });
    if(r.error){ setMsg(errText(r.error), true); return; }
    currentUser = r.data.user; setMsg(''); onAuthed();
  }

  async function doReset(){
    var c=creds(); if(!c.email){ setMsg('Введите email — пришлём код для входа', true); return; }
    setMsg('Отправляю код…');
    var r = await client.auth.signInWithOtp({ email:c.email, options:{ shouldCreateUser:false } });
    if(r.error){ setMsg(errText(r.error), true); return; }
    var w=document.getElementById('authOtpWrap'); if(w) w.style.display='';
    var p2=document.getElementById('authPass2'); if(p2) p2.style.display='none';
    setMsg('Код отправлен на '+c.email+'. Введите код из письма и НОВЫЙ пароль (в поле «Пароль»), затем «Войти по коду».');
    try{ var o=document.getElementById('authOtp'); if(o) o.focus(); }catch(e){}
  }
  async function doOtpLogin(){
    if(_switching){ setMsg('Подождите — загружаю данные аккаунта…'); return; }
    var c=creds();
    var code=((document.getElementById('authOtp')||{}).value||'').trim();
    if(!c.email||!code){ setMsg('Нужны email и код из письма', true); return; }
    if(!c.pass||c.pass.length<6){ setMsg('Придумайте НОВЫЙ пароль (минимум 6 символов) и введите его в поле «Пароль»', true); return; }
    setMsg('Проверяю код…');
    var r = await client.auth.verifyOtp({ email:c.email, token:code, type:'email' });
    if(r.error){ setMsg(errText(r.error), true); return; }
    currentUser = r.data.user;
    try{
      var u = await client.auth.updateUser({ password:c.pass });
      if(u.error){ setMsg('Вошли, но пароль не сменился: '+errText(u.error), true); }
    }catch(e){}
    var w=document.getElementById('authOtpWrap'); if(w) w.style.display='none';
    setMsg(''); onAuthed();
  }

  async function doLogout(){
    _noSpace=false; _noSpaceWarned=false;
    try{ localStorage.removeItem('tb.myFeatNow'); if(window.johnResetFeatures)window.johnResetFeatures(); }catch(e){}
    try{ if(window._secStopAll)window._secStopAll(); }catch(e){}
    try{ if(window.johnLoc&&johnLoc.stop) await johnLoc.stop(); }catch(e){} // остановить фон-GPS + heartbeat, снять sharing (пока сессия жива)
    await _dropDeviceTokens();   // сигналы ушедшего аккаунта больше не звонят на этом устройстве
    try{ await push(); }catch(e){}
    // v2.85: tb.dirty НЕ стираем: если push не дошёл (нет сети), тот же человек при следующем входе дошлёт правки;
    // вход другого аккаунта всё равно идёт через _switchAccount, который сбрасывает dirty и уносит данные в копию
    await _signOutHard();
    currentUser=null; _ownerOK=false; updateAccountUI(); showGate();
  }

  // v2.84: на общем телефоне токен APNs один, а строки push_tokens/location_push_tokens — на аккаунт.
  // Без этого сигналы прошлого аккаунта продолжали звонить новому пользователю, а он не мог их погасить.
  async function _dropDeviceTokens(){
    if(!currentUser) return;
    try{ var pt=localStorage.getItem('tb.pushTok'); if(pt) await client.from('push_tokens').delete().eq('user_id',currentUser.id).eq('token',pt); }catch(e){}
    try{ var P=window.johnLoc&&johnLoc._prefs&&johnLoc._prefs();
      if(P){ var r=await P.get({key:'locator.pushtoken'}); if(r&&r.value) await client.from('location_push_tokens').delete().eq('user_id',currentUser.id).eq('token',r.value); } }catch(e){}
  }

  // v2.85: signOut() без сети возвращает ошибку и НЕ удаляет сохранённую сессию — при следующем запуске на общем телефоне
  // входил бы прошлый пользователь. Тогда стираем ключи сессии сами (signOut({scope:'local'}) тоже ходит в сеть).
  async function _signOutHard(){
    var r=null; try{ r=await client.auth.signOut(); }catch(e){ r={error:e}; }
    if(r && r.error){ try{ if(client.auth.stopAutoRefresh) client.auth.stopAutoRefresh(); }catch(e){}   // иначе фоновое обновление токена записало бы сессию обратно
      try{ localStorage.removeItem('john.auth'); localStorage.removeItem('john.auth-code-verifier'); localStorage.removeItem('john.auth-user'); }catch(e){} }
  }

  async function doDelete(){
    if(!currentUser) return;
    if(!window.confirm('Удалить аккаунт и все облачные данные без возможности восстановления?')) return;
    // как при выходе: остановить локатор, пока сессия жива (иначе фон-GPS продолжал бы писать позицию)
    var _locWas=false; try{ _locWas=localStorage.getItem('tb.locOn')==='1'; }catch(e){}
    try{ if(window.johnLoc&&johnLoc.stop) await johnLoc.stop(); }catch(e){}
    // v2.85: «Аккаунт удалён» — только если сервер подтвердил оба удаления (без сети раньше врали и разлогинивали)
    var _delFail=function(){ var m='Не удалось удалить аккаунт — нет связи с сервером. Повторите позже.'; try{ if(typeof toast==='function') toast(m); }catch(e){} setMsg(m,true);
      if(_locWas){ try{ if(window.johnLoc&&johnLoc.start) johnLoc.start(); }catch(e){} } };   // аккаунт остался — вернуть локатор, как был
    try{ var d=await client.from('app_state').delete().eq('user_id', currentUser.id); if(d&&d.error){ _delFail(); return; } }catch(e){ _delFail(); return; }
    // строка app_state уже удалена, аккаунт — ещё нет: при неудаче вернуть строку из локальных данных (иначе первая же
    // отправка пустого набора с другого устройства стала бы «облаком»); dirty — livePull повторит, если сети нет сейчас
    var _rowBack=function(){ _lastPushed=null; try{ localStorage.setItem('tb.dirty','1'); }catch(e){} try{ push(); }catch(e){} };
    try{ var r=await client.rpc('delete_current_user'); if(r&&r.error){ console.warn('[auth] delete', r.error.message); _delFail(); _rowBack(); return; } }catch(e){ _delFail(); _rowBack(); return; }
    try{ localStorage.removeItem('tb.myFeatNow'); if(window.johnResetFeatures)window.johnResetFeatures(); }catch(e){}
    try{ if(window._secStopAll)window._secStopAll(); }catch(e){}
    await _signOutHard();
    currentUser=null; _ownerOK=false; updateAccountUI(); showGate();
    setMsg('Аккаунт удалён.');
  }

  async function refreshSession(){
    try{
      var s = await client.auth.getSession();
      var sess = s && s.data && s.data.session;
      if(sess && sess.user){ currentUser=sess.user; onAuthed(); }
      else{ currentUser=null; showGate(); }
    }catch(e){ showGate(); }
  }

  function on(id, fn){ var el=document.getElementById(id); if(el) el.addEventListener('click', function(ev){ ev.preventDefault(); fn(); }); }

  function wire(){
    on('authLoginBtn', doLogin);
    on('authResetBtn', doReset);
    on('authOtpBtn', doOtpLogin);
    on('acctLogoutBtn', doLogout);
    on('acctDeleteBtn', doDelete);
    var pass=document.getElementById('authPass');
    if(pass) pass.addEventListener('keydown', function(e){ if(e.key==='Enter') doLogin(); });
  }

  // наружу — для кнопок в настройках, если понадобится
  window.johnAuth = { logout:doLogout, del:doDelete, reset:doReset, user:function(){ return currentUser; }, get client(){ return client; } };

  // v2.90, десктоп: пока грузились leaflet/maplibre/supabase.js (до этого скрипта), другая вкладка могла переписать
  // хранилище (смена аккаунта, своя правка) — память этой страницы тогда устарела. Перечитываем один раз сейчас:
  // редакторов ещё нет. Позже устаревшую память ловит save() в index.html (не пишет, перезагружает страницу).
  try{ if(typeof load==='function' && window._lastSaved!==localState()){ load(); if(typeof renderAll==='function') renderAll(); } }catch(e){}
  function start(){ wire(); refreshSession(); }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
