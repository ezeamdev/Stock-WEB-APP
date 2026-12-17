// ─── SEGURIDAD: ESCAPE HTML ─────────────────────────────────────────────────
// Usar esc() en TODO innerHTML que contenga datos externos (artículos, archivos,
// proveedores, clientes, etc.) para prevenir XSS.
// Fuentes de datos externas en esta app: Excel importado, campos de usuario,
// nombres de artículos/proveedores/clientes cargados desde Firestore.

/**
 * Escapa caracteres HTML especiales para uso seguro en innerHTML.
 * Convierte: & < > " ' → entidades HTML.
 * @param {*} v — valor a escapar (se convierte a string)
 * @returns {string}
 */
// ═══════════════════════════════════════════════════════════════════
// SISTEMA DE MIGRACIONES DE ESQUEMA
// ═══════════════════════════════════════════════════════════════════
// La versión del esquema vive en data/meta (doc separado de data/main
// para no competir con el límite de 1MB ni con escrituras frecuentes).
// Cada migración se ejecuta UNA sola vez, de forma idempotente: si se
// vuelve a correr por error, no debe duplicar ni corromper datos.

const SCHEMA_VERSION_ACTUAL = 5;

const ARTICULO_ID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * uuidv4 — generador simple sin dependencias externas.
 * No requiere criptografía fuerte (no es para seguridad, solo identidad interna).
 */
function generarUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

function nuevoArticuloId() {
  const idsUsados = new Set(Object.values(state.inventario || {})
    .map(item => item && typeof item.articuloId === 'string' ? item.articuloId.toLowerCase() : '')
    .filter(Boolean));
  let articuloId;
  do {
    articuloId = generarUUID();
  } while (idsUsados.has(articuloId.toLowerCase()));
  return articuloId;
}

function completarArticuloIds(inventario) {
  const idsUsados = new Set();
  let asignados = 0;

  Object.values(inventario).forEach(item => {
    if (!item || typeof item !== 'object') {
      throw new Error('No se puede asignar articuloId: hay un artículo con estructura inválida.');
    }

    const idActual = item.articuloId;
    const idNormalizado = typeof idActual === 'string' ? idActual.toLowerCase() : '';
    if (!ARTICULO_ID_UUID_RE.test(idActual || '') || idsUsados.has(idNormalizado)) {
      let nuevoId;
      do {
        nuevoId = generarUUID();
      } while (idsUsados.has(nuevoId.toLowerCase()));
      item.articuloId = nuevoId;
      asignados++;
    }

    idsUsados.add(item.articuloId.toLowerCase());
  });

  return asignados;
}

function codigoProveedorPredeterminado(codigo) {
  return `PENDIENTE-${codigo || 'ARTICULO'}`;
}

/**
 * Migración 1 → 2: asignar articuloId (UUID) a todos los artículos
 * que todavía no lo tengan. NO toca ventas/compras/ajustes/kardex
 * históricos — esos siguen referenciando por código, y el sistema
 * sigue funcionando con ambos esquemas en paralelo (ver resolverArticulo()).
 *
 * Idempotente: si un artículo ya tiene articuloId, no se modifica.
 */
async function migracion_002_asignarUUIDsArticulos() {
  let asignados = 0;
  Object.values(state.inventario).forEach(item => { // incluye eliminados: todos necesitan UUID
    if (!item.articuloId) {
      item.articuloId = generarUUID();
      asignados++;
    }
  });
  if (asignados > 0 && !(await save())) {
    throw new Error('No se pudieron guardar los articuloId asignados.');
  }
  console.info(`[migración 002] UUIDs asignados a ${asignados} artículo(s).`);
  return { asignados };
}

/** Tabla de migraciones — agregar nuevas al final, nunca reordenar ni borrar */
/**
 * Migración 1 → 3: asignar campo ts (timestamp numérico) a todos los lotes de
 * ventas que no lo tienen. Sin ts, Firestore los excluye silenciosamente de
 * queries con orderBy('ts'), lo que provocaba que ventas históricas no
 * aparecieran en el historial.
 *
 * El ts asignado se deriva de fechaImportacion (ISO string) si existe,
 * o de fechaLabel (dd/mm/aaaa) como fallback, o de Date.now() como último
 * recurso (se preserva el orden relativo aunque no el timestamp exacto).
 *
 * Idempotente: si el doc ya tiene ts numérico > 0, no se toca.
 */
async function migracion_003_asignarTsAVentasLegacy() {
  const docs = await fbCol('ventas').get();

  // Construir lista de operaciones pendientes (solo docs sin ts válido)
  const ops = [];
  docs.forEach(d => {
    const data = d.data();
    if (data.ts && typeof data.ts === 'number' && data.ts > 0) return; // idempotente

    let ts = 0;
    if (data.fechaImportacion) {
      ts = new Date(data.fechaImportacion).getTime();
    } else if (data.fechaLabel) {
      const [dd, mm, yyyy] = data.fechaLabel.split('/');
      if (dd && mm && yyyy) ts = new Date(+yyyy, +mm - 1, +dd).getTime();
    }
    if (!ts || isNaN(ts)) ts = Date.now();

    ops.push({ ref: fbCol('ventas').doc(d.id), ts });
  });

  // Ejecutar en chunks de ≤450 ops — mismo límite seguro que cambiarCodigoArticulo()
  const CHUNK = 450;
  for (let i = 0; i < ops.length; i += CHUNK) {
    const batch = fbDb.batch();
    ops.slice(i, i + CHUNK).forEach(op => batch.update(op.ref, { ts: op.ts }));
    await batch.commit();
  }

  const actualizados = ops.length;
  console.info(`[migración 003] ts asignado a ${actualizados} lote(s) de ventas legacy en ${Math.ceil(actualizados / CHUNK)} batch(es).`);
  return { actualizados };
}

/** Migración 3 → 4: agregar un código de proveedor a artículos existentes. */
async function migracion_004_agregarCodigoProveedor() {
  let asignados = 0;
  Object.values(state.inventario).forEach(item => {
    if (!String(item.codigoProveedor || '').trim()) {
      item.codigoProveedor = codigoProveedorPredeterminado(item.codigo);
      asignados++;
    }
  });
  if (asignados > 0 && !(await save())) {
    throw new Error('No se pudieron guardar los códigos de proveedor predeterminados.');
  }
  console.info(`[migración 004] Código de proveedor asignado a ${asignados} artículo(s).`);
  return { asignados };
}

/** Migración 4 → 5: completar UUID faltantes, inválidos o duplicados. */
async function migracion_005_completarArticuloIds() {
  const asignados = completarArticuloIds(state.inventario);
  if (asignados > 0 && !(await save())) {
    throw new Error('No se pudieron guardar los articuloId asignados.');
  }
  console.info(`[migración 005] articuloId completados o corregidos: ${asignados}.`);
  return { asignados };
}

const MIGRACIONES = [
  { version: 2, fn: migracion_002_asignarUUIDsArticulos, desc: 'Asignar articuloId (UUID) a artículos existentes' },
  { version: 3, fn: migracion_003_asignarTsAVentasLegacy, desc: 'Asignar ts numérico a lotes de ventas legacy sin timestamp' },
  { version: 4, fn: migracion_004_agregarCodigoProveedor, desc: 'Agregar código de proveedor a artículos existentes' },
  { version: 5, fn: migracion_005_completarArticuloIds, desc: 'Completar y validar articuloId de artículos existentes' },
];

/**
 * Ejecuta las migraciones pendientes en orden, una sola vez cada una.
 * Se llama al iniciar sesión, antes de cargar datos a memoria.
 */
async function runMigrations() {
  try {
    const metaRef = fbCol('data').doc('meta');
    const metaSnap = await metaRef.get();
    const meta = metaSnap.exists ? metaSnap.data() : { schemaVersion: 1, historial: [] };
    let version = meta.schemaVersion || 1;
    state._inventoryStorageVersion = Number(meta.inventoryStorageVersion) || 1;

    if (version >= SCHEMA_VERSION_ACTUAL) return; // nada pendiente

    // Migrar siempre desde la versión remota que se leyó, no desde una caché anterior.
    const mainSnap = await fbCol('data').doc('main').get();
    if (state._inventoryStorageVersion >= INVENTORY_STORAGE_VERSION) {
      const inventorySnap = await fbCol('inventario').get();
      state.inventario = {};
      inventorySnap.forEach(doc => {
        const item = doc.data();
        if (item.codigo) state.inventario[item.codigo] = item;
      });
      state._inventoryBaseline = cloneInventory(state.inventario);
      state.importLog = mainSnap.exists ? mainSnap.data().importLog || [] : [];
      state._importLogBaseline = cloneJson(state.importLog);
      state._mainVersion = mainSnap.exists ? mainSnap.data().updatedAt || null : null;
    } else if (mainSnap.exists) {
      const main = mainSnap.data();
      state.inventario = main.inventario || {};
      state._inventoryBaseline = cloneInventory(state.inventario);
      state.importLog = main.importLog || [];
      state._importLogBaseline = cloneJson(state.importLog);
      state._mainVersion = main.updatedAt || null;
    } else {
      state.inventario = {};
      state._inventoryBaseline = {};
      state.importLog = [];
      state._importLogBaseline = [];
      state._mainVersion = null;
    }

    const historial = meta.historial || [];
    for (const mig of MIGRACIONES) {
      if (mig.version <= version) continue;
      showSyncStatus(`Migrando esquema v${mig.version}…`, 'loading');
      const resultado = await mig.fn();
      historial.push({
        version: mig.version,
        desc: mig.desc,
        ejecutadaEn: new Date().toISOString(),
        resultado,
      });
      version = mig.version;
    }

    await metaRef.set({ schemaVersion: version, historial }, { merge: true });
    console.info(`[migraciones] Esquema actualizado a versión ${version}.`);
  } catch(e) {
    console.error('[runMigrations] Error:', e);
    // No bloquear el arranque de la app si las migraciones fallan —
    // el sistema sigue funcionando con el esquema anterior.
  }
}

// ═══════════════════════════════════════════════════════════════════
// HISTORIAL DE CAMBIOS DEL ARTÍCULO (auditoría independiente del Kardex)
// ═══════════════════════════════════════════════════════════════════
// El Kardex registra MOVIMIENTOS DE STOCK (venta, compra, ajuste).
// Esta colección registra CAMBIOS DE DATOS del artículo (nombre, código,
// proveedor, código de proveedor, umbral, etc.) — son conceptos distintos y se mantienen separados
// para no mezclar "qué pasó con el stock" con "qué cambió del artículo".

/**
 * Registra un cambio de campo en /historialArticulos/{id}.
 * Se llama desde saveEditArticle, cambiarCodigoArticulo, y cualquier
 * función futura que modifique datos (no stock) de un artículo.
 */
async function registrarCambioArticulo(codigoArticulo, campo, valorAnterior, valorNuevo) {
  const user = window._currentUser || { name: 'Sistema', email: '' };
  const now  = new Date();
  const registro = {
    id: 'hist_' + Date.now() + '_' + Math.random().toString(36).slice(2,6),
    ts: now.getTime(),
    fecha: now.toLocaleDateString('es-AR'),
    hora:  now.toLocaleTimeString('es-AR', { hour:'2-digit', minute:'2-digit' }),
    codigoArticulo, campo,
    valorAnterior: String(valorAnterior ?? ''),
    valorNuevo:    String(valorNuevo ?? ''),
    usuario: user.name, email: user.email,
  };
  try {
    await fbCol('historialArticulos').doc(registro.id).set({
      ...registro, _ts: firebase.firestore.FieldValue.serverTimestamp()
    });
  } catch(e) {
    console.warn('[historialArticulos] save error:', e.code, e.message);
  }
}

/** Muestra el historial de cambios de datos de un artículo en un modal simple. */
async function verHistorialArticulo(cod) {
  const item = state.inventario[cod];
  showSyncStatus('Cargando historial…', 'loading');
  try {
    const docs = await fbCol('historialArticulos').where('codigoArticulo', '==', cod).get();
    const registros = [];
    docs.forEach(d => registros.push(d.data()));
    registros.sort((a,b) => b.ts - a.ts);
    showSyncStatus('Sincronizado ✓', 'ok');

    if (!registros.length) {
      alert(`Sin cambios de datos registrados para "${item?.nombre || cod}".`);
      return;
    }
    const texto = registros.map(r =>
      `${r.fecha} ${r.hora} · ${r.usuario}\n  ${r.campo}: "${r.valorAnterior}" → "${r.valorNuevo}"`
    ).join('\n\n');
    alert(`Historial de cambios — ${item?.nombre || cod}\n\n${texto}`);
  } catch(e) {
    showSyncStatus('⚠ Error al cargar historial', 'error');
    alert('Error: ' + e.message);
  }
}

// ─── SEGURIDAD: ESCAPE HTML ─────────────────────────────────────────────────
/**
 * Retorna solo los artículos NO eliminados (soft delete).
 * Usar esto en vez de inventarioActivo() en toda vista/listado
 * para que los artículos "eliminados" desaparezcan de la UI sin perder el dato.
 */
function inventarioActivo() {
  return Object.values(state.inventario).filter(i => !i.eliminado);
}

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

// ─── STATE ───────────────────────────────────────────────────────────────────
// ventas ya NO van en data/main — cada lote de importación es un doc en /ventas/{id}
// Esto evita el límite de 1MB de Firestore con el tiempo
let state = {
  inventario: {}, ventas: [], ventasAll: [], importLog: [], snapshots: [],
  compras: [], ajustes: [], kardex: [], muebles: [], muebleMovimientos: [],
  muebleUltimosMovimientos: {}, _muebleUltimosMovimientosLoading: false,
  muebleHistorialActivoId: null, weeklyChartInst: null,
  _firebaseLoadStatus: 'not-loaded', _inventoryLoadStatus: 'not-loaded',
  _kardexCoverage: 'unverified', _mueblesLoadStatus: 'not-loaded',
  _inventoryBaseline: {}, _importLogBaseline: [], _inventoryStorageVersion: 1,
  _productionInventoryStorageVersion: 1, _sandboxInventoryStorageVersion: 1,
  _inventoryMigrationInProgress: false, _inventoryMigrationComplete: false,
};

const INVENTORY_STORAGE_VERSION = 2;
const INVENTORY_WRITE_CHUNK_SIZE = 400;
const INVENTORY_SAVE_LOCK_TTL_MS = 10 * 60 * 1000;

function inventoryDocumentId(codigo) {
  return `item_${encodeURIComponent(String(codigo))}`;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function cloneInventory(inventory) {
  return cloneJson(inventory || {});
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.keys(value).sort().reduce((result, key) => {
    result[key] = stableValue(value[key]);
    return result;
  }, {});
}

function sameInventoryItem(left, right) {
  return JSON.stringify(stableValue(left || null)) === JSON.stringify(stableValue(right || null));
}

// ─── LOCAL STORAGE (fallback offline) ────────────────────────────────────────
// ─── LOCAL STORAGE ────────────────────────────────────────────────────────────
// ventas NO se persisten localmente — crecen indefinidamente y colapsan el límite
// de ~5MB de localStorage. Se cargan siempre desde Firestore.
const LS_KEY = 'todopuros_v2';

function saveLocal() {
  // Serializar solo lo que tiene tamaño controlado
  const payload = {
    inventario: state.inventario,          // ~400KB con 2000 artículos — estable
    importLog:  state.importLog,           // array pequeño de metadatos
    compras:    (state.compras || []).slice(0, 100), // últimas 100 facturas
    _savedAt:   Date.now()
    // ⚠ ventas intencionalmente excluidas — crecimiento ilimitado
  };

  try {
    localStorage.setItem(LS_KEY, JSON.stringify(payload));
  } catch(e) {
    // Captura QuotaExceededError y similares — no silenciar
    console.warn('[localStorage] saveLocal falló:', e.name, e.message);
    // Intentar liberar espacio borrando ventas legacy si quedaron de versión anterior
    try {
      const legacy = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
      if (legacy.ventas) {
        delete legacy.ventas;
        localStorage.setItem(LS_KEY, JSON.stringify(legacy));
        console.info('[localStorage] Se eliminaron ventas legacy para liberar espacio.');
      } else {
        showSyncStatus('⚠ Almacenamiento local lleno', 'error');
      }
    } catch(e2) {
      showSyncStatus('⚠ Almacenamiento local lleno', 'error');
      console.error('[localStorage] No se pudo liberar espacio:', e2);
    }
  }
}

function loadLocal() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return false;
    const p = JSON.parse(raw);
    if (!p.inventario || !Object.keys(p.inventario).length) return false;
    state.inventario = p.inventario;
    state.importLog  = p.importLog  || [];
    state.compras    = p.compras    || [];
    // state.ventas se deja en [] — se carga desde Firestore
    return true;
  } catch(e) {
    console.warn('[localStorage] loadLocal falló:', e.message);
    return false;
  }
}

/** Limpia ventas legacy que puedan haber quedado de versiones anteriores */
function purgeLegacyVentas() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    if (p.ventas && p.ventas.length > 0) {
      console.info(`[localStorage] Eliminando ${p.ventas.length} ventas legacy del almacenamiento local.`);
      delete p.ventas;
      localStorage.setItem(LS_KEY, JSON.stringify(p));
    }
  } catch(e) { /* silenciar — no crítico */ }
}

// ─── FIREBASE LOAD ────────────────────────────────────────────────────────────
async function loadFromFirebase() {
  state._firebaseLoadStatus = 'loading';
  state._inventoryLoadStatus = 'loading';
  state._mueblesLoadStatus = 'loading';
  state.muebleUltimosMovimientos = {};
  state._muebleUltimosMovimientosLoading = false;
  showSyncStatus("Cargando…", "loading");

  // Limpiar ventas legacy de versiones anteriores (libera espacio en localStorage)
  const isViewer = window._userRole === 'viewer';
  state._viewerLoadError = null;
  const viewerErrorEl = document.getElementById('viewer-load-error');
  if (viewerErrorEl) {
    viewerErrorEl.style.display = 'none';
    viewerErrorEl.textContent = '';
  }
  if (!isViewer) purgeLegacyVentas();

  // Mostrar datos cacheados inmediatamente para que la UI nunca quede en blanco
  const hasLocalInventory = isViewer ? false : loadLocal();
  if (isViewer) {
    state.inventario = {};
    state.importLog = [];
    state.ventas = [];
    state.ventasAll = [];
    state.snapshots = [];
    state.compras = [];
    state.ajustes = [];
    state.kardex = [];
    state.muebles = [];
    state.muebleMovimientos = [];
  }

  try {
    const sandboxMode = isViewer ? false : isSandboxMode();
    const dataCollection = fbCol("data", sandboxMode);
    const metaSnap = await dataCollection.doc("meta").get();
    state._inventoryStorageVersion = metaSnap.exists
      ? Number(metaSnap.data().inventoryStorageVersion) || 1
      : 1;
    state._inventoryMigrationInProgress = metaSnap.exists &&
      metaSnap.data().inventoryStorageMigrationInProgress === true;
    if (isViewer) {
      state._productionInventoryStorageVersion = state._inventoryStorageVersion;
      state._sandboxInventoryStorageVersion = 1;
      state._inventoryMigrationComplete =
        state._productionInventoryStorageVersion >= INVENTORY_STORAGE_VERSION;
    } else {
      const otherMetaSnap = await fbCol('data', !sandboxMode).doc('meta').get();
      const otherVersion = otherMetaSnap.exists
        ? Number(otherMetaSnap.data().inventoryStorageVersion) || 1
        : 1;
      state._productionInventoryStorageVersion = sandboxMode ? otherVersion : state._inventoryStorageVersion;
      state._sandboxInventoryStorageVersion = sandboxMode ? state._inventoryStorageVersion : otherVersion;
      state._inventoryMigrationComplete =
        state._productionInventoryStorageVersion >= INVENTORY_STORAGE_VERSION &&
        state._sandboxInventoryStorageVersion >= INVENTORY_STORAGE_VERSION;
    }
    const inventoryMigrated = state._inventoryStorageVersion >= INVENTORY_STORAGE_VERSION;
    const mainSnap = isViewer && inventoryMigrated
      ? null
      : await dataCollection.doc("main").get();
    state._mainVersion = mainSnap && mainSnap.exists ? mainSnap.data().updatedAt || null : null;

    if (inventoryMigrated) {
      const inventorySnap = await fbCol('inventario', sandboxMode).get();
      const inventory = {};
      inventorySnap.forEach(doc => {
        const item = doc.data();
        if (!item.codigo || doc.id !== inventoryDocumentId(item.codigo) || inventory[item.codigo]) {
          throw new Error(`Documento de inventario inválido o duplicado: ${doc.id}`);
        }
        inventory[item.codigo] = item;
      });
      state.inventario = inventory;
      state._inventoryLoadStatus = inventorySnap.metadata.fromCache ? 'unverified' : 'synced';
      state.importLog = isViewer || !mainSnap?.exists ? [] : (mainSnap.data().importLog || []);
    } else if (mainSnap?.exists) {
      const p = mainSnap.data();
      state.inventario = p.inventario || {};
      state.importLog = isViewer ? [] : (p.importLog || []);
      state._inventoryLoadStatus = mainSnap.metadata.fromCache ? 'unverified' : 'synced';
    } else {
      state._inventoryLoadStatus = hasLocalInventory ? 'unverified' : 'synced';
      state.importLog = [];
    }
    state._inventoryBaseline = cloneInventory(state.inventario);
    state._importLogBaseline = cloneJson(state.importLog);

    if (isViewer) {
      state._firebaseLoadStatus = 'synced';
      showSyncStatus("Inventario sincronizado ✓", "ok");
      return;
    }

    try {
      const mueblesDocs = await fbCol('muebles').get();
      state.muebles = [];
      mueblesDocs.forEach(doc => state.muebles.push({ id: doc.id, ...doc.data() }));
      state._mueblesLoadStatus = 'synced';
    } catch(e) {
      state.muebles = [];
      state._mueblesLoadStatus = 'error';
      console.error('[muebles] No se pudieron cargar las fichas:', e.code, e.message);
    }
    if (document.getElementById('view-muebles').classList.contains('active')) {
      cargarUltimosMovimientosMuebles();
    }

    // Ventas: solo el rango seleccionado (por defecto últimos 30 días)
    // Evita descargar toda la colección histórica al iniciar
    await loadVentasPorRango(state.ventasFiltro || '30d');

    // Snapshots (solo metadata, sin el inventario completo)
    const snapsDocs = await fbCol("snapshots").get();
    state.snapshots = [];
    snapsDocs.forEach(d => {
      const snapshot = d.data();
      if (snapshot.complete !== false) state.snapshots.push({ id: d.id, ...snapshot });
    });
    state.snapshots.sort((a,b) => b.ts - a.ts);

    // Compras
    const comprasDocs = await fbCol("compras").get();
    state.compras = [];
    comprasDocs.forEach(d => {
      const data = d.data();
      if (!data.eliminado) state.compras.push({ id: d.id, ...data }); // ocultar soft-deleted
    });
    state.compras.sort((a,b) => (b.ts||0) - (a.ts||0));

    // Ajustes de mercadería (últimos 200)
    await loadAjustes();

    // Kardex — últimos 500 movimientos
    await loadKardex();

    saveLocal();
    state._firebaseLoadStatus = 'synced';
    showSyncStatus("Sincronizado ✓", "ok");
  } catch(e) {
    state._firebaseLoadStatus = 'error';
    state._inventoryLoadStatus = 'unverified';
    if (isViewer) {
      state.inventario = {};
      state.importLog = [];
      state._viewerLoadError = e;
      if (viewerErrorEl) {
        viewerErrorEl.textContent = e.code === 'permission-denied'
          ? 'No se pudo leer el inventario: Firestore rechazó el acceso. Publicá las reglas actualizadas y verificá que userProfiles/{UID} tenga role: "viewer" y enabled: true. No se mostrarán datos locales.'
          : 'No se pudo cargar el inventario desde Firestore. Verificá tu conexión e intentá recargar. No se mostrarán datos locales.';
        viewerErrorEl.style.display = 'flex';
      }
    }
    if (state._mueblesLoadStatus === 'loading') state._mueblesLoadStatus = 'error';
    showSyncStatus(isViewer
      ? '⚠ Error cargando inventario'
      : e.code === 'permission-denied'
        ? '⚠ Permiso denegado — datos locales'
        : '⚠ Sin conexión — datos locales', 'error');
    console.error("Firebase load:", e.code, e.message);
  }
}

// ─── FIREBASE SAVE ───────────────────────────────────────────────────────────
// save() conserva el esquema heredado hasta completar la migración explícita.
// En el esquema nuevo persiste solo artículos modificados, con control de
// concurrencia sobre data/main, que ahora contiene metadatos de importación.

async function releaseInventorySaveLock(ref, lockId, importLog) {
  const updatedAt = new Date().toISOString();
  await fbDb.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : {};
    if (data.inventorySaveLock?.id !== lockId) {
      const error = new Error('Se perdió el bloqueo de guardado del inventario.');
      error.code = 'inventory-save-lock-lost';
      throw error;
    }
    delete data.inventorySaveLock;
    data.importLog = importLog;
    data.updatedAt = updatedAt;
    tx.set(ref, data);
  });
  return updatedAt;
}

async function rollbackInventorySave(ref, lockId, originalImportLog, committedChunks) {
  for (const committed of committedChunks.slice().reverse()) {
    const rollbackAt = new Date().toISOString();
    const restoredItems = [];
    await fbDb.runTransaction(async tx => {
      const [mainSnap, ...itemSnaps] = await Promise.all([
        tx.get(ref),
        ...committed.items.map(item =>
          tx.get(fbCol('inventario').doc(inventoryDocumentId(item.codigo)))
        ),
      ]);
      const main = mainSnap.exists ? mainSnap.data() : {};
      if (main.inventorySaveLock?.id !== lockId) {
        const error = new Error('No se pudo revertir: otro guardado tomó el bloqueo.');
        error.code = 'inventory-save-lock-lost';
        throw error;
      }

      committed.items.forEach((item, index) => {
        const snap = itemSnaps[index];
        const current = snap.exists ? snap.data() : null;
        if (!sameInventoryItem(current, item.after) &&
            !sameInventoryItem(current, item.before)) {
          throw new Error(`No se pudo revertir el artículo ${item.codigo}: cambió durante la operación.`);
        }
      });

      committed.items.forEach((item, index) => {
        const snap = itemSnaps[index];
        const current = snap.exists ? snap.data() : null;
        if (sameInventoryItem(current, item.before)) {
          restoredItems.push({ codigo: item.codigo, item: item.before });
          return;
        }
        const restored = item.before
          ? { ...item.before, updatedAt: rollbackAt }
          : {
              ...item.after,
              eliminado: true,
              eliminadoEn: rollbackAt,
              eliminadoPor: window._currentUser?.name || '—',
              updatedAt: rollbackAt,
            };
        tx.set(
          fbCol('inventario').doc(inventoryDocumentId(item.codigo)),
          restored
        );
        restoredItems.push({ codigo: item.codigo, item: restored });
      });
      main.importLog = originalImportLog;
      main.updatedAt = rollbackAt;
      main.inventorySaveLock = {
        id: lockId,
        expiresAt: Date.now() + INVENTORY_SAVE_LOCK_TTL_MS,
      };
      tx.set(ref, main);
    });
    state._mainVersion = rollbackAt;
    restoredItems.forEach(({ codigo, item }) => {
      if (item) state._inventoryBaseline[codigo] = item;
      else delete state._inventoryBaseline[codigo];
    });
  }

  const releasedAt = await releaseInventorySaveLock(ref, lockId, originalImportLog);
  state._mainVersion = releasedAt;
  state._importLogBaseline = cloneJson(originalImportLog);
}

let inventorySaveQueue = Promise.resolve();

function save() {
  const pending = inventorySaveQueue.then(() => saveInternal());
  inventorySaveQueue = pending.then(() => undefined, () => undefined);
  return pending;
}

async function saveInternal() {
  if (state._inventoryMigrationInProgress &&
      state._inventoryStorageVersion < INVENTORY_STORAGE_VERSION) {
    showSyncStatus('⚠ Migración del inventario en curso; guardado pausado', 'error');
    return false;
  }
  try {
    completarArticuloIds(state.inventario);
  } catch(e) {
    showSyncStatus('⚠ Inventario inválido — guardado cancelado', 'error');
    console.error('[save] No se pudieron validar los articuloId:', e.message);
    return false;
  }
  saveLocal();
  showSyncStatus('Guardando…', 'loading');
  let saveLockId = null;
  let saveLockAcquired = false;
  let originalImportLog = [];
  const committedInventoryChunks = [];
  try {
    const ref = fbCol('data').doc('main');
    const metaSnap = await fbCol('data').doc('meta').get();
    const storageVersion = metaSnap.exists
      ? Number(metaSnap.data().inventoryStorageVersion) || 1
      : 1;

    if (storageVersion < INVENTORY_STORAGE_VERSION) {
      const nuevoUpdatedAt = new Date().toISOString();
      await fbDb.runTransaction(async tx => {
        const snap = await tx.get(ref);
        const remoto = snap.exists ? snap.data() : null;
        const versionRemota = remoto?.updatedAt || null;
        if (state._mainVersion && versionRemota && versionRemota !== state._mainVersion) {
          const err = new Error('CONFLICTO_CONCURRENCIA');
          err.code = 'optimistic-lock-conflict';
          err.versionRemota = versionRemota;
          throw err;
        }
        tx.set(ref, {
          inventario: state.inventario,
          importLog: state.importLog,
          updatedAt: nuevoUpdatedAt,
        });
      });
      state._mainVersion = nuevoUpdatedAt;
      state._inventoryBaseline = cloneInventory(state.inventario);
      state._importLogBaseline = cloneJson(state.importLog || []);
    } else {
      const baseline = state._inventoryBaseline || {};
      const current = state.inventario || {};
      const changed = Object.keys(current)
        .filter(codigo => !sameInventoryItem(current[codigo], baseline[codigo]))
        .map(codigo => ({ codigo, item: current[codigo] }));
      const removed = Object.keys(baseline)
        .filter(codigo => !Object.prototype.hasOwnProperty.call(current, codigo) && !baseline[codigo]?.eliminado)
        .map(codigo => ({
          codigo,
          item: {
            ...baseline[codigo],
            eliminado: true,
            eliminadoEn: new Date().toISOString(),
            eliminadoPor: window._currentUser?.name || '—',
          },
        }));
      const operations = changed.concat(removed);
      const importLogChanged = !sameInventoryItem(
        state.importLog || [],
        state._importLogBaseline || []
      );

      if (operations.length > INVENTORY_WRITE_CHUNK_SIZE) {
        saveLockId = generarUUID();
        const lockAt = new Date().toISOString();
        await fbDb.runTransaction(async tx => {
          const snap = await tx.get(ref);
          const remoto = snap.exists ? snap.data() : {};
          const lock = remoto.inventorySaveLock;
          if (lock?.id && lock.expiresAt > Date.now()) {
            const err = new Error('Hay otro guardado masivo del inventario en curso.');
            err.code = 'inventory-save-busy';
            throw err;
          }
          const versionRemota = remoto.updatedAt || null;
          if (state._mainVersion && versionRemota && versionRemota !== state._mainVersion) {
            const err = new Error('CONFLICTO_CONCURRENCIA');
            err.code = 'optimistic-lock-conflict';
            err.versionRemota = versionRemota;
            throw err;
          }
          originalImportLog = cloneJson(remoto.importLog || []);
          tx.set(ref, {
            ...remoto,
            updatedAt: lockAt,
            inventorySaveLock: {
              id: saveLockId,
              expiresAt: Date.now() + INVENTORY_SAVE_LOCK_TTL_MS,
            },
          });
        });
        saveLockAcquired = true;
        state._mainVersion = lockAt;

        for (let offset = 0; offset < operations.length; offset += INVENTORY_WRITE_CHUNK_SIZE) {
          const chunk = operations.slice(offset, offset + INVENTORY_WRITE_CHUNK_SIZE);
          const nuevoUpdatedAt = new Date().toISOString();
          const finalChunk = offset + chunk.length === operations.length;
          const committedItems = chunk.map(op => ({
            codigo: op.codigo,
            before: baseline[op.codigo] || null,
            after: { ...op.item, updatedAt: nuevoUpdatedAt },
          }));
          committedInventoryChunks.push({ items: committedItems });
          await fbDb.runTransaction(async tx => {
            const [mainSnap, ...itemSnaps] = await Promise.all([
              tx.get(ref),
              ...chunk.map(op =>
                tx.get(fbCol('inventario').doc(inventoryDocumentId(op.codigo)))
              ),
            ]);
            const remoto = mainSnap.exists ? mainSnap.data() : {};
            if (remoto.inventorySaveLock?.id !== saveLockId) {
              const err = new Error('Se perdió el bloqueo del guardado masivo.');
              err.code = 'inventory-save-lock-lost';
              throw err;
            }
            if (remoto.inventorySaveLock.expiresAt <= Date.now()) {
              const err = new Error('Venció el bloqueo del guardado masivo.');
              err.code = 'inventory-save-lock-expired';
              throw err;
            }
            if (remoto.updatedAt !== state._mainVersion) {
              const err = new Error('CONFLICTO_CONCURRENCIA');
              err.code = 'optimistic-lock-conflict';
              err.versionRemota = remoto.updatedAt || null;
              throw err;
            }

            chunk.forEach((op, index) => {
              const itemSnap = itemSnaps[index];
              const baselineItem = baseline[op.codigo];
              const remotoItem = itemSnap.exists ? itemSnap.data() : null;
              if (!sameInventoryItem(remotoItem, baselineItem)) {
                const err = new Error(`El artículo ${op.codigo} fue modificado por otro usuario.`);
                err.code = 'optimistic-lock-conflict';
                throw err;
              }
            });

            committedItems.forEach(item => {
              tx.set(
                fbCol('inventario').doc(inventoryDocumentId(item.codigo)),
                item.after
              );
            });
            remoto.updatedAt = nuevoUpdatedAt;
            if (finalChunk) remoto.importLog = state.importLog;
            remoto.inventorySaveLock = {
              id: saveLockId,
              expiresAt: Date.now() + INVENTORY_SAVE_LOCK_TTL_MS,
            };
            tx.set(ref, remoto);
          });

          state._mainVersion = nuevoUpdatedAt;
          chunk.forEach(op => {
            const persisted = { ...op.item, updatedAt: nuevoUpdatedAt };
            state._inventoryBaseline[op.codigo] = persisted;
            if (Object.prototype.hasOwnProperty.call(current, op.codigo)) {
              current[op.codigo] = persisted;
            }
          });
        }

        state._mainVersion = await releaseInventorySaveLock(ref, saveLockId, state.importLog);
        saveLockAcquired = false;
        state._importLogBaseline = cloneJson(state.importLog || []);
      } else if (operations.length || importLogChanged) {
        const nuevoUpdatedAt = new Date().toISOString();
        await fbDb.runTransaction(async tx => {
          const snap = await tx.get(ref);
          const remoto = snap.exists ? snap.data() : {};
          const lock = remoto.inventorySaveLock;
          if (lock?.id && lock.expiresAt > Date.now()) {
            const err = new Error('Hay otro guardado masivo del inventario en curso.');
            err.code = 'inventory-save-busy';
            throw err;
          }
          const versionRemota = remoto?.updatedAt || null;
          if (state._mainVersion && versionRemota && versionRemota !== state._mainVersion) {
            const err = new Error('CONFLICTO_CONCURRENCIA');
            err.code = 'optimistic-lock-conflict';
            err.versionRemota = versionRemota;
            throw err;
          }
          delete remoto.inventorySaveLock;
          remoto.updatedAt = nuevoUpdatedAt;
          remoto.importLog = state.importLog;
          if (operations.length) {
            const itemSnaps = await Promise.all(operations.map(op =>
              tx.get(fbCol('inventario').doc(inventoryDocumentId(op.codigo)))
            ));
            operations.forEach((op, index) => {
              const itemSnap = itemSnaps[index];
              const remotoItem = itemSnap.exists ? itemSnap.data() : null;
              if (!sameInventoryItem(remotoItem, baseline[op.codigo])) {
                const err = new Error(`El artículo ${op.codigo} fue modificado por otro usuario.`);
                err.code = 'optimistic-lock-conflict';
                throw err;
              }
            });
            operations.forEach(op => {
              tx.set(
                fbCol('inventario').doc(inventoryDocumentId(op.codigo)),
                { ...op.item, updatedAt: nuevoUpdatedAt }
              );
            });
          }
          tx.set(ref, remoto);
        });
        state._mainVersion = nuevoUpdatedAt;
        operations.forEach(op => {
          const persisted = { ...op.item, updatedAt: nuevoUpdatedAt };
          state._inventoryBaseline[op.codigo] = persisted;
          if (Object.prototype.hasOwnProperty.call(current, op.codigo)) {
            current[op.codigo] = persisted;
          }
        });
        state._importLogBaseline = cloneJson(state.importLog || []);
      }
    }

    showSyncStatus('Guardado ✓', 'ok');
    return true;
  } catch(e) {
    if (saveLockAcquired) {
      let rollbackSucceeded = false;
      try {
        await rollbackInventorySave(
          fbCol('data').doc('main'),
          saveLockId,
          originalImportLog,
          committedInventoryChunks
        );
        rollbackSucceeded = true;
      } catch(rollbackError) {
        e.rollbackError = rollbackError;
        e.code = 'inventory-partial-save';
        console.error('[save] Falló el rollback del guardado masivo:', rollbackError);
      }
      saveLockAcquired = false;
      if (rollbackSucceeded) {
        state.inventario = cloneInventory(state._inventoryBaseline);
        state.importLog = cloneJson(originalImportLog);
        saveLocal();
      }
    }
    if (e.code === 'inventory-save-busy') {
      showSyncStatus('⚠ Hay otro guardado masivo en curso; reintentá en unos minutos', 'error');
      console.warn('[save]', e.code, e.message);
      return false;
    }
    if (e.code === 'inventory-save-lock-expired') {
      showSyncStatus('⚠ Venció el bloqueo; los cambios se revirtieron. Reintentá', 'error');
      console.warn('[save]', e.code, e.message);
      return false;
    }
    if (e.code === 'inventory-partial-save') {
      showSyncStatus('⚠ Guardado parcial: requiere revisión y recarga', 'error');
      alert(
        'No se pudo completar ni revertir el guardado masivo del inventario.\n\n' +
        'Recargá la página para consultar el estado actual y no repitas la operación hasta verificarlo.'
      );
      return false;
    }
    if (e.code === 'optimistic-lock-conflict') {
      showSyncStatus('⚠ Conflicto: otro usuario guardó cambios', 'error');
      const recargar = confirm(
        '⚠ CONFLICTO DE CONCURRENCIA\n\n' +
        'Otro usuario guardó cambios en el inventario después de que vos cargaste la página.\n\n' +
        'Tu último cambio NO se guardó para evitar sobrescribir el trabajo del otro usuario.\n\n' +
        '¿Recargar ahora para ver los datos actualizados? (perderás el cambio que intentabas hacer)'
      );
      if (recargar) {
        await loadFromFirebase();
        renderDashboard();
      }
      return false;
    }
    showSyncStatus('⚠ Error Firebase — guardado local', 'error');
    console.error('[save]', e.code, e.message);
    return false;
  }
}

function inventoryWithoutStorageMetadata(item) {
  const copy = { ...(item || {}) };
  delete copy.updatedAt;
  return copy;
}

async function writeSplitInventorySnapshot(id, desc, inventory, sandboxMode) {
  const snapshots = fbCol('snapshots', sandboxMode);
  const snapshotRef = snapshots.doc(id);
  const entries = Object.entries(inventory || {});
  const ts = Date.now();
  const fecha = new Date(ts).toLocaleString('es-AR');

  await snapshotRef.set({
    id, ts, desc, fecha,
    storageVersion: INVENTORY_STORAGE_VERSION,
    itemCount: entries.length,
    complete: false,
  });

  for (let offset = 0; offset < entries.length; offset += INVENTORY_WRITE_CHUNK_SIZE) {
    const batch = fbDb.batch();
    entries.slice(offset, offset + INVENTORY_WRITE_CHUNK_SIZE).forEach(([codigo, item]) => {
      batch.set(
        snapshotRef.collection('articulos').doc(inventoryDocumentId(codigo)),
        item
      );
    });
    await batch.commit();
  }

  await snapshotRef.update({ complete: true });
  return { id, ts, desc, fecha, storageVersion: INVENTORY_STORAGE_VERSION, itemCount: entries.length, complete: true };
}

async function migrateInventoryStorageEnvironment(sandboxMode) {
  const data = fbCol('data', sandboxMode);
  const inventoryCollection = fbCol('inventario', sandboxMode);
  const mainRef = data.doc('main');
  const metaRef = data.doc('meta');
  const [mainSnap, metaSnap, existingSnap] = await Promise.all([
    mainRef.get(),
    metaRef.get(),
    inventoryCollection.get(),
  ]);
  const meta = metaSnap.exists ? metaSnap.data() : {};
  if (Number(meta.inventoryStorageVersion) >= INVENTORY_STORAGE_VERSION) {
    if (sandboxMode) state._sandboxInventoryStorageVersion = INVENTORY_STORAGE_VERSION;
    else state._productionInventoryStorageVersion = INVENTORY_STORAGE_VERSION;
    state._inventoryMigrationComplete =
      state._productionInventoryStorageVersion >= INVENTORY_STORAGE_VERSION &&
      state._sandboxInventoryStorageVersion >= INVENTORY_STORAGE_VERSION;
    return { migrated: false, count: Number(meta.inventoryStorageCount) || existingSnap.size };
  }

  const main = mainSnap.exists ? mainSnap.data() : {};
  const legacyInventory = main.inventario || {};
  if (isSandboxMode() === sandboxMode &&
      state._inventoryStorageVersion < INVENTORY_STORAGE_VERSION &&
      !sameInventoryItem(state.inventario, legacyInventory)) {
    throw new Error('La copia local difiere de Firestore. Recargá la app y revisá los cambios pendientes antes de migrar.');
  }
  const inventory = cloneInventory(legacyInventory);
  const existingByCode = {};

  existingSnap.forEach(doc => {
    const item = doc.data();
    const codigo = String(item.codigo || '');
    if (!codigo || doc.id !== inventoryDocumentId(codigo) || existingByCode[codigo]) {
      throw new Error(`Hay un documento de inventario preexistente con formato inesperado: ${doc.id}`);
    }
    existingByCode[codigo] = item;
    if (inventory[codigo] && !sameInventoryItem(
      inventoryWithoutStorageMetadata(inventory[codigo]),
      inventoryWithoutStorageMetadata(item)
    )) {
      throw new Error(`El artículo ${codigo} difiere entre data/main y la colección inventario. No se modificaron esos datos.`);
    }
    if (!inventory[codigo]) inventory[codigo] = item;
  });

  Object.entries(inventory).forEach(([codigo, item]) => {
    if (!item || typeof item !== 'object' || item.codigo !== codigo) {
      throw new Error(`El artículo ${codigo} no tiene un código consistente. La migración se detuvo sin borrar datos.`);
    }
  });

  let migrationAlreadyComplete = false;
  await fbDb.runTransaction(async tx => {
    const [currentMainSnap, currentMetaSnap] = await Promise.all([
      tx.get(mainRef),
      tx.get(metaRef),
    ]);
    const currentMeta = currentMetaSnap.exists ? currentMetaSnap.data() : {};
    if (Number(currentMeta.inventoryStorageVersion) >= INVENTORY_STORAGE_VERSION) {
      migrationAlreadyComplete = true;
      return;
    }

    const currentMain = currentMainSnap.exists ? currentMainSnap.data() : {};
    const sourceVersion = main.updatedAt || null;
    if ((currentMain.updatedAt || null) !== sourceVersion ||
        !sameInventoryItem(currentMain.inventario || {}, legacyInventory)) {
      throw new Error('El inventario cambió antes de iniciar la migración. Recargá y volvé a intentar.');
    }
    if (currentMeta.inventoryStorageMigrationInProgress === true &&
        (currentMeta.inventoryStorageMigrationSourceUpdatedAt || null) !== sourceVersion) {
      throw new Error('Hay una migración previa pendiente con otro estado de origen. Se requiere revisión antes de continuar.');
    }

    tx.set(metaRef, {
      inventoryStorageMigrationInProgress: true,
      inventoryStorageMigrationSourceUpdatedAt: sourceVersion,
      inventoryStorageMigrationStartedAt: currentMeta.inventoryStorageMigrationStartedAt || new Date().toISOString(),
    }, { merge: true });
  });
  if (migrationAlreadyComplete) {
    return { migrated: false, count: Number(meta.inventoryStorageCount) || existingSnap.size };
  }
  if (isSandboxMode() === sandboxMode) state._inventoryMigrationInProgress = true;

  const snapshotId = `snap_migracion_${sandboxMode ? 'sandbox_' : ''}${Date.now()}`;
  if (Object.keys(inventory).length) {
    await writeSplitInventorySnapshot(
      snapshotId,
      'Copia de seguridad antes de migrar el inventario',
      inventory,
      sandboxMode
    );
  }

  const missing = Object.entries(inventory).filter(([codigo]) => !existingByCode[codigo]);
  for (let offset = 0; offset < missing.length; offset += INVENTORY_WRITE_CHUNK_SIZE) {
    const batch = fbDb.batch();
    missing.slice(offset, offset + INVENTORY_WRITE_CHUNK_SIZE).forEach(([codigo, item]) => {
      batch.set(inventoryCollection.doc(inventoryDocumentId(codigo)), item);
    });
    await batch.commit();
  }

  const verifiedSnap = await inventoryCollection.get();
  const verified = {};
  verifiedSnap.forEach(doc => {
    const item = doc.data();
    const codigo = String(item.codigo || '');
    if (!codigo || doc.id !== inventoryDocumentId(codigo) || verified[codigo]) {
      throw new Error(`La verificación encontró un documento inválido: ${doc.id}`);
    }
    verified[codigo] = item;
  });
  if (Object.keys(verified).length !== Object.keys(inventory).length ||
      Object.entries(inventory).some(([codigo, item]) => !sameInventoryItem(
        inventoryWithoutStorageMetadata(item),
        inventoryWithoutStorageMetadata(verified[codigo])
      ))) {
    throw new Error('La verificación no coincide con los datos de origen. Se conservó data/main para poder reintentar.');
  }

  let finalUpdatedAt = null;
  await fbDb.runTransaction(async tx => {
    const [currentMainSnap, currentMetaSnap] = await Promise.all([
      tx.get(mainRef),
      tx.get(metaRef),
    ]);
    const currentMeta = currentMetaSnap.exists ? currentMetaSnap.data() : {};
    if (Number(currentMeta.inventoryStorageVersion) >= INVENTORY_STORAGE_VERSION) {
      finalUpdatedAt = currentMainSnap.exists ? currentMainSnap.data().updatedAt || null : null;
      return;
    }

    const currentMain = currentMainSnap.exists ? currentMainSnap.data() : {};
    if ((currentMeta.inventoryStorageMigrationInProgress !== true) ||
        (currentMeta.inventoryStorageMigrationSourceUpdatedAt || null) !== (main.updatedAt || null) ||
        (currentMain.updatedAt || null) !== (main.updatedAt || null) ||
        !sameInventoryItem(currentMain.inventario || {}, legacyInventory)) {
      throw new Error('El inventario cambió durante la migración. No se eliminó data/main; recargá y volvé a intentar.');
    }

    const updatedAt = new Date().toISOString();
    finalUpdatedAt = updatedAt;
    tx.set(mainRef, {
      importLog: currentMain.importLog || [],
      updatedAt,
    });
    tx.set(metaRef, {
      inventoryStorageVersion: INVENTORY_STORAGE_VERSION,
      inventoryStorageMigratedAt: updatedAt,
      inventoryStorageCount: Object.keys(verified).length,
      inventoryStorageMigrationInProgress: false,
    }, { merge: true });
  });

  if (isSandboxMode() === sandboxMode) {
    state._inventoryStorageVersion = INVENTORY_STORAGE_VERSION;
    state._inventoryMigrationInProgress = false;
    state._inventoryBaseline = cloneInventory(verified);
    state.inventario = cloneInventory(verified);
    state._mainVersion = finalUpdatedAt;
  }
  if (sandboxMode) state._sandboxInventoryStorageVersion = INVENTORY_STORAGE_VERSION;
  else state._productionInventoryStorageVersion = INVENTORY_STORAGE_VERSION;
  state._inventoryMigrationComplete =
    state._productionInventoryStorageVersion >= INVENTORY_STORAGE_VERSION &&
    state._sandboxInventoryStorageVersion >= INVENTORY_STORAGE_VERSION;

  return { migrated: true, count: Object.keys(verified).length, snapshotId };
}

async function migrateInventoryStorage() {
  if (window._userRole !== 'admin') {
    alert('Solo un administrador puede migrar el almacenamiento del inventario.');
    return;
  }
  if (!confirm(
    'Se copiará el inventario de Producción y Sandbox a documentos separados, se verificará cada copia y luego se retirará el mapa antiguo de data/main.\n\n' +
    'Antes de comenzar, cerrá la app en los demás dispositivos. Si la verificación falla, los datos antiguos se conservarán y la operación se detendrá.\n\n' +
    '¿Iniciar la migración ahora?'
  )) return;

  showSyncStatus('Preparando migración del inventario…', 'loading');
  let production;
  let sandbox;
  let activeMigrationEnvironment = 'Producción';
  try {
    production = await migrateInventoryStorageEnvironment(false);
    activeMigrationEnvironment = 'Sandbox';
    sandbox = await migrateInventoryStorageEnvironment(true);
  } catch(e) {
    const productionStatus = state._productionInventoryStorageVersion >= INVENTORY_STORAGE_VERSION
      ? 'completada'
      : activeMigrationEnvironment === 'Producción'
        ? 'interrumpida; verificar estado antes de reintentar'
        : 'pendiente';
    const sandboxStatus = state._sandboxInventoryStorageVersion >= INVENTORY_STORAGE_VERSION
      ? 'completada'
      : activeMigrationEnvironment === 'Sandbox'
        ? 'interrumpida; verificar estado antes de reintentar'
        : 'pendiente';
    showSyncStatus('⚠ Migración detenida; revisá el estado de cada entorno', 'error');
    console.error('[inventory migration]', e);
    alert(
      `La migración se detuvo.\n\n` +
      `Producción: ${productionStatus}\nSandbox: ${sandboxStatus}\n\n` +
      `La operación puede reanudarse desde Diagnóstico del inventario. Revisá esos estados antes de continuar.\n\n` +
      `Error: ${e.message}`
    );
    return;
  }

  await loadFromFirebase();
  renderDashboard();
  renderBDTable();
  InventoryService.runDiagnostic();
  showSyncStatus('Migración del inventario completada ✓', 'ok');
  alert(
    `Migración completada.\n\n` +
    `Producción: ${production.count} artículos${production.snapshotId ? ` · copia ${production.snapshotId}` : ''}\n` +
    `Sandbox: ${sandbox.count} artículos${sandbox.snapshotId ? ` · copia ${sandbox.snapshotId}` : ''}`
  );
}

// ─── SAVE LOTE DE VENTAS ─────────────────────────────────────────────────────
// Cada importación es un documento independiente con metadata para consultas
// por rango de fechas. rows se guarda embebido (límite ~900KB por lote).
async function saveVentasBatch(rows, filename, batchId) {
  const id = batchId || ('ventas_' + Date.now());
  const now = new Date();
  try {
    await fbCol("ventas").doc(id).set({
      id, filename,
      fechaImportacion: now.toISOString(),
      fechaLabel: now.toLocaleDateString('es-AR'),
      yyyymm: now.getFullYear() * 100 + (now.getMonth() + 1),
      totalFilas: rows.length,
      ts: firebase.firestore.FieldValue.serverTimestamp(),
      rows  // rows ya tienen _id y _batchId asignados por confirmImport
    });
    return id;
  } catch(e) {
    console.error("saveVentasBatch:", e.code, e.message);
    showSyncStatus("⚠ Error al guardar ventas", "error");
    return null;
  }
}

function showSyncStatus(msg, type) {
  const el = document.getElementById("sync-status");
  if (!el) return;
  el.textContent = msg;
  el.className = "sync-status sync-" + type;
}

// ─── NAVIGATION ──────────────────────────────────────────────────────────────
function switchView(v) {
  if (window._userRole === 'viewer' && v !== 'inventario') return;
  document.querySelectorAll('.view').forEach(el=>el.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(el=>el.classList.remove('active'));
  document.getElementById('view-'+v).classList.add('active');
  ['dashboard','basedatos','inventario','importar','compras','historial','snapshots','ajustes','kardex','diagnostico','muebles'].forEach((x,i)=>{ if(x===v) document.querySelectorAll('.nav-btn')[i].classList.add('active'); });
  if(v==='dashboard') renderDashboard();
  if(v==='basedatos') renderBDTable();
  if(v==='inventario') renderInventarioTable();
  if(v==='historial') {
    renderHistorial();
    // Cargar/actualizar desde Firestore y renderizar ventas cuando estén listas
    loadAllVentas().then(() => { renderVentasIndividuales(); });
  }
  if(v==='compras') initComprasView();
  if(v==='snapshots') { renderSnapshots(); InventoryService.runDiagnostic(); }
  if(v==='ajustes') initAjustesView();
  if(v==='kardex') renderKardex();
  if(v==='diagnostico') renderDiagnosticoView();
  if(v==='muebles') {
    renderMuebles();
    cargarUltimosMovimientosMuebles();
  }
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────
function getEstado(item) {
  const d=item.stockInicial-item.vendido;
  if(d<=0) return 'out';
  if(d<=item.umbral) return 'low';
  return 'ok';
}
function badge(e) {
  if(e==='ok') return '<span class="badge badge-ok">Con stock</span>';
  if(e==='low') return '<span class="badge badge-low">Stock bajo</span>';
  if(e==='out') return '<span class="badge badge-out">Sin stock</span>';
  if(e==='missing') return '<span class="badge badge-missing">Sin movimiento</span>';
  return '';
}

// La ultima carga de ventas es independiente del estado de stock.
// `sinMovimiento` se conserva unicamente como fallback para inventarios
// antiguos que todavia no tienen `ultimaImportacionId`.
function ultimaImportacionId() {
  const ultima = state.importLog[state.importLog.length - 1];
  if (ultima?.batchId) return ultima.batchId;
  // Si hay historial pero es de una versiÃ³n anterior, usar el campo legacy
  // `sinMovimiento` en lugar de inferir la carga desde ventas parciales.
  if (state.importLog.length) return '';
  const ventas = [...(state.ventasAll || []), ...(state.ventas || [])];
  return ventas.reduce((max, v) => {
    const id = v._batchId || '';
    return id > max ? id : max;
  }, '');
}

function filtrarArticulosPorUltimaImportacion(items, incluir) {
  const batchId = ultimaImportacionId();
  if (!batchId) return items.filter(item => !item.sinMovimiento === incluir);

  const codigosEnLote = new Set();
  for (const ventas of [state.ventasAll || [], state.ventas || []]) {
    for (const venta of ventas) {
      if (venta._batchId === batchId) codigosEnLote.add(venta.codigo);
    }
  }

  return items.filter(item => {
    const incluido = item.ultimaImportacionId === batchId || codigosEnLote.has(item.codigo);
    return incluido === incluir;
  });
}

// Simple fuzzy similarity (Dice bigrams)
function similarity(a, b) {
  a=a.toLowerCase(); b=b.toLowerCase();
  if(a===b) return 1;
  if(a.length<2||b.length<2) return 0;
  const getBigrams = s => { const bg=new Set(); for(let i=0;i<s.length-1;i++) bg.add(s[i]+s[i+1]); return bg; };
  const bgA=getBigrams(a), bgB=getBigrams(b);
  let intersect=0;
  bgA.forEach(bg=>{ if(bgB.has(bg)) intersect++; });
  return (2*intersect)/(bgA.size+bgB.size);
}

function findSimilarItems(name, code, limit=5) {
  return inventarioActivo()
    .map(i => ({ item:i, score: Math.max(similarity(name, i.nombre), similarity(code, i.codigo)*0.8) }))
    .filter(x=>x.score>0.15)
    .sort((a,b)=>b.score-a.score)
    .slice(0,limit);
}

// ─── DASHBOARD ───────────────────────────────────────────────────────────────

// Caché — se invalida en cada renderDashboard o cambio de filtro
let _lmvCache = null, _hotSetCache = null;

// ─── FILTRO DE VENTAS ─────────────────────────────────────────────────────────
// state.ventasFiltro: '30d' | '90d' | 'custom'
// state.ventasFiltroDesde / Hasta: ISO strings para 'custom'
if (!state.ventasFiltro) state.ventasFiltro = '30d';

/**
 * Calcula cutoff según el filtro activo.
 * Retorna un objeto { desde: Date, hasta: Date }
 */
function getRangoCutoff() {
  const hasta = new Date();
  const desde = new Date();
  if (state.ventasFiltro === '30d') {
    desde.setDate(desde.getDate() - 30);
  } else if (state.ventasFiltro === '90d') {
    desde.setDate(desde.getDate() - 90);
  } else if (state.ventasFiltro === 'custom' && state.ventasFiltroDesde) {
    const [d,m,y] = state.ventasFiltroDesde.split('/');
    desde.setFullYear(+y, +m-1, +d);
    if (state.ventasFiltroHasta) {
      const [d2,m2,y2] = state.ventasFiltroHasta.split('/');
      hasta.setFullYear(+y2, +m2-1, +d2);
    }
  } else {
    desde.setDate(desde.getDate() - 30); // fallback
  }
  return { desde, hasta };
}

/**
 * Carga ventas de Firestore dentro del rango seleccionado.
 * Usa yyyymm para filtrar sin necesitar índice compuesto.
 * Compatible con docs legacy que no tengan yyyymm.
 */
/**
 * Carga TODOS los lotes de ventas desde Firestore a state.ventasAll.
 * state.ventas se deriva en memoria aplicando el filtro de período activo.
 * Así el historial siempre muestra todas las ventas, y el dashboard filtra en memoria.
 */
async function loadTodasLasVentas() {
  // Carga paginada completa: evita omitir lotes antiguos al superar el límite
  // inicial de la consulta.
  showSyncStatus('Cargando ventas…', 'loading');
  const ventasTemp = [];

  try {
    let cursor = null;
    while (true) {
      let consulta = fbCol('ventas').orderBy('ts', 'desc').limit(500);
      if (cursor) consulta = consulta.startAfter(cursor);
      const docs = await consulta.get();
      _poblarVentasAllEnTemp(docs, ventasTemp);
      if (docs.empty || docs.docs.length < 500) break;
      cursor = docs.docs[docs.docs.length - 1];
    }
    state.ventasAll = ventasTemp; // asignación atómica
    showSyncStatus('Sincronizado ✓', 'ok');
  } catch(e) {
    // Si orderBy falla (migración aún no corrió en esta sesión), fallback de
    // una sola pasada sin orden — se resuelve en la próxima carga tras migrar.
    console.warn('[ventas] orderBy ts falló, usando fallback sin orden:', e.message);
    try {
      const docs = await fbCol('ventas').get();
      _poblarVentasAllEnTemp(docs, ventasTemp);
      state.ventasAll = ventasTemp;
      showSyncStatus('Sincronizado ✓', 'ok');
    } catch(e2) {
      showSyncStatus('⚠ Error cargando ventas', 'error');
      console.error('[ventas] loadTodasLasVentas falló:', e2.message);
      // No limpiar state.ventasAll — mantener lo que había
    }
  }

  _aplicarFiltroVentasEnMemoria();
}

/** Expande docs de Firestore a un array temporal con _id, _batchId y _rowIndex */
function _poblarVentasAllEnTemp(docs, arr) {
  docs.forEach(d => {
    const batchId = d.id;
    (d.data().rows || []).forEach((v, i) => {
      arr.push({
        ...v,
        _batchId:  batchId,
        _id:       v._id || (batchId + '_' + i),
        _rowIndex: i,
      });
    });
  });
}

/** Aplica el filtro de período activo sobre state.ventasAll → actualiza state.ventas */
function _aplicarFiltroVentasEnMemoria() {
  _lmvCache = null; _hotSetCache = null;
  const { desde, hasta } = getRangoCutoff();
  state.ventas = state.ventasAll.filter(v => {
    const parts = (v.fechaImport || v.fecha || '').split('/');
    if (parts.length !== 3) return true; // sin fecha → incluir siempre
    const d = new Date(+parts[2], +parts[1]-1, +parts[0]);
    return d >= desde && d <= hasta;
  });
}

/** Alias para compatibilidad — se llama desde loadFromFirebase */
async function loadVentasPorRango(filtro) {
  if (filtro) state.ventasFiltro = filtro;
  // Si ya tenemos datos cargados, solo re-filtrar en memoria
  if (state.ventasAll.length > 0) {
    _aplicarFiltroVentasEnMemoria();
    renderDashboard();
    return;
  }
  // Primera carga: traer de Firestore
  await loadTodasLasVentas();
  renderDashboard();
}

// loadAllVentas — alias de la fuente única de verdad (loadTodasLasVentas)
async function loadAllVentas() {
  await loadTodasLasVentas();
}

/**
 * Retorna ventas filtradas por el período activo.
 * state.ventas ya viene filtrado por _aplicarFiltroVentasEnMemoria — esto es solo caché.
 */
function getLastMonthVentas(){
  if (_lmvCache) return _lmvCache;
  _lmvCache = state.ventas;
  return _lmvCache;
}

// Pre-calcula el set de códigos de alta rotación — O(n) una sola vez por render
function getHotSet(){
  if (_hotSetCache) return _hotSetCache;
  const lmv = getLastMonthVentas();
  const totals = {};
  // Alta rotación basada en ventas NETAS (FAC - NCV/NDV)
  lmv.forEach(v=>{
    const esNota = v.tipocomp === 'NCV' || v.tipocomp === 'NDV';
    const delta = esNota ? -v.cantidad : v.cantidad;
    totals[v.codigo] = (totals[v.codigo]||0) + delta;
  });
  const vals = Object.values(totals).sort((a,b)=>b-a);
  const threshold = vals[Math.max(0, Math.ceil(vals.length*0.2)-1)] || 0;
  _hotSetCache = new Set(
    Object.entries(totals).filter(([,q])=>q>=threshold&&threshold>0).map(([c])=>c)
  );
  return _hotSetCache;
}

function isHotItem(item){
  return item.altaRotacion || getHotSet().has(item.codigo);
}

function switchMovTab(tab, el){
  // Solo los tabs de proveedor/cliente — no los del filtro de período
  const movTabs = document.querySelectorAll('.dash-tabs:last-of-type .dash-tab');
  movTabs.forEach(t=>t.classList.remove('active'));
  el.classList.add('active');
  document.getElementById('mov-proveedor').style.display=tab==='proveedor'?'block':'none';
  document.getElementById('mov-cliente').style.display=tab==='cliente'?'block':'none';
}

// ─── FILTROS DE PERÍODO ───────────────────────────────────────────────────────

function cambiarFiltroVentas(filtro, el) {
  // Actualizar tab activo
  document.querySelectorAll('[id^="filtro-"]').forEach(t => {
    if (t.classList.contains('dash-tab')) t.classList.remove('active');
  });
  el.classList.add('active');
  document.getElementById('filtro-custom-inputs').style.display = 'none';

  // Recargar ventas con nuevo rango (llama a renderDashboard internamente)
  loadVentasPorRango(filtro);
}

function mostrarFiltroCustom(el) {
  document.querySelectorAll('[id^="filtro-"]').forEach(t => {
    if (t.classList.contains('dash-tab')) t.classList.remove('active');
  });
  el.classList.add('active');
  document.getElementById('filtro-custom-inputs').style.display = 'flex';
}

function aplicarFiltroCustom() {
  const desde = document.getElementById('filtro-desde').value.trim();
  const hasta = document.getElementById('filtro-hasta').value.trim();
  if (!desde) { alert('Ingresá la fecha de inicio.'); return; }
  // Validación básica de formato dd/mm/aaaa
  const reDateFmt = /^\d{2}\/\d{2}\/\d{4}$/;
  if (!reDateFmt.test(desde) || (hasta && !reDateFmt.test(hasta))) {
    alert('Formato de fecha inválido. Usá dd/mm/aaaa.'); return;
  }
  state.ventasFiltroDesde = desde;
  state.ventasFiltroHasta = hasta || new Date().toLocaleDateString('es-AR');
  loadVentasPorRango('custom');
}

/** Actualiza el badge de ventas en memoria y los títulos del dashboard */
function actualizarTitulosPeriodo() {
  const { desde, hasta } = getRangoCutoff();
  const label = state.ventasFiltro === '30d' ? 'últimos 30 días'
    : state.ventasFiltro === '90d' ? 'últimos 90 días'
    : `${state.ventasFiltroDesde} — ${state.ventasFiltroHasta}`;
  const badge = document.getElementById('ventas-en-memoria');
  if (badge) badge.textContent = `${state.ventas.length} ventas en memoria`;
  const topTitle = document.getElementById('top-chart-title');
  if (topTitle) topTitle.textContent = `Top artículos vendidos — ${label}`;
  const movTitle = document.getElementById('mov-title');
  if (movTitle) movTitle.textContent = `Top movimientos — ${label}`;
}

function renderDashboard() {
  // Actualizar badge y títulos del período activo
  actualizarTitulosPeriodo();

  const items=inventarioActivo();
  document.getElementById('m-total').textContent=items.length;
  // Ventas netas = suma de cantidades FAC - devoluciones NCV/NDV
  const ventasNetasCant = state.ventas.reduce((s, v) => {
    const esNota = v.tipocomp === 'NCV' || v.tipocomp === 'NDV';
    return s + (esNota ? -v.cantidad : v.cantidad);
  }, 0);
  document.getElementById('m-ventas').textContent = ventasNetasCant;
  const low=items.filter(i=>{const e=getEstado(i);return e==='low'||e==='out';});
  const missing=filtrarArticulosPorUltimaImportacion(items, false);
  document.getElementById('m-low').textContent=low.length;
  document.getElementById('m-missing').textContent=missing.length;
  const last=state.importLog[state.importLog.length-1];
  document.getElementById('m-fecha').textContent=last?last.fecha:'—';
  // Compras este mes
  const mesActual=new Date().getMonth(), anioActual=new Date().getFullYear();
  const comprasMes=(state.compras||[]).filter(c=>{
    const parts=(c.fecha||'').split('/');
    if(parts.length===3){const d=new Date(parts[2],parts[1]-1,parts[0]);return d.getMonth()===mesActual&&d.getFullYear()===anioActual;}
    return false;
  });
  const totalComprasMes=comprasMes.reduce((s,c)=>s+c.total,0);
  document.getElementById('m-compras').textContent=comprasMes.length
    ? '$'+totalComprasMes.toLocaleString('es-AR',{minimumFractionDigits:0,maximumFractionDigits:0})
    : '0';

  // Invalidar caché en cada render
  _lmvCache = null; _hotSetCache = null;

  const aL=document.getElementById('alert-low');
  if(low.length>0){aL.style.display='flex';document.getElementById('alert-low-text').textContent=low.length+' artículo(s) con stock bajo o agotado requieren atención.';}
  else aL.style.display='none';
  const aM=document.getElementById('alert-missing');
  if(missing.length>0){aM.style.display='flex';document.getElementById('alert-missing-text').textContent=missing.length+' artículo(s) no tuvieron movimiento en la última importación.';}
  else aM.style.display='none';

  // Top artículos último mes (reutiliza caché recién invalidada)
  const lmv=getLastMonthVentas();
  // Top artículos por ventas NETAS: FAC suma, NCV/NDV restan
  const topTotals={};
  lmv.forEach(v=>{
    const esNota = v.tipocomp==='NCV'||v.tipocomp==='NDV';
    const delta = v.delta !== undefined ? v.delta : (esNota ? -v.cantidad : v.cantidad);
    topTotals[v.codigo] = (topTotals[v.codigo]||0) + delta;
  });
  const topEl=document.getElementById('top-chart');
  const topSold=Object.entries(topTotals).map(([cod,qty])=>({item:state.inventario[cod],qty})).filter(x=>x.item).sort((a,b)=>b.qty-a.qty).slice(0,7);
  topEl.innerHTML=!topSold.length?'<div class="empty"><i class="ti ti-chart-bar-off"></i>Importá ventas para ver datos</div>':
    topSold.map(({item,qty})=>`<div class="bar-wrap"><div class="bar-label" title="${esc(item.nombre)}">${esc(item.nombre)}</div><div class="bar-track"><div class="bar-fill" style="width:${Math.round(qty/topSold[0].qty*100)}%"></div></div><div class="bar-val">${qty}</div></div>`).join('');

  // Estado del inventario — una sola pasada para todas las categorías
  const statusEl=document.getElementById('stock-status');
  if(!items.length){statusEl.innerHTML='<div class="empty" style="padding:1.5rem"><i class="ti ti-packages"></i>Sin datos</div>';}
  else{
    // Calcular estados todos a la vez en lugar de filtrar 4 veces
    const counts={ok:0,low:0,out:0};
    items.forEach(i=>counts[getEstado(i)]++);
    const {ok,low:lw,out}=counts,total=items.length;
    statusEl.innerHTML=[
      {label:'Con stock',val:ok,color:'var(--green)',pct:Math.round(ok/total*100)},
      {label:'Stock bajo',val:lw,color:'var(--amber)',pct:Math.round(lw/total*100)},
      {label:'Sin stock',val:out,color:'var(--red)',pct:Math.round(out/total*100)}
    ].map(r=>`<div class="prog-row"><span>${r.label}</span><span style="font-weight:500">${r.val} <span style="font-weight:400;color:#6b6b67">(${r.pct}%)</span></span></div><div class="prog-track"><div class="prog-fill" style="width:${r.pct}%;background:${r.color}"></div></div>`).join('');
  }

  // ─── Movimientos por proveedor
  const provTotals={};
  lmv.forEach(v=>{
    const item=state.inventario[v.codigo];
    const prov=(item?.proveedor||'Sin proveedor');
    const esNota = v.tipocomp==='NCV'||v.tipocomp==='NDV';
    const delta = v.delta !== undefined ? v.delta : (esNota ? -v.cantidad : v.cantidad);
    if (delta > 0) provTotals[prov]=(provTotals[prov]||0)+delta;
  });
  const provSorted=Object.entries(provTotals).sort((a,b)=>b[1]-a[1]).slice(0,8);
  const provEl=document.getElementById('mov-proveedor');
  if(!provSorted.length||!provSorted.some(p=>p[0]!=='Sin proveedor')){
    provEl.innerHTML='<div class="empty" style="padding:1rem"><i class="ti ti-building-store"></i>Agregá proveedores a los artículos para ver este gráfico</div>';
  } else {
    provEl.innerHTML=provSorted.map(([prov,qty])=>`<div class="bar-wrap"><div class="bar-label" title="${esc(prov)}">${esc(prov)}</div><div class="bar-track"><div class="bar-fill" style="width:${Math.round(qty/provSorted[0][1]*100)}%;background:var(--teal)"></div></div><div class="bar-val">${qty}</div></div>`).join('');
  }

  // ─── Movimientos por cliente
  const cliTotals={};
  lmv.forEach(v=>{
    const cli=v.cliente||'Sin nombre';
    const esNota = v.tipocomp==='NCV'||v.tipocomp==='NDV';
    const delta = v.delta !== undefined ? v.delta : (esNota ? -v.cantidad : v.cantidad);
    if (delta > 0) cliTotals[cli]=(cliTotals[cli]||0)+delta;
  });
  const cliSorted=Object.entries(cliTotals).sort((a,b)=>b[1]-a[1]).slice(0,8);
  const cliEl=document.getElementById('mov-cliente');
  if(!cliSorted.length){
    cliEl.innerHTML='<div class="empty" style="padding:1rem"><i class="ti ti-users"></i>Importá ventas para ver datos por cliente</div>';
  } else {
    cliEl.innerHTML=cliSorted.map(([cli,qty])=>`<div class="bar-wrap"><div class="bar-label" title="${esc(cli)}">${esc(cli)}</div><div class="bar-track"><div class="bar-fill" style="width:${Math.round(qty/cliSorted[0][1]*100)}%;background:var(--purple)"></div></div><div class="bar-val">${qty}</div></div>`).join('');
  }

  // ─── Stock crítico por proveedor
  const provCrit={};
  items.forEach(i=>{
    const e=getEstado(i);
    if(e==='low'||e==='out'){
      const p=i.proveedor||'Sin proveedor';
      if(!provCrit[p]) provCrit[p]=[];
      provCrit[p].push(i);
    }
  });
  const critProvEl=document.getElementById('critical-proveedor');
  const provCritEntries=Object.entries(provCrit).sort((a,b)=>b[1].length-a[1].length);
  if(!provCritEntries.length){
    critProvEl.innerHTML='<div class="empty" style="padding:1rem"><i class="ti ti-mood-happy"></i>Sin alertas por proveedor</div>';
  } else {
    critProvEl.innerHTML=provCritEntries.map(([prov,arts])=>`
      <div style="margin-bottom:10px">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
          <span class="prov-tag">${esc(prov)}</span>
          <span style="font-size:12px;color:var(--red-text)">${arts.length} artículo(s) con alerta</span>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:4px">
          ${arts.slice(0,5).map(a=>`<span style="font-size:11px;background:var(--red-bg);color:var(--red-text);padding:2px 8px;border-radius:99px">${esc(a.nombre)} (${a.stockInicial-a.vendido})</span>`).join('')}
          ${arts.length>5?`<span style="font-size:11px;color:var(--text-hint)">+${arts.length-5} más</span>`:''}
        </div>
    </div>`).join('');
  }

  // ─── Stock crítico alta rotación
  const hotCritEl=document.getElementById('critical-hot');
  const hotCrit=items.filter(i=>isHotItem(i)&&(getEstado(i)==='low'||getEstado(i)==='out'));
  if(!hotCrit.length){
    hotCritEl.innerHTML='<div class="empty" style="padding:1rem"><i class="ti ti-mood-happy"></i>Sin alertas en artículos de alta rotación</div>';
  } else {
    const rows=hotCrit.map(i=>`<tr>
      <td style="font-family:var(--mono);font-size:12px">${esc(i.codigo)}</td>
      <td>${esc(i.nombre)} ${i.altaRotacion?'<span class="badge badge-hot">Manual 🔥</span>':'<span class="badge badge-hot">Auto 🔥</span>'}</td>
      <td>${i.proveedor?`<span class="prov-tag">${esc(i.proveedor)}</span>`:'—'}</td>
      <td style="text-align:right;font-weight:500;color:var(--red)">${i.stockInicial-i.vendido}</td>
      <td>${badge(getEstado(i))}</td>
    </tr>`).join('');
    hotCritEl.innerHTML=`<div class="table-wrap"><table><thead><tr><th>Código</th><th>Nombre</th><th>Proveedor</th><th style="text-align:right">Disponible</th><th>Estado</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  // Low stock table
  const lowTbl=document.getElementById('low-stock-table');
  if(!low.length){lowTbl.innerHTML='<div class="empty" style="padding:1.5rem"><i class="ti ti-mood-happy"></i>Todo en orden — sin alertas</div>';}
  else{
    const rows=low.map(i=>`<tr><td style="font-family:var(--mono);font-size:12px">${esc(i.codigo)}</td><td>${esc(i.nombre)}</td><td>${i.proveedor?`<span class="prov-tag">${esc(i.proveedor)}</span>`:'—'}</td><td style="text-align:right">${i.stockInicial}</td><td style="text-align:right">${i.vendido}</td><td style="text-align:right;font-weight:500">${i.stockInicial-i.vendido}</td><td>${badge(getEstado(i))}</td></tr>`).join('');
    lowTbl.innerHTML=`<div class="table-wrap"><table><thead><tr><th>Código</th><th>Nombre</th><th>Proveedor</th><th style="text-align:right">Inicial</th><th style="text-align:right">Vendido</th><th style="text-align:right">Disponible</th><th>Estado</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  const misCard=document.getElementById('missing-dash-card');
  if(!missing.length){misCard.style.display='none';}
  else{
    misCard.style.display='block';
    const rows=missing.map(i=>`<tr class="row-missing"><td style="font-family:var(--mono);font-size:12px">${esc(i.codigo)}</td><td>${esc(i.nombre)}</td><td style="text-align:right">${i.stockInicial-i.vendido}</td><td>${badge('missing')}</td></tr>`).join('');
    document.getElementById('missing-dash-list').innerHTML=`<div class="table-wrap"><table><thead><tr><th>Código</th><th>Nombre</th><th style="text-align:right">Disponible</th><th>Estado</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }
}

// ─── BASE DE DATOS TABLE ──────────────────────────────────────────────────────
const BD_PAGE_SIZE = 50;
let bdPage = 0;

function renderBDTable() {
  const q=(document.getElementById('bd-search')?.value||'').toLowerCase();
  let items=inventarioActivo();
  if(q) items=items.filter(i=>i.codigo.toLowerCase().includes(q)||i.nombre.toLowerCase().includes(q)||(i.proveedor||'').toLowerCase().includes(q)||(i.codigoProveedor||'').toLowerCase().includes(q));
  const tbody=document.getElementById('bd-tbody');
  const pagination=document.getElementById('bd-pagination');
  if(!items.length){
    tbody.innerHTML=`<tr><td colspan="11"><div class="empty"><i class="ti ti-database-off"></i>${!Object.keys(state.inventario).length?'La base de datos está vacía. Importá un Excel o agregá artículos manualmente.':'Sin resultados'}</div></td></tr>`;
    pagination.innerHTML='';
    return;
  }
  const totalPages=Math.ceil(items.length/BD_PAGE_SIZE);
  bdPage=Math.min(Math.max(0,bdPage),totalPages-1);
  const start=bdPage*BD_PAGE_SIZE;
  const pageItems=items.slice(start,start+BD_PAGE_SIZE);
  window._bdCodigoPorIndice=[];
  tbody.innerHTML=pageItems.map((i,index)=>{
    window._bdCodigoPorIndice[index]=i.codigo;
    const disp=i.stockInicial-i.vendido;
    const isHot=isHotItem(i);
    const ultMov=ultimoMovimiento(i.codigo);
    return `<tr>
      <td style="font-family:var(--mono);font-size:12px">${esc(i.codigo)}</td>
      <td>${esc(i.nombre)}</td>
      <td>${i.proveedor?`<span class="prov-tag">${esc(i.proveedor)}</span>`:'<span style="color:var(--text-hint);font-size:12px">—</span>'}</td>
      <td><input type="text" aria-label="Código de proveedor para ${esc(i.nombre)}" value="${esc(i.codigoProveedor||codigoProveedorPredeterminado(i.codigo))}" style="width:145px;font-size:12px;padding:4px 6px" onchange="updateCodigoProveedor(window._bdCodigoPorIndice[${index}],this.value)"></td>
      <td style="text-align:right">${i.stockInicial}</td>
      <td style="text-align:right;color:var(--text-secondary)">${i.vendido}</td>
      <td style="text-align:right;font-weight:500">${disp}</td>
      <td style="text-align:right"><input type="number" min="0" value="${i.umbral}" style="width:58px;text-align:right;font-size:12px;padding:3px 6px" onchange="updateUmbral(window._bdCodigoPorIndice[${index}],this.value)"></td>
      <td style="text-align:center"><button class="hot-toggle${i.altaRotacion?' active':''}" title="${i.altaRotacion?'Alta rotación manual':'Marcar como alta rotación'}" onclick="toggleHot(window._bdCodigoPorIndice[${index}])">${isHot?'🔥':'·'}</button></td>
      <td style="font-size:11px;color:var(--text-secondary);white-space:nowrap">
        <span>${esc(ultMov)}</span>
        ${ultMov!=='—'?`<button class="btn-sm" style="font-size:10px;margin-left:4px;padding:1px 6px" onclick="verMovimientosArticulo(window._bdCodigoPorIndice[${index}])" title="Ver todos los movimientos"><i class="ti ti-list-details"></i></button>`:''}
      </td>
      <td style="text-align:center;white-space:nowrap">
        <button class="btn-icon btn-sm" title="Editar" onclick="showEditArticle(window._bdCodigoPorIndice[${index}])"><i class="ti ti-edit"></i></button>
        <button class="btn-icon btn-sm" title="Cambiar código" onclick="cambiarCodigoArticulo(window._bdCodigoPorIndice[${index}])"><i class="ti ti-tag"></i></button>
        <button class="btn-icon btn-sm" title="Historial de cambios" onclick="verHistorialArticulo(window._bdCodigoPorIndice[${index}])"><i class="ti ti-history"></i></button>
        <button class="btn-icon btn-sm" style="color:var(--red);border-color:transparent;background:none" title="Eliminar" onclick="deleteArticle(window._bdCodigoPorIndice[${index}])"><i class="ti ti-trash"></i></button>
      </td>
    </tr>`;
  }).join('');
  pagination.innerHTML=`
    <button onclick="bdPage=Math.max(0,bdPage-1);renderBDTable()" ${bdPage===0?'disabled':''} style="padding:5px 12px;font-size:12px"><i class="ti ti-chevron-left"></i> Anterior</button>
    <span style="font-size:12px;color:var(--text-secondary)">Página ${bdPage+1} de ${totalPages} · ${start+1}–${Math.min(start+BD_PAGE_SIZE,items.length)} de ${items.length} artículos</span>
    <button onclick="bdPage=Math.min(${totalPages-1},bdPage+1);renderBDTable()" ${bdPage===totalPages-1?'disabled':''} style="padding:5px 12px;font-size:12px">Siguiente <i class="ti ti-chevron-right"></i></button>
  `;
}

async function updateUmbral(cod,val) {
  const item = state.inventario[cod];
  if (!item) return;
  const anterior = item.umbral;
  item.umbral = parseInt(val) || 0;
  if (await save() === false) {
    item.umbral = anterior;
    saveLocal();
    renderBDTable();
  }
}
async function updateCodigoProveedor(cod, valor) {
  const item = state.inventario[cod];
  if (!item) return;
  const codigoProveedorAnterior = item.codigoProveedor;
  const anterior = codigoProveedorAnterior || codigoProveedorPredeterminado(item.codigo);
  const nuevo = String(valor || '').trim() || codigoProveedorPredeterminado(item.codigo);
  if (nuevo.length > 120) {
    alert('El código de proveedor no puede superar 120 caracteres.');
    renderBDTable();
    return;
  }
  if (anterior === nuevo) return;
  item.codigoProveedor = nuevo;
  if (await save() === false) {
    if (codigoProveedorAnterior) item.codigoProveedor = codigoProveedorAnterior;
    else delete item.codigoProveedor;
    saveLocal();
    renderBDTable();
    return;
  }
  await registrarCambioArticulo(cod, 'codigoProveedor', anterior, nuevo);
}
async function deleteArticle(cod){
  // SOFT DELETE: el artículo nunca se borra físicamente — se marca como
  // eliminado y desaparece de listados/búsquedas (inventarioActivo()), pero
  // el dato persiste para que ventas/compras/ajustes/kardex históricos
  // sigan resolviendo su nombre correctamente, y para poder restaurarlo.
  const item = state.inventario[cod];
  if (!item) return;
  const disponible = item.stockInicial - item.vendido;
  const advertencia = disponible !== 0
    ? `\n\n⚠ Este artículo tiene ${disponible} unidad(es) en stock.`
    : '';
  if (!confirm(`¿Eliminar el artículo "${item.nombre}" (${cod})?${advertencia}\n\nPodrás restaurarlo más adelante desde Diagnóstico del Sistema.`)) return;

  const user = window._currentUser || { name: '—' };
  const articuloEliminado = {
    ...item,
    eliminado: true,
    eliminadoEn: new Date().toISOString(),
    eliminadoPor: user.name,
  };
  state.inventario[cod] = articuloEliminado;
  if (await save() === false) {
    if (state.inventario[cod] === articuloEliminado) state.inventario[cod] = item;
    saveLocal();
    renderBDTable(); renderDashboard();
    return;
  }
  registrarMovimiento({
    tipo: 'AJUSTE_EGRESO', accion: 'eliminacion',
    articulo: { codigo: cod, nombre: item.nombre },
    cantidad: disponible, delta: -disponible,
    observacion: 'Artículo eliminado (soft delete) de la base de datos',
    tipoOrigen: 'SISTEMA', referenciaOrigen: null,
  });
  renderBDTable(); renderDashboard();
}

/** Restaura un artículo previamente eliminado (soft delete). */
async function restaurarArticulo(cod){
  const item = state.inventario[cod];
  if (!item || !item.eliminado) return;
  if (!confirm(`¿Restaurar el artículo "${item.nombre}" (${cod})?`)) return;
  const { eliminado, eliminadoEn, eliminadoPor, ...resto } = item;
  state.inventario[cod] = resto;
  if (await save() === false) {
    if (state.inventario[cod] === resto) state.inventario[cod] = item;
    saveLocal();
    renderBDTable(); renderDashboard();
    return;
  }
  registrarMovimiento({
    tipo: 'AJUSTE_INGRESO', accion: 'edicion',
    articulo: { codigo: cod, nombre: item.nombre },
    cantidad: 0, delta: 0,
    observacion: 'Artículo restaurado',
    tipoOrigen: 'SISTEMA', referenciaOrigen: null,
  });
  renderBDTable(); renderDashboard();
}

// ─── INVENTARIO TABLE ─────────────────────────────────────────────────────────
const INVENTARIO_PAGE_SIZE = 50;
let inventarioPage = 0;

function renderInventarioTable() {
  const q=(document.getElementById('search-input')?.value||'').toLowerCase();
  const f=document.getElementById('filter-estado')?.value||'';
  const fUltimos=document.getElementById('filter-ultimos')?.value||'';
  let items=inventarioActivo();
  if(q) items=items.filter(i=>i.codigo.toLowerCase().includes(q)||i.nombre.toLowerCase().includes(q));
  if(f) items=items.filter(i=>getEstado(i)===f);
  if(fUltimos==='last') items=filtrarArticulosPorUltimaImportacion(items, true);
  const tbody=document.getElementById('inventario-tbody');
  const pagination=document.getElementById('inventario-pagination');
  if(!items.length){
    const emptyMessage = state._viewerLoadError
      ? 'No se pudo cargar el inventario. Revisá el aviso de arriba.'
      : !Object.keys(state.inventario).length
        ? 'Cargá la base de datos primero'
        : 'Sin resultados';
    tbody.innerHTML=`<tr><td colspan="9"><div class="empty"><i class="ti ti-database-off"></i>${esc(emptyMessage)}</div></td></tr>`;
    pagination.innerHTML='';
    return;
  }
  const totalPages=Math.ceil(items.length/INVENTARIO_PAGE_SIZE);
  inventarioPage=Math.min(Math.max(0,inventarioPage),totalPages-1);
  const start=inventarioPage*INVENTARIO_PAGE_SIZE;
  const pageItems=items.slice(start,start+INVENTARIO_PAGE_SIZE);
  window._inventarioCodigoPorIndice=[];
  tbody.innerHTML=pageItems.map((i,index)=>{
    window._inventarioCodigoPorIndice[index]=i.codigo;
    const disp=i.stockInicial-i.vendido,est=getEstado(i);
    const ultMov=ultimoMovimiento(i.codigo);
    return `<tr>
      <td style="font-family:var(--mono);font-size:12px">${esc(i.codigo)}</td>
      <td>${esc(i.nombre)}</td>
      <td>${i.proveedor?`<span class="prov-tag">${esc(i.proveedor)}</span>`:'<span style="color:var(--text-hint);font-size:12px">—</span>'}</td>
      <td style="text-align:right">${i.stockInicial}</td>
      <td style="text-align:right;color:var(--text-secondary)">${i.vendido}</td>
      <td style="text-align:right;font-weight:500">${disp}</td>
      <td>${badge(est)}</td>
      <td style="text-align:right">${window._userRole === 'viewer'
        ? esc(i.umbral)
        : `<input type="number" min="0" value="${i.umbral}" style="width:58px;text-align:right;font-size:12px;padding:3px 6px" onchange="updateUmbral(window._inventarioCodigoPorIndice[${index}],this.value)">`}</td>
      <td style="font-size:11px;color:var(--text-secondary);white-space:nowrap">
        ${esc(ultMov)}
        ${window._userRole !== 'viewer' && ultMov!=='—'?`<button class="btn-sm" style="font-size:10px;margin-left:4px;padding:1px 6px" onclick="verMovimientosArticulo(window._inventarioCodigoPorIndice[${index}])" title="Ver movimientos"><i class="ti ti-list-details"></i></button>`:''}
      </td>
    </tr>`;
  }).join('');
  pagination.innerHTML=`
    <button onclick="inventarioPage=Math.max(0,inventarioPage-1);renderInventarioTable()" ${inventarioPage===0?'disabled':''} style="padding:5px 12px;font-size:12px"><i class="ti ti-chevron-left"></i> Anterior</button>
    <span style="font-size:12px;color:var(--text-secondary)">Página ${inventarioPage+1} de ${totalPages} · ${start+1}–${Math.min(start+INVENTARIO_PAGE_SIZE,items.length)} de ${items.length} artículos</span>
    <button onclick="inventarioPage=Math.min(${totalPages-1},inventarioPage+1);renderInventarioTable()" ${inventarioPage===totalPages-1?'disabled':''} style="padding:5px 12px;font-size:12px">Siguiente <i class="ti ti-chevron-right"></i></button>
  `;
}

// ─── BD IMPORT ────────────────────────────────────────────────────────────────
let pendingBDData=null;
function showImportBD(){document.getElementById('bd-import-section').style.display='block';}
function cancelBDImport(){pendingBDData=null;document.getElementById('bd-import-section').style.display='none';document.getElementById('bd-preview').style.display='none';document.getElementById('bd-file').value='';}
function handleBDFile(evt){
  const file=evt.target.files[0];if(!file)return;
  const reader=new FileReader();
  reader.onload=e=>{
    try{
      const wb=XLSX.read(e.target.result,{type:'array'});
      const ws=wb.Sheets[wb.SheetNames[0]];
      const rows=XLSX.utils.sheet_to_json(ws,{header:1,defval:''});
      if(rows.length<2){alert('Archivo vacío.');return;}
      const headers=rows[0].map(h=>String(h).trim());
      pendingBDData={rows:rows.slice(1),headers,filename:file.name};
      // preview
      const tbl=document.getElementById('bd-preview-table');
      tbl.innerHTML=`<thead><tr>${headers.map(h=>`<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.slice(1,6).map(r=>'<tr>'+headers.map((_,i)=>`<td>${esc(r[i]??'')} </td>`).join('')+'</tr>').join('')}</tbody>`;
      // mapper
      const fields=[{key:'bdc_codigo',label:'Columna: Código',hint:'codigo'},{key:'bdc_nombre',label:'Columna: Nombre',hint:'nombre'},{key:'bdc_stock',label:'Columna: Cantidad/Stock',hint:'stock'},{key:'bdc_umbral',label:'Columna: Umbral mín. (opcional)',hint:'umbral'},{key:'bdc_codigo_proveedor',label:'Columna: Código proveedor (opcional)',hint:'codigo proveedor',optional:true}];
      const opts=best=>['(ignorar)',...headers].map(x=>`<option value="${x}"${x===best?' selected':''}>${x}</option>`).join('');
      document.getElementById('bd-mapper').innerHTML=fields.map(f=>{
        const best=headers.find(h=>f.key==='bdc_codigo_proveedor'
          ? /cod.*prov|prov.*cod/.test(h.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,''))
          : h.toLowerCase().includes(f.hint))||(f.optional?'(ignorar)':headers[0]);
        return `<div><label style="font-size:12px;color:var(--text-secondary);display:block;margin-bottom:5px">${f.label}</label><select id="${f.key}" style="width:100%">${opts(best)}</select></div>`;
      }).join('');
      document.getElementById('bd-preview').style.display='block';
    }catch(err){alert('No se pudo leer el archivo.');}
  };
  reader.readAsArrayBuffer(file);
}
async function confirmBDImport(){
  const {rows,headers}=pendingBDData;
  const inventarioAnterior = cloneInventory(state.inventario);
  const baselineAnterior = state._inventoryBaseline;
  const g=id=>document.getElementById(id)?.value;
  const cCod=g('bdc_codigo'),cNom=g('bdc_nombre'),cStock=g('bdc_stock'),cUmbral=g('bdc_umbral'),cCodigoProveedor=g('bdc_codigo_proveedor');
  if(cCod==='(ignorar)'||cNom==='(ignorar)'){alert('Seleccioná al menos código y nombre.');return;}
  const iCod=headers.indexOf(cCod),iNom=headers.indexOf(cNom),iStock=cStock!=='(ignorar)'?headers.indexOf(cStock):-1,iUmbral=cUmbral!=='(ignorar)'?headers.indexOf(cUmbral):-1,iCodigoProveedor=cCodigoProveedor!=='(ignorar)'?headers.indexOf(cCodigoProveedor):-1;
  if(iCodigoProveedor>=0&&rows.some(row=>String(row[iCodigoProveedor]??'').trim().length>120)){alert('Un código de proveedor del archivo supera los 120 caracteres.');return;}
  let added=0,updated=0;
  rows.forEach(row=>{
    const cod=String(row[iCod]??'').trim(),nom=String(row[iNom]??'').trim();
    if(!cod||!nom)return;
    const stock=iStock>=0?(parseFloat(row[iStock])||0):0;
    const umbral=iUmbral>=0?(parseFloat(row[iUmbral])||10):10;
    const codigoProveedor=iCodigoProveedor>=0?String(row[iCodigoProveedor]??'').trim():'';
    if(!state.inventario[cod]){
      state.inventario[cod]={codigo:cod,articuloId:nuevoArticuloId(),nombre:nom,codigoProveedor:codigoProveedor||codigoProveedorPredeterminado(cod),stockInicial:stock,vendido:0,umbral,sinMovimiento:false};
      added++;
    } else {
      state.inventario[cod].nombre=nom;state.inventario[cod].stockInicial=stock;state.inventario[cod].umbral=umbral;state.inventario[cod].eliminado=false;
      if(codigoProveedor)state.inventario[cod].codigoProveedor=codigoProveedor;
      else if(!String(state.inventario[cod].codigoProveedor||'').trim())state.inventario[cod].codigoProveedor=codigoProveedorPredeterminado(cod);
      updated++;
    }
  });
  if (await save() === false) {
    if (state._inventoryBaseline !== baselineAnterior) {
      alert('No se pudo guardar la importación. Se cargaron los datos remotos actualizados; revisalos antes de reintentar.');
      return;
    }
    state.inventario = inventarioAnterior;
    const rollbackSaved = await save();
    alert(rollbackSaved
      ? 'No se pudo guardar la importación. Los cambios fueron revertidos.'
      : 'No se pudo guardar la importación y falló la reversión automática. Recargá la página y revisá el inventario antes de reintentar.');
    return;
  }
  alert(`Base de datos actualizada: ${added} artículos nuevos, ${updated} actualizados.`);
  cancelBDImport();
  renderBDTable();
  renderDashboard();
}
function exportBD(){
  const items=inventarioActivo();
  if(!items.length){alert('La base de datos está vacía.');return;}
  const ws=XLSX.utils.json_to_sheet(items.map(i=>({Código:i.codigo,Nombre:i.nombre,Proveedor:i.proveedor||'','Código proveedor':i.codigoProveedor||codigoProveedorPredeterminado(i.codigo),'Stock inicial':i.stockInicial,'Vendido':i.vendido,'Disponible':i.stockInicial-i.vendido,'Umbral mínimo':i.umbral,'Alta rotación':i.altaRotacion?'Sí':'No'})));
  const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,ws,'Base de datos');
  XLSX.writeFile(wb,'base-datos-todopuros.xlsx');
}

// ─── SALES IMPORT ─────────────────────────────────────────────────────────────
let pendingSalesData=null,pendingUnknown=[],pendingMissing=[],unknownResolutions={};

function handleSalesFile(evt){
  const file=evt.target.files[0];if(!file)return;
  const reader=new FileReader();
  reader.onload=e=>{
    try{
      const wb=XLSX.read(e.target.result,{type:'array'});
      const ws=wb.Sheets[wb.SheetNames[0]];
      const rows=XLSX.utils.sheet_to_json(ws,{header:1,defval:''});
      if(rows.length<2){alert('El archivo parece estar vacío.');return;}
      const headers=rows[0].map(h=>String(h).trim());
      pendingSalesData={rows:rows.slice(1),headers,filename:file.name};
      // preview
      document.getElementById('preview-table').innerHTML=`<thead><tr>${headers.map(h=>`<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.slice(1,6).map(r=>'<tr>'+headers.map((_,i)=>`<td>${esc(r[i]??'')} </td>`).join('')+'</tr>').join('')}</tbody>`;
      document.getElementById('preview-section').style.display='block';
      document.getElementById('unknown-wizard').style.display='none';
      document.getElementById('missing-review').style.display='none';
      showMapper(headers);
    }catch(err){alert('No se pudo leer el archivo.');}
  };
  reader.readAsArrayBuffer(file);
}

function showMapper(headers){
  // Auto-map known column names from the TodoPuros format:
  // articulo, descripc, cantidad, unitario, total, fecha, dato, cliente, tipocomp, clasecomp, sucursal, numero, factura, nombre
  const h = headers.map(x=>x.toLowerCase());
  const autoMap = {
    'col_codigo': headers[h.indexOf('articulo')] || headers[0],
    'col_nombre': headers[h.indexOf('descripc')] || headers.find((_,i)=>h[i].includes('descri')) || headers[1],
    'col_factura': headers[h.indexOf('tipocomp')] || '(ignorar)',
    'col_valor':   headers[h.indexOf('total')]    || '(ignorar)',
    'col_cant':    headers[h.indexOf('cantidad')] || '(ignorar)',
    'col_cliente_numero': headers[h.indexOf('cliente')] || '(ignorar)',
    'col_cliente_nombre': headers[h.indexOf('nombre')] || '(ignorar)'
  };
  const fields=[
    {key:'col_codigo',label:'Columna: Código artículo (articulo)'},
    {key:'col_nombre',label:'Columna: Descripción artículo (descripc)'},
    {key:'col_factura',label:'Columna: Tipo comprobante (tipocomp)'},
    {key:'col_valor',label:'Columna: Valor/total de venta (total)'},
    {key:'col_cant',label:'Columna: Cantidad (cantidad)'},
    {key:'col_cliente_numero',label:'Número de cliente (cliente, opcional)'},
    {key:'col_cliente_nombre',label:'Nombre de cliente (nombre, opcional)'}
  ];
  const opts=(best)=>['(ignorar)',...headers].map(x=>`<option value="${x}"${x===best?' selected':''}>${x}</option>`).join('');
  const detected = ['col_codigo','col_nombre','col_factura','col_valor','col_cant']
    .filter(key=>autoMap[key]&&autoMap[key]!=='(ignorar)').length;
  document.getElementById('mapper-fields').innerHTML=fields.map(f=>{
    return `<div><label style="font-size:12px;color:var(--text-secondary);display:block;margin-bottom:5px">${f.label}</label><select id="${f.key}">${opts(autoMap[f.key])}</select></div>`;
  }).join('')+(detected>=3?'<p style="font-size:12px;color:var(--green-text);margin-top:8px;grid-column:1/-1"><i class="ti ti-check"></i> Columnas detectadas automáticamente según formato TodoPuros</p>':'');
}

function analyzeImport(){
  const {rows,headers}=pendingSalesData;
  const g=id=>document.getElementById(id)?.value;
  const cCod=g('col_codigo'),cNom=g('col_nombre');
  if(cCod==='(ignorar)'||cNom==='(ignorar)'){alert('Seleccioná al menos código y nombre.');return;}
  const iCod=headers.indexOf(cCod),iNom=headers.indexOf(cNom);

  // Collect unique (cod, nom) from sales
  const salesMap={};
  rows.forEach(row=>{
    const cod=String(row[iCod]??'').trim(),nom=String(row[iNom]??'').trim();
    if(!cod||!nom)return;
    if(!salesMap[cod]) salesMap[cod]={cod,nom,count:0};
    salesMap[cod].count++;
  });

  const codesInSales=new Set(Object.keys(salesMap));

  // Unknown = in sales but not in BD
  pendingUnknown=Object.values(salesMap).filter(s=>!state.inventario[s.cod]);
  // Missing = in BD but not in sales
  pendingMissing=inventarioActivo().filter(i=>!codesInSales.has(i.codigo));
  unknownResolutions={};

  if(pendingUnknown.length>0){
    renderUnknownWizard();
    document.getElementById('unknown-wizard').style.display='block';
    document.getElementById('missing-review').style.display='none';
  } else if(pendingMissing.length>0){
    renderMissingReview();
    document.getElementById('unknown-wizard').style.display='none';
    document.getElementById('missing-review').style.display='block';
  } else {
    confirmImport();
  }
}

// ─── UNKNOWN ARTICLES WIZARD ──────────────────────────────────────────────────
function renderUnknownWizard(){
  document.getElementById('unknown-title').textContent=pendingUnknown.length+' artículo(s) no reconocido(s) en la base de datos';
  document.getElementById('unknown-progress-label').textContent='Revisá cada uno antes de continuar';
  const container=document.getElementById('unknown-items-container');
  container.innerHTML=pendingUnknown.map((u,idx)=>{
    const matches=findSimilarItems(u.nom,u.cod);
    const matchList=matches.length?matches.map((m,mi)=>`
      <div class="match-item" id="match-${idx}-${mi}" onclick="selectMatch(${idx},${mi},${JSON.stringify(m.item.codigo)})">
        <span style="font-family:var(--mono);font-size:12px;color:var(--text-secondary);width:100px;flex-shrink:0">${esc(m.item.codigo)}</span>
        <span style="flex:1">${esc(m.item.nombre)}</span>
        <span class="match-score">${Math.round(m.score*100)}% similar</span>
      </div>`).join(''):'<p style="font-size:12px;color:var(--text-hint);padding:4px 0">No se encontraron sugerencias automáticas.</p>';

    return `<div class="unknown-item" id="uitem-${idx}">
      <div class="unknown-header">
        <span class="unknown-cod">${esc(u.cod)}</span>
        <span class="unknown-label">${esc(u.nom)}</span>
        <span class="unknown-qty">${u.count} venta(s)</span>
      </div>
      <div class="unknown-options">
        <div class="opt-card" id="opt-add-${idx}" onclick="setUnknownAction(${idx},'add')">
          <div class="opt-title"><i class="ti ti-plus" style="font-size:14px"></i> Agregar como nuevo</div>
          <div class="opt-sub">Se crea en la base de datos con código <strong>${esc(u.cod)}</strong></div>
          <div style="margin-top:8px;display:none" id="add-fields-${idx}">
            <div class="step-label">Stock inicial</div>
            <input type="number" id="add-stock-${idx}" value="0" min="0" style="width:100%" onclick="event.stopPropagation()">
            <div class="step-label" style="margin-top:8px">Código de proveedor</div>
            <input type="text" id="add-codigo-proveedor-${idx}" value="${esc(codigoProveedorPredeterminado(u.cod))}" style="width:100%" onclick="event.stopPropagation()">
          </div>
        </div>
        <div class="opt-card" id="opt-match-${idx}" onclick="setUnknownAction(${idx},'match')">
          <div class="opt-title"><i class="ti ti-link" style="font-size:14px"></i> Es un artículo existente</div>
          <div class="opt-sub">Vinculá con uno de la base de datos</div>
          <div id="match-fields-${idx}" style="display:none;margin-top:8px">
            ${matches.length ? `<div class="step-label">Sugerencias automáticas</div><div class="match-list">${matchList}</div>` : ''}
            <div style="margin-top:${matches.length ? '12px' : '0'}">
              <div class="step-label">Buscar en la base de datos</div>
              <div class="bd-search-box">
                <i class="ti ti-search"></i>
                <input type="text" id="bd-search-${idx}" placeholder="Escribí código o nombre..." oninput="bdSearch(${idx})" onfocus="bdSearch(${idx})" onclick="event.stopPropagation()" autocomplete="off">
                <div class="bd-search-results" id="bd-results-${idx}"></div>
              </div>
              <div class="bd-selected-chip" id="bd-selected-${idx}">
                <i class="ti ti-check" style="color:var(--green-text)"></i>
                <span id="bd-selected-text-${idx}"></span>
                <button onclick="event.stopPropagation();clearBdSelection(${idx})">✕ Cambiar</button>
              </div>
            </div>
            <div style="margin-top:10px">
              <div class="step-label">¿Cambiar el nombre en la BD?</div>
              <div class="rename-row">
                <input type="text" id="rename-input-${idx}" placeholder="Nuevo nombre (dejar vacío para no cambiar)" onclick="event.stopPropagation()">
              </div>
            </div>
          </div>
        </div>
      </div>
      <div style="margin-top:8px;display:flex;justify-content:space-between;align-items:center">
        <div id="action-status-${idx}" style="font-size:12px;color:var(--text-secondary)">Sin decisión tomada</div>
        <button class="btn-sm" onclick="setUnknownAction(${idx},'skip')" style="font-size:12px;color:var(--text-secondary);border-color:transparent;background:none">Ignorar esta venta</button>
      </div>
    </div>`;
  }).join('');

  // Close dropdowns on click outside
  document.addEventListener('click', closeBdDropdowns, {once:false});
}

function closeBdDropdowns(e){
  if(!e.target.closest('.bd-search-box')) {
    document.querySelectorAll('.bd-search-results').forEach(el=>el.classList.remove('open'));
  }
}

function bdSearch(idx){
  const input=document.getElementById(`bd-search-${idx}`);
  const resultsEl=document.getElementById(`bd-results-${idx}`);
  if(!input||!resultsEl)return;
  window._bdResultCodigos ||= {};
  const q=input.value.toLowerCase().trim();
  const items=inventarioActivo();
  const filtered=q.length===0
    ? items.slice(0,40)
    : items.filter(i=>i.codigo.toLowerCase().includes(q)||i.nombre.toLowerCase().includes(q)).slice(0,40);

  if(!filtered.length){
    resultsEl.innerHTML='<div style="padding:10px 12px;font-size:12px;color:var(--text-secondary)">Sin resultados</div>';
  } else {
    resultsEl.innerHTML=filtered.map((i,itemIndex)=>{
      const resultIndex=`${idx}-${itemIndex}`;
      window._bdResultCodigos[resultIndex]=i.codigo;
      return `
      <div class="bd-result-item" onclick="event.stopPropagation();selectBdItem(${idx},'${resultIndex}')">
        <span class="bd-result-cod">${esc(i.codigo)}</span>
        <span>${esc(i.nombre)}</span>
      </div>`;
    }).join('');
  }
  resultsEl.classList.add('open');
}

function selectBdItem(idx, cod){
  if (typeof cod === 'string' && window._bdResultCodigos?.[cod]) cod=window._bdResultCodigos[cod];
  const item=state.inventario[cod];
  if(!item)return;
  // Close dropdown
  document.getElementById(`bd-results-${idx}`)?.classList.remove('open');
  // Show selected chip
  const chip=document.getElementById(`bd-selected-${idx}`);
  const chipText=document.getElementById(`bd-selected-text-${idx}`);
  if(chip&&chipText){
    chipText.textContent=`${item.codigo} — ${item.nombre}`;
    chip.classList.add('visible');
  }
  // Clear input
  const input=document.getElementById(`bd-search-${idx}`);
  if(input) input.value='';
  // Also deselect any match-list items for this idx
  document.querySelectorAll(`[id^="match-${idx}-"]`).forEach(el=>el.classList.remove('selected'));
  // Store resolution
  unknownResolutions[idx]={...unknownResolutions[idx], matchCod:cod};
  // Make sure action is 'match'
  setUnknownAction(idx,'match');
  updateActionStatus(idx);
}

function clearBdSelection(idx){
  const chip=document.getElementById(`bd-selected-${idx}`);
  if(chip) chip.classList.remove('visible');
  if(unknownResolutions[idx]) delete unknownResolutions[idx].matchCod;
  updateActionStatus(idx);
}

const selectedMatches={}; // idx -> mi
function selectMatch(idx,mi,cod){
  // Deselect others in match list
  Object.keys(selectedMatches).filter(k=>k==idx).forEach(k=>{
    const oldMi=selectedMatches[k];
    document.getElementById(`match-${idx}-${oldMi}`)?.classList.remove('selected');
  });
  selectedMatches[idx]=mi;
  document.getElementById(`match-${idx}-${mi}`)?.classList.add('selected');
  // Clear any BD search selection
  const chip=document.getElementById(`bd-selected-${idx}`);
  if(chip) chip.classList.remove('visible');
  unknownResolutions[idx]={...unknownResolutions[idx], matchCod:cod};
  updateActionStatus(idx);
}

function setUnknownAction(idx,action){
  unknownResolutions[idx]=unknownResolutions[idx]||{};
  unknownResolutions[idx].action=action;
  // UI
  const optAdd=document.getElementById(`opt-add-${idx}`);
  const optMatch=document.getElementById(`opt-match-${idx}`);
  const addFields=document.getElementById(`add-fields-${idx}`);
  const matchFields=document.getElementById(`match-fields-${idx}`);
  optAdd.classList.remove('selected','selected-green');
  optMatch.classList.remove('selected','selected-green');
  addFields.style.display='none';
  matchFields.style.display='none';
  if(action==='add'){optAdd.classList.add('selected-green');addFields.style.display='block';}
  else if(action==='match'){optMatch.classList.add('selected');matchFields.style.display='block';}
  updateActionStatus(idx);
}

function updateActionStatus(idx){
  const res=unknownResolutions[idx]||{};
  const el=document.getElementById(`action-status-${idx}`);
  if(!el)return;
  if(res.action==='add') el.textContent='✓ Se agregará como artículo nuevo';
  else if(res.action==='match'&&res.matchCod) el.textContent='✓ Se vinculará con "'+state.inventario[res.matchCod]?.nombre+'"';
  else if(res.action==='match') el.textContent='⚠ Seleccioná el artículo existente';
  else if(res.action==='skip') el.textContent='Ignorado — no se importará esta venta';
  else el.textContent='Sin decisión tomada';
}

async function proceedToMissing(){
  // Validate all unknown have a resolution
  let allOk=true;
  for(let idx=0;idx<pendingUnknown.length;idx++){
    const res=unknownResolutions[idx]||{};
    if(!res.action){alert('Falta tomar una decisión para: '+pendingUnknown[idx].nom);allOk=false;break;}
    if(res.action==='match'&&!res.matchCod){alert('Seleccioná el artículo existente para: '+pendingUnknown[idx].nom);allOk=false;break;}
    if(res.action==='add'&&String(document.getElementById(`add-codigo-proveedor-${idx}`)?.value||'').trim().length>120){alert('El código de proveedor no puede superar 120 caracteres.');allOk=false;break;}
  }
  if(!allOk)return;

  // Apply resolutions to BD before moving on
  const inventarioAnterior = cloneInventory(state.inventario);
  const baselineAnterior = state._inventoryBaseline;
  for(let idx=0;idx<pendingUnknown.length;idx++){
    const res=unknownResolutions[idx];
    const u=pendingUnknown[idx];
    if(res.action==='add'){
      const stock=parseInt(document.getElementById(`add-stock-${idx}`)?.value)||0;
      const codigoProveedor=(document.getElementById(`add-codigo-proveedor-${idx}`)?.value||'').trim();
      state.inventario[u.cod]={codigo:u.cod,articuloId:nuevoArticuloId(),nombre:u.nom,codigoProveedor:codigoProveedor||codigoProveedorPredeterminado(u.cod),stockInicial:stock,vendido:0,umbral:10,sinMovimiento:false};
    } else if(res.action==='match'){
      const newName=(document.getElementById(`rename-input-${idx}`)?.value||'').trim();
      if(newName) state.inventario[res.matchCod].nombre=newName;
      // Map this sale code to the matched item
      if(!pendingSalesData._codeMap) pendingSalesData._codeMap={};
      pendingSalesData._codeMap[u.cod]=res.matchCod;
    }
    // 'skip' = do nothing
  }
  if (await save() === false) {
    if (state._inventoryBaseline === baselineAnterior) {
      state.inventario = inventarioAnterior;
    }
    saveLocal();
    alert('No se pudieron guardar los artículos resueltos. La importación no continuará.');
    return;
  }

  if(pendingMissing.length>0){
    renderMissingReview();
    document.getElementById('unknown-wizard').style.display='none';
    document.getElementById('missing-review').style.display='block';
  } else {
    confirmImport();
  }
}

// ─── MISSING REVIEW ───────────────────────────────────────────────────────────
function renderMissingReview(){
  document.getElementById('missing-count-label').textContent=pendingMissing.length+' artículo(s) sin movimiento en el Excel';
  document.getElementById('missing-rows-list').innerHTML=pendingMissing.map(i=>`
    <div class="missing-row">
      <div class="missing-cod">${esc(i.codigo)}</div>
      <div class="missing-nom">${esc(i.nombre)}</div>
      <div class="missing-stock">Disp: ${i.stockInicial-i.vendido}</div>
      <select class="missing-action-sel" id="action-${esc(i.codigo)}" style="font-size:12px;padding:4px 8px;border-radius:var(--radius);border:1px solid var(--border);font-family:var(--font)">
        <option value="ignorar">Marcar sin movimiento</option>
        <option value="cero">Poner stock en 0</option>
        <option value="mantener">Mantener sin cambios</option>
        <option value="eliminar">Eliminar del inventario</option>
      </select>
    </div>`).join('');
}

function applyBulkAction(){
  const action=document.getElementById('bulk-action').value;
  if(!action)return;
  pendingMissing.forEach(i=>{const s=document.getElementById('action-'+i.codigo);if(s)s.value=action;});
  document.getElementById('bulk-action').value='';
}

// ─── CONFIRM IMPORT ───────────────────────────────────────────────────────────
async function confirmImport(){
  if(importacionEnCurso)return;
  importacionEnCurso=true;
  const loadingScreen=document.getElementById('import-loading-screen');
  loadingScreen.classList.add('visible');
  try {
    // Permite que el navegador pinte la pantalla antes de procesar todas las filas.
    await new Promise(resolve=>requestAnimationFrame(resolve));
    await procesarImportacionConfirmada();
  } finally {
    loadingScreen.classList.remove('visible');
    importacionEnCurso=false;
  }
}

let importacionEnCurso=false;
async function procesarImportacionConfirmada(){
  // Auto-snapshot before applying import
  await autoSnapshot('Antes de importar: ' + (pendingSalesData?.filename || 'ventas'));
  const snapshotImportacion = {
    inventario: JSON.parse(JSON.stringify(state.inventario || {})),
    importLog: JSON.parse(JSON.stringify(state.importLog || [])),
    ventas: JSON.parse(JSON.stringify(state.ventas || [])),
    ventasAll: JSON.parse(JSON.stringify(state.ventasAll || [])),
    kardex: JSON.parse(JSON.stringify(state.kardex || [])),
  };

  const {rows,headers,filename,_codeMap={}}=pendingSalesData;
  const _importBatchId = 'ventas_' + Date.now();
  const g=id=>document.getElementById(id)?.value;
  const cCod=g('col_codigo'),cNom=g('col_nombre'),cVal=g('col_valor'),cCant=g('col_cant');
  const iCod=headers.indexOf(cCod),iNom=headers.indexOf(cNom),iVal=cVal!=='(ignorar)'?headers.indexOf(cVal):-1,iCant=cCant!=='(ignorar)'?headers.indexOf(cCant):-1;
  const cClienteNumero=g('col_cliente_numero'),cClienteNombre=g('col_cliente_nombre');
  const iClienteNumero=cClienteNumero!=='(ignorar)'?headers.indexOf(cClienteNumero):-1;
  const iClienteNombre=cClienteNombre!=='(ignorar)'?headers.indexOf(cClienteNombre):-1;
  // Column indices for tipocomp
  const iTipo=headers.indexOf('tipocomp');

  // Apply missing actions
  pendingMissing.forEach(i=>{
    const sel=document.getElementById('action-'+i.codigo);
    const action=sel?sel.value:'ignorar';
    if(action==='cero'){state.inventario[i.codigo].stockInicial=state.inventario[i.codigo].vendido;state.inventario[i.codigo].sinMovimiento=true;}
    else if(action==='mantener'){state.inventario[i.codigo].sinMovimiento=true;}
    else if(action==='eliminar'){delete state.inventario[i.codigo];}
    else{state.inventario[i.codigo].sinMovimiento=true;}
  });

  // Clear sinMovimiento for codes that appear in this import
  const codesInSales=new Set();
  rows.forEach(row=>{const c=String(row[iCod]??'').trim();if(c)codesInSales.add(c);});
  // also the mapped targets
  Object.values(_codeMap).forEach(c=>codesInSales.add(c));
  codesInSales.forEach(cod=>{
    const realCod=_codeMap[cod]||cod;
    if(state.inventario[realCod]) state.inventario[realCod].sinMovimiento=false;
  });

  // Skip resolutions
  const skipCodes=new Set();
  pendingUnknown.forEach((u,idx)=>{if(unknownResolutions[idx]?.action==='skip') skipCodes.add(u.cod);});

  let filas=0,actualizados=0;
  const ventasNuevas=[];
  const kardexPendientes=[];
  rows.forEach(row=>{
    const rawCod=String(row[iCod]??'').trim(),nom=String(row[iNom]??'').trim();
    if(!rawCod||!nom)return;
    if(skipCodes.has(rawCod))return;
    const cod=_codeMap[rawCod]||rawCod;
    if(!state.inventario[cod])return; // still unknown after resolution? skip
    filas++;
    state.inventario[cod].ultimaImportacionId = _importBatchId;
    const cant=iCant>=0?(parseFloat(row[iCant])||1):1;
    const valor=iVal>=0?(parseFloat(row[iVal])||0):0;
    const rawTipo=iTipo>=0?String(row[iTipo]||'').trim().toUpperCase():'FAC';
    const tipocomp=rawTipo||'FAC';
    const esNota=tipocomp==='NCV'||tipocomp==='NDV';
    const delta=esNota?-cant:cant; // NCV/NDV devuelven stock
    const iNumComp=headers.indexOf('dato');
    const iFecha=headers.indexOf('fecha');
    const cliente=iClienteNombre>=0?String(row[iClienteNombre]||'').trim():'';
    const clienteNumero=iClienteNumero>=0?String(row[iClienteNumero]||'').trim():'';
    const numComp=iNumComp>=0?String(row[iNumComp]||'').trim():'';
    const fechaVenta=iFecha>=0?String(row[iFecha]||'').trim():new Date().toLocaleDateString('es-AR');
    const stockAntesDelta = state.inventario[cod].stockInicial - state.inventario[cod].vendido;
    state.inventario[cod].vendido+=delta;
    if(state.inventario[cod].vendido<0) state.inventario[cod].vendido=0;
    const stockDespuesDelta = state.inventario[cod].stockInicial - state.inventario[cod].vendido;
    const ventaObj = {
      _id: _importBatchId + '_' + filas,   // ID único estable por venta
      _batchId: _importBatchId,             // doc de Firestore donde vive
      codigo:cod,articuloId:state.inventario[cod].articuloId,nombre:state.inventario[cod].nombre,
      valor,cantidad:cant,delta,tipocomp,
      cliente,clienteNumero,numComp,fecha:fechaVenta,fechaImport:new Date().toLocaleDateString('es-AR')
    };
    state.ventas.push(ventaObj);
    state.ventasAll.push(ventaObj);
    ventasNuevas.push(ventaObj);
    kardexPendientes.push({
      tipo: esNota ? tipocomp : 'VENTA',
      articulo: { codigo: cod, nombre: state.inventario[cod].nombre },
      cantidad: cant, delta,
      stockAnterior: stockAntesDelta, stockPosterior: stockDespuesDelta,
      observacion: `${tipocomp}${numComp?' #'+numComp:''}${cliente?' · '+cliente:''}`,
      origen: 'importacion', archivo: filename,
      tipoOrigen: 'VENTA', referenciaOrigen: ventaObj._id,
    });
  });

  const fecha=new Date().toLocaleDateString('es-AR');
  const tipo=pendingMissing.length>0?'warn':'success';
  state.importLog.push({batchId:_importBatchId,fecha,archivo:filename,msg:`${filas} ventas importadas — ${pendingUnknown.filter((_,i)=>unknownResolutions[i]?.action==='add').length} art. nuevos${pendingMissing.length>0?', '+pendingMissing.length+' sin movimiento':''}`,tipo,filas});

  // Guardar primero el inventario y revertir cualquier fallo antes de confirmar
  // el lote de ventas. Así no queda una venta escrita sin reflejo de stock.
  const baselineAntesDeGuardar = state._inventoryBaseline;
  const inventarioGuardado = await save();
  if (inventarioGuardado === false) {
    if (state._inventoryBaseline !== baselineAntesDeGuardar) {
      showSyncStatus('⚠ Importación cancelada; se cargaron datos remotos actualizados', 'error');
      alert('La importación fue cancelada por un conflicto. Se cargaron los datos remotos actualizados; verificá el inventario antes de reintentar.');
      return;
    }
    Object.assign(state, snapshotImportacion);
    const rollbackSaved = await save();
    await loadFromFirebase();
    showSyncStatus('⚠ Importación cancelada: no se pudo guardar el inventario', 'error');
    alert(rollbackSaved
      ? 'La importación fue cancelada porque no se pudo guardar el inventario. No se creó el lote de ventas.'
      : 'La importación fue cancelada, pero falló la reversión de los cambios parciales. Recargá la página y revisá el inventario antes de continuar.');
    return;
  }

  const batchId = await saveVentasBatch(ventasNuevas, filename, _importBatchId);
  if (!batchId) {
    Object.assign(state, snapshotImportacion);
    await save();
    await loadFromFirebase();
    showSyncStatus('⚠ Importación revertida: no se pudo guardar el lote de ventas', 'error');
    alert('La importación fue revertida porque no se pudo guardar el lote de ventas en Firestore.');
    return;
  }

  kardexPendientes.forEach(movimiento => registrarMovimiento(movimiento));
  let movimientosMueblesGuardados = true;
  if (batchId) movimientosMueblesGuardados = await registrarVentasImportadasMuebles(ventasNuevas);
  if (!movimientosMueblesGuardados) {
    showSyncStatus('⚠ Importación guardada, pero falló el historial de muebles', 'error');
  }

  pendingSalesData=null;pendingUnknown=[];pendingMissing=[];unknownResolutions={};
  document.getElementById('preview-section').style.display='none';
  document.getElementById('excel-file').value='';
  switchView('dashboard');
}

function cancelImport(){
  pendingSalesData=null;pendingUnknown=[];pendingMissing=[];unknownResolutions={};
  document.getElementById('preview-section').style.display='none';
  document.getElementById('excel-file').value='';
}

// ─── HISTORIAL ────────────────────────────────────────────────────────────────
function renderHistorial(){
  const logEl=document.getElementById('import-log-list');
  if(!state.importLog.length){logEl.innerHTML='<div class="empty"><i class="ti ti-history"></i>Aún no se realizaron importaciones</div>';return;}
  logEl.innerHTML=[...state.importLog].reverse().map(l=>`<div class="log-item"><div class="log-dot" style="background:${l.tipo==='success'?'var(--green)':l.tipo==='warn'?'var(--amber)':'var(--orange)'}"></div><div><div style="font-size:13px">${esc(l.msg)}</div><div class="log-meta">${esc(l.fecha)} · ${esc(l.archivo||'')} </div></div></div>`).join('');
  const canvasEl=document.getElementById('weeklyCanvas');
  if(state.weeklyChartInst){try{state.weeklyChartInst.destroy();}catch(e){}}
  state.weeklyChartInst=new Chart(canvasEl,{
    type:'bar',
    data:{labels:state.importLog.map(l=>l.fecha),datasets:[{label:'Filas importadas',data:state.importLog.map(l=>l.filas||0),backgroundColor:'#E8680A',borderRadius:4}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},scales:{x:{ticks:{color:'#A09E9A',font:{size:11,family:"'DM Sans',sans-serif"}}},y:{beginAtZero:true,ticks:{color:'#A09E9A',font:{size:11}},grid:{color:'rgba(255,255,255,0.06)'}}}}
  });
}

// ─── MODALS ───────────────────────────────────────────────────────────────────
let editingCodigo=null;
function showAddArticle(){
  document.getElementById('modal-title').textContent='Agregar artículo';
  ['new-codigo','new-nombre','new-proveedor','new-codigo-proveedor'].forEach(id=>document.getElementById(id).value='');
  document.getElementById('new-stock').value='0';
  document.getElementById('new-umbral').value='10';
  document.getElementById('new-hot').checked=false;
  document.getElementById('modal-backdrop').style.display='flex';
}
function closeModal(){document.getElementById('modal-backdrop').style.display='none';}
async function saveArticle(){
  const cod=document.getElementById('new-codigo').value.trim();
  const nom=document.getElementById('new-nombre').value.trim();
  const stock=parseInt(document.getElementById('new-stock').value)||0;
  const umbral=parseInt(document.getElementById('new-umbral').value)||10;
  const proveedor=document.getElementById('new-proveedor').value.trim();
  const codigoProveedor=document.getElementById('new-codigo-proveedor').value.trim()||codigoProveedorPredeterminado(cod);
  const altaRotacion=document.getElementById('new-hot').checked;

  // ── Validaciones ──────────────────────────────────────────────────────────
  if(!cod||!nom){alert('Completá código y nombre.');return;}
  if(cod.length>60){alert('El código no puede superar 60 caracteres.');return;}
  if(nom.length>250){alert('El nombre no puede superar 250 caracteres.');return;}
  if(codigoProveedor.length>120){alert('El código de proveedor no puede superar 120 caracteres.');return;}
  if(state.inventario[cod]){alert('Ya existe un artículo con ese código.');return;}
  if(stock<0){alert('El stock inicial no puede ser negativo.');return;}
  if(umbral<0){alert('El umbral mínimo no puede ser negativo.');return;}
  if(!Number.isFinite(stock)||!Number.isFinite(umbral)){alert('Stock y umbral deben ser números válidos.');return;}

  state.inventario[cod]={
    codigo:cod, articuloId: nuevoArticuloId(), nombre:nom, codigoProveedor,
    stockInicial:stock, vendido:0, umbral, sinMovimiento:false, proveedor, altaRotacion
  };
  const articuloCreado = state.inventario[cod];
  if (await save() === false) {
    if (state.inventario[cod] === articuloCreado) delete state.inventario[cod];
    saveLocal();
    alert('No se pudo guardar el artículo. No se creó en el inventario.');
    return;
  }
  closeModal();renderBDTable();renderDashboard();
}

function showEditArticle(cod){
  const item=state.inventario[cod];if(!item)return;
  editingCodigo=cod;
  document.getElementById('edit-original-codigo').value=cod;
  document.getElementById('edit-codigo').value=item.codigo;
  document.getElementById('edit-nombre').value=item.nombre;
  document.getElementById('edit-proveedor').value=item.proveedor||'';
  document.getElementById('edit-codigo-proveedor').value=item.codigoProveedor||codigoProveedorPredeterminado(item.codigo);
  document.getElementById('edit-stock').value=item.stockInicial;
  document.getElementById('edit-umbral').value=item.umbral;
  document.getElementById('edit-hot').checked=!!item.altaRotacion;
  document.getElementById('edit-modal-backdrop').style.display='flex';
}
function closeEditModal(){document.getElementById('edit-modal-backdrop').style.display='none';editingCodigo=null;}
async function saveEditArticle(){
  // El código NUNCA se edita desde este modal — el input está deshabilitado.
  // Usamos siempre el código original para evitar referencias huérfanas;
  // el cambio de código tiene su propio flujo seguro en cambiarCodigoArticulo().
  const origCod = document.getElementById('edit-original-codigo').value;
  const nom = document.getElementById('edit-nombre').value.trim();
  const stock = parseInt(document.getElementById('edit-stock').value);
  const umbral = parseInt(document.getElementById('edit-umbral').value);
  const proveedor = document.getElementById('edit-proveedor').value.trim();
  const codigoProveedor = document.getElementById('edit-codigo-proveedor').value.trim()||codigoProveedorPredeterminado(origCod);
  const altaRotacion = document.getElementById('edit-hot').checked;

  // ── Validaciones ──────────────────────────────────────────────────────────
  if (!nom) { alert('El nombre no puede estar vacío.'); return; }
  if (nom.length > 250) { alert('El nombre no puede superar 250 caracteres.'); return; }
  if (codigoProveedor.length > 120) { alert('El código de proveedor no puede superar 120 caracteres.'); return; }
  if (!Number.isFinite(stock) || stock < 0) { alert('Stock inicial inválido (debe ser ≥ 0).'); return; }
  if (!Number.isFinite(umbral) || umbral < 0) { alert('Umbral mínimo inválido (debe ser ≥ 0).'); return; }

  const old = state.inventario[origCod];
  if (!old) { alert('Artículo no encontrado.'); closeEditModal(); return; }

  // ── Detectar cambios para historial de auditoría ───────────────────────────
  const cambios = [];
  if (old.nombre !== nom)             cambios.push(['nombre', old.nombre, nom]);
  if ((old.proveedor||'') !== proveedor) cambios.push(['proveedor', old.proveedor||'', proveedor]);
  if ((old.codigoProveedor||codigoProveedorPredeterminado(origCod)) !== codigoProveedor) cambios.push(['codigoProveedor', old.codigoProveedor||codigoProveedorPredeterminado(origCod), codigoProveedor]);
  if (old.umbral !== umbral)          cambios.push(['umbral', old.umbral, umbral]);
  if (old.stockInicial !== stock)     cambios.push(['stockInicial', old.stockInicial, stock]);
  if (!!old.altaRotacion !== altaRotacion) cambios.push(['altaRotacion', !!old.altaRotacion, altaRotacion]);

  const updatedItem = { ...old, nombre: nom, stockInicial: stock, umbral, proveedor, codigoProveedor, altaRotacion };
  state.inventario[origCod] = updatedItem;

  if (await save() === false) {
    if (state.inventario[origCod] === updatedItem) state.inventario[origCod] = old;
    saveLocal();
    alert('No se pudo guardar el artículo. Los cambios fueron descartados.');
    return;
  }
  for (const [campo, antes, despues] of cambios) {
    await registrarCambioArticulo(origCod, campo, antes, despues);
  }

  closeEditModal(); renderBDTable(); renderDashboard();
}

// Close modals on backdrop click
document.getElementById('modal-backdrop').addEventListener('click',function(e){if(e.target===this)closeModal();});
document.getElementById('edit-modal-backdrop').addEventListener('click',function(e){if(e.target===this)closeEditModal();});

// ─── EXPORT INVENTARIO ────────────────────────────────────────────────────────
function estadoLabel(est){
  return {ok:'Con stock',low:'Stock bajo',out:'Sin stock'}[est]||est;
}

function exportInventarioCompleto(){
  const items=inventarioActivo();
  if(!items.length){alert('El inventario está vacío.');return;}
  const fecha=new Date().toLocaleDateString('es-AR').replace(/\//g,'-');
  const data=items.map(i=>{
    const disp=i.stockInicial-i.vendido;
    const est=getEstado(i);
    return {
      'Código':i.codigo,
      'Nombre':i.nombre,
      'Proveedor':i.proveedor||'',
      'Stock inicial':i.stockInicial,
      'Vendido':i.vendido,
      'Disponible':disp,
      'Estado':estadoLabel(est),
      'Umbral mínimo':i.umbral
    };
  });
  const ws=XLSX.utils.json_to_sheet(data);
  ws['!cols']=[{wch:14},{wch:40},{wch:14},{wch:10},{wch:12},{wch:16},{wch:14}];
  const wb=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,ws,'Inventario');
  XLSX.writeFile(wb,`inventario-completo-${fecha}.xlsx`);
}

function exportStockAlertas(){
  const items=inventarioActivo().filter(i=>{
    const est=getEstado(i);
    return est==='low'||est==='out';
  });
  if(!items.length){alert('No hay artículos con stock bajo o sin stock. ¡Todo en orden!');return;}
  const fecha=new Date().toLocaleDateString('es-AR').replace(/\//g,'-');
  const data=items.map(i=>{
    const disp=i.stockInicial-i.vendido;
    const est=getEstado(i);
    return {
      'Código':i.codigo,
      'Nombre':i.nombre,
      'Disponible':disp,
      'Estado':estadoLabel(est),
      'Umbral mínimo':i.umbral,
      'Déficit':Math.max(0,i.umbral-disp)
    };
  });
  const ws=XLSX.utils.json_to_sheet(data);
  ws['!cols']=[{wch:14},{wch:40},{wch:12},{wch:16},{wch:14},{wch:10}];
  const wb=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,ws,'Alertas de stock');
  XLSX.writeFile(wb,`alertas-stock-${fecha}.xlsx`);
}

// ─── TOGGLE ALTA ROTACIÓN MANUAL ─────────────────────────────────────────────
async function toggleHot(cod){
  if(!state.inventario[cod]) return;
  const item = state.inventario[cod];
  const anterior = item.altaRotacion;
  item.altaRotacion = !item.altaRotacion;
  if (await save() === false) {
    if (state.inventario[cod] === item) item.altaRotacion = anterior;
    saveLocal();
  }
  renderBDTable();
  renderDashboard();
}

// ─── INVENTORY SERVICE ───────────────────────────────────────────────────────
//
// Capa de acceso al inventario desacoplada de la persistencia.
// save() mantiene compatibilidad antes del corte y guarda documentos por artículo después.
//
// Puntos de acceso al inventario:
//   InventoryService.getAll()         → Object con todos los artículos
//   InventoryService.get(cod)         → artículo o undefined
//   InventoryService.exists(cod)      → boolean
//   InventoryService.set(item)        → guarda un artículo
//   InventoryService.setMany(items)   → guarda múltiples (batch)
//   InventoryService.update(cod, patch) → merge parcial sobre un artículo
//   InventoryService.delete(cod)      → elimina un artículo
//   InventoryService.estimateSize()   → diagnóstico de tamaño
//   InventoryService.runDiagnostic()  → renderiza panel de diagnóstico
//
const InventoryService = (() => {

  // ── Lecturas (siempre desde state.inventario — fuente de verdad en memoria) ─

  function getAll() {
    return state.inventario;
  }

  function get(cod) {
    return state.inventario[cod];
  }

  function exists(cod) {
    return cod in state.inventario;
  }

  // ── Escrituras ────────────────────────────────────────────────────────────

  /**
   * Guarda un artículo en memoria y persiste el inventario completo.
   * FUTURE: await fbCol('inventario').doc(item.codigo).set(item)
   */
  async function set(item) {
    if (!item?.codigo) { console.error('[InventoryService.set] artículo sin código'); return; }
    const idActual = state.inventario[item.codigo]?.articuloId;
    if (idActual) item.articuloId = idActual;
    state.inventario[item.codigo] = item;
    await _persist();
  }

  /**
   * Guarda múltiples artículos eficientemente.
   * FUTURE: usar batch writes — fbDb.batch() con max 500 ops.
   */
  async function setMany(items) {
    if (!Array.isArray(items) || !items.length) return;
    items.forEach(item => {
      if (!item?.codigo) return;
      const idActual = state.inventario[item.codigo]?.articuloId;
      if (idActual) item.articuloId = idActual;
      state.inventario[item.codigo] = item;
    });
    await _persist();
  }

  /**
   * Aplica un patch parcial a un artículo existente.
   * FUTURE: fbCol('inventario').doc(cod).update(patch)
   */
  async function update(cod, patch) {
    if (!state.inventario[cod]) { console.warn('[InventoryService.update] artículo no encontrado:', cod); return; }
    const item = state.inventario[cod];
    const idActual = item.articuloId;
    Object.assign(item, patch);
    if (idActual) item.articuloId = idActual;
    await _persist();
  }

  /**
   * Elimina un artículo.
   * FUTURE: fbCol('inventario').doc(cod).delete()
   */
  async function remove(cod) {
    if (!state.inventario[cod]) return;
    delete state.inventario[cod];
    await _persist();
  }

  // ── Persistencia interna ──────────────────────────────────────────────────

  /** Persiste los artículos que cambiaron según el esquema activo. */
  async function _persist() {
    return save();
  }

  // ── Diagnóstico ───────────────────────────────────────────────────────────

  /**
   * Estima el tamaño serializado del inventario actual.
   * Firestore serializa de forma similar a JSON; esta estimación es conservadora.
   */
  function estimateSize() {
    const json = JSON.stringify(state.inventario);
    const byteSize = new TextEncoder().encode(json).length;
    const items = inventarioActivo();
    const avgPerItem = items.length ? Math.round(byteSize / items.length) : 0;
    const largestArticleBytes = Object.values(state.inventario || {}).reduce((largest, item) => {
      const size = new TextEncoder().encode(JSON.stringify(item)).length;
      return Math.max(largest, size);
    }, 0);

    // Proyección: cuántos artículos más caben antes de alcanzar 700KB (margen de seguridad)
    const SAFE_LIMIT = 700 * 1024; // 700 KB — margen antes del límite 1 MB de Firestore
    const remaining = Math.max(0, SAFE_LIMIT - byteSize);
    const projectedCapacity = avgPerItem ? Math.floor(remaining / avgPerItem) : null;

    return {
      byteSize,                                          // bytes actuales
      kb: (byteSize / 1024).toFixed(1),                 // en KB
      pctOfLimit: ((byteSize / (1024 * 1024)) * 100).toFixed(1), // % del 1MB
      pctOfSafeLimit: ((byteSize / SAFE_LIMIT) * 100).toFixed(1), // % del límite seguro
      itemCount: items.length,
      avgPerItem,                                        // bytes por artículo
      largestArticleBytes,
      projectedCapacity,                                 // artículos adicionales posibles
      safeToAdd: projectedCapacity !== null ? projectedCapacity : '?',
      needsMigration: state._inventoryStorageVersion < INVENTORY_STORAGE_VERSION && byteSize >= SAFE_LIMIT
    };
  }

  /** Renderiza el panel de diagnóstico en la vista Versiones. */
  function runDiagnostic() {
    const el = document.getElementById('inventory-diagnostic');
    if (!el) return;

    const d = estimateSize();
    const migrated = state._inventoryStorageVersion >= INVENTORY_STORAGE_VERSION;
    const barColor = migrated ? 'var(--green)' : d.needsMigration ? 'var(--red)' : +d.pctOfSafeLimit > 70 ? 'var(--amber)' : 'var(--green)';
    const statusIcon = migrated ? '🟢' : d.needsMigration ? '🔴' : +d.pctOfSafeLimit > 70 ? '🟡' : '🟢';
    const statusMsg = state._inventoryMigrationInProgress
      ? 'Migración iniciada; las escrituras están pausadas hasta completarla'
      : migrated
      ? 'Almacenamiento separado por artículo activo'
      : d.needsMigration
        ? '⚠ Límite alcanzado — hace falta migrar a inventario/item_{codigo}'
        : +d.pctOfSafeLimit > 70
          ? 'Atención — el documento está cerca del límite seguro'
          : 'El documento está dentro del límite seguro';

    el.innerHTML = `
      <div style="margin-bottom:12px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <span style="font-size:13px">${statusIcon} ${statusMsg}</span>
          <span style="font-size:12px;font-family:var(--mono);color:var(--text-secondary)">${migrated ? '1 documento por artículo' : `${d.kb} KB / 700 KB`}</span>
        </div>
        <div style="height:10px;background:var(--bg);border-radius:99px;overflow:hidden;border:1px solid var(--border)">
          <div style="height:100%;width:${migrated ? 0 : Math.min(100, +d.pctOfSafeLimit)}%;background:${barColor};border-radius:99px;transition:width 0.4s"></div>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-top:14px">
        ${[
          ['Artículos en BD',       d.itemCount + ' artículos'],
          [migrated ? 'Tamaño total estimado' : 'Tamaño del documento',  d.kb + ' KB'],
          [migrated ? 'Artículo más grande' : 'Uso del límite (1 MB)', migrated ? `${(d.largestArticleBytes / 1024).toFixed(1)} KB` : d.pctOfLimit + '%'],
          [migrated ? 'Almacenamiento' : 'Uso límite seguro', migrated ? 'Separado por artículo' : d.pctOfSafeLimit + '%'],
          ['Promedio por artículo', d.avgPerItem + ' bytes'],
          ...(!migrated ? [['Capacidad remanente', d.projectedCapacity !== null ? '~' + d.safeToAdd + ' arts. más' : 'N/D']] : []),
        ].map(([label, val]) => `
          <div style="background:var(--bg);border:1px solid var(--border);border-radius:var(--radius);padding:10px 12px">
            <div style="font-size:11px;color:var(--text-secondary);margin-bottom:2px">${label}</div>
            <div style="font-size:14px;font-weight:500;font-family:var(--mono)">${val}</div>
          </div>`).join('')}
      </div>
      <div style="margin-top:14px;padding:10px 12px;background:var(--bg);border:1px solid var(--border);border-radius:var(--radius);font-size:12px;color:var(--text-secondary)">
        <strong>Backend actual:</strong> <code>${migrated ? 'inventario/item_{codigo}' : 'data/main'}</code>
        ${!state._inventoryMigrationComplete && window._userRole === 'admin'
          ? `<button onclick="migrateInventoryStorage()" style="display:block;margin-top:10px">${state._inventoryMigrationInProgress ? 'Continuar migración' : 'Migrar y verificar Producción + Sandbox'}</button>`
          : ''}
      </div>`;
  }

  // ── API pública ───────────────────────────────────────────────────────────
  return { getAll, get, exists, set, setMany, update, delete: remove, estimateSize, runDiagnostic };
})();

// ─── SNAPSHOTS ────────────────────────────────────────────────────────────────
async function autoSnapshot(desc){
  try{
    const ts=Date.now();
    const id='snap_'+ts;
    const snapshot = state._inventoryStorageVersion >= INVENTORY_STORAGE_VERSION
      ? await writeSplitInventorySnapshot(id, desc, state.inventario, isSandboxMode())
      : {
          id, ts, desc,
          fecha: new Date(ts).toLocaleString('es-AR'),
          inventario: cloneInventory(state.inventario),
        };
    if (state._inventoryStorageVersion < INVENTORY_STORAGE_VERSION) {
      await fbCol('snapshots').doc(id).set(snapshot);
    }
    state.snapshots = state.snapshots || [];
    state.snapshots.unshift(snapshot);
    if(state.snapshots.length > 15){
      const toDelete = state.snapshots.splice(15);
      for (const oldSnapshot of toDelete) {
        await deleteSnapshotDocument(oldSnapshot.id, isSandboxMode());
      }
    }
  }catch(e){ console.error('Snapshot error:',e); }
}

async function deleteSnapshotDocument(id, sandboxMode = isSandboxMode()) {
  const snapshotRef = fbCol('snapshots', sandboxMode).doc(id);
  const articleDocs = await snapshotRef.collection('articulos').get();
  for (let offset = 0; offset < articleDocs.size; offset += INVENTORY_WRITE_CHUNK_SIZE) {
    const batch = fbDb.batch();
    articleDocs.docs.slice(offset, offset + INVENTORY_WRITE_CHUNK_SIZE).forEach(doc => batch.delete(doc.ref));
    await batch.commit();
  }
  await snapshotRef.delete();
}

async function createManualSnapshot(){
  const desc = prompt('Descripción de esta versión (opcional):','Versión manual');
  if(desc===null) return;
  showSyncStatus('Guardando versión…','loading');
  await autoSnapshot(desc||'Versión manual');
  showSyncStatus('Versión guardada ✓','ok');
  renderSnapshots();
  alert('Versión guardada correctamente.');
}

async function restoreSnapshot(id){
  const snap = state.snapshots.find(s=>s.id===id);
  if(!snap){ alert('No se encontró esa versión.'); return; }
  if(!confirm(`¿Restaurar la versión "${snap.desc}" del ${snap.fecha}?\nEl estado actual se perderá si no guardaste una versión antes.`)) return;
  const inventarioAnterior = cloneInventory(state.inventario);
  let restauracionIniciada = false;
  try{
    showSyncStatus('Restaurando…','loading');
    const doc = await fbCol('snapshots').doc(id).get();
    if(!doc.exists){ alert('No se pudo encontrar la versión en Firebase.'); return; }
    const inventarioActual = state.inventario;
    const snapshotData = doc.data();
    let inventarioRestaurado = snapshotData.inventario || {};
    if (snapshotData.storageVersion >= INVENTORY_STORAGE_VERSION) {
      const articles = await fbCol('snapshots').doc(id).collection('articulos').get();
      inventarioRestaurado = {};
      articles.forEach(articleDoc => {
        const item = articleDoc.data();
        if (!item.codigo || articleDoc.id !== inventoryDocumentId(item.codigo) || inventarioRestaurado[item.codigo]) {
          throw new Error(`Artículo inválido en la versión guardada: ${articleDoc.id}`);
        }
        inventarioRestaurado[item.codigo] = item;
      });
      if (snapshotData.itemCount !== Object.keys(inventarioRestaurado).length) {
        throw new Error('La versión guardada está incompleta; no se restauró ningún dato.');
      }
    }
    Object.entries(inventarioRestaurado).forEach(([codigo, item]) => {
      if (item && !ARTICULO_ID_UUID_RE.test(item.articuloId || '') &&
          ARTICULO_ID_UUID_RE.test(inventarioActual[codigo]?.articuloId || '')) {
        item.articuloId = inventarioActual[codigo].articuloId;
      }
    });
    state.inventario = inventarioRestaurado;
    restauracionIniciada = true;
    if (await save() === false) throw new Error('No se pudo guardar el inventario restaurado.');
    renderDashboard();
    renderBDTable();
    alert('Versión restaurada correctamente.');
  }catch(e){
    let rollbackMessage = '';
    if (restauracionIniciada) {
      state.inventario = inventarioAnterior;
      try {
        if (await save() === false) throw new Error('La reversión automática no se pudo guardar.');
      } catch(rollbackError) {
        rollbackMessage = ` La reversión automática falló: ${rollbackError.message}`;
      }
    }
    showSyncStatus('Error al restaurar','error');
    alert('Error al restaurar: '+e.message+rollbackMessage);
  }
}

function renderSnapshots(){
  const el = document.getElementById('snapshot-list');
  if(!el) return;
  const snaps = state.snapshots || [];
  if(!snaps.length){
    el.innerHTML='<div class="empty"><i class="ti ti-device-floppy"></i>No hay versiones guardadas aún. Se crean automáticamente antes de cada importación.</div>';
    return;
  }
  window._snapshotIdPorIndice=[];
  el.innerHTML=snaps.map((s,i)=>{
    window._snapshotIdPorIndice[i]=s.id;
    return `
    <div class="snapshot-item">
      <span class="snapshot-date">${esc(s.fecha||'—')}</span>
      <span class="snapshot-desc">${esc(s.desc||'Sin descripción')} ${i===0?'<span class="badge badge-new">más reciente</span>':''}</span>
      <button class="snapshot-restore btn-sm" onclick="restoreSnapshot(window._snapshotIdPorIndice[${i}])"><i class="ti ti-restore"></i> Restaurar</button>
    </div>`;
  }).join('');
}

// ─── COMPRAS ─────────────────────────────────────────────────────────────────
let compraItems = []; // { codigo, nombre, proveedor, cant, precio }
let compraArtSeleccionado = null;

function initComprasView() {
  // Set today's date
  const hoy = new Date().toLocaleDateString('es-AR');
  if (!document.getElementById('compra-fecha').value)
    document.getElementById('compra-fecha').value = hoy;

  renderComprasHistorial();
  renderCompraItemsTable();

  // Close dropdowns on outside click (use named fn to avoid duplicate listeners)
  if (!window._comprasClickBound) {
    window._comprasClickBound = true;
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#compra-art-search') && !e.target.closest('#compra-art-results'))
        document.getElementById('compra-art-results').style.display = 'none';
      if (!e.target.closest('#compra-proveedor') && !e.target.closest('#compra-prov-suggestions'))
        document.getElementById('compra-prov-suggestions').style.display = 'none';
    });
  }
}

function filtrarArticulosPorProveedor() {
  // Show autocomplete suggestions for proveedor input
  const provInput = document.getElementById('compra-proveedor');
  const q = (provInput.value || '').toLowerCase().trim();
  const sugg = document.getElementById('compra-prov-suggestions');
  const proveedores = [...new Set(
    inventarioActivo().map(i => i.proveedor).filter(Boolean)
  )].sort().filter(p => !q || p.toLowerCase().includes(q));

  if (proveedores.length && q !== proveedores[0].toLowerCase()) {
    sugg.innerHTML = proveedores.slice(0, 8).map(p =>
      `<div onclick="elegirProveedor(${JSON.stringify(p)},event)"
            style="padding:8px 12px;cursor:pointer;font-size:13px;border-bottom:1px solid var(--border)">
        ${esc(p)}
      </div>`).join('');
    sugg.style.display = 'block';
  } else {
    sugg.style.display = 'none';
  }
  buscarArticuloCompra();
}

function elegirProveedor(nombre, e) {
  e && e.stopPropagation();
  document.getElementById('compra-proveedor').value = nombre;
  document.getElementById('compra-prov-suggestions').style.display = 'none';
  buscarArticuloCompra();
}

function buscarArticuloCompra() {
  const q    = (document.getElementById('compra-art-search').value || '').toLowerCase().trim();
  const prov = (document.getElementById('compra-proveedor').value  || '').trim().toLowerCase();
  const todos = inventarioActivo();

  // Filtrar por texto si hay query
  let filtrados = q
    ? todos.filter(i => i.codigo.toLowerCase().includes(q) || i.nombre.toLowerCase().includes(q) || (i.codigoProveedor||'').toLowerCase().includes(q))
    : todos;

  // Ordenar: artículos del proveedor primero (sugerencias), luego el resto
  if (prov) {
    filtrados = [
      ...filtrados.filter(i => (i.proveedor||'').toLowerCase() === prov),
      ...filtrados.filter(i => (i.proveedor||'').toLowerCase() !== prov),
    ];
  }

  const res   = document.getElementById('compra-art-results');
  const noEnBD = q.length >= 2;
  const slice  = filtrados.slice(0, 60);
  const hayProvSep = prov && filtrados.some(i => (i.proveedor||'').toLowerCase() === prov);

  let html = '';
  window._compraArticuloPorIndice ||= [];
  if (!slice.length) {
    html = `<div style="padding:10px 12px;font-size:12px;color:var(--text-secondary)">Sin resultados.</div>`;
  } else {
    let inOtros = false;
    html = slice.map((i,index) => {
      const esProv = prov && (i.proveedor||'').toLowerCase() === prov;
      let sep = '';
      if (hayProvSep && !esProv && !inOtros) {
        inOtros = true;
        sep = `<div style="padding:4px 12px;font-size:10px;font-weight:500;color:var(--text-hint);background:var(--bg-secondary);text-transform:uppercase;letter-spacing:.05em">Otros artículos</div>`;
      }
      window._compraArticuloPorIndice[index]=i.codigo;
      return sep + `
      <div onclick="seleccionarArticuloCompra(window._compraArticuloPorIndice[${index}],event)"
           style="padding:8px 12px;cursor:pointer;font-size:13px;display:flex;align-items:center;gap:10px;border-bottom:1px solid var(--border)">
        <span style="font-family:var(--mono);font-size:11px;color:var(--text-secondary);width:90px;flex-shrink:0">${esc(i.codigo)}</span>
        <span style="flex:1">${esc(i.nombre)}${i.codigoProveedor?`<span style="display:block;font-size:11px;color:var(--text-hint)">Cód. proveedor: ${esc(i.codigoProveedor)}</span>`:''}</span>
        ${i.proveedor ? `<span class="prov-tag">${esc(i.proveedor)}</span>` : ''}
      </div>`;
    }).join('');
  }
  if (noEnBD) {
    html += `<div onclick="agregarNuevoArticuloCompra(event)" style="padding:10px 12px;cursor:pointer;font-size:12px;color:var(--orange);border-top:1px solid var(--border);display:flex;align-items:center;gap:6px"><i class="ti ti-plus"></i> ¿No encontrás el artículo? Crearlo nuevo</div>`;
  }
  res.innerHTML = html;
  res.style.display = 'block';
}

function seleccionarArticuloCompra(cod, e) {
  e && e.stopPropagation();
  const item = state.inventario[cod];
  if (!item) return;
  compraArtSeleccionado = cod;
  document.getElementById('compra-art-search').value = '';
  document.getElementById('compra-art-results').style.display = 'none';
  document.getElementById('compra-codigo-proveedor').value = item.codigoProveedor||codigoProveedorPredeterminado(item.codigo);
  document.getElementById('compra-codigo-proveedor-wrap').style.display = 'block';
  const chip = document.getElementById('compra-art-selected');
  chip.textContent = `✓ ${item.codigo} — ${item.nombre}${item.proveedor ? ' (' + item.proveedor + ')' : ''}`;
  chip.style.display = 'block';
  document.getElementById('compra-art-cant').focus();
}

async function actualizarCodigoProveedorCompra(valor) {
  if (!compraArtSeleccionado) return;
  await updateCodigoProveedor(compraArtSeleccionado, valor);
  const item = state.inventario[compraArtSeleccionado];
  if (item) document.getElementById('compra-codigo-proveedor').value=item.codigoProveedor||codigoProveedorPredeterminado(item.codigo);
}

function agregarItemCompra() {
  if (!compraArtSeleccionado) { alert('Seleccioná un artículo.'); return; }
  const item = state.inventario[compraArtSeleccionado];
  if (!item) { alert('Artículo no encontrado.'); return; }
  const cant = parseFloat(document.getElementById('compra-art-cant').value) || 0;
  const precio = parseFloat(document.getElementById('compra-art-precio').value) || 0;
  if (cant <= 0) { alert('La cantidad debe ser mayor a 0.'); return; }
  if (precio < 0) { alert('El precio no puede ser negativo.'); return; }
  if (!Number.isFinite(cant) || !Number.isFinite(precio)) { alert('Cantidad y precio deben ser números válidos.'); return; }

  // Check if provider mismatch
  const providerFact = document.getElementById('compra-proveedor').value;
  if (providerFact && item.proveedor && item.proveedor !== providerFact) {
    const cambiar = confirm(
      `El artículo "${item.nombre}" tiene asignado el proveedor "${item.proveedor}".
` +
      `¿Querés actualizar su proveedor a "${providerFact}"?`
    );
    if (cambiar) {
      state.inventario[compraArtSeleccionado].proveedor = providerFact;
    }
  } else if (providerFact && !item.proveedor) {
    const asignar = confirm(
      `El artículo "${item.nombre}" no tiene proveedor asignado.
` +
      `¿Querés asignarle "${providerFact}"?`
    );
    if (asignar) {
      state.inventario[compraArtSeleccionado].proveedor = providerFact;
    }
  }

  // Check if already in list, if so just add qty
  const existing = compraItems.find(x => x.codigo === compraArtSeleccionado);
  if (existing) {
    existing.cant += cant;
    existing.precio = precio || existing.precio;
    existing.codigoProveedor = item.codigoProveedor||codigoProveedorPredeterminado(item.codigo);
  } else {
    compraItems.push({
      codigo: item.codigo,
      nombre: item.nombre,
      proveedor: item.proveedor || '',
      codigoProveedor: item.codigoProveedor||codigoProveedorPredeterminado(item.codigo),
      cant,
      precio
    });
  }

  // Reset selector
  compraArtSeleccionado = null;
  document.getElementById('compra-art-selected').style.display = 'none';
  document.getElementById('compra-codigo-proveedor-wrap').style.display = 'none';
  document.getElementById('compra-art-search').value = '';
  document.getElementById('compra-art-cant').value = '1';
  document.getElementById('compra-art-precio').value = '0';
  renderCompraItemsTable();
}

function quitarItemCompra(idx) {
  compraItems.splice(idx, 1);
  renderCompraItemsTable();
}

function renderCompraItemsTable() {
  const container = document.getElementById('compra-items-container');
  const tbody = document.getElementById('compra-items-tbody');
  const totalEl = document.getElementById('compra-total');
  if (!compraItems.length) {
    container.style.display = 'none';
    return;
  }
  container.style.display = 'block';
  const total = compraItems.reduce((s, x) => s + x.cant * x.precio, 0);
  totalEl.textContent = '$' + total.toLocaleString('es-AR', {minimumFractionDigits:2, maximumFractionDigits:2});
  tbody.innerHTML = compraItems.map((x, i) => `
    <tr>
      <td style="font-family:var(--mono);font-size:12px">${esc(x.codigo)}<div style="font-size:10px;color:var(--text-hint);font-family:var(--font)">Cód. prov.: ${esc(x.codigoProveedor||'—')}</div></td>
      <td>${esc(x.nombre)}</td>
      <td>${x.proveedor ? `<span class="prov-tag">${esc(x.proveedor)}</span>` : '<span style="color:var(--text-hint);font-size:12px">—</span>'}</td>
      <td style="text-align:right">${x.cant}</td>
      <td style="text-align:right">$${x.precio.toLocaleString('es-AR',{minimumFractionDigits:2})}</td>
      <td style="text-align:right;font-weight:500">$${(x.cant*x.precio).toLocaleString('es-AR',{minimumFractionDigits:2})}</td>
      <td style="text-align:center">
        <button class="btn-icon btn-sm" style="color:var(--red-text);border:none;background:none" onclick="quitarItemCompra(${i})"><i class="ti ti-trash"></i></button>
      </td>
    </tr>`).join('');
}

async function agregarNuevoArticuloCompra(e) {
  e && e.stopPropagation();
  const nombre = document.getElementById('compra-art-search').value.trim();
  const provNombre = document.getElementById('compra-proveedor').value.trim();
  if (!nombre) return;

  const cod = prompt(
    `Nuevo artículo: "${nombre}"
Ingresá el código para este artículo:`,
    nombre.toUpperCase().replace(/\s+/g, '-').substring(0, 12)
  );
  if (!cod || !cod.trim()) return;
  const codFinal = cod.trim();

  if (state.inventario[codFinal]) {
    alert(`Ya existe un artículo con el código "${codFinal}". Elegilo de la lista.`);
    return;
  }

  const codigoProveedorIngresado = prompt(
    `Código de proveedor para "${nombre}":`,
    codigoProveedorPredeterminado(codFinal)
  );
  if (codigoProveedorIngresado === null) return;
  const codigoProveedor = codigoProveedorIngresado.trim()||codigoProveedorPredeterminado(codFinal);
  if (codigoProveedor.length > 120) {
    alert('El código de proveedor no puede superar 120 caracteres.');
    return;
  }

  const umbral = parseInt(prompt('Umbral mínimo de stock (cantidad de alerta):', '5')) || 5;

  // Create article
  state.inventario[codFinal] = {
    codigo: codFinal,
    articuloId: nuevoArticuloId(),
    nombre,
    codigoProveedor,
    proveedor: provNombre || '',
    stockInicial: 0,
    vendido: 0,
    umbral,
    sinMovimiento: false,
    altaRotacion: false
  };

  // Select it directly
  document.getElementById('compra-art-results').style.display = 'none';
  compraArtSeleccionado = codFinal;
  document.getElementById('compra-codigo-proveedor').value = codigoProveedor;
  document.getElementById('compra-codigo-proveedor-wrap').style.display = 'block';
  const chip = document.getElementById('compra-art-selected');
  chip.textContent = `✓ ${codFinal} — ${nombre} (NUEVO)`;
  chip.style.display = 'block';
  document.getElementById('compra-art-search').value = '';
  document.getElementById('compra-art-cant').focus();

  // Persistir el artículo nuevo en Firebase de inmediato
  if (await save() === false) {
    delete state.inventario[codFinal];
    compraArtSeleccionado = null;
    chip.style.display = 'none';
    saveLocal();
    renderBDTable();
    renderDashboard();
    alert(`No se pudo guardar el artículo "${nombre}". No se agregó a la compra.`);
    return;
  }

  alert(`Artículo "${nombre}" creado en la base de datos. Completá la cantidad y precio, y hacé clic en Agregar.`);
}

async function confirmarCompra() {
  if (!compraItems.length) { alert('Agregá al menos un artículo a la factura.'); return; }

  const proveedor = document.getElementById('compra-proveedor').value.trim();
  const nroFactura = document.getElementById('compra-nro-factura').value.trim();
  const fecha = document.getElementById('compra-fecha').value.trim() || new Date().toLocaleDateString('es-AR');
  const total = compraItems.reduce((s,x) => s + x.cant * x.precio, 0);

  const confirmMsg = `¿Confirmar factura de compra?\n` +
    `Proveedor: ${proveedor || 'No especificado'}\n` +
    `Artículos: ${compraItems.length}\n` +
    `Total: $${total.toLocaleString('es-AR',{minimumFractionDigits:2})}`;
  if (!confirm(confirmMsg)) return;

  showSyncStatus('Guardando compra…', 'loading');

  // Snapshot — wrapped so a Firebase error doesn't block the save
  try { await autoSnapshot('Antes de factura de compra' + (nroFactura ? ' ' + nroFactura : '')); } catch(e) {}

  // ── 1. Capturar todo ANTES de tocar nada ──
  const nItems = compraItems.length;
  const ts = Date.now();
  const compraId = 'comp_' + ts;
  const compra = {
    id: compraId,
    ts,
    fecha,
    proveedor: proveedor || 'Sin proveedor',
    nroFactura,
    items: JSON.parse(JSON.stringify(compraItems)),
    total
  };
  const snapshotInventario = JSON.parse(JSON.stringify(state.inventario || {}));
  const snapshotImportLog = JSON.parse(JSON.stringify(state.importLog || []));
  const snapshotCompras = JSON.parse(JSON.stringify(state.compras || []));

  // ── 2. Aplicar cambios al estado local (stock + historial) ──
  compraItems.forEach(x => {
    if (state.inventario[x.codigo]) {
      const _sA = state.inventario[x.codigo].stockInicial - state.inventario[x.codigo].vendido;
      state.inventario[x.codigo].stockInicial += x.cant;
      state.inventario[x.codigo].sinMovimiento = false;
      // Auto-actualizar proveedor si la compra especifica uno y el artículo no lo tiene
      if (proveedor && !state.inventario[x.codigo].proveedor) {
        state.inventario[x.codigo].proveedor = proveedor;
      }
      const _sP = state.inventario[x.codigo].stockInicial - state.inventario[x.codigo].vendido;
      registrarMovimiento({
        tipo: 'COMPRA',
        articulo: { codigo: x.codigo, nombre: x.nombre },
        cantidad: x.cant, delta: x.cant,
        stockAnterior: _sA, stockPosterior: _sP,
        observacion: `${proveedor||''}${nroFactura?' #'+nroFactura:''}`,
        tipoOrigen: 'COMPRA',
        referenciaOrigen: compra.id,
      });
    }
  });
  if (!Array.isArray(state.compras)) state.compras = [];
  state.compras.unshift(compra);

  // ── 3. Limpiar formulario y actualizar UI inmediatamente ──
  cancelarCompra();
  renderComprasHistorial();
  renderDashboard();

  // ── 4. Persistir primero el inventario y luego la factura
  showSyncStatus('Guardando…', 'loading');
  try {
    const baselineAntesDeGuardar = state._inventoryBaseline;
    const inventarioGuardado = await save();
    if (inventarioGuardado === false) {
      if (state._inventoryBaseline === baselineAntesDeGuardar) {
        state.inventario = snapshotInventario;
        state.importLog = snapshotImportLog;
        state.compras = snapshotCompras;
      }
      saveLocal();
      renderComprasHistorial();
      renderDashboard();
      showSyncStatus('Compra cancelada — inventario sin cambios', 'error');
      alert('No se pudo guardar el inventario. La compra fue cancelada y no quedó registrada.');
      return;
    }
    await fbCol('compras').doc(compraId).set(compra);
    showSyncStatus('Guardado ✓', 'ok');
  } catch(e) {
    state.inventario = snapshotInventario;
    state.importLog = snapshotImportLog;
    state.compras = snapshotCompras;
    try { await save(); } catch(saveError) {}
    saveLocal();
    renderComprasHistorial();
    renderDashboard();
    showSyncStatus('Error al guardar en Firebase', 'error');
    console.error('Firebase save error:', e);
    alert('La compra no se pudo registrar en Firebase. Los cambios locales de stock fueron revertidos: ' + e.message);
    return;
  }

  alert(`Compra confirmada. Se incrementó el stock de ${nItems} artículo(s).`);
}

function cancelarCompra() {
  compraItems = [];
  compraArtSeleccionado = null;
  document.getElementById('compra-art-search').value = '';
  document.getElementById('compra-art-selected').style.display = 'none';
  document.getElementById('compra-codigo-proveedor-wrap').style.display = 'none';
  document.getElementById('compra-nro-factura').value = '';
  document.getElementById('compra-art-cant').value = '1';
  document.getElementById('compra-art-precio').value = '0';
  document.getElementById('compra-proveedor').value = '';
  document.getElementById('compra-art-results').style.display = 'none';
  document.getElementById('compra-prov-suggestions').style.display = 'none';
  renderCompraItemsTable();
}

function renderComprasHistorial() {
  const el = document.getElementById('compras-historial-list');
  if (!el) return;
  if (!state.compras.length) {
    el.innerHTML = '<div class="empty"><i class="ti ti-shopping-cart-off"></i>Aún no se registraron compras</div>';
    return;
  }
  window._compraIdPorIndice=[];
  el.innerHTML= state.compras.map((c,index) => {
    window._compraIdPorIndice[index]=c.id;
    return `
    <div style="border:1px solid var(--border);border-radius:var(--radius);padding:1rem;margin-bottom:8px">
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px;flex-wrap:wrap">
        <span style="font-weight:500">${esc(c.proveedor)}</span>
        ${c.nroFactura ? `<span class="tag">${esc(c.nroFactura)}</span>` : ''}
        <span style="font-size:12px;color:var(--text-secondary)">${esc(c.fecha)}</span>
        <span style="margin-left:auto;font-weight:500;color:var(--blue)">$${c.total.toLocaleString('es-AR',{minimumFractionDigits:2})}</span>
        <button onclick="eliminarCompra(window._compraIdPorIndice[${index}])"
          style="padding:3px 8px;font-size:11px;color:var(--red-text);border-color:#6A1010;background:var(--red-bg)">
          <i class="ti ti-trash"></i> Eliminar
        </button>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:4px">
        ${c.items.map(x => `
          <span style="font-size:11px;background:var(--bg-secondary);border:1px solid var(--border);padding:3px 10px;border-radius:99px">
            ${esc(x.nombre)} <strong>×${x.cant}</strong>
          </span>`).join('')}
      </div>
    </div>`;
  }).join('');
}

// ─── ELIMINAR COMPRA ──────────────────────────────────────────────────────────
async function eliminarCompra(id) {
  // SOFT DELETE: la compra no se borra físicamente — se marca como eliminada
  // y se excluye de las vistas normales. Esto permite auditoría completa y
  // restauración si fue un error. El stock SÍ se revierte de inmediato.
  const compra = state.compras.find(c => c.id === id);
  if (!compra) return;

  const afectados = compra.items.filter(x => state.inventario[x.codigo]);
  const faltantes  = compra.items.filter(x => !state.inventario[x.codigo]);

  const resumen = compra.items.map(x =>
    `  • ${x.nombre} ×${x.cant}${!state.inventario[x.codigo] ? ' (ya no está en BD — se ignora)' : ''}`
  ).join('\n');

  const motivo = prompt(
    `¿Eliminar esta compra y revertir el stock?\n\n` +
    `${compra.proveedor}${compra.nroFactura ? ' — ' + compra.nroFactura : ''} (${compra.fecha})\n\n${resumen}\n\n` +
    `Ingresá el motivo de la eliminación (obligatorio):`
  );
  if (motivo === null) return;
  if (!motivo.trim()) { alert('El motivo es obligatorio.'); return; }

  showSyncStatus('Eliminando y revirtiendo stock…', 'loading');
  const inventarioAnterior = cloneInventory(state.inventario);
  let inventarioModificado = false;
  try {
    const inventarioNuevo = JSON.parse(JSON.stringify(state.inventario));
    afectados.forEach(x => {
      const item = inventarioNuevo[x.codigo];
      if (item) item.stockInicial = Math.max(item.vendido, item.stockInicial - x.cant);
    });

    const user = window._currentUser || { name: '—', email: '' };
    const eliminadoMeta = {
      eliminado: true,
      eliminadoEn: new Date().toISOString(),
      eliminadoPor: user.name,
      motivoEliminacion: motivo.trim(),
    };

    state.inventario = inventarioNuevo;
    inventarioModificado = true;
    if (await save() === false) throw new Error('No se pudo guardar el inventario.');
    await fbCol('compras').doc(id).update(eliminadoMeta);

    // En memoria: sacar de la lista activa (igual que antes, pero el dato
    // sigue existiendo en Firestore para auditoría/restauración)
    state.compras = state.compras.filter(c => c.id !== id);
    saveLocal();

    registrarMovimiento({
      tipo: 'AJUSTE_EGRESO', accion: 'eliminacion',
      articulo: { codigo: '—', nombre: `Compra eliminada (${afectados.length} art.)` },
      cantidad: afectados.reduce((s,x)=>s+x.cant,0), delta: 0,
      observacion: `Eliminación de compra ${compra.proveedor} — motivo: ${motivo.trim()}`,
      tipoOrigen: 'COMPRA', referenciaOrigen: id,
    });

    renderComprasHistorial();
    renderDashboard();
    showSyncStatus('Compra eliminada — stock revertido ✓', 'ok');

    const msg = faltantes.length
      ? `Compra eliminada (soft delete). Stock revertido en ${afectados.length} artículo(s).\n\n${faltantes.length} artículo(s) ya no existían y se ignoraron.`
      : `Compra eliminada (soft delete). Stock revertido en ${afectados.length} artículo(s).`;
    alert(msg);
  } catch(e) {
    if (inventarioModificado) {
      state.inventario = inventarioAnterior;
      try {
        if (await save() === false) throw new Error('La reversión del inventario no se pudo guardar.');
      } catch(rollbackError) {
        console.error('[eliminarCompra] Falló la reversión del inventario:', rollbackError);
        e.message += ` La reversión automática también falló: ${rollbackError.message}`;
      }
    } else {
      state.inventario = inventarioAnterior;
    }
    saveLocal();
    showSyncStatus('Error al eliminar', 'error');
    console.error('eliminarCompra:', e);
    alert('Error al eliminar la compra: ' + e.message);
  }
}

// ─── AJUSTES DE MERCADERÍA ────────────────────────────────────────────────────

async function loadAjustes() {
  const filtrarActivos = d => !d.eliminado; // ocultar soft-deleted de la vista normal
  try {
    const docs = await fbCol('ajustes').orderBy('ts', 'desc').limit(200).get();
    state.ajustes = [];
    docs.forEach(d => { const data = d.data(); if (filtrarActivos(data)) state.ajustes.push({ id: d.id, ...data }); });
  } catch(e) {
    try {
      const docs = await fbCol('ajustes').limit(200).get();
      state.ajustes = [];
      docs.forEach(d => { const data = d.data(); if (filtrarActivos(data)) state.ajustes.push({ id: d.id, ...data }); });
      state.ajustes.sort((a,b) => (b.ts?.seconds||0) - (a.ts?.seconds||0));
    } catch(e2) {
      state.ajustes = [];
      console.warn('loadAjustes fallback failed:', e2.message);
    }
  }
}

let ajusteArtSeleccionado = null;

// Estado global del modo de ajuste
let modoAjuste = 'conteo'; // 'conteo' | 'ingreso' | 'egreso'

function setModoAjuste(modo) {
  modoAjuste = modo;
  ['conteo','ingreso','egreso'].forEach(m => {
    document.getElementById('ajuste-modo-'+m)?.classList.toggle('active', m === modo);
  });
  const descs = {
    conteo:  '📋 <strong>Conteo físico:</strong> ingresá el stock real contado. El disponible se actualiza al valor exacto ingresado.',
    ingreso: '📥 <strong>Ingreso de stock:</strong> ingresá la cantidad a sumar al stock disponible actual.',
    egreso:  '📤 <strong>Egreso de stock:</strong> ingresá la cantidad a restar del stock disponible actual.',
  };
  const labels = {
    conteo:  'Cantidad contada (stock real)',
    ingreso: 'Cantidad a ingresar (sumar al stock)',
    egreso:  'Cantidad a egresar (restar del stock)',
  };
  document.getElementById('ajuste-modo-desc').innerHTML = descs[modo] || '';
  document.getElementById('ajuste-cantidad-label').textContent = labels[modo] || 'Cantidad';
  // Recalcular diferencia si hay artículo seleccionado
  actualizarDiferencia();
}

function initAjustesView() {
  cancelarAjuste();
  setModoAjuste('conteo');
  renderAjustesHistorial();
  if (!window._ajustesClickBound) {
    window._ajustesClickBound = true;
    document.addEventListener('click', e => {
      if (!e.target.closest('#ajuste-art-search') && !e.target.closest('#ajuste-art-results'))
        document.getElementById('ajuste-art-results').style.display = 'none';
    });
  }
}

function buscarArticuloAjuste() {
  const q = (document.getElementById('ajuste-art-search').value || '').toLowerCase().trim();
  const items = inventarioActivo()
    .filter(i => !q || i.codigo.toLowerCase().includes(q) || i.nombre.toLowerCase().includes(q))
    .slice(0, 50);
  const res = document.getElementById('ajuste-art-results');
  window._ajusteArticuloPorIndice=[];
  res.innerHTML = items.length
    ? items.map((i,index) => {
        const disp = i.stockInicial - i.vendido;
        window._ajusteArticuloPorIndice[index]=i.codigo;
        return `<div onclick="seleccionarArticuloAjuste(window._ajusteArticuloPorIndice[${index}],event)"
          style="padding:9px 12px;cursor:pointer;display:flex;align-items:center;gap:10px;border-bottom:1px solid var(--border);font-size:13px">
          <span style="font-family:var(--mono);font-size:11px;color:var(--text-secondary);width:90px;flex-shrink:0">${esc(i.codigo)}</span>
          <span style="flex:1">${esc(i.nombre)}</span>
          <span style="font-size:12px;color:var(--text-secondary)">Disp: <strong>${disp}</strong></span>
        </div>`;
      }).join('')
    : '<div style="padding:10px 12px;font-size:12px;color:var(--text-secondary)">Sin resultados</div>';
  res.style.display = 'block';
}

function seleccionarArticuloAjuste(cod, e) {
  e && e.stopPropagation();
  const item = state.inventario[cod]; if (!item) return;
  ajusteArtSeleccionado = cod;
  document.getElementById('ajuste-art-results').style.display = 'none';
  document.getElementById('ajuste-art-search').value = '';

  // Mostrar chip con info del artículo
  const disp = item.stockInicial - item.vendido;
  const chip = document.getElementById('ajuste-art-chip');
  document.getElementById('ajuste-art-chip-nombre').textContent = `${item.codigo} — ${item.nombre}`;
  document.getElementById('ajuste-art-chip-info').textContent =
    `Disponible actual: ${disp} u. | Stock inicial: ${item.stockInicial} | Vendido: ${item.vendido}${item.proveedor ? ' | Proveedor: ' + item.proveedor : ''}`;
  chip.style.display = 'block';

  // Prefill según modo
  const cantInput = document.getElementById('ajuste-cantidad');
  cantInput.value = (modoAjuste === 'conteo') ? disp : '';
  cantInput.focus();
  if (modoAjuste === 'conteo') cantInput.select();
  actualizarDiferencia();
}

function actualizarDiferencia() {
  const el = document.getElementById('ajuste-diferencia');
  if (!ajusteArtSeleccionado || !el) return;
  const item = state.inventario[ajusteArtSeleccionado];
  const cantVal = document.getElementById('ajuste-cantidad').value;
  if (!item || cantVal === '') { el.textContent = ''; return; }
  const cant  = parseInt(cantVal);
  const actual = item.stockInicial - item.vendido;
  let nuevo, diff;
  if (modoAjuste === 'conteo') {
    nuevo = cant; diff = nuevo - actual;
  } else if (modoAjuste === 'ingreso') {
    nuevo = actual + cant; diff = cant;
  } else { // egreso
    nuevo = actual - cant; diff = -cant;
  }
  const col = diff === 0 ? 'var(--text-hint)' : diff > 0 ? 'var(--green-text)' : 'var(--red-text)';
  const icon = diff > 0 ? '↑' : diff < 0 ? '↓' : '=';
  el.innerHTML = `<span style="color:${col}">${icon} ${diff > 0 ? '+' : ''}${diff} u. &nbsp;·&nbsp; Stock actual: ${actual} → <strong>${nuevo}</strong></span>`;
}

async function confirmarAjuste() {
  if (!ajusteArtSeleccionado) { alert('Seleccioná un artículo.'); return; }
  const item = state.inventario[ajusteArtSeleccionado];
  if (!item) { alert('Artículo no encontrado.'); return; }

  const cantVal = document.getElementById('ajuste-cantidad').value;
  if (cantVal === '' || isNaN(parseInt(cantVal)) || parseInt(cantVal) < 0) {
    alert('Ingresá una cantidad válida (número ≥ 0).'); return;
  }
  const nota = document.getElementById('ajuste-nota').value.trim();
  if (!nota) { alert('La observación es obligatoria.'); document.getElementById('ajuste-nota').focus(); return; }

  const cant   = parseInt(cantVal);
  const actual = item.stockInicial - item.vendido;
  let nuevo, diff, tipoKardex, modoLabel;

  if (modoAjuste === 'conteo') {
    nuevo = cant; diff = nuevo - actual;
    tipoKardex = diff === 0 ? 'AJUSTE_CONTEO' : diff > 0 ? 'AJUSTE_INGRESO' : 'AJUSTE_EGRESO';
    modoLabel = 'Conteo físico';
  } else if (modoAjuste === 'ingreso') {
    diff = cant; nuevo = actual + diff;
    tipoKardex = 'AJUSTE_INGRESO'; modoLabel = 'Ingreso de stock';
  } else {
    diff = -cant; nuevo = actual + diff;
    tipoKardex = 'AJUSTE_EGRESO'; modoLabel = 'Egreso de stock';
    if (nuevo < 0) { alert(`No hay suficiente stock. Disponible actual: ${actual} u.`); return; }
  }

  const user = window._currentUser || { name: 'Desconocido', email: '' };
  if (!confirm(
    `¿Confirmar ${modoLabel} de "${item.nombre}"?\n\n` +
    `Stock actual: ${actual} u.\nStock resultante: ${nuevo} u.\nDiferencia: ${diff>0?'+':''}${diff} u.\n` +
    `Modo: ${modoLabel}\nControlado por: ${user.name}`
  )) return;

  showSyncStatus('Guardando ajuste…', 'loading');

  const ts = Date.now();
  const ajuste = {
    id: 'ajuste_' + ts, ts,
    modo: modoAjuste,
    fecha: new Date().toLocaleString('es-AR'),
    usuario: user.name, email: user.email,
    articulo: { codigo: item.codigo, nombre: item.nombre, proveedor: item.proveedor || '' },
    stockAnterior: actual, stockNuevo: nuevo, diferencia: diff,
    cantidadAjuste: cant,
    vendidoAlMomento: item.vendido,
    nota
  };
  const snapshotInventario = JSON.parse(JSON.stringify(state.inventario || {}));
  const snapshotAjustes = JSON.parse(JSON.stringify(state.ajustes || []));

  // Aplicar al inventario
  state.inventario[ajusteArtSeleccionado].stockInicial = item.vendido + nuevo;
  state.ajustes.unshift(ajuste);

  registrarMovimiento({
    tipo: tipoKardex,
    articulo: { codigo: item.codigo, nombre: item.nombre },
    cantidad: Math.abs(diff),
    delta: diff,
    stockAnterior: actual, stockPosterior: nuevo,
    observacion: `[${modoLabel}] ${nota}`,
    tipoOrigen: 'AJUSTE', referenciaOrigen: ajuste.id,
  });

  try {
    const inventarioGuardado = await save();
    if (inventarioGuardado === false) throw new Error('No se pudo guardar el inventario.');
    await fbCol('ajustes').doc(ajuste.id).set({
      ...ajuste, ts: firebase.firestore.FieldValue.serverTimestamp()
    });
    showSyncStatus('Ajuste guardado ✓', 'ok');
  } catch(e) {
    state.inventario = snapshotInventario;
    state.ajustes = snapshotAjustes;
    let rollbackMessage = '';
    try {
      if (await save() === false) throw new Error('No se pudo persistir la reversión.');
    } catch(saveError) {
      rollbackMessage = ` La reversión automática falló: ${saveError.message}`;
      console.error('[confirmarAjuste] Falló la reversión:', saveError);
    }
    saveLocal();
    renderAjustesHistorial();
    renderDashboard();
    showSyncStatus('⚠ Error Firebase', 'error');
    console.error('confirmarAjuste:', e);
    cancelarAjuste();
    alert(`El ajuste no se guardó en Firestore: ${e.message}.${rollbackMessage}`);
    return;
  }

  cancelarAjuste();
  renderAjustesHistorial();
  renderDashboard();
  alert(`Ajuste registrado. Stock de "${item.nombre}": ${actual} → ${nuevo} u.`);
}

function cancelarAjuste() {
  ajusteArtSeleccionado = null;
  document.getElementById('ajuste-art-search').value = '';
  document.getElementById('ajuste-art-chip').style.display = 'none';
  document.getElementById('ajuste-cantidad').value = '';
  document.getElementById('ajuste-nota').value = '';
  document.getElementById('ajuste-diferencia').textContent = '';
  const res = document.getElementById('ajuste-art-results');
  if (res) res.style.display = 'none';
}

function renderAjustesHistorial() {
  const el = document.getElementById('ajustes-historial-list'); if (!el) return;
  const filtro = (document.getElementById('ajuste-filtro')?.value || '').toLowerCase().trim();

  let ajustes = state.ajustes || [];
  if (filtro) {
    ajustes = ajustes.filter(a =>
      a.articulo?.nombre?.toLowerCase().includes(filtro) ||
      a.articulo?.codigo?.toLowerCase().includes(filtro) ||
      a.usuario?.toLowerCase().includes(filtro) ||
      a.nota?.toLowerCase().includes(filtro)
    );
  }

  if (!ajustes.length) {
    el.innerHTML = filtro
      ? '<div class="empty"><i class="ti ti-search"></i>Sin ajustes que coincidan</div>'
      : '<div class="empty"><i class="ti ti-scale"></i>No se registraron ajustes aún</div>';
    return;
  }

  window._ajusteIdPorIndice=[];
  el.innerHTML = ajustes.map((a,index) => {
    window._ajusteIdPorIndice[index]=a.id;
    const diffColor = a.diferencia > 0 ? 'var(--green-text)' : a.diferencia < 0 ? 'var(--red-text)' : 'var(--text-secondary)';
    const diffIcon  = a.diferencia > 0 ? '↑' : a.diferencia < 0 ? '↓' : '=';
    const diffStr   = a.diferencia > 0 ? `+${a.diferencia}` : String(a.diferencia);
    const modoLabel = {conteo:'Conteo',ingreso:'Ingreso',egreso:'Egreso'}[a.modo] || 'Ajuste';
    return `
    <div style="border:1px solid var(--border);border-radius:var(--radius);padding:1rem;margin-bottom:8px">
      <div style="display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-bottom:8px">
        <div style="flex:1;min-width:180px">
          <div style="font-weight:500;font-size:13px">${esc(a.articulo?.nombre||'—')}</div>
          <div style="font-size:11px;font-family:var(--mono);color:var(--text-secondary);margin-top:1px">${esc(a.articulo?.codigo||'')}${a.articulo?.proveedor ? ' · '+esc(a.articulo.proveedor) : ''}</div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span style="font-size:11px;padding:2px 8px;border-radius:99px;background:var(--bg-secondary);color:var(--text-secondary)">${modoLabel}</span>
          <span style="font-size:13px;font-weight:500;color:${diffColor}">${diffIcon} ${diffStr} u.</span>
          <span style="font-size:12px;color:var(--text-secondary)">${a.stockAnterior} → <strong>${a.stockNuevo}</strong></span>
          <button class="btn-icon btn-sm" title="Editar ajuste" onclick="abrirEditAjuste(window._ajusteIdPorIndice[${index}])"><i class="ti ti-edit"></i></button>
          <button class="btn-icon btn-sm" title="Eliminar ajuste" style="color:var(--red-text);border:none;background:none" onclick="eliminarAjuste(window._ajusteIdPorIndice[${index}])"><i class="ti ti-trash"></i></button>
        </div>
      </div>
      <div style="display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:var(--text-secondary)">
        <span><i class="ti ti-user" style="font-size:11px"></i> ${esc(a.usuario||'—')}</span>
        <span><i class="ti ti-clock" style="font-size:11px"></i> ${esc(a.fecha||'—')}</span>
        ${a.nota ? `<span><i class="ti ti-notes" style="font-size:11px"></i> ${esc(a.nota)}</span>` : ''}
      </div>
    </div>`;
  }).join('');
}

// ─── RESET COMPLETO ──────────────────────────────────────────────────────────
async function resetCompleto() {
  // Doble confirmación — primera genérica
  if (!confirm(
    '⚠ ATENCIÓN\n\n' +
    'Estás a punto de borrar TODO el contenido de la base de datos:\n\n' +
    '  • Todos los artículos del inventario\n' +
    '  • Todas las ventas importadas\n' +
    '  • Todas las facturas de compra\n' +
    '  • Todos los ajustes de mercadería\n' +
    '  • Todas las fichas y movimientos de muebles\n' +
    '  • Todo el historial de importaciones\n' +
    '  • Todas las versiones guardadas\n\n' +
    'Las imágenes de muebles en Storage no se borrarán automáticamente.\n\n' +
    'Esta acción NO se puede deshacer.\n¿Querés continuar?'
  )) return;

  // Segunda confirmación — requiere escribir la palabra clave
  const confirmWord = prompt(
    'Para confirmar el borrado total, escribí exactamente:\n\nBORRAR TODO',
    ''
  );
  if (confirmWord !== 'BORRAR TODO') {
    alert('Operación cancelada. El texto no coincide.');
    return;
  }

  showSyncStatus('Borrando todo…', 'loading');

  try {
    // ── Borrar colecciones en Firestore ──────────────────────────────────
    const colecciones = ['ventas', 'compras', 'ajustes', 'snapshots', 'kardex', 'muebles', 'mueblesMovimientos'];

    // Borrar documentos de cada colección
    for (const col of colecciones) {
      const docs = await fbCol(col).get();
      if (col === 'snapshots') {
        for (const doc of docs.docs) await deleteSnapshotDocument(doc.id);
        continue;
      }
      if (!docs.empty) {
        // Borrar en batches de 450
        const ids = docs.docs.map(d => d.id);
        for (let i = 0; i < ids.length; i += 450) {
          const batch = fbDb.batch();
          ids.slice(i, i + 450).forEach(id =>
            batch.delete(fbCol(col).doc(id))
          );
          await batch.commit();
        }
      }
    }

    // ── Limpiar estado local ──────────────────────────────────────────────
    state.inventario  = {};
    state.importLog   = [];
    if (await save() === false) throw new Error('No se pudo vaciar el inventario.');
    state.ventas      = [];
    state.snapshots   = [];
    state.compras     = [];
    state.ajustes     = [];
    state.kardex      = [];
    state.muebles     = [];
    state.muebleMovimientos = [];
    state.muebleUltimosMovimientos = {};
    state._muebleUltimosMovimientosLoading = false;
    state.muebleHistorialActivoId = null;
    state._mueblesLoadStatus = 'synced';
    state.ventasAll   = [];
    state.ventasAll   = [];

    // ── Limpiar localStorage ──────────────────────────────────────────────
    try { localStorage.removeItem('todopuros_v2'); } catch(e) {}
    try { localStorage.removeItem('todopuros_v3'); } catch(e) {}

    showSyncStatus('Reset completo ✓', 'ok');

    // Refrescar toda la UI
    renderDashboard();
    renderSnapshots();
    cerrarHistorialMueble();
    renderMuebles();

    alert('✓ Reset completado.\n\nEl inventario quedó vacío; sus documentos se conservaron como soft delete. La aplicación está lista para empezar de cero.');
  } catch(e) {
    showSyncStatus('Error durante el reset', 'error');
    console.error('resetCompleto:', e);
    alert('Error durante el reset: ' + e.message + '\n\nAlgunos datos pueden no haberse borrado. Revisá la consola.');
  }
}

// ═══════════════════════════════════════════════════════════════════════
// KARDEX — HISTORIAL DE MOVIMIENTOS
// ═══════════════════════════════════════════════════════════════════════

const KARDEX_PAGE_SIZE = 50;
let kardexPage = 0;

/**
 * Crea un movimiento de kardex y lo persiste en Firestore.
 * Se llama desde: confirmImport, confirmarCompra, confirmarAjuste,
 *                 eliminarCompra, guardarEditVenta, eliminarVenta
 *
 * @param {object} opts
 *   tipo             — VENTA | NCV | NDV | COMPRA | AJUSTE_INGRESO | AJUSTE_EGRESO | AJUSTE_CONTEO
 *   articulo         — { codigo, nombre }
 *   cantidad         — valor absoluto
 *   delta            — positivo = suma stock, negativo = resta
 *   stockAnterior    — disponible antes
 *   stockPosterior   — disponible después
 *   observacion      — string libre (opcional)
 *   accion           — 'creacion' | 'edicion' | 'eliminacion' (auditoría)
 *   origen           — 'importacion' | 'manual' | 'compra' | 'ajuste' (opcional)
 *   tipoOrigen       — 'VENTA' | 'COMPRA' | 'AJUSTE' | 'IMPORTACION' (trazabilidad)
 *   referenciaOrigen — ID del documento origen (batchId, compraId, ajusteId, etc.)
 */
function registrarMovimiento(opts) {
  const user = window._currentUser || { name: 'Sistema', email: '' };
  const now  = new Date();
  const mov  = {
    id:               'km_' + Date.now() + '_' + Math.random().toString(36).slice(2,6),
    ts:               now.getTime(),
    fecha:            now.toLocaleDateString('es-AR'),
    hora:             now.toLocaleTimeString('es-AR', { hour:'2-digit', minute:'2-digit' }),
    fechaHora:        now.toLocaleString('es-AR'),
    tipo:             opts.tipo || 'VENTA',
    articulo:         opts.articulo || {},
    cantidad:         opts.cantidad ?? 0,
    delta:            opts.delta   ?? 0,
    stockAnterior:    opts.stockAnterior  ?? null,
    stockPosterior:   opts.stockPosterior ?? null,
    usuario:          user.name,
    email:            user.email,
    observacion:      opts.observacion || '',
    accion:           opts.accion || 'creacion',
    origen:           opts.origen || 'manual',
    // Trazabilidad hacia el documento origen
    tipoOrigen:       opts.tipoOrigen       || null,
    referenciaOrigen: opts.referenciaOrigen || null,
  };
  state.kardex.unshift(mov);

  // Persistir en Firestore sin bloquear
  fbCol('kardex').doc(mov.id).set({
    ...mov,
    _ts: firebase.firestore.FieldValue.serverTimestamp()
  }).catch(e => {
    // Error visible — causa más común: colección 'kardex' no está en las reglas de Firestore
    console.error('[kardex] save error:', e.code, e.message);
    if (e.code === 'permission-denied') {
      showSyncStatus('⚠ Kardex: permiso denegado en Firestore — revisar reglas', 'error');
    }
  });

  return mov;
}

const KARDEX_BATCH = 500; // tamaño de página al consultar Firestore
let kardexLoadingMore = false;

// Carga la PRIMERA página — comportamiento visible idéntico al actual.
async function loadKardex() {
  state._kardexCoverage = 'unverified';
  try {
    const docs = await fbCol('kardex').orderBy('ts', 'desc').limit(KARDEX_BATCH).get();
    state.kardex = [];
    docs.forEach(d => state.kardex.push({ id: d.id, ...d.data() }));
    // Cursor para "cargar más" — preparado para crecer a cientos de miles de
    // movimientos sin tener que traer todo de una vez ni cambiar la UI actual.
    state._kardexCursor  = docs.docs.length ? docs.docs[docs.docs.length - 1] : null;
    state._kardexHasMore = docs.docs.length === KARDEX_BATCH;
    state._kardexUsesOrderBy = true;
    state._kardexCoverage = state._kardexHasMore ? 'incomplete' : 'complete';
  } catch(e) {
    // índice no creado aún — fallback sin orden (sin paginación cursor, ya que
    // sin orderBy no hay un cursor estable)
    try {
      const docs = await fbCol('kardex').limit(KARDEX_BATCH).get();
      state.kardex = [];
      docs.forEach(d => state.kardex.push({ id: d.id, ...d.data() }));
      state.kardex.sort((a,b) => (b.ts||0) - (a.ts||0));
      state._kardexCursor = null;
      state._kardexHasMore = false;
      state._kardexUsesOrderBy = false;
      state._kardexCoverage = docs.docs.length === KARDEX_BATCH ? 'incomplete' : 'complete';
    } catch(e2) {
      state.kardex = [];
      state._kardexHasMore = false;
      state._kardexCoverage = 'unverified';
      console.warn('[kardex] load failed:', e2.message);
    }
  }
}

/**
 * Carga la SIGUIENTE página de movimientos a partir del cursor guardado.
 * No reemplaza state.kardex — lo extiende. Se invoca desde el botón
 * "Cargar más movimientos" en la vista Kardex (no cambia el comportamiento
 * inicial: por defecto solo se ve la primera página, igual que antes).
 */
async function loadKardexMore() {
  if (kardexLoadingMore || !state._kardexHasMore || !state._kardexCursor || !state._kardexUsesOrderBy) return false;
  kardexLoadingMore = true;
  showSyncStatus('Cargando más movimientos…', 'loading');
  try {
    const docs = await fbCol('kardex')
      .orderBy('ts', 'desc')
      .startAfter(state._kardexCursor)
      .limit(KARDEX_BATCH)
      .get();
    docs.forEach(d => state.kardex.push({ id: d.id, ...d.data() }));
    state._kardexCursor  = docs.docs.length ? docs.docs[docs.docs.length - 1] : state._kardexCursor;
    state._kardexHasMore = docs.docs.length === KARDEX_BATCH;
    state._kardexCoverage = state._kardexHasMore ? 'incomplete' : 'complete';
    showSyncStatus('Sincronizado ✓', 'ok');
    return docs.docs.length > 0;
  } catch(e) {
    showSyncStatus('⚠ Error al cargar más movimientos', 'error');
    console.error('[loadKardexMore]', e);
    return false;
  } finally {
    kardexLoadingMore = false;
    if (typeof renderKardex === 'function') renderKardex();
  }
}

// Al filtrar por artículo, busca también en las páginas todavía no descargadas.
// Esto evita obligar al usuario a pulsar "Cargar más" repetidamente para encontrar
// movimientos históricos de un artículo.
async function filtrarKardex() {
  renderKardex();

  const filtro = (document.getElementById('kardex-filtro-art')?.value || '').toLowerCase().trim();
  if (!filtro || kardexLoadingMore || !state._kardexUsesOrderBy) return;

  // Un artículo puede tener movimientos tanto recientes como históricos.
  // Por eso no alcanza con detenerse en la primera coincidencia: se cargan
  // todas las páginas para que el resultado filtrado sea completo.
  while (state._kardexHasMore && !kardexLoadingMore) {
    const cargado = await loadKardexMore();
    if (!cargado) break;
  }
  renderKardex();
}

function limpiarFiltrosKardex() {
  ['kardex-filtro-art','kardex-desde','kardex-hasta'].forEach(id => {
    document.getElementById(id).value = '';
  });
  document.getElementById('kardex-tipo').value = '';
  kardexPage = 0;
  renderKardex();
}

function renderKardex() {
  kardexPage = 0;
  _renderKardexPage();
}

function _renderKardexPage() {
  const tbody   = document.getElementById('kardex-tbody');
  const resumen = document.getElementById('kardex-resumen');
  const pag     = document.getElementById('kardex-paginacion');
  if (!tbody) return;

  const loadMoreBtn = document.getElementById('kardex-load-more-btn');
  if (loadMoreBtn) loadMoreBtn.style.display = state._kardexHasMore ? 'inline-flex' : 'none';

  const filtroArt  = (document.getElementById('kardex-filtro-art')?.value  || '').toLowerCase().trim();
  const filtroTipo = (document.getElementById('kardex-tipo')?.value         || '');
  const desdeStr   =  document.getElementById('kardex-desde')?.value?.trim() || '';
  const hastaStr   =  document.getElementById('kardex-hasta')?.value?.trim() || '';

  const parseDate = s => {
    const [d,m,y] = s.split('/');
    return d && m && y ? new Date(+y,+m-1,+d) : null;
  };
  const desde = parseDate(desdeStr);
  const hasta = parseDate(hastaStr);
  if (hasta) hasta.setHours(23,59,59);

  let rows = state.kardex || [];
  if (filtroArt) rows = rows.filter(r =>
    (r.articulo?.nombre||'').toLowerCase().includes(filtroArt) ||
    (r.articulo?.codigo||'').toLowerCase().includes(filtroArt)
  );
  if (filtroTipo) rows = rows.filter(r => r.tipo === filtroTipo);
  if (desde) rows = rows.filter(r => new Date(r.ts) >= desde);
  if (hasta) rows = rows.filter(r => new Date(r.ts) <= hasta);

  resumen.textContent = `${rows.length} movimiento(s) encontrado(s)`;

  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="8"><div class="empty"><i class="ti ti-list-details"></i>Sin movimientos en este filtro</div></td></tr>';
    pag.innerHTML = '';
    return;
  }

  const totalPages = Math.ceil(rows.length / KARDEX_PAGE_SIZE);
  if (kardexPage >= totalPages) kardexPage = totalPages - 1;

  const slice = rows.slice(kardexPage * KARDEX_PAGE_SIZE, (kardexPage+1) * KARDEX_PAGE_SIZE);

  const tipoColors = {
    VENTA:'var(--red-text)', NCV:'var(--green-text)', NDV:'var(--green-text)',
    COMPRA:'var(--teal-text)', AJUSTE_INGRESO:'var(--amber-text)',
    AJUSTE_EGRESO:'var(--amber-text)', AJUSTE_CONTEO:'var(--purple-text)'
  };

  tbody.innerHTML = slice.map(r => {
    const col    = tipoColors[r.tipo] || 'var(--text)';
    const deltaStr = (r.delta>0?'+':'')+r.delta;
    return `<tr>
      <td style="font-family:var(--mono);font-size:11px;white-space:nowrap">${esc(r.fecha||'')} ${esc(r.hora||'')}</td>
      <td><span style="font-size:11px;font-weight:500;color:${col}">${esc(r.tipo)}</span></td>
      <td>
        <div style="font-size:12px">${esc(r.articulo?.nombre||'—')}</div>
        <div style="font-size:10px;font-family:var(--mono);color:var(--text-secondary)">${esc(r.articulo?.codigo||'')}</div>
      </td>
      <td style="text-align:right;font-weight:500">${r.cantidad??''}</td>
      <td style="text-align:right;color:var(--text-secondary)">${r.stockAnterior??'—'}</td>
      <td style="text-align:right;font-weight:500">${r.stockPosterior??'—'}</td>
      <td style="font-size:11px;color:var(--text-secondary);white-space:nowrap">${esc(r.usuario||'—')}</td>
      <td style="font-size:11px;color:var(--text-secondary);max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(r.observacion||'')}">${esc(r.observacion||'')}</td>
    </tr>`;
  }).join('');

  // Paginación
  pag.innerHTML = totalPages <= 1 ? '' : `
    <button onclick="kardexPage=Math.max(0,kardexPage-1);_renderKardexPage()" ${kardexPage===0?'disabled':''} style="padding:4px 10px;font-size:12px">‹ Ant.</button>
    <span style="font-size:12px;color:var(--text-secondary)">Pág ${kardexPage+1} / ${totalPages}</span>
    <button onclick="kardexPage=Math.min(${totalPages-1},kardexPage+1);_renderKardexPage()" ${kardexPage===totalPages-1?'disabled':''} style="padding:4px 10px;font-size:12px">Sig. ›</button>
  `;
}

function exportKardex() {
  const rows = state.kardex || [];
  if (!rows.length) { alert('No hay movimientos para exportar.'); return; }
  const data = rows.map(r => ({
    'Fecha':          r.fecha||'',
    'Hora':           r.hora||'',
    'Tipo':           r.tipo||'',
    'Código':         r.articulo?.codigo||'',
    'Artículo':       r.articulo?.nombre||'',
    'Cantidad':       r.cantidad,
    'Delta':          r.delta,
    'Stock anterior': r.stockAnterior,
    'Stock posterior':r.stockPosterior,
    'Usuario':        r.usuario||'',
    'Observación':    r.observacion||'',
  }));
  const ws = XLSX.utils.json_to_sheet(data);
  ws['!cols'] = [{wch:12},{wch:8},{wch:16},{wch:14},{wch:40},{wch:10},{wch:8},{wch:14},{wch:14},{wch:20},{wch:30}];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Kardex');
  const fecha = new Date().toLocaleDateString('es-AR').replace(/\//g,'-');
  XLSX.writeFile(wb, `kardex-${fecha}.xlsx`);
}

// ═══════════════════════════════════════════════════════════════════════
// EDITAR / ELIMINAR VENTAS INDIVIDUALES
// ═══════════════════════════════════════════════════════════════════════

// ── loadAllVentas: recarga desde Firestore sin reset intermediario ──────────────
// Construye el array nuevo y lo asigna de una vez para evitar estado vacío transitorio.
// loadAllVentas — alias de la fuente única de verdad
async function loadAllVentas() {
  await loadTodasLasVentas();
}

// ── Helpers de persistencia en Firestore para edición/eliminación de ventas ──
async function _actualizarRowEnBatch(batchId, rowIndex, updatedRow) {
  const ref  = fbCol('ventas').doc(batchId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error(`Batch ${batchId} no encontrado en Firestore`);
  const rows = [...(snap.data().rows || [])];
  if (rowIndex < 0 || rowIndex >= rows.length) throw new Error(`Índice ${rowIndex} fuera de rango en batch ${batchId}`);
  // Limpiar campos internos de tracking antes de guardar
  const { _batchId, _rowIndex, ...cleanRow } = updatedRow;
  rows[rowIndex] = cleanRow;
  await ref.update({ rows });
}

async function _eliminarRowDeBatch(batchId, rowIndex) {
  const ref  = fbCol('ventas').doc(batchId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error(`Batch ${batchId} no encontrado en Firestore`);
  const rows = [...(snap.data().rows || [])];
  if (rowIndex < 0 || rowIndex >= rows.length) throw new Error(`Índice ${rowIndex} fuera de rango`);
  rows.splice(rowIndex, 1);
  await ref.update({ rows });
}

function renderVentasIndividuales() {
  const el = document.getElementById('ventas-individuales-list');
  if (!el) return;

  // Usar ventasAll (carga completa) para el historial
  // Si aún no cargó, mostrar mensaje apropiado
  const fuente = state.ventasAll.length > 0 ? state.ventasAll : state.ventas;
  if (!fuente.length) {
    el.innerHTML = state.ventasAll.length === 0 && state.ventas.length === 0
      ? '<div class="empty"><i class="ti ti-loader-2"></i>Cargando ventas…</div>'
      : '<div class="empty"><i class="ti ti-receipt"></i>Sin ventas registradas</div>';
    return;
  }

  const filtro = (document.getElementById('historial-venta-filtro')?.value || '').toLowerCase().trim();
  let ventas = [...fuente].reverse(); // más recientes primero (orden de importación)
  if (filtro) ventas = ventas.filter(v =>
    (v.nombre||'').toLowerCase().includes(filtro) ||
    (v.codigo||'').toLowerCase().includes(filtro) ||
    (v.cliente||'').toLowerCase().includes(filtro) ||
    (v.numComp||'').toLowerCase().includes(filtro)
  );

  if (!ventas.length) {
    el.innerHTML = '<div class="empty"><i class="ti ti-search"></i>Sin ventas que coincidan con el filtro</div>';
    return;
  }

  const slice = ventas.slice(0, 100);
  el.innerHTML = `
    <div class="table-wrap"><table>
      <thead><tr>
        <th>Fecha</th><th>Código</th><th>Artículo</th>
        <th>Tipo</th><th style="text-align:right">Cant.</th>
        <th>Comprobante</th><th>Cliente</th>
        <th style="text-align:center">Acciones</th>
      </tr></thead>
      <tbody>
        ${slice.map(v => {
          // Pasamos el batchId y rowIndex como atributos de datos (JSON seguro)
          const dataStr = esc(JSON.stringify({ batchId: v._batchId, rowIndex: v._rowIndex }));
          return `<tr>
            <td style="font-size:12px;white-space:nowrap">${esc(v.fecha||'')}</td>
            <td style="font-family:var(--mono);font-size:11px">${esc(v.codigo||'')}</td>
            <td style="font-size:12px">${esc(v.nombre||'')}</td>
            <td><span style="font-size:11px;font-weight:500;color:${v.tipocomp==='FAC'?'var(--red-text)':'var(--green-text)'}">${esc(v.tipocomp||'FAC')}</span></td>
            <td style="text-align:right">${v.cantidad}</td>
            <td style="font-size:11px;font-family:var(--mono)">${esc(v.numComp||'')}</td>
            <td style="font-size:11px;color:var(--text-secondary)">${esc(v.cliente||'')}</td>
            <td style="text-align:center;white-space:nowrap">
              <button class="btn-icon btn-sm" title="Editar" onclick="abrirEditVenta(this)"><i class="ti ti-edit"></i></button>
              <button class="btn-icon btn-sm" title="Eliminar" style="color:var(--red-text);border:none;background:none"
                onclick="eliminarVenta(this)"><i class="ti ti-trash"></i></button>
            </td>
          </tr>`;
        }).join('')}
      </tbody>
    </table></div>
    ${ventas.length > 100 ? `<p style="font-size:12px;color:var(--text-hint);text-align:center;margin-top:8px">Mostrando las primeras 100 de ${ventas.length}. Usá el filtro para acotar.</p>` : ''}
  `;

  // Adjuntar datos de venta al DOM para evitar inyección de índices
  const btns = el.querySelectorAll('button[onclick]');
  let row = 0;
  slice.forEach((v, i) => {
    const editBtn = btns[i * 2];
    const delBtn  = btns[i * 2 + 1];
    if (editBtn) editBtn._ventaRef = v;
    if (delBtn)  delBtn._ventaRef  = v;
  });
}

// ── Abrir modal editar venta ───────────────────────────────────────────────────
let evArtSeleccionado = null;
let evVentaRef = null; // referencia completa a la venta (incluye _batchId/_rowIndex)

function abrirEditVenta(btn) {
  // btn es el elemento botón que tiene _ventaRef adjunto por renderVentasIndividuales
  const v = btn._ventaRef;
  if (!v) return;
  evArtSeleccionado = v.codigo;
  evVentaRef = v; // guardar referencia completa para persistencia
  document.getElementById('ev-cantidad').value   = v.cantidad;
  document.getElementById('ev-tipocomp').value   = v.tipocomp || 'FAC';
  document.getElementById('ev-fecha').value      = v.fecha || '';
  document.getElementById('ev-obs').value        = v.observacion || '';
  document.getElementById('ev-art-search').value = '';
  const chip = document.getElementById('ev-art-chip');
  chip.style.display = 'block';
  chip.textContent   = `${v.codigo} — ${v.nombre}`;
  document.getElementById('ev-art-results').style.display = 'none';
  document.getElementById('edit-venta-modal').style.display = 'flex';
}

function cerrarEditVenta() {
  document.getElementById('edit-venta-modal').style.display = 'none';
  evArtSeleccionado = null;
  evVentaRef = null;
}

function buscarArticuloEditVenta() {
  const q = (document.getElementById('ev-art-search').value || '').toLowerCase().trim();
  const items = inventarioActivo()
    .filter(i => !q || i.codigo.toLowerCase().includes(q) || i.nombre.toLowerCase().includes(q))
    .slice(0, 50);
  const res = document.getElementById('ev-art-results');
  window._editVentaArticuloPorIndice ||= [];
  res.innerHTML = items.length
    ? items.map((i,index) => {
        window._editVentaArticuloPorIndice[index]=i.codigo;
        return `
        <div onclick="seleccionarArtEditVenta(window._editVentaArticuloPorIndice[${index}],event)"
          style="padding:8px 12px;cursor:pointer;font-size:13px;display:flex;gap:10px;border-bottom:1px solid var(--border)">
          <span style="font-family:var(--mono);font-size:11px;color:var(--text-secondary);width:90px;flex-shrink:0">${esc(i.codigo)}</span>
          <span>${esc(i.nombre)}</span>
        </div>`;
      }).join('')
    : '<div style="padding:10px 12px;font-size:12px;color:var(--text-secondary)">Sin resultados</div>';
  res.style.display = 'block';
}

function seleccionarArtEditVenta(cod, e) {
  e && e.stopPropagation();
  const item = state.inventario[cod]; if (!item) return;
  evArtSeleccionado = cod;
  document.getElementById('ev-art-results').style.display = 'none';
  document.getElementById('ev-art-search').value = '';
  const chip = document.getElementById('ev-art-chip');
  chip.style.display = 'block';
  chip.textContent   = `${item.codigo} — ${item.nombre}`;
}

async function guardarEditVenta() {
  // Usar evVentaRef (set en abrirEditVenta) — NO el input oculto que nunca se escribe
  const ventaOriginal = evVentaRef;
  if (!ventaOriginal) { alert('Error: referencia de venta perdida. Cerrá y volvé a abrir.'); return; }

  const nuevaCant  = parseFloat(document.getElementById('ev-cantidad').value);
  const nuevoTipo  = document.getElementById('ev-tipocomp').value;
  const nuevaFecha = document.getElementById('ev-fecha').value.trim();
  const nuevaObs   = document.getElementById('ev-obs').value.trim();

  if (isNaN(nuevaCant) || nuevaCant < 0) { alert('Cantidad inválida.'); return; }
  if (!evArtSeleccionado) { alert('Seleccioná un artículo.'); return; }
  const nuevoItem = state.inventario[evArtSeleccionado];
  if (!nuevoItem) { alert('Artículo no encontrado en la BD.'); return; }

  const batchId  = ventaOriginal._batchId;
  const rowIndex = ventaOriginal._rowIndex;
  if (!batchId || rowIndex === undefined) {
    alert('Esta venta no tiene referencia de persistencia. Solo se actualizará en memoria.');
  }

  showSyncStatus('Guardando cambios…', 'loading');

  // ── 1. Revertir impacto original en inventario ────────────────────────────
  const codOriginal = ventaOriginal.codigo;
  if (state.inventario[codOriginal]) {
    state.inventario[codOriginal].vendido -= ventaOriginal.delta;
    if (state.inventario[codOriginal].vendido < 0) state.inventario[codOriginal].vendido = 0;
  }

  // ── 2. Calcular nuevo delta ───────────────────────────────────────────────
  const esNotaNueva = nuevoTipo === 'NCV' || nuevoTipo === 'NDV';
  const nuevoDelta  = esNotaNueva ? -nuevaCant : nuevaCant;

  // ── 3. Aplicar nuevo impacto ──────────────────────────────────────────────
  const stockAntesEdit  = nuevoItem.stockInicial - nuevoItem.vendido;
  nuevoItem.vendido += nuevoDelta;
  if (nuevoItem.vendido < 0) nuevoItem.vendido = 0;
  const stockDespuesEdit = nuevoItem.stockInicial - nuevoItem.vendido;

  // ── 4. Construir venta actualizada ────────────────────────────────────────
  const user = window._currentUser || { name: '—', email: '' };
  const ventaActualizada = {
    ...ventaOriginal,
    codigo:     evArtSeleccionado,
    articuloId: nuevoItem.articuloId || '',
    nombre:     nuevoItem.nombre,
    cantidad:   nuevaCant,
    delta:      nuevoDelta,
    tipocomp:   nuevoTipo,
    fecha:      nuevaFecha || ventaOriginal.fecha,
    observacion: nuevaObs,
    editadoEn:  new Date().toLocaleString('es-AR'),
    editadoPor: user.name,
    // Conservar metadatos de batch para persistencia
    _batchId:   batchId,
    _rowIndex:  rowIndex,
    _id:        ventaOriginal._id,
  };

  // ── 5. Actualizar en memoria (ventasAll + ventas) ─────────────────────────
  const idxAll = state.ventasAll.findIndex(v =>
    v._batchId === batchId && v._rowIndex === rowIndex
  );
  if (idxAll >= 0) state.ventasAll[idxAll] = ventaActualizada;

  const idxVentas = state.ventas.findIndex(v =>
    v._batchId === batchId && v._rowIndex === rowIndex
  );
  if (idxVentas >= 0) state.ventas[idxVentas] = ventaActualizada;

  // ── 6. Registrar en kardex ────────────────────────────────────────────────
  registrarMovimiento({
    tipo:           esNotaNueva ? nuevoTipo : 'VENTA',
    articulo:       { codigo: evArtSeleccionado, nombre: nuevoItem.nombre },
    cantidad:       nuevaCant,
    delta:          nuevoDelta,
    stockAnterior:  stockAntesEdit,
    stockPosterior: stockDespuesEdit,
    observacion:    `EDICIÓN: ${nuevoTipo}${nuevaObs?' — '+nuevaObs:''}`,
    accion:         'edicion',
    tipoOrigen:     'VENTA',
    referenciaOrigen: ventaOriginal._id || batchId,
  });

  // ── 7. Persistir en Firestore ─────────────────────────────────────────────
  let ventaPersistida = false;
  try {
    const inventarioGuardado = await save();
    if (inventarioGuardado === false) throw new Error('No se pudo guardar el inventario.');
    if (batchId && rowIndex !== undefined) {
      // Actualizar la fila exacta dentro del batch de ventas
      await _actualizarRowEnBatch(batchId, rowIndex, ventaActualizada);
    }
    ventaPersistida = Boolean(batchId && rowIndex !== undefined);
    if (ventaPersistida && !await sincronizarEdicionVentaMueble(ventaOriginal, ventaActualizada)) {
      showSyncStatus('⚠ Venta editada, pero falló la actualización del historial del mueble', 'error');
    } else {
      showSyncStatus('Venta editada ✓', 'ok');
    }
  } catch(e) {
    showSyncStatus('⚠ Error al guardar en Firestore', 'error');
    console.error('[guardarEditVenta]', e);
    alert('El inventario se actualizó pero hubo un error al guardar la venta: ' + e.message);
  }

  cerrarEditVenta();
  renderVentasIndividuales();
  renderDashboard();
}

async function eliminarVenta(btn) {
  // btn es el elemento botón con _ventaRef adjunto por renderVentasIndividuales
  const v = btn._ventaRef;
  if (!v) { alert('Error: referencia de venta no encontrada.'); return; }

  const batchId  = v._batchId;
  const rowIndex = v._rowIndex;

  if (!confirm(
    `¿Eliminar esta venta?\n\n` +
    `${v.codigo} — ${v.nombre}\n` +
    `Tipo: ${v.tipocomp||'FAC'} | Cant: ${v.cantidad} | Fecha: ${v.fecha}\n\n` +
    `El impacto en el stock se revertirá permanentemente.`
  )) return;

  showSyncStatus('Eliminando…', 'loading');

  // ── 1. Revertir impacto en inventario ─────────────────────────────────────
  const item = state.inventario[v.codigo];
  const stockAntes = item ? item.stockInicial - item.vendido : null;
  if (item) {
    item.vendido -= v.delta;
    if (item.vendido < 0) item.vendido = 0;
  }
  const stockDespues = item ? item.stockInicial - item.vendido : null;

  // ── 2. Registrar en kardex ────────────────────────────────────────────────
  registrarMovimiento({
    tipo:           v.tipocomp === 'FAC' ? 'VENTA' : (v.tipocomp||'VENTA'),
    articulo:       { codigo: v.codigo, nombre: v.nombre },
    cantidad:       v.cantidad,
    delta:          -(v.delta),   // delta invertido = reversión
    stockAnterior:  stockAntes,
    stockPosterior: stockDespues,
    observacion:    `ELIMINACIÓN: ${v.tipocomp||'FAC'}${v.numComp?' #'+v.numComp:''}`,
    accion:         'eliminacion',
    tipoOrigen:     'VENTA',
    referenciaOrigen: v._id || batchId,
  });

  // ── 3. Eliminar de memoria (ventasAll + ventas) ───────────────────────────
  state.ventasAll = state.ventasAll.filter(x =>
    !(x._batchId === batchId && x._rowIndex === rowIndex)
  );
  state.ventas = state.ventas.filter(x =>
    !(x._batchId === batchId && x._rowIndex === rowIndex)
  );

  // Reindexar _rowIndex del mismo batch en memoria para que permanezcan consistentes
  let ri = 0;
  state.ventasAll
    .filter(x => x._batchId === batchId)
    .sort((a,b) => a._rowIndex - b._rowIndex)
    .forEach(x => { x._rowIndex = ri++; });

  // ── 4. Persistir en Firestore ─────────────────────────────────────────────
  let ventaPersistida = false;
  try {
    const inventarioGuardado = await save();
    if (inventarioGuardado === false) throw new Error('No se pudo guardar el inventario.');
    if (batchId && rowIndex !== undefined) {
      await _eliminarRowDeBatch(batchId, rowIndex);
    }
    ventaPersistida = Boolean(batchId && rowIndex !== undefined);
    if (ventaPersistida && !await anularMovimientoVentaMueble(v, 'eliminacion')) {
      showSyncStatus('⚠ Venta eliminada, pero falló la actualización del historial del mueble', 'error');
    } else {
      showSyncStatus('Venta eliminada ✓', 'ok');
    }
  } catch(e) {
    showSyncStatus('⚠ Error al guardar en Firestore', 'error');
    console.error('[eliminarVenta]', e);
    alert('El inventario se actualizó pero hubo un error en Firestore: ' + e.message);
  }

  renderVentasIndividuales();
  renderDashboard();
}

// renderHistorial ya NO llama a renderVentasIndividuales directamente.
// La carga y renderizado de ventas individuales se hace desde switchView,
// después de que loadAllVentas() resuelva (para garantizar datos completos).
// Esto elimina la ventana donde el historial aparece vacío.

// ═══════════════════════════════════════════════════════════════════
// 5. EDITAR / ELIMINAR AJUSTES
// ═══════════════════════════════════════════════════════════════════

function abrirEditAjuste(id) {
  const a = state.ajustes.find(x => x.id === id);
  if (!a) return;
  document.getElementById('ea-id').value     = id;
  document.getElementById('ea-cantidad').value = Math.abs(a.diferencia);
  document.getElementById('ea-nota').value   = a.nota || '';
  const modoLabel = {conteo:'Conteo físico',ingreso:'Ingreso de stock',egreso:'Egreso de stock'}[a.modo] || 'Ajuste';
  document.getElementById('ea-art-info').innerHTML =
    `<strong>${esc(a.articulo?.nombre||'—')}</strong> &nbsp;·&nbsp; ${esc(a.articulo?.codigo||'')} &nbsp;·&nbsp; Modo: ${modoLabel}<br>
     Stock al momento: ${a.stockAnterior} → ${a.stockNuevo}`;
  _actualizarEaDif(a);
  document.getElementById('edit-ajuste-modal').style.display = 'flex';
}

function _actualizarEaDif(ajusteRef) {
  const dif = document.getElementById('ea-diferencia');
  if (!dif) return;
  const item = state.inventario[ajusteRef.articulo?.codigo];
  if (!item) { dif.textContent = ''; return; }
  const actual = item.stockInicial - item.vendido;
  dif.innerHTML = `<span style="color:var(--text-secondary)">Stock actual: <strong>${actual} u.</strong></span>`;
}

function cerrarEditAjuste() {
  document.getElementById('edit-ajuste-modal').style.display = 'none';
}

async function guardarEditAjuste() {
  const id   = document.getElementById('ea-id').value;
  const nota = document.getElementById('ea-nota').value.trim();
  if (!nota) { alert('La observación es obligatoria.'); return; }

  const ajuste = state.ajustes.find(a => a.id === id);
  if (!ajuste) { alert('Ajuste no encontrado.'); cerrarEditAjuste(); return; }

  const item = state.inventario[ajuste.articulo?.codigo];
  if (!item) { alert('Artículo no encontrado en inventario.'); return; }

  const nuevaCant = parseInt(document.getElementById('ea-cantidad').value);
  if (isNaN(nuevaCant) || nuevaCant < 0) { alert('Cantidad inválida.'); return; }

  // Revertir impacto original
  item.stockInicial = item.stockInicial - ajuste.diferencia;

  // Calcular nuevo impacto según modo original
  let nuevaDif, nuevoStock;
  if (ajuste.modo === 'conteo') {
    nuevoStock = nuevaCant; nuevaDif = nuevoStock - (item.stockInicial - item.vendido);
  } else if (ajuste.modo === 'ingreso') {
    nuevaDif = nuevaCant; nuevoStock = (item.stockInicial - item.vendido) + nuevaDif;
  } else {
    nuevaDif = -nuevaCant; nuevoStock = (item.stockInicial - item.vendido) + nuevaDif;
    if (nuevoStock < 0) { alert('Cantidad de egreso supera el stock disponible.'); item.stockInicial += ajuste.diferencia; return; }
  }

  const stockAntes = item.stockInicial - item.vendido;
  item.stockInicial = item.vendido + nuevoStock;

  // Actualizar registro
  const updatedAjuste = { ...ajuste, stockNuevo: nuevoStock, diferencia: nuevaDif, cantidadAjuste: nuevaCant, nota, editadoEn: new Date().toLocaleString('es-AR'), editadoPor: (window._currentUser||{}).name||'—' };
  const idx = state.ajustes.findIndex(a => a.id === id);
  if (idx >= 0) state.ajustes[idx] = updatedAjuste;

  const tipoK = nuevaDif === 0 ? 'AJUSTE_CONTEO' : nuevaDif > 0 ? 'AJUSTE_INGRESO' : 'AJUSTE_EGRESO';
  registrarMovimiento({
    tipo: tipoK, accion: 'edicion',
    articulo: ajuste.articulo,
    cantidad: Math.abs(nuevaDif), delta: nuevaDif,
    stockAnterior: stockAntes, stockPosterior: nuevoStock,
    observacion: `[EDICIÓN AJUSTE] ${nota}`,
    tipoOrigen: 'AJUSTE', referenciaOrigen: id,
  });

  showSyncStatus('Guardando…', 'loading');
  try {
    const inventarioGuardado = await save();
    if (inventarioGuardado === false) throw new Error('No se pudo guardar el inventario.');
    await fbCol('ajustes').doc(id).update({ nota, stockNuevo: nuevoStock, diferencia: nuevaDif, cantidadAjuste: nuevaCant, editadoEn: updatedAjuste.editadoEn });
    showSyncStatus('Ajuste editado ✓', 'ok');
  } catch(e) { showSyncStatus('⚠ Error', 'error'); console.error(e); }

  cerrarEditAjuste();
  renderAjustesHistorial();
  renderDashboard();
}

async function eliminarAjuste(id) {
  const ajuste = state.ajustes.find(a => a.id === id);
  if (!ajuste) return;
  if (!confirm(`¿Eliminar este ajuste?\n${ajuste.articulo?.nombre} | ${ajuste.diferencia > 0 ? '+' : ''}${ajuste.diferencia} u.\n\nEl stock se revertirá.`)) return;

  const item = state.inventario[ajuste.articulo?.codigo];
  const stockAntes = item ? item.stockInicial - item.vendido : null;
  if (item) {
    item.stockInicial = Math.max(item.vendido, item.stockInicial - ajuste.diferencia);
  }
  const stockDespues = item ? item.stockInicial - item.vendido : null;

  registrarMovimiento({
    tipo: 'AJUSTE_EGRESO', accion: 'eliminacion',
    articulo: ajuste.articulo,
    cantidad: Math.abs(ajuste.diferencia), delta: -ajuste.diferencia,
    stockAnterior: stockAntes, stockPosterior: stockDespues,
    observacion: `[ELIMINACIÓN AJUSTE] ${ajuste.nota||''}`,
    tipoOrigen: 'AJUSTE', referenciaOrigen: id,
  });

  state.ajustes = state.ajustes.filter(a => a.id !== id);
  showSyncStatus('Eliminando…', 'loading');
  try {
    const user = window._currentUser || { name: '—' };
    const inventarioGuardado = await save();
    if (inventarioGuardado === false) throw new Error('No se pudo guardar el inventario.');
    // Soft delete: marcar en vez de borrar — conserva trazabilidad completa
    await fbCol('ajustes').doc(id).update({
      eliminado: true,
      eliminadoEn: new Date().toISOString(),
      eliminadoPor: user.name,
    });
    showSyncStatus('Ajuste eliminado ✓', 'ok');
  } catch(e) { showSyncStatus('⚠ Error', 'error'); console.error(e); }
  renderAjustesHistorial(); renderDashboard();
}

// ═══════════════════════════════════════════════════════════════════
// 6. KARDEX POR ARTÍCULO — "Ver movimientos"
// ═══════════════════════════════════════════════════════════════════

function verMovimientosArticulo(cod) {
  const item = state.inventario[cod];
  if (!item) return;
  // Reutilizar pestaña kardex con filtro pre-cargado
  switchView('kardex');
  const input = document.getElementById('kardex-filtro-art');
  if (input) { input.value = cod; filtrarKardex(); }
}

// ═══════════════════════════════════════════════════════════════════
// 7. ÚLTIMO MOVIMIENTO POR ARTÍCULO (helper)
// ═══════════════════════════════════════════════════════════════════

/**
 * Retorna una descripción relativa del último movimiento de un artículo.
 * Usa state.kardex (ya en memoria).
 */
function ultimoMovimiento(cod) {
  const mov = state.kardex.find(m => m.articulo?.codigo === cod);
  if (!mov) return '—';
  const tipoLabels = {
    VENTA:'Venta', NCV:'Dev.', NDV:'Dev.', COMPRA:'Compra',
    AJUSTE_INGRESO:'Ajuste+', AJUSTE_EGRESO:'Ajuste-', AJUSTE_CONTEO:'Conteo'
  };
  const label = tipoLabels[mov.tipo] || mov.tipo;
  const ms    = Date.now() - mov.ts;
  const mins  = Math.floor(ms / 60000);
  const hrs   = Math.floor(ms / 3600000);
  const dias  = Math.floor(ms / 86400000);
  let rel;
  if (mins < 2)       rel = 'hace un momento';
  else if (mins < 60) rel = `hace ${mins} min`;
  else if (hrs < 24)  rel = `hace ${hrs} h`;
  else if (dias < 7)  rel = `hace ${dias} día${dias>1?'s':''}`;
  else                rel = mov.fecha || '';
  return `${label} · ${rel}`;
}

// ═══════════════════════════════════════════════════════════════════
// 2. CAMBIAR CÓDIGO DE ARTÍCULO
// ═══════════════════════════════════════════════════════════════════

async function cambiarCodigoArticulo(codActual) {
  const item = state.inventario[codActual];
  if (!item) return;

  const nuevoCod = prompt(`Cambiar código del artículo:\n"${item.nombre}"\n\nCódigo actual: ${codActual}\nNuevo código:`, codActual);
  if (!nuevoCod || !nuevoCod.trim()) return;
  const cod = nuevoCod.trim();
  if (cod === codActual) { alert('El código ingresado es igual al actual.'); return; }
  if (state.inventario[cod]) { alert(`Ya existe un artículo con el código "${cod}".`); return; }
  if (cod.length > 60) { alert('El código no puede superar 60 caracteres.'); return; }
  if (!cod) { alert('El código no puede estar vacío.'); return; }

  if (!confirm(`¿Cambiar código de artículo?\n\nActual: ${codActual}\nNuevo: ${cod}\n\nSe actualizarán todas las referencias en ventas, compras, ajustes y kardex.\n\nEsta operación puede tardar unos segundos si hay muchos movimientos históricos.`)) return;
  if (!confirm(`Confirmación final: ¿estás seguro? Esta acción no se puede deshacer automáticamente.`)) return;

  showSyncStatus('Actualizando código…', 'loading');

  // ── PASO 1: Preparar las referencias históricas ───────────────────────────
  try {
    // Recolectar todas las operaciones de escritura necesarias
    const ops = []; // [{ ref, data, isUpdate }]

    const ventasDocs = await fbCol('ventas').get();
    ventasDocs.forEach(d => {
      const rows = d.data().rows || [];
      if (rows.some(r => r.codigo === codActual)) {
        ops.push({
          ref: fbCol('ventas').doc(d.id),
          data: { rows: rows.map(r => r.codigo === codActual ? { ...r, codigo: cod } : r) },
        });
      }
    });

    const comprasDocs = await fbCol('compras').get();
    comprasDocs.forEach(d => {
      const items = d.data().items || [];
      if (items.some(x => x.codigo === codActual)) {
        ops.push({
          ref: fbCol('compras').doc(d.id),
          data: { items: items.map(x => x.codigo === codActual ? { ...x, codigo: cod } : x) },
        });
      }
    });

    const ajustesDocs = await fbCol('ajustes').get();
    ajustesDocs.forEach(d => {
      if (d.data().articulo?.codigo === codActual) {
        // Field-path update — solo toca ese campo, seguro ante ediciones
        // concurrentes de otros campos del mismo documento
        ops.push({ ref: fbCol('ajustes').doc(d.id), data: { 'articulo.codigo': cod } });
      }
    });

    const kardexDocs = await fbCol('kardex').get();
    kardexDocs.forEach(d => {
      if (d.data().articulo?.codigo === codActual) {
        ops.push({ ref: fbCol('kardex').doc(d.id), data: { 'articulo.codigo': cod } });
      }
    });

    // ── PASO 2: Guardar el artículo y luego sus referencias ──────────────────
    const updatedItem = { ...item, codigo: cod };
    state.inventario[cod] = updatedItem;
    delete state.inventario[codActual];
    if (await save() === false) {
      state.inventario[codActual] = item;
      delete state.inventario[cod];
      await save();
      throw new Error('No se pudo guardar el nuevo código del artículo.');
    }

    // Ejecutar referencias en chunks de ≤450 ops (límite Firestore: 500)
    // Si alguno de los chunks falla, los anteriores YA se confirmaron
    // (no es 100% atómico entre chunks — ver nota de riesgos residuales),
    // pero cada chunk individual SÍ es atómico (todo o nada).
    const CHUNK = 450;
    for (let i = 0; i < ops.length; i += CHUNK) {
      const batch = fbDb.batch();
      ops.slice(i, i + CHUNK).forEach(op => {
        batch.update(op.ref, op.data);
      });
      await batch.commit();
    }

    // ── PASO 3: Actualizar referencias locales ──────────────────────────────
    [state.ventas, state.ventasAll].forEach(arr => {
      arr.forEach(v => { if (v.codigo === codActual) { v.codigo = cod; v.nombre = item.nombre; } });
    });
    state.compras.forEach(c => {
      (c.items||[]).forEach(x => { if (x.codigo === codActual) x.codigo = cod; });
    });
    state.ajustes.forEach(a => {
      if (a.articulo?.codigo === codActual) a.articulo.codigo = cod;
    });
    state.kardex.forEach(m => {
      if (m.articulo?.codigo === codActual) m.articulo.codigo = cod;
    });

    // Registrar en kardex (operación nueva, no parte de la migración masiva)
    registrarMovimiento({
      tipo: 'AJUSTE_CONTEO', accion: 'edicion',
      articulo: { codigo: cod, nombre: item.nombre },
      cantidad: 0, delta: 0,
      stockAnterior: item.stockInicial - item.vendido,
      stockPosterior: item.stockInicial - item.vendido,
      observacion: `Cambio de código: ${codActual} → ${cod}`,
      tipoOrigen: 'SISTEMA', referenciaOrigen: null,
    });

    // Registrar en historial de cambios del artículo (auditoría independiente)
    await registrarCambioArticulo(cod, 'codigo', codActual, cod);

    showSyncStatus('Código actualizado ✓', 'ok');
    renderBDTable();
    alert(`Código cambiado exitosamente.\n${codActual} → ${cod}\n\nSe actualizó el artículo y ${ops.length} documento(s) de referencias en Firestore.`);
  } catch(e) {
    showSyncStatus('⚠ Error al cambiar código — revisar consola', 'error');
    console.error('[cambiarCodigo]', e);
    alert(
      'Error durante el cambio de código: ' + e.message +
      '\n\nEl artículo puede haberse guardado mientras algunas referencias históricas todavía usan el código anterior. Recargá la página y verificá las referencias antes de volver a intentarlo.'
    );
  }
}

// ═══════════════════════════════════════════════════════════════════
// PANEL DE DIAGNÓSTICO DEL SISTEMA
// ═══════════════════════════════════════════════════════════════════
// Conjunto de verificaciones de integridad sobre los datos ya cargados
// en memoria (state.*) más algunas lecturas puntuales a Firestore.
// No modifica ningún dato — es de solo lectura.

let _ultimoDiagnostico = null;

const DIAG_STATUS = Object.freeze({
  ok: { label: 'OK', icon: 'circle-check', color: 'var(--green)', text: 'var(--green-text)', background: 'var(--green-bg)' },
  finding: { label: 'Hallazgo', icon: 'alert-triangle', color: 'var(--red)', text: 'var(--red-text)', background: 'var(--red-bg)' },
  incomplete: { label: 'Incompleto', icon: 'clock', color: 'var(--orange)', text: 'var(--orange-text)', background: 'var(--orange-bg)' },
  unverified: { label: 'No verificado', icon: 'help-circle', color: 'var(--text-secondary)', text: 'var(--text-secondary)', background: 'var(--bg-secondary)' },
  informative: { label: 'Informativo', icon: 'info-circle', color: 'var(--text-secondary)', text: 'var(--text-secondary)', background: 'var(--bg-secondary)' },
});

async function ejecutarDiagnostico() {
  const t0 = performance.now();
  document.getElementById('diag-results').innerHTML =
    '<div class="empty"><i class="ti ti-loader-2"></i>Ejecutando verificaciones…</div>';
  document.getElementById('diag-summary').style.display = 'none';

  const checks = [];
  const add = (nombre, estado, cantidad, detalle, solucion, restoreCodigos) =>
    checks.push({ nombre, estado, cantidad, detalle, solucion, restoreCodigos: restoreCodigos || null });
  const datosSincronizados = state._firebaseLoadStatus === 'synced' &&
    state._inventoryLoadStatus === 'synced';
  const estadoInventario = hallazgo => !datosSincronizados
    ? 'unverified'
    : hallazgo ? 'finding' : 'ok';
  const prefijoDatos = datosSincronizados ? '' : 'Datos no sincronizados: solo se pudo revisar la caché local. ';
  const solucionDatosNoVerificados = 'Verificar la conexión y volver a ejecutar el diagnóstico.';

  // 1. Artículos sin UUID
  const todos = Object.values(state.inventario);
  const idsVistos = new Set();
  const idsConProblemas = todos.filter(item => {
    const id = typeof item.articuloId === 'string' ? item.articuloId.toLowerCase() : '';
    if (!ARTICULO_ID_UUID_RE.test(id) || idsVistos.has(id)) return true;
    idsVistos.add(id);
    return false;
  });
  add('UUID ausentes, inválidos o duplicados', estadoInventario(idsConProblemas.length > 0), idsConProblemas.length,
    prefijoDatos + (idsConProblemas.length
      ? `${idsConProblemas.slice(0,10).map(i=>i.codigo).join(', ')}${idsConProblemas.length > 10 ? ' (muestra de 10)' : ''}.`
      : 'Todos los artículos tienen un UUID v4 único.'),
    datosSincronizados
      ? 'Recargar la app — la migración v5 completa o corrige los UUID automáticamente.'
      : solucionDatosNoVerificados);

  // 2. Códigos duplicados (espacios/mayúsculas distintas que colisionan)
  const normCods = {};
  todos.forEach(i => {
    const norm = (i.codigo||'').trim().toLowerCase();
    normCods[norm] = (normCods[norm]||0) + 1;
  });
  const dupCods = Object.entries(normCods).filter(([,n]) => n > 1);
  add('Códigos potencialmente duplicados', estadoInventario(dupCods.length > 0), dupCods.length,
    prefijoDatos + (dupCods.length
      ? `${dupCods.slice(0,10).map(([c])=>c).join(', ')}${dupCods.length > 10 ? ' (muestra de 10)' : ''}.`
      : 'Sin colisiones detectadas.'),
    datosSincronizados
      ? 'Revisar manualmente y unificar con "Cambiar código".'
      : solucionDatosNoVerificados);

  // 3. Documentos incompletos (faltan campos esperados)
  const incompletos = todos.filter(i =>
    typeof i.codigo !== 'string' || typeof i.nombre !== 'string' ||
    typeof i.stockInicial !== 'number' || typeof i.vendido !== 'number'
  );
  add('Artículos con estructura incompleta', estadoInventario(incompletos.length > 0), incompletos.length,
    prefijoDatos + (incompletos.length
      ? `${incompletos.slice(0,10).map(i=>i.codigo||'(sin código)').join(', ')}${incompletos.length > 10 ? ' (muestra de 10)' : ''}.`
      : 'Estructura correcta en todos.'),
    datosSincronizados
      ? 'Editar manualmente el artículo para completar campos faltantes.'
      : solucionDatosNoVerificados);

  // 4. Stock negativo — revisión manual, no se considera fallo del sistema
  const stockNeg = todos.filter(i => (i.stockInicial - i.vendido) < 0);
  add('Revisión manual de stocks negativos', 'informative', stockNeg.length,
    `${prefijoDatos}${stockNeg.length
      ? `${stockNeg.length} artículo(s) con stock negativo.`
      : 'No se detectaron artículos con stock negativo.'} Es una revisión física manual, no un fallo del sistema.`,
    '—');

  // 5. Movimientos de kardex huérfanos (artículo ya no existe en inventario)
  const codigosValidos = new Set(todos.map(i => i.codigo));
  const kardexHuerfanos = state.kardex.filter(m => m.articulo?.codigo && !codigosValidos.has(m.articulo.codigo));
  const coberturaKardex = state._kardexCoverage || (state._kardexHasMore ? 'incomplete' : 'unverified');
  const estadoHuerfanos = !datosSincronizados || coberturaKardex === 'unverified'
    ? 'unverified'
    : kardexHuerfanos.length
      ? 'finding'
      : coberturaKardex === 'incomplete' ? 'incomplete' : 'ok';
  const solucionHuerfanos = estadoHuerfanos === 'finding'
    ? 'Revisar manualmente en Kardex filtrando por esos códigos.'
    : estadoHuerfanos === 'incomplete'
      ? state._kardexUsesOrderBy
        ? 'Cargar las páginas restantes desde la pestaña Kardex para completar la revisión.'
        : 'Resolver la consulta ordenada de Firestore y recargar para habilitar la paginación.'
      : estadoHuerfanos === 'unverified' ? solucionDatosNoVerificados : '—';
  add('Movimientos de Kardex huérfanos (sin artículo)', estadoHuerfanos, kardexHuerfanos.length,
    `${prefijoDatos}${kardexHuerfanos.length
      ? `${kardexHuerfanos.length} movimiento(s) referencian códigos que no están en inventario (puede corresponder a artículos eliminados físicamente).`
      : 'Sin huérfanos detectados en los movimientos revisados.'}${kardexHuerfanos.length ? ` Códigos: ${[...new Set(kardexHuerfanos.slice(0,10).map(m=>m.articulo.codigo))].join(', ')}${kardexHuerfanos.length > 10 ? ' (muestra de 10)' : ''}.` : ''}`,
    solucionHuerfanos);

  // 6. Cobertura de los movimientos de Kardex cargados
  const estadoCoberturaKardex = coberturaKardex === 'complete'
    ? 'ok'
    : coberturaKardex === 'incomplete' ? 'incomplete' : 'unverified';
  const detalleCoberturaKardex = coberturaKardex === 'complete'
    ? `${state.kardex.length} movimiento(s) cargados; la consulta alcanzó el final del historial.`
    : coberturaKardex === 'incomplete'
      ? state._kardexUsesOrderBy
        ? `${state.kardex.length} movimiento(s) cargados; quedan páginas sin revisar.`
        : `${state.kardex.length} movimiento(s) cargados en modo de respaldo; no se pudo confirmar si hay más historial.`
      : 'No se pudo confirmar la carga completa del Kardex.';
  add('Cobertura de Kardex cargado en memoria', estadoCoberturaKardex, state.kardex.length,
    detalleCoberturaKardex,
    coberturaKardex !== 'incomplete' ? '—' : state._kardexUsesOrderBy
      ? 'Cargar las páginas restantes desde la pestaña Kardex para completar la revisión.'
      : 'Resolver la consulta ordenada de Firestore y recargar para habilitar la paginación.');

  // 7. Migraciones pendientes
  try {
    const metaSnap = await fbCol('data').doc('meta').get();
    const version = metaSnap.exists ? (metaSnap.data().schemaVersion || 1) : 1;
    const migracionesPendientes = MIGRACIONES.filter(m => m.version > version).length;
    const metaDesdeCache = metaSnap.metadata && metaSnap.metadata.fromCache;
    if (metaDesdeCache) {
      add('Migraciones de esquema pendientes', 'unverified', null,
        `La versión del esquema v${version} proviene de caché local y no se pudo confirmar con Firestore.`,
        solucionDatosNoVerificados);
    } else if (version > SCHEMA_VERSION_ACTUAL) {
      add('Migraciones de esquema pendientes', 'unverified', null,
        `La base usa el esquema v${version}, más nuevo que esta aplicación (v${SCHEMA_VERSION_ACTUAL}).`,
        'Actualizar la aplicación antes de operar con este esquema.');
    } else {
      add('Migraciones de esquema pendientes', migracionesPendientes ? 'finding' : 'ok', migracionesPendientes,
        migracionesPendientes
          ? `Versión actual: ${version}; última disponible: ${SCHEMA_VERSION_ACTUAL}.`
          : `Esquema al día (v${version}).`,
        'Recargar la app — las migraciones corren automáticamente al iniciar sesión.');
    }
  } catch(e) {
    add('Migraciones de esquema pendientes', 'unverified', null,
      `No se pudo leer la versión del esquema (${e.code || 'error de lectura'}).`,
      'Verificar la conexión y volver a ejecutar el diagnóstico.');
  }

  // 8. Artículos eliminados (soft delete) — informativo, con accesos de restauración
  const eliminados = todos.filter(i => i.eliminado);
  add('Artículos eliminados (soft delete)', 'informative', eliminados.length,
    `${prefijoDatos}${eliminados.length
      ? `${eliminados.length} artículo(s) marcados como eliminados, ocultos de listados pero recuperables.`
      : 'Sin artículos eliminados.'}${eliminados.length > 30 ? ' Se muestran botones de restauración para los primeros 30.' : ''}`,
    '—',
    eliminados.length ? eliminados.slice(0,30).map(i=>i.codigo) : null
  );

  // 9. Sandbox — comprueba la ruta activa y lee ambos documentos sin escribir
  try {
    const sandboxMode = isSandboxMode();
    const expectedPath = sandboxMode ? 'sandbox_data' : 'data';
    const productionRef = fbCol('data', false);
    const sandboxRef = fbCol('data', true);
    const activePath = fbCol('data').path;
    const [productionMetaSnap, sandboxMetaSnap, productionSnap, sandboxSnap] = await Promise.all([
      productionRef.doc('meta').get(),
      sandboxRef.doc('meta').get(),
      productionRef.doc('main').get(),
      sandboxRef.doc('main').get(),
    ]);
    const productionMigrated = productionMetaSnap.exists &&
      Number(productionMetaSnap.data().inventoryStorageVersion) >= INVENTORY_STORAGE_VERSION;
    const sandboxMigrated = sandboxMetaSnap.exists &&
      Number(sandboxMetaSnap.data().inventoryStorageVersion) >= INVENTORY_STORAGE_VERSION;
    const sandboxInventorySnap = sandboxMigrated ? await fbCol('inventario', true).get() : null;
    const rutaCorrecta = productionRef.path === 'data' &&
      sandboxRef.path === 'sandbox_data' &&
      activePath === expectedPath &&
      productionRef.path !== sandboxRef.path;
    const cantidadSandbox = sandboxMigrated
      ? sandboxInventorySnap.size
      : sandboxSnap.exists ? Object.keys(sandboxSnap.data().inventario || {}).length : 0;
    const docsDesdeCache = (productionSnap.metadata && productionSnap.metadata.fromCache) ||
      (sandboxSnap.metadata && sandboxSnap.metadata.fromCache) ||
      (sandboxInventorySnap && sandboxInventorySnap.metadata.fromCache);
    const detalleSandbox = `fbCol("data", false) → ${productionRef.path}; ` +
      `fbCol("data", true) → ${sandboxRef.path}; ` +
      `modo actual (${sandboxMode ? 'Sandbox' : 'Producción'}) → ${activePath}. ` +
      `data/main: ${productionSnap.exists ? 'existe' : 'no existe'}; ` +
      `sandbox_data/main: ${sandboxSnap.exists ? 'existe' : 'no existe'}; ` +
      `sandbox_inventario: ${cantidadSandbox} artículos${sandboxMigrated ? ' (documentos separados)' : ' (esquema anterior)'}. ` +
      `${docsDesdeCache ? 'Lecturas desde caché local.' : 'Lecturas confirmadas con Firestore.'} ` +
      'Prueba de solo lectura: valida el ruteo, no ejecuta escrituras de prueba.';
    const estadoSandbox = !rutaCorrecta
      ? 'finding'
      : docsDesdeCache ? 'unverified' : 'incomplete';
    add('Ruta y datos de Sandbox', estadoSandbox, docsDesdeCache ? null : cantidadSandbox,
      detalleSandbox,
      rutaCorrecta
        ? docsDesdeCache
          ? solucionDatosNoVerificados
          : 'El ruteo coincide con ambos modos. La separación de escrituras debe validarse con una prueba controlada en Sandbox.'
        : `La ruta activa no coincide con el modo esperado (${expectedPath}); revisar fbCol antes de operar.`);
  } catch(e) {
    add('Ruta y datos de Sandbox', 'unverified', null,
      `No se pudieron leer ambas colecciones para comprobar el ruteo (${e.code || 'error de lectura'}).`,
      'Verificar permisos y conexión, y volver a ejecutar el diagnóstico.');
  }

  // 10. Reglas de integridad: artículos con umbral/stock no numéricos válidos
  const reglasIncumplidas = todos.filter(i =>
    !Number.isFinite(i.stockInicial) || !Number.isFinite(i.vendido) || !Number.isFinite(i.umbral) ||
    i.stockInicial < 0 || i.umbral < 0
  );
  add('Reglas de integridad numérica', estadoInventario(reglasIncumplidas.length > 0), reglasIncumplidas.length,
    prefijoDatos + (reglasIncumplidas.length
      ? `${reglasIncumplidas.slice(0,10).map(i=>i.codigo).join(', ')}${reglasIncumplidas.length > 10 ? ' (muestra de 10)' : ''}.`
      : 'Todos los valores numéricos son válidos.'),
    datosSincronizados
      ? 'Editar el artículo y corregir manualmente el campo inválido.'
      : solucionDatosNoVerificados);

  // 11. Modo actual según la configuración local
  add('Modo de trabajo actual', 'ok', null,
    isSandboxMode() ? 'Trabajando en Sandbox.' : 'Trabajando en Producción.',
    '—');

  const t1 = performance.now();
  const tiempoMs = Math.round(t1 - t0);

  _ultimoDiagnostico = { checks, fecha: new Date().toLocaleString('es-AR'), tiempoMs };
  renderDiagnostico(_ultimoDiagnostico);
  document.getElementById('diag-export-btn').disabled = false;
}

function renderDiagnostico(diag) {
  document.getElementById('diag-last-run').textContent = `Último diagnóstico: ${diag.fecha}`;
  document.getElementById('diag-exec-time').textContent = `Tiempo de ejecución: ${diag.tiempoMs} ms`;

  const summary = document.getElementById('diag-summary');
  summary.style.display = 'flex';
  summary.style.cssText = 'display:flex;gap:12px;flex-wrap:wrap;margin-bottom:1rem';
  const estadosResumen = [
    ['finding', 'Hallazgos'],
    ['ok', 'OK'],
    ['incomplete', 'Incompletos'],
    ['unverified', 'No verificados'],
    ['informative', 'Informativos'],
  ];
  summary.innerHTML = estadosResumen.map(([estado, etiqueta]) => {
    const meta = DIAG_STATUS[estado];
    const cantidad = diag.checks.filter(c => c.estado === estado).length;
    return `<div style="flex:1;min-width:120px;background:${meta.background};border-radius:var(--radius);padding:12px;text-align:center">
      <div style="font-size:24px;font-weight:600;color:${meta.text}">${cantidad}</div>
      <div style="font-size:11px;color:var(--text-secondary)">${etiqueta}</div>
    </div>`;
  }).join('');

  window._diagRestoreCodigos=[];
  document.getElementById('diag-results').innerHTML = diag.checks.map((c,checkIndex) => {
    const meta = DIAG_STATUS[c.estado] || DIAG_STATUS.unverified;
    window._diagRestoreCodigos[checkIndex]=c.restoreCodigos || [];
    return `
    <div style="border:1px solid var(--border);border-left:3px solid ${meta.color};border-radius:var(--radius);padding:.85rem 1rem;margin-bottom:8px">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
        <i class="ti ti-${meta.icon}" style="color:${meta.text}"></i>
        <strong style="font-size:13px">${esc(c.nombre)}</strong>
        <span style="font-size:10px;padding:2px 6px;border-radius:4px;background:${meta.background};color:${meta.text}">${meta.label}</span>
        ${c.cantidad !== null && c.cantidad !== undefined ? `<span style="margin-left:auto;font-size:12px;color:var(--text-secondary)">${c.cantidad}</span>` : ''}
      </div>
      <div style="font-size:12px;color:var(--text-secondary);margin-left:24px">${esc(c.detalle)}</div>
      ${!['ok', 'informative'].includes(c.estado) && c.solucion && c.solucion !== '—' ? `<div style="font-size:11px;color:var(--orange);margin-left:24px;margin-top:4px"><i class="ti ti-bulb"></i> ${esc(c.solucion)}</div>` : ''}
      ${c.restoreCodigos ? `<div style="margin-left:24px;margin-top:6px;display:flex;flex-wrap:wrap;gap:4px">
        ${c.restoreCodigos.map((cod,codIndex) => `<button onclick="restaurarArticulo(window._diagRestoreCodigos[${checkIndex}][${codIndex}])" style="font-size:10px;padding:2px 8px"><i class="ti ti-arrow-back-up"></i> ${esc(cod)}</button>`).join('')}
      </div>` : ''}
    </div>`;
  }).join('');
}

function renderDiagnosticoView() {
  if (_ultimoDiagnostico) renderDiagnostico(_ultimoDiagnostico);
}

function exportarDiagnostico() {
  if (!_ultimoDiagnostico) return;
  const data = _ultimoDiagnostico.checks.map(c => ({
    'Verificación': c.nombre, 'Estado': (DIAG_STATUS[c.estado] || DIAG_STATUS.unverified).label, 'Cantidad': c.cantidad,
    'Detalle': c.detalle, 'Solución sugerida': c.solucion,
  }));
  const ws = XLSX.utils.json_to_sheet(data);
  ws['!cols'] = [{wch:35},{wch:16},{wch:10},{wch:60},{wch:55}];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Diagnóstico');
  const fecha = new Date().toLocaleDateString('es-AR').replace(/\//g,'-');
  XLSX.writeFile(wb, `diagnostico-sistema-${fecha}.xlsx`);
}

renderDashboard();
