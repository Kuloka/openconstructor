// Record the build: /record asks the browser for this tab (it shows its own "sharing" prompt), then every AI
// request is filmed from start to finish — the canvas only where the browser can crop (Chrome), else the tab —
// and ends as a video card: watch, download, share. Nothing is uploaded; the video stays on this device.
import { t } from './i18n.js';

let stream = null, rec = null, chunks = [], stopTimer = 0, cropped = false;
export const recording = () => !!stream;
const supported = () => !!navigator.mediaDevices?.getDisplayMedia && typeof MediaRecorder !== 'undefined';
const TYPES = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
const mime = () => TYPES.find(x => MediaRecorder.isTypeSupported?.(x)) || '';
const changed = () => { window.dispatchEvent(new CustomEvent('oc:record', { detail: recording() })); window.dispatchEvent(new CustomEvent('oc:modes')); };
const status = (text, kind) => { const s = document.getElementById('chatStatus'); if (s) { s.textContent = text; s.dataset.kind = kind || ''; } };

export async function toggleRecord(){
  if (stream) return stopAll();
  if (!supported()) { status(t('This browser cannot record the screen. Try Chrome or Edge on a computer.'), 'error'); return; }
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude' });
  } catch { stream = null; status(t('Recording was not started.')); changed(); return; }
  const [track] = stream.getVideoTracks();
  track.addEventListener('ended', stopAll);
  // film only the canvas when this is our own tab and the browser can crop to an element
  cropped = false;
  try {
    const canvas = document.getElementById('canvas');
    if (canvas && window.CropTarget && track.cropTo && track.getSettings().displaySurface === 'browser') {
      await track.cropTo(await CropTarget.fromElement(canvas)); cropped = true;
    }
  } catch {}
  status(t('Recording is on: your next request will be filmed. /record again to turn it off.'), 'ok');
  changed();
}
function stopAll(){
  clearTimeout(stopTimer);
  if (rec && rec.state !== 'inactive') rec.stop();
  stream?.getTracks().forEach(x => x.stop());
  stream = null; changed();
}

window.addEventListener('oc:ai-start', () => {
  if (!stream || (rec && rec.state !== 'inactive')) return;
  clearTimeout(stopTimer);
  chunks = [];
  try { rec = new MediaRecorder(stream, { mimeType: mime(), videoBitsPerSecond: 6e6 }); } catch { rec = new MediaRecorder(stream); }
  rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  rec.onstop = () => { if (chunks.length) card(new Blob(chunks, { type: rec.mimeType || 'video/webm' })); chunks = []; };
  rec.start(1000);
});
// keep filming a moment after the page is done, so the video ends on the finished result
window.addEventListener('oc:ai-idle', () => {
  if (!rec || rec.state === 'inactive') return;
  clearTimeout(stopTimer);
  stopTimer = setTimeout(() => rec.state !== 'inactive' && rec.stop(), 2000);
});

function card(blob){
  document.querySelector('.rec-card')?.remove();
  const url = URL.createObjectURL(blob), ext = /mp4/.test(blob.type) ? 'mp4' : 'webm';
  const name = `openconstructor-build-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.${ext}`;
  const el = document.createElement('div');
  el.className = 'rec-card'; el.setAttribute('role', 'status');
  el.innerHTML = `<video src="${url}" controls muted playsinline></video>
    <div class="rec-t"><b>${t('Your build, on video')}</b><span>${t('Post it with a link to your page.')} ${ext === 'webm' ? t('Some apps want MP4: this browser saved WebM.') : ''}</span></div>
    <div class="rec-b"><a class="btn primary" href="${url}" download="${name}">${t('Download')}</a>${navigator.canShare?.({ files: [new File([blob], name, { type: blob.type })] }) ? `<button type="button" class="btn" data-share>${t('Share')}</button>` : ''}<button type="button" class="btn" data-close>${t('close')}</button></div>`;
  el.addEventListener('click', async e => {
    if (e.target.closest('[data-close]')) { el.remove(); URL.revokeObjectURL(url); }
    if (e.target.closest('[data-share]')) { try { await navigator.share({ files: [new File([blob], name, { type: blob.type })], title: 'Built with openconstructor', url: 'https://openconstructor.pw' }); } catch {} }
  });
  document.body.append(el);
  status(cropped ? t('Video ready: the canvas only.') : t('Video ready.'), 'ok');
}
