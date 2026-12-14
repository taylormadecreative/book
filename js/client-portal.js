/* Taylormade — BOOK · client portal (token access), 2026-10-21 look from Nelson's mockup.
 * The previous portal lives on as portal-v1.html (portal.html?look=v1 redirects there).
 * The hero headline and its one big button follow the project's stage: picking proofs,
 * photos ready, a contract to sign, an invoice to pay, picks sent, booked, in the edit. */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => (s ?? "").toString().replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const icon = (id, cls = "") => `<svg class="ico${cls ? " " + cls : ""}" aria-hidden="true" focusable="false"><use href="#i-${id}"/></svg>`;

const params = new URLSearchParams(location.search);
const PID = params.get("p");
const TOKEN = params.get("t");
const JUST_PAID = params.get("paid") === "1";

const SERVICES = {
  music_video: "Music video", brand_content: "Brand content",
  photography: "Photography", event: "Event coverage",
  digitals: "Digitals session", other: "Custom project",
};
const PHOTO_SERVICES = ["photography", "digitals"];
const STATUS_LABEL = {
  new: "Inquiry", quoted: "Quote sent", booked: "Booked",
  in_production: "In production", delivered: "Delivered",
  archived: "Archived", lost: "Closed",
};
const PIPELINE = ["new", "quoted", "booked", "in_production", "delivered"];
const PIPE_LABEL = { new: "Inquiry", quoted: "Quoted", booked: "Booked", in_production: "Production", delivered: "Delivered" };
const TABS = ["photos", "details", "messages", "invoices"];

let quotes = [], quoteError = "", billing = null, lastQuoteKey = "", quoteBusy = false;
let data = null;   // last bk_portal payload
let media = null;  // what BKGallery.mount found
let heroKey = "", lastMsgKey = "", lastCtKey = null, lastInvKey = null, lastFilesKey = null;
let extrasCents = Promise.resolve(0), remounting = false, polls = 0;
const clientExperience = {};

// browser storage is a convenience only (private mode can refuse it)
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (_) { /* fine */ } },
};
const sessionStore = {
  getItem: k => { try { return globalThis.sessionStorage.getItem(k); } catch (_) { return null; } },
  setItem: (k,v) => { try { globalThis.sessionStorage.setItem(k,v); } catch (_) { /* optional */ } },
  removeItem: k => { try { globalThis.sessionStorage.removeItem(k); } catch (_) { /* optional */ } },
};
// "Welcome back" only once they've been here before
const RETURNING = (() => { const k = `bk_visit_${PID}`, seen = !!store.get(k); store.set(k, "1"); return seen; })();

const received = inv => inv.paid_amount_cents ?? inv.amount_cents;
const money = (c) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
const day = (d, o) => new Date(d + "T12:00:00").toLocaleDateString("en-US", o);
const longDate = (d) => (d ? day(d, { month: "long", day: "numeric", year: "numeric" }) : "To be set");
const shortDate = (d) => (d ? day(d, { weekday: "short", month: "short", day: "numeric" }) : "");
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const firstName = (p) => (p.client_name || "").trim().split(/\s+/)[0] || "";
const initials = (p) => (p.client_name || "").trim().split(/\s+/).slice(0, 2).map((w) => w[0] || "").join("").toUpperCase();
// "Dave Ladetto — Headshots" names the service better than the booking category does
const serviceName = (p) => {
  const tail = (p.title || "").split(" — ")[1];
  return (tail && tail.trim()) || SERVICES[p.service] || p.service || "Project";
};
const cityOf = (addr) => {
  const parts = addr.split(",").map((x) => x.trim()).filter(Boolean);
  if (parts.length < 3) return addr;
  const state = parts[parts.length - 1].replace(/\s*\d{5}(-\d{4})?$/, "");
  return state ? `${parts[parts.length - 2]}, ${state}` : addr;
};
const shootPassed = (p) => !!p.event_date && new Date(p.event_date + "T23:59:59") < new Date();
const noShoot = (p) => !p.event_date && !!(media && media.storyboard);
const closed = (p) => p.status === "archived" || p.status === "lost";
// photo names carry the client's name; on their own page it's just noise
const displayName = (fn, project) => {
  const n = ((project && project.client_name) || "").trim();
  return n && fn.toLowerCase().startsWith(n.toLowerCase() + " ") ? fn.slice(n.length + 1) : fn;
};
// just back from checkout: the webhook may not have marked it paid yet (a reload in that gap still counts)
const RETURNED = (() => {
  try {
    if (JUST_PAID) sessionStore.setItem("bk_paid_back", String(Date.now()));
    return Date.now() - Number(sessionStore.getItem("bk_paid_back") || 0) < 5 * 60 * 1000;
  } catch (_) { return JUST_PAID; }
})();
const processing = (inv) => inv.status === "sent" && RETURNED && inv.id === sessionStore.getItem("bk_paying");
const unpaid = () => (data.invoices || []).filter((i) => i.status === "sent" && !processing(i))
  .sort((a, b) => (a.due_date || "9").localeCompare(b.due_date || "9"));
const safeUrl = (u) => /^https:\/\//i.test(u || "");
const checkoutUrl = (u) => {
  try {
    const target = new URL(u);
    return target.protocol === "https:" || (target.protocol === "http:" && target.origin === location.origin && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname));
  } catch (_) { return false; }
};
// the client's own "Extra edits" invoice (bk_portal_request_extras)
const isExtras = (inv) => inv.kind === "custom" && inv.title === "Extra edits";

// extra edits past the included picks: one request, then the invoice shows up to pay
async function requestExtras(galleryId, ids) {
  const r = await BK.rpc("bk_portal_request_extras", { p_project: PID, p_token: TOKEN, p_gallery: galleryId, p_items: ids });
  if (!r || r.ok !== true) throw new Error("request_failed");
  await refresh();
  return r;
}

init();
async function init() {
  if (!PID || !TOKEN) return fail("missing");
  const root = $("#galleryRoot");
  root.addEventListener("bkgallery:sent", () => {
    if (media) { media.openProof = false; media.picksSent = true; media.proof = null; }
    renderHero();
  });
  // she reopened her sent picks: back to choosing
  root.addEventListener("bkgallery:reopened", (e) => {
    if (media) { media.openProof = true; media.picksSent = false; media.proof = e.detail; }
    renderHero();
  });
  root.addEventListener("bkgallery:reviewed", (e) => {
    if (media && media.storyboard) {
      media.storyboard.state = e.detail.outcome;
      media.storyboard.notes = e.detail.notes;
      if (e.detail.payUrl) media.storyboard.payUrl = e.detail.payUrl;
    }
    renderHero();
  });
  // the per-photo price comes from the studio's settings; no price, no extras offer
  extrasCents = BK.rpc("bk_extra_edit_cents").then(Number).catch(() => 0);
  const mounting = mountGallery();
  try {
    data = await BK.rpc("bk_portal", { p_project: PID, p_token: TOKEN });
  } catch (err) {
    // only a refused link is "not found"; a dropped connection gets a retry
    return fail(/not.found|invalid input syntax/i.test(err && err.message) ? "missing" : "offline");
  }
  if (!data || !data.project) return fail("missing");
  await loadCrmPortal();
  media = await mounting;
  storyboardTab();
  paidBanner();
  render();
  unlockVideo();
  $("#loading").hidden = true;
  $("#app").hidden = false;
  $("#barRight").hidden = false;
  selectTab(initialTab());
  mountClientExperienceFeatures();
  setInterval(refresh, 10000);
}

async function mountClientExperienceFeatures() {
  try {
    const module = await import("./crm-client-experience.js?v=1");
    const access = {rpc: (name, args) => BK.rpc(name, args), projectId: PID, token: TOKEN};
    const results = await Promise.all([
      module.mountPortalPreparation($("#clientPreparationRoot"), access),
      module.mountPortalVideoReviews($("#galleryRoot"), access),
    ]);
    [clientExperience.preparation, clientExperience.video] = results;
  } catch (_) {
    const root = $("#clientPreparationRoot");
    root.hidden = false;
    root.innerHTML = '<p class="ce-error" role="alert">Preparation and review could not load. Your other project details remain available.</p>';
  }
  try {
    const module = await import("./crm-operations.js?v=1");
    clientExperience.retainers = await module.mountPortalRetainers($("#clientRetainersRoot"), {
      rpc: (name, args) => BK.rpc(name, args), projectId: PID, token: TOKEN,
    });
  } catch (_) {
    const root = $("#clientRetainersRoot");
    root.hidden = false;
    root.innerHTML = '<p class="ce-error" role="alert">Included services could not load. Ask Nelson for the current details.</p>';
  }
}

function fail(kind) {
  $("#loading").hidden = true;
  $("#noAccess").hidden = kind !== "missing";
  $("#offline").hidden = kind !== "offline";
}
$("#retry").addEventListener("click", () => location.reload());

function mountGallery(quiet = false) {
  if (!window.BKGallery) return Promise.resolve(null);
  return extrasCents.then((c) => BKGallery.mount($("#galleryRoot"), { mode: "token", project_id: PID, token: TOKEN },
    { v2: true, quiet, displayName, emptyHTML: emptyPhotos, extras: c > 0 ? { cents: c, request: requestExtras } : null })).catch(() => null);
}

async function refresh() {
  if (document.hidden) return;
  try {
    const next = await BK.rpc("bk_portal", { p_project: PID, p_token: TOKEN });
    if (next && next.project) { data = next; render(); unlockVideo(); }
  } catch (_) { /* transient; keep the last view */ }
  if (++polls % 3 === 0) { await loadCrmPortal(); renderQuotes(); renderHero(); }
  if (polls % 3 === 0) {
    for (const feature of Object.values(clientExperience)) feature?.reload?.();
  }
  if (polls % 6 === 0) previewClosing();
}

// Nelson can close a preview while this page is open: check about once a minute and swap in the locked
// card (never mid-play; links already handed out run out on their own)
async function previewClosing() {
  const u = media && media.unlock;
  if (!u || !u.held || u.closed || remounting || !window.BKGallery) return;
  let list;
  try { list = await BKGallery.list({ mode: "token", project_id: PID, token: TOKEN }); } catch (_) { return; }
  const g = ((list.projects || [])[0]?.galleries || []).find((x) => x.unlock && x.unlock.invoice_id === u.invoiceId);
  if (!g || !g.preview_closed) return;
  const playing = $$("#galleryRoot .g-video.is-held video").find((v) => !v.paused && !v.ended);
  if (playing) { playing.addEventListener("pause", previewClosing, { once: true }); return; }
  remounting = true;
  const next = await mountGallery(true);
  remounting = false;
  if (!next || next.error) return;
  media = next;
  heroKey = "";
  render();
}

// a held video unlocks once its balance is paid (often a few seconds after checkout sends them back):
// mount the gallery again so the full-quality file and its Download replace the preview
async function unlockVideo() {
  const u = media && media.unlock;
  syncHeldCard();
  if (!u || !u.held || remounting) return;
  if (!(data.invoices || []).some((i) => i.id === u.invoiceId && i.status === "paid")) return;
  // never cut off the preview mid-play: swap once it pauses or ends
  const playing = $$("#galleryRoot .g-video.is-held video").find((v) => !v.paused && !v.ended);
  if (playing) { playing.addEventListener("pause", unlockVideo, { once: true }); return; }
  const card = $("#galleryRoot .g-video.is-held");
  const hadFocus = !!card && card.contains(document.activeElement);
  remounting = true;
  const next = await mountGallery(true);
  remounting = false;
  if (!next || next.error) return;
  media = next;
  heroKey = "";
  render();
  if (media.unlock && media.unlock.held) return;
  if (hadFocus) $("#galleryRoot .g-video .g-save")?.focus();
  $("#paidText").textContent = "Payment received, thank you. Your final video is ready to download below.";
  $("#paidBanner").hidden = false;
}

// between checkout and the payment landing, the held card shows a status line instead of the same Pay again
function syncHeldCard() {
  const u = media && media.unlock;
  const box = u && u.held && $("#galleryRoot .g-video.is-held .g-unlock");
  if (!box) return;
  const inv = (data.invoices || []).find((i) => i.id === u.invoiceId);
  box.classList.toggle("is-waiting", !!inv && (inv.status === "paid" || processing(inv)));
}

// gallery-core calls this when the project has no galleries yet
function emptyPhotos(project) {
  const svc = (project && project.service) || (data && data.project.service);
  const st = (project && project.status) || (data && data.project.status);
  if (st === "archived" || st === "lost") {
    return `<div class="empty">${icon("camera", "empty-ico")}<h2 class="sec-h">Nothing here</h2>
      <p>This project is closed, so no photos or video were added to it.</p></div>`;
  }
  if (svc && !PHOTO_SERVICES.includes(svc)) {
    return `<div class="empty">${icon("camera", "empty-ico")}<h2 class="sec-h">Your video lands here</h2>
      <p>When the edit is done, Nelson uploads it to this page so you can watch it and download it.</p></div>`;
  }
  return `<div class="empty">${icon("camera", "empty-ico")}<h2 class="sec-h">Your photos land here</h2>
    <p>After the shoot, Nelson uploads your proofs to this page so you can pick your favorites. Your finished photos show up here too.</p></div>`;
}

/* ---------------- stage ---------------- */
function stage() {
  const p = data.project;
  if (media && media.openProof) return "picking"; // picks are the one thing waiting on them, even on a second round
  if (media && media.storyboard && media.storyboard.state === "open") return "storyboard";
  if (media && media.delivered) return "ready";
  if ((data.contracts || []).some((c) => c.status === "sent")) return "sign";
  if (unpaid().length) return "pay";
  if (media && media.picksSent) return "editing";
  if (media && media.storyboard && !media.delivered) return media.storyboard.state === "approved" ? "boardApproved" : "boardNotes";
  if ((data.files || []).some((f) => safeUrl(f.url)) && p.status === "delivered") return "files";
  if (closed(p)) return "closed";
  if (p.status === "delivered") return "delivered";
  if (p.status === "new") return "new";
  if (p.status === "quoted" && !(data.invoices || []).length) return "quoted";
  if (p.status === "in_production" || shootPassed(p)) return "edit";
  return "booked";
}

/* ---------------- render ---------------- */
function render() {
  for(const inv of data.invoices || []) { const paid=billing?.paid_amounts?.find(p=>p.id===inv.id); if(paid) inv.paid_amount_cents=paid.paid_amount_cents; }
  const p = data.project;
  $("#avatar").textContent = initials(p);
  $("#whoName").textContent = firstName(p);
  $("#whoFull").textContent = p.client_name || "";
  renderHero();
  renderRail();
  renderDetails();
  renderInvoices();
  renderContracts();
  renderQuotes();
  renderFiles();
  renderMessages();
  // a delivered project with only links: the "photos land here" note would say the opposite
  $("#galleryRoot").hidden = !$("#galleryRoot .g-block") && !$("#filesBlock").hidden;
}

function renderHero() {
  const p = data.project;
  const st = stage();
  const f = media && media.finals;
  const vids = (media && media.videos) || 0;
  const photoWork = PHOTO_SERVICES.includes(p.service);
  let h, cta = "", heroPays = null;
  if (st === "ready") {
    h = f && vids ? "Your photos and video are ready."
      : f ? (f.count === 1 ? "Your photo is ready." : "Your photos are ready.")
      : (vids === 1 ? "Your video is ready." : "Your videos are ready.");
    if (f) {
      // a big set comes as numbered zips: the label and note follow which one is next (gallery-core zipParts)
      const note = f.count > 1 ? f.note(f.mb) : `Full resolution${f.mb ? ` · ${f.mb} MB` : ""}`;
      cta = heroButton("download", f.count > 1 ? f.label() : "Download your photo", note, 'data-act="download"');
    } else {
      const u = media.unlock && media.unlock.held ? media.unlock : null;
      const landing = u && (data.invoices || []).some((i) => i.id === u.invoiceId && (i.status === "paid" || processing(i)));
      // a closed preview (she's seen it) has nothing to watch: paying is the one thing left, so it's the main button
      const closedPv = !!(u && u.closed);
      const owed = closedPv && !landing ? unpaid().find((i) => i.id === u.invoiceId) : null;
      if (owed) {
        heroPays = owed.id;
        cta = heroButton("card", `Pay ${money(owed.amount_cents)} and download`, "Clean, full-quality file · ready the moment it's paid", `data-pay="${esc(owed.id)}"`);
      } else {
        const get = vids === 1 ? "Get your video" : "Get your videos";
        cta = heroButton(landing ? "arrow-down" : closedPv ? "lock" : u ? "play" : "arrow-down",
          closedPv ? get : vids === 1 ? "Watch your video" : "Watch your videos",
          landing ? "Payment received · your download is on its way" : closedPv ? "Unlocks with your final payment"
            : u ? "Preview now · clean download with your final payment" : plural(vids, "video"), 'data-act="video"');
      }
    }
    // anything still owed (extra edits, a balance) sits right under the download, never hidden in a tab
    const due = unpaid().find((i) => i.id !== heroPays);
    const unlocks = due && media.unlock && media.unlock.invoiceId === due.id;
    if (due) cta += `<button class="btn btn-line hero-pay" type="button" data-pay="${esc(due.id)}">${icon("card")}<span class="label" aria-live="polite">${unlocks ? `Pay ${money(due.amount_cents)} and download` : `Pay ${money(due.amount_cents)} · ${esc(due.title)}`}</span></button>`;
  } else if (st === "storyboard") {
    // the same review for a storyboard (frames) or a location (reference images of the building)
    const sb = media.storyboard, loc = sb.purpose === "location";
    h = loc ? "Your location is ready." : "Your storyboard is ready.";
    cta = heroButton("pen", loc ? "Review the location" : "Review your storyboard", `${plural(sb.count, loc ? "image" : "frame")} · approve it or request changes`, 'data-act="storyboard"');
  } else if (st === "boardNotes") {
    h = "Your notes are with Nelson.";
    const what = media.storyboard.purpose === "location" ? "images" : "frames";
    cta = heroAside(`He's going over the ${what} you flagged. Updated ${what} will show up on this page.`);
  } else if (st === "boardApproved" && media.storyboard.purpose === "location") {
    h = "Location approved.";
    cta = heroAside("Nelson is updating your storyboard in this building. It will show up on this page.");
  } else if (st === "boardApproved") {
    h = "Storyboard approved.";
    // next is the deposit: straight to the invoice when Nelson has added its link (HoneyBook)
    cta = media.storyboard.payUrl
      ? heroButton("card", "Pay your deposit", "On HoneyBook · production starts once it's paid", 'data-act="deposit"')
      : heroAside("Next is your deposit. Nelson will send your invoice, and production starts once it's paid.");
  } else if (st === "picking") {
    h = "Pick your favorites.";
    const pr = media.proof;
    cta = heroButton("arrow-down", "Start picking", `${plural(pr.count, "proof")} · ${pr.limit != null ? `pick up to ${pr.limit}` : "pick the ones you want edited"}`, 'data-act="pick"');
  } else if (st === "sign") {
    h = "Your contract is ready.";
    const c = data.contracts.find((x) => x.status === "sent");
    cta = heroButton("pen", "Review and sign", c.title, 'data-act="sign"');
  } else if (st === "pay") {
    const inv = unpaid()[0];
    h = isExtras(inv) ? "Lock in your extra edits."
      : inv.kind === "deposit" && noShoot(p) ? "Your deposit is ready."
      : inv.kind === "deposit" && !shootPassed(p) ? "Lock in your date."
      : ["new", "quoted"].includes(p.status) ? "Your quote is ready." : "Your invoice is ready.";
    cta = heroButton("card", `Pay ${money(inv.amount_cents)}`, `${inv.title}${inv.due_date ? ` · Due ${shortDate(inv.due_date)}` : ""}`, `data-pay="${esc(inv.id)}"`);
  } else if (st === "editing") {
    h = "Your picks are in.";
    cta = heroAside("Nelson is editing your picks. Your finished photos will show up on this page.");
  } else if (st === "files") {
    h = "Your files are ready.";
    cta = heroButton("link", "Open your files", plural(data.files.filter((x) => safeUrl(x.url)).length, "link"), 'data-act="files"');
  } else if (st === "booked") {
    h = "You're booked.";
    if (p.event_date) {
      cta = `<div class="hero-when">
        <span class="eyebrow">Shoot day</span>
        <strong>${esc(shortDate(p.event_date))}${p.event_time ? ` · ${esc(p.event_time)}` : ""}</strong>
      </div>`;
    }
  } else if (st === "edit") {
    h = "In the edit.";
    cta = heroAside(photoWork ? "Nelson is working on your photos. Your proofs will show up on this page."
      : "Nelson is working on your edit. It will show up on this page when it's done.");
  } else if (st === "delivered") {
    h = "Your project is delivered.";
    if (media && media.error) cta = heroAside("Your photos didn't load just now.", `<button class="btn btn-line" type="button" data-act="reload">Try again</button>`);
  } else if ((st === "quoted" || st === "new") && quotes.some(q => q.status === "sent")) {
    h = "Your quote is ready.";
    cta = heroButton("pen", "Review your quote", "Review the scope and price, then approve it in your project details", 'data-act="quote"');
  } else if ((st === "quoted" || st === "new") && quotes.some(q => q.status === "accepted")) {
    h = "Your quote is approved.";
    cta = heroAside("Nelson will confirm the agreement, deposit and date with you.");
  } else if (st === "quoted") {
    h = "Your quote is on the way.";
    cta = heroAside("When Nelson sends it, you can review and pay it right here.");
  } else if (st === "closed") {
    h = "This project is closed.";
  } else {
    h = "We got your request.";
    cta = heroAside("Your quote will show up on this page. Questions in the meantime? Message Nelson.");
  }
  const eyebrow = firstName(p) ? `${RETURNING ? "Welcome back" : "Welcome"}, ${firstName(p)}` : (RETURNING ? "Welcome back" : "Welcome");
  const title = p.title || `${p.client_name} · ${SERVICES[p.service] || "Project"}`;
  const status = STATUS_LABEL[p.status] || p.status;
  const key = [st, h, cta, eyebrow, title, status, p.status].join("|");
  // never rebuild mid-download or mid-checkout: the busy button would reset
  if (key === heroKey || $("#heroCta [aria-busy], #heroCta [disabled]")) return;
  heroKey = key;
  $("#eyebrow").textContent = eyebrow;
  $("#headline").textContent = h;
  $("#pTitle").textContent = title;
  $("#pStatus").textContent = status;
  $("#pStatus").dataset.status = p.status;
  $("#heroCta").innerHTML = cta;
  $("#heroCta").hidden = !cta;
  $("#heroCta").classList.toggle("is-aside", cta.includes("hero-aside"));
  renderTracker(p);

  const ready = st === "ready";
  const board = ["storyboard", "boardNotes", "boardApproved"].includes(st);
  const about = ready ? (media.finals && vids ? "your photos and video" : media.finals ? "your photos" : "your video") : board ? (media.storyboard.purpose === "location" ? "your location" : "your storyboard") : "your project";
  $("#helpH").textContent = ready ? "Need a change?" : "Got a question?";
  $("#helpP").textContent = `Send Nelson a message about ${about}.`;
}

function heroButton(ic, label, note, attrs) {
  return `<button class="btn btn-gold btn-xl" type="button" ${attrs}>${icon(ic)}<span class="label" aria-live="polite">${esc(label)}</span></button>
    ${note ? `<span class="hero-note">${esc(note)}</span>` : ""}`;
}
function heroAside(text, extra = "") {
  return `<p class="hero-aside">${esc(text)}</p>${extra}`;
}

function renderTracker(p) {
  const idx = PIPELINE.indexOf(p.status);
  const done = p.status === "delivered";
  $("#tracker").innerHTML = PIPELINE.map((s, i) => {
    const state = idx < 0 ? "todo" : i < idx || (done && i === idx) ? "done" : i === idx ? "now" : "todo";
    const said = state === "done" ? "done" : state === "now" ? "current step" : "not yet";
    return `<li class="tk ${state}"${state === "now" ? ' aria-current="step"' : ""}>
      <span class="tk-dot">${state === "done" ? icon("check") : ""}</span>
      <span class="tk-label">${PIPE_LABEL[s]}<span class="vh">, ${said}</span></span>
      ${i < PIPELINE.length - 1 ? `<span class="tk-line${i < idx ? " on" : ""}" aria-hidden="true"></span>` : ""}
    </li>`;
  }).join("");
}

function renderRail() {
  const p = data.project;
  const when = p.event_date ? `${longDate(p.event_date)}${p.event_time && !shootPassed(p) ? ` · ${p.event_time}` : ""}` : "To be set";
  const rows = [["camera", "Service", esc(serviceName(p))]];
  // an AI or storyboard-first project has no shoot day: no "To be set" for something that won't happen
  if (!noShoot(p)) rows.push(["calendar", "Shoot date", esc(when)]);
  // after the shoot the street address is noise here (Project details keeps it): "…, Dallas, TX 75201" → "Dallas, TX"
  const loc = p.location && shootPassed(p) ? cityOf(p.location) : p.location;
  if (loc) rows.push(["pin", "Location", esc(loc)]);
  (data.invoices || []).slice(0, 3).forEach((inv) => {
    rows.push(["card", esc(inv.title), `<span class="amt">${money(inv.status === "paid" ? received(inv) : inv.amount_cents)}</span>${chip(inv)}`]);
  });
  $("#railFacts").innerHTML = rows.map(([ic, k, v]) =>
    `<li>${icon(ic, "fact-ico")}<div><span class="fact-k">${k}</span><span class="fact-v">${v}</span></div></li>`).join("");
}

function chip(inv) {
  return inv.status === "paid" ? `<span class="chip chip-paid">Paid</span>`
    : processing(inv) ? `<span class="chip chip-due">Processing</span>`
    : `<span class="chip chip-due">Due</span>`;
}

function renderDetails() {
  const p = data.project;
  const shot = shootPassed(p);
  // once the shoot day has passed, an unfilled call time or location is noise, not "to be set"
  const ns = noShoot(p);
  const rows = [
    ["Service", serviceName(p)],
    ["Shoot date", p.event_date ? day(p.event_date, { weekday: "long", month: "long", day: "numeric", year: "numeric" }) : ns ? "" : "To be set"],
    ["Call time", p.event_time || (shot || ns ? "" : "To be set")],
    ["Location", p.location || (shot || ns ? "" : "To be set")],
    ["Status", STATUS_LABEL[p.status] || p.status],
    ["Project number", p.id.slice(0, 8).toUpperCase()],
  ].filter(([, v]) => v);
  $("#pDetails").innerHTML = rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("");
}

function renderInvoices() {
  const p = data.project;
  const inv = data.invoices || [];
  // booked or later with nothing billed here (paid another way): no Invoices tab at all
  const hide = !inv.length && ["booked", "in_production", "delivered", "archived", "lost"].includes(p.status);
  $("#tab-invoices").hidden = hide;
  if (hide && currentTab() === "invoices") selectTab("photos");
  const box = $("#pInvoices");
  // rebuild only on change (the poll would drop keyboard focus), and never under a Pay mid-request
  const key = JSON.stringify(inv.map((i) => [i.id, i.status, i.amount_cents, i.due_date, i.title, i.paid_amount_cents, processing(i)])) + p.status + JSON.stringify(billing);
  if (key === lastInvKey || box.querySelector("[data-pay][disabled]")) return;
  lastInvKey = key;
  const paying = sessionStore.getItem("bk_paying");
  box.innerHTML = inv.length ? inv.map((i) => {
    if (i.status === "paid" && i.id === paying) sessionStore.removeItem("bk_paying");
    const lines = (i.line_items || []).map((li) => esc(li.title || li.label)).filter(Boolean).join(" · ") || (i.kind === "deposit" ? "Booking deposit" : "");
    return `<div class="inv">
      ${icon("card", "fact-ico")}
      <div class="inv-main">
        <b>${esc(i.title)}</b>
        ${lines ? `<small>${lines}</small>` : ""}
        <small>${i.status === "paid" && i.paid_at ? `Paid ${new Date(i.paid_at).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}`
          : i.due_date ? `Due ${longDate(i.due_date)}` : ""}</small>
      </div>
      <div class="inv-side">
        <span class="amt">${money(i.status === "paid" ? received(i) : i.amount_cents)}</span>
        ${i.status === "paid" || processing(i) ? chip(i) : `<button class="btn btn-gold" type="button" data-pay="${esc(i.id)}"><span class="label">${billing?.billing_provider === "honeybook" ? "Pay in HoneyBook" : billing?.billing_provider === "unassigned" ? "Contact Nelson to pay" : "Pay now"}</span></button>`}
      </div>
    </div>`;
  }).join("") : `<div class="empty empty-sm">${icon("card", "empty-ico")}<p>${closed(p)
      ? "There are no invoices on this project."
      : "No invoices yet. When Nelson sends your quote, it shows up here and you can pay it in a tap."}</p></div>`;
}

function renderContracts() {
  const contracts = data.contracts || [];
  $("#contractsBlock").hidden = !contracts.length;
  // rebuild only when the set or a status changes, so the poll never wipes a half-typed signature
  const key = contracts.map((c) => `${c.id}:${c.status}`).join("|");
  if (!contracts.length || key === lastCtKey) return;
  lastCtKey = key;
  const signedOn = (iso) => (iso ? new Date(iso).toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "long", day: "numeric", year: "numeric" }) : "");
  $("#pContracts").innerHTML = contracts.map((c) => `
    <div class="ct">
      <div class="ct-head">
        <b>${esc(c.title)}</b>
        ${c.status === "signed" ? `<span class="chip chip-paid">Signed</span>` : `<span class="chip chip-due">Needs your signature</span>`}
      </div>
      <div class="ct-doc" tabindex="0" aria-label="${esc(c.title)}, full contract text">${esc(c.body)}</div>
      ${c.status === "signed"
        ? `<p class="ct-signed">${icon("check")}Signed by ${esc(c.signer_name || "")} on ${signedOn(c.signed_at)}</p>`
        : c.status !== "sent" ? ""
        : `<form class="ct-sign" data-sign-form="${esc(c.id)}">
          <div class="field">
            <label for="sig-name-${esc(c.id)}">Type your full legal name</label>
            <input id="sig-name-${esc(c.id)}" data-sig-name autocomplete="name" maxlength="120" required>
          </div>
          <label class="ct-agree" for="sig-agree-${esc(c.id)}">
            <input type="checkbox" id="sig-agree-${esc(c.id)}" data-sig-agree required>
            <span>I agree that typing my name here is my electronic signature</span>
          </label>
          <button class="btn btn-gold" type="submit" disabled><span class="label">Sign contract</span></button>
          <p class="form-err" role="alert" hidden></p>
        </form>`}
    </div>`).join("");
}

function renderFiles() {
  const files = (data.files || []).filter((f) => safeUrl(f.url)); // only real web links, never javascript: and friends
  $("#filesBlock").hidden = !files.length;
  const key = JSON.stringify(files.map((f) => [f.url, f.label]));
  if (key === lastFilesKey) return;
  lastFilesKey = key;
  $("#pFiles").innerHTML = files.map((f) => `
    <a class="link-row" href="${esc(f.url)}" target="_blank" rel="noopener">
      ${icon("link", "fact-ico")}<span>${esc(f.label)}</span>${icon("out")}
    </a>`).join("");
}

/* messages: the thread only grows, so new ones are appended (a log, not a re-read of the whole chat) */
const msgHTML = (m) => `
    <div class="msg ${m.sender === "studio" ? "them" : "me"}">
      <p class="msg-body">${esc(m.body)}</p>
      <time datetime="${esc(m.created_at)}">${m.sender === "studio" ? "Nelson" : "You"} · ${new Date(m.created_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>
    </div>`;
const msgId = (m) => m.id || m.created_at;
const SEEN_KEY = `bk_seen_${PID}`;
const lastStudio = () => (data.messages || []).filter((m) => m.sender === "studio").map((m) => m.created_at).sort().pop() || "";

function renderMessages() {
  const msgs = data.messages || [];
  const key = msgs.map(msgId).join("|");
  if (key !== lastMsgKey) {
    const scroll = $("#chatScroll");
    const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
    if (lastMsgKey && key.startsWith(lastMsgKey + "|")) {
      const have = lastMsgKey.split("|").length;
      scroll.insertAdjacentHTML("beforeend", msgs.slice(have).map(msgHTML).join(""));
    } else {
      scroll.innerHTML = msgs.length ? msgs.map(msgHTML).join("")
        : `<div class="empty empty-sm">${icon("chat", "empty-ico")}<p>No messages yet. Ask Nelson anything about your project.</p></div>`;
    }
    if (atBottom || !lastMsgKey) scroll.scrollTop = scroll.scrollHeight;
    lastMsgKey = key;
  }
  // a dot on the tab when Nelson has written since they last looked
  const latest = lastStudio();
  if (!store.get(SEEN_KEY)) store.set(SEEN_KEY, latest); // first visit: what's here now counts as seen
  if (currentTab() === "messages") store.set(SEEN_KEY, latest);
  const unread = latest && latest > (store.get(SEEN_KEY) || "");
  $("#tab-messages").classList.toggle("has-new", !!unread);
  $("#msgDot").textContent = unread ? ", new message from Nelson" : "";
}

// a project whose only media is a storyboard: the first tab says so
function storyboardTab() {
  if (!media || !media.storyboard || media.delivered || media.proof || media.picksSent) return;
  const t = $("#tab-photos");
  t.setAttribute("aria-label", "Storyboard");
  $(".t-long", t).textContent = "Storyboard";
  $(".t-short", t).textContent = "Storyboard";
}

/* ---------------- paid banner ---------------- */
function paidBanner() {
  if (!JUST_PAID) return;
  const inv = (data.invoices || []).find((i) => i.id === sessionStore.getItem("bk_paying"));
  $("#paidText").textContent = inv && media && media.unlock && media.unlock.invoiceId === inv.id
    ? (media.unlock.held
      ? "Payment received, thank you. Your final video will be ready to download below in a few seconds, and your receipt is on its way to your email."
      : "Payment received, thank you. Your final video is below, ready to download, and your receipt is on its way to your email.")
    : inv && isExtras(inv)
    ? "Payment received. Your extra edits are locked in, and your receipt is on its way to your email."
    : inv && inv.kind === "deposit" && noShoot(data.project)
    ? "Payment received. Your deposit is in, so production can start. Your receipt is on its way to your email."
    : inv && inv.kind === "deposit"
    ? "Payment received. Your date is locked in, and your receipt is on its way to your email."
    : "Payment received. Thank you! Your receipt is on its way to your email.";
  $("#paidBanner").hidden = false;
  // a reload shouldn't keep thanking them
  params.delete("paid");
  history.replaceState(null, "", `${location.pathname}?${params}${location.hash}`);
}

/* ---------------- tabs ---------------- */
const currentTab = () => ($(".tab[aria-selected='true']") || {}).dataset?.tab;
const tabOk = (t) => TABS.includes(t) && !$(`#tab-${t}`).hidden;

function initialTab() {
  const want = location.hash.slice(1);
  if (tabOk(want)) return want;
  const st = stage();
  const hasMedia = !!$("#galleryRoot .g-block");
  if (st === "pay" && tabOk("invoices")) return "invoices";
  if (st === "sign") return "details";
  if (["ready", "picking", "editing", "files", "delivered", "storyboard", "boardNotes", "boardApproved"].includes(st) || hasMedia) return "photos";
  return "details";
}

function selectTab(name, { focus = false } = {}) {
  if (!tabOk(name)) name = "photos";
  $$(".tab").forEach((t) => {
    const on = t.dataset.tab === name;
    t.setAttribute("aria-selected", on ? "true" : "false");
    t.tabIndex = on ? 0 : -1;
  });
  TABS.forEach((t) => { $(`#panel-${t}`).hidden = t !== name; });
  if (location.hash.slice(1) !== name) history.replaceState(null, "", `#${name}`);
  if (focus) $(`#tab-${name}`).focus();
  if (name === "messages") {
    const s = $("#chatScroll");
    s.scrollTop = s.scrollHeight;
    if (data) renderMessages(); // clears the new-message dot
  }
}

$(".tabs").addEventListener("click", (e) => {
  const t = e.target.closest(".tab");
  if (t) selectTab(t.dataset.tab);
});
$(".tabs").addEventListener("keydown", (e) => {
  const tabs = $$(".tab").filter((t) => !t.hidden);
  const i = tabs.indexOf(document.activeElement);
  if (i < 0) return;
  let j = null;
  if (e.key === "ArrowRight") j = (i + 1) % tabs.length;
  else if (e.key === "ArrowLeft") j = (i - 1 + tabs.length) % tabs.length;
  else if (e.key === "Home") j = 0;
  else if (e.key === "End") j = tabs.length - 1;
  if (j == null) return;
  e.preventDefault();
  selectTab(tabs[j].dataset.tab, { focus: true });
});
window.addEventListener("hashchange", () => { const t = location.hash.slice(1); if (tabOk(t) && t !== currentTab()) selectTab(t); });

// switch tab, then bring the panel (or one thing in it) into view
function goTo(tab, target) {
  selectTab(tab);
  const el = target || $(`#panel-${tab}`);
  requestAnimationFrame(() => el.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }));
}

function openMessages() {
  closeMenu();
  goTo("messages", $(".tabs"));
  $("#chatInput").focus({ preventScroll: true });
}

/* ---------------- hero + page actions ---------------- */
document.addEventListener("click", (e) => {
  if (e.target.closest("[data-open-messages]")) { openMessages(); return; }
  const act = e.target.closest("#heroCta [data-act]");
  if (!act) return;
  const a = act.dataset.act;
  if (a === "download" && media && media.finals) Promise.resolve(media.finals.download(act)).then(renderHero);
  else if (a === "pick" && media && media.proof) goTo("photos", media.proof.el);
  else if (a === "storyboard" && media && media.storyboard) goTo("photos", media.storyboard.el);
  else if (a === "deposit" && media && media.storyboard && media.storyboard.payUrl) location.assign(media.storyboard.payUrl);
  else if (a === "video") goTo("photos", $("#galleryRoot .g-block[data-kind='video']"));
  else if (a === "sign") goTo("details", $("#contractsBlock"));
  else if (a === "files") goTo("photos", $("#filesBlock"));
  else if (a === "reload") location.reload();
});

/* ---------------- account menu ---------------- */
const whoBtn = $("#whoBtn"), whoMenu = $("#whoMenu");
function closeMenu(refocus) {
  if (whoMenu.hidden) return;
  whoMenu.hidden = true;
  whoBtn.setAttribute("aria-expanded", "false");
  if (refocus) whoBtn.focus();
}
whoBtn.addEventListener("click", () => {
  const open = whoMenu.hidden;
  whoMenu.hidden = !open;
  whoBtn.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) whoMenu.querySelector("button, a").focus();
});
document.addEventListener("click", (e) => { if (!e.target.closest(".who")) closeMenu(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !whoMenu.hidden) closeMenu(true); });
whoMenu.addEventListener("focusout", (e) => { if (!e.relatedTarget || !e.relatedTarget.closest(".who")) closeMenu(); });

/* ---------------- pay ---------------- */
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-pay]");
  if (!btn) return;
  const label = btn.querySelector(".label") || btn;
  if(billing?.billing_provider === "unassigned") { selectTab("messages"); $("#chatInput").focus(); label.textContent="Contact Nelson to pay"; return; }
  const was = label.textContent;
  btn.dataset.was = was;
  btn.disabled = true;
  label.textContent = billing?.billing_provider === "honeybook" ? "Opening HoneyBook…" : "Opening checkout…";
  sessionStore.setItem("bk_paying", btn.dataset.pay);
  try {
    const res = await fetch(`${BK.FUNCTIONS_BASE}/bk-create-checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invoice_id: btn.dataset.pay, token: TOKEN }),
    });
    const out = await res.json();
    if (out.url && checkoutUrl(out.url)) { location.href = out.url; return; }
    if (out.error === "already_paid") { label.textContent = "Already paid"; refresh(); return; }
    label.textContent = out.error === "payments_not_configured" || out.error === "billing_provider_required" ? "Payment details need confirming. Message Nelson."
      : out.error === "external_payment_required" ? "Ask Nelson for your HoneyBook invoice link."
      : /expired|booking_unavailable/.test(out.error || "") ? "This date hold expired. Message Nelson before paying." : "Try again";
  } catch (_) {
    label.textContent = "Try again";
  }
  btn.disabled = false;
  setTimeout(() => { if (!btn.disabled) label.textContent = was; }, 4000);
});
// Back from checkout can restore this page from cache with the button still saying "Opening checkout…"
window.addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  $$("[data-pay][disabled]").forEach((b) => { b.disabled = false; (b.querySelector(".label") || b).textContent = b.dataset.was || "Pay now"; });
  heroKey = ""; lastInvKey = null;
  if (data) { renderHero(); renderInvoices(); }
});

/* ---------------- messages ---------------- */
const coarse = matchMedia("(pointer: coarse)");
$("#chatForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#chatInput");
  const btn = $("#chatForm button[type=submit]");
  const body = input.value.trim();
  if (!body || btn.disabled) return;
  btn.disabled = true;
  $("#chatErr").hidden = true;
  try {
    await BK.rpc("bk_portal_send", { p_project: PID, p_token: TOKEN, p_body: body });
    input.value = "";
    await refresh();
    const s = $("#chatScroll");
    s.scrollTop = s.scrollHeight;
  } catch (_) {
    $("#chatErr").hidden = false; // the text stays in the box so they can retry
  }
  btn.disabled = false;
});
$("#chatInput").addEventListener("keydown", (e) => {
  // keyboards with a real Enter send; on phones Return adds a line and the button sends
  if (e.key === "Enter" && !e.shiftKey && !coarse.matches && !e.isComposing) {
    e.preventDefault();
    $("#chatForm").requestSubmit();
  }
});

/* ---------------- sign contracts (listeners on the static container survive re-renders) ---------------- */
const pContracts = $("#pContracts");
const syncSignBtn = (form) => {
  const name = form.querySelector("[data-sig-name]").value.trim();
  const agree = form.querySelector("[data-sig-agree]").checked;
  form.querySelector("button[type=submit]").disabled = !(name && agree);
};
const onFieldChange = (e) => { const f = e.target.closest("form[data-sign-form]"); if (f) syncSignBtn(f); };
pContracts.addEventListener("input", onFieldChange);
pContracts.addEventListener("change", onFieldChange);
pContracts.addEventListener("submit", async (e) => {
  const form = e.target.closest("form[data-sign-form]");
  if (!form) return;
  e.preventDefault();
  const btn = form.querySelector("button[type=submit]");
  const label = btn.querySelector(".label");
  const err = form.querySelector(".form-err");
  const name = form.querySelector("[data-sig-name]").value.trim();
  if (!name || !form.querySelector("[data-sig-agree]").checked || btn.disabled) return;
  btn.disabled = true;
  label.textContent = "Signing…";
  err.hidden = true;
  try {
    const out = await BK.rpc("bk_portal_sign_contract", { p_project: PID, p_token: TOKEN, p_contract: form.dataset.signForm, p_signer_name: name });
    if (!out || out.ok !== true) throw new Error((out && out.error) || "sign_failed");
    label.textContent = "Signed";
    await refresh(); // pulls the signed state and re-renders the contract
  } catch (_) {
    btn.disabled = false;
    label.textContent = "Sign contract";
    err.textContent = "Your signature didn't go through. Give it another try, or message Nelson and he'll sort it out.";
    err.hidden = false;
  }
});


/* CRM quotes: token-scoped, version-bound approval; no client messages are sent here. */
async function loadCrmPortal() {
  const [q,b] = await Promise.allSettled([
    BK.rpc("bk_crm_portal_quotes", {p_project:PID,p_token:TOKEN}),
    BK.rpc("bk_crm_portal_billing", {p_project:PID,p_token:TOKEN}),
  ]);
  if(q.status === "fulfilled" && Array.isArray(q.value?.rows)) { quotes=q.value.rows; quoteError=""; }
  else quoteError="Your quote couldn't load. Try again to see the latest version.";
  if(b.status === "fulfilled" && b.value?.billing_provider) {
    billing=b.value;
    for(const inv of data?.invoices || []) { const paid=billing.paid_amounts?.find(p=>p.id===inv.id); if(paid) inv.paid_amount_cents=paid.paid_amount_cents; }
  }
}
function renderQuotes() {
  const block=$("#quotesBlock"), box=$("#pQuotes");
  if(!block || !box) return;
  block.hidden=!quotes.length && !quoteError;
  const key=JSON.stringify([quotes,quoteError]);
  if(key===lastQuoteKey || quoteBusy) return;
  lastQuoteKey=key;
  if(quoteError) { box.innerHTML=`<p role="status">${esc(quoteError)}</p><button class="btn btn-line" type="button" data-quotes-retry>Try again</button>`; return; }
  const today=new Intl.DateTimeFormat("en-CA",{timeZone:"America/Chicago",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
  box.innerHTML=quotes.map(q=>{
    const expired=q.valid_until && q.valid_until<today;
    const open=q.status==="sent" && !expired;
    return `<article class="ct quote-document">
      <div class="ct-head"><b>${esc(q.title)}</b><span class="chip ${q.status==="accepted"?"chip-paid":"chip-due"}">${esc(expired && q.status==="sent"?"Expired":q.status)}</span></div>
      <dl class="quote-lines">${q.lines.map(l=>`<div><dt>${esc(l.description)} <small>(${l.quantity} × ${money(l.unit_cents)})</small></dt><dd>${money(Math.round(l.quantity*l.unit_cents))}</dd></div>`).join("")}</dl>
      <p class="quote-total">Total <strong>${money(q.total_cents)}</strong></p>
      ${q.notes?`<p class="quote-notes">${esc(q.notes)}</p>`:""}
      ${q.valid_until?`<p>Valid through ${longDate(q.valid_until)}</p>`:""}
      ${q.status==="accepted"?`<p class="ct-signed">Approved by ${esc(q.accepted_by)} on ${new Date(q.accepted_at).toLocaleDateString("en-US",{timeZone:"America/Chicago"})}</p>`:""}
      ${expired && q.status==="sent"?`<p>Please ask Nelson for an updated quote.</p>`:""}
      ${open?`<form class="ct-sign" data-quote-form="${esc(q.id)}" data-version="${esc(q.version)}">
        <div class="field"><label for="quote-name-${esc(q.id)}">Your full name</label><input id="quote-name-${esc(q.id)}" name="signer" autocomplete="name" maxlength="120" required></div>
        <label class="ct-agree"><input type="checkbox" name="agree" required><span>I approve the scope and price shown above. The date is confirmed after the required agreement and deposit.</span></label>
        <button type="submit" class="btn btn-gold">Approve quote</button><p class="form-err" role="alert" hidden></p>
      </form>
      <details class="quote-decline"><summary>Decline this quote</summary><form data-quote-decline="${esc(q.id)}" data-version="${esc(q.version)}"><label>Note for Nelson (optional)<textarea name="note" maxlength="2000" rows="2"></textarea></label><button type="submit" class="btn btn-line">Confirm decline</button><p class="form-err" role="alert" hidden></p></form></details>`:""}
    </article>`;
  }).join("");
}
document.addEventListener("click",async e=>{
  if(e.target.closest("[data-quotes-retry]")) { await loadCrmPortal(); lastQuoteKey=""; renderQuotes(); }
  if(e.target.closest('[data-act="quote"]')) { selectTab("details"); $("#quotesBlock")?.scrollIntoView({block:"start"}); }
});
document.addEventListener("submit",async e=>{
  const form=e.target.closest("[data-quote-form],[data-quote-decline]");
  if(!form) return;
  e.preventDefault(); if(quoteBusy || !form.reportValidity()) return;
  quoteBusy=true; const btn=form.querySelector('button[type="submit"]'), message=form.querySelector('[role="alert"]');
  btn.disabled=true; message.hidden=true;
  const accept=!!form.dataset.quoteForm;
  try {
    const args={p_project:PID,p_token:TOKEN,p_quote:form.dataset.quoteForm || form.dataset.quoteDecline,p_version:form.dataset.version};
    if(accept) args.p_signer=form.elements.signer.value.trim(); else args.p_note=form.elements.note.value.trim();
    const result=await BK.rpc(accept?"bk_crm_accept_quote":"bk_crm_decline_quote",args);
    if(!result?.ok) throw Error("quote_not_saved");
    await loadCrmPortal(); quoteBusy=false; lastQuoteKey=""; heroKey=""; renderQuotes(); renderHero();
  } catch(error) {
    message.textContent=/expired/i.test(error.message)?"This quote has expired. Ask Nelson for an updated version.":/changed|not_found/i.test(error.message)?"This quote changed. Reload the page to review the latest version.":"That didn't save. Your information is still here. Try again.";
    message.hidden=false; btn.disabled=false; quoteBusy=false;
  }
});
