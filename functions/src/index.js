/**
 * Cloud Functions v2 Entry Point — SofT(P)Wave (codebase aislado: "softpwave")
 *
 * Aislamiento multi-app en `missypoweb`:
 * - Codebase propio "softpwave" (NO toca ni reemplaza funciones de `missy-po-crm` ni `ext-*`).
 * - Protección de costos Blaze: `minInstances: 0`, `maxInstances: 3`, `memory: "256MiB"`, `timeoutSeconds: 30`.
 * - CORS restringido estrictamente a `https://soft-p-wave.web.app`.
 * - Envío SMTP directo con `nodemailer` (Gmail `victorchavezd@gmail.com`) + Secret Manager (`SPW_GMAIL_APP_PASSWORD`),
 *   eliminando dependencia de Firebase Extensions (`firestore-send-email`).
 */
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import * as logger from 'firebase-functions/logger';
import nodemailer from 'nodemailer';

import { PROVEEDOR, extractClientIp, processReclamacion } from './reclamacionCore.js';

if (getApps().length === 0) {
  initializeApp();
}

const db = getFirestore();
const spwGmailAppPassword = defineSecret('SPW_GMAIL_APP_PASSWORD');

function createGmailTransporter(appPassword) {
  return nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user: PROVEEDOR.adminEmail,
      pass: appPassword,
    },
  });
}

export const registrarReclamacionSpw = onRequest(
  {
    region: 'us-central1',
    memory: '256MiB',
    timeoutSeconds: 30,
    minInstances: 0,
    maxInstances: 3,
    invoker: 'public',
    cors: ['https://soft-p-wave.web.app'],
    secrets: [spwGmailAppPassword],
  },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).json({ ok: false, error: 'Método no permitido. Usa POST.' });
      return;
    }

    try {
      const clientIp = extractClientIp(req);
      const appPass = spwGmailAppPassword.value().trim();
      const transporter = createGmailTransporter(appPass);

      const result = await processReclamacion({
        db,
        body: req.body,
        clientIp,
        nowDate: new Date(),
        serverTimestampFn: () => FieldValue.serverTimestamp(),
        sendMailFn: (mailOptions) => transporter.sendMail(mailOptions),
        onMailError: (target, codigo, err) => {
          logger.error('Error enviando correo SMTP directo', {
            target,
            codigo,
            message: err?.message || String(err),
          });
        },
      });

      if (result.status === 429 && result.retryAfterSeconds) {
        res.set('Retry-After', String(result.retryAfterSeconds));
      }

      if (!result.ok) {
        logger.warn('Reclamación rechazada', {
          status: result.status,
          code: result.code || 'VALIDATION_ERROR',
        });
        res.status(result.status).json({ ok: false, error: result.error });
        return;
      }

      logger.info('Reclamación registrada y procesada', {
        codigo: result.codigo,
        emailConsumidor: result.email_consumidor_enviado,
        emailAdmin: result.email_admin_enviado,
      });

      res.status(201).json({
        ok: true,
        codigo: result.codigo,
        fecha_oficial_lima: result.fecha_oficial_lima,
        sla_dias_habiles: result.sla_dias_habiles,
        plazo_improrrogable: result.plazo_improrrogable,
        email_consumidor_enviado: result.email_consumidor_enviado,
      });
    } catch (err) {
      logger.error('Error interno en registrarReclamacionSpw', err);
      res.status(500).json({
        ok: false,
        error: 'Error interno al registrar la hoja de reclamación. Por favor intenta nuevamente.',
      });
    }
  }
);
