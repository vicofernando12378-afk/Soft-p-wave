/**
 * Libro de Reclamaciones Virtual — SofT(P)Wave (Perú)
 * Cumplimiento: Ley N° 29571, D.S. N° 011-2011-PCM y D.S. N° 101-2022-PCM (Ley N° 31435)
 *
 * Arquitectura segura:
 * - Valida todos los campos obligatorios del Anexo I antes de enviar.
 * - Sube evidencias opcionales (máx. 5 archivos, <= 5 MB, image/* o application/pdf)
 *   a Storage `spw/evidencias/{sessionId}/{fileName}` sin solicitar URLs públicas.
 * - Envía el payload (incluyendo honeypot anti-spam) vía HTTPS POST a la Cloud Function
 *   `registrarReclamacionSpw`, la cual asigna la numeración correlativa atómica real
 *   (`SPW-YYYY-000001`), sella `serverTimestamp()` y despacha constancia + alerta desde servidor.
 */
import { ref, uploadBytes } from 'firebase/storage';
import { storage, RECLAMACIONES_ENDPOINT } from './firebase.js';

export const PROVEEDOR = Object.freeze({
  razonSocial: 'Victor Chavez (SofT(P)Wave — IA & Soluciones Digitales)',
  ruc: '10294168830',
  direccion: 'Cercado, Arequipa, Perú',
  establecimiento: 'Establecimiento Virtual — https://soft-p-wave.web.app',
  emailSoporte: 'victorchavezd@gmail.com',
  whatsapp: '51913249330',
});

const MAX_EVIDENCIAS = 5;
const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
const ALLOWED_MIME_REGEX = /^(image\/.+|application\/pdf)$/;

const UBIGEO_PERU = {
  Arequipa: {
    Arequipa: [
      'Arequipa (Cercado)', 'Alto Selva Alegre', 'Cayma', 'Cerro Colorado', 'Characato',
      'Chiguata', 'Jacobo Hunter', 'José Luis Bustamante y Rivero', 'La Joya',
      'Mariano Melgar', 'Miraflores', 'Mollebaya', 'Paucarpata', 'Pocsi', 'Polobaya',
      'Quequeña', 'Sabandía', 'Sachaca', 'Socabaya', 'Tiabaya', 'Uchumayo',
      'Vítor', 'Yanahuara', 'Yarabamba', 'Yura',
    ],
    Camaná: ['Camaná', 'José María Quimper', 'Mariano Nicolás Valcárcel', 'Mariscal Cáceres', 'Nicolás de Piérola', 'Ocoña', 'Quilca', 'Samuel Pastor'],
    Caylloma: ['Chivay', 'Achoma', 'Cabanaconde', 'Callalli', 'Coporaque', 'Huambo', 'Huanca', 'Ichupampa', 'Lari', 'Lluta', 'Maca', 'Madrigal', 'Majes', 'San Antonio de Chuca', 'Sibayo', 'Tapay', 'Tuti', 'Yanque'],
    Islay: ['Mollendo', 'Cocachacra', 'Dean Valdivia', 'Islay', 'Mejía', 'Punta de Bombón'],
  },
  Lima: {
    Lima: [
      'Lima (Cercado)', 'Ancón', 'Ate', 'Barranco', 'Breña', 'Carabayllo', 'Chaclacayo',
      'Chorrillos', 'Cieneguilla', 'Comas', 'El Agustino', 'Independencia', 'Jesús María',
      'La Molina', 'La Victoria', 'Lince', 'Los Olivos', 'Lurigancho', 'Lurín',
      'Magdalena del Mar', 'Miraflores', 'Pachacámac', 'Pucusana', 'Pueblo Libre',
      'Puente Piedra', 'Punta Hermosa', 'Punta Negra', 'Rímac', 'San Bartolo', 'San Borja',
      'San Isidro', 'San Juan de Lurigancho', 'San Juan de Miraflores', 'San Luis',
      'San Martín de Porres', 'San Miguel', 'Santa Anita', 'Santa María del Mar',
      'Santa Rosa', 'Santiago de Surco', 'Surquillo', 'Villa El Salvador', 'Villa María del Triunfo',
    ],
    Callao: ['Callao', 'Bellavista', 'Carmen de la Legua', 'La Perla', 'La Punta', 'Mi Perú', 'Ventanilla'],
  },
};

function generateSessionId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function sanitizeFileName(name, index) {
  const parts = String(name || 'evidencia').split('.');
  const rawExt = parts.length > 1 ? parts.pop() : 'bin';
  const ext = rawExt.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 8) || 'bin';
  const base = parts
    .join('_')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 48) || `archivo_${index + 1}`;
  return `${Date.now()}_${index + 1}_${base}.${ext}`;
}

function validatePayload(data) {
  if (!data.nombre || data.nombre.length < 2 || data.nombre.length > 100) {
    return 'Ingresa tu nombre completo (entre 2 y 100 caracteres).';
  }
  if (!data.apellido || data.apellido.length < 2 || data.apellido.length > 100) {
    return 'Ingresa tus apellidos completos (entre 2 y 100 caracteres).';
  }
  if (data.tipoDoc === 'DNI' && !/^\d{8}$/.test(data.numDoc)) {
    return 'El DNI debe contener exactamente 8 dígitos numéricos.';
  }
  if (data.tipoDoc === 'RUC' && !/^\d{11}$/.test(data.numDoc)) {
    return 'El RUC debe contener exactamente 11 dígitos numéricos.';
  }
  if (data.tipoDoc === 'CE' && !/^[a-zA-Z0-9]{9,12}$/.test(data.numDoc)) {
    return 'El Carné de Extranjería debe contener entre 9 y 12 caracteres alfanuméricos.';
  }
  if (data.tipoDoc === 'PASAPORTE' && !/^[a-zA-Z0-9]{5,12}$/.test(data.numDoc)) {
    return 'El Pasaporte debe contener entre 5 y 12 caracteres alfanuméricos.';
  }

  const phoneDigits = data.telefono.replace(/[\s\-+()]/g, '');
  if (!/^\d{7,15}$/.test(phoneDigits)) {
    return 'Ingresa un teléfono o celular válido (entre 7 y 15 dígitos).';
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
    return 'Ingresa un correo electrónico válido para enviarte tu constancia.';
  }
  if (!data.departamento || !data.provincia || !data.distrito) {
    return 'Completa tu ubicación (departamento, provincia y distrito).';
  }
  if (!data.domicilio || data.domicilio.length < 5 || data.domicilio.length > 200) {
    return 'Ingresa tu domicilio o dirección de referencia (entre 5 y 200 caracteres).';
  }
  if (data.esMenor) {
    if (!data.apoderadoNombre || data.apoderadoNombre.length < 4) {
      return 'Para menores de edad, indica el nombre completo del padre, madre o apoderado.';
    }
    if (!data.apoderadoDoc || data.apoderadoDoc.length < 5) {
      return 'Para menores de edad, indica el documento de identidad del apoderado.';
    }
  }
  if (!['Servicio', 'Producto'].includes(data.tipoBien)) {
    return 'Selecciona si se trata de un Servicio o un Producto.';
  }
  if (Number.isNaN(data.montoReclamado) || data.montoReclamado < 0) {
    return 'El monto reclamado debe ser un número mayor o igual a 0.';
  }
  if (!data.descripcionBien || data.descripcionBien.length < 10 || data.descripcionBien.length > 500) {
    return 'La descripción del bien o servicio debe tener entre 10 y 500 caracteres.';
  }
  if (!['Reclamo', 'Queja'].includes(data.tipoReclamo)) {
    return 'Selecciona si tu solicitud es un Reclamo o una Queja.';
  }
  if (!data.detalleReclamo || data.detalleReclamo.length < 15 || data.detalleReclamo.length > 1500) {
    return 'El detalle del reclamo o queja debe tener entre 15 y 1500 caracteres.';
  }
  if (!data.pedidoConsumidor || data.pedidoConsumidor.length < 5 || data.pedidoConsumidor.length > 500) {
    return 'Especifica claramente el pedido o solución solicitada (mínimo 5 caracteres).';
  }
  if (!data.autorizoNotif) {
    return 'Debes confirmar la declaración de veracidad y autorización de notificación para registrar la hoja.';
  }
  return null;
}

function initLibroReclamaciones() {
  const form = document.getElementById('reclamaciones-form');
  if (!form) return;

  const depSelect = document.getElementById('lr-departamento');
  const provSelect = document.getElementById('lr-provincia');
  const distSelect = document.getElementById('lr-distrito');
  const ubigeoSelectWrap = document.getElementById('lr-ubigeo-selects');
  const ubigeoOtroWrap = document.getElementById('lr-ubigeo-otro');
  const depOtroInput = document.getElementById('lr-dep-otro');
  const provOtroInput = document.getElementById('lr-prov-otro');
  const distOtroInput = document.getElementById('lr-dist-otro');

  const esMenorCheck = document.getElementById('lr-es-menor');
  const apoderadoBox = document.getElementById('lr-apoderado-box');
  const apoderadoNombre = document.getElementById('lr-apoderado-nombre');
  const apoderadoDoc = document.getElementById('lr-apoderado-doc');

  const categoriaSelect = document.getElementById('lr-categoria');
  const descripcionBien = document.getElementById('lr-descripcion-bien');

  const fileInput = document.getElementById('lr-evidencias');
  const fileListEl = document.getElementById('lr-evidencias-list');
  const errorBox = document.getElementById('lr-error');
  const submitBtn = document.getElementById('lr-submit-btn');
  const successSection = document.getElementById('lr-success');
  const formCard = document.getElementById('lr-form-card');

  const evidencias = []; // { file, previewUrl }

  function showError(msg) {
    if (!errorBox) return;
    if (!msg) {
      errorBox.style.display = 'none';
      errorBox.textContent = '';
      return;
    }
    errorBox.textContent = msg;
    errorBox.style.display = 'block';
    errorBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // Fecha actual orientativa en encabezado (la fecha oficial definitiva la estampa el servidor)
  const fechaPreviewEl = document.getElementById('lr-fecha-hoy');
  if (fechaPreviewEl) {
    fechaPreviewEl.textContent = new Intl.DateTimeFormat('es-PE', {
      timeZone: 'America/Lima',
      dateStyle: 'long',
    }).format(new Date());
  }

  // Toggle Menor de edad / Apoderado (Anexo I INDECOPI)
  if (esMenorCheck && apoderadoBox) {
    esMenorCheck.addEventListener('change', () => {
      const checked = esMenorCheck.checked;
      apoderadoBox.style.display = checked ? 'grid' : 'none';
      if (apoderadoNombre) apoderadoNombre.required = checked;
      if (apoderadoDoc) apoderadoDoc.required = checked;
    });
  }

  // Selector dinámico de Ubigeo
  function populateSelect(selectEl, items, placeholder) {
    selectEl.innerHTML = '';
    const opt0 = document.createElement('option');
    opt0.value = '';
    opt0.textContent = placeholder;
    selectEl.appendChild(opt0);
    items.forEach((item) => {
      const opt = document.createElement('option');
      opt.value = item;
      opt.textContent = item;
      selectEl.appendChild(opt);
    });
  }

  if (depSelect) {
    depSelect.addEventListener('change', () => {
      const dep = depSelect.value;
      if (dep === 'Otro') {
        ubigeoSelectWrap.style.display = 'none';
        ubigeoOtroWrap.style.display = 'grid';
        provSelect.required = false;
        distSelect.required = false;
        depOtroInput.required = true;
        provOtroInput.required = true;
        distOtroInput.required = true;
      } else {
        ubigeoSelectWrap.style.display = 'grid';
        ubigeoOtroWrap.style.display = 'none';
        depOtroInput.required = false;
        provOtroInput.required = false;
        distOtroInput.required = false;
        provSelect.required = true;
        distSelect.required = true;

        const provs = dep && UBIGEO_PERU[dep] ? Object.keys(UBIGEO_PERU[dep]) : [];
        populateSelect(provSelect, provs, 'Selecciona provincia...');
        populateSelect(distSelect, [], 'Selecciona distrito...');
        provSelect.disabled = provs.length === 0;
        distSelect.disabled = true;
      }
    });
  }

  if (provSelect) {
    provSelect.addEventListener('change', () => {
      const dep = depSelect.value;
      const prov = provSelect.value;
      const dists = dep && prov && UBIGEO_PERU[dep]?.[prov] ? UBIGEO_PERU[dep][prov] : [];
      populateSelect(distSelect, dists, 'Selecciona distrito...');
      distSelect.disabled = dists.length === 0;
    });
  }

  // Categoría orientativa SofT(P)Wave
  if (categoriaSelect && descripcionBien) {
    categoriaSelect.addEventListener('change', () => {
      const val = categoriaSelect.value;
      if (val && descripcionBien.value.trim() === '') {
        descripcionBien.placeholder = `Describe el servicio "${val}", fecha aproximada de contratación o número de orden...`;
      }
    });
  }

  // Gestión segura de evidencias (máx. 5, <= 5MB, solo imágenes y PDF)
  function renderEvidencias() {
    if (!fileListEl) return;
    fileListEl.innerHTML = '';
    evidencias.forEach((entry, idx) => {
      const card = document.createElement('div');
      card.className = 'lr-file-chip';

      const meta = document.createElement('div');
      meta.className = 'lr-file-meta';

      if (entry.previewUrl) {
        const img = document.createElement('img');
        img.src = entry.previewUrl;
        img.alt = entry.file.name;
        img.className = 'lr-file-thumb';
        meta.appendChild(img);
      } else {
        const icon = document.createElement('span');
        icon.className = 'lr-file-pdf-badge';
        icon.textContent = 'PDF';
        meta.appendChild(icon);
      }

      const info = document.createElement('div');
      info.className = 'lr-file-info';
      const nameEl = document.createElement('span');
      nameEl.className = 'lr-file-name';
      nameEl.textContent = entry.file.name;
      const sizeEl = document.createElement('span');
      sizeEl.className = 'lr-file-size';
      sizeEl.textContent = `${(entry.file.size / (1024 * 1024)).toFixed(2)} MB`;
      info.appendChild(nameEl);
      info.appendChild(sizeEl);
      meta.appendChild(info);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'lr-file-remove';
      removeBtn.setAttribute('aria-label', `Quitar ${entry.file.name}`);
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => {
        if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
        evidencias.splice(idx, 1);
        renderEvidencias();
      });

      card.appendChild(meta);
      card.appendChild(removeBtn);
      fileListEl.appendChild(card);
    });
  }

  if (fileInput) {
    fileInput.addEventListener('change', () => {
      showError(null);
      const selected = Array.from(fileInput.files || []);
      if (evidencias.length + selected.length > MAX_EVIDENCIAS) {
        showError(`Se permite un máximo de ${MAX_EVIDENCIAS} archivos de evidencia.`);
        fileInput.value = '';
        return;
      }

      for (const file of selected) {
        if (file.size > MAX_FILE_BYTES) {
          showError(`El archivo "${file.name}" supera el límite de 5 MB.`);
          continue;
        }
        if (!ALLOWED_MIME_REGEX.test(file.type)) {
          showError(`El archivo "${file.name}" no está permitido. Solo se aceptan imágenes o PDF.`);
          continue;
        }
        const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : null;
        evidencias.push({ file, previewUrl });
      }
      renderEvidencias();
      fileInput.value = '';
    });
  }

  async function uploadEvidencias(sessionId) {
    if (evidencias.length === 0) return [];
    if (!storage) {
      throw new Error('Firebase Storage no está configurado para subir evidencias en este entorno.');
    }

    const uploaded = [];
    for (let i = 0; i < evidencias.length; i++) {
      const { file } = evidencias[i];
      const safeName = sanitizeFileName(file.name, i);
      const storagePath = `spw/evidencias/${sessionId}/${safeName}`;
      const fileRef = ref(storage, storagePath);
      // Create-only upload: nunca solicita getDownloadURL() porque Storage prohíbe lectura pública.
      await uploadBytes(fileRef, file, {
        contentType: file.type,
        customMetadata: {
          originalName: file.name.slice(0, 120),
          uploadSession: sessionId,
        },
      });
      uploaded.push({
        path: storagePath,
        nombre: file.name.slice(0, 120),
        contentType: file.type,
        size: file.size,
      });
    }
    return uploaded;
  }

  function populateSuccessReceipt(result, submitted) {
    const setText = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };

    const codigo = result.codigo || 'PENDIENTE';
    const fechaOficial =
      result.fecha_oficial_lima ||
      new Intl.DateTimeFormat('es-PE', {
        timeZone: 'America/Lima',
        dateStyle: 'long',
        timeStyle: 'short',
      }).format(new Date());

    setText('lr-ticket-code', codigo);
    setText('lr-res-codigo', codigo);
    setText('lr-res-fecha', fechaOficial);
    setText('lr-res-email', submitted.email);
    setText('lr-res-consumidor', `${submitted.nombre} ${submitted.apellido}`);
    setText('lr-res-doc', `${submitted.tipoDoc}: ${submitted.numDoc}`);
    setText('lr-res-telefono', submitted.telefono);
    setText('lr-res-direccion', `${submitted.domicilio} — ${submitted.distrito}, ${submitted.provincia}, ${submitted.departamento}`);
    setText('lr-res-bien', `${submitted.tipoBien}${submitted.categoria ? ` (${submitted.categoria})` : ''}`);
    setText('lr-res-monto', `S/ ${Number(submitted.montoReclamado).toFixed(2)}`);
    setText('lr-res-desc-bien', submitted.descripcionBien);
    setText('lr-res-tipo', submitted.tipoReclamo);
    setText('lr-res-detalle', submitted.detalleReclamo);
    setText('lr-res-pedido', submitted.pedidoConsumidor);
    setText(
      'lr-res-evidencias',
      submitted.evidenciasCount > 0
        ? `${submitted.evidenciasCount} archivo(s) adjunto(s) resguardado(s) de forma privada`
        : 'Sin archivos adjuntos'
    );

    const apoderadoRow = document.getElementById('lr-res-apoderado-row');
    if (apoderadoRow) {
      if (submitted.esMenor) {
        apoderadoRow.style.display = 'table-row';
        setText('lr-res-apoderado', `${submitted.apoderadoNombre} (${submitted.apoderadoDoc})`);
      } else {
        apoderadoRow.style.display = 'none';
      }
    }

    const waBtn = document.getElementById('lr-wa-btn');
    if (waBtn) {
      const waText = encodeURIComponent(
        `Hola SofT(P)Wave, deseo consultar el estado de mi hoja de reclamación con código ${codigo}.`
      );
      waBtn.href = `https://wa.me/${PROVEEDOR.whatsapp}?text=${waText}`;
    }

    const copyBtn = document.getElementById('lr-copy-btn');
    if (copyBtn) {
      copyBtn.onclick = () => {
        navigator.clipboard?.writeText(codigo).then(() => {
          const orig = copyBtn.textContent;
          copyBtn.textContent = '¡Código copiado!';
          setTimeout(() => {
            copyBtn.textContent = orig;
          }, 2000);
        });
      };
    }

    const printBtn = document.getElementById('lr-print-btn');
    if (printBtn) {
      printBtn.onclick = () => window.print();
    }

    if (formCard) formCard.style.display = 'none';
    if (successSection) {
      successSection.style.display = 'block';
      successSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    showError(null);

    const isOtro = depSelect.value === 'Otro';
    const rawData = {
      nombre: (document.getElementById('lr-nombre')?.value || '').trim(),
      apellido: (document.getElementById('lr-apellido')?.value || '').trim(),
      tipoDoc: (document.getElementById('lr-tipo-doc')?.value || 'DNI').toUpperCase(),
      numDoc: (document.getElementById('lr-num-doc')?.value || '').trim(),
      telefono: (document.getElementById('lr-telefono')?.value || '').trim(),
      email: (document.getElementById('lr-email')?.value || '').trim().toLowerCase(),
      departamento: isOtro ? (depOtroInput?.value || '').trim() : (depSelect?.value || '').trim(),
      provincia: isOtro ? (provOtroInput?.value || '').trim() : (provSelect?.value || '').trim(),
      distrito: isOtro ? (distOtroInput?.value || '').trim() : (distSelect?.value || '').trim(),
      domicilio: (document.getElementById('lr-domicilio')?.value || '').trim(),
      esMenor: Boolean(esMenorCheck?.checked),
      apoderadoNombre: (apoderadoNombre?.value || '').trim(),
      apoderadoDoc: (apoderadoDoc?.value || '').trim(),
      tipoBien: form.querySelector('input[name="tipoBien"]:checked')?.value || 'Servicio',
      categoria: (categoriaSelect?.value || '').trim(),
      montoReclamado: Number(document.getElementById('lr-monto')?.value || 0),
      descripcionBien: (descripcionBien?.value || '').trim(),
      tipoReclamo: form.querySelector('input[name="tipoReclamo"]:checked')?.value || 'Reclamo',
      detalleReclamo: (document.getElementById('lr-detalle')?.value || '').trim(),
      pedidoConsumidor: (document.getElementById('lr-pedido')?.value || '').trim(),
      autorizoNotif: Boolean(document.getElementById('lr-autorizo')?.checked),
      // Campo honeypot anti-spam (debe llegar vacío desde usuarios reales)
      website_url: (document.getElementById('lr-hp-website')?.value || '').trim(),
    };

    const validationError = validatePayload(rawData);
    if (validationError) {
      showError(validationError);
      return;
    }

    submitBtn.disabled = true;
    const origBtnText = submitBtn.innerHTML;
    submitBtn.textContent = 'REGISTRANDO HOJA DE RECLAMACIÓN...';

    try {
      const uploadSessionId = generateSessionId();
      const uploadedEvidencias = await uploadEvidencias(uploadSessionId);

      const response = await fetch(RECLAMACIONES_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...rawData,
          uploadSessionId,
          evidencias: uploadedEvidencias,
        }),
      });

      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.ok) {
        throw new Error(
          body.error ||
            'No se pudo completar el registro en este momento. Por favor intenta nuevamente o escríbenos a victorchavezd@gmail.com.'
        );
      }

      populateSuccessReceipt(body, {
        ...rawData,
        evidenciasCount: uploadedEvidencias.length,
      });
    } catch (err) {
      console.error('Error registrando hoja de reclamación:', err);
      showError(
        err?.message ||
          'Ocurrió un error al registrar tu hoja de reclamación. Intenta nuevamente o contáctanos por correo a victorchavezd@gmail.com.'
      );
      submitBtn.disabled = false;
      submitBtn.innerHTML = origBtnText;
    }
  });
}

document.addEventListener('DOMContentLoaded', initLibroReclamaciones);
