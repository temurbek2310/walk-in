/* Walk-in scroll engine.
   Based on the engine in Motionsites-AI/barbershop-walk-in (MIT).
   Scroll position -> one progress value p (0..1) -> film frame, captions and the end card. */
(() => {
  const cfg = window.WALK;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const track = $('.walk'), cv = $('.walk canvas'), ctx = cv.getContext('2d');
  const caps = $$('.cap').map(el => ({ el, a: +el.dataset.in, b: +el.dataset.out }));
  const nav = $('.nav');
  let W = 0, H = 0, len = 1, top = 0, p = 0, last = -1, dirty = true;

  function layout() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    W = cv.clientWidth; H = cv.clientHeight;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    top = track.getBoundingClientRect().top + scrollY;
    len = Math.max(1, track.offsetHeight - innerHeight);
    dirty = true;
  }

  /* ---- film: decode every frame once in a worker, keep a small window of bitmaps ---- */
  const film = { n: 0, ready: 0, blobs: [], bmp: new Map() };
  const WORKER = `
  onmessage = async e => {
    const { url, lib, cw, ch } = e.data;
    try {
      importScripts(lib);
      const res = await fetch(url); if (!res.ok) throw new Error('film ' + res.status);
      const buf = await res.arrayBuffer(); buf.fileStart = 0;
      const mp4 = MP4Box.createFile(); let track; const samples = [];
      mp4.onReady = i => { track = i.videoTracks[0]; mp4.setExtractionOptions(track.id, null, { nbSamples: 100000 }); mp4.start(); };
      mp4.onSamples = (id, u, s) => samples.push(...s);
      mp4.appendBuffer(buf); mp4.flush();
      const entry = mp4.getTrackById(track.id).mdia.minf.stbl.stsd.entries[0], box = entry.avcC || entry.hvcC;
      const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN); box.write(ds);
      postMessage({ count: samples.length });
      const oc = new OffscreenCanvas(cw, ch), x = oc.getContext('2d', { willReadFrequently: true }); let i = 0, busy = 0, wake = null, bad = null;
      /* only a few frames are in flight at once, so pictures arrive steadily from the first moment */
      const room = max => new Promise((ok, no) => { const t = () => bad ? no(bad) : busy <= max ? ok() : (wake = t); t(); });
      const dec = new VideoDecoder({
        output: f => { const k = i++; x.drawImage(f, 0, 0, cw, ch); f.close();
          oc.convertToBlob({ type: 'image/jpeg', quality: .9 }).then(blob => { postMessage({ i: k, blob }); busy--; wake && wake(); }); },
        error: err => { bad = err; wake && wake(); } });
      dec.configure({ codec: track.codec, codedWidth: track.video.width, codedHeight: track.video.height, description: new Uint8Array(ds.buffer, 8) });
      for (const s of samples) { await room(20); busy++; dec.decode(new EncodedVideoChunk({ type: s.is_sync ? 'key' : 'delta', timestamp: s.cts * 1e6 / s.timescale, duration: s.duration * 1e6 / s.timescale, data: s.data })); }
      await dec.flush(); await room(0); dec.close(); postMessage({ done: true });
    } catch (err) { postMessage({ err: String(err) }); }
  };`;
  const abs = u => new URL(u, location.href).href;
  if ('VideoDecoder' in window && 'OffscreenCanvas' in window) {
    const wk = new Worker(URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' })));
    wk.onmessage = ({ data: m }) => {
      if (m.count) film.n = m.count;
      if (m.blob) { film.blobs[m.i] = m.blob; while (film.blobs[film.ready]) film.ready++; dirty = true; }
      if (m.done) { film.n = film.blobs.length; film.done = true; dirty = true; wk.terminate(); }
      if (m.err) { film.err = m.err; console.warn('Walk film:', m.err); }
    };
    wk.postMessage({ url: abs('assets/walk.mp4'), lib: abs('assets/mp4box.min.js'), cw: 1280, ch: 720 });
  }
  const still = src => { const i = new Image(); i.onload = () => { dirty = true; }; i.src = src; return i; };
  const poster = still('assets/first.jpg'), finish = still('assets/last.jpg');

  function bitmap(i) {
    if (!film.blobs[i]) return null;
    let e = film.bmp.get(i);
    if (e) { film.bmp.delete(i); film.bmp.set(i, e); return e.b; }
    e = { b: null }; film.bmp.set(i, e);
    createImageBitmap(film.blobs[i]).then(b => { if (film.bmp.get(i) === e) { e.b = b; dirty = true; } else b.close(); });
    while (film.bmp.size > 36) { const k = film.bmp.keys().next().value, o = film.bmp.get(k); o.b && o.b.close(); film.bmp.delete(k); }
    return null;
  }
  function cover(img, alpha, fx) {
    const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height; if (!iw) return;
    const s = Math.max(cv.width / iw, cv.height / ih), w = iw * s, h = ih * s;
    ctx.globalAlpha = alpha; ctx.drawImage(img, (cv.width - w) * fx, (cv.height - h) * .5, w, h); ctx.globalAlpha = 1;
  }
  /* cfg.time holds evenly spaced knots that turn scroll into film position.
     They are measured from the clip, so equal scroll gives roughly equal camera movement. */
  function filmPos(q) {
    const t = cfg.time; if (!t) return q;
    const x = q * (t.length - 1), i = Math.min(t.length - 2, Math.floor(x));
    return t[i] + (t[i + 1] - t[i]) * (x - i);
  }
  let held = null;
  function draw(q) {
    const fx = W < H ? .5 + ((cfg.focus ?? .5) - .5) * q : .5;
    if (!film.ready) {
      if (poster.naturalWidth) cover(poster, 1, fx);
      /* no film (old browser or failed load): fade between the two stills */
      if ((film.err || !('VideoDecoder' in window)) && finish.naturalWidth) cover(finish, clamp((q - .35) / .3), fx);
      return;
    }
    /* while loading, go no further than the frames that have arrived */
    const f = Math.min(filmPos(q) * (film.n - 1), film.ready - 1), i = Math.floor(f), j = Math.min(film.ready - 1, i + 1);
    for (let k = -3; k <= 8; k++) if (k && k !== 1) bitmap(i + k);
    const a = bitmap(i), b = bitmap(j);
    if (a) held = { i, fx };
    if (a) { cover(a, 1, fx); if (b && f - i > .01) cover(b, f - i, fx); }
    else {
      let near = null, best = 1e9;
      for (const [k, e] of film.bmp) if (e.b && Math.abs(k - i) < best) { best = Math.abs(k - i); near = e.b; }
      if (near) cover(near, 1, fx); else if (poster.naturalWidth) cover(poster, 1, fx);
    }
  }

  function render() {
    const target = clamp((scrollY - top) / len);
    p = reduced || Math.abs(target - p) < .0004 ? target : p + (target - p) * .14;
    if (dirty || p !== last) {
      dirty = false; last = p;
      /* the camera arrives at 88% of the track; the rest is a hold on the last view */
      draw(clamp(p / .88));
      for (const c of caps) {
        const fadeIn = c.a <= 0 ? 1 : clamp((p - c.a) / .035), fadeOut = c.b >= 1 ? 1 : 1 - clamp((p - c.b) / .035);
        const o = Math.min(fadeIn, fadeOut);
        c.el.style.opacity = o.toFixed(3);
        c.el.style.transform = `translate3d(0,${((1 - fadeIn) * 22 - (1 - fadeOut) * 22).toFixed(1)}px,0)`;
        c.el.inert = o < .5; c.el.style.visibility = o < .01 ? 'hidden' : 'visible';
      }
    }
    nav.classList.toggle('solid', scrollY > top + len + innerHeight - 90);
    requestAnimationFrame(render);
  }

  /* ---- forms: nothing is sent until cfg.formAction is set ---- */
  $$('form[data-lead]').forEach(form => form.addEventListener('submit', async e => {
    e.preventDefault();
    const out = $('[role=status]', form);
    if (!cfg.formAction) { out.textContent = 'This is a preview, so nothing was sent. Connect the form to start receiving requests.'; return; }
    try {
      const r = await fetch(cfg.formAction, { method: 'POST', body: new FormData(form), headers: { Accept: 'application/json' } });
      if (!r.ok) throw 0; out.textContent = 'Your request was sent. We will reply to the contact you gave.'; form.reset();
    } catch { out.textContent = 'Your request did not go through. Check your connection and send it again.'; }
  }));

  /* a radio group styled as buttons: calls back with the chosen value */
  window.pick = (name, fn) => {
    const all = $$(`input[name="${name}"]`);
    all.forEach(i => i.addEventListener('change', () => fn(i.value)));
    fn(all.find(i => i.checked).value);
  };
  window.money = v => '$' + Math.round(v).toLocaleString('en-US');

  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  if (!location.hash) scrollTo(0, 0);
  addEventListener('resize', layout);
  document.fonts?.ready.then(layout);
  layout(); requestAnimationFrame(render);
  window.__walk = () => ({ p, frames: film.blobs.filter(Boolean).length, n: film.n, done: !!film.done, err: film.err, held });
})();
