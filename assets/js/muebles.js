const MUEBLE_ESTADOS = Object.freeze({
  disponible: 'Disponible',
  entregado: 'Entregado',
  vendido: 'Vendido',
  reparacion: 'En reparación',
  no_disponible: 'No disponible',
});

const MUEBLE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

function mueblePorArticuloId(articuloId) {
  return (state.muebles || []).find(mueble => mueble.articuloId === articuloId);
}

function etiquetaEstadoMueble(estado) {
  return MUEBLE_ESTADOS[estado] || 'Estado desconocido';
}

function mueblesFiltrados(articulosPorId) {
  const muebles = state.muebles || [];
  const query = (document.getElementById('muebles-search').value || '').trim().toLowerCase();
  const filter = document.getElementById('muebles-filter').value;
  return muebles.filter(mueble => {
    if (filter === 'deleted' ? !mueble.eliminado : mueble.eliminado) return false;
    const articulo = articulosPorId.get(mueble.articuloId);
    const text = [articulo?.codigo || mueble.codigo, articulo?.nombre, mueble.modelo, mueble.material, mueble.color]
      .filter(Boolean).join(' ').toLowerCase();
    if (query && !text.includes(query)) return false;
    if (filter === 'deleted') return true;
    if (filter === 'available' && mueble.estado !== 'disponible') return false;
    if (filter === 'sold' && mueble.estado !== 'vendido') return false;
    if (filter === 'unavailable' && ['disponible', 'vendido'].includes(mueble.estado)) return false;
    return true;
  }).sort((a, b) => String(a.codigo || '').localeCompare(String(b.codigo || ''), 'es'));
}

function renderMuebles() {
  const tbody = document.getElementById('muebles-tbody');
  if (!tbody) return;

  const errorEl = document.getElementById('muebles-load-error');
  const loadError = state._mueblesLoadStatus === 'error';
  errorEl.style.display = loadError ? 'flex' : 'none';
  errorEl.textContent = loadError
    ? 'No se pudieron cargar las fichas de Muebles desde Firestore. Verificá permisos y conexión, y volvé a abrir la pestaña.'
    : '';

  const muebles = state.muebles || [];
  const articulosPorId = new Map(Object.values(state.inventario || {})
    .map(item => [item.articuloId, item]).filter(([articuloId]) => articuloId));
  const activos = muebles.filter(m => !m.eliminado);
  const disponibles = activos.filter(m => m.estado === 'disponible').length;
  const vendidos = activos.filter(m => m.estado === 'vendido').length;
  const noDisponibles = activos.length - disponibles - vendidos;
  document.getElementById('muebles-count-available').textContent = disponibles;
  document.getElementById('muebles-count-sold').textContent = vendidos;
  document.getElementById('muebles-count-unavailable').textContent = noDisponibles;

  const filtered = mueblesFiltrados(articulosPorId);

  if (!filtered.length) {
    const message = loadError
      ? 'No se pudo verificar el listado de muebles.'
      : document.getElementById('muebles-filter').value === 'deleted'
        ? 'No hay muebles eliminados.'
        : activos.length
        ? 'No hay muebles que coincidan con los filtros.'
        : muebles.some(mueble => mueble.eliminado)
          ? 'No hay muebles activos. Consultá “Eliminados” si querés restaurar alguno.'
          : 'Todavía no incorporaste muebles. Podés asociar artículos existentes desde “Incorporar artículo”.';
    tbody.innerHTML = `<tr><td colspan="7"><div class="empty"><i class="ti ti-armchair"></i>${esc(message)}</div></td></tr>`;
    return;
  }

  window._muebleArticuloPorIndice=[];
  tbody.innerHTML = filtered.map((mueble,index) => {
    window._muebleArticuloPorIndice[index]=mueble.articuloId;
    const articulo = articulosPorId.get(mueble.articuloId);
    const nombre = articulo?.nombre || mueble.nombre || 'Artículo no disponible';
    const medidas = [
      ['Alto', mueble.alto],
      ['Ancho', mueble.ancho],
      ['Prof.', mueble.profundidad],
    ].filter(([, value]) => value !== null && value !== undefined && value !== '')
      .map(([label, value]) => `${label} ${esc(value)} ${esc(mueble.unidad || 'cm')}`);
    const caracteristicas = [mueble.modelo, mueble.material, mueble.color].filter(Boolean).map(esc);
    const foto = mueble.imagenUrl
      ? `<img src="${esc(mueble.imagenUrl)}" alt="Foto de ${esc(nombre)}" class="mueble-thumbnail">`
      : '<span class="mueble-no-image"><i class="ti ti-photo"></i></span>';
    const ultimoMovimiento = resumenUltimoMovimientoMueble(mueble);
    const acciones = mueble.eliminado
      ? `<button class="btn-sm" onclick="restaurarMueble(window._muebleArticuloPorIndice[${index}])"><i class="ti ti-restore"></i> Restaurar</button>`
      : `<button class="btn-sm" onclick="abrirFormularioMueble(window._muebleArticuloPorIndice[${index}])"><i class="ti ti-edit"></i> Editar</button>
        <button class="btn-sm" style="color:var(--red-text)" onclick="eliminarMueble(window._muebleArticuloPorIndice[${index}])"><i class="ti ti-trash"></i> Eliminar</button>`;
    return `<tr>
      <td>${foto}</td>
      <td><strong>${esc(nombre)}</strong><div class="mueble-code">${esc(articulo?.codigo || mueble.codigo || '')}</div></td>
      <td><span class="badge ${mueble.estado === 'disponible' ? 'badge-ok' : mueble.estado === 'vendido' ? 'badge-out' : 'badge-low'}">${esc(etiquetaEstadoMueble(mueble.estado))}</span></td>
      <td>${medidas.length ? medidas.join('<br>') : '<span class="mueble-muted">Sin medidas</span>'}</td>
      <td>${caracteristicas.length ? caracteristicas.join(' · ') : '<span class="mueble-muted">—</span>'}</td>
      <td>${ultimoMovimiento}</td>
      <td>
        <button class="btn-sm" onclick="verHistorialMueble(window._muebleArticuloPorIndice[${index}])"><i class="ti ti-history"></i> Historial</button>
        ${acciones}
      </td>
    </tr>`;
  }).join('');
}

async function cambiarEliminadoMueble(articuloId, eliminado) {
  const mueble = mueblePorArticuloId(articuloId);
  if (!mueble) {
    showSyncStatus('⚠ No se encontró la ficha del mueble', 'error');
    return;
  }
  if (Boolean(mueble.eliminado) === eliminado) return;
  const articulo = state.inventario?.[mueble.codigo];
  const nombre = articulo?.nombre || mueble.nombre || mueble.codigo || 'Mueble';
  const accion = eliminado ? 'eliminar' : 'restaurar';
  const advertencia = eliminado
    ? 'Se ocultará de la lista activa. El artículo de inventario y el historial de movimientos se conservarán.'
    : 'Volverá a aparecer en la lista activa.';
  if (!confirm(`¿${eliminado ? 'Eliminar' : 'Restaurar'} "${nombre}"?\n\n${advertencia}`)) return;
  if (state._mueblesLoadStatus !== 'synced') {
    showSyncStatus('⚠ No se puede modificar: las fichas de Muebles no están sincronizadas', 'error');
    return;
  }

  const user = window._currentUser || { name: 'Sistema' };
  const now = new Date().toISOString();
  const ref = fbCol('muebles').doc(articuloId);
  showSyncStatus(`${eliminado ? 'Eliminando' : 'Restaurando'} mueble…`, 'loading');
  try {
    await fbDb.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists) throw new Error('La ficha del mueble ya no existe.');
      if (Boolean(snapshot.data().eliminado) === eliminado) {
        throw new Error(eliminado
          ? 'Este mueble ya fue eliminado por otro usuario.'
          : 'Este mueble ya fue restaurado por otro usuario.');
      }
      tx.update(ref, {
        eliminado,
        ...(eliminado ? { eliminadoEn: now, eliminadoPor: user.name } : {
          restauradoEn: now,
          restauradoPor: user.name,
        }),
        updatedAt: now,
        updatedBy: user.name,
      });
    });
    Object.assign(mueble, {
      eliminado,
      ...(eliminado ? { eliminadoEn: now, eliminadoPor: user.name } : {
        restauradoEn: now,
        restauradoPor: user.name,
      }),
      updatedAt: now,
      updatedBy: user.name,
    });
    renderMuebles();
    showSyncStatus(`Mueble ${eliminado ? 'eliminado' : 'restaurado'} ✓`, 'ok');
  } catch(e) {
    showSyncStatus(`⚠ No se pudo ${accion} el mueble`, 'error');
    console.error(`[muebles] No se pudo ${accion} el mueble:`, e.code, e.message);
    alert(`No se pudo ${accion} el mueble: ${e.message}`);
  }
}

function eliminarMueble(articuloId) {
  return cambiarEliminadoMueble(articuloId, true);
}

function restaurarMueble(articuloId) {
  return cambiarEliminadoMueble(articuloId, false);
}

function abrirFormularioMueble(articuloId = '') {
  if (state._mueblesLoadStatus !== 'synced') {
    mostrarErrorFormularioMueble('Esperá a que las fichas de Muebles terminen de cargar y volvé a intentar.');
    return;
  }
  const editor = document.getElementById('mueble-editor');
  const editId = document.getElementById('mueble-edit-id');
  const select = document.getElementById('mueble-articulo-select');
  const current = articuloId ? mueblePorArticuloId(articuloId) : null;
  const linked = document.getElementById('mueble-linked-article');
  const search = document.getElementById('mueble-articulo-search');
  const candidates = (current
    ? Object.values(state.inventario || {})
    : inventarioActivo()
  ).filter(item => current
    ? item.articuloId === articuloId
    : !mueblePorArticuloId(item.articuloId)
  );

  if (articuloId && !current) {
    mostrarErrorFormularioMueble('No se encontró la ficha del mueble que querés editar.');
    return;
  }
  if (!candidates.length) {
    mostrarErrorFormularioMueble('No hay artículos disponibles para incorporar como mueble. Primero agregá el artículo a la Base de datos.');
    return;
  }

  editId.value = current?.articuloId || '';
  select.innerHTML = `<option value="">Seleccioná un artículo…</option>${candidates.map(item => {
    const text = `${item.codigo || ''} ${item.nombre || ''}`;
    return `<option value="${esc(item.articuloId)}" data-search="${esc(normalizarBusquedaArticulo(text))}">${esc(item.codigo || '')} — ${esc(item.nombre || '')}</option>`;
  }).join('')}`;
  search.value = '';
  document.getElementById('mueble-articulo-search-group').style.display = current ? 'none' : '';
  select.disabled = Boolean(current);
  select.value = current?.articuloId || '';
  filtrarArticulosMueble();
  linked.style.display = current ? 'block' : 'none';
  linked.textContent = current ? `Vinculado a ${current.codigo}` : '';
  document.getElementById('mueble-editor-title').textContent = current ? 'Editar ficha del mueble' : 'Incorporar mueble';
  const estadoSelect = document.getElementById('mueble-estado');
  estadoSelect.value = current?.estado || 'disponible';
  estadoSelect.disabled = Boolean(current);
  document.getElementById('mueble-status-note').style.display = current ? 'block' : 'none';
  document.getElementById('mueble-unidad').value = current?.unidad || 'cm';
  document.getElementById('mueble-alto').value = current?.alto ?? '';
  document.getElementById('mueble-ancho').value = current?.ancho ?? '';
  document.getElementById('mueble-profundidad').value = current?.profundidad ?? '';
  document.getElementById('mueble-modelo').value = current?.modelo || '';
  document.getElementById('mueble-material').value = current?.material || '';
  document.getElementById('mueble-color').value = current?.color || '';
  document.getElementById('mueble-notas').value = current?.notas || '';
  document.getElementById('mueble-image').value = '';
  const preview = document.getElementById('mueble-image-preview');
  preview.src = current?.imagenUrl || '';
  preview.style.display = current?.imagenUrl ? 'block' : 'none';
  ocultarErrorFormularioMueble();
  editor.style.display = 'block';
  editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function normalizarBusquedaArticulo(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('es')
    .trim();
}

function filtrarArticulosMueble() {
  const search = document.getElementById('mueble-articulo-search');
  const select = document.getElementById('mueble-articulo-select');
  if (!search || !select) return;
  const query = normalizarBusquedaArticulo(search.value);
  let matches = 0;
  let selectedHidden = false;
  Array.from(select.options).slice(1).forEach(option => {
    const visible = !query || (option.dataset.search || '').includes(query);
    option.hidden = !visible;
    if (visible) matches++;
    if (!visible && option.selected) selectedHidden = true;
  });
  if (selectedHidden) select.value = '';
  select.options[0].textContent = query && !matches
    ? 'No hay artículos que coincidan'
    : 'Seleccioná un artículo…';
}

function cerrarFormularioMueble() {
  document.getElementById('mueble-editor').style.display = 'none';
  document.getElementById('mueble-image').value = '';
  ocultarErrorFormularioMueble();
}

function mostrarErrorFormularioMueble(message) {
  const error = document.getElementById('mueble-form-error');
  error.textContent = message;
  error.style.display = 'flex';
  document.getElementById('mueble-editor').style.display = 'block';
}

function ocultarErrorFormularioMueble() {
  const error = document.getElementById('mueble-form-error');
  error.textContent = '';
  error.style.display = 'none';
}

function leerMedidaMueble(id, label) {
  const value = document.getElementById(id).value.trim();
  if (!value) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${label} debe ser un número igual o mayor que cero.`);
  }
  return parsed;
}

async function guardarMueble() {
  const saveButton = document.getElementById('mueble-save-btn');
  if (saveButton.disabled) return;
  ocultarErrorFormularioMueble();
  if (state._mueblesLoadStatus !== 'synced') {
    mostrarErrorFormularioMueble('No se puede guardar hasta confirmar que las fichas existentes cargaron correctamente.');
    return;
  }

  const articuloId = document.getElementById('mueble-edit-id').value ||
    document.getElementById('mueble-articulo-select').value;
  if (!articuloId) {
    mostrarErrorFormularioMueble('Buscá y seleccioná un artículo de la lista.');
    return;
  }
  const articulo = Object.values(state.inventario || {}).find(item => item.articuloId === articuloId);
  const existing = mueblePorArticuloId(articuloId);
  const editing = Boolean(document.getElementById('mueble-edit-id').value);
  if (!articulo || (!editing && articulo.eliminado)) {
    mostrarErrorFormularioMueble('El artículo vinculado ya no está disponible en la Base de datos.');
    return;
  }
  if (!editing && existing) {
    mostrarErrorFormularioMueble('Este artículo ya está incorporado en Muebles.');
    return;
  }

  let alto, ancho, profundidad;
  try {
    alto = leerMedidaMueble('mueble-alto', 'Alto');
    ancho = leerMedidaMueble('mueble-ancho', 'Ancho');
    profundidad = leerMedidaMueble('mueble-profundidad', 'Profundidad');
  } catch(e) {
    mostrarErrorFormularioMueble(e.message);
    return;
  }

  const imageFile = document.getElementById('mueble-image').files[0] || null;
  if (imageFile && !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(imageFile.type)) {
    mostrarErrorFormularioMueble('Usá una imagen JPG, PNG, WebP o GIF.');
    return;
  }
  if (imageFile && imageFile.size > MUEBLE_IMAGE_MAX_BYTES) {
    mostrarErrorFormularioMueble('La imagen supera el límite de 5 MB.');
    return;
  }
  const estado = document.getElementById('mueble-estado').value;
  if (!Object.prototype.hasOwnProperty.call(MUEBLE_ESTADOS, estado)) {
    mostrarErrorFormularioMueble('Seleccioná un estado válido.');
    return;
  }

  saveButton.disabled = true;
  showSyncStatus('Guardando ficha del mueble…', 'loading');
  try {
    let imagenUrl = existing?.imagenUrl || '';
    let imagenPath = existing?.imagenPath || '';
    if (imageFile) {
      const modo = isSandboxMode() ? 'sandbox' : 'production';
      const filename = imageFile.name.replace(/[^\w.-]/g, '_');
      imagenPath = `${modo}/muebles/${articuloId}/${Date.now()}_${filename}`;
      const uploaded = await fbStorage.ref().child(imagenPath).put(imageFile, {
        contentType: imageFile.type,
      });
      imagenUrl = await uploaded.ref.getDownloadURL();
    }

    const user = window._currentUser || { name: 'Sistema', email: '' };
    const now = new Date().toISOString();
    const data = {
      articuloId,
      codigo: articulo.codigo,
      nombre: articulo.nombre,
      estado,
      alto,
      ancho,
      profundidad,
      unidad: document.getElementById('mueble-unidad').value,
      modelo: document.getElementById('mueble-modelo').value.trim(),
      material: document.getElementById('mueble-material').value.trim(),
      color: document.getElementById('mueble-color').value.trim(),
      notas: document.getElementById('mueble-notas').value.trim(),
      imagenUrl,
      imagenPath,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      updatedBy: user.name,
    };
    const ref = fbCol('muebles').doc(articuloId);
    await fbDb.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (existing) {
        if (!snap.exists || snap.data().updatedAt !== existing.updatedAt) {
          const error = new Error('La ficha cambió desde que la abriste. Recargá la pestaña antes de editarla.');
          error.code = 'mueble-edit-conflict';
          throw error;
        }
      } else if (snap.exists) {
        const error = new Error('Otro usuario ya incorporó este artículo como mueble.');
        error.code = 'mueble-already-exists';
        throw error;
      }
      tx.set(ref, data);
    });

    const index = (state.muebles || []).findIndex(mueble => mueble.articuloId === articuloId);
    const saved = { id: articuloId, ...data };
    if (index >= 0) state.muebles[index] = saved;
    else state.muebles.push(saved);
    state._mueblesLoadStatus = 'synced';
    showSyncStatus('Ficha guardada ✓', 'ok');
    cerrarFormularioMueble();
    renderMuebles();
  } catch(e) {
    showSyncStatus('⚠ No se pudo guardar la ficha del mueble', 'error');
    console.error('[muebles] Error al guardar ficha:', e.code, e.message);
    mostrarErrorFormularioMueble(e.message || 'Ocurrió un error al guardar la ficha.');
  } finally {
    saveButton.disabled = false;
  }
}

document.getElementById('mueble-image')?.addEventListener('change', event => {
  const file = event.target.files[0];
  const preview = document.getElementById('mueble-image-preview');
  if (!file) return;
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.type) || file.size > MUEBLE_IMAGE_MAX_BYTES) return;
  preview.src = URL.createObjectURL(file);
  preview.style.display = 'block';
});

const MUEBLE_MOVIMIENTO_LABELS = Object.freeze({
  entrega: 'Entregado',
  devolucion: 'Devuelto',
  venta_manual: 'Vendido manualmente',
  cambio_estado: 'Cambio de estado',
  nota: 'Nota / ubicación',
  venta_importada: 'Venta (importación)',
  nota_debito: 'Nota de débito (sin cambio de estado)',
  comprobante_importado: 'Comprobante importado (sin cambio de estado)',
});

function fechaMovimientoMueble(fecha) {
  const value = String(fecha || '');
  const isoDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return isoDate ? `${isoDate[3]}/${isoDate[2]}/${isoDate[1]}` : value || '—';
}

function resumenUltimoMovimientoMueble(mueble) {
  if (!mueble.ultimoMovimientoId) return '<span class="mueble-muted">Sin movimientos</span>';
  const movimiento = state.muebleUltimosMovimientos?.[mueble.articuloId];
  if (movimiento?.error || (movimiento && movimiento.id !== mueble.ultimoMovimientoId)) {
    return '<span class="mueble-last-movement-error">No se pudo cargar</span>';
  }
  if (!movimiento) {
    return `<span class="mueble-muted">${state._muebleUltimosMovimientosLoading ? 'Cargando…' : 'No disponible'}</span>`;
  }
  const tipo = MUEBLE_MOVIMIENTO_LABELS[movimiento.tipo] || movimiento.tipo || 'Movimiento';
  const cliente = [movimiento.clienteNumero, movimiento.clienteNombre].filter(Boolean).join(' · ');
  const detalle = [cliente, movimiento.destino, movimiento.observacion].filter(Boolean).join(' · ');
  const anulado = movimiento.anulado ? ' · Anulado' : '';
  return `<div class="mueble-last-movement">
    <strong>${esc(tipo)}${esc(anulado)}</strong>
    <span>${esc(fechaMovimientoMueble(movimiento.fecha))}</span>
    ${detalle ? `<span class="mueble-muted">${esc(detalle)}</span>` : ''}
  </div>`;
}

async function refrescarUltimoMovimientoMueble(articuloId, render = true) {
  const mueble = mueblePorArticuloId(articuloId);
  if (!mueble) return;
  state.muebleUltimosMovimientos ||= {};
  const movimientoId = mueble.ultimoMovimientoId;
  if (!movimientoId) {
    delete state.muebleUltimosMovimientos[articuloId];
    if (render) renderMuebles();
    return;
  }
  try {
    const snapshot = await fbCol('mueblesMovimientos').doc(movimientoId).get();
    const actual = mueblePorArticuloId(articuloId);
    if (!actual || actual.ultimoMovimientoId !== movimientoId) return;
    if (!snapshot.exists || snapshot.data().articuloId !== articuloId) {
      throw new Error(`El movimiento ${movimientoId} no pertenece a la ficha ${articuloId} o no existe.`);
    }
    state.muebleUltimosMovimientos[articuloId] = { id: snapshot.id, ...snapshot.data() };
  } catch(e) {
    const actual = mueblePorArticuloId(articuloId);
    if (actual?.ultimoMovimientoId === movimientoId) {
      state.muebleUltimosMovimientos[articuloId] = { id: movimientoId, error: true };
      console.error('[muebles] No se pudo cargar el último movimiento:', e.code, e.message);
    }
  }
  if (render) renderMuebles();
}

async function cargarUltimosMovimientosMuebles() {
  if (state._mueblesLoadStatus !== 'synced' || state._muebleUltimosMovimientosLoading) return;
  state._muebleUltimosMovimientosLoading = true;
  renderMuebles();
  try {
    const muebles = (state.muebles || []).filter(mueble => mueble.ultimoMovimientoId);
    for (let inicio = 0; inicio < muebles.length; inicio += 20) {
      await Promise.all(muebles.slice(inicio, inicio + 20).map(mueble =>
        refrescarUltimoMovimientoMueble(mueble.articuloId, false)
      ));
    }
  } finally {
    state._muebleUltimosMovimientosLoading = false;
    renderMuebles();
  }
}

function ventaMuebleId(venta, articuloId) {
  const tipo = String(venta.tipocomp || 'FAC').trim().toUpperCase();
  const origen = venta.numComp
    ? [tipo, venta.fecha || '', venta.numComp, venta.clienteNumero || '']
    : [venta._batchId || '', venta._id || ''];
  return `venta_${encodeURIComponent(articuloId)}_${encodeURIComponent(JSON.stringify(origen))}`;
}

function estadoDeVentaMueble(venta, estadoActual) {
  const tipo = String(venta.tipocomp || 'FAC').trim().toUpperCase();
  if (tipo === 'NCV') return { tipo: 'devolucion', estado: 'disponible' };
  if (tipo === 'NDV') return { tipo: 'nota_debito', estado: estadoActual };
  if (tipo === 'FAC') return { tipo: 'entrega', estado: 'entregado' };
  return { tipo: 'comprobante_importado', estado: estadoActual };
}

function articuloIdDeVentaMueble(venta) {
  if (venta.articuloId) return venta.articuloId;
  const item = state.inventario?.[venta.codigo];
  return item?.articuloId || '';
}

async function estadoPrevioActivoMueble(tx, movimiento) {
  let movimientoId = movimiento.movimientoAnteriorId || null;
  let estado = movimiento.estadoAnterior;
  const visitados = new Set();
  while (movimientoId) {
    if (visitados.has(movimientoId) || visitados.size >= 100) {
      throw new Error('La cadena de movimientos del mueble no es válida.');
    }
    visitados.add(movimientoId);
    const snapshot = await tx.get(fbCol('mueblesMovimientos').doc(movimientoId));
    if (!snapshot.exists) return { estado, movimientoId: null };
    const previo = snapshot.data();
    if (!previo.anulado) {
      return { estado: previo.estadoNuevo || estado, movimientoId: snapshot.id };
    }
    estado = previo.estadoAnterior || estado;
    movimientoId = previo.movimientoAnteriorId || null;
  }
  return { estado, movimientoId: null };
}

function mostrarErrorHistorialMueble(message) {
  const error = document.getElementById('mueble-history-error');
  error.textContent = message;
  error.style.display = 'flex';
}

function limpiarErrorHistorialMueble() {
  const error = document.getElementById('mueble-history-error');
  error.textContent = '';
  error.style.display = 'none';
}

function renderHistorialMueble() {
  const tbody = document.getElementById('mueble-history-tbody');
  const movimientos = [...(state.muebleMovimientos || [])]
    .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  if (!movimientos.length) {
    tbody.innerHTML = '<tr><td colspan="5"><div class="empty">Todavía no hay movimientos registrados para este mueble.</div></td></tr>';
    return;
  }
  tbody.innerHTML = movimientos.map(movimiento => {
    const estados = movimiento.estadoAnterior === movimiento.estadoNuevo
      ? etiquetaEstadoMueble(movimiento.estadoNuevo)
      : `${etiquetaEstadoMueble(movimiento.estadoAnterior)} → ${etiquetaEstadoMueble(movimiento.estadoNuevo)}`;
    const cliente = [movimiento.clienteNumero, movimiento.clienteNombre].filter(Boolean).join(' · ');
    const detalle = [movimiento.destino, movimiento.observacion].filter(Boolean).join(' · ');
    const anulacion = movimiento.anulado ? ' <span class="mueble-muted">(anulado)</span>' : '';
    return `<tr>
      <td>${esc(fechaMovimientoMueble(movimiento.fecha))}</td>
      <td>${esc(MUEBLE_MOVIMIENTO_LABELS[movimiento.tipo] || movimiento.tipo || 'Movimiento')}${anulacion}</td>
      <td>${esc(estados)}</td>
      <td>${esc(cliente || '—')}</td>
      <td>${esc(detalle || '—')}</td>
    </tr>`;
  }).join('');
}

async function verHistorialMueble(articuloId) {
  const mueble = mueblePorArticuloId(articuloId);
  if (!mueble) {
    showSyncStatus('⚠ No se encontró la ficha del mueble', 'error');
    return;
  }
  state.muebleHistorialActivoId = articuloId;
  document.getElementById('mueble-history').style.display = 'block';
  document.getElementById('mueble-history-title').textContent = `${mueble.codigo || ''} — ${mueble.nombre || ''}`;
  document.getElementById('mueble-history-tbody').innerHTML = '<tr><td colspan="5"><div class="empty">Cargando historial…</div></td></tr>';
  limpiarErrorHistorialMueble();
  document.getElementById('mueble-event-date').value = new Date().toISOString().slice(0, 10);
  document.getElementById('mueble-event-client-number').value = '';
  document.getElementById('mueble-event-client-name').value = '';
  document.getElementById('mueble-event-destination').value = '';
  document.getElementById('mueble-event-notes').value = '';
  document.getElementById('mueble-event-type').value = 'entrega';
  document.getElementById('mueble-event-state').value = mueble.estado;
  actualizarFormularioMovimientoMueble();
  document.getElementById('mueble-event-save').disabled = true;
  document.getElementById('mueble-history').scrollIntoView({ behavior: 'smooth', block: 'start' });
  try {
    const snapshot = await fbCol('mueblesMovimientos')
      .where('articuloId', '==', articuloId)
      .get();
    if (state.muebleHistorialActivoId !== articuloId) return;
    state.muebleMovimientos = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    document.getElementById('mueble-event-save').disabled = false;
    renderHistorialMueble();
  } catch(e) {
    if (state.muebleHistorialActivoId !== articuloId) return;
    state.muebleMovimientos = [];
    mostrarErrorHistorialMueble('No se pudo cargar el historial. Verificá los permisos y la conexión, y volvé a intentar.');
    document.getElementById('mueble-history-tbody').innerHTML = '<tr><td colspan="5"><div class="empty">No se pudo cargar el historial.</div></td></tr>';
    console.error('[muebles] No se pudo cargar el historial:', e.code, e.message);
  }
}

function cerrarHistorialMueble() {
  state.muebleHistorialActivoId = null;
  state.muebleMovimientos = [];
  document.getElementById('mueble-history').style.display = 'none';
  limpiarErrorHistorialMueble();
}

function actualizarFormularioMovimientoMueble() {
  const tipo = document.getElementById('mueble-event-type').value;
  document.getElementById('mueble-event-state-group').style.display =
    tipo === 'cambio_estado' ? '' : 'none';
}

async function registrarMovimientoManualMueble() {
  const button = document.getElementById('mueble-event-save');
  if (button.disabled) return;
  limpiarErrorHistorialMueble();
  const articuloId = state.muebleHistorialActivoId;
  const mueble = mueblePorArticuloId(articuloId);
  const fecha = document.getElementById('mueble-event-date').value;
  const tipoSeleccionado = document.getElementById('mueble-event-type').value;
  if (!mueble) return mostrarErrorHistorialMueble('La ficha del mueble ya no está disponible.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return mostrarErrorHistorialMueble('Ingresá una fecha válida.');

  const transiciones = {
    entrega: { tipo: 'entrega', estado: 'entregado' },
    devolucion: { tipo: 'devolucion', estado: 'disponible' },
    venta_manual: { tipo: 'venta_manual', estado: 'vendido' },
    nota: { tipo: 'nota', estado: mueble.estado },
  };
  let movimiento = transiciones[tipoSeleccionado];
  if (tipoSeleccionado === 'cambio_estado') {
    const estado = document.getElementById('mueble-event-state').value;
    if (!Object.prototype.hasOwnProperty.call(MUEBLE_ESTADOS, estado)) {
      return mostrarErrorHistorialMueble('Seleccioná un estado válido.');
    }
    movimiento = { tipo: 'cambio_estado', estado };
  }
  if (!movimiento) return mostrarErrorHistorialMueble('Seleccioná un tipo de movimiento válido.');

  button.disabled = true;
  try {
    const user = window._currentUser || { name: 'Sistema', email: '' };
    const refMueble = fbCol('muebles').doc(articuloId);
    const refMovimiento = fbCol('mueblesMovimientos').doc();
    const snapshot = await fbDb.runTransaction(async tx => {
      const snap = await tx.get(refMueble);
      if (!snap.exists) throw new Error('La ficha del mueble ya no existe.');
      const actual = snap.data();
      const now = new Date().toISOString();
      const data = {
        articuloId,
        codigo: actual.codigo || mueble.codigo || '',
        tipo: movimiento.tipo,
        fecha,
        estadoAnterior: actual.estado,
        estadoNuevo: movimiento.estado,
        movimientoAnteriorId: actual.ultimoMovimientoId || null,
        clienteNumero: document.getElementById('mueble-event-client-number').value.trim(),
        clienteNombre: document.getElementById('mueble-event-client-name').value.trim(),
        destino: document.getElementById('mueble-event-destination').value.trim(),
        observacion: document.getElementById('mueble-event-notes').value.trim(),
        origen: 'manual',
        usuario: user.name,
        email: user.email || '',
        ts: Date.now(),
        createdAt: now,
      };
      tx.set(refMovimiento, data);
      tx.update(refMueble, {
        estado: movimiento.estado,
        ultimoMovimientoId: refMovimiento.id,
        updatedAt: now,
        updatedBy: user.name,
      });
      return { data, actual };
    });

    Object.assign(mueble, {
      estado: snapshot.data.estadoNuevo,
      ultimoMovimientoId: refMovimiento.id,
      updatedAt: snapshot.data.createdAt,
      updatedBy: window._currentUser?.name || 'Sistema',
    });
    state.muebleUltimosMovimientos[articuloId] = { id: refMovimiento.id, ...snapshot.data };
    if (state.muebleHistorialActivoId === articuloId) {
      state.muebleMovimientos.unshift({ id: refMovimiento.id, ...snapshot.data });
      renderHistorialMueble();
    }
    renderMuebles();
    showSyncStatus('Movimiento registrado ✓', 'ok');
  } catch(e) {
    mostrarErrorHistorialMueble(e.message || 'No se pudo registrar el movimiento.');
    showSyncStatus('⚠ No se pudo registrar el movimiento', 'error');
    console.error('[muebles] Error al registrar movimiento:', e.code, e.message);
  } finally {
    button.disabled = false;
  }
}

async function registrarMovimientoVentaMueble(venta) {
  const articuloId = articuloIdDeVentaMueble(venta);
  if (!articuloId || !(Number(venta.cantidad) > 0)) return true;
  const refMueble = fbCol('muebles').doc(articuloId);
  const refMovimiento = fbCol('mueblesMovimientos').doc(ventaMuebleId(venta, articuloId));
  const user = window._currentUser || { name: 'Sistema', email: '' };
  try {
    const resultado = await fbDb.runTransaction(async tx => {
      const [muebleSnap, movimientoSnap] = await Promise.all([
        tx.get(refMueble),
        tx.get(refMovimiento),
      ]);
      if (!muebleSnap.exists || movimientoSnap.exists) return null;
      const mueble = muebleSnap.data();
      const estado = estadoDeVentaMueble(venta, mueble.estado);
      const now = new Date().toISOString();
      const data = {
        articuloId,
        codigo: mueble.codigo || venta.codigo || '',
        tipo: estado.tipo,
        fecha: venta.fecha || now.slice(0, 10),
        estadoAnterior: mueble.estado,
        estadoNuevo: estado.estado,
        movimientoAnteriorId: mueble.ultimoMovimientoId || null,
        clienteNumero: venta.clienteNumero || '',
        clienteNombre: venta.cliente || '',
        destino: '',
        observacion: [venta.tipocomp, venta.numComp && `Comprobante ${venta.numComp}`]
          .filter(Boolean).join(' · '),
        cantidad: Number(venta.cantidad) || 0,
        comprobante: venta.numComp || '',
        origen: 'venta_importada',
        referenciaOrigen: venta._id || '',
        usuario: user.name,
        email: user.email || '',
        ts: Date.now(),
        createdAt: now,
        anulado: false,
      };
      tx.set(refMovimiento, data);
      tx.update(refMueble, {
        estado: estado.estado,
        ultimoMovimientoId: refMovimiento.id,
        updatedAt: now,
        updatedBy: user.name,
      });
      return { data, estado: estado.estado, updatedAt: now };
    });
    if (!resultado) return true;
    const muebleLocal = mueblePorArticuloId(articuloId);
    if (muebleLocal) Object.assign(muebleLocal, {
      estado: resultado.estado,
      ultimoMovimientoId: refMovimiento.id,
      updatedAt: resultado.updatedAt,
      updatedBy: user.name,
    });
    state.muebleUltimosMovimientos ||= {};
    state.muebleUltimosMovimientos[articuloId] = { id: refMovimiento.id, ...resultado.data };
    if (state.muebleHistorialActivoId === articuloId) {
      state.muebleMovimientos.unshift({ id: refMovimiento.id, ...resultado.data });
      renderHistorialMueble();
    }
    return true;
  } catch(e) {
    console.error('[muebles] No se pudo registrar el movimiento de venta:', e.code, e.message);
    return false;
  }
}

async function registrarVentasImportadasMuebles(ventas) {
  const porArticulo = new Map();
  ventas.forEach(venta => {
    const articuloId = articuloIdDeVentaMueble(venta);
    if (!articuloId) return;
    if (!porArticulo.has(articuloId)) porArticulo.set(articuloId, []);
    porArticulo.get(articuloId).push(venta);
  });
  const grupos = [...porArticulo.values()];
  let guardados = true;
  for (let inicio = 0; inicio < grupos.length; inicio += 20) {
    const resultados = await Promise.all(grupos.slice(inicio, inicio + 20).map(async grupo => {
      for (const venta of grupo) {
        if (!await registrarMovimientoVentaMueble(venta)) return false;
      }
      return true;
    }));
    if (resultados.includes(false)) guardados = false;
  }
  return guardados;
}

async function anularMovimientoVentaMueble(venta, motivo) {
  const articuloId = articuloIdDeVentaMueble(venta);
  if (!articuloId) return true;
  const eventRef = fbCol('mueblesMovimientos').doc(ventaMuebleId(venta, articuloId));
  const muebleRef = fbCol('muebles').doc(articuloId);
  const user = window._currentUser || { name: 'Sistema', email: '' };
  try {
    const resultado = await fbDb.runTransaction(async tx => {
      const [eventSnap, muebleSnap] = await Promise.all([
        tx.get(eventRef),
        tx.get(muebleRef),
      ]);
      if (!eventSnap.exists || eventSnap.data().anulado) return null;
      const event = eventSnap.data();
      const actual = muebleSnap.exists ? muebleSnap.data() : null;
      const restaurar = actual?.ultimoMovimientoId === eventSnap.id;
      const estadoPrevio = restaurar && actual
        ? await estadoPrevioActivoMueble(tx, event)
        : null;
      const now = new Date().toISOString();
      tx.update(eventRef, {
        anulado: true,
        anuladoEn: now,
        anuladoPor: user.name,
        motivoAnulacion: motivo,
        estadoRevertido: restaurar,
      });
      if (restaurar && actual) {
        tx.update(muebleRef, {
          estado: estadoPrevio.estado,
          ultimoMovimientoId: estadoPrevio.movimientoId,
          updatedAt: now,
          updatedBy: user.name,
        });
      }
      return restaurar && actual
        ? { ...estadoPrevio, updatedAt: now }
        : null;
    });
    const localEvent = (state.muebleMovimientos || []).find(item => item.id === eventRef.id);
    if (localEvent) Object.assign(localEvent, { anulado: true, motivoAnulacion: motivo });
    if (resultado) {
      const muebleLocal = mueblePorArticuloId(articuloId);
      if (muebleLocal) Object.assign(muebleLocal, {
        estado: resultado.estado,
        ultimoMovimientoId: resultado.movimientoId,
        updatedAt: resultado.updatedAt,
        updatedBy: user.name,
      });
      await refrescarUltimoMovimientoMueble(articuloId, false);
      renderMuebles();
    }
    if (state.muebleHistorialActivoId === articuloId) renderHistorialMueble();
    return true;
  } catch(e) {
    console.error('[muebles] No se pudo anular el movimiento de venta:', e.code, e.message);
    return false;
  }
}

async function actualizarMovimientoVentaMueble(ventaAnterior, ventaNueva) {
  const articuloId = articuloIdDeVentaMueble(ventaAnterior);
  if (!articuloId || articuloId !== articuloIdDeVentaMueble(ventaNueva)) return false;
  const refMueble = fbCol('muebles').doc(articuloId);
  const refMovimiento = fbCol('mueblesMovimientos').doc(ventaMuebleId(ventaAnterior, articuloId));
  const user = window._currentUser || { name: 'Sistema', email: '' };
  try {
    const resultado = await fbDb.runTransaction(async tx => {
      const [muebleSnap, eventSnap] = await Promise.all([
        tx.get(refMueble),
        tx.get(refMovimiento),
      ]);
      if (!muebleSnap.exists) return { recrear: false };
      if (!eventSnap.exists || eventSnap.data().anulado) return { recrear: true };
      const event = eventSnap.data();
      const actual = muebleSnap.data();
      const esUltimo = actual.ultimoMovimientoId === eventSnap.id;
      const estadoPrevio = esUltimo
        ? await estadoPrevioActivoMueble(tx, event)
        : null;
      const estadoNuevo = estadoDeVentaMueble(
        ventaNueva,
        esUltimo ? estadoPrevio.estado : actual.estado
      );
      const now = new Date().toISOString();
      tx.update(refMovimiento, {
        tipo: estadoNuevo.tipo,
        fecha: ventaNueva.fecha || event.fecha,
        ...(esUltimo ? {
          estadoAnterior: estadoPrevio.estado,
          movimientoAnteriorId: estadoPrevio.movimientoId,
        } : {}),
        estadoNuevo: esUltimo ? estadoNuevo.estado : event.estadoNuevo,
        clienteNumero: ventaNueva.clienteNumero || '',
        clienteNombre: ventaNueva.cliente || '',
        cantidad: Number(ventaNueva.cantidad) || 0,
        comprobante: ventaNueva.numComp || '',
        observacion: [ventaNueva.tipocomp, ventaNueva.numComp && `Comprobante ${ventaNueva.numComp}`]
          .filter(Boolean).join(' · '),
        editadoEn: now,
        editadoPor: user.name,
      });
      if (esUltimo) {
        tx.update(refMueble, {
          estado: estadoNuevo.estado,
          updatedAt: now,
          updatedBy: user.name,
        });
      }
      return esUltimo ? { estado: estadoNuevo.estado, updatedAt: now } : { estado: actual.estado };
    });
    if (resultado.recrear) {
      const anulada = await anularMovimientoVentaMueble(ventaAnterior, 'edicion');
      return anulada && registrarMovimientoVentaMueble(ventaNueva);
    }
    const muebleLocal = mueblePorArticuloId(articuloId);
    if (muebleLocal && resultado.estado) Object.assign(muebleLocal, {
      estado: resultado.estado,
      updatedAt: resultado.updatedAt || muebleLocal.updatedAt,
      updatedBy: user.name,
    });
    if (muebleLocal) await refrescarUltimoMovimientoMueble(articuloId, false);
    return true;
  } catch(e) {
    console.error('[muebles] No se pudo actualizar el movimiento de venta:', e.code, e.message);
    return false;
  }
}

async function sincronizarEdicionVentaMueble(ventaAnterior, ventaNueva) {
  const articuloAnterior = articuloIdDeVentaMueble(ventaAnterior);
  const articuloNuevo = articuloIdDeVentaMueble(ventaNueva);
  if (!(Number(ventaNueva.cantidad) > 0)) {
    return !articuloAnterior || anularMovimientoVentaMueble(ventaAnterior, 'edicion');
  }
  if (articuloAnterior && articuloAnterior === articuloNuevo &&
      ventaMuebleId(ventaAnterior, articuloAnterior) === ventaMuebleId(ventaNueva, articuloNuevo)) {
    return actualizarMovimientoVentaMueble(ventaAnterior, ventaNueva);
  }
  if (articuloAnterior && !await anularMovimientoVentaMueble(ventaAnterior, 'edicion')) return false;
  return registrarMovimientoVentaMueble(ventaNueva);
}

async function cargarMovimientosParaExportar(muebles) {
  const movimientos = [];
  for (let inicio = 0; inicio < muebles.length; inicio += 20) {
    const grupo = muebles.slice(inicio, inicio + 20);
    const resultados = await Promise.all(grupo.map(async mueble => {
      const snapshot = await fbCol('mueblesMovimientos')
        .where('articuloId', '==', mueble.articuloId)
        .get();
      return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    }));
    resultados.forEach(items => movimientos.push(...items));
  }
  return movimientos.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
}

function agruparMovimientosPorArticulo(movimientos) {
  const grupos = new Map();
  movimientos.forEach(movimiento => {
    if (!grupos.has(movimiento.articuloId)) grupos.set(movimiento.articuloId, []);
    grupos.get(movimiento.articuloId).push(movimiento);
  });
  return grupos;
}

function filaMovimientoExportado(movimiento, mueble) {
  return [
    mueble.codigo || '',
    mueble.nombre || '',
    fechaMovimientoMueble(movimiento.fecha),
    MUEBLE_MOVIMIENTO_LABELS[movimiento.tipo] || movimiento.tipo || 'Movimiento',
    etiquetaEstadoMueble(movimiento.estadoAnterior),
    etiquetaEstadoMueble(movimiento.estadoNuevo),
    movimiento.clienteNumero || '',
    movimiento.clienteNombre || '',
    movimiento.destino || '',
    movimiento.observacion || '',
    movimiento.comprobante || '',
    Number(movimiento.cantidad) || '',
    movimiento.origen || '',
    movimiento.usuario || '',
    movimiento.anulado ? 'Sí' : 'No',
  ];
}

async function exportarMueblesExcel() {
  if (state._mueblesLoadStatus !== 'synced') {
    showSyncStatus('⚠ No se puede exportar: las fichas de Muebles no están sincronizadas', 'error');
    return;
  }
  if (typeof XLSX === 'undefined') {
    showSyncStatus('⚠ No se pudo cargar el módulo de exportación Excel', 'error');
    return;
  }
  const articulosPorId = new Map(Object.values(state.inventario || {})
    .map(item => [item.articuloId, item]).filter(([articuloId]) => articuloId));
  const muebles = mueblesFiltrados(articulosPorId);
  if (!muebles.length) {
    alert('No hay muebles que coincidan con los filtros actuales para exportar.');
    return;
  }

  const button = document.getElementById('mueble-export-xlsx');
  button.disabled = true;
  showSyncStatus('Preparando Excel de muebles e historial…', 'loading');
  try {
    const movimientos = await cargarMovimientosParaExportar(muebles);
    const filasMuebles = muebles.map(mueble => {
      const articulo = articulosPorId.get(mueble.articuloId);
      return [
        articulo?.articuloId || mueble.articuloId,
        articulo?.codigo || mueble.codigo || '',
        articulo?.nombre || mueble.nombre || '',
        etiquetaEstadoMueble(mueble.estado),
        mueble.alto ?? '',
        mueble.ancho ?? '',
        mueble.profundidad ?? '',
        mueble.unidad || '',
        mueble.modelo || '',
        mueble.material || '',
        mueble.color || '',
        mueble.notas || '',
        mueble.imagenUrl || '',
      ];
    });
    const mueblesPorId = new Map(muebles.map(mueble => [mueble.articuloId, mueble]));
    const filasMovimientos = movimientos.map(movimiento =>
      filaMovimientoExportado(movimiento, mueblesPorId.get(movimiento.articuloId) || {})
    );
    const wsMuebles = XLSX.utils.aoa_to_sheet([[
      'ID de artículo', 'Código', 'Artículo', 'Estado', 'Alto', 'Ancho', 'Profundidad',
      'Unidad', 'Modelo', 'Material', 'Color', 'Notas', 'URL de foto',
    ], ...filasMuebles]);
    wsMuebles['!cols'] = [
      { wch: 38 }, { wch: 16 }, { wch: 32 }, { wch: 20 }, { wch: 12 }, { wch: 12 },
      { wch: 14 }, { wch: 12 }, { wch: 20 }, { wch: 20 }, { wch: 16 }, { wch: 40 }, { wch: 48 },
    ];
    const wsMovimientos = XLSX.utils.aoa_to_sheet([[
      'Código', 'Artículo', 'Fecha', 'Movimiento', 'Estado anterior', 'Estado nuevo',
      'Número de cliente', 'Cliente', 'Destino', 'Observación', 'Comprobante', 'Cantidad',
      'Origen', 'Usuario', 'Anulado',
    ], ...filasMovimientos]);
    wsMovimientos['!cols'] = [
      { wch: 16 }, { wch: 32 }, { wch: 14 }, { wch: 32 }, { wch: 22 }, { wch: 22 },
      { wch: 20 }, { wch: 28 }, { wch: 28 }, { wch: 42 }, { wch: 24 }, { wch: 12 },
      { wch: 20 }, { wch: 24 }, { wch: 12 },
    ];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, wsMuebles, 'Muebles');
    XLSX.utils.book_append_sheet(workbook, wsMovimientos, 'Historial');
    XLSX.writeFile(workbook, `muebles-${new Date().toISOString().slice(0, 10)}.xlsx`);
    showSyncStatus('Excel de muebles exportado ✓', 'ok');
  } catch(e) {
    showSyncStatus('⚠ No se pudo exportar el Excel de muebles', 'error');
    console.error('[muebles] Error al exportar Excel:', e.code, e.message);
  } finally {
    button.disabled = false;
  }
}

async function exportarMueblesPDF() {
  if (state._mueblesLoadStatus !== 'synced') {
    showSyncStatus('⚠ No se puede exportar: las fichas de Muebles no están sincronizadas', 'error');
    return;
  }
  const articulosPorId = new Map(Object.values(state.inventario || {})
    .map(item => [item.articuloId, item]).filter(([articuloId]) => articuloId));
  const muebles = mueblesFiltrados(articulosPorId);
  if (!muebles.length) {
    alert('No hay muebles que coincidan con los filtros actuales para exportar.');
    return;
  }
  const reportWindow = window.open('', '_blank');
  if (!reportWindow) {
    showSyncStatus('⚠ El navegador bloqueó la ventana de impresión. Permití las ventanas emergentes e intentá de nuevo.', 'error');
    return;
  }
  reportWindow.opener = null;
  const button = document.getElementById('mueble-export-pdf');
  button.disabled = true;
  showSyncStatus('Preparando informe de muebles…', 'loading');
  try {
    const movimientos = await cargarMovimientosParaExportar(muebles);
    const movimientosPorArticulo = agruparMovimientosPorArticulo(movimientos);
    const filas = muebles.map((mueble, index) => {
      const articulo = articulosPorId.get(mueble.articuloId);
      const codigo = articulo?.codigo || mueble.codigo || '';
      const nombre = articulo?.nombre || mueble.nombre || 'Artículo no disponible';
      const historial = movimientosPorArticulo.get(mueble.articuloId) || [];
      const foto = mueble.imagenUrl
        ? `<img class="photo" src="${esc(mueble.imagenUrl)}" alt="Foto de ${esc(nombre)}">`
        : '<div class="no-photo">Sin foto</div>';
      const eventos = historial.length
        ? historial.map(movimiento => `<tr>
            <td>${esc(fechaMovimientoMueble(movimiento.fecha))}</td>
            <td>${esc(MUEBLE_MOVIMIENTO_LABELS[movimiento.tipo] || movimiento.tipo || 'Movimiento')}${movimiento.anulado ? ' (anulado)' : ''}</td>
            <td>${esc(etiquetaEstadoMueble(movimiento.estadoAnterior))} → ${esc(etiquetaEstadoMueble(movimiento.estadoNuevo))}</td>
            <td>${esc([movimiento.clienteNumero, movimiento.clienteNombre].filter(Boolean).join(' · ') || '—')}</td>
            <td>${esc([movimiento.destino, movimiento.observacion].filter(Boolean).join(' · ') || '—')}</td>
          </tr>`).join('')
        : '<tr><td colspan="5">Sin movimientos registrados.</td></tr>';
      const medidas = [
        mueble.alto !== null && mueble.alto !== undefined && mueble.alto !== '' ? `Alto: ${mueble.alto} ${mueble.unidad || 'cm'}` : '',
        mueble.ancho !== null && mueble.ancho !== undefined && mueble.ancho !== '' ? `Ancho: ${mueble.ancho} ${mueble.unidad || 'cm'}` : '',
        mueble.profundidad !== null && mueble.profundidad !== undefined && mueble.profundidad !== '' ? `Profundidad: ${mueble.profundidad} ${mueble.unidad || 'cm'}` : '',
      ].filter(Boolean).join(' · ');
      const caracteristicas = [mueble.modelo, mueble.material, mueble.color, mueble.notas]
        .filter(Boolean).map(esc).join(' · ') || '—';
      return `<section class="furniture${index ? ' next-page' : ''}">
        <div class="furniture-heading">${foto}<div>
          <h2>${esc(nombre)}</h2>
          <p><strong>Código:</strong> ${esc(codigo)} &nbsp; <strong>Estado:</strong> ${esc(etiquetaEstadoMueble(mueble.estado))}</p>
          <p>${esc(medidas || 'Sin medidas')}<br>${caracteristicas}</p>
        </div></div>
        <h3>Historial de movimientos</h3>
        <table><thead><tr><th>Fecha</th><th>Movimiento</th><th>Estado</th><th>Cliente</th><th>Destino / observación</th></tr></thead>
        <tbody>${eventos}</tbody></table>
      </section>`;
    }).join('');
    const fecha = new Date().toLocaleDateString('es-AR');
    reportWindow.document.open();
    reportWindow.document.write(`<!doctype html><html lang="es"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Trazabilidad de muebles - ${esc(fecha)}</title>
      <style>
        @page{size:A4 landscape;margin:12mm}
        body{font:12px Arial,sans-serif;color:#222;margin:0}
        h1{font-size:20px;margin:0 0 4px}h2{font-size:17px;margin:0 0 8px}h3{font-size:14px;margin:16px 0 8px}
        .toolbar{display:flex;justify-content:space-between;align-items:center;margin-bottom:18px}
        .toolbar button{padding:9px 14px;cursor:pointer}
        .meta{color:#555;margin:0 0 14px}
        .furniture{padding:0 0 10px}.next-page{break-before:page;page-break-before:always}
        .furniture-heading{display:flex;gap:16px;align-items:flex-start;margin-bottom:8px}
        .photo,.no-photo{width:140px;height:110px;object-fit:contain;border:1px solid #bbb;border-radius:4px}
        .no-photo{display:flex;align-items:center;justify-content:center;color:#666}
        p{margin:4px 0;line-height:1.45}
        table{width:100%;border-collapse:collapse;font-size:10px}
        th,td{border:1px solid #bbb;padding:5px;text-align:left;vertical-align:top}
        th{background:#eee}
        @media print{.toolbar button{display:none}.toolbar{margin-bottom:10px}}
      </style></head><body>
      <header class="toolbar"><div><h1>Trazabilidad de muebles</h1><p class="meta">Generado el ${esc(fecha)} · ${muebles.length} mueble(s)</p></div>
        <button onclick="window.print()">Imprimir / Guardar como PDF</button></header>
      ${filas}</body></html>`);
    reportWindow.document.close();
    const imagenes = Array.from(reportWindow.document.images);
    await Promise.all(imagenes.map(imagen => {
      if (imagen.complete) return Promise.resolve();
      return new Promise(resolve => {
        const timeout = setTimeout(resolve, 5000);
        imagen.onload = imagen.onerror = () => {
          clearTimeout(timeout);
          resolve();
        };
      });
    }));
    reportWindow.focus();
    reportWindow.print();
    showSyncStatus('Informe listo: elegí “Guardar como PDF” en la ventana de impresión', 'ok');
  } catch(e) {
    if (!reportWindow.closed) reportWindow.close();
    showSyncStatus('⚠ No se pudo preparar el PDF de muebles', 'error');
    console.error('[muebles] Error al preparar PDF:', e.code, e.message);
  } finally {
    button.disabled = false;
  }
}
