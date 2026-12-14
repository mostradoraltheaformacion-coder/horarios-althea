// Althea · enviarJustificante (Cloud Run function, Node 22)
// Envía el ticket (imagen) por WhatsApp con la plantilla aprobada «justificante_pago».
// El token de WhatsApp está en Secret Manager (variable WA_TOKEN); nunca en la app.
const functions = require("@google-cloud/functions-framework");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();

const PNID = process.env.WA_PNID || "1433114436562499";
const PLANTILLA = process.env.WA_PLANTILLA || "justificante_pago";
const IDIOMA = process.env.WA_IDIOMA || "es";
const PL_AVISO = process.env.WA_PL_AVISO || "aviso_clase_cancelada";
const PL_PRE = process.env.WA_PL_PRE || "preinscripcion"; // 14/12/2026: botón con el enlace ?pre=<token>
// Webhook de Meta (12/12/2026): respuestas de las familias y estado de entrega de lo enviado
const VERIFY = process.env.WA_VERIFY || "althea-wh-7Kq29xRm4";
const AUTO = "Hola, este número de Althea Formación solo envía avisos y justificantes, y no recibe mensajes. Para cualquier consulta, escríbenos al WhatsApp del centro: 685 950 732. Gracias.";
const GRAPH = "https://graph.facebook.com/" + (process.env.WA_GRAPH_V || "v23.0");
const MAX_IMG = 4 * 1024 * 1024; // 4 MB

function cors(req, res) {
  const o = req.get("origin") || "";
  if (/^https:\/\/[a-z0-9-]+\.github\.io$/i.test(o) || /^https:\/\/([a-z0-9-]+\.)?altheaformacion\.com$/i.test(o) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)) {
    res.set("Access-Control-Allow-Origin", o);
    res.set("Vary", "Origin");
  }
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.set("Access-Control-Max-Age", "3600");
}

// Mismas reglas que Firestore: cuenta → clave válida, no bloqueada; rol dir, mos o Ainea.
async function quien(uid) {
  const c = await db.doc("cuentas/" + uid).get();
  if (!c.exists) return null;
  const cu = c.data();
  if (!cu.usuario) return null;
  const k = await db.doc("claves/" + cu.usuario).get();
  if (!k.exists) return null;
  const cl = k.data();
  if (cl.clave !== cu.clave || cl.bloqueado === true) return null;
  const ok = cl.rol === "dir" || cl.rol === "mos" || (cl.rol === "profe" && cl.profe === "Ainea");
  return ok ? { usuario: cu.usuario, rol: cl.rol } : null;
}

function telE164(t) {
  let d = String(t || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 9 && /^[67]/.test(d)) d = "34" + d;
  return /^\d{10,15}$/.test(d) ? d : "";
}

// WhatsApp no admite saltos de línea, tabuladores ni más de 4 espacios seguidos en las variables.
function txt(s, max) {
  return String(s == null ? "" : s).replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, max || 200) || "-";
}

async function graph(path, opts, token) {
  const r = await fetch(GRAPH + path, { ...opts, headers: { ...(opts.headers || {}), Authorization: "Bearer " + token } });
  let j = null;
  try { j = await r.json(); } catch (_) {}
  if (!r.ok) {
    const e = (j && j.error) || {};
    const err = new Error(e.message || ("HTTP " + r.status));
    err.code = e.code; err.sub = e.error_subcode; err.det = e.error_data && e.error_data.details;
    throw err;
  }
  return j;
}


// Mensajes que escriben las familias al 956 40 56 98 y estado de los envíos (entregado, leído, fallido).
// Solo se acepta lo que viene firmado por Meta con la clave secreta de la app (WA_APP_SECRET).
async function webhook(req, res) {
  const sec = process.env.WA_APP_SECRET, sig = req.get("x-hub-signature-256") || "";
  if (!sec || !req.rawBody) return res.sendStatus(403);
  const exp = "sha256=" + crypto.createHmac("sha256", sec).update(req.rawBody).digest("hex");
  if (sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return res.sendStatus(403);
  const token = process.env.WA_TOKEN, FV = admin.firestore.FieldValue;
  try {
    for (const en of req.body.entry || []) for (const ch of en.changes || []) {
      const v = ch.value || {};
      if (v.metadata && v.metadata.phone_number_id && v.metadata.phone_number_id !== PNID) continue;
      const nombres = {};
      for (const c of v.contacts || []) nombres[c.wa_id] = (c.profile && c.profile.name) || "";
      for (const m of v.messages || []) {
        const de = String(m.from || "").replace(/\D/g, "");
        if (!de) continue;
        const x = m[m.type] || {};
        const texto = m.type === "text" ? (x.body || "") : m.type === "button" ? (x.text || "")
          : m.type === "reaction" ? "Reacción " + (x.emoji || "") : "[" + (m.type || "mensaje") + "]" + (x.caption ? " " + x.caption : "");
        const ref = db.collection("waEntrantes").doc(String(m.id || Date.now()).replace(/\//g, "_").slice(0, 150));
        if ((await ref.get()).exists) continue; // Meta a veces repite el aviso
        await ref.set({ t: FV.serverTimestamp(), ts: +m.timestamp || 0, de, nombre: txt(nombres[de] || "", 80), tipo: m.type || "", texto: String(texto).slice(0, 2000), leido: false });
        if (m.type === "reaction") continue;
        // respuesta automática, como mucho una vez cada 12 h por número
        const ar = db.collection("waAuto").doc(de), a = await ar.get(), ahora = Date.now();
        if (a.exists && ahora - (a.data().ms || 0) < 12 * 3600e3) continue;
        await ar.set({ ms: ahora });
        if (token) await graph("/" + PNID + "/messages", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messaging_product: "whatsapp", to: de, type: "text", text: { body: AUTO } }) }, token).catch(e => console.warn("auto", e.message));
      }
      for (const st of v.statuses || []) {
        if (!st.id) continue;
        const q = await db.collection("waEnvios").where("id", "==", st.id).limit(1).get();
        if (q.empty) continue;
        const ord = { sent: 1, delivered: 2, read: 3 }, prev = q.docs[0].data().estado;
        if (st.status !== "failed" && prev && (ord[prev] || 0) >= (ord[st.status] || 0)) continue;
        const upd = { estado: st.status || "", estadoT: FV.serverTimestamp() };
        if (st.errors && st.errors.length) { const er = st.errors[0]; upd.errorEntrega = String((er.title || "") + " " + ((er.error_data && er.error_data.details) || "")).trim().slice(0, 300); upd.codeEntrega = er.code || null; }
        await q.docs[0].ref.update(upd);
      }
    }
  } catch (e) { console.error("webhook", e); }
  return res.sendStatus(200);
}

functions.http("enviarJustificante", async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  // Verificación del webhook (Meta llama con GET una sola vez al configurarlo)
  if (req.method === "GET") {
    const q = req.query || {};
    if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] === VERIFY) return res.status(200).send(String(q["hub.challenge"] || ""));
    return res.status(403).send("no");
  }
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "metodo" });
  if (req.body && req.body.object === "whatsapp_business_account") return webhook(req, res);

  const token = process.env.WA_TOKEN;
  if (!token) return res.status(500).json({ ok: false, error: "sin_token" });

  // 1) Quién llama (token de sesión de Firebase de la app)
  let u;
  try {
    const m = /^Bearer (.+)$/.exec(req.get("authorization") || "");
    if (!m) throw new Error("sin");
    const dec = await admin.auth().verifyIdToken(m[1]);
    u = await quien(dec.uid);
  } catch (_) { u = null; }
  if (!u) return res.status(403).json({ ok: false, error: "permiso" });

  // 2) Datos
  const b = req.body || {};
  const tipo = b.tipo === "aviso_clase" ? "aviso_clase" : b.tipo === "preinscripcion" ? "preinscripcion" : "justificante";
  // 12/12/2026: los avisos de clase cancelada solo los manda dirección
  if (tipo === "aviso_clase" && u.rol !== "dir") return res.status(403).json({ ok: false, error: "permiso" });
  // 14/12/2026: las preinscripciones las envían dirección y mostrador
  if (tipo === "preinscripcion" && u.rol !== "dir" && u.rol !== "mos") return res.status(403).json({ ok: false, error: "permiso" });
  const preTok = String(b.tok || "").replace(/[^a-z0-9]/gi, "").slice(0, 40);
  if (tipo === "preinscripcion" && !preTok) return res.status(400).json({ ok: false, error: "enlace" });
  const to = telE164(b.tel);
  if (!to) return res.status(400).json({ ok: false, error: "telefono" });
  let mm = null, buf = null;
  if (tipo === "justificante") {
    mm = /^data:(image\/(png|jpeg));base64,(.+)$/.exec(String(b.imagen || ""));
    if (!mm) return res.status(400).json({ ok: false, error: "imagen" });
    buf = Buffer.from(mm[3], "base64");
    if (!buf.length || buf.length > MAX_IMG) return res.status(400).json({ ok: false, error: "imagen_tam" });
  }

  const log = {
    t: admin.firestore.FieldValue.serverTimestamp(), por: u.usuario, rol: u.rol, tel: to, plantilla: tipo,
    ref: b.ref && typeof b.ref === "object" ? { aid: txt(b.ref.aid, 80), rid: txt(b.ref.rid, 80), tipo: txt(b.ref.tipo, 20) } : null,
  };

  try {
    let msg;
    if (tipo === "justificante") {
      // 3) Subir la imagen a WhatsApp
      const fd = new FormData();
      fd.append("messaging_product", "whatsapp");
      fd.append("type", mm[1]);
      fd.append("file", new Blob([buf], { type: mm[1] }), mm[2] === "png" ? "justificante.png" : "justificante.jpg");
      const media = await graph("/" + PNID + "/media", { method: "POST", body: fd }, token);
      // 4) Plantilla del justificante
      msg = {
        messaging_product: "whatsapp", to, type: "template",
        template: { name: PLANTILLA, language: { code: IDIOMA }, components: [
          { type: "header", parameters: [{ type: "image", image: { id: media.id } }] },
          { type: "body", parameters: [
            { type: "text", text: txt(b.p1 || "justificante de pago", 60) },
            { type: "text", text: txt(b.p2, 80) },
            { type: "text", text: txt(b.p3, 120) },
          ] },
        ] },
      };
    } else if (tipo === "preinscripcion") {
      // Preinscripción: alumno, reservada hasta; el botón abre https://horarios.altheaformacion.com/?pre=<token>
      msg = {
        messaging_product: "whatsapp", to, type: "template",
        template: { name: PL_PRE, language: { code: IDIOMA }, components: [
          { type: "body", parameters: [
            { type: "text", text: txt(b.p1, 80) },
            { type: "text", text: txt(b.p2, 60) },
          ] },
          { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: preTok }] },
        ] },
      };
    } else {
      // Aviso de clase cancelada: alumno, fecha, hora, profesora
      msg = {
        messaging_product: "whatsapp", to, type: "template",
        template: { name: PL_AVISO, language: { code: IDIOMA }, components: [
          { type: "body", parameters: [
            { type: "text", text: txt(b.p1, 80) },
            { type: "text", text: txt(b.p2, 60) },
            { type: "text", text: txt(b.p3, 40) },
            { type: "text", text: txt(b.p4, 40) },
          ] },
        ] },
      };
    }
    const out = await graph("/" + PNID + "/messages", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg),
    }, token);
    const id = out && out.messages && out.messages[0] && out.messages[0].id || "";
    await db.collection("waEnvios").add({ ...log, ok: true, id }).catch(() => {});
    return res.json({ ok: true, id, to });
  } catch (e) {
    await db.collection("waEnvios").add({ ...log, ok: false, error: String(e.message || e).slice(0, 300), code: e.code || null }).catch(() => {});
    return res.status(502).json({ ok: false, error: "whatsapp", detalle: String(e.message || e).slice(0, 300), code: e.code || null });
  }
});
