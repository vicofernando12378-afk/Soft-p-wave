/**
 * Core de negocio para registrarReclamacionSpw (SofT(P)Wave — INDECOPI Perú)
 *
 * Arquitectura futura (sin Firebase Extensions):
 * - Honeypot (`website_url`) verificado antes de tocar Firestore.
 * - Rate limit persistente por hash SHA-256 de IP en `spw_ratelimit` (máx. 5 intentos / hora).
 * - Validación estricta en servidor (DNI/RUC/CE/Pasaporte, menor/apoderado, evidencias por regex).
 * - Numeración correlativa real atómica en `spw_counters/reclamaciones_{YYYY}` (`SPW-YYYY-000001`).
 * - Fecha oficial estampada con `serverTimestamp()`.
 * - Envío directo de correos mediante `nodemailer` (SMTP Gmail con Secret Manager, 0 colas `spw_correos`).
 * - Plantillas HTML fijas con escape estricto anti-XSS; evidencias solo por ruta privada + enlace a Console.
 */
import crypto from 'node:crypto';

export const PROJECT_ID = 'missypoweb';
export const STORAGE_BUCKET = 'missypoweb.firebasestorage.app';

export const PROVEEDOR = Object.freeze({
  razonSocial: 'Victor Chavez (SofT(P)Wave — IA & Soluciones Digitales)',
  ruc: '10294168830',
  direccion: 'Cercado, Arequipa, Perú',
  establecimiento: 'Establecimiento Virtual — https://soft-p-wave.web.app',
  adminEmail: 'victorchavezd@gmail.com',
  fromHeader: '"SofT(P)Wave — Libro de Reclamaciones" <victorchavezd@gmail.com>',
  whatsapp: '51913249330',
});

export const RATE_LIMIT_MAX_ATTEMPTS = 5;
export const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hora
export const MAX_EVIDENCIAS = 5;
export const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

const RATE_LIMIT_SALT = 'spw-reclamaciones-ratelimit-v1';

// Regex estricta: únicamente `spw/evidencias/{uuid}/{filename}`, sin `..` ni barras extra.
export const EVIDENCIA_PATH_REGEX =
  /^spw\/evidencias\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/[a-zA-Z0-9._-]{1,120}$/;

const ALLOWED_MIME_REGEX = /^(image\/[a-zA-Z0-9.+-]+|application\/pdf)$/;
const UUID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function extractClientIp(req) {
  const xff = req?.headers?.['x-forwarded-for'] || req?.headers?.['X-Forwarded-For'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  if (Array.isArray(xff) && xff.length > 0) {
    return String(xff[0]).trim();
  }
  return String(req?.ip || req?.socket?.remoteAddress || 'unknown').trim();
}

export function hashClientIp(ip) {
  return crypto
    .createHash('sha256')
    .update(`${RATE_LIMIT_SALT}:${String(ip || 'unknown').trim()}`)
    .digest('hex');
}

export function formatLimaDate(date) {
  return new Intl.DateTimeFormat('es-PE', {
    timeZone: 'America/Lima',
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(date);
}

export function getLimaYear(date) {
  return Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Lima',
      year: 'numeric',
    }).format(date)
  );
}

function cleanStr(val, maxLen = 2000) {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

export function validateReclamacionPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, code: 'INVALID_BODY', error: 'Cuerpo de solicitud inválido.' };
  }

  // 1. Honeypot anti-spam (`lr-hp-website` / `website_url`)
  const honeypot = cleanStr(body.website_url, 200);
  if (honeypot.length > 0) {
    return { ok: false, status: 400, code: 'HONEYPOT_TRIGGERED', error: 'Solicitud rechazada por validación anti-spam.' };
  }

  const nombre = cleanStr(body.nombre, 100);
  const apellido = cleanStr(body.apellido, 100);
  const tipoDoc = cleanStr(body.tipoDoc, 20).toUpperCase();
  const numDoc = cleanStr(body.numDoc, 20);
  const telefono = cleanStr(body.telefono, 25);
  const email = cleanStr(body.email, 140).toLowerCase();
  const departamento = cleanStr(body.departamento, 80);
  const provincia = cleanStr(body.provincia, 80);
  const distrito = cleanStr(body.distrito, 80);
  const domicilio = cleanStr(body.domicilio, 200);
  const esMenor = Boolean(body.esMenor);
  const apoderadoNombre = cleanStr(body.apoderadoNombre, 140);
  const apoderadoDoc = cleanStr(body.apoderadoDoc, 25);
  const tipoBien = cleanStr(body.tipoBien, 20);
  const categoria = cleanStr(body.categoria, 120);
  const montoReclamado = Number(body.montoReclamado);
  const descripcionBien = cleanStr(body.descripcionBien, 500);
  const tipoReclamo = cleanStr(body.tipoReclamo, 20);
  const detalleReclamo = cleanStr(body.detalleReclamo, 1500);
  const pedidoConsumidor = cleanStr(body.pedidoConsumidor, 500);
  const autorizoNotif = body.autorizoNotif === true;
  const uploadSessionId = cleanStr(body.uploadSessionId, 64);

  if (nombre.length < 2) return { ok: false, status: 400, error: 'El nombre debe tener entre 2 y 100 caracteres.' };
  if (apellido.length < 2) return { ok: false, status: 400, error: 'Los apellidos deben tener entre 2 y 100 caracteres.' };
  if (!['DNI', 'CE', 'RUC', 'PASAPORTE'].includes(tipoDoc)) {
    return { ok: false, status: 400, error: 'Tipo de documento inválido.' };
  }
  if (tipoDoc === 'DNI' && !/^\d{8}$/.test(numDoc)) {
    return { ok: false, status: 400, error: 'El DNI debe tener exactamente 8 dígitos numéricos.' };
  }
  if (tipoDoc === 'RUC' && !/^\d{11}$/.test(numDoc)) {
    return { ok: false, status: 400, error: 'El RUC debe tener exactamente 11 dígitos numéricos.' };
  }
  if (tipoDoc === 'CE' && !/^[a-zA-Z0-9]{9,12}$/.test(numDoc)) {
    return { ok: false, status: 400, error: 'El Carné de Extranjería debe tener entre 9 y 12 caracteres alfanuméricos.' };
  }
  if (tipoDoc === 'PASAPORTE' && !/^[a-zA-Z0-9]{5,12}$/.test(numDoc)) {
    return { ok: false, status: 400, error: 'El Pasaporte debe tener entre 5 y 12 caracteres alfanuméricos.' };
  }

  const phoneDigits = telefono.replace(/[\s\-+()]/g, '');
  if (!/^\d{7,15}$/.test(phoneDigits)) {
    return { ok: false, status: 400, error: 'Teléfono o celular inválido (requiere 7 a 15 dígitos).' };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, status: 400, error: 'Correo electrónico inválido.' };
  }
  if (!departamento || !provincia || !distrito) {
    return { ok: false, status: 400, error: 'Ubicación incompleta (departamento, provincia y distrito).' };
  }
  if (domicilio.length < 5) {
    return { ok: false, status: 400, error: 'El domicilio debe tener al menos 5 caracteres.' };
  }
  if (esMenor) {
    if (apoderadoNombre.length < 4 || apoderadoDoc.length < 5) {
      return { ok: false, status: 400, error: 'Para menores de edad se requieren nombre y documento del apoderado.' };
    }
  }
  if (!['Servicio', 'Producto'].includes(tipoBien)) {
    return { ok: false, status: 400, error: 'Tipo de bien inválido (Servicio o Producto).' };
  }
  if (!Number.isFinite(montoReclamado) || montoReclamado < 0 || montoReclamado > 10_000_000) {
    return { ok: false, status: 400, error: 'Monto reclamado fuera de rango válido.' };
  }
  if (descripcionBien.length < 10) {
    return { ok: false, status: 400, error: 'La descripción del bien/servicio debe tener al menos 10 caracteres.' };
  }
  if (!['Reclamo', 'Queja'].includes(tipoReclamo)) {
    return { ok: false, status: 400, error: 'Tipo de reclamación inválido (Reclamo o Queja).' };
  }
  if (detalleReclamo.length < 15) {
    return { ok: false, status: 400, error: 'El detalle de la reclamación debe tener al menos 15 caracteres.' };
  }
  if (pedidoConsumidor.length < 5) {
    return { ok: false, status: 400, error: 'El pedido del consumidor debe tener al menos 5 caracteres.' };
  }
  if (!autorizoNotif) {
    return { ok: false, status: 400, error: 'Debe aceptar la declaración y autorización de notificación.' };
  }

  // Validación estricta de evidencias por regex (máx. 5, únicamente bajo `spw/evidencias/{uuid}/{file}`)
  const rawEvidencias = body.evidencias ?? [];
  if (!Array.isArray(rawEvidencias) || rawEvidencias.length > MAX_EVIDENCIAS) {
    return { ok: false, status: 400, error: `Se admite un máximo de ${MAX_EVIDENCIAS} evidencias.` };
  }

  const evidencias = [];
  for (const item of rawEvidencias) {
    if (!item || typeof item !== 'object') {
      return { ok: false, status: 400, error: 'Formato de evidencia inválido.' };
    }
    const path = cleanStr(item.path, 220);
    if (path.includes('..') || !EVIDENCIA_PATH_REGEX.test(path)) {
      return { ok: false, status: 400, error: 'Ruta de evidencia no permitida. Solo se aceptan rutas bajo spw/evidencias/.' };
    }
    const contentType = cleanStr(item.contentType, 80).toLowerCase();
    if (!ALLOWED_MIME_REGEX.test(contentType)) {
      return { ok: false, status: 400, error: 'Tipo de archivo de evidencia no permitido (solo imágenes o PDF).' };
    }
    const size = Number(item.size);
    if (!Number.isInteger(size) || size <= 0 || size > MAX_FILE_BYTES) {
      return { ok: false, status: 400, error: 'Tamaño de evidencia inválido (máximo 5 MB).' };
    }
    const nombreArchivo = cleanStr(item.nombre, 120) || path.split('/').pop();
    evidencias.push({ path, nombre: nombreArchivo, contentType, size });
  }

  const safeSessionId = UUID_REGEX.test(uploadSessionId) ? uploadSessionId : null;

  return {
    ok: true,
    data: {
      nombre,
      apellido,
      tipoDoc,
      numDoc,
      telefono,
      email,
      departamento,
      provincia,
      distrito,
      domicilio,
      esMenor,
      apoderadoNombre: esMenor ? apoderadoNombre : null,
      apoderadoDoc: esMenor ? apoderadoDoc : null,
      tipoBien,
      categoria: categoria || null,
      montoReclamado: Number(montoReclamado.toFixed(2)),
      descripcionBien,
      tipoReclamo,
      detalleReclamo,
      pedidoConsumidor,
      autorizoNotif: true,
      uploadSessionId: safeSessionId,
      evidencias,
    },
  };
}

export async function enforceRateLimit({
  db,
  ipHash,
  nowMs,
  serverTimestampFn,
  maxAttempts = RATE_LIMIT_MAX_ATTEMPTS,
  windowMs = RATE_LIMIT_WINDOW_MS,
}) {
  const docRef = db.collection('spw_ratelimit').doc(ipHash);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    const existing = snap.exists ? snap.data() : {};
    const prevTimestamps = Array.isArray(existing.timestamps) ? existing.timestamps : [];
    const cutoff = nowMs - windowMs;
    const recent = prevTimestamps.filter((ts) => typeof ts === 'number' && ts > cutoff);

    if (recent.length >= maxAttempts) {
      const oldestInWindow = Math.min(...recent);
      const retryAfterSeconds = Math.max(60, Math.ceil((oldestInWindow + windowMs - nowMs) / 1000));
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }

    const updated = [...recent, nowMs];
    tx.set(docRef, {
      timestamps: updated,
      count: updated.length,
      updatedAt: serverTimestampFn(),
      expireAt: new Date(nowMs + windowMs * 2),
    });

    return { allowed: true, remaining: maxAttempts - updated.length, retryAfterSeconds: 0 };
  });
}

export function buildConsumerReceiptEmail({ codigo, fechaOficialLima, data }) {
  const apoderadoHtml = data.esMenor
    ? `<p style="margin:0 0 8px 0;"><strong>Padre / Madre / Apoderado:</strong> ${escapeHtml(data.apoderadoNombre)} (${escapeHtml(data.apoderadoDoc)})</p>`
    : '';

  const evidenciasText =
    data.evidencias.length > 0
      ? `${data.evidencias.length} archivo(s) adjunto(s) resguardado(s) de forma privada`
      : 'Sin archivos adjuntos';

  return {
    from: PROVEEDOR.fromHeader,
    to: data.email,
    replyTo: PROVEEDOR.adminEmail,
    subject: `Constancia Oficial — Hoja de Reclamación ${codigo} | SofT(P)Wave`,
    html: `
      <div style="font-family: Arial, Helvetica, sans-serif; max-width: 640px; margin: 0 auto; padding: 24px; background: #0B0B0F; color: #E2E8F0; border-radius: 14px; border: 1px solid #1E293B;">
        <h2 style="margin: 0 0 6px 0; color: #00D2FF; text-align: center;">SofT(P)Wave — Libro de Reclamaciones Virtual</h2>
        <p style="margin: 0 0 20px 0; text-align: center; font-size: 12px; color: #94A3B8;">
          ${escapeHtml(PROVEEDOR.razonSocial)} · RUC ${escapeHtml(PROVEEDOR.ruc)} · ${escapeHtml(PROVEEDOR.direccion)}
        </p>

        <p>Hola <strong>${escapeHtml(data.nombre)} ${escapeHtml(data.apellido)}</strong>,</p>
        <p>Confirmamos el registro oficial de tu hoja de reclamación en nuestro Libro de Reclamaciones Virtual conforme a la Ley N° 29571, el D.S. N° 011-2011-PCM y el D.S. N° 101-2022-PCM.</p>

        <div style="background: #121218; border: 1px solid #00D2FF; border-radius: 10px; padding: 16px; margin: 18px 0; font-size: 14px; line-height: 1.55;">
          <p style="margin:0 0 8px 0;"><strong>Código Correlativo Oficial:</strong> <span style="font-family: monospace; color: #00D2FF; font-size: 16px; font-weight: bold;">${escapeHtml(codigo)}</span></p>
          <p style="margin:0 0 8px 0;"><strong>Fecha y Hora Oficial (Perú):</strong> ${escapeHtml(fechaOficialLima)}</p>
          <p style="margin:0 0 8px 0;"><strong>Documento:</strong> ${escapeHtml(data.tipoDoc)} ${escapeHtml(data.numDoc)}</p>
          ${apoderadoHtml}
          <p style="margin:0 0 8px 0;"><strong>Domicilio:</strong> ${escapeHtml(data.domicilio)} — ${escapeHtml(data.distrito)}, ${escapeHtml(data.provincia)}, ${escapeHtml(data.departamento)}</p>
          <p style="margin:0 0 8px 0;"><strong>Bien Contratado:</strong> ${escapeHtml(data.tipoBien)}${data.categoria ? ` (${escapeHtml(data.categoria)})` : ''}</p>
          <p style="margin:0 0 8px 0;"><strong>Monto Reclamado:</strong> S/ ${data.montoReclamado.toFixed(2)}</p>
          <p style="margin:0 0 8px 0;"><strong>Descripción del Bien/Servicio:</strong> ${escapeHtml(data.descripcionBien)}</p>
          <p style="margin:0 0 8px 0;"><strong>Tipo de Reclamación:</strong> ${escapeHtml(data.tipoReclamo)}</p>
          <p style="margin:0 0 8px 0;"><strong>Detalle:</strong> ${escapeHtml(data.detalleReclamo)}</p>
          <p style="margin:0 0 8px 0;"><strong>Pedido del Consumidor:</strong> ${escapeHtml(data.pedidoConsumidor)}</p>
          <p style="margin:0;"><strong>Evidencias:</strong> ${escapeHtml(evidenciasText)}</p>
        </div>

        <p style="font-size: 13px; color: #CBD5E1;">
          <strong>Plazo legal de respuesta:</strong> recibirás nuestra respuesta formal por escrito en un plazo máximo de <strong>15 días hábiles improrrogables</strong> (Ley N° 31435 / D.S. N° 101-2022-PCM).
        </p>
        <p style="font-size: 12px; color: #94A3B8;">
          La formulación del reclamo no impide acudir a otras vías de solución de controversias ni es requisito previo para interponer una denuncia ante el INDECOPI. Para consultas sobre tu trámite puedes responder a este correo o escribirnos al WhatsApp +51 913 249 330 indicando tu código <strong>${escapeHtml(codigo)}</strong>.
        </p>
      </div>
    `,
  };
}

export function buildAdminAlertEmail({ codigo, fechaOficialLima, data, uploadSessionId }) {
  const firestoreConsoleUrl = `https://console.firebase.google.com/project/${PROJECT_ID}/firestore/databases/-default-/data/~2Fspw_reclamaciones~2F${encodeURIComponent(codigo)}`;

  let evidenciasHtml = '<p style="margin:0;">Sin evidencias adjuntas.</p>';
  if (data.evidencias.length > 0) {
    const folderPrefix = uploadSessionId
      ? `~2Fspw~2Fevidencias~2F${encodeURIComponent(uploadSessionId)}`
      : '~2Fspw~2Fevidencias';
    const storageConsoleUrl = `https://console.firebase.google.com/project/${PROJECT_ID}/storage/${STORAGE_BUCKET}/files/${folderPrefix}`;
    const items = data.evidencias
      .map(
        (ev) =>
          `<li><code>${escapeHtml(ev.path)}</code> (${escapeHtml(ev.contentType)}, ${(ev.size / 1024).toFixed(1)} KB)</li>`
      )
      .join('');
    evidenciasHtml = `
      <ul style="margin: 6px 0 10px 18px; padding: 0;">${items}</ul>
      <p style="margin:0;"><a href="${storageConsoleUrl}" style="color:#00D2FF;">Abrir carpeta privada en Firebase Storage Console</a> (acceso solo admin autenticado; nunca URL pública).</p>
    `;
  }

  const etiquetaTipo = data.tipoReclamo === 'Queja' ? 'Nueva Queja' : 'Nuevo Reclamo';

  return {
    from: PROVEEDOR.fromHeader,
    to: PROVEEDOR.adminEmail,
    replyTo: data.email,
    subject: `[SofT(P)Wave] ${etiquetaTipo} ${codigo} — ${data.nombre} ${data.apellido}`,
    html: `
      <div style="font-family: Arial, Helvetica, sans-serif; max-width: 680px; margin: 0 auto; padding: 22px; background: #0F172A; color: #E2E8F0; border-radius: 12px;">
        <h2 style="margin: 0 0 12px 0; color: #00D2FF;">Alerta Interna — Nueva Hoja de Reclamación (${escapeHtml(codigo)})</h2>
        <p style="margin: 0 0 14px 0; font-size: 13px; color: #FDE68A;">
          <strong>SLA Legal:</strong> Responder en máximo <strong>15 días hábiles improrrogables</strong> (D.S. N° 101-2022-PCM).
        </p>

        <div style="background: #1E293B; padding: 16px; border-radius: 10px; font-size: 14px; line-height: 1.55;">
          <p style="margin:0 0 6px 0;"><strong>Código:</strong> ${escapeHtml(codigo)} | <strong>Fecha Lima:</strong> ${escapeHtml(fechaOficialLima)}</p>
          <p style="margin:0 0 6px 0;"><strong>Consumidor:</strong> ${escapeHtml(data.nombre)} ${escapeHtml(data.apellido)} (${escapeHtml(data.tipoDoc)}: ${escapeHtml(data.numDoc)})</p>
          ${data.esMenor ? `<p style="margin:0 0 6px 0;"><strong>Apoderado (Menor):</strong> ${escapeHtml(data.apoderadoNombre)} (${escapeHtml(data.apoderadoDoc)})</p>` : ''}
          <p style="margin:0 0 6px 0;"><strong>Contacto:</strong> ${escapeHtml(data.email)} | Tel: ${escapeHtml(data.telefono)}</p>
          <p style="margin:0 0 6px 0;"><strong>Domicilio:</strong> ${escapeHtml(data.domicilio)} — ${escapeHtml(data.distrito)}, ${escapeHtml(data.provincia)}, ${escapeHtml(data.departamento)}</p>
          <p style="margin:0 0 6px 0;"><strong>Bien:</strong> ${escapeHtml(data.tipoBien)}${data.categoria ? ` (${escapeHtml(data.categoria)})` : ''} | <strong>Monto:</strong> S/ ${data.montoReclamado.toFixed(2)}</p>
          <p style="margin:0 0 6px 0;"><strong>Descripción:</strong> ${escapeHtml(data.descripcionBien)}</p>
          <p style="margin:0 0 6px 0;"><strong>Tipo:</strong> ${escapeHtml(data.tipoReclamo)}</p>
          <p style="margin:0 0 6px 0;"><strong>Detalle:</strong> ${escapeHtml(data.detalleReclamo)}</p>
          <p style="margin:0;"><strong>Pedido:</strong> ${escapeHtml(data.pedidoConsumidor)}</p>
        </div>

        <div style="margin-top: 16px; padding: 14px; background: #111827; border-radius: 10px; font-size: 13px;">
          <strong>Evidencias privadas (rutas Storage):</strong>
          ${evidenciasHtml}
        </div>

        <p style="margin-top: 16px; font-size: 13px;">
          <a href="${firestoreConsoleUrl}" style="color: #00D2FF; font-weight: bold;">Ver registro completo en Firestore Console (spw_reclamaciones/${escapeHtml(codigo)})</a>
        </p>
      </div>
    `,
  };
}

export async function processReclamacion({
  db,
  body,
  clientIp,
  nowDate = new Date(),
  serverTimestampFn,
  sendMailFn,
  onMailError = null,
}) {
  // Paso 1: Verificar honeypot antes de tocar Firestore
  if (body && typeof body === 'object' && typeof body.website_url === 'string' && body.website_url.trim().length > 0) {
    return {
      ok: false,
      status: 400,
      code: 'HONEYPOT_TRIGGERED',
      error: 'Solicitud rechazada por validación anti-spam.',
    };
  }

  // Paso 2: Rate limit persistente en Firestore (`spw_ratelimit/{ipHash}`, máx. 5 intentos / hora)
  const ipHash = hashClientIp(clientIp);
  const rl = await enforceRateLimit({
    db,
    ipHash,
    nowMs: nowDate.getTime(),
    serverTimestampFn,
  });

  if (!rl.allowed) {
    return {
      ok: false,
      status: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      retryAfterSeconds: rl.retryAfterSeconds,
      error: 'Has superado el límite temporal de envíos (máximo 5 intentos por hora). Por favor intenta más tarde.',
    };
  }

  // Paso 3: Validación estricta en servidor (campos INDECOPI + regex evidencias `spw/evidencias/`)
  const validation = validateReclamacionPayload(body);
  if (!validation.ok) {
    return validation;
  }

  const data = validation.data;
  const year = getLimaYear(nowDate);
  const fechaOficialLima = formatLimaDate(nowDate);

  // Paso 4: Transacción atómica — contador correlativo + registro inmutable (0 cola spw_correos)
  const counterRef = db.collection('spw_counters').doc(`reclamaciones_${year}`);
  const codigo = await db.runTransaction(async (tx) => {
    const counterSnap = await tx.get(counterRef);
    const currentSeq = counterSnap.exists && typeof counterSnap.data()?.seq === 'number'
      ? counterSnap.data().seq
      : 0;
    const nextSeq = currentSeq + 1;
    const generatedCode = `SPW-${year}-${String(nextSeq).padStart(6, '0')}`;

    tx.set(
      counterRef,
      {
        seq: nextSeq,
        year,
        updatedAt: serverTimestampFn(),
      },
      { merge: true }
    );

    const recRef = db.collection('spw_reclamaciones').doc(generatedCode);
    tx.set(recRef, {
      codigo: generatedCode,
      correlativo: nextSeq,
      anio: year,
      estado: 'recibido',
      sla_dias_habiles: 15,
      plazo_improrrogable: true,
      creado_en: serverTimestampFn(),
      fecha_oficial_lima: fechaOficialLima,
      proveedor: {
        razonSocial: PROVEEDOR.razonSocial,
        ruc: PROVEEDOR.ruc,
        direccion: PROVEEDOR.direccion,
        establecimiento: PROVEEDOR.establecimiento,
      },
      consumidor: {
        nombre: data.nombre,
        apellido: data.apellido,
        tipoDoc: data.tipoDoc,
        numDoc: data.numDoc,
        telefono: data.telefono,
        email: data.email,
        domicilio: data.domicilio,
        ubigeo: {
          departamento: data.departamento,
          provincia: data.provincia,
          distrito: data.distrito,
        },
        esMenor: data.esMenor,
        apoderado: data.esMenor
          ? { nombre: data.apoderadoNombre, doc: data.apoderadoDoc }
          : null,
      },
      bien: {
        tipo: data.tipoBien,
        categoria: data.categoria,
        monto: data.montoReclamado,
        descripcion: data.descripcionBien,
      },
      detalle: {
        tipo: data.tipoReclamo,
        descripcion: data.detalleReclamo,
        pedido: data.pedidoConsumidor,
      },
      evidencias: data.evidencias,
      upload_session_id: data.uploadSessionId,
      autorizo_notif: true,
      ip_hash: ipHash,
      correo_estado: {
        consumidor: 'pending',
        admin: 'pending',
      },
    });

    return generatedCode;
  });

  // Paso 5: Envío SMTP directo vía nodemailer (sin Firebase Extensions ni spw_correos)
  const consumerMail = buildConsumerReceiptEmail({
    codigo,
    fechaOficialLima,
    data,
  });
  const adminMail = buildAdminAlertEmail({
    codigo,
    fechaOficialLima,
    data,
    uploadSessionId: data.uploadSessionId,
  });

  let consumidorStatus = 'skipped';
  let adminStatus = 'skipped';

  if (typeof sendMailFn === 'function') {
    const [resConsumidor, resAdmin] = await Promise.allSettled([
      sendMailFn(consumerMail),
      sendMailFn(adminMail),
    ]);

    consumidorStatus = resConsumidor.status === 'fulfilled' ? 'sent' : 'failed';
    adminStatus = resAdmin.status === 'fulfilled' ? 'sent' : 'failed';

    if (resConsumidor.status === 'rejected' && typeof onMailError === 'function') {
      onMailError('consumidor', codigo, resConsumidor.reason);
    }
    if (resAdmin.status === 'rejected' && typeof onMailError === 'function') {
      onMailError('admin', codigo, resAdmin.reason);
    }

    // Registrar estado real de entrega SMTP en el documento del reclamo
    try {
      const recRef = db.collection('spw_reclamaciones').doc(codigo);
      await recRef.set(
        {
          correo_estado: {
            consumidor: consumidorStatus,
            admin: adminStatus,
            actualizado_en: serverTimestampFn(),
          },
        },
        { merge: true }
      );
    } catch (updateErr) {
      if (typeof onMailError === 'function') {
        onMailError('correo_estado_update', codigo, updateErr);
      }
    }
  }

  return {
    ok: true,
    status: 201,
    codigo,
    fecha_oficial_lima: fechaOficialLima,
    sla_dias_habiles: 15,
    plazo_improrrogable: true,
    email_consumidor_enviado: consumidorStatus === 'sent',
    email_admin_enviado: adminStatus === 'sent',
  };
}
