const $ = id => document.getElementById(id);
const sessions = new Map();
let selectedId = null;
let selecting = null;
let dragStart = null;
let dragCurrent = null;
let workerPromise = null;
let ocrBusy = false;
let toastTimer;
const SEGMENT_MS = 5 * 60 * 1000;
const REGION_LABELS = { online: '在线人数', likes: '点赞', views: '累计观看', chat: '弹幕' };
const REGION_COLORS = { online: '#f9d152', likes: '#8bdc9c', views: '#8cb9ed', chat: '#e2a0dc' };

function selected() { return sessions.get(selectedId) || null; }
function isLive(s) { return s && !s.stopping && s.status === 'recording'; }
function formatTime(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor(sec / 60) % 60).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}
function elapsed(s) { return (s.endedAt || Date.now()) - s.startedAt; }
function at(s) {
  const time = Date.now();
  return { timestamp: new Date(time).toISOString(), elapsedMs: time - s.startedAt };
}
function chronological(events) { return events.slice().sort((a,b) => a.elapsedMs - b.elapsedMs); }
function notify(message, error = false) {
  const node = $('toast'); node.textContent = message;
  node.classList.toggle('error', error); node.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => node.classList.remove('show'), 5000);
}
function safeName(text) { return (text || '直播间').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').trim().slice(0, 40) || '直播间'; }
function baseName(s) { return `${s.platform}_${safeName(s.name)}_${new Date(s.startedAt).toISOString().replace(/[:.]/g, '-')}`; }
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
function csvCell(value) {
  let text = String(value ?? '');
  if (/^[=+\-@]/.test(text)) text = "'" + text;
  return `"${text.replaceAll('"', '""')}"`;
}
function toCsv(rows) { return '\uFEFF' + rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n'; }
function exportJson(s) {
  const data = {
    version: 1, platform: s.platform, name: s.name,
    startedAt: new Date(s.startedAt).toISOString(),
    endedAt: s.endedAt ? new Date(s.endedAt).toISOString() : null,
    videoParts: s.videoParts, metrics: chronological(s.samples), danmaku: chronological(s.chat), markers: chronological(s.markers),
    regions: s.regions
  };
  downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `${baseName(s)}_时间轴.json`);
}
function exportCsv(s) {
  const metrics = [['时间', '录制时间', '来源', '在线人数', '点赞', '累计观看', '待核对'],
    ...chronological(s.samples).map(e => [e.timestamp, formatTime(e.elapsedMs), e.source, e.values.online || '', e.values.likes || '', e.values.views || '', Object.entries(e.review || {}).map(([key,value]) => REGION_LABELS[key] + ' ' + (value || '未读出')).join('、')])];
  const chat = [['时间', '录制时间', '来源', '用户', '弹幕'],
    ...chronological(s.chat).map(e => [e.timestamp, formatTime(e.elapsedMs), e.source, e.user || '', e.text])];
  downloadBlob(new Blob([toCsv(metrics)], { type: 'text/csv;charset=utf-8' }), `${baseName(s)}_数据.csv`);
  downloadBlob(new Blob([toCsv(chat)], { type: 'text/csv;charset=utf-8' }), `${baseName(s)}_弹幕.csv`);
}

function makeRecorder(s) {
  const withAudio = s.stream.getAudioTracks().length > 0;
  const candidates = withAudio
    ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  const mimeType = candidates.find(type => MediaRecorder.isTypeSupported(type));
  if (!mimeType) throw new Error('此浏览器不支持 WebM 录制，请使用最新版桌面 Chrome');
  const recorder = new MediaRecorder(s.stream, { mimeType, videoBitsPerSecond: 3_000_000 });
  const chunks = [];
  const part = ++s.part;
  const filename = `${baseName(s)}_视频_${String(part).padStart(2, '0')}.webm`;
  s.recorder = recorder;
  s.segmentDone = new Promise(resolve => {
    recorder.ondataavailable = event => {
      if (!event.data?.size) return;
      const index = chunks.length;
      chunks.push(event.data);
      const info = { part, name: filename, until: elapsed(s), count: index + 1 };
      queueWrite(s, async () => {
        await recordingStore.chunk(s.id, part, index, event.data, info);
        if (s.parts.at(-1)?.part === part) s.parts[s.parts.length - 1] = info;
        else s.parts.push(info);
        s.savedUntil = info.until;
      });
    };
    recorder.onerror = event => {
      s.recordError = event.error?.message || '视频录制失败';
      if (isLive(s)) void stopRecording(s);
    };
    recorder.onstop = () => {
      if (chunks.length) {
        downloadBlob(new Blob(chunks, { type: mimeType }), filename);
        s.videoParts.push(filename);
        notify(`视频分段 ${part} 已开始下载`);
      }
      resolve();
    };
  });
  recorder.start(2000);
  s.segmentTimer = setTimeout(async () => {
    if (s.stopping || recorder.state === 'inactive') return;
    recorder.stop();
    try {
      await s.segmentDone;
      if (!s.stopping && s.stream.active) makeRecorder(s);
    } catch (error) { notify(error.message || '视频分段保存失败', true); }
  }, SEGMENT_MS);
}

async function startRecording() {
  if (!navigator.mediaDevices?.getDisplayMedia || !window.MediaRecorder) {
    notify('此浏览器不支持网页录屏，请在桌面版 Chrome 中打开', true); return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'browser' }, audio: true,
      preferCurrentTab: false, selfBrowserSurface: 'exclude', surfaceSwitching: 'include'
    });
  } catch (error) {
    if (error.name !== 'NotAllowedError') notify(`无法分享画面：${error.message}`, true);
    return;
  }
  const id = crypto.randomUUID();
  const s = {
    id, platform: $('platformInput').value, name: $('roomInput').value.trim() || '未命名直播间',
    startedAt: Date.now(), endedAt: null, status: 'recording', stopping: false,
    stream, recorder: null, segmentDone: null, segmentTimer: null, part: 0,
    writes: Promise.resolve(), eventIndex: 0, parts: [], savedUntil: 0, pending: {},
    videoParts: [], metrics: { online: null, likes: null, views: null },
    samples: [], chat: [], markers: [], regions: {}, ocrEnabled: false,
    ocrLast: '', recentChat: new Map(), sourceVideo: document.createElement('video')
  };
  s.sourceVideo.muted = true; s.sourceVideo.autoplay = true; s.sourceVideo.playsInline = true;
  s.sourceVideo.addEventListener('resize', () => { if (s === selected()) drawRegions(); });
  s.sourceVideo.srcObject = stream;
  $('hiddenVideos').appendChild(s.sourceVideo);
  s.sourceVideo.play().catch(() => {});
  try {
    s.release = await ownSession(id);
    if (!s.release) throw new Error('无法建立本机录制任务');
    await recordingStore.putMeta(recordingStore.meta(s));
    if (!stream.active || stream.getVideoTracks()[0]?.readyState === 'ended') throw new Error('画面分享已结束');
    makeRecorder(s);
    navigator.storage.persist?.().catch(() => {});
  }
  catch (error) {
    stream.getTracks().forEach(track => track.stop());
    s.sourceVideo.remove();
    try { await recordingStore.remove(id); } catch {}
    s.release?.(); notify('无法开始录制：' + error.message, true); return;
  }
  sessions.set(id, s); selectSession(id);
  stream.getVideoTracks()[0]?.addEventListener('ended', () => { if (!s.stopping) stopRecording(s); });
  notify(stream.getAudioTracks().length ? '录制已开始，已接收标签页声音' : '录制已开始；当前分享没有音轨，请检查“分享标签页音频”');
}

async function stopRecording(s) {
  if (!isLive(s)) return;
  s.stopping = true; s.ocrEnabled = false; s.endedAt = Date.now();
  if (s === selected()) { selecting = null; dragStart = dragCurrent = null; $('regionOverlay').classList.remove('selecting'); }
  clearTimeout(s.segmentTimer);
  render();
  try {
    if (s.recorder?.state !== 'inactive') s.recorder.stop();
    await Promise.all([s.segmentDone, s.scan]);
    s.status = 'stopped';
    saveMeta(s);
    await s.writes;
    exportJson(s); exportCsv(s);
    const problem = s.storageError || s.recordError;
    notify(problem ? '录制异常：' + problem + '。已尝试下载可用视频与数据。' : '录制已结束，时间轴已保存，视频和数据已开始下载', !!problem);
  } finally {
    s.stream.getTracks().forEach(track => track.stop());
    s.sourceVideo.srcObject = null; s.sourceVideo.remove();
    s.stopping = false; s.release?.();
    if (s === selected()) selectSession(s.id); else render();
  }
}

function addMetric(s, values, source, stamp = at(s), review = {}) {
  for (const [key,value] of Object.entries(values)) if (value != null && String(value).trim()) s.metrics[key] = String(value).trim();
  const event = { ...stamp, source, values: { online: null, likes: null, views: null, ...values } };
  if (Object.keys(review).length) event.review = review;
  s.review = { ...s.review, ...review };
  for (const key of Object.keys(values)) if (values[key] != null && String(values[key]).trim()) delete s.review[key];
  s.samples.push(event); saveEvent(s, 'samples', event); render();
}
function addChat(s, user, text, source, stamp = at(s)) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!clean) return;
  const event = { ...stamp, user: String(user || '').trim().slice(0, 40), text: clean, source };
  s.chat.push(event); saveEvent(s, 'chat', event); render();
}
function addMarker(s) {
  const event = { ...at(s), note: '精彩时刻' };
  s.markers.push(event); saveEvent(s, 'markers', event);
  notify(`已标记 ${formatTime(event.elapsedMs)}`);
}

function regionRect() {
  return $('regionOverlay').getBoundingClientRect();
}
function point(event) {
  const rect = regionRect();
  return { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) };
}
function drawRegions() {
  const canvas = $('regionOverlay'); const s = selected();
  const preview = $('preview');
  const picture = containedVideo(preview.clientWidth, preview.clientHeight, s?.sourceVideo?.videoWidth, s?.sourceVideo?.videoHeight);
  Object.assign(canvas.style, {left: picture.left + 'px', top: picture.top + 'px', width: picture.width + 'px', height: picture.height + 'px'});
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width * devicePixelRatio));
  const h = Math.max(1, Math.round(rect.height * devicePixelRatio));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext('2d'); ctx.clearRect(0, 0, w, h);
  if (!isLive(s)) return;
  for (const [key, box] of Object.entries(s.regions)) {
    ctx.strokeStyle = REGION_COLORS[key]; ctx.fillStyle = REGION_COLORS[key] + '22'; ctx.lineWidth = 2 * devicePixelRatio;
    ctx.fillRect(box.x * w, box.y * h, box.w * w, box.h * h);
    ctx.strokeRect(box.x * w, box.y * h, box.w * w, box.h * h);
    ctx.font = `${12 * devicePixelRatio}px sans-serif`;
    ctx.fillStyle = REGION_COLORS[key]; ctx.fillText(REGION_LABELS[key], box.x * w + 4, Math.max(15, box.y * h - 4));
  }
  if (selecting && dragStart && dragCurrent) {
    const x = Math.min(dragStart.x, dragCurrent.x), y = Math.min(dragStart.y, dragCurrent.y);
    const bw = Math.abs(dragCurrent.x - dragStart.x), bh = Math.abs(dragCurrent.y - dragStart.y);
    ctx.fillStyle = REGION_COLORS[selecting] + '33'; ctx.strokeStyle = REGION_COLORS[selecting];
    ctx.fillRect(x * w, y * h, bw * w, bh * h); ctx.strokeRect(x * w, y * h, bw * w, bh * h);
  }
}
function selectRegion(key) {
  const s = selected();
  if (!isLive(s) || !s.sourceVideo.videoWidth) { notify('请等待直播预览画面出现', true); return; }
  selecting = key; dragStart = dragCurrent = null;
  $('regionOverlay').classList.add('selecting');
  $('captureNotice').textContent = `在画面上拖动鼠标，框选「${REGION_LABELS[key]}」区域`;
  render();
}

function workerOptions() {
  return {
    workerPath: new URL('vendor/worker.min.js', location.href).href,
    langPath: new URL('vendor/lang', location.href).href,
    corePath: new URL('vendor/core', location.href).href
  };
}

async function getWorker() {
  if (workerPromise) return workerPromise;
  if (!window.Tesseract?.createWorker) throw new Error('文字识别组件未加载');
  workerPromise = window.Tesseract.createWorker(['chi_sim', 'eng'], 1, workerOptions());

  try { return await workerPromise; }
  catch (error) { workerPromise = null; throw error; }
}
function processChatOcr(s, text, stamp) {
  const now = Date.now();
  for (const raw of text.split(/\n+/)) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (line.length < 2 || line.length > 180 || !/[\p{L}\p{N}]/u.test(line)) continue;
    const key = line.toLowerCase().replace(/[\s,.。！!：:]+/g, '');
    if (now - (s.recentChat.get(key) || 0) < 60_000) continue;
    s.recentChat.set(key, now);
    const match = line.match(/^(.{1,24})[:：]\s*(.+)$/);
    addChat(s, match ? match[1] : '画面识别', match ? match[2] : line, 'OCR', stamp);
  }
  for (const [key, time] of s.recentChat) if (now - time > 60_000) s.recentChat.delete(key);
}
function showCrop(s, key, crop, message) {
  if (selected() !== s) return;
  const preview = $('cropPreview');
  preview.width = crop.width; preview.height = crop.height;
  preview.getContext('2d').drawImage(crop, 0, 0);
  $('cropCheck').hidden = false;
  $('cropLabel').textContent = REGION_LABELS[key] + ' · ' + message;
}
async function previewRegion(s, key, box) {
  const crop = captureCrop(s.sourceVideo, box);
  if (!crop) return;
  showCrop(s, key, crop, key === 'chat' ? '实际截取范围' : '正在试读');
  if (key === 'chat') return;
  try {
    const reading = await readNumber(await getWorker(), crop);
    if (isLive(s) && s.regions[key] === box && s.previewKey === key) showCrop(s, key, crop, reading.value || '待核对，请框全数字和单位');
  } catch (error) { notify('试读失败：' + error.message, true); }
}
async function scanSession(s) {
  const stamp = at(s);
  // Capture every region before awaiting OCR. The stop action can now drain this exact batch.
  const frames = Object.entries(s.regions).map(([key, box]) => [key, captureCrop(s.sourceVideo, box)]).filter(([,img]) => img);
  const worker = await getWorker();
  const values = {}, review = {};
  for (const [key, img] of frames) {
    if (key === 'chat') {
      const result = await runRecognition(worker, contrastImage(img));
      processChatOcr(s, result.data.text || '', stamp);
    } else {
      const reading = await readNumber(worker, img, s.metrics[key], s.pending[key]);
      s.pending[key] = reading.confirm;
      if (reading.value) values[key] = reading.value;
      else review[key] = reading.candidate;
      if (key === (s.previewKey || 'online')) showCrop(s, key, img, reading.value || '待核对，请检查选区');
    }
  }
  if (Object.keys(values).length || Object.keys(review).length) addMetric(s, values, 'OCR', stamp, review);
  s.ocrLast = new Date(stamp.timestamp).toLocaleTimeString('zh-CN', {hour12:false});
  render();
}
async function scanAll() {
  if (ocrBusy) return;
  ocrBusy = true;
  try {
    for (const s of sessions.values()) {
      if (!isLive(s) || !s.ocrEnabled || !Object.keys(s.regions).length) continue;
      s.scan = scanSession(s).catch(error => { s.ocrEnabled = false; notify('文字识别中断：' + error.message, true); });
      await s.scan;
    }
  } finally { ocrBusy = false; }
}

function selectSession(id) {
  selectedId = id; $('cropCheck').hidden = true;
  selecting = null; dragStart = dragCurrent = null;
  $('regionOverlay').classList.remove('selecting');
  const s = selected(); const video = $('previewVideo');
  video.srcObject = s?.stream || null;
  if (s?.stream && isLive(s)) video.play().catch(() => {});
  $('preview').classList.toggle('has-video', !!isLive(s));
  $('captureNotice').textContent = s ? (isLive(s) ? '正在录制。选择下方区域按钮，再在画面中拖出识别范围。' : (s.status === 'interrupted' ? '已找回中断前保存的录像和时间轴。' : '录制已结束，可再次导出录像和时间轴。')) : '保存时每 5 分钟生成一个 WebM 视频文件；请保持此页面打开。';
  render();
  drawRegions();
}

function node(tag, className, text) {
  const el = document.createElement(tag); el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}
function render() {
  const s = selected(); const live = isLive(s);
  $('capturePill').textContent = s?.stopping ? '正在保存' : live ? '● 录制中' : s?.status === 'interrupted' ? '中断已恢复' : s ? '已结束' : '未开始';
  $('capturePill').classList.toggle('live', live);
  $('recordTime').textContent = s ? formatTime(elapsed(s)) : '00:00:00';
  $('recLed').classList.toggle('live', live);
  $('audioState').textContent = live ? (s.stream.getAudioTracks().length ? '含直播声音' : '仅画面 · 无音轨') : '等待分享画面';
  $('recordButton').textContent = live ? '结束并保存' : '开始录制';
  $('recordButton').disabled = !!s?.stopping;
  $('markButton').disabled = !live;
  $('dataStatus').textContent = s ? (s.ocrEnabled ? `识别于 ${s.ocrLast || '准备中'}` : `${s.samples.length} 次采样`) : '等待录制';
  for (const key of ['online', 'likes', 'views']) {
    const value = $(`${key}Value`), pending = Object.hasOwn(s?.review || {}, key);
    value.textContent = pending ? '待核对' : s?.metrics[key] || '—';
    value.title = pending ? '上次确认值：' + (s?.metrics[key] || '尚无') : '';
  }
  $('ocrBadge').textContent = s?.ocrEnabled ? '识别中' : '未启用';
  $('ocrBadge').classList.toggle('on', !!s?.ocrEnabled);
  $('ocrButton').disabled = !live || (!s.ocrEnabled && !Object.keys(s.regions).length);
  $('ocrButton').textContent = s?.ocrEnabled ? '暂停自动识别' : '开启自动识别';
  $('ocrHint').textContent = s?.ocrEnabled ? (s.ocrLast ? `上次识别 ${s.ocrLast}` : '正在准备中文识别模型…') : '每约 7 秒识别一次已框选区域';
  for (const button of document.querySelectorAll('.region-button')) {
    const key = button.dataset.region;
    button.disabled = !live;
    button.classList.toggle('set', !!s?.regions[key]);
    button.classList.toggle('active', selecting === key);
    button.querySelector('b').textContent = s?.regions[key] ? '已框选' : '未设置';
  }
  $('exportJson').disabled = $('exportCsv').disabled = !s || !!s.stopping;
  for (const field of document.querySelectorAll('#metricForm input,#metricForm button,#chatForm input,#chatForm button')) field.disabled = !live;
  const count = s?.parts?.length || 0;
  $('saveStatus').textContent = s?.storageError ? '本机保存中断：' + s.storageError
    : s ? (count ? '录像已保存到 ' + formatTime(s.savedUntil) : '等待首个视频块写入') : '';
  $('restoreActions').hidden = !s || live || !!s.stopping;
  const parts = $('partSelect');
  if (s && (parts.dataset.session !== s.id || parts.options.length !== count)) {
    parts.replaceChildren(...s.parts.filter(Boolean).map(info => new Option('视频分段 ' + info.part, info.part)));
    parts.dataset.session = s.id;
  }
  $('restoreVideo').disabled = !count;
  $('chatCount').textContent = s?.chat.length || 0;
  const tabs = $('sessionTabs'); tabs.replaceChildren();
  if (!sessions.size) tabs.appendChild(node('span', 'no-session', '还没有录制任务'));
  for (const job of sessions.values()) {
    const button = node('button', `session-tab${job.id === selectedId ? ' active' : ''}`, `${job.platform} · ${job.name}`);
    if (isLive(job)) button.prepend(node('span', 'tab-dot'));
    button.addEventListener('click', () => selectSession(job.id)); tabs.appendChild(button);
  }
  const feed = $('feedList'); feed.replaceChildren();
  if (!s?.chat.length) feed.appendChild(node('div', 'feed-empty', '识别到的弹幕会出现在这里，也可以在下方手动补录。'));
  for (const event of [...(s?.chat || [])].reverse().slice(0, 80)) {
    const item = node('div', 'feed-item');
    item.appendChild(node('span', 'feed-time', formatTime(event.elapsedMs)));
    const content = node('div', 'feed-content');
    if (event.user) content.appendChild(node('b', '', event.user));
    content.appendChild(document.createTextNode(event.text));
    item.appendChild(content);
    item.appendChild(node('span', 'feed-source', event.source));
    feed.appendChild(item);
  }
}

$('heroStart').addEventListener('click', startRecording);
$('recordButton').addEventListener('click', () => { const s = selected(); if (isLive(s)) stopRecording(s); else startRecording(); });
$('markButton').addEventListener('click', () => { const s = selected(); if (isLive(s)) addMarker(s); });
$('ocrButton').addEventListener('click', () => {
  const s = selected(); if (!isLive(s)) return;
  s.ocrEnabled = !s.ocrEnabled;
  render(); if (s.ocrEnabled) scanAll();
});
for (const button of document.querySelectorAll('.region-button')) button.addEventListener('click', () => selectRegion(button.dataset.region));
$('regionOverlay').addEventListener('pointerdown', event => {
  if (!selecting) return; dragStart = dragCurrent = point(event);
  $('regionOverlay').setPointerCapture(event.pointerId); drawRegions();
});
$('regionOverlay').addEventListener('pointermove', event => {
  if (!dragStart) return; dragCurrent = point(event); drawRegions();
});
$('regionOverlay').addEventListener('pointerup', event => {
  if (!dragStart || !selecting) return;
  dragCurrent = point(event);
  const box = { x: Math.min(dragStart.x, dragCurrent.x), y: Math.min(dragStart.y, dragCurrent.y), w: Math.abs(dragStart.x - dragCurrent.x), h: Math.abs(dragStart.y - dragCurrent.y) };
  if (box.w > .02 && box.h > .02) {
    const session = selected();
    if (!isLive(session)) return;
    session.regions[selecting] = box; session.previewKey = selecting;
    delete session.pending[selecting]; saveMeta(session); void previewRegion(session, selecting, box);
    notify(`已框选${REGION_LABELS[selecting]}区域`);
  } else notify('框选范围太小，请再拖动一次', true);
  selecting = null; dragStart = dragCurrent = null;
  $('regionOverlay').classList.remove('selecting');
  $('captureNotice').textContent = '区域已保存。还可以框选其他区域，然后开启自动识别。';
  render(); drawRegions();
});
$('metricForm').addEventListener('submit', event => {
  event.preventDefault(); const s = selected(); if (!isLive(s)) { notify('请先开始录制', true); return; }
  const values = { online: $('manualOnline').value, likes: $('manualLikes').value, views: $('manualViews').value };
  if (!Object.values(values).some(x => x.trim())) { notify('请至少填写一个数字', true); return; }
  addMetric(s, values, '手动'); event.target.reset(); notify('数据已写入时间轴');
});
$('chatForm').addEventListener('submit', event => {
  event.preventDefault(); const s = selected(); if (!isLive(s)) { notify('请先开始录制', true); return; }
  addChat(s, $('chatUser').value, $('chatText').value, '手动'); $('chatText').value = ''; notify('弹幕已写入时间轴');
});
$('exportJson').addEventListener('click', () => { const s = selected(); if (s && !s.stopping) exportJson(s); });
$('exportCsv').addEventListener('click', () => { const s = selected(); if (s && !s.stopping) exportCsv(s); });
$('restoreVideo').addEventListener('click', async () => {
  const s = selected(), part = Number($('partSelect').value);
  const info = s?.parts.find(entry => entry?.part === part);
  if (!info) return;
  try {
    let video = await recordingStore.video(s.id, part);
    if (s.status === 'interrupted' && info === s.parts.at(-1)) video = await finishInterruptedWebM(video);
    downloadBlob(video, info.name);
  }
  catch (error) { notify('视频导出失败：' + error.message, true); }
});
$('forgetSession').addEventListener('click', async () => {
  const s = selected();
  if (!s || isLive(s) || s.stopping || !confirm('清除这场录像和时间轴的本机恢复副本？已下载的文件会保留。')) return;
  try {
    await recordingStore.remove(s.id); sessions.delete(s.id); selectSession([...sessions.keys()].at(-1) || null);
  } catch (error) { notify('清除失败：' + error.message, true); }
});
$('previewVideo').addEventListener('resize', drawRegions);
restoreRecordings().catch(error => notify('读取本机录制记录失败：' + error.message, true));
new ResizeObserver(drawRegions).observe($('preview'));
setInterval(render, 1000);
setInterval(scanAll, 7000);
render();
