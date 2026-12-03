// bk-media — client gateway to project galleries (proofing, finals, video).
// Access is granted three ways, all validated here with the service role:
//   1. project token  : body { project_id, token } matches bk_projects.access_token
//   2. client login    : Authorization bearer JWT whose email matches client_email
//   3. staff           : Authorization bearer JWT whose profile.role is admin/employee
// verify_jwt is OFF so the token path works for clients who never logged in.
// Deployed to Supabase project pgqdmnmessbbzyszjfvr.
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

const BUCKET = "project-media";
const SIGN_TTL = 60 * 60 * 2; // 2h

const svc = () =>
  createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

async function resolveAccess(req: Request, body: any, db: ReturnType<typeof svc>) {
  if (body.project_id && body.token) {
    const { data } = await db
      .from("bk_projects").select("id")
      .eq("id", body.project_id).eq("access_token", body.token).maybeSingle();
    if (data) return { staff: false, projectIds: new Set<string>([data.id]) };
  }
  const auth = req.headers.get("Authorization") || "";
  const jwt = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  // Only treat the bearer as a user session if it is shaped like a JWT (header.payload.sig).
  // The publishable key (sb_publishable_…) and legacy anon key are NOT user sessions and
  // must never be run through getUser as if they were.
  const looksLikeJwt = jwt.split(".").length === 3;
  if (looksLikeJwt) {
    const anon = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!);
    const { data: u } = await anon.auth.getUser(jwt);
    const user = u?.user;
    if (user) {
      const { data: prof } = await db.from("profiles").select("role").eq("id", user.id).maybeSingle();
      if (prof && (prof.role === "admin" || prof.role === "employee")) {
        return { staff: true, projectIds: null as Set<string> | null };
      }
      const email = (user.email || "").toLowerCase();
      if (email) {
        const { data: projs } = await db.from("bk_projects").select("id").eq("client_email", email);
        return { staff: false, projectIds: new Set<string>((projs || []).map((p: any) => p.id)) };
      }
    }
  }
  return { staff: false, projectIds: new Set<string>() };
}

// Grid thumbnails live next to the original under a thumbs/ folder (same file name).
// Older uploads have none; the client falls back to the full image.
const thumbPath = (p: string) => p.replace(/([^/]+)$/, "thumbs/$1");
// A video held until its balance is paid plays a watermarked copy kept under preview/ (same file name).
const previewPath = (p: string) => p.replace(/([^/]+)$/, "preview/$1");
// Once Nelson closes the preview, only a still is left: preview/<name>.jpg (none = a plain dark frame).
const posterPath = (p: string) => previewPath(p).replace(/\.[^./]+$/, "") + ".jpg";

// Tie the actual HTTP cache key to the entitled object revision, not merely
// the player metadata. Storage may reuse a signed URL for an overwritten path.
export function withVideoAssetNonce(url: string | null, assetKey: string | null): string | null {
  if (!url || !assetKey) return url;
  const versioned = new URL(url);
  versioned.searchParams.set("cacheNonce", assetKey);
  return versioned.href;
}

// Batch-sign: one storage call for every inline URL and one for every thumb,
// instead of one call per item (a 400-photo proofing gallery would be 800+ calls).
// Items in a held gallery sign only their preview: the original never leaves storage before it's paid,
// and a missing preview comes back as no link at all, never the original. A closed preview signs no video:
// its still goes out as the thumb.
async function signItems(db: ReturnType<typeof svc>, items: any[], kindByGallery: Record<string, string>, held: Set<string>, closed: Set<string>, bindings: Map<string, any>) {
  if (!items.length) return [];
  const bucket = db.storage.from(BUCKET);
  const paths = items.map((it) => closed.has(it.gallery_id) ? posterPath(it.storage_path)
    : held.has(it.gallery_id) ? previewPath(it.storage_path) : it.storage_path);
  const [inline, thumbs] = await Promise.all([
    bucket.createSignedUrls(paths, SIGN_TTL),
    bucket.createSignedUrls(paths.map(thumbPath), SIGN_TTL),
  ]);
  // match results by path (missing thumbs come back as per-path errors, not a failed batch)
  const byPath = (r: any) => new Map<string, string | null>((r.data || []).map((d: any) => [d.path, d.signedUrl || null]));
  const inlineBy = byPath(inline), thumbBy = byPath(thumbs);
  return Promise.all(items.map(async (it, i) => {
    // proofs are for picking and storyboards are for reviewing (the frames are Nelson's); finals + video keep a named download link
    let download_url: string | null = null;
    const kind = kindByGallery[it.gallery_id];
    const binding = bindings.get(it.id);
    const assetKey: string | null = kind === "video" && !closed.has(it.gallery_id)
      ? (held.has(it.gallery_id) ? binding?.preview_key : binding?.clean_key) ?? null
      : null;
    const inlineUrl = closed.has(it.gallery_id) ? null : inlineBy.get(paths[i]) ?? null;
    if ((kind === "final" || kind === "video") && !held.has(it.gallery_id)) {
      const dl = await bucket.createSignedUrl(it.storage_path, SIGN_TTL, { download: it.filename || "download" });
      const signedDownload = dl.data?.signedUrl || null;
      download_url = kind === "video"
        ? withVideoAssetNonce(signedDownload, assetKey)
        : signedDownload;
    }
    return {
      id: it.id, gallery_id: it.gallery_id, filename: it.filename, content_type: it.content_type,
      size_bytes: it.size_bytes, sort: it.sort, selected: it.selected,
      meta: it.meta || {}, client_note: it.client_note ?? null,
      url: kind === "video" ? withVideoAssetNonce(inlineUrl, assetKey) : inlineUrl,
      thumb_url: (closed.has(it.gallery_id) ? inlineBy.get(paths[i]) : thumbBy.get(thumbPath(paths[i]))) ?? null,
      download_url,
      // The review UI binds to this exact entitled player, never merely an item ID.
      media_revision: kind === "video" ? binding?.media_revision ?? null : null,
      asset_key: assetKey,
    };
  }));
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }

  const db = svc();
  const access = await resolveAccess(req, body, db);
  const allow = (pid: string) => access.staff || (access.projectIds?.has(pid) ?? false);
  // the storyboard functions refuse with a code; anything else is a real failure
  const rpcError = (error: { message?: string }) => {
    const code = /\b(not_found|locked|superseded|already_submitted|outcome_changed|empty)\b/.exec(error.message || "")?.[1];
    if (!code) throw new Error(error.message || "rpc_failed");
    return json({ error: code }, code === "not_found" ? 404 : 409);
  };

  try {
    if (body.action === "list") {
      let pids: string[];
      if (body.project_id) {
        if (!allow(body.project_id)) return json({ error: "not_found" }, 404);
        pids = [body.project_id];
      } else if (access.staff) {
        return json({ error: "project_required" }, 400);
      } else {
        pids = [...(access.projectIds || [])];
      }
      if (!pids.length) return json({ projects: [] });

      const { data: projects } = await db.from("bk_projects")
        .select("id, title, client_name, service, status").in("id", pids);
      const { data: galleries } = await db.from("bk_galleries").select("*").in("project_id", pids).order("created_at");
      const { data: items } = await db.from("bk_gallery_items").select("*")
        .in("project_id", pids).order("sort").order("created_at");
      const kindByGallery: Record<string, string> = {};
      for (const g of galleries || []) kindByGallery[g.id] = g.kind;
      // a video waiting on its balance: the client gets the watermarked preview until that invoice is paid
      // (staff always see the original)
      const unlockIds = [...new Set((galleries || []).map((g: any) => g.unlock_invoice_id).filter(Boolean))];
      const invById = new Map<string, any>();
      if (unlockIds.length) {
        const { data: invs, error } = await db.from("bk_invoices")
          .select("id, project_id, title, amount_cents, status").in("id", unlockIds);
        if (error) throw new Error(error.message); // fail closed: no list beats an unlocked video
        for (const inv of invs || []) invById.set(inv.id, inv);
      }
      // only the gallery's own project's invoice counts; anything else keeps it held with nothing to pay
      const unlockOf = (g: any) => {
        const inv = g.unlock_invoice_id ? invById.get(g.unlock_invoice_id) : null;
        return inv && inv.project_id === g.project_id ? inv : null;
      };
      const held = new Set<string>((galleries || [])
        .filter((g: any) => !access.staff && g.unlock_invoice_id && unlockOf(g)?.status !== "paid")
        .map((g: any) => g.id));
      // closed = Nelson stopped the preview (she's seen it): no video until it's paid
      const closed = new Set<string>((galleries || [])
        .filter((g: any) => held.has(g.id) && g.preview_closed_at).map((g: any) => g.id));
      const bindings = new Map<string, any>();
      if ((galleries || []).some((g: any) => g.kind === "video")) {
        const { data: revisionData, error } = await db.rpc("bk_crm_media_bindings", { p_projects: pids });
        // A binding lookup failure keeps normal media delivery available, but returns
        // no review key, so the UI cannot approve a potentially different player.
        if (!error) for (const binding of revisionData?.rows || []) bindings.set(binding.id, binding);
      }
      const signed = await signItems(db, items || [], kindByGallery, held, closed, bindings);
      const byGallery: Record<string, any[]> = {};
      for (const s of signed) (byGallery[s.gallery_id] ||= []).push(s);

      // a storyboard Nelson is still building (a draft: locked, never reviewed) or one with no frames
      // yet stays out of the client's view, including portal pages cached from before storyboards
      const hidden = (g: any) => !access.staff && g.kind === "storyboard" &&
        ((g.locked && !g.review_outcome) || !(byGallery[g.id] || []).length);
      const out = (projects || []).map((p: any) => ({
        ...p,
        galleries: (galleries || []).filter((g: any) => g.project_id === p.id && !hidden(g)).map((g: any) => ({
          id: g.id, kind: g.kind, title: g.title, selection_limit: g.selection_limit, locked: g.locked,
          review_outcome: g.review_outcome ?? null, reviewed_at: g.reviewed_at ?? null, pay_url: g.pay_url ?? null,
          purpose: g.purpose ?? null,
          // held = the client is watching the preview; unlock = the invoice that releases the original
          held: held.has(g.id),
          preview_closed: closed.has(g.id),
          // payable = it can go through checkout now (a draft or void invoice can't)
          unlock: unlockOf(g) ? (({ id, title, amount_cents, status }) =>
            ({ invoice_id: id, title, amount_cents, paid: status === "paid", payable: status === "sent" }))(unlockOf(g)) : null,
          items: byGallery[g.id] || [],
        })),
      }));
      return json({ projects: out, staff: access.staff });
    }

    if (body.action === "toggle_select") {
      const { data: item } = await db.from("bk_gallery_items")
        .select("id, project_id, gallery_id, selected").eq("id", body.item_id).maybeSingle();
      if (!item || !allow(item.project_id)) return json({ error: "not_found" }, 404);
      const { data: gal } = await db.from("bk_galleries")
        .select("kind, locked, selection_limit").eq("id", item.gallery_id).maybeSingle();
      if (!gal) return json({ error: "not_found" }, 404);
      if (gal.kind !== "proof") return json({ error: "not_selectable" }, 409);
      if (gal.locked) return json({ error: "locked" }, 409);
      const want = body.selected === true;
      if (want && gal.selection_limit != null) {
        const { count } = await db.from("bk_gallery_items")
          .select("id", { count: "exact", head: true })
          .eq("gallery_id", item.gallery_id).eq("selected", true);
        if ((count || 0) >= gal.selection_limit && !item.selected) {
          return json({ error: "limit_reached", limit: gal.selection_limit }, 409);
        }
      }
      await db.from("bk_gallery_items")
        .update({ selected: want, selected_at: want ? new Date().toISOString() : null }).eq("id", item.id);
      return json({ ok: true, selected: want });
    }

    if (body.action === "submit_selections") {
      const { data: gal } = await db.from("bk_galleries")
        .select("id, project_id, kind, locked, title").eq("id", body.gallery_id).maybeSingle();
      if (!gal || !allow(gal.project_id)) return json({ error: "not_found" }, 404);
      if (gal.kind !== "proof") return json({ error: "not_selectable" }, 409);
      // a sent set stays locked until she reopens it (reopen_selections), so one Send = one message
      if (gal.locked) return json({ error: "already_submitted" }, 409);
      const { data: picks } = await db.from("bk_gallery_items").select("filename, sort")
        .eq("gallery_id", gal.id).eq("selected", true).order("sort");
      const n = (picks || []).length;
      if (n === 0) return json({ error: "no_selection" }, 409);
      // lock only if still open (guards a concurrent double-submit race)
      const { data: locked } = await db.from("bk_galleries")
        .update({ locked: true }).eq("id", gal.id).eq("locked", false).select("id");
      if (!locked || !locked.length) return json({ error: "already_submitted" }, 409);
      await db.from("bk_messages").insert({
        project_id: gal.project_id, sender: "client",
        // list the picks by file name so the originals are easy to find for editing
        body: `Selected ${n} image${n === 1 ? "" : "s"} for editing from "${gal.title}". Ready when you are.\n\n` +
          (picks || []).map((p: any) => p.filename || "(unnamed)").join("\n"),
      });
      return json({ ok: true, count: n });
    }

    // she wants to change her sent picks: the set opens again (picks stay checked) and Nelson gets a
    // note to wait for the new list. Sending again locks it and messages him the updated picks.
    if (body.action === "reopen_selections") {
      const { data: gal } = await db.from("bk_galleries")
        .select("id, project_id, kind, locked, title").eq("id", body.gallery_id).maybeSingle();
      if (!gal || !allow(gal.project_id)) return json({ error: "not_found" }, 404);
      if (gal.kind !== "proof") return json({ error: "not_selectable" }, 409);
      // open only if still locked (a double tap or two tabs send one note, not two)
      const { data: opened } = await db.from("bk_galleries")
        .update({ locked: false }).eq("id", gal.id).eq("locked", true).select("id");
      if (opened && opened.length) {
        await db.from("bk_messages").insert({
          project_id: gal.project_id, sender: "client",
          body: `Reopened my picks from "${gal.title}" to make changes. I'll send the updated list when I'm done.`,
        });
      }
      return json({ ok: true });
    }

    // storyboard: the client's change note on one frame (empty clears it). The lock check and the
    // write happen in one database call (bk_storyboard_note), so a note can't land after a review.
    if (body.action === "storyboard_note") {
      const { data: item } = await db.from("bk_gallery_items")
        .select("id, project_id").eq("id", body.item_id).maybeSingle();
      if (!item || !allow(item.project_id)) return json({ error: "not_found" }, 404);
      const note = typeof body.note === "string" ? body.note.slice(0, 4000) : "";
      const { data, error } = await db.rpc("bk_storyboard_note", { p_item: item.id, p_note: note });
      if (error) return rpcError(error);
      return json(data);
    }

    // storyboard: send the review. Notes on any frame = changes; none = approved, decided in the
    // database from what's saved (never trusted from the browser). The lock and Nelson's message are
    // one transaction (bk_storyboard_submit).
    if (body.action === "storyboard_submit") {
      const { data: gal } = await db.from("bk_galleries")
        .select("id, project_id, kind").eq("id", body.gallery_id).maybeSingle();
      if (!gal || !allow(gal.project_id) || gal.kind !== "storyboard") return json({ error: "not_found" }, 404);
      const expect = body.expect === "approved" || body.expect === "changes" ? body.expect : null;
      const expectNotes = Number.isInteger(body.expect_notes) ? body.expect_notes : null;
      const { data, error } = await db.rpc("bk_storyboard_submit", { p_gallery: gal.id, p_expect: expect, p_expect_notes: expectNotes });
      if (error) return rpcError(error);
      return json(data);
    }

    return json({ error: "unknown_action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server_error" }, 500);
  }
});
