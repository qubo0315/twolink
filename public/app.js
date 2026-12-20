/* ===== TwoLink 前端 ===== */
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);

  const state = {
    ws: null,
    self: null,
    peer: null,
    ice: [],
    maxFileMB: 50,
    key: null,
    e2ee: false,
    name: '',
    code: '',
    closing: false,
    retry: 0,
    lastDay: '',
    pc: null,
    localStream: null,
    remoteOffer: null,
    pendingIce: [],
    callKind: null,
    incoming: null,
    callStartAt: 0,
    timer: null,
    typingTimer: null,
    remoteTypingTimer: null,
    unread: 0,
    audioCtx: null
  };

  /* ---------------- 基础工具 ---------------- */
  function bufToB64(buf) {
    const bytes = new Uint8Array(buf);
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return btoa(s);
  }
  function b64ToBuf(str) {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
  }

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }
  function fmtTime(ts) {
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function fmtDay(ts) {
    const d = new Date(ts);
    const now = new Date();
    const same = d.toDateString() === now.toDateString();
    if (same) return '今天';
    const y = new Date(now.getTime() - 86400000);
    if (d.toDateString() === y.toDateString()) return '昨天';
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }

  function beep(freq = 880, dur = 0.12) {
    try {
      if (!state.audioCtx) state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const ctx = state.audioCtx;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.001, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur);
      o.connect(g).connect(ctx.destination);
      o.start();
      o.stop(ctx.currentTime + dur + 0.02);
    } catch (e) {}
  }

  /* ---------------- 端到端加密 ---------------- */
  const SALT = new TextEncoder().encode('twolink::v1::room-salt');
  const subtle = window.crypto && window.crypto.subtle;

  async function deriveKey(pass) {
    const base = await subtle.importKey(
      'raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']
    );
    return subtle.deriveKey(
      { name: 'PBKDF2', salt: SALT, iterations: 200000, hash: 'SHA-256' },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encryptText(text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, state.key, new TextEncoder().encode(text));
    return 'v1.' + bufToB64(iv) + '.' + bufToB64(ct);
  }

  async function decryptText(payload) {
    const parts = String(payload).split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('格式错误');
    const iv = b64ToBuf(parts[1]);
    const ct = b64ToBuf(parts[2]);
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv }, state.key, ct);
    return new TextDecoder().decode(pt);
  }

  async function encryptBytes(buf) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, state.key, buf);
    return { blob: new Blob([ct]), iv: bufToB64(iv) };
  }

  async function decryptBytes(buf, ivB64) {
    return subtle.decrypt({ name: 'AES-GCM', iv: b64ToBuf(ivB64) }, state.key, buf);
  }

  /* ---------------- WebSocket ---------------- */
  function wsSend(obj) {
    if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify(obj));
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try {
      ws = new WebSocket(proto + '//' + location.host);
    } catch (e) {
      setStatus('无法连接服务器', false);
      return;
    }
    state.ws = ws;

    ws.onopen = () => {
      state.retry = 0;
      wsSend({ t: 'hello', name: state.name, code: state.code, enc: state.e2ee });
    };

    ws.onmessage = (ev) => {
      let d;
      try { d = JSON.parse(ev.data); } catch (e) { return; }
      onServer(d);
    };

    ws.onclose = () => {
      if (state.closing) return;
      state.peer = null;
      updatePeerUI();
      setStatus('连接断开，正在重连…', false);
      state.retry = Math.min(state.retry + 1, 8);
      setTimeout(connect, 700 * state.retry);
    };
    ws.onerror = () => {};
  }

  function onServer(d) {
    switch (d.t) {
      case 'error':
        if (d.code === 'bad-code' || d.code === 'full') {
          state.closing = true;
          $('#login').classList.remove('hidden');
          $('#app').classList.add('hidden');
          $('#loginErr').textContent = d.msg || '无法进入';
          $('#btnEnter').disabled = false;
          toast(d.msg || '无法进入');
        } else {
          toast(d.msg || '出错了');
        }
        break;

      case 'welcome':
        state.self = d.self;
        state.maxFileMB = d.maxFileMB || state.maxFileMB;
        $('#login').classList.add('hidden');
        $('#app').classList.remove('hidden');
        state.peer = d.peer || null;
        updatePeerUI();
        renderHistory(d.history || []);
        break;

      case 'presence': {
        const others = (d.peers || []).filter((p) => p.id !== (state.self && state.self.id));
        const was = state.peer;
        state.peer = others[0] || null;
        updatePeerUI();
        if (state.peer && !was) addSys(`${state.peer.name} 进入了房间`);
        if (!state.peer && was) {
          addSys(`${was.name} 离开了房间`);
          if (state.pc) cleanupCall();
        }
        break;
      }

      case 'msg':
        appendMessage(d.msg);
        if (!d.msg.from || d.msg.from !== (state.self && state.self.id)) {
          onPeerMessageActivity(d.msg);
        }
        break;

      case 'typing':
        showPeerTyping(!!d.on);
        break;

      /* ---- 通话 ---- */
      case 'call-invite':
        onIncoming(d);
        break;
      case 'call-accept':
        $('#callHint').textContent = '已接通';
        setTimeout(() => { if ($('#callHint')) $('#callHint').textContent = ''; }, 1500);
        break;
      case 'call-reject':
        toast('对方拒绝了通话');
        cleanupCall();
        break;
      case 'hangup':
        if (state.pc) { toast('通话已结束'); cleanupCall(); }
        if (state.incoming) { closeIncoming(); toast('对方取消了呼叫'); }
        break;
      case 'rtc':
        onRtc(d.data || {});
        break;
      default:
        break;
    }
  }

  /* ---------------- 界面状态 ---------------- */
  function setStatus(text, online) {
    const el = $('#peerStatus');
    el.querySelector('span').textContent = text;
    el.classList.toggle('online', !!online);
  }

  function updatePeerUI() {
    const p = state.peer;
    if (p) {
      $('#peerAvatar').textContent = p.name.slice(0, 1).toUpperCase();
      $('#peerName').textContent = p.name;
      setStatus('在线', true);
      $('#btnVoice').disabled = false;
      $('#btnVideo').disabled = false;
    } else {
      $('#peerAvatar').textContent = '?';
      $('#peerName').textContent = '等待对方…';
      setStatus('对方不在房间', false);
      $('#btnVoice').disabled = true;
      $('#btnVideo').disabled = true;
    }
  }

  function scrollBottom() {
    const m = $('#msgs');
    m.scrollTop = m.scrollHeight;
  }

  function maybeDay(ts) {
    const day = fmtDay(ts);
    if (day !== state.lastDay) {
      state.lastDay = day;
      const d = document.createElement('div');
      d.className = 'day';
      d.textContent = day;
      $('#msgs').appendChild(d);
    }
  }

  function addSys(text) {
    const d = document.createElement('div');
    d.className = 'sys';
    d.textContent = text;
    $('#msgs').appendChild(d);
    scrollBottom();
  }

  async function renderHistory(list) {
    $('#msgs').innerHTML = '';
    state.lastDay = '';
    for (const m of list) await appendMessage(m, true);
    scrollBottom();
  }

  /* ---------------- 消息渲染 ---------------- */
  async function appendMessage(msg, silent) {
    const mine = state.self && msg.from === state.self.id;
    maybeDay(msg.ts);

    const row = document.createElement('div');
    row.className = 'row' + (mine ? ' me' : '');

    if (!mine) {
      const who = document.createElement('div');
      who.className = 'who';
      who.textContent = msg.name || '对方';
      row.appendChild(who);
    }

    if (msg.kind === 'file') {
      row.appendChild(await buildFileBubble(msg, mine));
    } else {
      const b = document.createElement('div');
      b.className = 'bubble';
      if (msg.enc) {
        b.classList.add('muted');
        if (!state.key) {
          b.textContent = '🔒 这是加密消息，请用暗号重新进入后查看';
        } else {
          try {
            b.textContent = await decryptText(msg.enc);
            b.classList.remove('muted');
          } catch (e) {
            b.textContent = '🔒 无法解密（双方暗号不一致）';
          }
        }
      } else {
        b.textContent = msg.text || '';
      }
      row.appendChild(b);
    }

    const time = document.createElement('div');
    time.className = 'time';
    time.textContent = fmtTime(msg.ts);
    row.appendChild(time);

    $('#msgs').appendChild(row);
    if (!silent) scrollBottom();
  }

  async function buildFileBubble(msg, mine) {
    const f = msg.file || {};
    const wrap = document.createElement('div');
    const isImg = /^image\//.test(f.mime || '') && (f.size || 0) < 12 * 1024 * 1024;

    if (isImg) {
      const a = document.createElement('a');
      a.className = 'imgBubble';
      a.href = 'javascript:void(0)';
      const img = document.createElement('img');
      img.alt = f.name || '图片';
      img.style.minHeight = '80px';
      img.style.background = 'rgba(255,255,255,.05)';
      a.appendChild(img);
      a.addEventListener('click', () => downloadFile(f));
      wrap.appendChild(a);
      loadPreview(f).then((url) => { if (url) img.src = url; }).catch(() => {});
      return wrap;
    }

    const box = document.createElement('a');
    box.className = 'fileBox';
    box.href = 'javascript:void(0)';
    const ico = document.createElement('div');
    ico.className = 'fileIco';
    ico.textContent = f.enc ? '🔒' : '📎';
    const info = document.createElement('div');
    info.className = 'fileInfo';
    const n = document.createElement('div');
    n.className = 'fileName';
    n.textContent = f.name || '文件';
    const s = document.createElement('div');
    s.className = 'fileSize';
    s.textContent = fmtSize(f.size || 0) + (f.enc ? ' · 已加密' : '');
    info.appendChild(n);
    info.appendChild(s);
    box.appendChild(ico);
    box.appendChild(info);
    box.addEventListener('click', () => downloadFile(f));
    wrap.appendChild(box);
    return wrap;
  }

  async function loadPreview(f) {
    const res = await fetch(f.url);
    if (!res.ok) throw new Error('文件已失效');
    let buf = await res.arrayBuffer();
    if (f.enc) {
      if (!state.key) throw new Error('需要暗号');
      buf = await decryptBytes(buf, f.iv);
    }
    return URL.createObjectURL(new Blob([buf], { type: f.mime || 'image/jpeg' }));
  }

  async function downloadFile(f) {
    try {
      const res = await fetch(f.url);
      if (!res.ok) return toast('文件已失效');
      let buf = await res.arrayBuffer();
      if (f.enc) {
        if (!state.key) return toast('需要端到端暗号才能解密');
        buf = await decryptBytes(buf, f.iv);
      }
      const blob = new Blob([buf], { type: f.mime || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = f.name || 'file';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 8000);
    } catch (e) {
      toast('下载失败：' + (e.message || '未知错误'));
    }
  }

  /* ---------------- 新消息提醒 ---------------- */
  function onPeerMessageActivity(msg) {
    showPeerTyping(false);
    if (!document.hidden) {
      beep(660, 0.08);
      return;
    }
    state.unread++;
    document.title = `(${state.unread}) 新消息 · TwoLink`;
    beep(760, 0.1);
    if ('Notification' in window && Notification.permission === 'granted') {
      let body = msg.kind === 'file' ? '📎 发来一个文件' : '发来一条消息';
      if (msg.kind !== 'file' && !msg.enc) body = msg.text || body;
      try {
        new Notification((msg.name || '对方') + '：' + body.slice(0, 40), {
          icon: '/icon-192.png', tag: 'twolink', silent: true
        });
      } catch (e) {}
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      state.unread = 0;
      document.title = 'TwoLink · 双人聊';
    }
  });

  function showPeerTyping(on) {
    const el = $('#typingTip');
    if (on) {
      el.classList.remove('hidden');
      clearTimeout(state.remoteTypingTimer);
      state.remoteTypingTimer = setTimeout(() => el.classList.add('hidden'), 3000);
    } else {
      el.classList.add('hidden');
    }
  }

  /* ---------------- 发送 ---------------- */
  async function sendText() {
    const input = $('#input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    autoGrow();
    wsSend({ t: 'typing', on: false });

    // 不做本地回显：服务器会把消息回推给双方，统一由服务端下发保证顺序一致
    if (state.e2ee && state.key) {
      const enc = await encryptText(text);
      wsSend({ t: 'msg', enc });
    } else {
      wsSend({ t: 'msg', text });
    }
  }

  function uploadBlob(blob, name, type, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', '/api/upload');
      xhr.setRequestHeader('x-file-name', encodeURIComponent(name));
      xhr.setRequestHeader('x-file-type', type || 'application/octet-stream');
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded / e.total);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try { resolve(JSON.parse(xhr.responseText)); }
          catch (e) { reject(new Error('服务器返回异常')); }
        } else {
          let m = '上传失败';
          try { m = JSON.parse(xhr.responseText).error || m; } catch (e) {}
          reject(new Error(m));
        }
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.send(blob);
    });
  }

  async function sendFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    if (!state.peer) toast('对方不在线，文件会先存到服务器');

    for (const f of list) {
      if (f.size > state.maxFileMB * 1024 * 1024) {
        toast(`「${f.name}」超过 ${state.maxFileMB}MB 上限`);
        continue;
      }
      const bar = $('#upBar');
      bar.classList.remove('hidden');
      $('#upText').textContent = `上传 ${f.name} 0%`;
      try {
        let blob = f;
        let iv = null;
        if (state.e2ee && state.key) {
          const buf = await f.arrayBuffer();
          const r = await encryptBytes(buf);
          blob = r.blob;
          iv = r.iv;
        }
        const info = await uploadBlob(blob, f.name, f.type, (p) => {
          const pct = Math.round(p * 100);
          $('#upFill').style.width = pct + '%';
          $('#upText').textContent = `上传 ${f.name} ${pct}%`;
        });
        wsSend({ t: 'file', fileId: info.id, enc: !!iv, iv });
      } catch (e) {
        toast(`「${f.name}」发送失败：${e.message}`);
      } finally {
        $('#upFill').style.width = '0%';
        bar.classList.add('hidden');
      }
    }
  }

  function autoGrow() {
    const t = $('#input');
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight, 120) + 'px';
  }

  /* ---------------- 通话 ---------------- */
  async function getUserMedia(kind) {
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: kind === 'video' ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' } : false
    });
  }

  function createPC() {
    const pc = new RTCPeerConnection({ iceServers: state.ice });
    pc.onicecandidate = (e) => {
      if (e.candidate) wsSend({ t: 'rtc', data: { type: 'ice', candidate: e.candidate } });
    };
    pc.ontrack = (e) => {
      const v = $('#remoteVideo');
      v.srcObject = e.streams[0];
      v.play().catch(() => {});
      $('#callHint').textContent = '';
    };
    pc.onconnectionstatechange = () => {
      if (['failed', 'disconnected'].includes(pc.connectionState)) {
        $('#callHint').textContent = '连接不稳定，正在尝试恢复…';
      }
      if (pc.connectionState === 'connected') {
        clearTimeout(state.ringTimer);
        $('#callHint').textContent = '';
      }
    };
    return pc;
  }

  function showCallUI(kind) {
    const c = $('#call');
    c.classList.remove('hidden');
    c.classList.toggle('audio', kind !== 'video');
    $('#callPeerName').textContent = state.peer ? state.peer.name : '对方';
    state.callStartAt = Date.now();
    $('#callTimer').textContent = '00:00';
    clearInterval(state.timer);
    state.timer = setInterval(() => {
      const s = Math.floor((Date.now() - state.callStartAt) / 1000);
      $('#callTimer').textContent =
        String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    }, 1000);
  }

  async function startCall(kind) {
    if (!state.peer) return toast('对方不在房间');
    if (state.pc) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return toast('当前地址不支持音视频，请用 https 或 localhost 打开');
    }
    try {
      state.localStream = await getUserMedia(kind);
    } catch (e) {
      const map = {
        NotAllowedError: '你拒绝了摄像头/麦克风权限',
        NotFoundError: '没找到摄像头或麦克风',
        NotReadableError: '设备被其他程序占用'
      };
      return toast('无法开始通话：' + (map[e.name] || e.message));
    }
    state.callKind = kind;
    $('#localVideo').srcObject = state.localStream;
    showCallUI(kind);
    $('#callHint').textContent = '正在呼叫…';

    const pc = createPC();
    state.pc = pc;
    state.localStream.getTracks().forEach((t) => pc.addTrack(t, state.localStream));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    wsSend({ t: 'call-invite', kind });
    wsSend({ t: 'rtc', data: { type: 'offer', sdp: pc.localDescription } });

    clearTimeout(state.ringTimer);
    state.ringTimer = setTimeout(() => {
      if (!state.pc || state.pc.connectionState !== 'connected') {
        toast('对方没有接听');
        wsSend({ t: 'hangup' });
        cleanupCall();
      }
    }, 45000);
  }

  function onIncoming(d) {
    if (state.pc) {
      wsSend({ t: 'call-reject' });
      return;
    }
    state.incoming = d;
    $('#inTitle').textContent = (d.name || '对方') + ' 邀请你通话';
    $('#inKind').textContent = d.kind === 'video' ? '视频通话' : '语音通话';
    $('#inAvatar').textContent = (d.name || '?').slice(0, 1).toUpperCase();
    $('#incoming').classList.remove('hidden');
    ringtone(true);
  }

  function closeIncoming() {
    state.incoming = null;
    $('#incoming').classList.add('hidden');
    ringtone(false);
  }

  let ringTimer = null;
  function ringtone(on) {
    if (ringTimer) { clearInterval(ringTimer); ringTimer = null; }
    if (!on) return;
    beep(920, 0.16);
    ringTimer = setInterval(() => beep(920, 0.16), 1600);
  }

  async function acceptCall() {
    const d = state.incoming;
    if (!d) return;
    closeIncoming();
    try {
      state.localStream = await getUserMedia(d.kind);
    } catch (e) {
      wsSend({ t: 'call-reject' });
      return toast('无法接听：摄像头/麦克风不可用');
    }
    state.callKind = d.kind;
    $('#localVideo').srcObject = state.localStream;
    showCallUI(d.kind);
    $('#callHint').textContent = '正在接通…';

    const pc = createPC();
    state.pc = pc;
    state.localStream.getTracks().forEach((t) => pc.addTrack(t, state.localStream));
    wsSend({ t: 'call-accept' });

    if (state.remoteOffer) {
      await applyOffer(state.remoteOffer);
      state.remoteOffer = null;
    }
  }

  async function applyOffer(sdp) {
    const pc = state.pc;
    if (!pc) { state.remoteOffer = sdp; return; }
    try {
      await pc.setRemoteDescription(sdp);
      await flushIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      wsSend({ t: 'rtc', data: { type: 'answer', sdp: pc.localDescription } });
    } catch (e) {
      toast('建立连接失败：' + e.message);
    }
  }

  async function flushIce() {
    if (!state.pc) return;
    while (state.pendingIce.length) {
      const c = state.pendingIce.shift();
      try { await state.pc.addIceCandidate(c); } catch (e) {}
    }
  }

  function onRtc(data) {
    if (data.type === 'offer') {
      if (state.pc) applyOffer(data.sdp);
      else state.remoteOffer = data.sdp;
    } else if (data.type === 'answer') {
      if (state.pc) {
        state.pc.setRemoteDescription(data.sdp).then(flushIce).catch(() => {});
      }
    } else if (data.type === 'ice') {
      if (state.pc) state.pc.addIceCandidate(data.candidate).catch(() => {});
      else state.pendingIce.push(data.candidate);
    }
  }

  function cleanupCall() {
    clearInterval(state.timer);
    clearTimeout(state.ringTimer);
    state.timer = null;
    if (state.pc) {
      try { state.pc.close(); } catch (e) {}
      state.pc = null;
    }
    if (state.localStream) {
      state.localStream.getTracks().forEach((t) => t.stop());
      state.localStream = null;
    }
    $('#remoteVideo').srcObject = null;
    $('#localVideo').srcObject = null;
    $('#call').classList.add('hidden');
    $('#callHint').textContent = '';
    $('#btnMute').classList.remove('off');
    $('#btnCam').classList.remove('off');
    state.remoteOffer = null;
    state.pendingIce = [];
    state.callKind = null;
  }

  /* ---------------- 事件绑定 ---------------- */
  function enter() {
    const name = ($('#inName').value || '').trim() || '访客';
    const code = ($('#inCode').value || '').trim();
    const pass = ($('#inPass').value || '').trim();

    if (!code) { $('#loginErr').textContent = '请填写房间密码'; return; }

    $('#loginErr').textContent = '';
    $('#btnEnter').disabled = true;

    state.name = name;
    state.code = code;

    localStorage.setItem('twolink.name', name);
    localStorage.setItem('twolink.code', code);

    const startIt = async () => {
      if (pass) {
        if (!subtle) {
          toast('当前是 http 地址，浏览器禁用了加密能力，请用 https 或 localhost');
          $('#btnEnter').disabled = false;
          return;
        }
        state.key = await deriveKey(pass);
        state.e2ee = true;
      }
      if ('Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission().catch(() => {});
      }
      state.closing = false;
      connect();
    };
    startIt().catch((e) => {
      $('#loginErr').textContent = '加密密钥生成失败：' + e.message;
      $('#btnEnter').disabled = false;
    });
  }

  function bind() {
    $('#btnEnter').addEventListener('click', enter);
    ['inCode', 'inPass'].forEach((id) => {
      $('#' + id).addEventListener('keydown', (e) => { if (e.key === 'Enter') enter(); });
    });

    $('#btnSend').addEventListener('click', sendText);
    $('#input').addEventListener('input', () => {
      autoGrow();
      wsSend({ t: 'typing', on: true });
      clearTimeout(state.typingTimer);
      state.typingTimer = setTimeout(() => wsSend({ t: 'typing', on: false }), 1500);
    });
    $('#input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendText();
      }
    });

    $('#btnAttach').addEventListener('click', () => $('#fileInput').click());
    $('#fileInput').addEventListener('change', (e) => {
      sendFiles(e.target.files);
      e.target.value = '';
    });

    $('#btnVoice').addEventListener('click', () => startCall('audio'));
    $('#btnVideo').addEventListener('click', () => startCall('video'));
    $('#btnHangup').addEventListener('click', () => {
      wsSend({ t: 'hangup' });
      cleanupCall();
    });
    $('#btnMute').addEventListener('click', (e) => {
      if (!state.localStream) return;
      const t = state.localStream.getAudioTracks()[0];
      if (!t) return;
      t.enabled = !t.enabled;
      e.currentTarget.classList.toggle('off', !t.enabled);
    });
    $('#btnCam').addEventListener('click', (e) => {
      if (!state.localStream) return;
      const t = state.localStream.getVideoTracks()[0];
      if (!t) { toast('这是语音通话，没有摄像头'); return; }
      t.enabled = !t.enabled;
      e.currentTarget.classList.toggle('off', !t.enabled);
    });

    $('#btnAccept').addEventListener('click', acceptCall);
    $('#btnReject').addEventListener('click', () => {
      wsSend({ t: 'call-reject' });
      closeIncoming();
    });

    window.addEventListener('beforeunload', () => { state.closing = true; });

    // 拖拽发文件（桌面端）
    ['dragover', 'drop'].forEach((ev) => {
      document.addEventListener(ev, (e) => {
        e.preventDefault();
        if (ev === 'drop' && e.dataTransfer && e.dataTransfer.files.length) {
          sendFiles(e.dataTransfer.files);
        }
      });
    });
  }

  async function boot() {
    bind();
    try {
      const res = await fetch('/api/config');
      const cfg = await res.json();
      state.ice = cfg.iceServers || [];
      state.maxFileMB = cfg.maxFileMB || 50;
    } catch (e) {
      state.ice = [{ urls: 'stun:stun.l.google.com:19302' }];
    }

    $('#inName').value = localStorage.getItem('twolink.name') || '';
    $('#inCode').value = localStorage.getItem('twolink.code') || '';

    if (!window.isSecureContext) {
      const tip = document.createElement('p');
      tip.className = 'footTip';
      tip.style.color = '#ffb35c';
      tip.textContent = '当前是 http 局域网地址：音视频和加密会被浏览器禁用，请改用 https 链接打开';
      document.querySelector('.loginCard').appendChild(tip);
    }

    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  boot();
})();
