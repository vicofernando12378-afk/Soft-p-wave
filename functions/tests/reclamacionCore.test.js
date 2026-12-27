import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EVIDENCIA_PATH_REGEX,
  RATE_LIMIT_MAX_ATTEMPTS,
  hashClientIp,
  processReclamacion,
  validateReclamacionPayload,
} from '../src/reclamacionCore.js';

/**
 * Mock fiel de Firestore in-memory con soporte para transacciones y doc.set(merge).
 */
function createMockDb() {
  const store = new Map(); // "col/docId" -> object

  function makeRef(colName, docId) {
    const key = `${colName}/${docId}`;
    return {
      colName,
      docId,
      key,
      async set(data, opts) {
        if (opts?.merge && store.has(key)) {
          store.set(key, { ...store.get(key), ...structuredClone(data) });
        } else {
          store.set(key, structuredClone(data));
        }
      },
    };
  }

  return {
    store,
    collection(colName) {
      return {
        doc(docId) {
          return makeRef(colName, docId);
        },
      };
    },
    async runTransaction(fn) {
      const stagedWrites = [];
      const tx = {
        async get(ref) {
          const val = store.get(ref.key);
          return {
            exists: val !== undefined,
            data: () => (val ? structuredClone(val) : undefined),
          };
        },
        set(ref, data, opts) {
          stagedWrites.push({ ref, data: structuredClone(data), merge: Boolean(opts?.merge) });
        },
      };
      const result = await fn(tx);
      for (const w of stagedWrites) {
        if (w.merge && store.has(w.ref.key)) {
          store.set(w.ref.key, { ...store.get(w.ref.key), ...w.data });
        } else {
          store.set(w.ref.key, w.data);
        }
      }
      return result;
    },
  };
}

const VALID_UUID = '550e8400-e29b-41d4-a716-446655440000';

function makeValidBody(overrides = {}) {
  return {
    nombre: 'Carlos',
    apellido: 'Mendoza Quispe',
    tipoDoc: 'DNI',
    numDoc: '45678912',
    telefono: '951234567',
    email: 'cliente@ejemplo.pe',
    departamento: 'Arequipa',
    provincia: 'Arequipa',
    distrito: 'Arequipa (Cercado)',
    domicilio: 'Av. Ejercito 450, Cercado',
    esMenor: false,
    tipoBien: 'Servicio',
    categoria: 'Recuperación de Datos (SSD / HDD / SD / USB)',
    montoReclamado: 350.5,
    descripcionBien: 'Servicio de diagnóstico y recuperación de disco SSD Kingston 512GB.',
    tipoReclamo: 'Reclamo',
    detalleReclamo: 'Solicito revisión adicional de dos carpetas de respaldo que no figuran en el listado inicial.',
    pedidoConsumidor: 'Verificación técnica complementaria y entrega de informe.',
    autorizoNotif: true,
    website_url: '',
    uploadSessionId: VALID_UUID,
    evidencias: [
      {
        path: `spw/evidencias/${VALID_UUID}/1735300000_1_boleta.pdf`,
        nombre: 'boleta.pdf',
        contentType: 'application/pdf',
        size: 120_000,
      },
    ],
    ...overrides,
  };
}

test('1. Registro válido genera correlativo SPW-2026-000001 / 000002, envía 2 correos SMTP directos y NO crea spw_correos', async () => {
  const db = createMockDb();
  const sentEmails = [];
  const fakeTs = () => ({ __serverTimestamp: true });
  const now = new Date('2026-12-27T15:00:00Z');

  const r1 = await processReclamacion({
    db,
    body: makeValidBody(),
    clientIp: '190.119.10.1',
    nowDate: now,
    serverTimestampFn: fakeTs,
    sendMailFn: async (opts) => {
      sentEmails.push(opts);
      return { messageId: `mock-${sentEmails.length}` };
    },
  });

  assert.equal(r1.ok, true);
  assert.equal(r1.status, 201);
  assert.equal(r1.codigo, 'SPW-2026-000001');
  assert.equal(r1.sla_dias_habiles, 15);
  assert.equal(r1.plazo_improrrogable, true);
  assert.equal(r1.email_consumidor_enviado, true);
  assert.equal(r1.email_admin_enviado, true);

  const r2 = await processReclamacion({
    db,
    body: makeValidBody({ email: 'otro@ejemplo.pe', tipoReclamo: 'Queja' }),
    clientIp: '190.119.10.2',
    nowDate: now,
    serverTimestampFn: fakeTs,
    sendMailFn: async (opts) => {
      sentEmails.push(opts);
      return { messageId: `mock-${sentEmails.length}` };
    },
  });

  assert.equal(r2.ok, true);
  assert.equal(r2.codigo, 'SPW-2026-000002');

  // Cero documentos en spw_correos (sin Firebase Extensions)
  for (const key of db.store.keys()) {
    assert.equal(key.startsWith('spw_correos/'), false, `No debe existir colección spw_correos: ${key}`);
  }

  // Registro inmutable en spw_reclamaciones con serverTimestamp(), datos proveedor y correo_estado
  const rec1 = db.store.get('spw_reclamaciones/SPW-2026-000001');
  assert.ok(rec1);
  assert.deepEqual(rec1.creado_en, { __serverTimestamp: true });
  assert.equal(rec1.proveedor.ruc, '10294168830');
  assert.equal(rec1.proveedor.direccion, 'Cercado, Arequipa, Perú');
  assert.equal(rec1.ip_hash, hashClientIp('190.119.10.1'));
  assert.equal(rec1.correo_estado.consumidor, 'sent');
  assert.equal(rec1.correo_estado.admin, 'sent');

  // Verifica 2 correos enviados directo por nodemailer para r1 y asunto de género para r1 (Reclamo) y r2 (Queja)
  const [consumerMail, adminMail, , adminMailQueja] = sentEmails;
  assert.equal(consumerMail.to, 'cliente@ejemplo.pe');
  assert.equal(consumerMail.replyTo, 'victorchavezd@gmail.com');
  assert.match(consumerMail.from, /victorchavezd@gmail\.com/);
  assert.match(consumerMail.html, /SPW-2026-000001/);
  assert.match(consumerMail.html, /15 días hábiles improrrogables/);

  assert.equal(adminMail.to, 'victorchavezd@gmail.com');
  assert.equal(adminMail.subject, '[SofT(P)Wave] Nuevo Reclamo SPW-2026-000001 — Carlos Mendoza Quispe');
  assert.equal(adminMailQueja.subject, '[SofT(P)Wave] Nueva Queja SPW-2026-000002 — Carlos Mendoza Quispe');
  assert.match(adminMail.html, /spw\/evidencias\/550e8400/);
  assert.match(adminMail.html, /console\.firebase\.google\.com\/project\/missypoweb/);
  assert.doesNotMatch(adminMail.html, /firebasestorage\.googleapis\.com/);
  assert.doesNotMatch(adminMail.html, /alt=media/);
});

test('2. Honeypot lleno rechaza con HTTP 400, 0 escrituras en Firestore y 0 correos SMTP', async () => {
  const db = createMockDb();
  let mailsSent = 0;
  const res = await processReclamacion({
    db,
    body: makeValidBody({ website_url: 'https://spam-bot.invalid' }),
    clientIp: '200.10.20.30',
    nowDate: new Date('2026-12-27T15:00:00Z'),
    serverTimestampFn: () => ({ __serverTimestamp: true }),
    sendMailFn: async () => {
      mailsSent++;
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, 400);
  assert.equal(res.code, 'HONEYPOT_TRIGGERED');
  assert.equal(db.store.size, 0);
  assert.equal(mailsSent, 0);
});

test('3. Rate limit persistente en spw_ratelimit bloquea el 6to intento/hora con HTTP 429 y libera tras 1 hora', async () => {
  const db = createMockDb();
  const fakeTs = () => ({ __serverTimestamp: true });
  const baseMs = Date.parse('2026-12-27T15:00:00Z');
  const attackerIp = '181.65.100.99';

  for (let i = 1; i <= RATE_LIMIT_MAX_ATTEMPTS; i++) {
    const r = await processReclamacion({
      db,
      body: makeValidBody(),
      clientIp: attackerIp,
      nowDate: new Date(baseMs + i * 1000),
      serverTimestampFn: fakeTs,
      sendMailFn: async () => ({ messageId: 'ok' }),
    });
    assert.equal(r.ok, true, `Intento ${i} debe pasar`);
  }

  // 6to intento dentro de la misma hora -> 429
  let blockedMailCalled = false;
  const blocked = await processReclamacion({
    db,
    body: makeValidBody(),
    clientIp: attackerIp,
    nowDate: new Date(baseMs + 60_000),
    serverTimestampFn: fakeTs,
    sendMailFn: async () => {
      blockedMailCalled = true;
    },
  });

  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.code, 'RATE_LIMIT_EXCEEDED');
  assert.ok(blocked.retryAfterSeconds >= 60);
  assert.equal(blockedMailCalled, false);
  assert.equal(db.store.get('spw_counters/reclamaciones_2026').seq, 5);

  for (const key of db.store.keys()) {
    assert.equal(key.includes(attackerIp), false);
  }

  // Después de 61 minutos la ventana se renueva y permite nuevamente
  const afterWindow = await processReclamacion({
    db,
    body: makeValidBody(),
    clientIp: attackerIp,
    nowDate: new Date(baseMs + 61 * 60 * 1000),
    serverTimestampFn: fakeTs,
    sendMailFn: async () => ({ messageId: 'ok' }),
  });
  assert.equal(afterWindow.ok, true);
  assert.equal(afterWindow.codigo, 'SPW-2026-000006');
});

test('4. Validación estricta de rutas de evidencias por regex, MIME, tamaño y cantidad (máx. 5)', () => {
  assert.equal(
    EVIDENCIA_PATH_REGEX.test(`spw/evidencias/${VALID_UUID}/1735300000_1_foto.jpg`),
    true
  );

  const wrongPrefix = validateReclamacionPayload(
    makeValidBody({
      evidencias: [{ path: `myp/evidencias/${VALID_UUID}/foto.jpg`, nombre: 'foto.jpg', contentType: 'image/jpeg', size: 1000 }],
    })
  );
  assert.equal(wrongPrefix.ok, false);

  const traversal = validateReclamacionPayload(
    makeValidBody({
      evidencias: [{ path: `spw/evidencias/${VALID_UUID}/../otro.jpg`, nombre: 'otro.jpg', contentType: 'image/jpeg', size: 1000 }],
    })
  );
  assert.equal(traversal.ok, false);

  const sixFiles = Array.from({ length: 6 }, (_, i) => ({
    path: `spw/evidencias/${VALID_UUID}/f_${i}.png`,
    nombre: `f_${i}.png`,
    contentType: 'image/png',
    size: 2048,
  }));
  assert.equal(validateReclamacionPayload(makeValidBody({ evidencias: sixFiles })).ok, false);

  assert.equal(
    validateReclamacionPayload(
      makeValidBody({
        evidencias: [{ path: `spw/evidencias/${VALID_UUID}/big.png`, nombre: 'big.png', contentType: 'image/png', size: 6 * 1024 * 1024 }],
      })
    ).ok,
    false
  );

  assert.equal(
    validateReclamacionPayload(
      makeValidBody({
        evidencias: [{ path: `spw/evidencias/${VALID_UUID}/payload.js`, nombre: 'payload.js', contentType: 'application/javascript', size: 1024 }],
      })
    ).ok,
    false
  );
});

test('5. Escape anti-XSS en plantillas HTML y validación DNI/RUC/menor de edad', async () => {
  assert.equal(validateReclamacionPayload(makeValidBody({ tipoDoc: 'DNI', numDoc: '123' })).ok, false);
  assert.equal(validateReclamacionPayload(makeValidBody({ esMenor: true, apoderadoNombre: '', apoderadoDoc: '' })).ok, false);

  const db = createMockDb();
  const sent = [];
  const xssBody = makeValidBody({
    nombre: '<script>alert(1)</script>',
    detalleReclamo: 'Intento de <img src=x onerror=alert(1)> en detalle de reclamación.',
  });
  const res = await processReclamacion({
    db,
    body: xssBody,
    clientIp: '190.119.55.55',
    nowDate: new Date('2026-12-27T16:00:00Z'),
    serverTimestampFn: () => ({ __serverTimestamp: true }),
    sendMailFn: async (opts) => {
      sent.push(opts);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(sent.length, 2);
  for (const m of sent) {
    assert.doesNotMatch(m.html, /<script>/i);
    assert.match(m.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  }
});

test('6. Resiliencia SMTP: si falla Gmail transitoriamente, el reclamo NO se pierde y registra correo_estado=failed', async () => {
  const db = createMockDb();
  const errors = [];
  const res = await processReclamacion({
    db,
    body: makeValidBody(),
    clientIp: '190.119.77.77',
    nowDate: new Date('2026-12-27T17:00:00Z'),
    serverTimestampFn: () => ({ __serverTimestamp: true }),
    sendMailFn: async () => {
      throw new Error('SMTP_TIMEOUT');
    },
    onMailError: (target, codigo, err) => errors.push({ target, codigo, msg: err.message }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 201);
  assert.equal(res.codigo, 'SPW-2026-000001');
  assert.equal(res.email_consumidor_enviado, false);
  assert.equal(res.email_admin_enviado, false);
  assert.equal(errors.length, 2);

  const saved = db.store.get('spw_reclamaciones/SPW-2026-000001');
  assert.equal(saved.correo_estado.consumidor, 'failed');
  assert.equal(saved.correo_estado.admin, 'failed');
});
